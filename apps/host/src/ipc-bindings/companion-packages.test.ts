import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import ts from 'typescript';
import type { CompanionImportResult } from '@cindy/maker-shared/companion-import';
import {
  HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { BotMarketEntry } from '../../../desktop/src/shared/botMarket.js';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostMemoryManager } from '../agent/memory.js';
import { createHostWriteAdmission } from '../agent/profile-hold.js';
import { createHostScheduler } from '../agent/scheduler.js';
import { companionPackagesFamily } from '../assembly/companion-packages.js';
import { companionProfileFamily } from '../assembly/companion-profile.js';
import { createHostReplyScopes } from '../assembly/manifest.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostMessageStore } from '../message-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { resumeHostCompanions } from './companion-packages.js';

const ownerId = 'companion-packages-owner';
const packageId = 'engineer-bot';
const model: BotModelRoute = { harness: 'claude', model: 'fixture-model', providerId: null, effort: '', fastMode: false };
const log = { info() {}, debug() {}, warn() {}, error() {} };

async function until<T>(read: () => Promise<T | null | undefined | false>, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

function tree(root: string): string[] {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name))
    .filter(file => !/\.db(?:-wal|-shm)?$/.test(file) && !file.includes(`${path.sep}.git${path.sep}`))
    .map(file => `${path.relative(root, file)}:${fs.statSync(file).mtimeMs}`).sort();
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const profileDir = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpdir(), 'cindy-companion-packages-')));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }));
  if (process.env.CINDY_TEST_SLOW_FS === '1') t.after(() => {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some(ms => ms > 0), 'expected a positive slow-fs delay');
    context.diagnostic(`slow-fs ops=${trace.first.length} max=${Math.max(...trace.first)}ms`);
  });
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  const layout = hostRuntimeLayout();
  configureHostOwner({ userDataDir: profileDir, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  const ownerRoot = ownerScopedUserDataPath();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  t.after(() => { opened.db.close(); });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(client, ownerId);
  t.after(() => clearCurrentDbClient(client));
  setSessionOpeningModelAdmission(async body => body);

  const state = { held: false, credentials: true, generation: 0, onEncrypt: undefined as (() => void) | undefined, onAutomation: undefined as (() => void) | undefined };
  const gate = createHostWriteAdmission(() => state.held ? 'Fixture hold' : null, () => false);
  const memory = createHostMemoryManager({ userDataDir: profileDir, ownerId });
  t.after(() => memory.dispose());
  const scheduler = createHostScheduler({
    profileHold: () => state.held ? 'Fixture hold' : null, profileHoldGeneration: () => state.generation,
    workingDirectory: {}, listProviders: async () => [], agents: () => ['claude-code'],
    bootstrapSession: async () => assert.fail('an invited companion must not run by itself'),
    onSessionCreated() {}, broadcastSessionPatched() {}, publish() {}, logger: log,
    quietArchive: { getLiveSession: () => undefined, lastUserActionAt: () => null, isBusy: () => false, hasPendingInput: () => false, publish() {} },
    schedulerQueue: () => ({}), onSilentStopSettled: () => () => {},
  } as unknown as Parameters<typeof createHostScheduler>[0]);
  await scheduler.start({ maker: {} as never, getDb: () => client.drizzle as never });
  t.after(() => scheduler.stop());

  const profile = {
    readOwnerStamp: () => getActiveDataOwnerPushStamp(), isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => state.generation, assertWritable: () => gate.assertWritable(),
    readEffectiveBotModelChain: async () => [model], resolveTaskModel: async (route: BotModelRoute) => route,
    insertMessage: createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} }),
    async ensureExecutionAuthority() {}, closeSession: async () => {}, onChanged() {}, onProjectAliasesChanged() {}, log,
  };
  const ctx = testAssemblyContext({
    profileDir, assertWritable: profile.assertWritable, companionProfile: profile,
    companionPackages: {
      packageRoot: () => layout.botPackagesDir, memory: () => memory,
      automationLoader() {
        const loader = scheduler.companionAutomationLoader();
        return { async upsertSchedule(...args: Parameters<typeof loader.upsertSchedule>) {
          const schedule = await loader.upsertSchedule(...args);
          state.onAutomation?.();
          return schedule;
        } };
      },
      automationScheduler: () => scheduler.companionAutomationScheduler(),
      credentials: () => !state.credentials ? null : ({
        encrypt(value: string) { state.onEncrypt?.(); return Buffer.from(Buffer.from(value).map(byte => byte ^ 0x5a)).toString('base64'); },
      }),
      readCredentials: () => !state.credentials ? null : ({
        decrypt: (value: string) => Buffer.from(Buffer.from(value, 'base64').map(byte => byte ^ 0x5a)).toString(),
      }),
      isHandedOver: () => true,
    },
  });
  const entries = [...HOST_IPC_FAMILIES['companion-packages'], ...HOST_IPC_FAMILIES['companion-profile']];
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const instanceId = 'companion-packages-instance';
  const route = createHostIpcRoute({
    instanceId, entries, readOwnerStamp: profile.readOwnerStamp, assertWritable: profile.assertWritable,
    bindings: { ...companionProfileFamily.bind(ctx), ...companionPackagesFamily.bind(ctx) },
    captureReplyScope: createHostReplyScopes(ctx),
    log: event => { if (event.outcome === 'result_mismatch') mismatches.push(event.detail ?? event.channel); },
  });
  async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
    const response = await route.handle({
      channel, caller: 'local-api:companion-packages-test', body: { args, owner: profile.readOwnerStamp() },
      headers: { 'x-cindy-host-instance': instanceId, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entries.find(entry => entry.channel === channel)!) },
    });
    const finalize = await response.prepareReply?.();
    const { body } = finalize ? finalize() : response;
    if (!body.ok) throw Object.assign(new Error(body.error.message), { code: body.error.code });
    return body.result as T;
  }
  const rows = (sql: string) => opened.db.prepare(sql).all() as Array<Record<string, unknown>>;
  const entry = async () => (await call<BotMarketEntry[]>('companion-packages:list')).find(item => item.packageId === packageId)!;
  return {
    call, db: opened.db, entry, ownerRoot, profileDir, rows, state,
    hold(value: boolean) { state.held = value; state.generation++; },
    resume: () => resumeHostCompanions(profileDir, profile),
    async invite(locale = 'zh-CN') {
      const { packageVersion, packageHash } = await entry();
      return call<CompanionImportResult>('companion-packages:invite', { packageId, packageVersion, packageHash, locale });
    },
    status: (requestId: string) => call<CompanionImportResult | null>('companion-packages:status', requestId),
    settled(requestId: string) {
      return until<CompanionImportResult>(async () => {
        const result = await call<CompanionImportResult | null>('companion-packages:status', requestId);
        return result && result.status !== 'running' && result;
      }, 'the invitation to settle');
    },
    opened: (botId: string) => until(async () => {
      const [row] = rows(`SELECT json_extract(v.capabilities_json, '$.invitation.stage') AS stage, p.canonical_session_id AS session
        FROM bot_profiles p JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version WHERE p.id = '${botId}'`);
      return row?.stage === 'ready' && String(row.session);
    }, 'the welcome message'),
  };
}

