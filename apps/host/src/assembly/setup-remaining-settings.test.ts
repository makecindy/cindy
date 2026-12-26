import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import { getActiveCatalog, setXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { readHostCollaborationSettings } from '../../../desktop/src/main/maker-host/collaborationSettingsCore.js';
import { LEGACY_MAKER_MIGRATION_KEY } from '../../../desktop/src/main/maker-host/memory-settings-store.js';
import type { PortableOverrideSettings } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { readSilentStopAutoResumeSettingsFrom } from '../../../desktop/src/main/maker-host/silentStopAutoResumeSettingsCore.js';
import type { SetupSettingsGroup } from '../../../desktop/src/main/setup-migration/settingsGroups.js';
import { buildTextOneshotPinOptions } from '../../../desktop/src/main/utility-model/textOneshotPinOptions.js';
import { encodeCatalogModelPin } from '../../../desktop/src/shared/catalogModelPin.js';
import { createHostAuxiliaryModels } from '../agent/auxiliary-models.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGoalDefaults } from '../agent/goal-runtime.js';
import type { MemorySettingsRuntime } from '../agent/memory-settings.js';
import { holdError } from '../agent/profile-hold.js';
import { makerMemorySettingsIpcBindings, type MakerMemorySettingsDeps } from '../ipc-bindings/maker-memory-settings.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { hostSetupOwnerSettingsGroups, hostSetupProfileSettingsGroups } from './setup-settings-groups.js';

const OWNER = 'setup-remaining-owner';
const silent = { debug() {}, info() {}, warn() {}, error() {} };

function profile(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-setup-remaining-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  const ownerRoot = ownerScopedPath(profileDir, OWNER);
  fs.mkdirSync(ownerRoot, { recursive: true });
  return { t, profileDir, ownerRoot };
}

function group(groups: readonly SetupSettingsGroup[], id: string): PortableOverrideSettings {
  const found = groups.find(item => item.id === id);
  assert.ok(found, id);
  return found.settings;
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

test('setup collaboration from the Host lands in the profile file Orca reads', async t => {
  const { profileDir } = profile(t);
  const settings = group(hostSetupProfileSettingsGroups(profileDir, silent), 'collaboration');
  assert.equal(await settings.applyPatch(() => ({ workerSoftLimit: 3, workerHardLimit: 6 })), true);
  const read = await readHostCollaborationSettings(profileDir);
  assert.deepEqual([read.workerSoftLimit, read.workerHardLimit, read.isCustomized], [3, 6, true]);
  assert.deepEqual(settings.readCustomized(), { workerSoftLimit: 3, workerHardLimit: 6 });
});

test('setup collaboration skips a soft limit above the local hard limit without writing', async t => {
  const { profileDir } = profile(t);
  const settings = group(hostSetupProfileSettingsGroups(profileDir, silent), 'collaboration');
  const file = path.join(profileDir, 'collaboration-settings.json');
  fs.writeFileSync(file, JSON.stringify({ workerHardLimit: 4 }));
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(await settings.applyPatch(() => ({ workerSoftLimit: 6 })), false);
  assert.equal(await settings.applyPatch(() => ({ workerIdleReleaseMinutes: 500 })), false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('setup silent stop auto resume from the Host lands in the profile file auto resume reads', async t => {
  const { profileDir } = profile(t);
  const settings = group(hostSetupProfileSettingsGroups(profileDir, silent), 'silentStopAutoResume');
  assert.equal(readSilentStopAutoResumeSettingsFrom(profileDir).enabled, true);
  assert.equal(await settings.applyPatch(() => ({ enabled: false })), true);
  assert.equal(readSilentStopAutoResumeSettingsFrom(profileDir).enabled, false);
});

test('Host goal defaults pick up a goal settings file written after the first read', async t => {
  const { profileDir } = profile(t);
  const defaults = createHostGoalDefaults(profileDir, silent);
  assert.equal(defaults().noProgressLimit, 3);
  fs.writeFileSync(path.join(profileDir, 'goal-settings.json'), JSON.stringify({ noProgressLimit: 7 }));
  assert.equal(defaults().noProgressLimit, 7);
});

function memoryFixture(context: TestContext, options: { migrated?: boolean; codex?: true } = {}) {
  const { t, profileDir, ownerRoot } = profile(context);
  const file = path.join(ownerRoot, 'memory-settings.json');
  if (options.migrated !== false) fs.writeFileSync(file, JSON.stringify({ [LEGACY_MAKER_MIGRATION_KEY]: path.basename(ownerRoot) }));
  const db = new Database(':memory:');
  const database = createDbClientForHandle({ db, drizzle: drizzle(db) });
  setCurrentDbClient(database, OWNER);
  t.after(() => { clearCurrentDbClient(database); db.close(); });
  const calls: string[] = [];
  let agentGate: { entered(): void; release: Promise<void> } | null = null;
  const deferred: Array<() => Promise<void>> = [];
  const runtime: MemorySettingsRuntime = {
    manager: {
      async enable() { calls.push('enable'); return { effective: 'next-session' }; },
      async disable() { calls.push('disable'); return { effective: 'next-session' }; },
    },
    maker: {
      listAvailableAgents: () => options.codex ? ['claude-code', 'codex'] : ['claude-code'],
      async setAgentMemory(agent, enabled) {
        calls.push(`${agent}:${enabled}`);
        agentGate?.entered();
        await agentGate?.release;
        return { effective: 'next-session' };
      },
    },
    codex: {
      setMemory: async enabled => { calls.push(`codex:${enabled}`); return { effective: 'next-session' }; },
      schedule(_reason, apply) { deferred.push(apply); },
      flushBeforeLocalCodexSessionStart: async () => false,
      isPending: () => false,
    },
  };
  const state = { expired: false, held: false, runtimeReady: true };
  const changed = t.mock.fn();
  const memory: MakerMemorySettingsDeps['memorySettings'] = {
    profileDir, onChanged: changed,
    getRuntime: () => state.runtimeReady ? runtime : null,
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => 0,
    assertWritable: () => { if (state.held) throw holdError('Fixture hold'); },
  };
  const execution = {
    root: ownerRoot, owner: OWNER, writer() {},
    admission() { if (state.expired) throw new Error('Setup execution expired'); },
  };
  const settings = group(hostSetupOwnerSettingsGroups(execution, { memory }), 'memory');
  const ipc = makerMemorySettingsIpcBindings({ memorySettings: memory });
  const invoke = (channel: string, ...args: unknown[]) =>
    ipc[channel]!(args, { owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal } as never);
  return { file, settings, calls, state, changed, invoke, deferred, read: () => fs.existsSync(file) ? readJson(file) : null,
    gateAgent(gate: { entered(): void; release: Promise<void> }) { agentGate = gate; } };
}

test('setup memory from the Host writes the owner file and turns Maker memory off in the running runtime', async t => {
  const f = memoryFixture(t);
  assert.equal(await f.settings.applyPatch(() => ({ maker: false, claudeCode: false, pi: true })), true);
  assert.deepEqual(f.read(), { [LEGACY_MAKER_MIGRATION_KEY]: path.basename(path.dirname(f.file)), maker: false, claudeCode: false });
  assert.deepEqual(f.settings.readCustomized(), { maker: false, claudeCode: false });
  assert.deepEqual(f.calls, ['disable', 'claude-code:false']);
  assert.equal(f.changed.mock.callCount(), 1);
  assert.equal(await f.settings.applyPatch(() => ({ maker: false })), false);
  assert.equal(f.changed.mock.callCount(), 1);
  assert.equal(await f.settings.applyPatch(() => ({ claudeCode: true })), true);
  assert.deepEqual(f.calls.slice(2), ['disable', 'claude-code:true']);
  assert.equal(await f.settings.applyPatch(() => ({ maker: true })), true);
  assert.equal(f.read()?.maker, undefined);
  assert.deepEqual(f.calls.slice(4), ['enable', 'claude-code:false']);
});

test('setup memory reaches a busy Codex after the migration request has ended, but not after a profile hold', async t => {
  const f = memoryFixture(t, { codex: true });
  assert.equal(await f.settings.applyPatch(() => ({ maker: false, codex: true })), true);
  assert.equal(f.deferred.length, 1);
  f.state.expired = true;
  await f.deferred[0]!();
  assert.equal(f.calls.at(-1), 'codex:true');
  const before = f.calls.length;
  f.state.held = true;
  await f.deferred[0]!();
  assert.equal(f.calls.length, before);
});

test('setup memory leaves Maker memory alone while the legacy migration is still pending', async t => {
  const f = memoryFixture(t, { migrated: false });
  assert.equal(await f.settings.applyPatch(() => ({ maker: false })), false);
  assert.equal(f.read(), null);
  assert.equal(await f.settings.applyPatch(() => ({ maker: false, codex: false })), true);
  assert.deepEqual(f.read(), { codex: false });
});

test('setup memory writes only the file while the memory runtime is not ready', async t => {
  const f = memoryFixture(t);
  f.state.runtimeReady = false;
  assert.equal(await f.settings.applyPatch(() => ({ maker: false })), true);
  assert.equal(f.read()?.maker, false);
  assert.deepEqual(f.calls, []);
});

test('setup memory is refused without touching the file or runtime once the execution owner moved', async t => {
  const f = memoryFixture(t);
  const before = f.read();
  f.state.expired = true;
  await assert.rejects(f.settings.applyPatch(() => ({ maker: false })), /Setup execution expired/);
  f.state.expired = false;
  await assert.rejects(f.settings.applyPatch(() => ({ maker: false }), undefined, async publish => {
    f.state.expired = true;
    publish();
  }), /Setup execution expired/);
  assert.deepEqual(f.read(), before);
  assert.deepEqual(f.calls, []);
  assert.equal(f.changed.mock.callCount(), 0);
});

test('setup memory is refused without touching the file or runtime while a desktop holds the profile', async t => {
  const f = memoryFixture(t);
  const before = f.read();
  f.state.held = true;
  await assert.rejects(f.settings.applyPatch(() => ({ maker: false })), (error: Error) => error.message.includes('Fixture hold'));
  assert.deepEqual(f.read(), before);
  assert.deepEqual(f.calls, []);
});

test('setup memory waits for an in-flight memory settings IPC write on the same account', async t => {
  const f = memoryFixture(t);
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  f.gateAgent({ entered: entered.resolve, release: release.promise });
  const ipc = f.invoke('maker:memory:set', 'claude-code', false);
  await entered.promise;
  const selected: string[] = [];
  const migration = f.settings.applyPatch(here => {
    selected.push(JSON.stringify(here));
    return { codex: false };
  });
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls, ['claude-code:false']);
  assert.deepEqual(selected, []);
  release.resolve();
  await ipc;
  assert.equal(await migration, true);
  assert.deepEqual(selected, [JSON.stringify({ claudeCode: false })]);
  assert.deepEqual([f.read()?.claudeCode, f.read()?.codex], [false, false]);
});

function auxiliaryFixture(context: TestContext) {
  const { t, profileDir, ownerRoot } = profile(context);
  setXdGatewayModels([
    { id: 'fixture/first', name: 'Fixture First', contextWindow: 128_000, agents: ['claude-code', 'codex', 'pi'] },
  ]);
  t.after(() => setXdGatewayModels([]));
  const requests: unknown[] = [];
  const unused = (...args: unknown[]): never => { requests.push(args); throw new Error('Migration must not reach a model'); };
  const aux = createHostAuxiliaryModels({
    userDataDir: profileDir,
    expandRouteRef: () => [],
    refreshModelGroups: () => undefined,
    getCatalog: () => getActiveCatalog(),
    readModelDisableOverrides: () => undefined,
    readProviderOrder: () => [],
    credentials: {
      subscriptionPoolConnected: () => null, hasGrokOAuthLogin: () => false, codexAccountAuthenticated: () => false,
      hasCindyAiGateway: () => false, hasChatgptOneshotReadiness: () => false,
      readCachedGenericOAuthAccessToken: () => null, readCustomProviderKey: () => null,
    },
    isCindyAiPaymentRequired: () => false,
    cindyAiProviderName: () => 'Cindy AI',
    owner: { scopeKey: activeOwnerScopeKey, pushStamp: getActiveDataOwnerPushStamp, boundaryPending: isAppSessionBoundaryPending },
    hold: { reason: () => null, generation: () => 0 },
    agent: () => ({ oneShot: {
      requestUtilityText: unused, captureAuxiliaryRoutes: unused,
      isUtilityRouteDisabled: () => false, isUtilityRoutePaymentRequired: () => false,
    } as never, maker: {} as never }),
    publish() {},
    log: silent,
  });
  const execution = { root: ownerRoot, owner: OWNER, admission() {}, writer() {} };
  const settings = group(hostSetupOwnerSettingsGroups(execution, { auxiliary: aux }), 'auxiliaryModels');
  const allowed = buildTextOneshotPinOptions(getActiveCatalog(), undefined, [], undefined, 'auxiliary')
    .map(option => option.id).find(id => id.endsWith(':fixture/first'));
  assert.ok(allowed);
  const disallowed = encodeCatalogModelPin({ providerId: 'xd', agentKind: 'claude-code', model: 'fixture/missing' });
  const file = path.join(ownerRoot, 'auxiliary-model-settings.json');
  return { settings, requests, allowed, disallowed, file, aux };
}

test('setup auxiliary models keeps only routable pins and never runs a connection test', async t => {
  const f = auxiliaryFixture(t);
  assert.equal(await f.settings.applyPatch(() => ({ models: [f.disallowed, f.allowed] })), true);
  assert.deepEqual(readJson(f.file), { models: [f.allowed] });
  assert.deepEqual(f.settings.readCustomized(), { models: [f.allowed] });
  assert.deepEqual(f.requests, []);
  assert.equal(await f.settings.applyPatch(() => ({ models: [f.allowed] })), false);
});

test('setup auxiliary models decides what to import inside the write lock and keeps a save that landed first', async t => {
  const f = auxiliaryFixture(t);
  const seen: Record<string, unknown>[] = [];
  let migration: Promise<boolean> | undefined;
  await withCrossProcessLock(f.file + '.lock', { label: 'competing-auxiliary-save' }, async lock => {
    assert.equal(lock.held, true);
    migration = f.settings.applyPatch(current => {
      seen.push(current);
      return Object.keys(current).length ? {} : { models: [f.disallowed, f.allowed] };
    });
    assert.deepEqual(seen, []);
    fs.writeFileSync(f.file, JSON.stringify({ models: [f.allowed] }));
  });
  assert.equal(await migration, false);
  assert.deepEqual(seen, [{ models: [f.allowed] }]);
  assert.deepEqual(readJson(f.file), { models: [f.allowed] });
  assert.deepEqual(f.requests, []);
});

test('setup auxiliary models writes nothing when no imported pin is routable here', async t => {
  const f = auxiliaryFixture(t);
  assert.equal(await f.settings.applyPatch(() => ({ models: [f.disallowed] })), false);
  assert.equal(fs.existsSync(f.file), false);
  assert.deepEqual(f.requests, []);
});
