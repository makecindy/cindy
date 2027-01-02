import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { CREATE_SESSION_AND_ENQUEUE_CHANNEL, DeviceLinkClient, PROTOCOL_VERSION, SHARED_TASK_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY,
  sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import type { Maker, Session } from '@cindy/maker-core';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.ts';
import { getDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.ts';
import { setSharedTaskDispatchHost } from '../../desktop/src/main/device-link/sharedTaskDispatch.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { createHostSessionReader } from './agent/companion-assembly.js';
import { listAtResourceProjectRoots } from '../../desktop/src/main/maker-ipc/atResourceProjectRoots.js';
import { readProjectDirectories, setProjectDirectories } from '../../desktop/src/main/projectDirectoryStore.js';
import { hasRecentWorkdir, removeRecentWorkdir, upsertRecentWorkdir } from '../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { sessions } from '../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { createUserSession } from '../../desktop/src/main/localDb/ipc/createUserSession.js';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.js';
import { clearOrcaManualInterruptTestingState, getManualInterrupt, markKnownOrcaWorkerSession }
  from '../../desktop/src/main/maker-ipc/orcaManualInterrupt.ts';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.ts';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createInputQueue } from './agent/input-queue.mjs';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { createHostRuntimeSession, type HostRuntimeSessionCreateOutcome, type HostRuntimeSessionCreatePorts } from './agent/create-runtime-session.js';
import { hostSessionRowPorts } from './assembly/maker-session-lifecycle.js';
import { createHostAtContext } from './ipc-bindings/maker-at-context.js';
import { createHostDeviceLink } from './device-link.ts';
import { createHostServer } from './server.mjs';
import { createHostWriteAdmission } from './agent/profile-hold.ts';
import { createEventHub } from './events.mjs';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { lifoCleanup } from './test-support/cleanup.mjs';
import { createFakeMaker } from './test-support/input-queue-maker.mjs';

const OWNER = 'abort-session-fixture-owner';
const SHARE = 'abort-session-share';
const TASK_HOST = sharedTaskHostPeer(SHARE, 'host');
const TASK_GUEST = sharedTaskGuestPeer(SHARE, 'member-fixture', 'guest');

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('loopback fixture did not settle');
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function harness(
  input: TestContext,
  beforeGoalStop?: (id: string) => Promise<void>,
  viewCalls?: string[],
  overrides?: {
    invoke?: (route: string, body?: unknown) => Promise<{ status: number; body: unknown }>;
    createRuntimeSession?: (
      input: unknown,
      assertCurrent: () => void,
      onOutcome?: (outcome: HostRuntimeSessionCreateOutcome) => void,
    ) => Promise<unknown>;
    hasQueuedItems?: (sessionId: string) => boolean;
    withTaskInputSuspended?: <T>(
      sessionIds: string[],
      work: () => Promise<T>,
      admit?: () => boolean,
    ) => Promise<T | undefined>;
  },
) {
  const t = lifoCleanup(input);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-dl-abort-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureAppDataDir(path.join(profile, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: profile, ownerId: OWNER, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const dbClient = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(dbClient, OWNER);
  t.after(async () => { clearCurrentDbClient(dbClient); await dbClient.dispose(); });
  t.after(() => clearOrcaManualInterruptTestingState());

  const maker = createFakeMaker();
  const goalStops: string[] = [];
  const queue = createInputQueue({
    hub: createEventHub(),
    getMaker: () => maker,
    readSession: async (id: string) => ({ id, source: 'user', status: 'active', agentKind: 'claude-code',
      model: 'fixture-model', providerId: 'xd', workingDir: profile, permissionMode: 'ask', planModeEnabled: false }),
    readAuthorizationHistory: async () => [],
    persistMessage: async () => {},
    sent: () => {},
    admitLocalRoute: async () => {},
    beforeGoalStop: async (id: string) => { goalStops.push(id); await beforeGoalStop?.(id); },
  });
  t.after(() => queue.dispose());

  setSharedTaskDispatchHost({ async refresh() {}, peerStatus: (peer: string) => peer === TASK_GUEST ? 'available' : 'unavailable',
    capturePeer: (peer: string) => peer === TASK_GUEST ? { isCurrent: () => true, authorize: () => true,
      author: { sharedTaskId: SHARE, sessionId: 'worker', displayName: 'Fixture guest' } } : null,
  } as unknown as Parameters<typeof setSharedTaskDispatchHost>[0]);
  t.after(() => setSharedTaskDispatchHost(null));

  const sockets = new Map<string, WebSocket>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => { for (const socket of wss.clients) socket.terminate(); await new Promise(resolve => wss.close(resolve)); });
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(host|desktop|legacy|guest)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: {
          serverProtocolVersion: PROTOCOL_VERSION, deviceId: id,
          userId: id === 'guest' ? 'synthetic-other-user' : 'synthetic-same-user',
          capabilities: [SHARED_TASK_RELAY_CAPABILITY] } }));
        if (id !== 'host' && id !== 'guest') sockets.get('host')?.send(JSON.stringify({ v: PROTOCOL_VERSION,
          kind: 'presence-changed', payload: { deviceId: id, platform: 'darwin', online: true, remoteControlEnabled: true } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        const source = id === 'guest' ? { role: 'guest', memberId: 'member-fixture' } : { role: 'host' };
        const sharedTask = frame.sharedTask && { ...frame.sharedTask, source };
        sockets.get(frame.dst)!.send(JSON.stringify({ ...frame, src: id, ...(sharedTask ? { sharedTask } : {}) }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
  const catalog = createHostAtContext({
    registeredRoots: listAtResourceProjectRoots,
    readSession: async (id, options) => id === 'worker' ? { id, agentKind: 'claude-code', status: 'active' }
      : createHostSessionReader(() => false)(id, options),
    liveSession: id => id === 'worker' ? contextSession : undefined,
    restoreSession: async () => assert.fail('Unexpected session restore'),
  });
  const contextSession = { id: 'worker', agentKind: 'claude-code' as const, getContextUsage: async () => ({
    categories: [], totalTokens: 7, maxTokens: 10, rawMaxTokens: 10, percentage: 70, gridRows: [],
    model: 'test', memoryFiles: [], mcpTools: [], agents: [], isAutoCompactEnabled: false, apiUsage: null,
  }) };
  const profileState = { generation: 0, committed: 0, beforeCommit: async () => {}, rewinds: [] as unknown[], rewindError: null as string | null };
  const host = createHostDeviceLink({
    profileHoldGeneration: () => profileState.generation,
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    ...(overrides?.hasQueuedItems ? { hasQueuedItems: overrides.hasQueuedItems } : {}),
    ...(overrides?.withTaskInputSuspended ? { withTaskInputSuspended: overrides.withTaskInputSuspended } : {}),
    getWsUrl: () => url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: overrides?.invoke ?? (async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } })),
    subscribe: () => () => {},
    createRuntimeSession: overrides?.createRuntimeSession ?? (async () => { throw new Error('Not part of this test'); }),
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    atContext: (check: () => void) => ({
      scan: (kind: unknown, request: unknown) => catalog.scan(kind, request, check),
      usage: (id: unknown, restore: boolean) => catalog.usage(id, restore, check),
    }),
    dispatchHistoryQuery: async (request: { assertCallerAuthorized(): void }, args: unknown) => {
      request.assertCallerAuthorized();
      if (profileState.rewindError) throwIpcError(profileState.rewindError as Parameters<typeof throwIpcError>[0], 'fixture');
      profileState.rewinds.push([getDeviceLinkInvokeContext()?.channel, args]);
      return { id: 'worker' };
    },
    deleteMessage: async (sid: string, cid: string, access: { assert(): void; recheck(): Promise<void> }) => {
      await access.recheck();
      access.assert();
      await profileState.beforeCommit();
      profileState.committed++;
      return { sessionId: sid, clientId: cid, clientIds: [cid] };
    },
    ...(viewCalls ? { mcpApps: {
      invoke: async (caller: string) => { viewCalls.push(caller); return { viewId: 'same-account' }; },
      releaseCaller: async () => {},
    } } : {}),
    abortRuntimeSession: (id: string, assertAuthority: () => void) => queue.abortSession(id, assertAuthority),
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  t.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');

  const client = (id: string, appVersion = 'test') => {
    const value = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform: 'darwin', appVersion, remoteControlEnabled: false, busy: false }),
      createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }) });
    value.start();
    t.after(() => value.stop());
    return value;
  };
  const desktop = client('desktop');
  await until(() => desktop.getStatus() === 'online');
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
  const abort = (args: unknown[], via = desktop, peer = 'host') => via.invoke(peer, { channel: 'maker:abort-session', args });
  const startWorker = async (id: string) => {
    markKnownOrcaWorkerSession(id);
    await queue.enqueue(id, { clientId: `${id}-first`, text: 'first' });
    await until(() => maker.getSession(id)?.isTurnRunning() === true);
    return maker.getSession(id);
  };
  return { host, maker, queue, goalStops, client, desktop, dbClient, abort, startWorker, profileState, profile, drizzle };
}

