import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import WebSocket, { WebSocketServer } from 'ws';
import { DeviceLinkClient, PROTOCOL_VERSION, SHARED_TASK_CAPABILITY, SHARED_TASK_RELAY_CAPABILITY,
  sharedTaskGuestPeer, sharedTaskHostPeer } from '@cindy/device-link';
import { isQueueMoveAnchorStaleError } from '@cindy/maker-shared/queue';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { setSharedTaskDispatchHost } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { agentInputQueueSnapshots, mediaRefs, sessionGoals, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { SESSION_REWIND_INPUT_LOCK_ID } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { readTaskMoveState, resetTaskMoveFenceForTest, taskMoveInputMessage } from '../../../desktop/src/main/task-migration/moveFence.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { AgentInputProjection, AgentInputQueuedMessage } from '../../../desktop/src/shared/agentInputQueue.js';
import { createHostGoalRuntime } from '../agent/goal-runtime.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostAttachments } from '../attachments.js';
import { createHostDeviceLink } from '../device-link.js';
import { createEventHub } from '../events.mjs';
import { createHostMessageStore } from '../message-store.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostService } from '../service.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { registerDeviceSessionControls, wireDeviceSessionControls } from './device-session-controls.js';
import { wireSessions } from './wiring/sessions.js';

const TASK = 'phone-task';
const SHARE = 'phone-controls-share';
const TASK_HOST = sharedTaskHostPeer(SHARE, 'host');
const TASK_GUEST = sharedTaskGuestPeer(SHARE, 'member-fixture', 'guest');
const HOLD = 'HOST_PROFILE_IN_USE_BY_DESKTOP: The desktop window is using this profile.';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
const logger = { info() {}, warn() {}, error() {}, debug() {} };

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('fixture did not settle');
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function harness(input: TestContext, { writer = true, wired = true } = {}) {
  const t = lifoCleanup(input);
  resetTaskMoveFenceForTest();
  t.after(() => resetTaskMoveFenceForTest());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'phone-controls-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const previousAppDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previousAppDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppDir;
  });
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async target => ({ profile: target, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => false);
  t.after(() => occupancy.release());
  const lease = occupancy.admission!;
  const admission = writer ? { profile, current: () => lease } : undefined;
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const layout = hostRuntimeLayout();
  const image = path.join(root, 'picture.png');
  fs.writeFileSync(image, PNG);
  const note = path.join(root, 'note.txt');
  fs.writeFileSync(note, 'note');
  async function account(ownerId: string) {
    const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
      drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
    const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
    t.after(() => client.dispose());
    client.drizzle.insert(sessions).values([TASK, 'other-task'].map(id => ({ id, status: 'active' as const, title: 'Fixture', source: 'desktop' as const,
      agentKind: 'cc', model: 'fixture-model', providerId: 'xd', workingDir: root, workspaceKind: 'project' as const, createdAt: 1, updatedAt: 1 }))).run();
    return client;
  }
  const a = await account('A');
  const b = await account('B');
  setCurrentDbClient(a, 'A');
  t.after(() => clearCurrentDbClient());

  const events = createEventHub();
  const maker = createFakeMaker();
  const hooks = { afterMaterialize: async () => {}, beforeSession: async () => {}, beforeProvider: async () => {}, afterProvider: async () => {},
    beforeGoalMessage: async () => {}, afterBoundary: async () => {} };
  const row = { source: 'desktop', status: 'active', agentKind: 'claude-code', model: 'fixture-model', providerId: 'xd',
    workingDir: root, permissionMode: 'ask', planModeEnabled: false };
  const insertMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: events.publish });
  const pendingHandoff = { peek: async () => null, consume() {} };
  const createSession = maker.createSession.bind(maker);
  maker.createSession = async (opts: Parameters<typeof createSession>[0]) => {
    await hooks.beforeSession();
    const session = await createSession(opts);
    const send = session.send.bind(session);
    session.send = async (message: Parameters<typeof send>[0], options: Parameters<typeof send>[1]) => {
      await hooks.beforeProvider();
      const result = await send(message, options);
      await hooks.afterProvider();
      return result;
    };
    return session;
  };
  const queueOwner = getCurrentDbClientSnapshot();
  let disposing = false;
  const queue: ReturnType<typeof createInputQueue> = createInputQueue({
    hub: events, getMaker: () => maker, getOwner: () => disposing ? queueOwner : getCurrentDbClientSnapshot(), readOwnerStamp: getActiveDataOwnerPushStamp,
    readSession: async (id: string) => ({ ...row, id }), readAuthorizationHistory: async () => [], sent() {},
    admitLocalRoute: async () => {}, persistMessage: insertMessage, markEnded: async () => {},
    sessionControlAdmission: admission,
    loadQueueSnapshot: loadAgentInputQueueSnapshot, persistQueueSnapshot: saveAgentInputQueueSnapshot,
    createAttachments: ({ assertCurrent }: { assertCurrent(): void }) => {
      const service = createHostAttachments({ getOwner: getCurrentDbClientSnapshot, assertCurrent, getTempDir: () => path.join(root, 'temp') });
      return { ...service, async materialize(...args: Parameters<typeof service.materialize>) {
        const result = await service.materialize(...args);
        await hooks.afterMaterialize();
        return result;
      } };
    },
    beforeGoalStop: (id: string) => goal.beforeStop(id),
    goalInputIdle: (id: string) => goal.inputIdle(id),
    retireGoals: () => goal.retire(),
  });
  t.after(() => { disposing = true; setCurrentDbClient(a, 'A'); return queue.dispose(); });
  queue.bindCancelStartupWait(async () => {});
  const goal = createHostGoalRuntime({
    admission, ...(writer ? {} : { assertStandaloneWrite() {} }),
    input: { ...queue, withGoalTurn: queue.withGoalTurn }, getSession: maker.getSession, getOwner: getCurrentDbClientSnapshot,
    ownerStamp: getActiveDataOwnerPushStamp, isReady: () => true, logger, pendingHandoff,
    insertMessage: async (...args: Parameters<typeof insertMessage>) => { await hooks.beforeGoalMessage(); return insertMessage(...args); },
    getDefaults: () => ({ maxTurns: 3, budgetTokens: null, noProgressLimit: 3 }),
    publish: (payload: unknown, ownerStamp: unknown) => events.publish({ type: 'plugin_push', channel: 'maker:goal:status-changed', payload, ownerStamp }),
  } as unknown as Parameters<typeof createHostGoalRuntime>[0]);
  t.after(() => goal.retire());
  const service = createHostService({ input: queue, profileHold: queue.profileHoldReason });

  setSharedTaskDispatchHost({ async refresh() {}, peerStatus: (peer: string) => peer === TASK_GUEST ? 'available' : 'unavailable',
    capturePeer: (peer: string) => peer === TASK_GUEST ? { isCurrent: () => true, authorize: () => true,
      author: { sharedTaskId: SHARE, sessionId: TASK, displayName: 'Fixture guest' } } : null,
  } as unknown as Parameters<typeof setSharedTaskDispatchHost>[0]);
  t.after(() => setSharedTaskDispatchHost(null));

  const sockets = new Map<string, WebSocket>();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => { for (const socket of wss.clients) socket.terminate(); await new Promise(resolve => wss.close(resolve)); });
  wss.on('connection', (socket, request) => {
    const id = /^Bearer synthetic-(host|phone|guest)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!id) { socket.close(1008); return; }
    sockets.set(id, socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.kind === 'hello') {
        socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'hello-ack', payload: { serverProtocolVersion: PROTOCOL_VERSION,
          deviceId: id, userId: id === 'guest' ? 'synthetic-other-user' : 'synthetic-same-user', capabilities: [SHARED_TASK_RELAY_CAPABILITY] } }));
        if (id === 'phone') sockets.get('host')?.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'presence-changed',
          payload: { deviceId: id, platform: 'ios', online: true, remoteControlEnabled: true } }));
      } else if (frame.kind === 'ping') socket.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
      else if (frame.dst && sockets.get(frame.dst)?.readyState === WebSocket.OPEN) {
        const sharedTask = frame.sharedTask && { ...frame.sharedTask,
          source: id === 'guest' ? { role: 'guest', memberId: 'member-fixture' } : { role: 'host' } };
        sockets.get(frame.dst)!.send(JSON.stringify({ ...frame, src: id, ...(sharedTask ? { sharedTask } : {}) }));
      }
    });
  });
  await once(wss, 'listening');
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
  const goalCalls: Promise<unknown>[] = [];
  const track = <T>(call: Promise<T>) => { goalCalls.push(call.catch(() => {})); return call; };
  const phoneGoal = { ...goal, set: (...args: Parameters<typeof goal.set>) => track(goal.set(...args)),
    controls: (...args: Parameters<typeof goal.controls>) => {
      const controls = goal.controls(...args);
      return { ...controls, clear: (id: unknown) => track(controls.clear(id)), pause: (id: unknown) => track(controls.pause(id)),
        resume: (id: unknown) => track(controls.resume(id)) };
    } };
  const phoneQueue = { ...queue, assertRemoteInputControlBoundary: async (...args: Parameters<typeof queue.assertRemoteInputControlBoundary>) => {
    const boundary = await queue.assertRemoteInputControlBoundary(...args);
    await hooks.afterBoundary();
    return boundary;
  } };
  if (wired) wireSessions({ inputQueue: phoneQueue, hostGoal: phoneGoal, sessionControlAdmission: admission, generatedImages: {}, interactionBroker: {},
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} } } as unknown as Parameters<typeof wireSessions>[0]);
  const host = createHostDeviceLink({
    profileHoldGeneration: queue.profileHoldGeneration, profileHold: queue.profileHoldReason, businessWriteHold: queue.profileHoldReason,
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: service, subscribe: events.subscribe,
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  t.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');
  const connect = async (id: 'phone' | 'guest', platform: 'ios' | 'darwin') => {
    const client = new DeviceLinkClient({ getWsUrl: () => url, getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform, appVersion: 'test', remoteControlEnabled: false, busy: false }),
      createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }) });
    client.start();
    t.after(() => client.stop());
    await until(() => client.getStatus() === 'online');
    await client.openLink(id === 'guest' ? TASK_HOST : 'host', { controllerName: id, protocolVersion: PROTOCOL_VERSION, appVersion: 'test',
      capabilities: id === 'guest' ? [SHARED_TASK_CAPABILITY] : [] });
    return client;
  };
  const client = await connect('phone', 'ios');
  const send = (channel: string, args: unknown[]) => client.invoke('host', { channel, args });
  async function phone<T = AgentInputProjection>(channel: string, ...args: unknown[]): Promise<T> {
    const reply = await send(channel, args);
    if (!reply.ok) throw new Error(`${reply.error.code}: ${reply.error.message}`);
    return reply.result as T;
  }
  const files = () => [
    { id: 'pic', path: image, name: 'picture.png', category: 'image', ext: '.png', mimeType: 'image/png', size: PNG.length },
    { id: 'note', path: note, name: 'note.txt', category: 'text', ext: '.txt', mimeType: 'text/plain', size: 4 },
  ];
  async function busyWith(...rows: Array<{ clientId: string; text: string; files?: unknown[] }>) {
    await queue.enqueue(TASK, { clientId: 'running', text: 'running' });
    await until(() => maker.getSession(TASK)?.isTurnRunning() === true);
    for (const item of rows) await queue.enqueue(TASK, item);
  }
  const live = () => maker.getSession(TASK);
  const finishTurn = () => {
    const session = live();
    session.emit({ type: 'done', data: {}, sessionInstanceId: session.instanceId, sessionTurnGeneration: session.generation,
      turnOrigin: session.getCurrentTurnOrigin(), turnScope: 'foreground' });
  };
  const goalRow = (db = a) => db.drizzle.select().from(sessionGoals).where(eq(sessionGoals.sessionId, TASK)).get();
  const queueSnapshots = (db = a) => db.drizzle.select({ sessionId: agentInputQueueSnapshots.sessionId, payload: agentInputQueueSnapshots.payload })
    .from(agentInputQueueSnapshots).all();
  return { a, b, queueSnapshots, connect, send, phone, queue, goal, goalCalls, host, maker, hooks, files, busyWith, live, finishTurn, goalRow,
    pending: async () => (await loadAgentInputQueueSnapshot(TASK)).filter(item => item.clientId !== 'running'),
    mediaRefs: () => a.drizzle.select().from(mediaRefs).all(),
    guest: () => connect('guest', 'darwin'),
    settled: () => queue.assertRemoteInputControlBoundary(TASK).then(() => {}, () => {}),
    takeOver: () => queue.holdForDesktop(HOLD),
    switchAccount() { commitVolatileAppSession('cloud', 'B', true); setCurrentDbClient(b, 'B'); } };
}

