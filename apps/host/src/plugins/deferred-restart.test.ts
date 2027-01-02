import { hostRuntimeLayout } from '../runtime-layout.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import syncFs, { type PathLike } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { acquireApprovalLockSync } from '../../../desktop/src/main/cindy-brain/ghostApprovalLock.ts';
import { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.ts';
import { isGhostInstallLockHeld } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.ts';
import { acquireSqliteWriteLock, LedgerBusy } from '../../../desktop/src/main/plugin-market/ledgerWriteLock.ts';
import { GhostInstallReceiptStore } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.ts';
import { connectPluginImBinding, listPluginImBindings } from '../../../desktop/src/main/im/shared/pluginImConnectionStoreCore.ts';
import { chromium } from 'playwright-core';

import { commitVolatileAppSession, getActiveDataOwnerPushStamp, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.ts';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { trackPluginEngineSession } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import type { User } from '../../../desktop/src/shared/authUser.ts';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostPhysicalRelId, installedGhostStoragePart, pluginInstallStoragePart, pluginNewInstallRelId } from '../../../desktop/src/shared/pluginIdentity.ts';
import { LEGACY_SIMULATOR_ID, SIMULATOR_ID } from '../../../desktop/src/shared/simulatorIdentityMigration.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { prepareHostPluginAssets } from './assets.mjs';
import { createHostServer } from '../server.mjs';
import { createRosterChanged } from './roster-changed.ts';
import { markGhostUnread, readGhostUnread } from '../../../desktop/src/main/cindy-brain/ghostUnreadStore.ts';
import { applySetupPlan, hostSetupPluginEnable } from '../../../desktop/src/main/setup-migration/apply.ts';
import { buildSetupPlan } from '../../../desktop/src/main/setup-migration/plan.ts';
import { planInputs, plugin, snapshot } from '../../../desktop/src/main/setup-migration/__tests__/fixtures.ts';
import { createHostClient } from '../../../desktop/src/main/host-delegation.ts';
import { createHostPluginRuntime } from './runtime.ts';
import { readBuiltinTombstones, recordBuiltinTombstone } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.ts';
import { createHostPluginLifecycle } from '../assembly/plugin-lifecycle-stage5.ts';
import { createHostRemotePluginManagement } from './remote-management.ts';

import { discoverMarketplace } from '../../../desktop/src/main/plugin-market/sources/discover.ts';
import { marketCloneSlug } from '../../../desktop/src/main/plugin-market/sources/index.ts';
import { MarketSourceStore } from '../../../desktop/src/main/plugin-market/sources/store.ts';
import { createMarketSourceIdOf, SOURCE_ID_KEY_DIR } from '../../../desktop/src/main/plugin-market/sources/sourceId.ts';
import { writeFetchIdentity } from '../../../desktop/src/main/plugin-market/sources/fetchIdentity.ts';
import { customMarketPluginId, customMarketReleaseId, marketSourceKey } from '../../../desktop/src/shared/pluginMarket.ts';
import { PluginMarketLedger } from '../../../desktop/src/main/plugin-market/ledger.ts';
import { createGhostKvStore } from '../../../desktop/src/main/cindy-brain/ghostKvStore.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;

const bounded = { timeout: 20_000 };

function testUninstallPublicationFailure(name: string, rosterFailure?: Error) {
  test(name, bounded, async t => {
    const f = await fixture(t);
    const ghost = f.current();
    const sha256 = f.manager.approvedInstallEvidence(f.id)?.packageSha256;
    assert.ok(sha256);
    const row = { ghostId: ghost.manifest.id, pluginId: 'market-' + ghost.manifest.id, releaseId: 'original-release',
      sha256, version: ghost.manifest.version, source: 'market', scope: 'public', organizationId: null,
      installed: true, updatedAt: '2026-01-01T00:00:00Z' };
    const marketFile = ownerScopedPath(f.profile, LOCAL_DATA_OWNER_ID, 'plugin-market', 'ledger.v1.json');
    await fs.mkdir(path.dirname(marketFile), { recursive: true });
    await fs.writeFile(marketFile, JSON.stringify({ schemaVersion: 1,
      installations: { [row.ghostId]: row }, defaultInstallOptOuts: {} }));
    const db = { drizzle: {
      select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) }),
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    } } as unknown as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
    t.after(() => clearCurrentDbClient(db));
    markGhostUnread(f.id, 'existing', 1234);
    assert.ok(readGhostUnread(f.id));
    const pairing = { channel: 'plugin', botId: 'fixture-buddy', pluginId: f.id,
      ownerSenderId: 'fixture-sender', ownerRouteKey: 'fixture-route' } as const;
    const imBinding = await connectPluginImBinding(pairing, 'Fixture');
    const neighbor = await connectPluginImBinding({ ...pairing, pluginId: 'neighbor' }, 'Neighbor');
    assert.ok(listPluginImBindings().some(binding => binding.id === imBinding.id));
    const failure = new Error('synthetic market ledger publication failure');
    const rename = syncFs.renameSync;
    const renameMock = t.mock.method(syncFs, 'renameSync', (from: PathLike, to: PathLike) => {
      if (to === marketFile) throw failure;
      rename(from, to);
    });
    const notify = rosterFailure && t.mock.method(f.manager, 'notifyRosterChanged', () => { throw rosterFailure; });
    try {
      await assert.rejects(f.runtime.uninstall(f.id, ghostInstallApprovalToken(ghost.approval), () => {}), error => error === failure);
    } finally {
      renameMock.mock.restore();
    }
    if (notify) assert.equal(notify.mock.callCount(), 1);
    await assert.rejects(fs.stat(ghost.dir), { code: 'ENOENT' });
    assert.deepEqual(listPluginImBindings(), [neighbor]);
    assert.equal(readGhostUnread(f.id), null);
    const ledger = new PluginMarketLedger(marketFile);
    ledger.recoverInterruptedWrite();
    assert.equal(ledger.installationForGhost(row.ghostId)?.installed, false);
  });
}

testUninstallPublicationFailure('a failed market ledger publication still cleans up the removed plugin');
testUninstallPublicationFailure('a failed roster notification does not mask a market ledger publication error',
  new Error('synthetic roster notification failure'));

const silentLog = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silentLog; } };

const worker = (version: string) => String.raw`
  const identity = Math.random().toString(36);
  require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    if (request.method === 'identity') { reply(identity); return; }
    if (request.method === 'fetch') {
      try { await cindy.fetch({ url: 'https://example.invalid/data' }); reply('fetched'); }
      catch { reply('refused'); }
      return;
    }
    reply('${version}');
  });
`;

const manifest = (version: string, extra: Record<string, unknown>) => ({
  schemaVersion: 3, minCindyVersion: '0.1.61', id: 'defer-fixture', name: 'Defer fixture', kind: 'chip', version,
  entry: 'main.js', tools: [{ name: 'echo', description: 'synthetic tool', parameters: { type: 'object' } }],
  network: { hosts: ['example.invalid'] },
  node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' },
  ...extra,
});

function installBrowserSubstitute(t: TestContext, beforeToolAnswer?: () => Promise<void>) {
  const pages: Array<{ isClosed(): boolean; send(payload: unknown): Promise<unknown> }> = [];
  t.mock.method(chromium, 'launch', async () => {
    const browser = {
      once() {}, isConnected: () => true, async close() {},
      async newContext() {
        return {
          once() {}, on() {}, route() {}, routeWebSocket() {}, async close() {}, browser: () => browser,
          async newPage() {
            let closed = false;
            let binding: (source: unknown, kind: string, payload: unknown) => Promise<unknown>;
            let loadUrl: string | undefined;
            const frame = { url: () => loadUrl };
            const page = {
              send: (payload: unknown) => binding({ page, frame }, 'send', payload),
              on() {}, isClosed: () => closed, mainFrame: () => frame, route() {},
              async close() { closed = true; },
              async exposeBinding(_name: string, handler: typeof binding) { binding = handler; },
              async goto(url: string) { loadUrl = url; },
              async addScriptTag() {},
              async evaluateHandle() {
                return { async evaluate(_deliver: unknown, envelope: { type: string; callId: string }) {
                  if (envelope.type === 'tool-call') {
                    await beforeToolAnswer?.();
                    await binding({ page, frame }, 'send', { type: 'tool-result', callId: envelope.callId, ok: true, result: true });
                  }
                  return true;
                } };
              },
            };
            pages.push(page);
            return page;
          },
        };
      },
    };
    return browser as never;
  });
  return pages;
}

async function fixture(t: TestContext, extra: Record<string, unknown> = {},
  hostToolRequest?: Parameters<typeof createHostPluginRuntime>[0]['hostToolRequest'], failNodeStartup = false, installOrigin?: 'agent-forge', cloudOwner?: string, user?: User) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-defer-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: cloudOwner ?? null });
  commitVolatileAppSession(cloudOwner ? 'cloud' : 'local', cloudOwner ?? null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const ownerId = cloudOwner ?? LOCAL_DATA_OWNER_ID;
  let runtime: Runtime | undefined;
  const manager = createHostGhostManager({ userDataDir: profile, ownerId, onUninstallSourceState: async (part, context) => {
    if (!runtime) throw new Error('Plugin account cleanup is unavailable');
    return runtime.cleanupUninstalledSource(part, context);
  } });
  cleanup.after(() => manager.disposeNotificationIndex());
  let packages = 0;
  const writePackage = (version: string, more: Record<string, unknown> = {}) =>
    writeTestCindyPackage(path.join(profile, `defer-${++packages}.cindy`), manifest(version, { ...extra, ...more }),
      { 'main.js': '', 'worker.cjs': worker(version), ...(extra.badge ? { 'panel.html': '<body></body>' } : {}),
        ...(extra.settingsHtml ? { 'settings.html': '<body></body>' } : {}) });
  const assets = await prepareHostPluginAssets();
  cleanup.after(() => assets.close());
  const failedWorker = path.join(profile, 'failed-worker.cjs');
  if (failNodeStartup) await fs.writeFile(failedWorker, 'process.exit(1)');
  const checks: Array<() => void> = [];
  let cancelled = 0;
  const files = new GhostGrantConfirmBridge({ broadcast() {} });
  const runtimeFor = (manager: ReturnType<typeof createHostGhostManager>) => createHostPluginRuntime({
    profileDir: profile, ownerId, manager, assets: failNodeStartup ? { ...assets, nodeWorker: failedWorker } : assets, log: silentLog as never,
    credentials: { read: () => null, write: () => {}, remove: () => true },
    getLoginEmail: () => null, getUser: () => user ?? null, getSession: () => undefined,
    invalidateFileConfirmations: files.invalidate.bind(files), requestFileConfirmation: files.request.bind(files),
    hasPendingFileConfirmation: files.hasPendingForGhost.bind(files),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: () => {}, hostToolRequest,
    scheduleDeferredRestartCheck: (check: () => void) => { checks.push(check); return () => { cancelled++; }; },
  } as never);
  const created = await runtimeFor(manager);
  runtime = created;
  cleanup.after(() => created.close());
  const installed = await manager.install(await writePackage('1.0.0'), { namespace: null, uiCapabilityApproved: true, installOrigin });
  assert.ok('ghost' in installed, JSON.stringify(installed));
  const id = installedGhostStoragePart(installed.ghost);
  const current = () => {
    const ghost = manager.findInstalledInstance(id);
    assert.ok(ghost);
    return ghost;
  };
  const engineTurn = () => {
    let running = true;
    const untrack = trackPluginEngineSession(id, { isTurnRunning: () => running });
    const release = () => { running = false; untrack(); };
    cleanup.after(release);
    return release;
  };
  return {
    profile, writePackage, manager, runtimeFor, runtime: created, id, checks, cancelled: () => cancelled, current, engineTurn, files,
    async update(version: string, more: Record<string, unknown> = {}): Promise<InstalledGhost> {
      const result = await manager.update(await writePackage(version, more), {
        namespace: null, uiCapabilityApproved: true, expectedInstalledApproval: ghostInstallApprovalToken(current().approval),
      });
      assert.ok('ghost' in result && result.ghost, JSON.stringify(result));
      return result.ghost;
    },
    async started(): Promise<InstalledGhost> {
      await created.reconcile();
      const ghost = current();
      await created.node.startResident(ghost);
      assert.equal(created.node.isRunningInstall(ghost), true);
      assert.deepEqual(await created.node.handleRequest(id, { type: 'node-request', method: 'version' }),
        { ok: true, result: ghost.manifest.version });
      return ghost;
    },
    request: (method: string) => created.node.handleRequest(id, { type: 'node-request', method }),
    async runCheck() {
      for (const check of checks) check();
      await created.reconcile();
    },
  };
}