test('an authorized same-account controller aborts a Host turn like Desktop main and keeps the queue running', async t => {
  const h = await harness(t);
  const live = await h.startWorker('worker');
  await h.queue.enqueue('worker', { clientId: 'worker-second', text: 'second' });
  assert.deepEqual(live.sent, ['first']);
  assert.deepEqual(await h.abort(['worker']), { ok: true, result: undefined });
  assert.equal(live.aborted, 1);
  assert.equal(getManualInterrupt('worker')?.reason, 'abort_session');
  assert.deepEqual(h.goalStops, ['worker']);
  await until(() => live.sent.length === 2);
  assert.deepEqual(live.sent, ['first', 'second']);
  assert.equal((await h.queue.projection('worker')).queuePaused, false);
  for (const args of [[], [42], [null], [{ sessionId: 'worker' }]]) {
    const reply = await h.abort(args);
    assert.equal(reply.ok, false, JSON.stringify(args));
    assert.match(reply.error.message, /^\[INVALID_PARAMS\] sessionId required/, JSON.stringify(args));
  }
  assert.equal(live.aborted, 1);
  assert.deepEqual(h.goalStops, ['worker']);
});

test('aborting a session the Host does not run succeeds without touching any runtime, as Desktop main does', async t => {
  const h = await harness(t);
  const live = await h.startWorker('worker');
  assert.deepEqual(await h.abort(['missing']), { ok: true, result: undefined });
  assert.deepEqual(await h.abort(['']), { ok: true, result: undefined });
  assert.equal(live.aborted, 0);
  assert.equal(live.isTurnRunning(), true);
  assert.deepEqual(h.goalStops, ['missing', '']);
  assert.equal(getManualInterrupt('missing'), null);
});