type Harness = Awaited<ReturnType<typeof harness>>;

function phoneEdit(row: AgentInputQueuedMessage, text: string, files = row.files): Record<string, unknown> {
  const { files: _files, sessionRefs: _refs, ...rest } = JSON.parse(JSON.stringify(row));
  return { ...rest, text, persistedContent: JSON.stringify({ text, images: [], files: [] }),
    chatMessage: { clientId: row.clientId, role: 'user', content: text }, ...(files?.length ? { files } : {}) };
}

const sentText = (message: unknown) => typeof message === 'string' ? message
  : (message as Array<{ type: string; text?: string }>).filter(block => block.type === 'text').map(block => block.text).join('');
const sentKinds = (message: unknown) => Array.isArray(message) ? message.map((block: { type: string }) => block.type) : ['text'];

test('a phone edits a queued message with attachments, and it is sent once with the new text and the same files', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  await h.busyWith({ clientId: 'queued', text: 'before', files: h.files() });
  const before = (await h.phone('maker:input:get-projection', TASK)).pendingQueue[0]!;
  assert.equal(before.files?.length, 2);
  const saved = await h.phone('maker:input:update-content', TASK, 'queued', phoneEdit(before, 'after'));
  assert.equal(saved.pendingQueue[0]!.text, 'after');
  assert.deepEqual(saved.pendingQueue[0]!.files, before.files);
  const [stored] = await h.pending();
  assert.equal(stored!.text, 'after');
  assert.deepEqual(stored!.files, before.files);
  assert.equal(stored!.sourceDevice?.deviceId, 'phone');
  assert.equal(h.mediaRefs().length, 1);
  h.finishTurn();
  await until(() => h.live().sent.length === 2);
  assert.match(sentText(h.live().sent[1]), /after/);
  assert.doesNotMatch(sentText(h.live().sent[1]), /before/);
  assert.ok(sentKinds(h.live().sent[1]).includes('image'));
  assert.match(JSON.stringify(h.live().sent[1]), /note\.txt/);
  h.finishTurn();
  await until(() => !h.live().isTurnRunning());
  assert.deepEqual(await h.pending(), []);
  assert.equal(h.live().sent.length, 2);
});