async function assertInvited(host: Awaited<ReturnType<typeof fixture>>, result: CompanionImportResult) {
  const { botId } = result;
  assert.equal(result.saved, true);
  assert.deepEqual(result.checks.filter(check => check.status === 'needs-attention'), []);
  assert.deepEqual(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'"), [{ id: botId }]);
  const home = botProfileDir(host.ownerRoot, botId);
  const count = (id: string) => result.savedEntryIds!.filter(entry => entry.startsWith(id)).length;
  assert.ok(count('skill') > 0 && count('routine') > 0, result.savedEntryIds!.join());
  assert.ok(tree(home).some(file => file.includes('SKILL.md')));
  const schedules = host.rows("SELECT status, source FROM schedules WHERE source = 'project'");
  assert.ok(schedules.length >= count('routine'));
  assert.deepEqual([...new Set(schedules.map(row => row.status))], ['paused']);
  const session = await host.opened(botId);
  const opening = host.rows(`SELECT content FROM messages WHERE session_id = '${session}'`);
  assert.equal(opening.length, 1);
  assert.equal((await host.entry()).installation?.botId, botId);
}

test('inviting an official companion installs it once and greets the user', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const listed = await host.call<BotMarketEntry[]>('companion-packages:list');
  assert.equal(listed.length, 10);
  assert.ok(listed.every(item => item.avatar && !item.installation));
  const invited = await host.invite();
  const result = await host.settled(invited.requestId);
  assert.equal(result.status, 'complete');
  await assertInvited(host, result);
  const secrets = fs.readdirSync(path.join(host.profileDir, 'safe-storage'));
  assert.ok(secrets.length > 0);
  const again = await host.invite();
  assert.equal(again.botId, result.botId);
  await assertInvited(host, result);
});

for (const release of ['after the import stops', 'while the import is still running'] as const) {
  test(`a hold interrupts an invitation and it finishes when released ${release}`, { timeout: 60_000 }, async t => {
    const host = await fixture(t);
    let writes = 0;
    let resumed: Promise<void> | undefined;
    host.state.onEncrypt = () => {
      if (++writes !== 4) return;
      host.hold(true);
      if (release === 'after the import stops') return;
      host.hold(false);
      resumed = host.resume();
    };
    const invited = await host.invite().catch(() => undefined);
    await until(async () => writes >= 4, 'the hold');
    host.state.onEncrypt = undefined;
    const { installation } = await host.entry();
    assert.ok(installation);
    if (invited) assert.equal(installation.botId, invited.botId);
    if (release === 'after the import stops') {
      await until(async () => !tree(host.profileDir).some(file => file.includes('.tmp:')), 'the interrupted write to be cleaned up');
      const held = tree(host.profileDir);
      assert.equal((await host.status(installation.requestId))?.status, 'running');
      await assert.rejects(host.invite());
      await assert.rejects(host.resume());
      assert.deepEqual(tree(host.profileDir), held);
      host.hold(false);
      resumed = host.resume();
    }
    await resumed;
    const result = await host.settled(installation.requestId);
    assert.equal(result.status, 'complete');
    await assertInvited(host, result);
  });
}