test('a busy resident Node worker keeps its old revision until idle, then restarts on the new one', bounded, async t => {
  const f = await fixture(t);
  const v1 = await f.started();
  const idle = f.engineTurn();
  const v2 = await f.update('2.0.0');
  const listed = t.mock.method(f.manager, 'listAsync');
  const changes = f.runtime.authorization.changes.currentRevision(f.id);

  await f.runtime.reconcile();
  assert.equal(f.runtime.node.isRunningInstall(v1), true);
  assert.equal(f.runtime.authorization.changes.currentRevision(f.id), changes);
  assert.equal(f.checks.length, 1);

  const scans = listed.mock.callCount();
  f.checks[0]!();
  await nextTurn();
  assert.equal(listed.mock.callCount(), scans);
  assert.equal(f.runtime.node.isRunningInstall(v1), true);

  idle();
  await f.runCheck();
  await f.runtime.node.startResident(v2);
  assert.equal(f.runtime.node.isRunningInstall(v1), false);
  assert.equal(f.runtime.node.isRunningInstall(v2), true);
  assert.deepEqual(await f.request('version'), { ok: true, result: '2.0.0' });
  assert.ok(f.runtime.authorization.changes.currentRevision(f.id) > changes);
  assert.equal(f.cancelled(), 1);
});

function holdOutboundFetch(t: TestContext) {
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const fetch = () => { entered.resolve(); return response.promise; };
  t.mock.method(hostOutbound, 'guardedOutboundFetch', fetch);
  t.mock.method(hostOutbound, 'outboundFetch', fetch);
  return { entered: entered.promise, release: () => response.resolve(new Response('ok')) };
}

test('an in-flight Node request defers the restart and a later version replaces the old one directly', bounded, async t => {
  const response = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  const fetch = () => { entered.resolve(); return response.promise; };
  t.mock.method(hostOutbound, 'guardedOutboundFetch', fetch);
  t.mock.method(hostOutbound, 'outboundFetch', fetch);
  const f = await fixture(t);
  const v1 = await f.started();
  const held = f.request('fetch');
  await entered.promise;
  assert.equal(f.runtime.isPluginBusy(f.id), true);
  try {
    const v2 = await f.update('2.0.0');
    await f.runtime.reconcile();
    assert.equal(f.runtime.node.isRunningInstall(v1), true);
    const v3 = await f.update('3.0.0');
    await f.runtime.reconcile();
    assert.equal(f.runtime.node.isRunningInstall(v1), true);

    response.resolve(new Response('ok'));
    assert.deepEqual(await held, { ok: true, result: 'refused' });
    await f.runCheck();
    await f.runtime.node.startResident(v3);
    assert.equal(f.runtime.node.isRunningInstall(v2), false);
    assert.equal(f.runtime.node.isRunningInstall(v3), true);
  } finally {
    response.resolve(new Response('ok'));
    await held;
  }
});

test('while a restart is deferred new requests are refused without invoking the worker', bounded, async t => {
  let fetches = 0;
  const fake = async () => { fetches++; return new Response('ok'); };
  t.mock.method(hostOutbound, 'guardedOutboundFetch', fake);
  t.mock.method(hostOutbound, 'outboundFetch', fake);
  const f = await fixture(t);
  const v1 = await f.started();
  assert.deepEqual(await f.request('fetch'), { ok: true, result: 'fetched' });
  assert.equal(fetches, 1);

  f.engineTurn();
  await f.update('2.0.0');
  await f.runtime.reconcile();
  assert.equal(f.runtime.node.isRunningInstall(v1), true);
  const result = await f.request('fetch');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.errorCode, 'PERMISSION_DENIED');
  assert.equal(fetches, 1);
});

test('a busy worker stops at once when the new revision cannot run in the current session', bounded, async t => {
  const f = await fixture(t);
  const v1 = await f.started();
  f.engineTurn();
  await f.update('2.0.0', { cindy: { image: ['generate'] } });
  const starts = t.mock.method(f.runtime.node, 'startResident');
  await f.runtime.reconcile();
  assert.equal(f.runtime.node.isRunningInstall(v1), false);
  assert.equal(starts.mock.callCount(), 0);
  assert.equal(f.checks.length, 0);
});

test('a busy worker stops at once when its plugin is disabled on disk', bounded, async t => {
  const f = await fixture(t);
  const v1 = await f.started();
  f.engineTurn();
  assert.deepEqual(await f.manager.setEnabled(installedGhostPhysicalRelId(v1), false), { ok: true });
  await f.runtime.reconcile();
  assert.equal(f.runtime.node.isRunningInstall(v1), false);
  assert.equal(f.checks.length, 0);
});

test('disabling a deferred plugin through Host stops it and ends the deferral', bounded, async t => {
  const f = await fixture(t);
  const v1 = await f.started();
  assert.deepEqual(await f.request('version'), { ok: true, result: '1.0.0' });
  f.engineTurn();
  await f.update('2.0.0');
  await f.runtime.reconcile();
  assert.equal(f.runtime.node.isRunningInstall(v1), true);

  await f.runtime.setEnabled(f.id, false, ghostInstallApprovalToken(f.current().approval));
  assert.equal(f.runtime.node.isRunningInstall(v1), false);
  await f.runCheck();
  assert.equal(f.cancelled(), 1);
});

test('a plugin with a running browser page is not deferred', bounded, async t => {
  installBrowserSubstitute(t);
  const f = await fixture(t, { launch: 'resident' });
  const v1 = await f.started();
  while (f.runtime.runtimeStates().states[f.id] !== 'running') {
    t.signal.throwIfAborted();
    await nextTurn();
  }
  f.engineTurn();
  const v2 = await f.update('2.0.0');
  await f.runtime.reconcile();
  assert.equal(f.checks.length, 0);
  await f.runtime.node.startResident(v2);
  assert.equal(f.runtime.node.isRunningInstall(v1), false);
  assert.equal(f.runtime.node.isRunningInstall(v2), true);
});

test('pausing for Desktop drops a pending deferral', bounded, async t => {
  const f = await fixture(t);
  await f.started();
  f.engineTurn();
  await f.update('2.0.0');
  await f.runtime.reconcile();
  assert.equal(f.checks.length, 1);

  f.runtime.pauseForDesktop('HOST_PROFILE_IN_USE_BY_DESKTOP: fixture profile in use');
  assert.equal(f.cancelled(), 1);
});

test('a message waiting for a plugin reply holds only its installation', bounded, async t => {
  const pages = installBrowserSubstitute(t);
  const f = await fixture(t, { launch: 'resident', subscribe: { hooks: ['will-user-message'] } });
  await f.started();
  while (f.runtime.runtimeStates().states[f.id] !== 'running') {
    t.signal.throwIfAborted();
    await nextTurn();
  }
  const gateway = f.runtime.taskPlugins.getGhostSubscriptionGateway();
  const result = gateway.screenUserMessage({ sessionId: 'review', text: 'hello' });
  try {
    assert.equal(f.runtime.isPluginBusy(f.id), true);
    assert.equal(f.runtime.isPluginBusy('unrelated'), false);
    assert.ok(pages.length);
  } finally {
    gateway.dropGhost(f.id);
    await result;
  }
  assert.equal(f.runtime.isPluginBusy(f.id), false);
});

test('a pending file confirmation holds only its plugin until answered', bounded, async t => {
  const f = await fixture(t);
  await f.started();
  const reply = f.files.request('session', { ghostId: f.id, ghostName: 'Test', lane: 'handoff', items: [] });
  try {
    assert.equal(f.runtime.isPluginBusy(f.id), true);
    assert.equal(f.runtime.isPluginBusy('unrelated'), false);
  } finally {
    f.files.resolve(f.files.pendingSnapshots()[0]!.request.requestId, { confirmed: true });
    await reply;
  }
  assert.equal(f.runtime.isPluginBusy(f.id), false);
});

test('an open setup card holds the plugin until cancellation', bounded, async t => {
  const f = await fixture(t, { settingsHtml: 'settings.html',
    network: { hosts: ['example.invalid'], secrets: [{ key: 'token', label: 'Token',
      inject: { header: 'Authorization', format: 'Bearer {value}' } }] },
    setup: { requires: [{ anyOf: ['secret:token'] }] } });
  await f.started();
  const abort = new AbortController();
  const { coordinator, bridge } = f.runtime.authorization;
  const result = coordinator.ensureReady({ sessionId: 'review', ghostId: f.id, tool: 'echo', signal: abort.signal });
  try {
    await nextTurn();
    assert.equal(bridge.pendingSnapshots().length, 1);
    assert.equal(f.runtime.isPluginBusy(f.id), true);
    assert.equal(f.runtime.isPluginBusy('unrelated'), false);
  } finally {
    abort.abort();
    await result;
  }
  assert.equal(f.runtime.isPluginBusy(f.id), false);
});

test('a pending dispatcher call makes the plugin busy', bounded, async t => {
  let busyDuringCall: boolean | undefined;
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  let f!: Awaited<ReturnType<typeof fixture>>;
  installBrowserSubstitute(t, async () => {
    busyDuringCall = f.runtime.isPluginBusy(f.id);
    await answered;
  });
  f = await fixture(t);
  await f.started();
  assert.equal(f.runtime.isPluginBusy(f.id), false);
  const call = f.runtime.callTool({ ghostId: f.id, tool: 'echo', args: {}, timeoutMs: 2_500 } as never);
  while (busyDuringCall === undefined) {
    t.signal.throwIfAborted();
    await nextTurn();
  }
  answer();
  assert.deepEqual(await call, { ok: true, result: true });
  assert.equal(busyDuringCall, true);
  assert.equal(f.runtime.isPluginBusy(f.id), false);
});

test('restoring the running revision cancels periodic scans and coalesces queued checks', bounded, async t => {
  const f = await fixture(t);
  const v1 = await f.started();
  assert.deepEqual(await f.request('version'), { ok: true, result: '1.0.0' });
  const release = f.engineTurn();
  await f.update('2.0.0');
  await f.runtime.reconcile();
  assert.equal(f.checks.length, 1);
  t.mock.method(f.manager, 'findInstalledInstance', () => v1);
  const scans = t.mock.method(f.manager, 'listAsync', async () => [v1]);
  release();
  f.checks[0]!();
  f.checks[0]!();
  await f.runtime.reconcile();
  assert.equal(scans.mock.callCount(), 2);
  assert.equal(f.cancelled(), 1);
  assert.equal(f.runtime.node.isRunningInstall(v1), true);
  assert.deepEqual(await f.request('version'), { ok: true, result: '1.0.0' });
  f.checks[0]!();
  await f.runtime.reconcile();
  assert.equal(scans.mock.callCount(), 3);
});