test('removing one or all attachments on the phone removes exactly those from the queued message', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  await h.busyWith({ clientId: 'queued', text: 'before', files: h.files() });
  const before = (await h.phone('maker:input:get-projection', TASK)).pendingQueue[0]!;
  const one = await h.phone('maker:input:update-content', TASK, 'queued', phoneEdit(before, 'one', before.files!.slice(1)));
  assert.deepEqual(one.pendingQueue[0]!.files?.map(file => file.name), ['note.txt']);
  const none = await h.phone('maker:input:update-content', TASK, 'queued', phoneEdit(one.pendingQueue[0]!, 'none', []));
  assert.equal(none.pendingQueue[0]!.files, undefined);
  assert.equal((await h.pending())[0]!.files, undefined);
});

test('a message that is already being sent cannot be edited, is not sent twice and is not lost', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  await h.busyWith({ clientId: 'queued', text: 'original', files: h.files() });
  const row = (await h.phone('maker:input:get-projection', TASK)).pendingQueue[0]!;
  const sending = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  h.hooks.beforeProvider = () => { sending.resolve(); return proceed.promise; };
  h.finishTurn();
  await sending.promise;
  const late = h.send('maker:input:update-content', [TASK, 'queued', phoneEdit(row, 'too late')]);
  proceed.resolve();
  const reply = await late;
  assert.ok(reply.ok);
  assert.partialDeepStrictEqual(reply.result, { pendingQueue: [], queueSnapshot: { dispatchClientId: 'queued' } });
  await until(() => h.live().sent.length === 2);
  assert.match(sentText(h.live().sent[1]), /original/);
  assert.doesNotMatch(sentText(h.live().sent[1]), /too late/);
  h.finishTurn();
  await until(() => !h.live().isTurnRunning());
  assert.equal(h.live().sent.length, 2);
  assert.deepEqual(await h.pending(), []);
});