test('a revoked controller and a shared-task guest cannot abort a Host turn', async t => {
  const h = await harness(t);
  const live = await h.startWorker('worker');
  const guest = h.client('guest');
  await until(() => guest.getStatus() === 'online');
  const link = await guest.openLink(TASK_HOST, { controllerName: 'guest', protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test', capabilities: [SHARED_TASK_CAPABILITY] });
  assert.ok(link.capabilities?.includes(SHARED_TASK_CAPABILITY));
  const shared = await h.abort(['worker'], guest, TASK_HOST);
  assert.equal(shared.ok, false, JSON.stringify(shared));
  assert.match(shared.error.message, /PERMISSION_DENIED/);
  await h.host.revoke('desktop');
  const revoked = await h.abort(['worker']);
  assert.equal(revoked.ok, false, JSON.stringify(revoked));
  assert.equal(revoked.error.code, 'ACCESS_REVOKED');
  assert.equal(live.aborted, 0);
  assert.deepEqual(h.goalStops, []);
  assert.equal(getManualInterrupt('worker'), null);
});

test('Node Host only forwards view opens from the same account', async t => {
  const viewCalls: string[] = [];
  const h = await harness(t, undefined, viewCalls);
  const input = { channel: 'maker:mcp-apps:v1', args: ['worker', { op: 'open', clientId: 'card' }] };
  assert.deepEqual(await h.desktop.invoke('host', input), { ok: true, result: { viewId: 'same-account' } });

  const guest = h.client('guest');
  await until(() => guest.getStatus() === 'online');
  const link = await guest.openLink(TASK_HOST, { controllerName: 'guest', protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test', capabilities: [SHARED_TASK_CAPABILITY] });
  assert.ok(link.capabilities?.includes(SHARED_TASK_CAPABILITY));
  const denied = await guest.invoke(TASK_HOST, input);
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.match(denied.error.message, /PERMISSION_DENIED|MCP_APP_OWNER_ONLY/);
  assert.deepEqual(viewCalls, ['device:desktop']);
});

test('an owner change before the abort is refused by the shared gate before any runtime work', async t => {
  const h = await harness(t);
  const live = await h.startWorker('worker');
  commitVolatileAppSession('cloud', 'abort-session-next-owner', true);
  const reply = await h.abort(['worker']);
  assert.deepEqual(reply, { ok: false, error: { code: 'REMOTE_DISABLED', message: 'remote control disabled' } });
  assert.equal(live.aborted, 0);
  assert.deepEqual(h.goalStops, []);
  assert.equal(getManualInterrupt('worker'), null);
});

test('an owner change while the abort is in flight fails the reply instead of reporting success', async t => {
  const h = await harness(t, async () => { commitVolatileAppSession('cloud', 'abort-session-next-owner', true); });
  const live = await h.startWorker('worker');
  const reply = await h.abort(['worker']);
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.match(reply.error.message, /^\[NOT_FOUND\] Host account changed/);
  assert.deepEqual(h.goalStops, ['worker']);
  assert.equal(live.aborted, 1);
});

test('a controller from an older release keeps the same abort wire shape', async t => {
  const h = await harness(t);
  const live = await h.startWorker('worker');
  const legacy = h.client('legacy', 'old');
  await until(() => legacy.getStatus() === 'online');
  await legacy.openLink('host', { controllerName: 'legacy', protocolVersion: PROTOCOL_VERSION, appVersion: 'old' });
  assert.deepEqual(await h.abort(['worker'], legacy), { ok: true, result: undefined });
  assert.equal(live.aborted, 1);
  assert.equal(getManualInterrupt('worker')?.reason, 'abort_session');
});

test('a goal pause failure still aborts the turn and then fails the reply, as Desktop main does', async t => {
  const h = await harness(t, async () => { throw new Error('goal pause persistence failed'); });
  const live = await h.startWorker('worker');
  const reply = await h.abort(['worker']);
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.match(reply.error.message, /goal pause persistence failed/);
  assert.equal(live.aborted, 1);
  assert.equal(getManualInterrupt('worker')?.reason, 'abort_session');
});

test('same-account @ resources and context usage retain their wire shapes and shared-task scope', async t => {
  const h = await harness(t);
  assert.equal(await upsertRecentWorkdir(h.profile), true);
  await fs.promises.writeFile(path.join(h.profile, 'fixture.txt'), '');
  const args = ['pi', { workingDir: h.profile, cap: 1, query: 'fixture.txt' }];
  const scan = await h.desktop.invoke('host', { channel: 'maker:scan-at-resources', args });
  assert.deepEqual(scan, { ok: true, result: {
    success: true, truncated: true, items: [{ type: 'file', name: 'fixture.txt', relPath: 'fixture.txt' }],
  } });
  const unlisted = path.join(h.profile, 'unlisted', path.basename(h.profile));
  const workingDir = path.join(unlisted, '.worktrees', 'task');
  await fs.promises.mkdir(workingDir, { recursive: true });
  await h.drizzle.insert(sessions).values({ id: 'active-worktree', workingDir, createdAt: 1, updatedAt: 1 });
  const unlistedScan = await h.desktop.invoke('host', { channel: 'maker:scan-at-resources',
    args: ['pi', { workingDir: unlisted }] });
  assert.equal(unlistedScan.ok, true);
  assert.deepEqual(unlistedScan.result, { success: false, error: 'Register this project directory to scan resources',
    items: [], truncated: false });
  const invoke = (id: string, via = h.desktop, peer = 'host') =>
    via.invoke(peer, { channel: 'maker:get-context-usage', args: [id] });
  const missing = await invoke('missing');
  assert.equal(missing.ok, false);
  assert.match(missing.error.message, /^\[NOT_FOUND\]/);
  const usage = await invoke('worker');
  assert.equal(usage.ok, true, JSON.stringify(usage));
  assert.ok(usage.result && typeof usage.result === 'object' && 'totalTokens' in usage.result);
  assert.equal(usage.result.totalTokens, 7);
  const guest = h.client('guest');
  await until(() => guest.getStatus() === 'online');
  await guest.openLink(TASK_HOST, { controllerName: 'guest', protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test', capabilities: [SHARED_TASK_CAPABILITY] });
  assert.deepEqual(await invoke('worker', guest, TASK_HOST), usage);
  assert.equal((await invoke('other', guest, TASK_HOST)).ok, false);
  assert.equal((await guest.invoke(TASK_HOST, { channel: 'maker:scan-at-resources', args })).ok, false);
});

test('resource registration preserves an existing identity, reclaims it on removal and fails at quota', async t => {
  const h = await harness(t);
  const root = path.join(await fs.promises.realpath(h.profile), 'registered');
  const file = ownerScopedUserDataPath('project-directories.json');
  await fs.promises.mkdir(root);
  assert.equal(await upsertRecentWorkdir(root), true);
  const stored = await fs.promises.readFile(file, 'utf8');
  await fs.promises.rename(root, root + '-old');
  await fs.promises.mkdir(root);
  assert.equal(await upsertRecentWorkdir(root), true);
  assert.equal(await fs.promises.readFile(file, 'utf8'), stored);
  assert.equal((await removeRecentWorkdir(root)).deleted, true);
  assert.equal(fs.existsSync(file), false);
  const limit = 1024 * 1024;
  const padding = JSON.stringify({ reserved: '' });
  await fs.promises.writeFile(file, JSON.stringify({ reserved: 'x'.repeat(limit - Buffer.byteLength(padding)) }));
  assert.equal(await upsertRecentWorkdir(root), false);
  assert.equal(await hasRecentWorkdir(root), false);
});

test('registering a removed project again requires a fresh grant for its additional directories', async t => {
  const h = await harness(t);
  const base = await fs.promises.realpath(h.profile);
  const root = path.join(base, 'project');
  const attachment = path.join(base, 'reference');
  const scope = 'local:' + root;
  const check = () => {};
  await fs.promises.mkdir(root);
  await fs.promises.mkdir(attachment);
  assert.equal(await upsertRecentWorkdir(root), true);
  await setProjectDirectories(scope, [{ path: attachment, access: 'read' }], check);
  assert.equal((await listAtResourceProjectRoots(attachment, check)).length, 1);
  assert.equal((await removeRecentWorkdir(root)).deleted, true);
  assert.equal(await hasRecentWorkdir(root), false);
  assert.equal(await upsertRecentWorkdir(root), true);
  assert.equal(readProjectDirectories()[scope], undefined);
  assert.deepEqual(await listAtResourceProjectRoots(attachment, check), []);
  assert.equal((await listAtResourceProjectRoots(root, check)).length, 1);
});

test('when both the abort and the goal pause fail, the reply carries the abort error, as Desktop main does', async t => {
  const h = await harness(t, async () => { throw new Error('goal pause persistence failed'); });
  const live = await h.startWorker('worker');
  const stop = live.abort;
  live.abort = async () => { live.aborted += 1; throw new Error('runtime abort failed'); };
  const reply = await h.abort(['worker']);
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.match(reply.error.message, /runtime abort failed/);
  assert.equal(live.aborted, 1);
  assert.deepEqual(h.goalStops, ['worker']);
  live.abort = stop;
  live.emit({ type: 'done' });
  await until(() => !h.queue.isTurnRunning('worker'));
});

test('an abort while Desktop holds the profile leaves the goal untouched', async t => {
  const h = await harness(t);
  const live = await h.startWorker('worker');
  h.queue.holdForDesktop('desktop owns the profile');
  const reply = await h.abort(['worker']);
  assert.deepEqual(reply, { ok: true, result: undefined });
  assert.equal(live.aborted, 1);
  assert.deepEqual(h.goalStops, []);
});

test('message deletion is registered for the visible task of a same-account controller', async t => {
  const h = await harness(t);
  await h.dbClient.exec("INSERT INTO sessions(id,created_at,updated_at,working_dir) VALUES ('worker',1,1,'/fixture')");
  const request = { channel: 'maker:message:delete', args: ['worker', 'selected'] };
  assert.deepEqual(await h.desktop.invoke('host', request), { ok: true,
    result: { sessionId: 'worker', clientId: 'selected', clientIds: ['selected'] } });
  const guest = h.client('guest');
  await until(() => guest.getStatus() === 'online');
  await guest.openLink(TASK_HOST, { controllerName: 'guest', protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test', capabilities: [SHARED_TASK_CAPABILITY] });
  assert.equal((await guest.invoke(TASK_HOST, request)).ok, false);
  await h.dbClient.exec("UPDATE sessions SET hidden_at=1 WHERE id='worker'");
  assert.equal((await h.desktop.invoke('host', request)).ok, false);
});

test('rewind preview and commit are registered for a same-account controller and refused to a guest', async t => {
  const h = await harness(t);
  await h.dbClient.exec("INSERT INTO sessions(id,created_at,updated_at,working_dir) VALUES ('worker',1,1,'/fixture')");
  const guest = h.client('guest');
  await until(() => guest.getStatus() === 'online');
  await guest.openLink(TASK_HOST, { controllerName: 'guest', protocolVersion: PROTOCOL_VERSION,
    appVersion: 'test', capabilities: [SHARED_TASK_CAPABILITY] });
  const requests = [{ channel: 'maker:rewind:preview', args: ['worker', 'selected'] },
    { channel: 'maker:rewind:commit', args: ['worker', 'selected', { allowFileRestore: false }] }];
  for (const request of requests) {
    assert.deepEqual(await h.desktop.invoke('host', request), { ok: true, result: { id: 'worker' } });
    assert.equal((await guest.invoke(TASK_HOST, request)).ok, false);
  }
  assert.deepEqual(h.profileState.rewinds, requests.map(request => [request.channel, request.args]));
  for (const code of ['SESSION_RUNNING', 'REWIND_TARGET_NOT_LATEST', 'RESULT_UNKNOWN']) {
    h.profileState.rewindError = code;
    for (const request of requests) {
      const refused = await h.desktop.invoke('host', request);
      assert.equal(refused.ok, false);
      assert.match(refused.error.message, new RegExp('\\[' + code + '\\] fixture'));
    }
  }
  const history = await h.desktop.invoke('host', { channel: 'local-db:history:query', args: [{ tool: 'list_sessions', args: {} }] });
  assert.equal(history.ok, false);
  assert.match(history.error.message, /Device history unavailable/);
});

test('a hold and release during the first visibility query invalidates a linked delete', async t => {
  const h = await harness(t);
  await h.dbClient.exec("INSERT INTO sessions(id,created_at,updated_at,working_dir) VALUES ('worker',1,1,'/fixture')");
  const select = h.dbClient.drizzle.select.bind(h.dbClient.drizzle);
  t.mock.method(h.dbClient.drizzle, 'select', (...args: Parameters<typeof select>) => {
    queueMicrotask(() => { h.profileState.generation++; });
    return select(...args);
  }, { times: 1 });
  const request = { channel: 'maker:message:delete', args: ['worker', 'selected'] };
  const denied = await h.desktop.invoke('host', request);
  assert.equal(denied.ok, false);
  assert.match(denied.error.message, /Profile ownership changed/);
  assert.equal(h.profileState.committed, 0);
  assert.equal((await h.desktop.invoke('host', request)).ok, true);
  assert.equal(h.profileState.committed, 1);
});

test('a linked write that waited across a hold is refused and the next one goes through', async t => {
  const h = await harness(t);
  await h.dbClient.exec("INSERT INTO sessions(id,created_at,updated_at,working_dir) VALUES ('worker',1,1,'/fixture')");
  const admission = createHostWriteAdmission(h.queue.profileHoldReason, () => false);
  h.profileState.beforeCommit = async () => {
    h.profileState.beforeCommit = async () => { admission.assertWritable(); };
    h.queue.holdForDesktop('desktop owns the profile');
    assert.equal(await h.queue.releaseDesktopHold(), true);
    admission.assertWritable();
  };
  const request = { channel: 'maker:message:delete', args: ['worker', 'selected'] };
  const denied = await h.desktop.invoke('host', request);
  assert.equal(denied.ok, false);
  assert.match(denied.error.message, /Profile ownership changed/);
  assert.equal(h.profileState.committed, 0);
  assert.equal((await h.desktop.invoke('host', request)).ok, true);
  assert.equal(h.profileState.committed, 1);
});

test('a remote control change that waited for the settings lock across a hold is refused at the control entry', async t => {
  const h = await harness(t);
  const entered: Record<string, PromiseWithResolvers<void>> = { enable: Promise.withResolvers<void>() };
  const server = createHostServer({ token: 'token', instanceId: 'host-a', probe: () => ({}), isOwnerReady: () => true,
    remoteControl: async (action: string) => {
      const work = h.host.setEnabled(action === 'enable');
      entered[action]?.resolve();
      return work;
    } });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const send = async (action: string) => (await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/control/remote`, {
    method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: JSON.stringify({ action, instanceId: 'host-a' }),
  })).status;
  assert.equal(await send('disable'), 200);
  const lock = path.join(h.profile, 'device-link-settings.json.lock');
  fs.writeFileSync(lock, String(process.pid));
  const old = send('enable');
  await entered.enable!.promise;
  h.queue.holdForDesktop('desktop owns the profile');
  assert.equal(await h.queue.releaseDesktopHold(), true);
  fs.rmSync(lock);
  assert.equal(await old, 409);
  assert.equal(h.host.state().enabled, false);
  assert.equal(await send('enable'), 200);
  assert.equal(h.host.state().enabled, true);
});

test('Host create-session-and-enqueue rollback cleans up project session row, model group binding, and created runtime while preserving enqueue error', async t => {
  setSessionOpeningModelAdmission(async body => body);
  const boundSessions = new Set<string>();
  let bindCalls = 0;
  let unbindCalls = 0;
  const live = new Map<string, Session>();
  const closedRuntimes: Session[] = [];
  const runtimeMaker: Pick<Maker, 'createSession' | 'closeSessionIfCurrent'> = {
    async createSession(opts, _signal, observer) {
      observer?.assertStartCurrent();
      const existing = live.get(opts.id!);
      if (existing) return existing;
      const session = { id: opts.id, agentKind: opts.agentKind, workDir: opts.workingDir, capabilities: {} } as Session;
      live.set(session.id, session);
      observer?.onCreated?.(session);
      return session;
    },
    async closeSessionIfCurrent(session) {
      if (live.get(session.id) === session) {
        live.delete(session.id);
        closedRuntimes.push(session);
      }
      return 'closed';
    },
  };
  let hostProfile = '';
  const runtimePorts = (): HostRuntimeSessionCreatePorts => ({
    ...hostSessionRowPorts(),
    getAgentGraph: () => ({ maker: runtimeMaker }),
    isPiSelectionInvalid: () => false,
    assertProviderExecutionSupported() {},
    admitLocalRoute: async () => {},
    serverDeps: {
      createSession: (body, guard) => createUserSession(body, {
        senderId: 0,
        userDataDir: hostProfile,
        assertCurrent: guard?.assertCurrent,
        expectedWorkspaceKind: guard?.expectedWorkspaceKind,
        assertBeforeInsert: guard?.beforeInsert,
        didInsert: guard?.didInsert,
        notifyPluginSessionCreated() {},
      }),
    },
  });
  const h = await harness(t, undefined, undefined, {
    createRuntimeSession: (rawInput, check, onOutcome) =>
      createHostRuntimeSession(runtimePorts(), rawInput, { assertCurrent: check }, true, onOutcome),
    invoke: async (route, body) => {
      const req = (body ?? {}) as Record<string, unknown>;
      if (route === '/api/sessions/get') {
        const rows = await h.drizzle.select().from(sessions);
        const found = rows.find((row) => row.id === req.sessionId);
        return { status: 200, body: found ?? null };
      }
      if (route === '/api/model-groups/resolve') {
        return {
          status: 200,
          body: {
            outcome: 'routed',
            route: {
              agentKind: 'codex',
              providerId: 'xd',
              model: 'fixture-model',
            },
          },
        };
      }
      if (route === '/api/model-groups/bind-session') {
        bindCalls += 1;
        if (typeof req.sessionId === 'string') boundSessions.add(req.sessionId);
        return { status: 200, body: { ok: true, bound: true } };
      }
      if (route === '/api/model-groups/unbind-session') {
        unbindCalls += 1;
        if (typeof req.sessionId === 'string') boundSessions.delete(req.sessionId);
        return { status: 200, body: { ok: true } };
      }
      if (route === '/api/input/enqueue') {
        return { status: 500, body: { message: 'queue offline' } };
      }
      return { status: 404, body: { message: `unexpected ${route}` } };
    },
  });
  hostProfile = h.profile;

  const projectDir = path.join(h.profile, 'project-repo');
  fs.mkdirSync(projectDir, { recursive: true });
  const reply = await h.desktop.invoke('host', {
    channel: CREATE_SESSION_AND_ENQUEUE_CHANNEL,
    args: [{
      id: 'proj-enqueue-fail',
      agentKind: 'codex',
      workingDir: projectDir,
      workspaceKind: 'project',
      model: 'fixture-model',
      providerId: 'xd',
      modelRoute: { routeId: 'route-1' },
      firstMessage: { clientId: 'first-msg-1', text: 'hello' },
    }],
  });

  assert.equal(reply.ok, false);
  assert.match(reply.error.message, /queue offline/);
  assert.equal((await h.drizzle.select().from(sessions)).length, 0);
  assert.equal(bindCalls, 1);
  assert.equal(unbindCalls, 1);
  assert.equal(boundSessions.size, 0);
  assert.equal(live.size, 0);
  assert.equal(closedRuntimes.length, 1);
  assert.equal(closedRuntimes[0]?.id, 'proj-enqueue-fail');
});

test('Host create-session-and-enqueue preserves session row, binding, and runtime when enqueue fails with retained queued input', async t => {
  setSessionOpeningModelAdmission(async body => body);
  const boundSessions = new Set<string>();
  let bindCalls = 0;
  let unbindCalls = 0;
  const retainedSessions = new Set<string>();
  const live = new Map<string, Session>();
  const closedRuntimes: Session[] = [];
  const runtimeMaker: Pick<Maker, 'createSession' | 'closeSessionIfCurrent'> = {
    async createSession(opts, _signal, observer) {
      observer?.assertStartCurrent();
      const existing = live.get(opts.id!);
      if (existing) return existing;
      const session = { id: opts.id, agentKind: opts.agentKind, workDir: opts.workingDir, capabilities: {} } as Session;
      live.set(session.id, session);
      observer?.onCreated?.(session);
      return session;
    },
    async closeSessionIfCurrent(session) {
      if (live.get(session.id) === session) {
        live.delete(session.id);
        closedRuntimes.push(session);
      }
      return 'closed';
    },
  };
  let hostProfile = '';
  const runtimePorts = (): HostRuntimeSessionCreatePorts => ({
    ...hostSessionRowPorts(),
    getAgentGraph: () => ({ maker: runtimeMaker }),
    isPiSelectionInvalid: () => false,
    assertProviderExecutionSupported() {},
    admitLocalRoute: async () => {},
    serverDeps: {
      createSession: (body, guard) => createUserSession(body, {
        senderId: 0,
        userDataDir: hostProfile,
        assertCurrent: guard?.assertCurrent,
        expectedWorkspaceKind: guard?.expectedWorkspaceKind,
        assertBeforeInsert: guard?.beforeInsert,
        didInsert: guard?.didInsert,
        notifyPluginSessionCreated() {},
      }),
    },
  });
  const h = await harness(t, undefined, undefined, {
    hasQueuedItems: (sessionId) => retainedSessions.has(sessionId),
    createRuntimeSession: (rawInput, check, onOutcome) =>
      createHostRuntimeSession(runtimePorts(), rawInput, { assertCurrent: check }, true, onOutcome),
    invoke: async (route, body) => {
      const req = (body ?? {}) as Record<string, unknown>;
      if (route === '/api/sessions/get') {
        const rows = await h.drizzle.select().from(sessions);
        const found = rows.find((row) => row.id === req.sessionId);
        return { status: 200, body: found ?? null };
      }
      if (route === '/api/model-groups/resolve') {
        return {
          status: 200,
          body: {
            outcome: 'routed',
            route: {
              agentKind: 'codex',
              providerId: 'xd',
              model: 'fixture-model',
            },
          },
        };
      }
      if (route === '/api/model-groups/bind-session') {
        bindCalls += 1;
        if (typeof req.sessionId === 'string') boundSessions.add(req.sessionId);
        return { status: 200, body: { ok: true, bound: true } };
      }
      if (route === '/api/model-groups/unbind-session') {
        unbindCalls += 1;
        if (typeof req.sessionId === 'string') boundSessions.delete(req.sessionId);
        return { status: 200, body: { ok: true } };
      }
      if (route === '/api/input/enqueue') {
        if (typeof req.sessionId === 'string') retainedSessions.add(req.sessionId);
        return { status: 500, body: { message: 'snapshot persist failed' } };
      }
      return { status: 404, body: { message: `unexpected ${route}` } };
    },
  });
  hostProfile = h.profile;

  const projectDir = path.join(h.profile, 'project-retained');
  fs.mkdirSync(projectDir, { recursive: true });
  const reply = await h.desktop.invoke('host', {
    channel: CREATE_SESSION_AND_ENQUEUE_CHANNEL,
    args: [{
      id: 'proj-enqueue-retained',
      agentKind: 'codex',
      workingDir: projectDir,
      workspaceKind: 'project',
      model: 'fixture-model',
      providerId: 'xd',
      modelRoute: { routeId: 'route-1' },
      firstMessage: { clientId: 'first-msg-retained', text: 'hello' },
    }],
  });

  assert.equal(reply.ok, false);
  assert.match(reply.error.message, /snapshot persist failed/);
  assert.equal((await h.drizzle.select().from(sessions)).length, 1);
  assert.equal(bindCalls, 1);
  assert.equal(unbindCalls, 0);
  assert.equal(boundSessions.has('proj-enqueue-retained'), true);
  assert.equal(live.has('proj-enqueue-retained'), true);
  assert.equal(closedRuntimes.length, 0);
});

test('CREATE_SESSION_AND_ENQUEUE_CHANNEL rollback preserves session, binding, and runtime when retained input arrives during row lookup', async (t) => {
  setSessionOpeningModelAdmission(async body => body);
  const closedRuntimes: Session[] = [];
  const live = new Map<string, Session>();
  const boundSessions = new Set<string>();
  const retainedSessions = new Set<string>();
  const suspendedCalls: string[][] = [];
  let bindCalls = 0;
  let unbindCalls = 0;
  let enqueueFailed = false;
  let hostProfile = '';
  const runtimeMaker: Pick<Maker, 'createSession' | 'closeSessionIfCurrent'> = {
    async createSession(opts, _signal, observer) {
      observer?.assertStartCurrent();
      const existing = live.get(opts.id!);
      if (existing) return existing;
      const session = { id: opts.id, agentKind: opts.agentKind, workDir: opts.workingDir, capabilities: {} } as Session;
      live.set(session.id, session);
      observer?.onCreated?.(session);
      return session;
    },
    async closeSessionIfCurrent(session) {
      if (live.get(session.id) === session) {
        live.delete(session.id);
        closedRuntimes.push(session);
      }
      return 'closed';
    },
  };
  const runtimePorts = (): HostRuntimeSessionCreatePorts => ({
    ...hostSessionRowPorts(),
    getAgentGraph: () => ({ maker: runtimeMaker }),
    isPiSelectionInvalid: () => false,
    assertProviderExecutionSupported() {},
    admitLocalRoute: async () => {},
    serverDeps: {
      createSession: (body, guard) => createUserSession(body, {
        senderId: 0,
        userDataDir: hostProfile,
        assertCurrent: guard?.assertCurrent,
        expectedWorkspaceKind: guard?.expectedWorkspaceKind,
        assertBeforeInsert: guard?.beforeInsert,
        didInsert: guard?.didInsert,
        notifyPluginSessionCreated() {},
      }),
    },
  });
  const h = await harness(t, undefined, undefined, {
    hasQueuedItems: (id) => retainedSessions.has(id),
    withTaskInputSuspended: async (ids, work, admit) => {
      suspendedCalls.push([...ids]);
      if (admit && !admit()) return undefined;
      return work();
    },
    createRuntimeSession: (rawInput, check, onOutcome) =>
      createHostRuntimeSession(runtimePorts(), rawInput, { assertCurrent: check }, true, onOutcome),
    invoke: async (route, body) => {
      const req = (body ?? {}) as Record<string, unknown>;
      if (route === '/api/sessions/get') {
        const rows = await h.drizzle.select().from(sessions);
        const found = rows.find((row) => row.id === req.sessionId);
        return { status: 200, body: found ?? null };
      }
      if (route === '/api/model-groups/resolve') {
        return {
          status: 200,
          body: {
            outcome: 'routed',
            route: {
              agentKind: 'codex',
              providerId: 'xd',
              model: 'fixture-model',
            },
          },
        };
      }
      if (route === '/api/model-groups/bind-session') {
        bindCalls += 1;
        if (typeof req.sessionId === 'string') boundSessions.add(req.sessionId);
        return { status: 200, body: { ok: true, bound: true } };
      }
      if (route === '/api/model-groups/unbind-session') {
        unbindCalls += 1;
        if (typeof req.sessionId === 'string') boundSessions.delete(req.sessionId);
        return { status: 200, body: { ok: true } };
      }
      if (route === '/api/input/enqueue') {
        enqueueFailed = true;
        return { status: 500, body: { message: 'enqueue failed before concurrent retention' } };
      }
      return { status: 404, body: { message: `unexpected ${route}` } };
    },
  });
  hostProfile = h.profile;

  const targetDrizzle = h.dbClient.drizzle;
  const originalSelect = targetDrizzle.select.bind(targetDrizzle);
  let interceptedLookup = false;
  (targetDrizzle as unknown as { select: typeof targetDrizzle.select }).select = ((fields?: unknown) => {
    const builder = originalSelect(fields as never);
    if (enqueueFailed && !interceptedLookup && fields && typeof fields === 'object' && 'userSendAt' in fields) {
      interceptedLookup = true;
      const origFrom = builder.from.bind(builder);
      (builder as unknown as { from: typeof builder.from }).from = ((table: unknown) => {
        const fromBuilder = origFrom(table as never);
        const origWhere = fromBuilder.where.bind(fromBuilder);
        (fromBuilder as unknown as { where: typeof fromBuilder.where }).where = ((cond: unknown) => {
          const whereBuilder = origWhere(cond as never);
          const origLimit = whereBuilder.limit.bind(whereBuilder);
          (whereBuilder as unknown as { limit: typeof whereBuilder.limit }).limit = ((n: number) => {
            const query = origLimit(n);
            return (async () => {
              const rows = await query;
              retainedSessions.add('proj-enqueue-race');
              return rows;
            })() as unknown as ReturnType<typeof origLimit>;
          }) as typeof whereBuilder.limit;
          return whereBuilder;
        }) as typeof fromBuilder.where;
        return fromBuilder;
      }) as typeof builder.from;
    }
    return builder;
  }) as typeof targetDrizzle.select;

  const projectDir = path.join(h.profile, 'project-race');
  fs.mkdirSync(projectDir, { recursive: true });
  let reply: Awaited<ReturnType<typeof h.desktop.invoke>>;
  try {
    reply = await h.desktop.invoke('host', {
      channel: CREATE_SESSION_AND_ENQUEUE_CHANNEL,
      args: [{
        id: 'proj-enqueue-race',
        agentKind: 'codex',
        workingDir: projectDir,
        workspaceKind: 'project',
        model: 'fixture-model',
        providerId: 'xd',
        modelRoute: { routeId: 'route-1' },
        firstMessage: { clientId: 'first-msg-race', text: 'hello' },
      }],
    });
  } finally {
    (targetDrizzle as unknown as { select: typeof targetDrizzle.select }).select = originalSelect;
  }

  assert.equal(interceptedLookup, true);
  assert.deepEqual(suspendedCalls, [['proj-enqueue-race']]);
  assert.equal(reply.ok, false);
  assert.match(reply.error.message, /enqueue failed before concurrent retention/);
  assert.equal((await h.drizzle.select().from(sessions)).length, 1);
  assert.equal(bindCalls, 1);
  assert.equal(unbindCalls, 0);
  assert.equal(boundSessions.has('proj-enqueue-race'), true);
  assert.equal(live.has('proj-enqueue-race'), true);
  assert.equal(closedRuntimes.length, 0);
});