test('an automation created just before a hold is still paused when the invitation finishes', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  let interrupted = false;
  host.state.onAutomation = () => { interrupted = true; host.state.onAutomation = undefined; host.hold(true); };
  await host.invite().catch(() => undefined);
  await until(async () => interrupted, 'the first automation');
  const active = () => host.rows("SELECT id FROM schedules WHERE source = 'project' AND status = 'active'").length;
  await until(async () => active() === 1, 'the unpaused automation');
  const { installation } = await host.entry();
  assert.ok(installation);
  host.hold(false);
  await host.resume();
  const result = await host.settled(installation.requestId);
  assert.equal(result.status, 'complete');
  await assertInvited(host, result);
  assert.equal(active(), 0);
});

test('an invitation interrupted before anything was saved says so and works when tried again', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  let writes = 0;
  host.state.onEncrypt = () => { if (++writes === 1) host.hold(true); };
  await assert.rejects(host.invite());
  host.state.onEncrypt = undefined;
  host.hold(false);
  await host.resume();
  const { installation } = await host.entry();
  assert.equal(installation?.status, 'needs-attention');
  assert.deepEqual(host.rows("SELECT id FROM bot_profiles WHERE id LIKE 'import_%'"), []);
  const result = await host.settled((await host.invite()).requestId);
  assert.equal(result.botId, installation.botId);
  await assertInvited(host, result);
});

test('an invitation interrupted by a restart finishes once the restarted service has its credentials', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  let writes = 0;
  host.state.onEncrypt = () => { if (++writes === 4) host.hold(true); };
  await host.invite().catch(() => undefined);
  await until(async () => writes >= 4, 'the interruption');
  host.state.onEncrypt = undefined;
  await until(async () => !tree(host.profileDir).some(file => file.includes('.tmp:')), 'the interrupted write to be cleaned up');
  const { installation } = await host.entry();
  assert.ok(installation);
  host.state.credentials = false;
  host.hold(false);
  await host.resume();
  assert.equal((await host.status(installation.requestId))?.status, 'running');
  host.state.credentials = true;
  await host.resume();
  const result = await host.settled(installation.requestId);
  assert.equal(result.status, 'complete');
  await assertInvited(host, result);
});

test('a starting service resumes invitations only after credentials and chat connections are attached', () => {
  const source = ts.createSourceFile('main.ts', fs.readFileSync(new URL('../main.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const statements: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.body?.statements.some(statement => statement.getText(source).startsWith('completeLiveStartup(')))
      statements.push(...node.body.statements.map(statement => statement.getText(source)));
    ts.forEachChild(node, visit);
  };
  visit(source);
  const at = (start: string) => statements.findIndex(text => text.startsWith(start));
  assert.ok(at('productionOwner = ') >= 0 && at('completeLiveStartup(') >= 0);
  assert.ok(at('resumeCompanionInvitations(') > Math.max(at('productionOwner = '), at('completeLiveStartup(')));
});

test('official companions invited at the same moment are all installed', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const listed = await host.call<BotMarketEntry[]>('companion-packages:list');
  const invited = await Promise.all(listed.map(item => host.call<CompanionImportResult>('companion-packages:invite',
    { packageId: item.packageId, packageVersion: item.packageVersion, packageHash: item.packageHash })));
  for (const { requestId } of invited) {
    const result = await host.settled(requestId);
    assert.equal(result.status, 'complete');
    await host.opened(result.botId);
  }
  assert.equal(new Set(invited.map(result => result.botId)).size, listed.length);
});

test('a deleted companion can be invited again and a changed package is refused', { timeout: 60_000 }, async t => {
  const host = await fixture(t);
  const first = await host.settled((await host.invite()).requestId);
  await host.opened(first.botId);
  host.db.prepare('DELETE FROM bot_profiles WHERE id = ?').run(first.botId);
  const { installation, packageVersion } = await host.entry();
  assert.equal(installation, undefined);
  await assert.rejects(host.call('companion-packages:invite', { packageId, packageVersion, packageHash: '0'.repeat(64) }), { code: 'SELECTION_CHANGED' });
  assert.equal(await host.status('unknown-request-000000'), null);
  const second = await host.settled((await host.invite()).requestId);
  assert.notEqual(second.botId, first.botId);
  await host.opened(second.botId);
  assert.equal((await host.entry()).installation?.botId, second.botId);
});
