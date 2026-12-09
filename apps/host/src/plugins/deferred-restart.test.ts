import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright-core';

import { commitVolatileAppSession, LOCAL_DATA_OWNER_ID } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.ts';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.ts';
import { trackPluginEngineSession } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../desktop/src/shared/ghost.ts';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostGhostManager } from '../plugins-installed.ts';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { prepareHostPluginAssets } from './assets.mjs';
import { createHostPluginRuntime } from './runtime.ts';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;

const bounded = { timeout: 20_000 };

const silentLog = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return silentLog; } };

const worker = (version: string) => String.raw`
  require('node:readline').createInterface({ input: process.stdin }).on('line', async line => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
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
  hostToolRequest?: Parameters<typeof createHostPluginRuntime>[0]['hostToolRequest']) {
  const cleanup = lifoCleanup(t);
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-plugin-defer-'));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: null });
  commitVolatileAppSession('local', null, true);
  configureAppDataDir(path.join(profile, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);
  const ownerId = LOCAL_DATA_OWNER_ID;
  let runtime: Runtime | undefined;
  const manager = createHostGhostManager({ userDataDir: profile, ownerId, onUninstallSourceState: async (part, context) => {
    if (!runtime) throw new Error('Plugin account cleanup is unavailable');
    return runtime.cleanupUninstalledSource(part, context);
  } });
  cleanup.after(() => manager.disposeNotificationIndex());
  let packages = 0;
  const writePackage = (version: string, more: Record<string, unknown> = {}) =>
    writeTestCindyPackage(path.join(profile, `defer-${++packages}.cindy`), manifest(version, { ...extra, ...more }),
      { 'main.js': '', 'worker.cjs': worker(version) });
  const installed = await manager.install(await writePackage('1.0.0'), { namespace: null, uiCapabilityApproved: true });
  assert.ok('ghost' in installed, JSON.stringify(installed));
  const id = installedGhostStoragePart(installed.ghost);
  const assets = await prepareHostPluginAssets();
  cleanup.after(() => assets.close());
  const checks: Array<() => void> = [];
  let cancelled = 0;
  const created = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager, assets, log: silentLog as never,
    credentials: { read: () => null, write: () => {}, remove: () => true },
    getLoginEmail: () => null, getSession: () => undefined, requestFileConfirmation: async () => false,
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish: () => {}, hostToolRequest,
    scheduleDeferredRestartCheck: (check: () => void) => { checks.push(check); return () => { cancelled++; }; },
  } as never);
  runtime = created;
  cleanup.after(() => created.close());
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
    manager, runtime: created, id, checks, cancelled: () => cancelled, current, engineTurn,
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
  await f.update('2.0.0', { cindy: { image: ['generate'] }, node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio' } });
  await f.runtime.reconcile();
  assert.equal(f.runtime.node.isRunningInstall(v1), false);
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