test('a message whose turn comes while a phone edit is being saved waits for it and goes out once with the new text', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  await h.busyWith({ clientId: 'queued', text: 'original', files: h.files() });
  const row = (await h.phone('maker:input:get-projection', TASK)).pendingQueue[0]!;
  const prepared = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  h.hooks.afterMaterialize = () => { prepared.resolve(); return proceed.promise; };
  const edit = h.send('maker:input:update-content', [TASK, 'queued', phoneEdit(row, 'edited in time')]);
  await prepared.promise;
  h.finishTurn();
  await until(() => !h.live().isTurnRunning());
  assert.equal(h.live().sent.length, 1);
  proceed.resolve();
  assert.equal((await edit).ok, true);
  await until(() => h.live().sent.length === 2);
  assert.match(sentText(h.live().sent[1]), /edited in time/);
  assert.doesNotMatch(sentText(h.live().sent[1]), /original/);
  assert.ok(sentKinds(h.live().sent[1]).includes('image'));
  h.finishTurn();
  await until(() => !h.live().isTurnRunning());
  assert.equal(h.live().sent.length, 2);
  assert.deepEqual(await h.pending(), []);
});

test('a phone reorders the queue by neighbour and learns when its view is out of date', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  await h.busyWith(...['a', 'b', 'c'].map(clientId => ({ clientId, text: clientId })));
  const order = async () => (await h.pending()).map(item => item.clientId);
  const moved = await h.phone('maker:input:move', TASK, 'c', 2, { beforeClientId: 'a' });
  assert.deepEqual(moved.pendingQueue.map(item => item.clientId), ['c', 'a', 'b']);
  assert.deepEqual(await order(), ['c', 'a', 'b']);
  await h.phone('maker:input:move', TASK, 'c', 3);
  assert.deepEqual(await order(), ['a', 'b', 'c']);
  await assert.rejects(h.phone('maker:input:move', TASK, 'a', 3, { afterClientId: 'gone' }), isQueueMoveAnchorStaleError);
  await assert.rejects(h.phone('maker:input:move', TASK, 'a', 1, { beforeClientId: 'b', afterClientId: 'c' }), /INVALID_PARAMS/);
  await assert.rejects(h.phone('maker:input:move', TASK, 'a', 'first'), /INVALID_PARAMS/);
  assert.deepEqual(await order(), ['a', 'b', 'c']);
});

test('a phone stops waiting for a usage reset and sees the wait gone', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  const coordinator = h.queue.orcaCoordinator();
  const clientId = 'waiting';
  const token = coordinator.restoreUsageLimitRecovery(TASK, {
    id: 'wait', sessionId: TASK, kind: 'queue-head', error: 'usage limit reached', route: 'local', savedAt: 20,
    item: { clientId, text: 'continue', model: 'fixture-model', effort: '', workingDir: '.', permissionMode: 'ask', persistedContent: 'continue',
      createOpts: { agentKind: 'claude-code', workingDir: '.', model: 'fixture-model' }, chatMessage: { clientId, role: 'user', content: 'continue' } },
  } as Parameters<typeof coordinator.restoreUsageLimitRecovery>[1], coordinator.getGeneration(TASK));
  assert.equal(coordinator.armUsageLimitWait(TASK, token, Date.now() + 60_000), true);
  assert.ok((await h.phone('maker:input:get-projection', TASK)).usageLimitWait);
  assert.equal((await h.phone('maker:input:cancel-usage-limit-wait', TASK)).usageLimitWait, null);
  assert.equal(h.queue.projection(TASK).usageLimitWait, null);
});