for (const change of ['approval revoked', 'installation removed'] as const) {
  test(`a deferred worker stops when its record changes: ${change}`, bounded, async t => {
    const f = await fixture(t);
    const v1 = await f.started();
    assert.deepEqual(await f.request('version'), { ok: true, result: '1.0.0' });
    f.engineTurn();
    const v2 = await f.update('2.0.0', { node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' } });
    await f.runtime.reconcile();
    assert.equal(f.checks.length, 1);
    const record: InstalledGhost | null = change === 'approval revoked'
      ? { ...v2, approval: { state: 'invalid' } } : null;
    const records = record ? [record] : [];
    t.mock.method(f.manager, 'listAsync', async () => records);
    t.mock.method(f.manager, 'list', () => records);
    t.mock.method(f.manager, 'findInstalledInstance', () => record);
    await f.runtime.reconcile();
    assert.equal(f.runtime.node.isRunningInstall(v1), false);
    assert.equal(f.cancelled(), 1);
  });
}

test('file operations and handoff holds each keep their plugin busy until completion', bounded, async t => {
  const f = await fixture(t, { fs: true });
  const busy = () => f.runtime.isPluginBusy(f.id);
  assert.equal(busy(), false);
  const list = f.runtime.fsSlot.handleFsRequest(f.id, { root: 'data', op: 'list', path: '' });
  assert.equal(busy(), true);
  assert.equal((await list).ok, true);
  assert.equal(busy(), false);
  const release = f.runtime.handoff.hold(f.id);
  assert.ok(release);
  assert.equal(busy(), true);
  release();
  assert.equal(busy(), false);
});

test('a fetch keeps the plugin busy until the network response settles', bounded, async t => {
  const f = await fixture(t);
  const response = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  const fetch = () => { entered.resolve(); return response.promise; };
  t.mock.method(hostOutbound, 'guardedOutboundFetch', fetch);
  t.mock.method(hostOutbound, 'outboundFetch', fetch);
  const request = f.runtime.network.handleFetchRequest(f.id, { url: 'https://example.invalid/data' });
  await entered.promise;
  try {
    assert.equal(f.runtime.isPluginBusy(f.id), true);
  } finally { response.resolve(new Response('ok')); }
  assert.equal((await request).ok, true);
  assert.equal(f.runtime.isPluginBusy(f.id), false);
});

test('concurrent page Host tools keep the plugin busy through success and rejection', bounded, async t => {
  const pages = installBrowserSubstitute(t);
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  const calls = [first, second];
  const f = await fixture(t, {}, () => calls.shift()!.promise);
  await f.runtime.reload(f.id);
  const send = () => pages[0]!.send({ type: 'host-tool-request' });
  const a = send();
  const b = send();
  try {
    assert.equal(f.runtime.isPluginBusy(f.id), true);
    first.resolve('done');
    assert.equal(await a, 'done');
    assert.equal(f.runtime.isPluginBusy(f.id), true);
    second.reject(new Error('fixture refusal'));
    await assert.rejects(b, /fixture refusal/);
    assert.equal(f.runtime.isPluginBusy(f.id), false);
  } finally {
    first.resolve(null);
    second.resolve(null);
    await Promise.allSettled([a, b]);
  }
});

test('closing the Host cancels the pending restart check', bounded, async t => {
  const f = await fixture(t);
  await f.started();
  const release = f.engineTurn();
  await f.update('2.0.0');
  await f.runtime.reconcile();
  assert.equal(f.checks.length, 1);
  release();
  await f.runtime.close();
  assert.equal(f.cancelled(), 1);
});

test('an idle Node runtime with a busy engine turn starts the new resident revision', bounded, async t => {
  const f = await fixture(t, { node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' } });
  await f.runtime.reconcile();
  f.engineTurn();
  const v2 = await f.update('2.0.0', { node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' } });
  const starts = t.mock.method(f.runtime.node, 'startResident');
  await f.runtime.reconcile();
  assert.equal(starts.mock.callCount(), 1);
  assert.equal(f.checks.length, 0);
  await starts.mock.calls[0]!.result;
  assert.equal(f.runtime.node.isRunningInstall(v2), true);
});

test('loopback roster changes start one resident and replace it once after its last busy turn', bounded, async t => {
  const f = await fixture(t);
  const stamp = { dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 3 };
  let held = false;
  const refresh = t.mock.fn(async () => {});
  const publish = t.mock.fn();
  const sync = createRosterChanged({ owner: () => stamp, runtime: () => f.runtime, held: () => held, publish, refresh });
  const server = createHostServer({ token: 'fixture', instanceId: 'test-host', ghostRosterChanged: sync,
    profileHold: () => held ? 'desktop' : null });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const post = async (ownerId = stamp.dataOwnerId, generation = 3, trusted = true) => {
    const res = await fetch(`http://127.0.0.1:${address.port}/api/ghosts/roster-changed`, {
      method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json',
        ...(trusted ? { 'x-cindy-host-instance': 'test-host' } : {}) },
      body: JSON.stringify({ ownerId, ownerGeneration: generation, reason: 'install' }),
    });
    await res.text();
    return res.status;
  };
  const starts = t.mock.method(f.runtime.node, 'startResident');
  assert.equal(await post('another'), 409);
  assert.equal(await post(stamp.dataOwnerId, 2), 409);
  assert.equal(await post(stamp.dataOwnerId, 3, false), 403);
  held = true;
  assert.equal(await post(), 409);
  held = false;
  const current = t.mock.method(f.runtime, 'current', () => false);
  assert.equal(await post(), 202);
  current.mock.restore();
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(starts.mock.callCount(), 0);

  const workers = () => f.runtime.node.getDiagnosticsSnapshot().byGhost[f.id]?.liveProcessCount ?? 0;
  const v1 = f.current();
  assert.equal(workers(), 0);
  assert.equal(await post(), 200);
  assert.equal(starts.mock.callCount(), 1);
  await starts.mock.calls[0]!.result;
  assert.ok(f.runtime.node.isRunningInstall(v1));
  assert.equal(workers(), 1);
  const identity = await f.request('identity');
  assert.ok(identity.ok);
  assert.equal(await post(), 200);
  assert.deepEqual(await f.request('identity'), identity);
  const v2 = await f.update('2.0.0');
  assert.equal(await post(), 200);
  await starts.mock.calls.at(-1)!.result;
  assert.notDeepEqual(await f.request('identity'), identity);
  assert.ok(!f.runtime.node.isRunningInstall(v1) && f.runtime.node.isRunningInstall(v2));
  assert.equal(workers(), 1);

  const gate = holdOutboundFetch(t);
  const call = f.request('fetch');
  const upgrade = async () => {
    await gate.entered;
    const v3 = await f.update('3.0.0');
    assert.equal(await post(), 200);
    assert.ok(f.runtime.node.isRunningInstall(v2));
    assert.equal(refresh.mock.callCount(), 4);
    assert.equal(publish.mock.callCount(), 4);
    const denied = await f.request('identity');
    assert.ok(!denied.ok && denied.errorCode === 'PERMISSION_DENIED');
    return v3;
  };
  const v3 = await upgrade().finally(gate.release);
  assert.deepEqual(await call, { ok: true, result: 'refused' });
  await f.runCheck();
  await starts.mock.calls.at(-1)!.result;
  assert.ok(!f.runtime.node.isRunningInstall(v2) && f.runtime.node.isRunningInstall(v3));
  assert.equal(workers(), 1);
  assert.deepEqual(await f.manager.uninstall(installedGhostPhysicalRelId(v3)), { ok: true });
  assert.equal(await post(), 200);
  assert.equal(workers(), 0);
});

test('Host close settles a failed resident startup while its retry timer is still parked', bounded, async t => {
  const f = await fixture(t, {}, undefined, true);
  const parked = Promise.withResolvers<void>();
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const retryTimer = { unref() {} };
  let cancellations = 0;
  t.mock.method(globalThis, 'clearTimeout', (timer: Parameters<typeof cancel>[0]) => {
    if (timer === retryTimer) cancellations++;
    else cancel(timer);
  });
  let retries = 0;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number, ...args: unknown[]) => {
    if (delay === 250) {
      retries++;
      parked.resolve();
      return retryTimer;
    }
    return schedule(callback, delay, ...args);
  });
  await f.runtime.reconcile();
  await parked.promise;
  await f.runtime.close();
  assert.equal(retries, 1);
  assert.equal(cancellations, 1);
  const state = f.runtime.node.getDiagnosticsSnapshot();
  assert.ok(state.destroyed);
  assert.equal(state.byGhost[f.id]?.liveProcessCount ?? 0, 0);
  assert.deepEqual(state.byGhost[f.id]?.startingWorkerEntries ?? [], []);
});

test('a roster notification during update placement preserves the busy worker and its unread entry', bounded, async t => {
  const f = await fixture(t, { badge: true, panel: { html: 'panel.html' } });
  const v1 = await f.started();
  const idle = f.engineTurn();
  const writer = createHostGhostManager({ userDataDir: f.profile, ownerId: LOCAL_DATA_OWNER_ID });
  t.after(() => writer.disposeNotificationIndex());
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    if (String(args[1]) === v1.dir && path.basename(String(args[0])).startsWith('.cindy-installing-')) {
      reached.resolve();
      await resume.promise;
    }
    return rename(...args);
  });
  const publish = t.mock.fn();
  const stamp = { dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 1 };
  const notify = createRosterChanged({ owner: () => stamp, runtime: () => f.runtime,
    held: () => false, publish, refresh: () => undefined });
  markGhostUnread(f.id, 'before update', 123);
  const gate = holdOutboundFetch(t);
  const call = f.request('fetch');
  try {
    await gate.entered;
    const updating = writer.update(await f.writePackage('2.0.0'), {
      namespace: null, expectedInstalledApproval: ghostInstallApprovalToken(v1.approval),
    });
    try {
      await reached.promise;
      const reply = await notify({ ownerId: stamp.dataOwnerId, ownerGeneration: 1 });
      assert.ok(f.runtime.node.isRunningInstall(v1) && f.runtime.node.hasPendingRequestsFor(f.id));
      assert.equal(readGhostUnread(f.id)?.summary, 'before update');
      assert.equal(publish.mock.callCount(), 0);
      assert.deepEqual(reply?.body, { deferred: true, updating: true });
    } finally { resume.resolve(); }
    assert.ok('ghost' in await updating);
    assert.equal((await notify({ ownerId: stamp.dataOwnerId, ownerGeneration: 1 }))?.status, 200);
    assert.ok(f.runtime.node.isRunningInstall(v1));
    const denied = await f.request('identity');
    assert.ok(!denied.ok && denied.errorCode === 'PERMISSION_DENIED');
  } finally { gate.release(); }
  assert.deepEqual(await call, { ok: true, result: 'refused' });
  const v2 = f.current();
  idle();
  await f.runCheck();
  await f.runtime.node.startResident(v2);
  assert.ok(f.runtime.node.isRunningInstall(v2));
  assert.equal(readGhostUnread(f.id)?.at, 123);
});

test('a damaged rename journal preserves the old resident, unread and published roster', bounded, async t => {
  const f = await fixture(t, { id: LEGACY_SIMULATOR_ID, badge: true, panel: { html: 'panel.html' } });
  const old = await f.started();
  const writer = createHostGhostManager({ userDataDir: f.profile, ownerId: LOCAL_DATA_OWNER_ID });
  t.after(() => writer.disposeNotificationIndex());
  const stamp = { dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 1 };
  const request = { ownerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
  const published: string[][] = [];
  const refresh = t.mock.fn(async () => {});
  const notify = createRosterChanged({ owner: () => stamp, runtime: () => f.runtime, held: () => false,
    publish: ghosts => published.push(ghosts.map(installedGhostStoragePart)), refresh });
  assert.equal((await notify(request))?.status, 200);
  markGhostUnread(f.id, 'before rename', 389);
  const unread = ownerScopedPath(f.profile, LOCAL_DATA_OWNER_ID, 'ghost-unread.json');
  const before = await fs.readFile(unread);
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const rename = fs.rename;
  const oldRelId = installedGhostPhysicalRelId(old);
  const target = pluginNewInstallRelId({ namespace: null, ghostId: SIMULATOR_ID });
  const journal = path.join(f.manager.approvalStateRoot(), path.dirname(target), '.pending-' + SIMULATOR_ID + '.json');
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
    if (path.basename(String(args[0])).startsWith('.cindy-installing-') && path.basename(String(args[1])) === SIMULATOR_ID) {
      reached.resolve();
      await resume.promise;
    }
    return rename(...args);
  });
  const updating = writer.update(await f.writePackage('2.0.0', { id: SIMULATOR_ID }), {
    namespace: null, simulatorPreviousRelId: oldRelId, expectedInstalledApproval: ghostInstallApprovalToken(old.approval),
  });
  try {
    await Promise.race([reached.promise, updating.then(result => assert.fail(JSON.stringify(result)))]);
    const bytes = await fs.readFile(journal);
    const marker = JSON.parse(bytes.toString());
    assert.equal(marker.phase, 'backed-up');
    assert.equal(marker.simulatorPreviousRelId, oldRelId);
    await assert.rejects(fs.stat(old.dir), { code: 'ENOENT' });
    const backupManifest = ownerScopedPath(f.profile, LOCAL_DATA_OWNER_ID, 'cindy-brain', marker.backupDirName, 'ghost.json');
    assert.equal(JSON.parse(await fs.readFile(backupManifest, 'utf8')).id, LEGACY_SIMULATOR_ID);
    assert.equal((await notify(request))?.status, 202);
    try {
      await fs.writeFile(journal, '{"version":');
      const result = await notify(request);
      assert.deepEqual({ status: result?.status, running: f.runtime.node.isRunningInstall(old), at: readGhostUnread(f.id)?.at,
        published, refreshes: refresh.mock.callCount() },
      { status: 202, running: true, at: 389, published: [[f.id]], refreshes: 1 });
      assert.deepEqual(await fs.readFile(unread), before);
    } finally { await fs.writeFile(journal, bytes); }
  } finally {
    resume.resolve();
    assert.ok('ghost' in await updating);
  }
});

for (const running of [false, true]) test(
  `an unrepairable journal isolates one plugin while another resident starts automatically (running=${running})`, bounded, async t => {
  const f = await fixture(t, { badge: true, panel: { html: 'panel.html' } });
  const original = running ? await f.started() : f.current();
  if (running) assert.deepEqual(await f.request('version'), { ok: true, result: '1.0.0' });
  const writer = createHostGhostManager({ userDataDir: f.profile, ownerId: LOCAL_DATA_OWNER_ID });
  t.after(() => writer.disposeNotificationIndex());
  const id = 'healthy-resident';
  const installed = await writer.install(await f.writePackage('2.0.0', { id }), { namespace: null, uiCapabilityApproved: true });
  assert.ok('ghost' in installed, JSON.stringify(installed));
  const healthy = installed.ghost;
  assert.ok(healthy.enabled && healthy.approval.state === 'approved');
  assert.equal(f.runtime.node.isRunningInstall(healthy), false);
  const relId = installedGhostPhysicalRelId(original);
  const journal = ownerScopedPath(f.profile, LOCAL_DATA_OWNER_ID, 'ghost-install-state',
    path.dirname(relId), '.pending-' + path.basename(relId) + '.json');
  const broken = '{"version":1}';
  await fs.writeFile(journal, broken);
  markGhostUnread(f.id, 'waiting for recovery', 123);
  if (running) await fs.rename(original.dir, path.join(f.profile, 'interrupted-backup'));
  const start = t.mock.method(f.runtime.node, 'startResident');
  const stamp = { dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 1 };
  const notify = createRosterChanged({ owner: () => stamp, runtime: () => f.runtime, held: () => false,
    publish: ghosts => assert.deepEqual(ghosts.map(installedGhostStoragePart), [installedGhostStoragePart(healthy)]),
    refresh: async ghosts => assert.deepEqual(ghosts.map(installedGhostStoragePart), [installedGhostStoragePart(healthy)]) });
  const response = await notify({ ownerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration });
  assert.equal(response?.status, 200);
  assert.equal(start.mock.callCount(), 1);
  await start.mock.calls[0]!.result;
  assert.ok(f.runtime.node.isRunningInstall(healthy));
  assert.deepEqual(await f.runtime.node.handleRequest(installedGhostStoragePart(healthy),
    { type: 'node-request', method: 'version' }), { ok: true, result: '2.0.0' });
  assert.equal(f.runtime.node.isRunningInstall(original), running);
  assert.equal(readGhostUnread(f.id)?.summary, 'waiting for recovery');
  assert.equal(await fs.readFile(journal, 'utf8'), broken);
});

