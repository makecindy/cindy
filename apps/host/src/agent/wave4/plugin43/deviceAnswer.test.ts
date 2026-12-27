import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { RICH_ANSWER_CALL_CHANNEL } from '@cindy/maker-shared/rich-answer';
import type { InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { getActiveDataOwnerPushStamp, beginAppSessionBoundary } from '../../../../../desktop/src/main/appSessionState.js';
import { GhostGrantConfirmBridge } from '../../../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { GhostPipeDispatcher } from '../../../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import { runDeviceLinkInvokeContext, type DeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.js';
import { pagePermissionGrants } from '../../../../../desktop/src/main/mcp-apps/pagePermissions.js';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { createHostPluginGateway } from '../../../plugins/gateway.js';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { configureHostOwner } from '../../claude-auth.mjs';
import { admitHostProfile } from '../../handover-admission.js';
import WebSocket from 'ws';
import { DeviceLinkClient, PROTOCOL_VERSION, providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { createInvokeRegistry } from '../../../../../desktop/src/main/device-link/invokeRegistryCore.js';
import { createHostDeviceLink } from '../../../device-link.js';
import { registerHostUsageAndPluginChannels } from '../../../device-link-usage-plugins.js';
import { createEventHub } from '../../../events.mjs';
import { startClassicDeviceLinkRelay } from '../../../test-support/classic-device-link-relay.mjs';
import { createHostWorktreeLifecycle } from '../../worktree-lifecycle.js';
import { createWave4PluginOpsBridge, type PluginOpsPorts } from '../pluginOpsBridge.js';
import type { DeviceAnswerBinding, DeviceAnswerPort, RemoteAnswerRequest } from './deviceAnswer.js';

const key = '_ns__acme__hello';
const input = { plugin: 'hello', namespace: 'acme', tool: 'submit', args: { value: 'once' } };
const context = { channel: RICH_ANSWER_CALL_CHANNEL, controllerDeviceId: 'origin' };
const unexpected = (): never => assert.fail('unexpected service access');
type Options = Parameters<typeof createHostPluginGateway>[0];
type Gateway = NonNullable<ReturnType<NonNullable<PluginOpsPorts['gateway']>>>;
type Guard = NonNullable<Parameters<Gateway['answerPluginCall']>[3]>;

async function openProfile() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'plugin-answers-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const restore = () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  };
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  let held = () => false;
  const layout = hostRuntimeLayout();
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => held());
  const lease = occupancy.admission!;
  const ownerId = 'member';
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
  configureAppDataDir(dir);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  const replaceDb = () => setCurrentDbClient(db, ownerId);
  replaceDb();
  async function close() {
    restore();
    clearCurrentDbClient(db);
    await db.dispose();
    opened.db.close();
    occupancy.release();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { close, db: opened.db, dir, profile, lease, ownerId, replaceDb, release: occupancy.release, watch(check: () => boolean) { held = check; } };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

function fixture(t: TestContext) {
  const { dir, profile, lease, db, ownerId } = host;
  const id = randomUUID();
  const file = join(dir, id + '.delivered');
  db.prepare('INSERT INTO sessions(id,created_at,updated_at) VALUES (?,1,1)').run(id);
  const read = db.prepare('SELECT id, cleared_at AS clearedAt FROM sessions WHERE id=? AND status=\'active\'');
  const owner = { ...getActiveDataOwnerPushStamp() };
  const state = { generation: 0, held: false, epoch: 1, paired: true,
    success: true, prompts: 0, accepted: 0, shared: false, boundary: false };
  host.watch(() => state.held);
  const hold = () => { state.held = true; state.generation++; };
  const session = { id, instanceId: randomUUID() as string, agentKind: 'pi', workDir: null };
  const ghost = {
    instanceKey: key, namespace: 'acme', dir, enabled: true, approval: { state: 'approved', revision: 'r1' },
    manifest: { id: 'hello', kind: 'chip', name: 'Hello', version: '1.0.0', tools: [{ name: 'submit' }] },
  };
  const hooks = { before: () => {}, result: () => {} };
  const getGhost = (instance: string) => instance === key ? ghost as unknown as InstalledGhost : null;
  const pipe: GhostPipeDispatcher = new GhostPipeDispatcher({
    getGhost, spawn: unexpected, runtimeStateOf: () => 'running',
    sendToGhost(instance, payload): boolean {
      assert.equal(instance, key);
      assert.equal(payload.tool, 'submit');
      fs.appendFileSync(file, String(payload.args.value));
      const result = state.success ? { ok: true, result: fs.readFileSync(file, 'utf8') } : { ok: false, message: 'declined' };
      const { accepted } = pipe.handleToolResult(instance, { callId: payload.callId, ...result });
      if (accepted) state.accepted++;
      hooks.result();
      return accepted;
    },
  });
  const cards: Options['cards'] = {
    send: unexpected, writeMessage: unexpected, publishMessage: unexpected,
    async request(sessionId, prompt) {
      assert.equal(sessionId, id);
      assert.equal(prompt.kind, 'permission');
      state.prompts++;
      hooks.before();
      return { kind: 'permission', behavior: 'allow', permissionUpdates: [] };
    },
  };
  const calls = new Set<string>();
  const runtime = {
    profileDir: profile, ownerId, dispatcher: pipe, getGhost, getHostToolGhost: getGhost,
    root: (...parts: string[]) => join(profile, ...parts), bindPluginPageViews: () => () => {},
    current: () => !state.boundary,
    assertCurrent: () => assert.equal(state.boundary, false),
    assertPluginAvailable: () => lease.assertCurrent(),
    manager: { list: () => [ghost], listReadOnly: () => [ghost], findInstalledInstance: getGhost,
      readApprovedInstallReceipt: () => ({ manifest: ghost.manifest }) },
    browserExtensions: { getPageControl: () => null },
    cards: { registerCall: (call: string) => calls.add(call), finalizeCall: (call: string) => calls.delete(call) },
    authorization: { assess: () => ({ state: 'ready' }), coordinator: { ensureReady: async () => ({ ok: true }) },
      i18n: { t: (label: string) => label } },
  } as unknown as Options['runtime'];
  const getSession = (value: string) => value === id ? session as unknown as ReturnType<Options['getSession']> : undefined;
  const real = createHostPluginGateway({
    runtime, cards, profileDir: profile, ownerId, version: 'test', getSession,
    credentials: { encrypt: unexpected, decrypt: unexpected, read: unexpected },
    requestHostPermission: unexpected, fileConfirmation: new GhostGrantConfirmBridge({ broadcast: unexpected }),
    pluginDevices: { getLocalDeviceId: unexpected, deviceLabel: unexpected, captureCaller: unexpected,
      captureTarget: unexpected, invoke: unexpected, withAccountAccess: unexpected },
    async restoreSession(value, check) {
      await check();
      return getSession(value) ?? unexpected();
    },
  });
  t.after(async () => { pagePermissionGrants.clearSession(id); await real.close(); });
  const observed: Array<{ caller: string; guard: Guard }> = [];
  const gateway: Gateway = {
    answerPluginCall(caller, value, raw, guard) {
      assert.ok(guard?.receipt);
      assert.equal(guard.receipt.committed, false);
      observed.push({ caller, guard });
      return real.answerPluginCall(caller, value, raw, guard);
    },
  };
  const device = {
    canAuthorize: (peer: string) => peer === 'origin' && state.paired,
    getRemoteLinkCloseEpoch: () => state.epoch,
    captureRemoteAgentAccess(peer: string, readOnly: boolean) {
      assert.equal(readOnly, true);
      const current = () => assert.ok(device.canAuthorize(peer));
      return Object.assign(() => { lease.assertCurrent(); current(); }, { assertDeliveryCurrent: current });
    },
  };
  const ports: PluginOpsPorts = {
    profileDir: profile, lease: () => lease, readOwnerStamp: () => owner, plugins: () => runtime,
    profileHoldGeneration: () => state.generation, isHeldForDesktop: () => state.held,
    isOwnerBoundaryPending: () => state.boundary,
    gateway: () => gateway, device: () => device,
    session(value) {
      const row = read.get(value) as { id: string; clearedAt: number | null } | undefined;
      return row ? { ...row, instance: session.instanceId, sharedTask: state.shared } : null;
    },
  };
  const bridge = createWave4PluginOpsBridge(ports);
  return { id, hold, hooks, observed, state, owner, session, ghost, calls, remote: bridge.answerPluginCall,
    delivered: () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' };
}

test('loopback Device Link routes through the bridge, reserves once and delivers a committed receipt during hold', { timeout: 20000 }, async t => {
  const f = fixture(t);
  let online!: () => void;
  const ready = new Promise<void>(resolve => { online = resolve; });
  const options = { devices: ['host', 'origin'], onHello: () => online() };
  const relay = await startClassicDeviceLinkRelay(options);
  const hub = createEventHub();
  const requests: RemoteAnswerRequest[] = [];
  let bare = 0;
  let started!: (value: RemoteAnswerRequest) => void;
  const pending = new Promise<RemoteAnswerRequest>(resolve => { started = resolve; });
  let release!: () => void;
  const resumed = new Promise<void>(resolve => { release = resolve; });
  const socket = (address: string, headers: Record<string, string>) => new WebSocket(address, { headers });
  const link = createHostDeviceLink({
    profileDir: host.profile, worktree: createHostWorktreeLifecycle(host.profile), version: 'test',
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    subscribe: hub.subscribe, publish: hub.publish, createWebSocket: socket,
    profileHold: () => f.state.held ? 'held' : null,
    profileHoldGeneration: () => f.state.generation,
    mcpApps: {
      invoke: unexpected, releaseCaller: async () => {},
      answerPluginCall: async () => { bare++; return unexpected(); },
      deviceAnswer: {
        async remote(request: RemoteAnswerRequest, id: string, raw: unknown) {
          requests.push(request);
          if (requests.length === 1) {
            started(request);
            await resumed;
          }
          return f.remote(request, id, raw);
        },
      },
    },
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  const controller = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-origin', createWebSocket: socket,
    getHello: () => ({ deviceName: 'origin', platform: 'darwin', appVersion: 'test', busy: false, remoteControlEnabled: false }),
  });
  t.after(async () => {
    release();
    controller.stop();
    await link.stop();
    await relay.close();
  });
  await link.setEnabled(true);
  await ready;
  controller.start();
  await controller.waitUntilOnline(5000);
  const open = () => controller.openLink('host', { controllerName: 'origin', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  await open();
  const first = controller.invoke('host', { channel: RICH_ANSWER_CALL_CHANNEL, args: [f.id, input] }, 2500).catch(() => ({ ok: false }));
  const old = await Promise.race([pending, first.then(() => unexpected())]);
  controller.closeLink('host', 'user');
  if (!old.signal.aborted) await once(old.signal, 'abort', { signal: AbortSignal.timeout(5000) });
  await open();
  assert.equal(old.signal.aborted, true);
  release();
  assert.equal(f.state.prompts, 0);
  f.hooks.result = f.hold;
  const result = await controller.invoke('host', { channel: RICH_ANSWER_CALL_CHANNEL, args: [f.id, input] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.result, { ok: true, result: 'once' });
  assert.equal(bare, 0);
  assert.deepEqual([f.state.prompts, f.state.accepted, f.delivered()], [1, 1, 'once']);
  assert.equal(f.observed[0].guard.receipt?.committed, true);
  assert.equal(f.observed[0].caller, 'device:origin');
  assert.equal((await first).ok, false);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].signal.aborted, true);
});

function register(t: TestContext, port: DeviceAnswerPort) {
  const registry = createInvokeRegistry();
  const state = { held: false, connected: true, generation: 1, authorized: true, bare: 0, writes: 0 };
  const releases = new Set<(id: string) => void>();
  const statuses = new Set<() => void>();
  const client: ReturnType<DeviceAnswerBinding['client']> = {
    onFrame: () => () => {},
    onPeerRouteStateChanged: () => () => {},
    onPeerStreamAccepted: () => () => {},
    connectionFor: () => ({ onStatusChange(fn) {
      const off = () => fn('stopped');
      statuses.add(off);
      return () => { statuses.delete(off); };
    } }),
    onInboundPeerReleased(fn) {
      releases.add(fn);
      return () => { releases.delete(fn); };
    },
  };
  const binding: DeviceAnswerBinding = {
    port, client: () => client, onAccessChanged: () => () => {},
    captureLink() {
      const generation = state.generation;
      return () => generation === state.generation;
    },
    captureAccess: () => Object.assign(() => { state.writes++; }, {
      assertDeliveryCurrent: () => assert.ok(state.authorized, 'delivery revoked'),
    }),
  };
  const route = registerHostUsageAndPluginChannels({
    registry, deviceAnswer: binding,
    answerPluginCall: async () => { state.bare++; return unexpected(); },
    current: () => state.connected, assertCurrent: () => assert.ok(state.connected, 'offline'),
    refuseWhileHeld: () => { if (state.held) throw new Error('held'); },
    isProfileHeld: () => state.held, isControllerAuthorized: () => true, emitScoped: unexpected,
    captureControllerRead: unexpected,
    defaultCatalogLocations: unexpected, defaultCatalogInvoke: unexpected,
    setRemoteSubscriptionUsageReaders() {},
  });
  t.after(route.dispose);
  const dispatch = (id: unknown) => registry.dispatch(RICH_ANSWER_CALL_CHANNEL, [id, input]);
  const call = (id: unknown = 'session', source: DeviceLinkInvokeContext = { ...context }) =>
    runDeviceLinkInvokeContext(source, () => dispatch(id));
  return { state, call, dispatch, releases, statuses, dispose: route.dispose };
}

test('registry rejects missing, foreign and restricted origins and invalid session ids before dispatch', async t => {
  let invoked = 0;
  const r = register(t, { async remote() { invoked++; } });
  await assert.rejects(r.dispatch('session'), /ANSWER_CALL_OWNER_ONLY/);
  for (const controllerDeviceId of ['', '  ', sharedTaskHostPeer('task', 'origin'), providerShareHostPeer('share', 'origin')]) {
    await assert.rejects(r.call('s', { ...context, controllerDeviceId }), /ANSWER_CALL_OWNER_ONLY/);
  }
  await assert.rejects(r.call('s', { ...context, sharedTask: true } as unknown as DeviceLinkInvokeContext), /ANSWER_CALL_OWNER_ONLY/);
  await assert.rejects(r.call('s', { ...context, channel: 'different' }), /ANSWER_CALL_OWNER_ONLY/);
  for (const id of [null, 12, '', ' ']) await assert.rejects(r.call(id), /ANSWER_CALL_INVALID_REQUEST/);
  r.state.held = true;
  await assert.rejects(r.call(), /held/);
  r.state.held = false;
  r.state.connected = false;
  await assert.rejects(r.call(), /offline/);
  assert.deepEqual([r.state.writes, r.state.bare, invoked], [0, 0, 0]);
});

test('unavailable remote never falls back to the bare gateway', async t => {
  const r = register(t, {} as DeviceAnswerPort);
  await assert.rejects(r.call(), /ANSWER_CALL_AUTHORIZATION_EXPIRED/);
  assert.equal(r.state.bare, 0);
});

test('all reply checks must be registered and pass after the asynchronous return', async t => {
  let count = 0;
  const r = register(t, { async remote(req, id) {
    if (id === 'none') return 'unverified';
    req.registerReplyCheck(() => { count++; return false; });
    req.registerReplyCheck(() => true);
    return 'blocked';
  } });
  await assert.rejects(r.call('none'), /ANSWER_CALL_AUTHORIZATION_EXPIRED/);
  await assert.rejects(r.call(), /ANSWER_CALL_AUTHORIZATION_EXPIRED/);
  assert.equal(count, 1);
});

for (const reason of ['reconnect', 'delivery', 'release', 'shutdown', 'owner', 'database', 'dispose']) {
  test(`pending answer is retired on ${reason}`, async t => {
    let signal: AbortSignal | undefined;
    const r = register(t, { async remote(req) {
      signal = req.signal;
      assert.deepEqual(req.owner, getActiveDataOwnerPushStamp());
      req.assertCallerAuthorized();
      req.registerReplyCheck(() => true);
      await Promise.resolve();
      switch (reason) {
        case 'reconnect': r.state.generation++; break;
        case 'delivery': r.state.authorized = false; break;
        case 'release': r.releases.forEach(fn => fn('origin')); break;
        case 'shutdown': r.statuses.forEach(fn => fn()); break;
        case 'owner': beginAppSessionBoundary()(); break;
        case 'database': host.replaceDb(); break;
        case 'dispose': r.dispose(); break;
      }
      if (reason !== 'reconnect' && reason !== 'delivery') assert.ok(signal.aborted);
      assert.throws(req.assertCallerAuthorized, /ANSWER_CALL_AUTHORIZATION_EXPIRED|delivery revoked/);
      return 'stale';
    } });
    await assert.rejects(r.call(), /ANSWER_CALL_AUTHORIZATION_EXPIRED|delivery revoked/);
    assert.equal(signal?.aborted, true);
    assert.deepEqual([r.releases.size, r.statuses.size], [0, 0]);
  });
}

test('a release affects only its peer and concurrent calls have independent lifetimes', async t => {
  const seen: RemoteAnswerRequest[] = [];
  const r = register(t, { async remote(req, id) {
    seen.push(req);
    req.registerReplyCheck(() => true);
    await Promise.resolve();
    if (id === 'old') r.releases.forEach(fn => fn('origin'));
    return id;
  } });
  const old = assert.rejects(r.call('old'), /ANSWER_CALL_AUTHORIZATION_EXPIRED/);
  assert.equal(await r.call('new', { ...context, controllerDeviceId: 'other' }), 'new');
  await old;
  assert.notEqual(seen[0], seen[1]);
  assert.notEqual(seen[0].signal, seen[1].signal);
  for (const req of seen) assert.throws(req.assertCallerAuthorized);
});

for (const change of ['hold', 'connection', 'revision', 'session', 'owner', 'generation']) {
  test(`manual approval cannot cross a change in ${change}`, async t => {
    const f = fixture(t);
    const r = register(t, f);
    f.hooks.before = () => {
      switch (change) {
        case 'hold': f.hold(); break;
        case 'connection': r.state.generation++; break;
        case 'revision': f.ghost.approval.revision = 'new'; break;
        case 'session': f.session.instanceId = randomUUID(); break;
        case 'owner': f.owner.dataOwnerId = 'other'; break;
        case 'generation': f.owner.ownerGeneration++; break;
      }
    };
    await assert.rejects(r.call(f.id));
    assert.deepEqual([f.state.prompts, f.delivered(), f.calls.size], [1, '', 0]);
    assert.equal(f.observed[0].guard.receipt?.committed, false);
  });
}

for (const change of ['owner', 'generation', 'epoch', 'reconnect', 'failed-hold']) {
  test(`a completed dispatch cannot deliver across ${change}`, async t => {
    const f = fixture(t);
    f.state.success = change !== 'failed-hold';
    const r = register(t, { async remote(request, id, raw) {
      const result = await f.remote(request, id, raw);
      switch (change) {
        case 'owner': f.owner.dataOwnerId = 'other'; break;
        case 'generation': f.owner.ownerGeneration++; break;
        case 'epoch': f.state.epoch++; break;
        case 'reconnect': r.state.generation++; break;
        case 'failed-hold': f.hold(); break;
      }
      return result;
    } });
    await assert.rejects(r.call(f.id), /ANSWER_CALL_AUTHORIZATION_EXPIRED/);
    assert.equal(f.observed[0].guard.receipt?.committed, f.state.success);
    assert.deepEqual([f.delivered(), f.calls.size], ['once', 0]);
  });
}