test('a controller that has not seen the task being cleared cannot change its queue', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  await h.busyWith({ clientId: 'mine', text: 'mine' }, { clientId: 'last', text: 'last' });
  const row = (await h.phone('maker:input:get-projection', TASK)).pendingQueue[0]!;
  const calls: Array<[string, unknown[]]> = [['maker:input:update-content', [TASK, 'mine', phoneEdit(row, 'changed')]],
    ['maker:input:move', [TASK, 'mine', 2]], ['maker:input:cancel-usage-limit-wait', [TASK]]];
  const before = h.queueSnapshots();
  for (const [channel, args] of calls) {
    await assert.rejects(h.phone(channel, ...args, { expectedClearBoundaryMs: 5 }), /REMOTE_OPTIMISTIC_INPUT_CLEARED/, channel);
  }
  assert.deepEqual(h.queueSnapshots(), before);
  for (const [channel, args] of calls) await h.phone(channel, ...args, { expectedClearBoundaryMs: null });
  assert.deepEqual((await h.pending()).map(item => item.text), ['last', 'changed']);
});

test('a phone sets, reads, pauses, resumes and clears a goal', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  type Status = { status: string; objective: string; maxTurns: number | null } | null;
  const status = () => h.phone<Status>('maker:goal:get-status', TASK);
  assert.equal(await status(), null);
  const limits = { maxTurns: 5, budgetTokens: null, noProgressLimit: 2 };
  assert.deepEqual(await h.phone('maker:goal:set', { sessionId: TASK, objective: 'Finish the report', limits, fromNewerPhone: true }), { ok: true });
  assert.equal(h.live().sent.length, 1);
  assert.partialDeepStrictEqual(await status(), { status: 'active', objective: 'Finish the report', maxTurns: 5 });
  assert.deepEqual(await h.phone('maker:goal:pause', TASK), { ok: true });
  assert.equal((await status())?.status, 'paused');
  h.finishTurn();
  await until(() => !h.live().isTurnRunning());
  assert.deepEqual(await h.phone('maker:goal:resume', TASK), { ok: true });
  assert.equal((await status())?.status, 'active');
  assert.deepEqual(await h.phone('maker:goal:clear', TASK), { ok: true });
  assert.equal(await status(), null);
  for (const [name, arg] of [['set', {}], ['set', { sessionId: TASK, objective: '  ' }], ['set', { sessionId: TASK, objective: 'x', limits: { maxTurns: '5' } }],
    ['set', { sessionId: TASK, objective: 'x', limits: { maxTurns: 0, budgetTokens: null, noProgressLimit: null } }],
    ['get-status', { sessionId: TASK }], ['pause', 1], ['resume', null], ['clear', undefined]] as const) {
    await assert.rejects(h.phone(`maker:goal:${name}`, arg), /INVALID_PARAMS/, `${name} ${JSON.stringify(arg)}`);
  }
  assert.equal(await status(), null);
});

test('a phone setting a budget-limited goal again keeps usage and waits until limits rise', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  type Status = { status: string; objective: string; turnsUsed: number; tokensUsed: number; maxTurns: number | null; startedAt: number } | null;
  const status = () => h.phone<Status>('maker:goal:get-status', TASK);
  assert.deepEqual(await h.phone('maker:goal:set', {
    sessionId: TASK, objective: 'First goal', limits: { maxTurns: 1, budgetTokens: null, noProgressLimit: 2 },
  }), { ok: true });
  const live = h.live();
  const identity = { sessionInstanceId: live.instanceId, sessionTurnGeneration: live.generation,
    turnOrigin: live.getCurrentTurnOrigin(), turnScope: 'foreground' };
  live.emit({ type: 'text', data: { text: JSON.stringify({ goal_status: 'continue', reason: 'step 1' }) }, ...identity });
  live.emit({ type: 'status', data: { isRunning: false, tokenUsage: 150 }, ...identity });
  live.emit({ type: 'done', data: {}, ...identity });
  await until(() => h.goalRow()?.status === 'budgetLimited');
  const limited = (await status())!;
  assert.deepEqual([limited.turnsUsed, limited.tokensUsed, limited.maxTurns], [1, 150, 1]);

  assert.deepEqual(await h.phone('maker:goal:set', { sessionId: TASK, objective: 'Updated goal' }), { ok: true });
  const afterReset = (await status())!;
  assert.deepEqual([afterReset.status, afterReset.objective, afterReset.turnsUsed, afterReset.tokensUsed, afterReset.maxTurns, afterReset.startedAt],
    ['budgetLimited', 'Updated goal', 1, 150, 1, limited.startedAt]);
  assert.equal(h.live().sent.length, 1);

  assert.deepEqual(await h.phone('maker:goal:set', {
    sessionId: TASK, objective: 'Expanded goal', limits: { maxTurns: 2, budgetTokens: null, noProgressLimit: 2 },
  }), { ok: true });
  const expanded = (await status())!;
  assert.deepEqual([expanded.status, expanded.objective, expanded.turnsUsed, expanded.tokensUsed, expanded.maxTurns, expanded.startedAt],
    ['active', 'Expanded goal', 1, 150, 2, limited.startedAt]);
  assert.equal(h.live().sent.length, 2);
});