test('a damaged journal waits for an unidentified backup or missing registered source', bounded, async t => {
  const f = await fixture(t);
  const old = await f.started();
  const target = await f.manager.install(await f.writePackage('2.0.0', { id: 'target' }), { namespace: null });
  assert.ok('ghost' in target);
  const relId = installedGhostPhysicalRelId(target.ghost);
  const journal = path.join(f.manager.approvalStateRoot(), path.dirname(relId), '.pending-target.json');
  await fs.writeFile(journal, '{');
  const backup = ownerScopedPath(f.profile, LOCAL_DATA_OWNER_ID, 'cindy-brain',
    '.cindy-updating-' + pluginInstallStoragePart(relId) + '-12345678');
  const stamp = { dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 1 };
  const published: string[][] = [];
  const notify = createRosterChanged({ owner: () => stamp, runtime: () => f.runtime, held: () => false,
    publish: ghosts => published.push(ghosts.map(installedGhostStoragePart)), refresh: () => undefined });
  const request = { ownerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
  const renameJournal = path.join(path.dirname(journal), '.pending-' + SIMULATOR_ID + '.json');
  await fs.writeFile(renameJournal, '{');
  assert.equal((await notify(request))?.status, 202);
  await fs.unlink(renameJournal);
  await fs.mkdir(backup);
  await fs.copyFile(path.join(old.dir, 'ghost.json'), path.join(backup, 'ghost.json'));
  assert.equal((await notify(request))?.status, 202);
  await fs.copyFile(path.join(target.ghost.dir, 'ghost.json'), path.join(backup, 'ghost.json'));
  const missing = path.join(f.profile, 'displaced-source');
  await fs.rename(old.dir, missing);
  assert.equal((await notify(request))?.status, 202);
  assert.ok(f.runtime.node.isRunningInstall(old));
  assert.deepEqual(published, []);
  await fs.rename(missing, old.dir);
  assert.equal((await notify(request))?.status, 200);
  assert.deepEqual(published, [[f.id]]);
  assert.deepEqual(await f.request('version'), { ok: true, result: '1.0.0' });
});

test('a late roster snapshot cannot overwrite a newer publication', async () => {
  const stamp = { dataOwnerId: LOCAL_DATA_OWNER_ID, ownerGeneration: 1 };
  const first = Promise.withResolvers<string[]>();
  let calls = 0;
  const published: string[][] = [];
  const runtime = { reconcileRoster: () => ++calls === 1 ? first.promise : Promise.resolve(['v2']),
    current: () => true, pluginPauseFailure: () => null };
  const notify = createRosterChanged({ runtime: () => runtime, held: () => false, owner: () => stamp,
    publish: ghosts => published.push(ghosts), refresh: () => undefined });
  const request = { ownerId: stamp.dataOwnerId, ownerGeneration: 1 };
  const earlier = notify(request);
  assert.equal((await notify(request))?.status, 200);
  first.resolve(['v1']);
  assert.equal((await earlier)?.status, 200);
  assert.deepEqual(published, [['v2']]);
});

test('configuration import re-enables an installed resident through the Host and starts its worker', bounded, async t => {
  const f = await fixture(t);
  await f.started();
  await f.runtime.setEnabled(f.id, false);
  const ghost = f.current();
  assert.equal(ghost.enabled, false);
  const server = createHostServer({ token: 'fixture', instanceId: 'test-host',
    setPluginEnabled: (id: string, enabled: boolean, approval?: string) => f.runtime.setEnabled(id, enabled, approval) });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const client = createHostClient({ baseUrl: 'http://127.0.0.1:' + addr.port, token: 'fixture', instanceId: 'test-host' });
  const source = snapshot({ plugins: [plugin({ ghostId: ghost.manifest.id })] });
  const plan = buildSetupPlan(planInputs({ snapshot: source, ghosts: [{ ghostId: ghost.manifest.id,
    namespace: null, enabled: false, instanceKey: f.id, builtin: false }] }));
  const starts = t.mock.method(f.runtime.node, 'startResident');
  const unexpected = () => { throw new Error('unexpected configuration action'); };
  const result = await applySetupPlan({ plan, snapshot: source, keys: new Set(plan.plugins.map(p => p.key)),
    approvedPluginKeys: new Set(), emit() {} }, { assertCurrent() {},
    findGhost: () => ({ instanceKey: f.id, enabled: false, approval: ghostInstallApprovalToken(ghost.approval) }),
    marketNames: unexpected, addMarketSource: unexpected, pluginDetail: unexpected, installPlugin: unexpected,
    windowPrompt: unexpected, installSkill: unexpected, setSkillEnabled: unexpected, findSkill: unexpected,
    settingsGroup: unexpected, pluginSetupMissing: unexpected, setPluginEnabled: hostSetupPluginEnable(client) });
  assert.equal(result.results[0]?.outcome, 'done');
  assert.ok(starts.mock.calls.length);
  await starts.mock.calls.at(-1)!.result;
  assert.ok(f.runtime.node.isRunningInstall(f.current()));
  assert.deepEqual(await f.request('version'), { ok: true, result: '1.0.0' });
});

async function holdApproval(f: Awaited<ReturnType<typeof fixture>>, run: () => Promise<void>) {
  const dir = path.join(path.dirname(f.manager.approvalStateRoot()), '.plugin-approval-locks');
  const peer = spawn(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('BEGIN IMMEDIATE'); process.send('ready'); process.on('disconnect', () => db.close());
  `, path.join(dir, (await fs.readdir(dir))[0]!)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const closed = once(peer, 'exit');
  try {
    await Promise.race([once(peer, 'message'), closed.then(() => { throw Error('lock holder exited'); })]);
    await run();
  } finally { if (peer.connected) peer.disconnect(); await closed; }
}

test('approval contention leaves a local plugin and its task untouched', bounded, async t => {
  const f = await fixture(t);
  const ghost = f.current();
  const raw = new Database(':memory:');
  raw.exec("CREATE TABLE sessions(id TEXT,title TEXT,status TEXT,updated_at INTEGER,source TEXT,hidden_at INTEGER); CREATE TABLE plugin_task_requests(id TEXT,plugin_id TEXT,operation TEXT,payload TEXT,revision INTEGER)");
  raw.prepare("INSERT INTO plugin_task_requests VALUES('task',?,'create','{}',1)").run(f.id);
  raw.pragma('query_only = ON');
  setCurrentDbClient({ drizzle: drizzle(raw) } as unknown as Parameters<typeof setCurrentDbClient>[0], LOCAL_DATA_OWNER_ID);
  t.after(() => { clearCurrentDbClient(); raw.close(); });
  const manifest = path.join(ghost.dir, 'ghost.json');
  const initial = await fs.readFile(manifest);
  const stops = t.mock.method(f.runtime.node, 'stopAndWait');
  await holdApproval(f, async () => {
    let last = performance.now(), largestGap = 0;
    const sample = () => { const now = performance.now(); largestGap = Math.max(largestGap, now - last); last = now; };
    const timer = setInterval(sample, 25);
    try { await assert.rejects(f.runtime.uninstall(f.id, ghostInstallApprovalToken(ghost.approval), () => {}), /busy/); }
    finally { clearInterval(timer); }
    sample();
    assert.ok(largestGap < 500, `Host event loop stalled for ${largestGap} ms`);
  });
  assert.equal(stops.mock.callCount(), 0);
  assert.deepEqual(raw.prepare('SELECT payload,revision FROM plugin_task_requests').get(), { payload: '{}', revision: 1 });
  assert.deepEqual(await fs.readFile(manifest), initial);
  assert.deepEqual(f.current().approval, ghost.approval);
  assert.equal(f.manager.hasPendingMutationRecovery(), false);
});

test('approval contention reconciles the current installation on rescan', bounded, async t => {
  const f = await fixture(t);
  const id = installedGhostPhysicalRelId(f.current());
  const receipts = new GhostInstallReceiptStore(() => f.manager.approvalStateRoot());
  await receipts.writePendingMutation(id, { kind: 'uninstall', approval: ghostInstallApprovalToken(f.current().approval) });
  const enumerationBeforeRemoval = receipts.listPendingMutationIdsSync();
  let cold!: ReturnType<typeof createHostGhostManager>;
  await holdApproval(f, async () => {
    cold = createHostGhostManager({ userDataDir: f.profile, ownerId: LOCAL_DATA_OWNER_ID });
    t.after(() => cold.disposeNotificationIndex());
    assert.equal(cold.hasPendingMutationRecovery(), true);
    receipts.clearPendingMutationSync(id);
  });
  const next = await f.update('2.0.0');
  await holdApproval(f, async () => {
    await cold.retryInterruptedMutationsAfterDbReady();
    assert.equal(cold.hasPendingMutationRecovery(), true);
  });
  t.mock.method(GhostInstallReceiptStore.prototype, 'listPendingMutationIdsSync', () => enumerationBeforeRemoval, { times: 1 });
  await cold.retryInterruptedMutationsAfterDbReady();
  assert.equal(cold.hasPendingMutationRecovery(), false);
  assert.deepEqual(cold.list().find(item => item.dir === next.dir)?.approval, next.approval);
  assert.equal(cold.findInstalledInstance(f.id)?.enabled, true);
});

for (const kind of ['legacy', 'previous revision']) {
  test(`retained uninstall intent (${kind}) keeps the approved resident callable`, bounded, async t => {
    const f = await fixture(t);
    const previous = ghostInstallApprovalToken(f.current().approval);
    const next = await f.update('2.0.0');
    const id = installedGhostPhysicalRelId(next);
    const receipts = new GhostInstallReceiptStore(() => f.manager.approvalStateRoot());
    const file = receipts.pendingMutationPath(id);
    const journal = JSON.stringify({ version: 2, kind: 'uninstall', id, trashId: crypto.randomUUID(),
      ...(kind === 'legacy' ? {} : { approval: previous }) });
    await fs.writeFile(file, journal);
    let cold!: ReturnType<typeof createHostGhostManager>;
    await holdApproval(f, async () => {
      cold = createHostGhostManager({ userDataDir: f.profile, ownerId: LOCAL_DATA_OWNER_ID });
      t.after(() => cold.disposeNotificationIndex());
      assert.equal(cold.hasPendingMutationRecovery(), true);
    });
    await cold.retryInterruptedMutationsAfterDbReady();
    const runtime = await f.runtimeFor(cold);
    t.after(() => runtime.close());
    await runtime.reconcile();
    assert.deepEqual(await runtime.node.handleRequest(f.id, { type: 'node-request', method: 'version' }), { ok: true, result: '2.0.0' });
    assert.deepEqual(cold.findInstalledInstance(f.id)?.approval, next.approval);
    assert.equal(await fs.readFile(file, 'utf8'), journal);
  });
}

test('approval contention covers aliases of the same physical root', bounded, async t => {
  const f = await fixture(t);
  const root = f.manager.approvalStateRoot();
  const link = path.join(f.profile, 'approval-alias');
  await fs.symlink(root, link, 'junction');
  await holdApproval(f, async () => {
    for (const alias of [link, path.join(path.dirname(root), path.basename(root).toUpperCase())]) {
      if (!syncFs.existsSync(alias)) continue;
      assert.throws(() => { using lock = acquireApprovalLockSync(alias, installedGhostPhysicalRelId(f.current())); }, /busy/);
    }
  });
});

for (const scenario of ['before-start', 'before-lock', 'unchanged', 'legacy'] as const) {
  test('Host uninstall checks the corrupt receipt before changing tasks: ' + scenario, bounded, async t => {
    const f = await fixture(t);
    const ghost = f.current();
    const relId = installedGhostPhysicalRelId(ghost);
    const receiptRoot = f.manager.approvalStateRoot();
    const receipts = new GhostInstallReceiptStore(() => receiptRoot);
    const receipt = path.join(receiptRoot, relId + '.json');
    const workerFile = path.join(ghost.dir, 'worker.cjs');
    const originalWorker = await fs.readFile(workerFile);
    const original = '{invalid-a';
    const replacement = '{invalid-b';
    await fs.writeFile(receipt, original);
    const approval = receipts.read(relId);
    assert.ok(approval.state === 'invalid' && approval.fingerprint);

    const raw = new Database(':memory:');
    const db = { drizzle: drizzle(raw) } as unknown as Parameters<typeof setCurrentDbClient>[0];
    setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
    t.after(() => { clearCurrentDbClient(db); raw.close(); });
    raw.exec(
      'CREATE TABLE sessions(id TEXT,title TEXT,status TEXT,updated_at INTEGER,source TEXT,hidden_at INTEGER); ' +
      'CREATE TABLE plugin_task_requests(id TEXT,plugin_id TEXT,operation TEXT,payload TEXT,revision INTEGER); ' +
      "INSERT INTO sessions VALUES('task','Fixture','idle',1,'plugin',1)",
    );
    raw.prepare("INSERT INTO plugin_task_requests VALUES('task',?,'create','{}',1), ('grant',?,'imPermission','{}',1)")
      .run(f.id, f.id);
    const readTask = () => raw.prepare('SELECT hidden_at FROM sessions WHERE id = ?').get('task');
    const readOwnership = () => raw.prepare('SELECT payload,revision FROM plugin_task_requests ORDER BY id').all();
    const initialOwnership = readOwnership();
    const stops = t.mock.method(f.runtime.node, 'stopAndWait');
    const withApprovalLock = f.manager.withInstallApprovalLock.bind(f.manager);
    const lock = t.mock.method(f.manager, 'withInstallApprovalLock', <T>(id: string, run: () => Promise<T>) => {
      if (scenario === 'before-lock') syncFs.writeFileSync(receipt, replacement);
      return withApprovalLock(id, run);
    });
    if (scenario === 'before-start' || scenario === 'legacy') await fs.writeFile(receipt, replacement);
    const removal = f.runtime.uninstall(f.id, 'invalid', () => {}, scenario === 'legacy' ? undefined : approval.fingerprint);

    if (scenario === 'before-start' || scenario === 'before-lock' || scenario === 'legacy') {
      await assert.rejects(removal, { code: 'PRECONDITION_FAILED' });
      assert.equal(lock.mock.callCount(), scenario === 'before-lock' ? 1 : 0);
      assert.equal(stops.mock.callCount(), 0);
      assert.deepEqual(readTask(), { hidden_at: 1 });
      assert.deepEqual(readOwnership(), initialOwnership);
      assert.deepEqual(await fs.readFile(workerFile), originalWorker);
      assert.equal(await fs.readFile(receipt, 'utf8'), replacement);
      assert.equal(receipts.readPendingMutationSync(relId).state, 'missing');
    } else {
      await removal;
      assert.deepEqual(readTask(), { hidden_at: null });
      assert.deepEqual(readOwnership(), [
        { payload: '{"ownershipRevoked":true}', revision: 2 },
        { payload: '{"ownershipRevoked":true}', revision: 2 },
      ]);
      await assert.rejects(fs.stat(ghost.dir), { code: 'ENOENT' });
      if (scenario === 'unchanged') {
        await assert.rejects(fs.stat(receipt), { code: 'ENOENT' });
        assert.equal(receipts.readPendingMutationSync(relId).state, 'missing');
      }
    }
  });
}

function remoteUninstallFixture(t: TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const id = installedGhostPhysicalRelId(f.current());
  const receiptPath = path.join(f.manager.approvalStateRoot(), ...id.split('/').slice(0, -1), id.split('/').at(-1) + '.json');
  const db = { drizzle: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  } } as unknown as Parameters<typeof setCurrentDbClient>[0];
  setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
  t.after(() => clearCurrentDbClient(db));
  const remote = createHostRemotePluginManagement({
    runtime: f.runtime,
    capture: () => () => true,
    captureLink: () => () => true,
    captureReceipt: () => () => true,
  });
  t.after(() => remote.invalidate());
  const invoke = async (actionId: string, input: Record<string, unknown>) => (await remote.provider.invoke(
    { controllerDeviceId: 'peer' } as never,
    {
      collectionId: 'plugins', actionId, client: { protocolVersion: 1, primitives: ['action'] },
      ...(actionId === 'management:begin' ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id: f.id } } : {}),
      input,
    },
  )).result;
  return { id, receiptPath, remote, invoke };
}

test('remote uninstall revokes a corrupt approval receipt only under the confirmed fingerprint', bounded, async t => {
  const f = await fixture(t);
  const boot = f.current();
  const { id, receiptPath, remote, invoke } = remoteUninstallFixture(t, f);
  await fs.writeFile(receiptPath, '{invalid');
  await f.runtime.reconcile();
  const corrupt = f.current();
  assert.equal(ghostInstallApprovalToken(corrupt.approval), 'invalid');
  assert.match((corrupt.approval as { fingerprint?: string }).fingerprint ?? '', /^[a-f0-9]{64}$/);
  const snapshot = await invoke('management:snapshot', { read: 'installed' }) as { ghosts: Array<{ instanceKey: string; approval: { state: string; fingerprint?: string } }> };
  const seen = snapshot.ghosts.find(row => row.instanceKey === f.id)!;
  assert.equal(seen.approval.state, 'invalid');
  const token = 'invalid:' + seen.approval.fingerprint;
  const response = await invoke('management:begin', {
    operationId: 'corrupt-uninstall', kind: 'uninstall', expectedInstalledApproval: token,
  }) as { operationId: string };
  await remote.drain();
  const settled = await invoke('management:operation', { operationId: response.operationId }) as { phase?: string };
  assert.equal(settled.phase, 'succeeded');
  await assert.rejects(fs.stat(receiptPath), { code: 'ENOENT' });
  await assert.rejects(fs.stat(new GhostInstallReceiptStore(() => f.manager.approvalStateRoot()).pendingMutationPath(id)), { code: 'ENOENT' });
  await assert.rejects(fs.stat(boot.dir), { code: 'ENOENT' });
  const reinstalled = await f.manager.install(await f.writePackage('2.0.0'), { namespace: null, uiCapabilityApproved: true });
  assert.ok('ghost' in reinstalled, JSON.stringify(reinstalled));
  assert.deepEqual(reinstalled.ghost.approval.state, 'approved');
});

test('remote uninstall rejects a confirmed corrupt receipt replaced before begin', bounded, async t => {
  const f = await fixture(t);
  const { receiptPath, invoke } = remoteUninstallFixture(t, f);
  await fs.writeFile(receiptPath, '{invalid');
  await f.runtime.reconcile();
  const snapshot = await invoke('management:snapshot', { read: 'installed' }) as { ghosts: Array<{ instanceKey: string; approval: { fingerprint?: string } }> };
  const token = 'invalid:' + snapshot.ghosts.find(row => row.instanceKey === f.id)!.approval.fingerprint;
  const published = await f.update('2.0.0');
  assert.equal(published.approval.state, 'approved');
  const replacement = '{broken-replacement';
  await fs.writeFile(receiptPath, replacement);
  await assert.rejects(invoke('management:begin', {
    operationId: 'stale-uninstall', kind: 'uninstall', expectedInstalledApproval: token,
  }), (error: { code?: string }) => error.code === 'NOT_FOUND');
  assert.equal(await fs.readFile(receiptPath, 'utf8'), replacement);
  assert.equal(f.current().manifest.version, '2.0.0');
  assert.ok((await f.manager.list()).some(ghost => ghost.dir === f.current().dir));
});

test('remote uninstall rejects a confirmed corrupt receipt whose bytes changed', bounded, async t => {
  const f = await fixture(t);
  const { receiptPath, invoke } = remoteUninstallFixture(t, f);
  await fs.writeFile(receiptPath, '{invalid-a');
  await f.runtime.reconcile();
  const snapshot = await invoke('management:snapshot', { read: 'installed' }) as { ghosts: Array<{ instanceKey: string; approval: { fingerprint?: string } }> };
  const token = 'invalid:' + snapshot.ghosts.find(row => row.instanceKey === f.id)!.approval.fingerprint;
  await fs.writeFile(receiptPath, '{invalid-b');
  await assert.rejects(invoke('management:begin', {
    operationId: 'changed-uninstall', kind: 'uninstall', expectedInstalledApproval: token,
  }), (error: { code?: string }) => error.code === 'NOT_FOUND');
  assert.equal(await fs.readFile(receiptPath, 'utf8'), '{invalid-b');
  assert.ok((await f.manager.list()).some(ghost => ghost.dir === f.current().dir));
});

test('remote uninstall without a fingerprint preserves the package and corrupt receipt', bounded, async t => {
  const f = await fixture(t);
  const boot = f.current();
  const { receiptPath, remote, invoke } = remoteUninstallFixture(t, f);
  await fs.writeFile(receiptPath, '{invalid');
  await f.runtime.reconcile();
  const response = await invoke('management:begin', {
    operationId: 'legacy-uninstall', kind: 'uninstall', expectedInstalledApproval: 'invalid',
  }) as { operationId: string };
  await remote.drain();
  const settled = await invoke('management:operation', { operationId: response.operationId }) as { phase?: string };
  assert.equal(settled.phase, 'failed');
  assert.equal(await fs.readFile(receiptPath, 'utf8'), '{invalid');
  assert.ok((await fs.stat(boot.dir)).isDirectory());
});

test('an approved legacy market installation keeps its worker, receipt and settings after a sibling uninstall', bounded, async t => {
  const f = await fixture(t, { badge: true, panel: { html: 'panel.html' } });
  const original = f.current();
  const other = await f.manager.install(await f.writePackage('1.0.0', { id: 'market-sibling' }),
    { namespace: null, uiCapabilityApproved: true });
  assert.ok('ghost' in other);
  const rows = [original, other.ghost].map(ghost => {
    const sha256 = f.manager.approvedInstallEvidence(installedGhostStoragePart(ghost))?.packageSha256;
    assert.ok(sha256);
    return { ghostId: ghost.manifest.id, pluginId: 'market-' + ghost.manifest.id, releaseId: 'original-release',
      sha256, version: ghost.manifest.version, source: 'market', scope: 'public', organizationId: null,
      installed: true, updatedAt: '2026-01-01T00:00:00Z' };
  });
  const ownerPath = (...parts: string[]) => ownerScopedPath(f.profile, LOCAL_DATA_OWNER_ID, ...parts);
  const marketFile = ownerPath('plugin-market', 'ledger.v1.json');
  await fs.mkdir(path.dirname(marketFile), { recursive: true });
  const initial = JSON.stringify({ schemaVersion: 1,
    installations: Object.fromEntries(rows.map(row => [row.ghostId, row])), defaultInstallOptOuts: {} });
  await fs.writeFile(marketFile, initial);
  const ledger = new PluginMarketLedger(marketFile);
  const kv = createGhostKvStore({ getRootDir: () => ownerPath('ghost-kv') });
  kv.write(f.id, { language: 'zh' });
  const receipt = path.join(f.manager.approvalStateRoot(), installedGhostPhysicalRelId(original) + '.json');
  const readBytes = () => Promise.all([receipt, path.join(original.dir, 'worker.cjs'), ownerPath('ghost-kv', f.id + '.json')]
    .map(file => fs.readFile(file)));
  markGhostUnread(f.id, 'existing', 1234);
  const unread = readGhostUnread(f.id);
  assert.ok(unread);
  const before = await readBytes();
  await f.runtime.reconcile();
  assert.equal(await fs.readFile(marketFile, 'utf8'), initial);
  assert.deepEqual(await f.request('version'), { ok: true, result: '1.0.0' });
  const identity = await f.request('identity');
  const db = { drizzle: {
    select: () => ({ from: () => ({ innerJoin: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [] }) }) }) }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  } } as unknown as Parameters<typeof setCurrentDbClient>[0];
  setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
  t.after(() => clearCurrentDbClient(db));
  const uninstall = () => f.runtime.uninstall(installedGhostStoragePart(other.ghost),
    ghostInstallApprovalToken(other.ghost.approval), () => {});
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.send('locked');
    process.once('disconnect', () => db.close());
  `, path.join(path.dirname(marketFile), 'ledger-write-lock.sqlite')], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const closed = once(holder, 'exit');
  try {
    await Promise.race([once(holder, 'message'), closed.then(() => { throw new Error('Lock holder exited'); })]);
    const siblingsBefore = await fs.readdir(path.dirname(marketFile));
    const stops = t.mock.method(f.runtime.node, 'stopAndWait');
    const lockContended = Promise.withResolvers<void>();
    const exec = DatabaseSync.prototype.exec;
    const observeLock = t.mock.method(DatabaseSync.prototype, 'exec', function(this: DatabaseSync, sql: string) {
      try {
        return exec.call(this, sql);
      } catch (error) {
        if (sql === 'BEGIN IMMEDIATE' && (error as { errcode?: number }).errcode === 5) lockContended.resolve();
        throw error;
      }
    });
    const start = performance.now();
    try {
      const refused = assert.rejects(uninstall(), /market ledger is busy/);
      const [answer] = await Promise.all([
        Promise.race([
          lockContended.promise.then(() => f.request('identity')),
          refused.then(() => null),
        ]),
        refused,
      ]);
      assert.deepEqual(answer, identity, 'Sibling worker should respond while Host is waiting for the market ledger lock');
      assert.ok(performance.now() - start >= 3000);
    } finally { observeLock.mock.restore(); }
    assert.equal(stops.mock.callCount(), 0);
    assert.deepEqual((await fs.readdir(path.dirname(marketFile))).sort(), siblingsBefore.sort());
    assert.ok((await fs.stat(other.ghost.dir)).isDirectory());
    assert.equal(await fs.readFile(marketFile, 'utf8'), initial);
    assert.equal(ledger.isDefaultInstallSuppressed(LOCAL_DATA_OWNER_ID, rows[1]!.pluginId), false);
  } finally {
    if (holder.connected) holder.disconnect();
    await closed;
  }
  await uninstall();
  assert.equal(ledger.isDefaultInstallSuppressed(LOCAL_DATA_OWNER_ID, rows[1]!.pluginId), true);
  assert.equal(ledger.installationForGhost(other.ghost.manifest.id)?.installed, false);
  assert.deepEqual(ledger.installationForGhost(original.manifest.id), rows[0]);
  assert.equal(f.current().enabled, true);
  assert.equal(f.current().approval.state, 'approved');
  assert.deepEqual(await readBytes(), before);
  assert.deepEqual(readGhostUnread(f.id), unread);
  assert.deepEqual(await f.request('identity'), identity);
  assert.deepEqual(await f.request('version'), { ok: true, result: '1.0.0' });
});

test('stage5 install binds the inspected bytes to an admitted profile and preserves an existing approval', bounded, async t => {
  const f = await fixture(t);
  const original = f.current();
  const file = await f.writePackage('2.0.0');
  const inspection = await f.manager.inspect(file);
  assert.ok(!('rejection' in inspection));
  const profile = await fs.realpath(f.profile);
  let admitted = false;
  const domain = createHostPluginLifecycle({
    runtime: f.runtime, seedRoots: () => [], provisionIdentity: () => null,
    log: silentLog, packaged: true,
    admission: () => admitted ? { profile, assertCurrent() { assert.ok(admitted); } } : null,
  });
  const prompt = Object.assign(async () => true, { uiCapabilityApproval: true });
  const options = { expectedPackageSha256: inspection.packageSha256, enable: true };
  await assert.rejects(async () => domain.install(file, options, prompt), /handover/);
  admitted = true;
  await assert.rejects(domain.install(file, { ...options, expectedPackageSha256: '0'.repeat(64) }, prompt));
  assert.deepEqual(f.current().approval, original.approval);
  const writeReceipt = GhostInstallReceiptStore.prototype.write;
  const revoke = t.mock.method(GhostInstallReceiptStore.prototype, 'write',
    function (this: GhostInstallReceiptStore, ...args: Parameters<typeof writeReceipt>) {
      admitted = false;
      return writeReceipt.apply(this, args);
    });
  await assert.rejects(domain.install(file, options, prompt));
  assert.equal(revoke.mock.callCount(), 1);
  revoke.mock.restore();
  assert.deepEqual(f.manager.list().map(item => item.approval), [original.approval]);
  admitted = true;
  const { ghost } = await domain.install(file, options, prompt);
  assert.equal(ghost.manifest.version, '2.0.0');
  assert.equal(ghost.approval.state, 'approved');
  assert.notEqual(ghost.dir, original.dir);
  assert.deepEqual(f.current().approval, original.approval);
});