const edits = (h: Harness, row: AgentInputQueuedMessage): Array<[string, unknown[]]> => [
  ['maker:input:update-content', [TASK, 'mine', phoneEdit(row, 'changed')]],
  ['maker:input:move', [TASK, 'mine', 1]],
  ['maker:input:cancel-usage-limit-wait', [TASK]],
  ['maker:goal:set', [{ sessionId: TASK, objective: 'changed' }]],
  ['maker:goal:pause', [TASK]],
  ['maker:goal:resume', [TASK]],
  ['maker:goal:clear', [TASK]],
];

async function seeded(t: TestContext) {
  const h = await harness(t);
  await h.busyWith({ clientId: 'mine', text: 'mine' }, { clientId: 'last', text: 'last' });
  h.a.drizzle.insert(sessionGoals).values({ sessionId: TASK, objective: 'kept', status: 'paused', agentKind: 'claude-code', startedAt: 1, updatedAt: 1 }).run();
  const row = (await h.phone('maker:input:get-projection', TASK)).pendingQueue[0]!;
  const state = async () => ({ goal: h.goalRow(), sent: h.live().sent.length,
    queue: h.queueSnapshots() });
  return { h, row, state, before: await state() };
}

test('a shared-task guest cannot use the new controls, and a refused content edit still allows the text fallback', { timeout: 30_000 }, async t => {
  const { h, row, state, before } = await seeded(t);
  const guest = await h.guest();
  for (const [channel, args] of [...edits(h, row), ['maker:goal:get-status', [TASK]] as [string, unknown[]]]) {
    const reply = await guest.invoke(TASK_HOST, { channel, args });
    assert.equal(reply.ok, false, channel);
    if (channel === 'maker:input:update-content') {
      assert.deepEqual(reply.error, { code: 'CHANNEL_NOT_ALLOWED', message: `channel '${channel}' not allowed remotely` });
    } else assert.match(reply.error.message, /PERMISSION_DENIED/, channel);
  }
  assert.deepEqual(await state(), before);
});

test('a task that moved to another computer refuses phone edits and goals', { timeout: 30_000 }, async t => {
  const { h, row, state, before } = await seeded(t);
  const records = path.join(ownerScopedPath('task-copies'), 'records');
  fs.mkdirSync(records, { recursive: true });
  fs.writeFileSync(path.join(records, 'move-phone-task.json'), JSON.stringify({ kind: 'outgoing', move: true, stage: 'complete',
    sessionId: TASK, targetDeviceId: 'dev-target', targetDeviceName: 'Target', targetSessionId: 'remote-phone-task' }));
  resetTaskMoveFenceForTest();
  const moved = taskMoveInputMessage(readTaskMoveState(TASK)!);
  for (const [channel, args] of edits(h, row).filter(([name]) => /update-content|move|goal:(set|resume)/.test(name))) {
    const reply = await h.send(channel, args);
    assert.equal(reply.ok, false, channel);
    assert.equal(reply.error.message, `[PRECONDITION_FAILED] ${moved}`, channel);
  }
  assert.deepEqual(await state(), before);
});

test('a revoked phone cannot change the queue or the goal', { timeout: 30_000 }, async t => {
  const { h, row, state, before } = await seeded(t);
  await h.host.revoke('phone');
  for (const [channel, args] of edits(h, row)) {
    const reply = await h.send(channel, args);
    assert.equal(reply.ok, false, channel);
    assert.equal(reply.error.code, 'ACCESS_REVOKED', channel);
  }
  assert.deepEqual(await state(), before);
});

test('while the desktop holds the profile every change is refused and nothing is written', { timeout: 30_000 }, async t => {
  const { h, row, state } = await seeded(t);
  h.takeOver();
  await h.queue.flushQueueSnapshots(TASK);
  const held = await state();
  for (const [channel, args] of edits(h, row)) {
    const reply = await h.send(channel, args);
    assert.equal(reply.ok, false, channel);
    assert.match(reply.error.message, /HOST_PROFILE_IN_USE_BY_DESKTOP/, channel);
  }
  assert.deepEqual(await state(), held);
});

for (const [change, apply] of [
  ['the account switches', async (h: Harness) => h.switchAccount()],
  ['the desktop takes over', async (h: Harness) => h.takeOver()],
  ['the phone is revoked', async (h: Harness) => { await h.host.revoke('phone'); }],
] as const) {
  test(`an edit already being prepared is dropped when ${change}`, { timeout: 30_000 }, async t => {
    const h = await harness(t);
    await h.busyWith({ clientId: 'mine', text: 'mine', files: h.files() });
    const row = (await h.phone('maker:input:get-projection', TASK)).pendingQueue[0]!;
    const prepared = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    h.hooks.afterMaterialize = () => { prepared.resolve(); return proceed.promise; };
    const pending = h.send('maker:input:update-content', [TASK, 'mine', phoneEdit(row, 'stale')]).then(
      reply => reply.ok ? 'applied' : reply.error.message, error => String(error));
    await prepared.promise;
    await apply(h);
    proceed.resolve();
    assert.notEqual(await pending, 'applied');
    await h.settled();
    assert.ok(h.queueSnapshots().every(saved => !saved.payload.includes('stale')));
    assert.deepEqual(h.queueSnapshots(h.b), []);
    assert.equal(h.goalRow(h.b), undefined);
  });
}