test('stage5 restores a removed bundled plugin from the trusted seed and preserves its sibling', bounded, async t => {
  const cleanup = lifoCleanup(t);
  const f = await fixture(cleanup);
  const roots = [path.join(f.profile, 'seeds')];
  const id = 'builtin-fixture';
  const source = path.join(roots[0]!, id);
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, 'ghost.json'), JSON.stringify({ ...manifest('2.0.0', {}), id }));
  await fs.writeFile(path.join(source, 'main.js'), '');
  await fs.writeFile(path.join(source, 'worker.cjs'), worker('2.0.0'));
  const manager = createHostGhostManager({ userDataDir: f.profile, ownerId: LOCAL_DATA_OWNER_ID, trustedSeedRoots: roots });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await f.runtimeFor(manager);
  cleanup.after(() => runtime.close());
  const root = runtime.root('cindy-brain');
  const prior = f.current().approval;
  recordBuiltinTombstone(root, id);
  let available = false;
  const domain = createHostPluginLifecycle({ runtime, seedRoots: () => roots, provisionIdentity: () => null,
    packaged: false, log: silentLog, admission: () => available ? { profile: syncFs.realpathSync.native(f.profile), assertCurrent() {} } : null });
  await assert.rejects(domain.restoreBuiltin(id), /handover/);
  assert.ok(readBuiltinTombstones(root).includes(id));
  available = true;
  await domain.restoreBuiltin(id);
  assert.ok(!readBuiltinTombstones(root).includes(id));
  const installed = manager.list().find(row => row.manifest.id === id);
  assert.ok(installed?.enabled && installed.approval.state === 'approved');
  assert.deepEqual(await runtime.node.handleRequest(installedGhostStoragePart(installed), { type: 'node-request', method: 'version' }), { ok: true, result: '2.0.0' });
  assert.deepEqual(f.current().approval, prior);
});

async function sourceUpdateFixture(t: TestContext, user?: User) {
  const cleanup = lifoCleanup(t);
  const f = await fixture(cleanup, {}, undefined, false, 'agent-forge', user?.id, user);
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const ownerId = user?.id ?? LOCAL_DATA_OWNER_ID;
  const opened = await openOwnerDatabase({ userDataDir: f.profile, ownerId,
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(db, ownerId);
  cleanup.after(() => { clearCurrentDbClient(db); opened.db.close(); });
  const lease = { active: true };
  const domain = createHostPluginLifecycle({ runtime: f.runtime, seedRoots: () => [], provisionIdentity: () => null, packaged: true,
    log: silentLog, admission: () => ({ profile: syncFs.realpathSync.native(f.profile), assertCurrent() { assert.ok(lease.active); } }) });
  return { f, domain, lease };
}

test('stage5 root update archives the previous source data only after a current confirmation', bounded, async t => {
  const { f, domain, lease } = await sourceUpdateFixture(t);
  const bytes = '{"oldSource":true}';
  const kv = f.runtime.root('ghost-kv');
  await fs.mkdir(kv, { recursive: true });
  const old = path.join(kv, f.id + '.json');
  await fs.writeFile(old, bytes);
  const file = await f.writePackage('2.0.0');
  const probe = await f.manager.inspect(file);
  assert.ok(!('rejection' in probe));
  const options = { expectedInstalledInstanceId: f.id, expectedPackageSha256: probe.packageSha256,
    expectedInstalledApproval: ghostInstallApprovalToken(f.current().approval) };
  await assert.rejects(domain.update(file, options, async () => { lease.active = false; return true; }));
  assert.equal(await fs.readFile(old, 'utf8'), bytes);
  assert.equal(ghostInstallApprovalToken(f.current().approval), options.expectedInstalledApproval);
  lease.active = true;
  const result = await domain.update(file, options, Object.assign(async () => true, { uiCapabilityApproval: true }));
  assert.equal(result.ghost.manifest.version, '2.0.0');
  assert.equal(result.ghost.namespace, null);
  await assert.rejects(fs.stat(old), { code: 'ENOENT' });
  const archived = (await fs.readdir(kv)).filter(id => id.endsWith('.json'));
  assert.equal(archived.length, 1);
  assert.equal(await fs.readFile(path.join(kv, archived[0]!), 'utf8'), bytes);
});

async function marketReplacementFixture(t: TestContext) {
  const { f, domain, lease } = await sourceUpdateFixture(t);
  const original = f.current();
  const ledger = new PluginMarketLedger(f.runtime.root('plugin-market', 'ledger.v1.json'));
  ledger.upsertInstallation({ ghostId: original.manifest.id, namespace: null, pluginId: 'local-test', releaseId: 'r2',
    version: original.manifest.version, sha256: 'custom-unverified', source: 'git-market', scope: 'public', organizationId: null,
    installed: true, updatedAt: new Date().toISOString() });
  const target = { ghostId: original.manifest.id, namespace: null };
  const prior = ledger.installationForPlugin(target);
  assert.equal(prior?.installed, true);
  const nextFile = await f.writePackage('3.0.0');
  const next = await f.manager.inspect(nextFile);
  assert.ok(!('rejection' in next));
  const selection = { expectedInstalledInstanceId: f.id, expectedPackageSha256: next.packageSha256, expectedInstalledApproval: ghostInstallApprovalToken(original.approval) };
  const consent = Object.assign(async () => true, { uiCapabilityApproval: true });
  return { f, lease, ledger, target, prior, original, apply: () => domain.update(nextFile, selection, consent) };
}

test('stage5 market replacement preserves the previous version on lease loss', bounded, async t => {
  const { f, lease, ledger, target, prior, original, apply } = await marketReplacementFixture(t);
  const write = GhostInstallReceiptStore.prototype.write;
  const revoked = t.mock.method(GhostInstallReceiptStore.prototype, 'write',
    function (this: GhostInstallReceiptStore, ...args: Parameters<typeof write>) {
      lease.active = false;
      return write.apply(this, args);
    });
  await assert.rejects(apply());
  assert.equal(revoked.mock.callCount(), 1);
  revoked.mock.restore();
  assert.deepEqual(ledger.installationForPlugin(target), prior);
  const disk = new GhostInstallReceiptStore(() => f.manager.approvalStateRoot()).read(installedGhostPhysicalRelId(original));
  assert.ok(disk.state === 'approved' && original.approval.state === 'approved');
  assert.equal(disk.receipt.revision, original.approval.revision);
  assert.equal(JSON.parse(await fs.readFile(path.join(original.dir, 'ghost.json'), 'utf8')).version, original.manifest.version);
  lease.active = true;
  await f.manager.retryInterruptedMutationsAfterDbReady();
  assert.equal(f.current().manifest.version, original.manifest.version);
  assert.deepEqual(f.current().approval, original.approval);
});

test('stage5 market replacement recovers the ledger from a committed receipt', bounded, async t => {
  const { f, ledger, target, prior, apply } = await marketReplacementFixture(t);
  const settlement = t.mock.method(PluginMarketLedger.prototype, 'settleReplacedRoute', () => { throw new Error('ledger offline'); });
  await apply();
  assert.ok(settlement.mock.callCount() > 0);
  assert.deepEqual(ledger.installationForPlugin(target), prior);
  settlement.mock.restore();
  await f.manager.retryInterruptedMutationsAfterDbReady();
  assert.equal(ledger.installationForPlugin(target)?.installed, false);
  assert.equal(f.current().manifest.version, '3.0.0');
  assert.equal(f.current().approval.state, 'approved');
});

test('stage5 retries the current owner’s legacy package without moving another owner’s installation', bounded, async t => {
  const f = await fixture(t, {}, undefined, false, undefined, 'fixture-owner');
  const id = 'legacy-fixture';
  const source = f.runtime.root('brain', id);
  const other = ownerScopedPath(f.profile, 'fixture-other', 'brain', id);
  const bytes = JSON.stringify({ ...manifest('2.0.0', {}), id });
  for (const dir of [source, other]) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'ghost.json'), bytes);
    await fs.writeFile(path.join(dir, 'worker.cjs'), worker('2.0.0'));
    await fs.writeFile(path.join(dir, 'main.js'), '');
  }
  const domain = createHostPluginLifecycle({ runtime: f.runtime, seedRoots: () => [], provisionIdentity: () => null, packaged: false,
    log: silentLog, admission: () => ({ profile: syncFs.realpathSync.native(f.profile), assertCurrent() {} }) });
  assert.equal(domain.recoveryStatus().canRetry, true);
  await domain.retryLegacyRecovery();
  await assert.rejects(fs.stat(source), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(other, 'ghost.json'), 'utf8'), bytes);
  assert.equal(f.manager.list().find(row => row.manifest.id === id)?.approval.state, 'approved');
});

test('stage5 installs a reviewed server release and a pinned Git package without external connections', bounded, async t => {
  const f = await fixture(t);
  const dir = f.runtime.root('plugin-market');
  const ledger = new PluginMarketLedger(path.join(dir, 'ledger.v1.json'));
  const domain = createHostPluginLifecycle({ runtime: f.runtime, seedRoots: () => [], provisionIdentity: () => null, packaged: true,
    log: silentLog, admission: () => ({ profile: syncFs.realpathSync.native(f.profile), assertCurrent() {} }) });
  const id = 'c' + 'a'.repeat(24), releaseId = 'c' + 'b'.repeat(24), ghostId = 'server-fixture';
  const version = '2.0.0', bytes = await fs.readFile(await f.writePackage(version, { id: ghostId }));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const ticket = { url: 'https://objects.invalid/test', expiresAt: new Date(Date.now() + 60000).toISOString(),
    pluginId: id, ghostId, releaseId, namespace: null, sizeBytes: bytes.length, sha256 };
  const detail = { id, ghostId, scope: 'public', namespace: null, organizationId: null, defaultInstall: false,
    currentRelease: { id: releaseId, sha256, sizeBytes: bytes.length, version, manifest: manifest(version, { id: ghostId }) } };
  const access = { api: { resolve: async () => ({ results: [{ status: 'available', key: 'selected', plugin: detail }] }),
    detail: async () => detail, download: async () => ticket }, endpoint: () => 'https://market.invalid',
    fetch: async () => new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } }) } as unknown as Parameters<typeof domain.installMarket>[3];
  const consent = Object.assign(async () => true, { uiCapabilityApproval: true });
  const options = { expectedReleaseId: releaseId, allowSourceReplacement: false };
  ticket.sha256 = '0'.repeat(64);
  await assert.rejects(domain.installMarket(id, options, consent, access), /metadata changed/);
  assert.equal(ledger.installationForPlugin({ ghostId, namespace: null }), null);
  ticket.sha256 = sha256;
  const server = await domain.installMarket(id, options, consent, access);
  assert.equal(server.ghost.approval.state, 'approved');
  assert.equal(ledger.installationForPlugin({ ghostId, namespace: null })?.sha256, sha256);

  const gitId = 'git-fixture', name = 'hub';
  const source = { type: 'git' as const, url: 'https://example.invalid/fixtures/hub.git', sparsePaths: [] };
  const slot = path.join(dir, 'sources', marketCloneSlug(name, source));
  const root = path.join(slot, 'versions', 'fixture');
  const plugin = path.join(root, 'p'), catalog = path.join(root, '.agents', 'plugins');
  await fs.mkdir(plugin, { recursive: true }); await fs.mkdir(catalog, { recursive: true });
  await fs.writeFile(path.join(catalog, 'marketplace.json'), JSON.stringify({ name, plugins: [{ name: gitId, source: 'p' }] }));
  const raw = manifest(version, { id: gitId });
  await fs.writeFile(path.join(plugin, 'ghost.json'), JSON.stringify(raw));
  await fs.writeFile(path.join(plugin, 'main.js'), '');
  await fs.writeFile(path.join(plugin, 'worker.cjs'), worker(version));
  const git = (...args: string[]) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=fixture@example.invalid', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'synthetic source');
  const revision = git('rev-parse', 'HEAD');
  const key = createMarketSourceIdOf(path.join(dir, SOURCE_ID_KEY_DIR));
  await key.prepare!();
  await writeFetchIdentity(root, { resolved: source.url, revision, sourceKey: marketSourceKey(source), sourceIdOf: key });
  await fs.writeFile(path.join(slot, 'current'), 'fixture');
  const store = new MarketSourceStore(path.join(dir, 'sources.v1.json'));
  store.add({ name, source, addedAt: new Date().toISOString(), lastSyncedAt: null, lastRevision: '0'.repeat(40) });
  const expected = await discoverMarketplace(root);
  assert.ok(expected.ok);
  const selection = { ...options, expectedManifest: expected.marketplace.plugins[0]!.manifest, expectedReleaseId: customMarketReleaseId(name, gitId, version) };
  const keyId = customMarketPluginId(name, gitId);
  await assert.rejects(domain.installMarket(keyId, selection, consent, access), /revision changed/);
  store.update(name, { lastRevision: revision });
  await fs.writeFile(path.join(plugin, 'worker.cjs'), worker('different'));
  await assert.rejects(domain.installMarket(keyId, selection, consent, access), /revision changed/);
  assert.equal(ledger.installationForPlugin({ ghostId: gitId, namespace: null }), null);
  git('restore', 'p/worker.cjs');
  const result = await domain.installMarket(keyId, selection, consent, access);
  assert.equal(result.ghost.approval.state, 'approved');
  const row = ledger.installationForPlugin({ ghostId: gitId, namespace: null });
  assert.equal(row?.source, 'git-market');
  assert.equal(row?.sourceIdBinding?.approval, ghostInstallApprovalToken(result.ghost.approval));
});