function pauseAt(h: Harness, step: keyof Harness['hooks']) {
  const reached = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  h.hooks[step] = () => { reached.resolve(); return proceed.promise; };
  return { reached: reached.promise, release() { h.hooks[step] = async () => {}; proceed.resolve(); } };
}

const outcome = (h: Harness, channel: string, args: unknown[]) => h.send(channel, args)
  .then(reply => reply.ok ? 'applied' : reply.error.message, error => String(error));

const pausedGoal = { sessionId: TASK, objective: 'kept', status: 'paused' as const, agentKind: 'claude-code' as const, startedAt: 1, updatedAt: 1 };

for (const [name, channel, args, step, status] of [
  ['set while its task is being opened', 'maker:goal:set', [{ sessionId: TASK, objective: 'late' }], 'beforeSession', undefined],
  ['set just before its first message goes out', 'maker:goal:set', [{ sessionId: TASK, objective: 'late' }], 'beforeProvider', undefined],
  ['resumed while its task is being opened', 'maker:goal:resume', [TASK], 'beforeSession', 'paused'],
  ['resumed just before its next message goes out', 'maker:goal:resume', [TASK], 'beforeProvider', 'blocked'],
] as const) {
  test(`a goal ${name} starts nothing once the phone loses access`, { timeout: 30_000 }, async t => {
    const h = await harness(t);
    if (status) h.a.drizzle.insert(sessionGoals).values(pausedGoal).run();
    const before = h.goalRow();
    const wait = pauseAt(h, step);
    const reply = outcome(h, channel, [...args]);
    await wait.reached;
    await h.host.revoke('phone');
    wait.release();
    assert.notEqual(await reply, 'applied');
    await Promise.all(h.goalCalls);
    assert.equal(h.goalRow()?.status, status);
    if (status !== 'blocked') assert.deepEqual(h.goalRow(), before);
    assert.deepEqual(h.live()?.sent ?? [], []);
  });
}

test('a goal whose first message went out as the phone lost access is stopped and not kept', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  const wait = pauseAt(h, 'afterProvider');
  const reply = outcome(h, 'maker:goal:set', [{ sessionId: TASK, objective: 'late' }]);
  await wait.reached;
  await h.host.revoke('phone');
  wait.release();
  assert.notEqual(await reply, 'applied');
  await Promise.all(h.goalCalls);
  assert.equal(h.goalRow(), undefined);
  assert.deepEqual([h.live().sent.length, h.live().aborted, h.live().isTurnRunning()], [1, 1, false]);
});

for (const action of ['pause', 'clear'] as const) {
  test(`a goal the phone was about to ${action} carries on when the phone loses access first`, { timeout: 30_000 }, async t => {
    const h = await harness(t);
    const wait = pauseAt(h, 'beforeGoalMessage');
    const started = h.goal.set({ sessionId: TASK, objective: 'kept', limits: { maxTurns: 5, budgetTokens: null, noProgressLimit: 5 } },
      getActiveDataOwnerPushStamp(), new AbortController().signal);
    await wait.reached;
    const before = h.goalRow();
    assert.equal(before?.status, 'active');
    const reply = outcome(h, `maker:goal:${action}`, [TASK]);
    await until(() => h.goalCalls.length === 1);
    await h.host.revoke('phone');
    wait.release();
    assert.notEqual(await reply, 'applied');
    await Promise.all([started, ...h.goalCalls]);
    assert.deepEqual(h.goalRow(), before);
    h.finishTurn();
    await until(() => h.live().sent.length === 2);
    assert.deepEqual([h.goalRow()?.status, h.goalRow()?.turnsUsed], ['active', 1]);
  });
}

test('a goal set from a phone keeps going after that phone loses access', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  await h.phone('maker:goal:set', { sessionId: TASK, objective: 'kept' });
  await h.host.revoke('phone');
  h.finishTurn();
  await until(() => h.live().sent.length === 2);
  assert.deepEqual([h.goalRow()?.status, h.goalRow()?.turnsUsed], ['active', 1]);
});

test('clearing a goal while its first message is still being recorded removes it', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  const wait = pauseAt(h, 'beforeGoalMessage');
  const started = h.goal.set({ sessionId: TASK, objective: 'kept' }, getActiveDataOwnerPushStamp(), new AbortController().signal);
  await wait.reached;
  const cleared = h.phone('maker:goal:clear', TASK);
  await until(() => h.goalCalls.length === 1);
  wait.release();
  assert.deepEqual(await cleared, { ok: true });
  await started;
  assert.equal(h.goalRow(), undefined);
});