async function enterpriseMarketFixture(t: TestContext, bridge = false) {
  const orgId = 'org-fixture', namespace = 'fixture-acme';
  const user: User = { id: 'fixture-enterprise-member', name: 'Fixture', avatar: null, email: null,
    defaultModel: '', defaultEffort: '', membershipKind: 'org', membershipRole: 'member', orgId,
    orgName: 'Fixture', orgSlug: namespace, orgLogoUrl: null, passportId: 'fixture-passport' };
  const { f, domain } = await sourceUpdateFixture(t, user);
  const id = 'c' + 'a'.repeat(24), ghostId = 'enterprise-fixture';
  const target = { ghostId, namespace };
  const ledger = new PluginMarketLedger(f.runtime.root('plugin-market', 'ledger.v1.json'));
  const management = { byokManaged: true as const, byokBindingId: 'c' + 'd'.repeat(24), byokBindingProviderIds: ['byok-fixture'] };
  type Prompt = Parameters<typeof domain.installMarket>[2];
  const install = async (version: string, releaseDigit: string, existing?: InstalledGhost, options?: {
    hosts?: string[];
    prompt?: Prompt;
  }) => {
    const releaseId = 'c' + releaseDigit.repeat(24);
    const extra = { id: ghostId, ...(bridge ? {
      confirm: true, network: { hosts: options?.hosts ?? ['downloads.factory.ai'] },
      node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'on-demand', entries: ['bridge.cjs'] },
      harnesses: [{ id: 'bridge', name: 'Bridge', protocol: 'acp', entry: 'bridge.cjs',
        byokModelRelay: { protocol: 'anthropic-messages' } }],
    } : {}) };
    const file = bridge ? await writeTestCindyPackage(path.join(f.profile, 'bridge-' + version + '.cindy'),
      manifest(version, extra), { 'main.js': '', 'worker.cjs': worker(version), 'bridge.cjs': '' })
      : await f.writePackage(version, extra);
    const bytes = await fs.readFile(file);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const detail = { id, ghostId, scope: 'organization', namespace, organizationId: orgId, defaultInstall: false,
      currentRelease: { id: releaseId, sha256, sizeBytes: bytes.length, version, manifest: manifest(version, extra) } };
    const access = {
      api: { resolve: async () => ({ results: [{ status: 'available', key: 'selected', plugin: detail }] }),
        detail: async () => detail, download: async () => ({ url: 'https://objects.invalid/byok-fixture',
          expiresAt: new Date(Date.now() + 60000).toISOString(), pluginId: id, ghostId, releaseId, namespace, sizeBytes: bytes.length, sha256 }) },
      endpoint: () => 'https://market.invalid',
      fetch: async () => new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.length) } }),
    } as unknown as Parameters<typeof domain.installMarket>[3];
    const { ghost } = await domain.installMarket(id, { expectedReleaseId: releaseId, allowSourceReplacement: false,
      expectedInstalledApproval: existing && ghostInstallApprovalToken(existing.approval) },
    options?.prompt ?? Object.assign(async () => true, { uiCapabilityApproval: true }), access);
    return ghost;
  };
  const ghost = await install('1.0.0', 'b');
  const ordinary = ledger.installationForPlugin(target);
  assert.ok(ordinary?.installed);
  return { id, domain, ghost, install, ledger, target, ordinary, management, manager: f.manager };
}

for (const route of ['local', 'market'] as const) {
  test('stage5 ' + route + ' member uninstall preserves a BYOK-managed installation', bounded, async t => {
    const { id, domain, ghost, ledger, target, ordinary, management } = await enterpriseMarketFixture(t);
    ledger.upsertInstallation({ ...ordinary, ...management });
    const physicalId = installedGhostPhysicalRelId(ghost);
    const confirmed = { owner: getActiveDataOwnerPushStamp(), physicalId,
      approval: ghostInstallApprovalToken(ghost.approval), version: ghost.manifest.version };
    const uninstall = () => route === 'market' ? domain.uninstallMarket(id, confirmed) : domain.uninstall(physicalId, confirmed);
    await assert.rejects(uninstall(), /PERMISSION_DENIED.*enterprise BYOK supplier/);
    assert.deepEqual(ledger.installationForPlugin(target), { ...ordinary, ...management });
    assert.ok((await fs.stat(ghost.dir)).isDirectory());

    ledger.upsertInstallation(ordinary);
    assert.deepEqual(await uninstall(), { ok: true });
    assert.equal(ledger.installationForPlugin(target)?.installed, false);
    await assert.rejects(fs.stat(ghost.dir), { code: 'ENOENT' });
  });
}

test('stage5 market update retains BYOK management without marking ordinary installs', bounded, async t => {
  const { ghost, install, ledger, target, management } = await enterpriseMarketFixture(t);
  const ordinaryUpdate = await install('1.1.0', 'c', ghost);
  const prior = ledger.installationForPlugin(target);
  assert.ok(prior?.installed);
  assert.equal(prior.version, '1.1.0');
  assert.equal(prior.byokManaged, undefined);
  ledger.upsertInstallation({ ...prior, ...management });
  const updated = await install('1.2.0', 'e', ordinaryUpdate);
  assert.equal(updated.manifest.version, '1.2.0');
  const row = ledger.installationForPlugin(target);
  assert.equal(row?.version, '1.2.0');
  assert.deepEqual([row?.byokManaged, row?.byokBindingId, row?.byokBindingProviderIds],
    [management.byokManaged, management.byokBindingId, management.byokBindingProviderIds]);
});

test('stage5 BYOK market update skips an empty review and still reviews new download hosts', bounded, async t => {
  const { domain, ghost, install, ledger, target, ordinary, management, manager } = await enterpriseMarketFixture(t, true);
  ledger.upsertInstallation({ ...ordinary, ...management });
  const physicalId = installedGhostPhysicalRelId(ghost);
  const receipt = manager.readApprovedInstallReceipt(installedGhostStoragePart(ghost));
  assert.ok(receipt?.manifest.network);
  const { network, ...approvedManifest } = receipt.manifest;
  const store = new GhostInstallReceiptStore(() => manager.approvalStateRoot());
  await store.write({ ...receipt, manifest: approvedManifest, declaredDownloadHosts: network.hosts }, { relId: physicalId });

  const prompt = t.mock.fn(async (_request: Parameters<Parameters<typeof domain.installMarket>[2]>[0]) => true);
  const unchanged = await install('1.1.0', 'c', ghost, { prompt });
  assert.equal(unchanged.manifest.version, '1.1.0');
  assert.equal(unchanged.manifest.network, undefined);
  assert.deepEqual(unchanged.deferredDownloadHosts, ['downloads.factory.ai']);
  assert.equal(prompt.mock.callCount(), 0);

  const changed = await install('1.2.0', 'e', unchanged, { prompt, hosts: ['downloads.factory.ai', 'factory.ai'] });
  assert.equal(prompt.mock.callCount(), 1);
  const facts = prompt.mock.calls[0]?.arguments[0]?.facts;
  assert.ok(facts?.kind === 'update');
  assert.deepEqual(facts.added.map(item => [item.key, item.detailKey]), [['network:download:factory.ai', 'downloadHostApproval']]);
  assert.equal(changed.manifest.network, undefined);
  assert.deepEqual(changed.deferredDownloadHosts, ['downloads.factory.ai', 'factory.ai']);
});

async function compatibilityFixture(t: TestContext, kind: 'simulator' | 'seed' | 'organization' | 'retained') {
  const org = kind === 'organization' || kind === 'retained';
  const user: User | undefined = org ? { id: 'org-member', name: 'Member', avatar: null, email: null,
    defaultModel: '', defaultEffort: '', membershipKind: 'org', membershipRole: 'member', orgId: 'org-1',
    orgName: 'Company', orgSlug: 'new-company', orgLogoUrl: null, passportId: 'passport' } : undefined;
  const cleanup = lifoCleanup(t);
  let { f, domain, lease } = await sourceUpdateFixture(cleanup, user);
  const id = 'c' + '1'.repeat(24), releaseId = 'c' + '2'.repeat(24);
  const ghostId = kind === 'simulator' ? SIMULATOR_ID : 'compat-fixture';
  const oldId = kind === 'simulator' ? LEGACY_SIMULATOR_ID : ghostId;
  const oldFile = await f.writePackage('1.0.0', { id: oldId });
  const installed = await f.manager.install(oldFile, { namespace: org ? 'old-company' : null });
  assert.ok('ghost' in installed);
  const store = new GhostInstallReceiptStore(() => f.manager.approvalStateRoot());
  if (org) {
    const relId = installedGhostPhysicalRelId(installed.ghost);
    const receipt = f.manager.readApprovedInstallReceipt(installedGhostStoragePart(installed.ghost));
    assert.ok(receipt);
    await fs.rename(installed.ghost.dir, f.runtime.root('cindy-brain', oldId));
    await store.remove(relId);
    await store.write(receipt, { relId: oldId });
    f.manager.list();
  }
  let old = f.manager.list().find(ghost => ghost.manifest.id === oldId)!;
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const ledger = new PluginMarketLedger(f.runtime.root('plugin-market', 'ledger.v1.json'));
  const original = { ghostId: oldId, namespace: org ? 'old-company' : null, pluginId: id, releaseId: 'c' + '3'.repeat(24),
    version: '1.0.0', source: 'market' as const, scope: org ? 'organization' as const : 'public' as const,
    organizationId: org ? 'org-1' : null, installed: true, updatedAt: new Date().toISOString(), serverRoot: 'https://market.invalid',
    sha256: digest(await fs.readFile(oldFile)), rawManifestSha256: digest(await fs.readFile(path.join(old.dir, 'ghost.json'))) };
  if (kind === 'seed') {
    original.rawManifestSha256 = 'd'.repeat(64);
    await fs.writeFile(f.runtime.root('cindy-brain', '.builtin-provisioning.json'), JSON.stringify({ seeded: [ghostId] }));
  }
  ledger.upsertInstallation(original);
  if (kind === 'retained' && user) {
    const registryPath = path.join(f.manager.approvalStateRoot(), 'plugin-instances.v2.json');
    const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
    Object.assign(registry.instances[oldId], { source: 'market', pluginId: id });
    await fs.writeFile(registryPath, JSON.stringify(registry));
    const roots = [path.join(f.profile, 'bundled')];
    const seed = path.join(roots[0], oldId);
    await fs.cp(old.dir, seed, { recursive: true });
    const manager = createHostGhostManager({ userDataDir: f.profile, ownerId: user.id, trustedSeedRoots: roots });
    const runtime = await f.runtimeFor(manager);
    cleanup.after(async () => { await runtime.close(); manager.disposeNotificationIndex(); });
    await manager.runExclusiveMutation(async mutation => {
      await mutation.publishTrustedBundledSeed(oldId, seed, { disabled: true });
      await mutation.approveTrustedBundledInstall(old.manifest, false, { sourceDir: seed });
    });
    await fs.writeFile(runtime.root('cindy-brain', '.builtin-provisioning.json'), JSON.stringify({ seeded: [oldId] }));
    old = manager.list().find(g => g.manifest.id === oldId)!;
    assert.equal(old.namespaceState, 'unconfirmed');
    user.orgSlug = 'old-company';
    f = { ...f, manager, runtime };
    domain = createHostPluginLifecycle({ runtime, seedRoots: () => roots, provisionIdentity: () => null, packaged: false,
      log: silentLog, admission: () => ({ profile: f.profile, assertCurrent() { assert.ok(lease.active); } }) });
  }
  const install = async (version = '2.0.0', approval = old.approval) => {
    const bytes = await fs.readFile(await f.writePackage(version, { id: ghostId }));
    const sha256 = digest(bytes), namespace = kind === 'retained' ? { namespace: 'old-company' } : org ? {} : { namespace: null };
    const detail = { id, ghostId, ...namespace, scope: original.scope, organizationId: original.organizationId, defaultInstall: false,
      currentRelease: { id: releaseId, version, sha256, sizeBytes: bytes.length, manifest: manifest(version, { id: ghostId }) } };
    const access = { api: { resolve: async () => ({ results: [{ key: 'selected', status: 'available', plugin: detail }] }),
      detail: async () => detail, download: async () => ({ pluginId: id, ghostId, releaseId, ...namespace, sha256, sizeBytes: bytes.length,
        expiresAt: new Date(Date.now() + 60000).toISOString(), url: 'https://objects.invalid/compat' }) },
      endpoint: () => original.serverRoot, fetch: async () => new Response(new Uint8Array(bytes)) } as unknown as Parameters<typeof domain.installMarket>[3];
    return domain.installMarket(id, { expectedReleaseId: releaseId, allowSourceReplacement: false, expectedInstalledApproval: ghostInstallApprovalToken(approval) },
      Object.assign(async () => true, { uiCapabilityApproval: true }), access);
  };
  return { f, store, old, original, ledger, install, lease, ghostId, user };
}