test('while the task is going back to an earlier message a phone is told to try again, and the lock stays', { timeout: 30_000 }, async t => {
  const { h, row, state, before } = await seeded(t);
  const coordinator = h.queue.orcaCoordinator();
  const locks = () => h.queue.projection(TASK).queueInteractionLocks;
  coordinator.setInteractionLock(TASK, SESSION_REWIND_INPUT_LOCK_ID, true, { preserveOnStop: true });
  const queueEdits = edits(h, row).filter(([channel]) => channel.startsWith('maker:input:'));
  for (const [channel, args] of queueEdits) {
    const reply = await h.send(channel, args);
    assert.equal(reply.ok, false, channel);
    assert.match(reply.error.message, /SESSION_RUNNING/, channel);
  }
  assert.deepEqual([locks(), await state()], [[SESSION_REWIND_INPUT_LOCK_ID], before]);
  coordinator.setInteractionLock(TASK, SESSION_REWIND_INPUT_LOCK_ID, false);
  for (const [channel, args] of queueEdits) await h.phone(channel, ...args);
  assert.equal((await h.pending()).find(item => item.clientId === 'mine')!.text, 'changed');
});

test('a phone edit or cancelled wait that was checked just before the task was cleared does not reach the new queue', { timeout: 30_000 }, async t => {
  const h = await harness(t);
  await h.busyWith({ clientId: 'mine', text: 'mine' });
  const row = (await h.phone('maker:input:get-projection', TASK)).pendingQueue[0]!;
  let clearedAt = 1_000;
  h.hooks.afterBoundary = async () => {
    h.queue.orcaCoordinator().observeClearBoundary(TASK, clearedAt += 1_000);
  };
  for (const [channel, args] of [['maker:input:update-content', [TASK, 'mine', phoneEdit(row, 'changed')]],
    ['maker:input:cancel-usage-limit-wait', [TASK]]] as Array<[string, unknown[]]>) {
    const expectedClearBoundaryMs = h.queue.orcaCoordinator().getClearBoundaryMs(TASK);
    await assert.rejects(h.phone(channel, ...args, { expectedClearBoundaryMs }), /REMOTE_OPTIMISTIC_INPUT_CLEARED/, channel);
  }
  assert.equal((await h.pending())[0]!.text, 'mine');
});

test('a call that outlives its account, takeover or wiring is refused, and a late goal status is not returned', async () => {
  let generation = 0;
  let meanwhile = () => {};
  const handlers = new Map<string, (args: unknown[]) => unknown>();
  const holdGeneration = () => generation;
  const queue = { profileHoldGeneration: holdGeneration, projection: () => ({ queueInteractionLocks: [] }),
    moveLocal: async (...args: unknown[]) => { meanwhile(); (args[4] as () => void)(); return 'moved'; } };
  const wire = () => wireDeviceSessionControls({ inputQueue: queue, hostGoal: { getStatus: () => { meanwhile(); return { objective: 'old account' }; } },
    sessionControlAdmission: undefined } as unknown as Parameters<typeof wireDeviceSessionControls>[0]);
  registerDeviceSessionControls({ holdGeneration, registry: { register: (channel: string, run: (args: unknown[]) => unknown) => { handlers.set(channel, run); } },
    controller: () => ({ controllerDeviceId: 'phone' }), captureAccess: () => () => {},
  } as unknown as Parameters<typeof registerDeviceSessionControls>[0]);
  wire();
  const call = (channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!(args));
  const move = () => call('maker:input:move', TASK, 'mine', 1);
  const status = () => call('maker:goal:get-status', TASK);
  assert.equal(await move(), 'moved');
  assert.deepEqual(await status(), { objective: 'old account' });
  const refused = { code: 'PRECONDITION_FAILED', message: /Profile ownership changed/ };
  meanwhile = () => { generation++; };
  await assert.rejects(move(), refused);
  assert.deepEqual(await status(), { objective: 'old account' });
  const databases = [{}, {}].map(value => value as Parameters<typeof setCurrentDbClient>[0]);
  try {
    meanwhile = () => setCurrentDbClient(databases[0]!, 'other');
    await assert.rejects(move(), refused);
    meanwhile = () => setCurrentDbClient(databases[1]!, 'next');
    await assert.rejects(status(), refused);
  } finally { clearCurrentDbClient(); }
  meanwhile = wire;
  await assert.rejects(move(), refused);
});

for (const [missing, options] of [['the profile writer', { writer: false }], ['the queue wiring', { wired: false }]] as const) {
  test(`without ${missing}, a phone sees the same refusal as before and can still edit text`, { timeout: 30_000 }, async t => {
    const h = await harness(t, options);
    await h.busyWith({ clientId: 'queued', text: 'before' });
    const row = (await h.phone('maker:input:get-projection', TASK)).pendingQueue[0]!;
    const reply = await h.send('maker:input:update-content', [TASK, 'queued', phoneEdit(row, 'after')]);
    assert.deepEqual(reply.ok ? null : reply.error,
      { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'maker:input:update-content' not allowed remotely" });
    assert.equal((await h.phone('maker:input:update-text', TASK, 'queued', 'after')).pendingQueue[0]!.text, 'after');
  });
}