for (const kind of ['simulator', 'seed', 'organization'] as const) {
  test('market compatibility installs the verified ' + kind + ' release', bounded, async t => {
    const { install, ledger, original, ghostId, f } = await compatibilityFixture(t, kind);
    if (kind === 'simulator') {
      const update = f.manager.update.bind(f.manager);
      t.mock.method(f.manager, 'update', (...args: Parameters<typeof update>) => {
        assert.ok(isGhostInstallLockHeld(LEGACY_SIMULATOR_ID) && isGhostInstallLockHeld(SIMULATOR_ID));
        assert.throws(() => {
          using competing = acquireSqliteWriteLock(f.runtime.root('plugin-market', 'ledger-write-lock.sqlite'), false);
        }, LedgerBusy);
        return update(...args);
      });
    }
    if (kind === 'seed') {
      await assert.rejects(install('0.9.0'), /PRECONDITION_FAILED/);
      assert.deepEqual(ledger.installationForPlugin(original), original);
    }
    if (kind === 'organization') {
      for (const change of [{ rawManifestSha256: 'b'.repeat(64) }, { organizationId: 'another-org' }]) {
        ledger.upsertInstallation({ ...original, ...change });
        await assert.rejects(install(), /PRECONDITION_FAILED/);
        assert.equal(ledger.installationForPlugin({ ghostId, namespace: 'new-company' }), null);
      }
      ledger.upsertInstallation(original);
    }
    const { ghost } = await install();
    assert.equal(ghost.manifest.id, ghostId);
    assert.equal(ghost.namespace, original.namespace);
    assert.equal(ledger.installationForPlugin({ ghostId, namespace: original.namespace })?.version, '2.0.0');
    if (kind === 'simulator') {
      assert.equal(ledger.installationForPlugin(original), null);
      assert.equal(f.manager.readApprovedInstallReceipt(installedGhostPhysicalRelId(ghost))?.simulatorMarketRelease?.previousPackageSha256, original.sha256);
    }
  });
}

test('market compatibility rechecks the source route and lease before simulator publication', bounded, async t => {
  const { f, ledger, original, install, lease, old, ghostId } = await compatibilityFixture(t, 'simulator');
  const edited = { ...original, updatedAt: '2026-01-02T00:00:00Z' };
  const digestMismatch = { ...original, sha256: 'f'.repeat(64) };
  ledger.upsertInstallation(digestMismatch);
  await assert.rejects(install(), /PRECONDITION_FAILED/);
  ledger.upsertInstallation(original);
  const prototype = PluginMarketLedger.prototype;
  const publish = prototype.withMarketPublication;
  const hook = t.mock.method(prototype, 'withMarketPublication', function<T>(this: PluginMarketLedger,
    change: Parameters<typeof publish>[0], check: () => void, apply: () => Promise<T>) {
    assert.ok(isGhostInstallLockHeld(SIMULATOR_ID) && isGhostInstallLockHeld(LEGACY_SIMULATOR_ID));
    new PluginMarketLedger(f.runtime.root('plugin-market', 'ledger.v1.json')).upsertInstallation(edited);
    return publish.call(this, change, check, apply);
  });
  await assert.rejects(install(), /PRECONDITION_FAILED/);
  assert.deepEqual(ledger.installationForPlugin(original), edited);
  hook.mock.restore();
  ledger.upsertInstallation(original);
  const real = f.manager.update.bind(f.manager);
  t.mock.method(f.manager, 'update', (...args: Parameters<typeof real>) => {
    lease.active = false;
    return real(...args);
  });
  await assert.rejects(install());
  assert.deepEqual(ledger.installationForPlugin(original), original);
  assert.equal(ledger.installationForPlugin({ ghostId, namespace: null }), null);
  assert.equal(JSON.parse(await fs.readFile(path.join(old.dir, 'ghost.json'), 'utf8')).version, original.version);
});

test('market compatibility replays interrupted simulator settlement with a new manager', bounded, async t => {
  const { f, ledger, original, install, ghostId } = await compatibilityFixture(t, 'simulator');
  const interrupted = t.mock.method(PluginMarketLedger.prototype, 'settleReplacedRoute', () => { throw new Error('interrupted'); });
  await assert.rejects(install());
  assert.ok(interrupted.mock.callCount() > 0);
  assert.deepEqual(ledger.installationForPlugin(original), original);
  interrupted.mock.restore();
  const manager = createHostGhostManager({ userDataDir: f.profile, ownerId: LOCAL_DATA_OWNER_ID });
  const runtime = await f.runtimeFor(manager);
  try {
    createHostPluginLifecycle({ runtime, seedRoots: () => [], provisionIdentity: () => null, packaged: true, log: silentLog,
      admission: () => ({ profile: f.profile, assertCurrent() {} }) });
    const concurrent = { ...original, updatedAt: '2026-01-03T00:00:00Z' };
    ledger.upsertInstallation(concurrent);
    await manager.retryInterruptedMutationsAfterDbReady();
    assert.deepEqual(ledger.installationForPlugin(original), concurrent);
    assert.equal(ledger.installationForPlugin({ ghostId, namespace: null }), null);
    ledger.upsertInstallation(original);
    await manager.retryInterruptedMutationsAfterDbReady();
    assert.equal(ledger.installationForPlugin(original), null);
    assert.equal(ledger.installationForPlugin({ ghostId, namespace: null })?.version, '2.0.0');
    await manager.retryInterruptedMutationsAfterDbReady();
    assert.equal(Object.values(ledger.read().installations).filter(row => row.pluginId === original.pluginId).length, 1);
  } finally { await runtime.close(); manager.disposeNotificationIndex(); }
});

for (const change of ['current', 'revoked', 'wrong organization'] as const) {
  test('market compatibility confirms a retained seed only for the authorized organization: ' + change, bounded, async t => {
    const { f, original, ledger, install, lease, user, ghostId } = await compatibilityFixture(t, 'retained');
    const confirm = f.manager.confirmUpdatedInstanceNamespace.bind(f.manager);
    const hook = t.mock.method(f.manager, 'confirmUpdatedInstanceNamespace', (...args: Parameters<typeof confirm>) => {
      if (change === 'revoked') lease.active = false;
      if (change === 'wrong organization') user!.orgId = 'other';
      return confirm(...args);
    });
    if (change === 'current') {
      const { ghost } = await install();
      assert.equal(ghost.namespaceState, 'confirmed');
      assert.equal(f.manager.readDeliveryNamespace(ghostId), original.namespace);
    } else {
      await assert.rejects(install());
      assert.equal(f.manager.readNamespaceState(ghostId), 'unconfirmed');
      assert.equal(f.manager.readDeliveryNamespace(ghostId), undefined);
    }
    assert.equal(hook.mock.callCount(), 1);
    assert.equal(ledger.installationForPlugin(original)?.version, '2.0.0');
    if (change === 'revoked') {
      hook.mock.restore();
      lease.active = true;
      const installed = f.manager.findInstalledInstance(ghostId)!;
      const retried = await install('2.0.0', installed.approval);
      assert.equal(retried.ghost.namespaceState, 'confirmed');
      assert.equal(f.manager.readDeliveryNamespace(ghostId), original.namespace);
    }
  });
}

test('market compatibility updates an organization plugin installed in its namespaced directory without server namespace', bounded, async t => {
  const user: User = { id: 'org-member', name: 'Member', avatar: null, email: null,
    defaultModel: '', defaultEffort: '', membershipKind: 'org', membershipRole: 'member', orgId: 'org-1',
    orgName: 'Company', orgSlug: 'company', orgLogoUrl: null, passportId: 'passport' };
  const cleanup = lifoCleanup(t);
  const { f, domain } = await sourceUpdateFixture(cleanup, user);
  const id = 'c' + '4'.repeat(24), ghostId = 'compat-namespaced';
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const ledger = new PluginMarketLedger(f.runtime.root('plugin-market', 'ledger.v1.json'));
  const install = async (version: string, releaseDigit: string, approval?: InstalledGhost['approval'],
    options?: { prompt?: Parameters<typeof domain.installMarket>[2]; extra?: Record<string, unknown> }) => {
    const releaseId = 'c' + releaseDigit.repeat(24);
    const meta = { id: ghostId, ...options?.extra };
    const bytes = await fs.readFile(await f.writePackage(version, meta));
    const sha256 = digest(bytes);
    const detail = { id, ghostId, scope: 'organization', organizationId: 'org-1', defaultInstall: false,
      currentRelease: { id: releaseId, version, sha256, sizeBytes: bytes.length, manifest: manifest(version, meta) } };
    const access = { api: { resolve: async () => ({ results: [{ key: 'selected', status: 'available', plugin: detail }] }),
      detail: async () => detail, download: async () => ({ pluginId: id, ghostId, releaseId, sha256, sizeBytes: bytes.length,
        expiresAt: new Date(Date.now() + 60000).toISOString(), url: 'https://objects.invalid/compat-ns' }) },
      endpoint: () => 'https://market.invalid', fetch: async () => new Response(new Uint8Array(bytes)) } as unknown as Parameters<typeof domain.installMarket>[3];
    return domain.installMarket(id, { expectedReleaseId: releaseId, allowSourceReplacement: false,
      ...(approval ? { expectedInstalledApproval: ghostInstallApprovalToken(approval) } : {}) },
    options?.prompt ?? Object.assign(async () => true, { uiCapabilityApproval: true }), access);
  };
  const first = await install('1.0.0', '5');
  assert.equal(first.ghost.namespace, 'company');
  assert.equal(installedGhostPhysicalRelId(first.ghost), pluginNewInstallRelId({ ghostId, namespace: 'company' }));
  const updated = await install('2.0.0', '6', first.ghost.approval);
  assert.equal(updated.ghost.namespace, 'company');
  assert.equal(updated.ghost.manifest.version, '2.0.0');
  assert.equal(installedGhostPhysicalRelId(updated.ghost), pluginNewInstallRelId({ ghostId, namespace: 'company' }));
  const row = ledger.installationForPlugin({ ghostId, namespace: 'company' });
  assert.equal(row?.version, '2.0.0');

  for (const mutation of [{ rawManifestSha256: 'b'.repeat(64) }, { organizationId: 'other-org' }, { pluginId: 'c' + '9'.repeat(24) }, { installed: false }]) {
    ledger.upsertInstallation({ ...row!, ...mutation });
    await assert.rejects(install('3.0.0', '7', updated.ghost.approval), /PRECONDITION_FAILED/);
  }
  ledger.upsertInstallation(row!);
  let prompted = 0;
  const concurrentSibling = Object.assign(async () => {
    prompted += 1;
    const other = await f.manager.install(await f.writePackage('1.0.0', { id: ghostId }), { namespace: 'other-org' });
    assert.ok('ghost' in other);
    return true;
  }, { uiCapabilityApproval: true });
  await assert.rejects(install('3.0.0', '7', updated.ghost.approval, {
    prompt: concurrentSibling, extra: { confirm: true, network: { hosts: ['example.invalid'] } },
  }), /PRECONDITION_FAILED/);
  assert.equal(prompted, 1);
  await assert.rejects(install('3.0.0', '7', updated.ghost.approval), /PRECONDITION_FAILED/);
  assert.equal(ledger.installationForPlugin({ ghostId, namespace: 'company' })?.version, '2.0.0');
});
