import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { asc, eq } from 'drizzle-orm';
import { getActiveDataOwnerPushStamp, LOCAL_DATA_OWNER_ID, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { botGroupMembers, botGroupMessages, botGroups, botProfiles } from '../../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { botGroupFolderPath } from '../../../../desktop/src/main/maker-ipc/botGroupWorkDir.js';
import { MAKER_PUSH } from '../../../../desktop/src/main/maker-ipc/channels.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import {
  completeProductionOwnerWithLocalGroupRooms,
  startHostProductionOwnerWithLocalGroupRooms,
  type LocalGroupRoomsStartupInput,
} from '../../assembly/wave4-group-rooms-local-startup.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createHostDocumentRegistry } from '../../ipc/document-lifetime.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostGroupToolAuthority } from '../group-execution-local.js';
import { bindHostGroupExecutionRuntime } from '../group-execution-runtime.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { createLocalGroupRoomsRuntime } from './localGroupRoomsRuntime.js';
import { createWave4RuntimeOwners, type BatchThreePorts, type BatchTwoPorts, type Wave4OwnerSources } from './runtimeOwners.js';

type Startup = Parameters<typeof completeProductionOwnerWithLocalGroupRooms>[2];
type Dispatch = Parameters<Parameters<typeof bindHostGroupExecutionRuntime>[1]['input']['dispatchGroup']>[0];
type Lane = { botId: string; groupId: string; title: string; topic?: { channel: string } };
function unexpected(): never { throw new Error('Unexpected operation'); }
const turns = async (count = 40) => { for (let turn = 0; turn < count; turn++) await new Promise(resolve => setImmediate(resolve)); };
async function until(ready: () => boolean) {
  const started = Date.now();
  while (!ready() && Date.now() - started < 10_000) await turns(5);
  assert.ok(ready());
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const delays = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  delays?.first.splice(0);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'g3b-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = previous; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(path.join(root, 'retired'));
  const state = { held: false, generation: 0, connected: true, revision: 0, pendingInteraction: false, beforeTx: async (_name: string) => {}, afterTx() {} };
  const gate = await admitHostProfile(profile, root, { target: profile, importSource: path.join(root, 'retired'),
    assertCurrent() {}, async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; } }, () => state.held);
  assert.ok(gate.admission);
  t.after(gate.release);
  configureAppDataDir(root);
  const ownerId = LOCAL_DATA_OWNER_ID;
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'local' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  const tx = client.tx.bind(client);
  client.tx = async <R>(...args: Parameters<typeof client.tx>) => {
    await state.beforeTx(args[0]);
    const result = await tx<R>(...args);
    state.afterTx();
    return result;
  };
  setCurrentDbClient(client, ownerId);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); opened.db.close(); });
  for (const id of ['one', 'two', 'three'])
    await client.drizzle.insert(botProfiles).values({ id, displayName: id, createdAt: 1, updatedAt: 1 }).run();
  const database = getCurrentDbClientSnapshot()!;
  const owner = getActiveDataOwnerPushStamp();
  const queue = { profileHoldGeneration: () => state.generation };
  const originalLease = gate.admission;
  const live = { owner, queue, graph: {}, realm: 'global', database, originalLease };
  const documents = createRequestDocumentRegistry();
  const owners = createWave4RuntimeOwners({
    instanceId: 'host', profileDir: profile, admission: () => originalLease, ...queue,
    heldReason: () => state.held ? 'held' : null, readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => false, assertWritable: () => originalLease.assertCurrent(),
    maker: () => null, orca: () => null,
    captureDocument: (req, lease) => documents.capture(req, getActiveDataOwnerPushStamp, lease),
  });
  t.after(owners.retire);
  const events: Array<Record<string, unknown>> = [];
  const second = { records: { busy: () => false }, publish: (event: Record<string, unknown>) => events.push(event),
    captureDeviceAuthority: () => null } as unknown as BatchTwoPorts;
  const third = { groupEntry: () => null, maintenance: { idleMaintenance: () => null }, reads: {} } as unknown as BatchThreePorts;
  const sources: Wave4OwnerSources = { current: () => state.connected, rotate: unexpected, im: { official: () => null },
    batch: { realm: () => live.realm }, second, third };
  const lanes: Lane[] = [];
  const dispatches: Dispatch[] = [];
  const stopped: string[] = [];
  const warnings: string[] = [];
  const pendingQueries: string[] = [];
  const maker = {
    lane: async (_input: Lane) => {},
    dispatch: async (_input: Dispatch) => {},
    afterAccepted: async (_input: Dispatch) => {},
  };
  const localGroupRooms: LocalGroupRoomsStartupInput = {
    translate: key => key === 'bots.groupChat.mask.catchup.main' ? '群聊' : key,
    log: { warn: message => warnings.push(message) }, drainTimeoutMs: 200,
    bind(current) {
      const bound = bindHostGroupExecutionRuntime({ owner: database, endpoint: 'local', deviceId: 'device', actorId: ownerId, current,
        request: unexpected }, {
        input: {
          async dispatchGroup(input, check) {
            check();
            await maker.dispatch(input);
            check();
            dispatches.push(input);
            await input.onAccepted();
            await maker.afterAccepted(input);
            return { ok: true, targetSessionId: input.targetSessionId, wakeKind: 'queued' };
          },
          isGroupInputLive: (id, clientId) => dispatches.some(item => item.targetSessionId === id && item.clientId === clientId),
          async stopGroupInput(id) { stopped.push(id); }, async closeRuntime(id) { stopped.push('close:' + id); },
        },
        authority: createHostGroupToolAuthority(key => key), maker: () => null, companionCanClaim: () => false,
        readPrimaryRoute: unexpected, openDefaults: unexpected, readLocalActivity: unexpected,
        pendingInteraction: sessionId => { pendingQueries.push(sessionId); return state.pendingInteraction; },
        worktree: createHostWorktreeLifecycle(profile), sessionCreated: unexpected, sessionPatched: unexpected,
        decidePlan: async () => null, translate: key => key, log: { warn: message => warnings.push(message) },
      });
      return { ...bound, runtime: { ...bound.runtime, async ensureLane(input) {
        await maker.lane(input);
        lanes.push(input);
        return { ok: true, sessionId: `lane-${input.groupId}-${input.botId}` };
      } } };
    },
  };
  const inputs: Startup = {
    ...live, current: () => state.connected ? live : null, registerWave4OwnerPorts: owners.registerOwnerPorts,
    worktrees: createHostWorktreeLifecycle(profile), captureWave4: owners.capture, onCompensationError: unexpected,
    assertWritable: () => originalLease.assertCurrent(),
    finalization: { orca: { endTeam: unexpected }, closeRuntime: unexpected, markManuallyRenamed: unexpected, pinned: unexpected,
      drainHistories: unexpected, clearAttention: unexpected, softDelete: unexpected },
  };
  const handle = completeProductionOwnerWithLocalGroupRooms(await owners.beginStartup(), sources, inputs, localGroupRooms);
  const lifetime = new AbortController();
  const registration = { document: 'doc', owner, connection: Symbol(), signal: new AbortController().signal };
  const lifetimes = createHostDocumentRegistry();
  const identity = { instance: 'host', document: 'doc', owner };
  const ticket = lifetimes.control(identity, 'open', Date.now(), undefined, undefined);
  const navigate = () => lifetimes.control(identity, 'retire', null, null, null);
  t.after(navigate);
  function request() {
    const controller = new AbortController();
    const req = {
      caller: 'local' as const, owner, signal: controller.signal, callerDocument: 'doc', nativeHostInstance: 'host',
      assertCallerAuthorized: () => controller.signal.throwIfAborted(), registerReplyCheck: () => {},
      onReplyFinished: done => t.after(done),
    } satisfies HostIpcHandlerContext;
    documents.bindAuthenticatedRequest(req, registration);
    lifetimes.bind(req, identity, ticket, () => true, false, []);
    return req;
  }
  const registerWindow = () => owners.registerSessionWindow(owners.capture(request())!.scope.registration, { role: 'main',
    async captureRoom() {
      const before = state.revision;
      const check = () => { if (state.revision !== before) throw new Error('GRANT_REPLACED'); };
      const grant = { revision: String(before), assertGrantCurrent: check, authority: { principal: ownerId, requestId: randomUUID(),
        receiptLifetime: lifetime.signal, assertReadable: check, assertWritable: check } };
      return { capture: () => grant, snapshot: undefined, run<T>(execute: () => T) { return execute(); } };
    } });
  registerWindow();
  const run = async (channel: string, payload: unknown) => (owners.capture(request()) ?? unexpected()).operation('chatRooms', 'maker:bot-group:' + channel)!(payload);
  const create = async (name: string, botIds = ['one', 'two']) => {
    const created = await run('create', { name, botIds }) as { ok: true; groupId: string };
    assert.equal(created.ok, true);
    return created.groupId;
  };
  const endRound = (groupId: string, botIds: string[]) => client.drizzle.insert(botGroupMessages).values({ id: randomUUID(), groupId,
    sequence: 1000 + randomUUID().length, kind: 'round-end', authorKind: 'system', mentionsJson: JSON.stringify({ all: false, botIds }),
    createdAt: Date.now() }).run();
  const reply = (input: Dispatch, text: string) => handle.settleLocalGroupTurn!({ sessionId: input.targetSessionId,
    activeInputClientId: input.clientId, outcome: 'done', resultText: text });
  const messages = (groupId: string) => client.drizzle.select().from(botGroupMessages).where(eq(botGroupMessages.groupId, groupId))
    .orderBy(asc(botGroupMessages.sequence)).all();
  const changes = () => events.filter(event => event.channel === MAKER_PUSH.BOT_GROUP_CHANGED)
    .map(event => (event.payload as { change: string }).change);
  function checkDelays() {
    if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] };
    assert.ok(trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
  checkDelays();
  return { t, root, profile, client, owners, sources, handle, inputs, localGroupRooms, state, live, events, lanes, dispatches, stopped,
    warnings, pendingQueries, maker, gate, ownerId, registerWindow, run, create, endRound, reply, messages, changes, navigate,
    hold() { state.generation++; state.held = true; }, release() { state.held = false; } };
}

test('a late dispatch failure cannot erase a local group reply already accepted by the Host', async t => {
  const f = await fixture(t);
  const groupId = await f.create('已收到回复');
  f.endRound(groupId, ['one']);
  const delivered: boolean[] = [];
  f.maker.afterAccepted = async input => {
    delivered.push(await f.reply(input, '群聊回复'));
    throw new Error('lost dispatch acknowledgement');
  };

  assert.deepEqual(await f.run('continue', groupId), { ok: true });
  await until(() => {
    const rows = f.messages(groupId);
    return rows.some(row => row.kind === 'notice') || rows.filter(row => row.kind === 'round-end').length === 2;
  });
  assert.deepEqual(delivered, [true]);
  assert.equal(await f.reply(f.dispatches[0], '重复的回复'), false);
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot').map(row => row.content), ['群聊回复']);
  assert.equal(f.messages(groupId).some(row => row.kind === 'notice'), false);
});

test('all six local operations run through the single owner registration with host naming and owner notifications', async t => {
  const f = await fixture(t);
  assert.throws(() => f.owners.registerOwnerPorts(f.live.owner, f.live.originalLease, {}));
  const groupId = await f.create('周末出游');
  assert.deepEqual(await f.run('update', { groupId, name: '周末计划', speakingMode: 'sequential' }), { ok: true });
  assert.deepEqual(await f.run('set-members', { groupId, botIds: ['one', 'two', 'three'] }), { ok: true });
  assert.deepEqual(f.client.drizzle.select().from(botGroupMembers).all().map(row => row.botId).sort(), ['one', 'three', 'two']);
  f.endRound(groupId, ['one', 'two']);
  assert.deepEqual(await f.run('continue', groupId), { ok: true });
  await until(() => f.dispatches.length === 1);
  assert.equal(f.lanes[0].title, '群聊·one · 周末计划');
  assert.equal(f.lanes[0].topic, undefined);
  assert.equal(await f.reply(f.dispatches[0], '我来订票'), true);
  await until(() => f.dispatches.length === 2);
  assert.equal(await f.reply(f.dispatches[1], '我查天气'), true);
  const ended = () => f.messages(groupId).filter(row => row.kind === 'round-end').length === 2;
  for (let answered = 2; !ended(); answered++) {
    await until(() => ended() || f.dispatches.length > answered);
    if (!ended()) assert.equal(await f.reply(f.dispatches[answered], 'NO_REPLY'), true);
  }
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot').map(row => [row.authorBotId, row.content]),
    [['one', '我来订票'], ['two', '我查天气']]);
  assert.deepEqual(await f.run('stop', groupId), { ok: true });
  const folder = botGroupFolderPath(ownerScopedUserDataPath(), groupId);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'notes.md'), 'keep');
  assert.deepEqual(await f.run('delete', groupId), { ok: true });
  assert.equal(fs.existsSync(path.dirname(folder)), false);
  const recycled = fs.readdirSync(path.join(ownerScopedUserDataPath(), 'bot-groups-recycled'));
  assert.equal(recycled.length, 1);
  assert.ok(recycled[0].startsWith(groupId));
  assert.equal(fs.readFileSync(path.join(ownerScopedUserDataPath(), 'bot-groups-recycled', recycled[0], 'files', 'notes.md'), 'utf8'), 'keep');
  assert.deepEqual(f.client.drizzle.select().from(botGroups).all(), []);
  assert.deepEqual(f.changes().filter(change => change !== 'round' && change !== 'messages'), ['created', 'updated', 'updated', 'deleted']);
  assert.ok(f.events.some(event => event.type === 'group_resource_changed' && event.groupId === groupId));
});

test('commands for one group queue behind each other while another group keeps moving', async t => {
  const f = await fixture(t);
  const first = await f.create('甲');
  const other = await f.create('乙');
  f.endRound(other, ['one']);
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  f.state.beforeTx = async name => { if (name === 'botGroups.setMembers') { entered.resolve(); await held.promise; } };
  const order: string[] = [];
  const members = f.run('set-members', { groupId: first, botIds: ['one', 'three'] }).then(() => order.push('members'));
  await entered.promise;
  const stop = f.run('stop', first).then(() => order.push('stop'));
  assert.deepEqual(await f.run('continue', other), { ok: true });
  await f.run('stop', other);
  await turns();
  assert.deepEqual(order, []);
  held.resolve();
  await Promise.all([members, stop]);
  assert.deepEqual(order, ['members', 'stop']);
});

test('stopping a running round aborts every speaking lane and accepts no later reply', async t => {
  const f = await fixture(t);
  const groupId = await f.create('并行');
  f.endRound(groupId, ['one', 'two']);
  await f.run('continue', groupId);
  await until(() => f.dispatches.length === 1);
  assert.deepEqual(await f.run('stop', groupId), { ok: true });
  assert.deepEqual(f.stopped, ['close:' + f.dispatches[0].targetSessionId]);
  assert.equal(await f.reply(f.dispatches[0], '迟到'), false);
  await turns();
  assert.equal(f.dispatches.length, 1);
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);
});

test('retirement drains the original round, then late replies write and dispatch nothing', async t => {
  const f = await fixture(t);
  const groupId = await f.create('退役');
  f.endRound(groupId, ['one', 'two']);
  await f.run('continue', groupId);
  await until(() => f.dispatches.length === 1);
  const notified = f.events.length;
  await f.handle.dispose();
  assert.equal(await f.reply(f.dispatches[0], '迟到'), false);
  await turns();
  assert.equal(f.dispatches.length, 1);
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);
  assert.equal(f.events.length, notified);
  assert.deepEqual(f.warnings, []);
  await assert.rejects(f.run('stop', groupId));
});

test('a stuck lane cannot hold retirement past its deadline and never dispatches afterwards', async t => {
  const f = await fixture(t);
  const groupId = await f.create('卡住');
  f.endRound(groupId, ['one']);
  const stuck = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  f.maker.lane = async () => { entered.resolve(); await stuck.promise; };
  await f.run('continue', groupId);
  await entered.promise;
  const alive = setInterval(() => {}, 60_000);
  t.after(() => clearInterval(alive));
  await f.handle.dispose();
  assert.deepEqual(f.warnings, ['Local group rooms retired before every round settled']);
  stuck.resolve();
  await turns();
  assert.deepEqual(f.dispatches, []);
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);
});

test('a hold before the write commits nothing while a committed write still reaches its caller', async t => {
  const f = await fixture(t);
  f.state.beforeTx = async () => f.hold();
  await assert.rejects(f.run('create', { name: '暂停', botIds: ['one', 'two'] }), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(f.client.drizzle.select().from(botGroups).all(), []);
  assert.deepEqual(f.changes(), []);
  f.state.held = false;
  f.state.beforeTx = async () => {};
  f.state.afterTx = () => f.hold();
  const created = await f.run('create', { name: '已提交', botIds: ['one', 'two'] }) as { ok: boolean };
  assert.equal(created.ok, true);
  assert.equal(f.client.drizzle.select().from(botGroups).all().length, 1);
  assert.deepEqual(f.changes(), []);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
for (const [name, change, lasting] of [
  ['a lost lease', (f: Fixture) => f.gate.release(), true],
  ['another account', (f: Fixture) => configureHostOwner({ userDataDir: f.profile, ownerId: 'successor', mode: 'cloud' }), true],
  ['a replaced generation', (f: Fixture) => { f.state.connected = false; }, true],
  ['a replaced database', (f: Fixture) => clearCurrentDbClient(f.client), true],
  ['a navigated document', (f: Fixture) => { f.navigate(); }, true],
  ['a revoked room grant', (f: Fixture) => { f.state.revision++; }, false],
] as const) {
  test(`${name} refuses local group writes and dispatches`, async t => {
    const f = await fixture(t);
    const groupId = await f.create('原群');
    f.endRound(groupId, ['one']);
    const notified = f.events.length;
    f.state.beforeTx = async () => change(f);
    await assert.rejects(f.run('create', { name: '新群', botIds: ['one', 'two'] }));
    assert.deepEqual(f.client.drizzle.select({ name: botGroups.name }).from(botGroups).all(), [{ name: '原群' }]);
    assert.equal(f.events.length, notified);
    if (!lasting) return;
    await assert.rejects(f.run('continue', groupId));
    await turns();
    assert.deepEqual(f.dispatches, []);
  });
}

for (const [name, change] of [
  ['a lost lease', (f: Fixture) => f.gate.release()],
  ['another account', (f: Fixture) => configureHostOwner({ userDataDir: f.profile, ownerId: 'successor', mode: 'cloud' })],
  ['a replaced generation', (f: Fixture) => { f.state.connected = false; }],
  ['a replaced database', (f: Fixture) => clearCurrentDbClient(f.client)],
] as const) {
  test(`a reply that lands after ${name} is refused while its round is still open`, async t => {
    const f = await fixture(t);
    const groupId = await f.create('在途');
    f.endRound(groupId, ['one', 'two']);
    await f.run('continue', groupId);
    await until(() => f.dispatches.length === 1);
    const notified = f.events.length;
    change(f);
    assert.equal(await f.reply(f.dispatches[0], '迟到'), false);
    await turns();
    assert.equal(f.dispatches.length, 1);
    assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);
    assert.equal(f.events.length, notified);
  });
}

test('the runtime publishes nothing and keeps group folders in place once a hold or owner change arrives', async t => {
  const f = await fixture(t);
  let current = true;
  const published: Array<Record<string, unknown>> = [];
  const rooms = createLocalGroupRoomsRuntime({ ...f.localGroupRooms, canWrite: () => current, canDeliver: () => current,
    holdGeneration: () => f.state.generation, publish: event => published.push(event) });
  t.after(rooms.drain);
  const port = rooms.local(() => {});
  const scope = port.captureScope();
  port.emit('room', 'updated', scope);
  assert.deepEqual(published.map(event => event.type), ['plugin_push', 'group_resource_changed']);
  const folder = botGroupFolderPath(ownerScopedUserDataPath(), 'room');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'notes.md'), 'keep');
  await assert.rejects(port.trashGroupFolder!('room', () => { throw new Error('HELD'); }), /HELD/);
  assert.equal(fs.readFileSync(path.join(folder, 'notes.md'), 'utf8'), 'keep');
  current = false;
  port.emit('room', 'updated', scope);
  assert.equal(published.length, 2);
  await assert.rejects(port.trashGroupFolder!('room'), { code: 'OWNER_CHANGED' });
  assert.equal(fs.readFileSync(path.join(folder, 'notes.md'), 'utf8'), 'keep');
  assert.deepEqual(fs.readdirSync(path.join(ownerScopedUserDataPath(), 'bot-groups-recycled')), []);
});

test('a hold during a running round refuses the late reply with no write, next dispatch or event', async t => {
  const f = await fixture(t);
  const groupId = await f.create('暂停中');
  f.endRound(groupId, ['one', 'two']);
  await f.run('continue', groupId);
  await until(() => f.dispatches.length === 1);
  const notified = f.events.length;
  f.hold();
  assert.equal(await f.reply(f.dispatches[0], '迟到'), false);
  await turns();
  f.state.held = false;
  assert.equal(await f.reply(f.dispatches[0], '迟到'), false);
  await turns();
  assert.equal(f.dispatches.length, 1);
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);
  assert.equal(f.events.length, notified);
});

test('group folders outside the owner bot-groups directory are never moved', async t => {
  const f = await fixture(t);
  const rooms = createLocalGroupRoomsRuntime({ ...f.localGroupRooms, canWrite: () => true, canDeliver: () => true,
    holdGeneration: () => f.state.generation, publish: () => {} });
  t.after(rooms.drain);
  const port = rooms.local(() => {});
  const outside = path.join(ownerScopedUserDataPath(), 'precious');
  fs.mkdirSync(outside, { recursive: true });
  for (const room of ['../precious', 'a/../../precious', '..', '.', '', 'nested/room', '/abs'])
    await assert.rejects(port.trashGroupFolder!(room), { code: 'INVALID_PARAMS' }, JSON.stringify(room));
  assert.equal(fs.existsSync(outside), true);
  assert.equal(fs.existsSync(path.join(ownerScopedUserDataPath(), 'bot-groups-recycled')), false);
});

test('a port obtained before a hold cycle or retirement refuses stale scopes and every later entry', async t => {
  const f = await fixture(t);
  const published: Array<Record<string, unknown>> = [];
  const rooms = createLocalGroupRoomsRuntime({ ...f.localGroupRooms, canWrite: () => true, canDeliver: () => true,
    holdGeneration: () => f.state.generation, publish: event => published.push(event) });
  t.after(rooms.drain);
  const port = rooms.local(() => {});
  const stale = port.captureScope();
  f.state.generation++;
  port.emit('room', 'updated', stale);
  assert.equal(published.length, 0);
  port.emit('room', 'updated', port.captureScope());
  assert.deepEqual(published.map(event => event.type), ['plugin_push', 'group_resource_changed']);
  await rooms.drain();
  assert.throws(() => port.serialize('room', async () => 'ran'), { code: 'OWNER_CHANGED' });
  assert.throws(() => port.captureScope(), { code: 'OWNER_CHANGED' });
  assert.equal(published.length, 2);
});

test('startHostProductionOwnerWithLocalGroupRooms keeps O2 fallback and refuses missing executor without writes', async t => {
  const f = await fixture(t);
  await f.handle.dispose();
  let completed = 0;
  const fallback = startHostProductionOwnerWithLocalGroupRooms(
    sources => { completed++; void sources; },
    f.sources,
    {
      ownerId: f.ownerId, accountEpoch: f.live.owner.ownerGeneration, accountRealm: f.live.realm,
      fallbackRegion: () => 'global', startupLease: null, originalDatabase: null, originalGraph: f.live.graph,
      readCurrent: () => ({ graph: f.live.graph, lease: null }), queue: f.live.queue,
      worktrees: () => f.inputs.worktrees, assertWritable: f.inputs.assertWritable,
      registerWave4OwnerPorts: f.owners.registerOwnerPorts, captureWave4: f.owners.capture,
      onCompensationError: unexpected, iconPartition: { credentials: { read: unexpected, write: unexpected }, outbound: unexpected },
      orca: { endTeam: unexpected }, drainHistories: unexpected, closeRuntime: unexpected,
      disposeSession: unexpected, clearSessionIntent: unexpected, pinned: unexpected,
      markManuallyRenamed: unexpected, acknowledgeSessionRead: unexpected,
    },
    { translate: f.localGroupRooms.translate, log: f.localGroupRooms.log, deviceId: () => 'device', bindExecution: () => undefined },
  );
  assert.equal(fallback, undefined);
  assert.equal(completed, 1);

  const started = startHostProductionOwnerWithLocalGroupRooms(
    await f.owners.beginStartup(),
    f.sources,
    {
      ownerId: f.ownerId, accountEpoch: f.live.owner.ownerGeneration, accountRealm: f.live.realm,
      fallbackRegion: () => 'global', startupLease: f.live.originalLease, originalDatabase: f.live.database,
      originalGraph: f.live.graph,
      readCurrent: () => ({ graph: f.live.graph, lease: f.state.connected ? f.live.originalLease : null }),
      queue: f.live.queue, worktrees: () => f.inputs.worktrees, assertWritable: f.inputs.assertWritable,
      registerWave4OwnerPorts: f.owners.registerOwnerPorts, captureWave4: f.owners.capture,
      onCompensationError: unexpected, iconPartition: { credentials: { read: unexpected, write: unexpected }, outbound: unexpected },
      orca: { endTeam: unexpected }, drainHistories: unexpected, closeRuntime: unexpected,
      disposeSession: unexpected, clearSessionIntent: unexpected, pinned: unexpected,
      markManuallyRenamed: unexpected, acknowledgeSessionRead: unexpected,
    },
    { translate: f.localGroupRooms.translate, log: f.localGroupRooms.log, deviceId: () => 'device', bindExecution: () => undefined },
  );
  assert.ok(started);
  assert.equal(typeof started.settleLocalGroupTurn, 'function');
  f.registerWindow();
  await assert.rejects(f.run('create', { name: '无执行器', botIds: ['one', 'two'] }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(f.client.drizzle.select({ name: botGroups.name }).from(botGroups).all(), []);
  await started.dispose();

  const liveStarted = startHostProductionOwnerWithLocalGroupRooms(
    await f.owners.beginStartup(),
    f.sources,
    {
      ownerId: f.ownerId, accountEpoch: f.live.owner.ownerGeneration, accountRealm: f.live.realm,
      fallbackRegion: () => 'global', startupLease: f.live.originalLease, originalDatabase: f.live.database,
      originalGraph: f.live.graph,
      readCurrent: () => ({ graph: f.live.graph, lease: f.state.connected ? f.live.originalLease : null }),
      queue: f.live.queue, worktrees: () => f.inputs.worktrees, assertWritable: f.inputs.assertWritable,
      registerWave4OwnerPorts: f.owners.registerOwnerPorts, captureWave4: f.owners.capture,
      onCompensationError: unexpected, iconPartition: { credentials: { read: unexpected, write: unexpected }, outbound: unexpected },
      orca: { endTeam: unexpected }, drainHistories: unexpected, closeRuntime: unexpected,
      disposeSession: unexpected, clearSessionIntent: unexpected, pinned: unexpected,
      markManuallyRenamed: unexpected, acknowledgeSessionRead: unexpected,
    },
    {
      translate: f.localGroupRooms.translate,
      log: f.localGroupRooms.log,
      drainTimeoutMs: 200,
      deviceId: () => 'device',
      bindExecution: () => scope => f.localGroupRooms.bind(scope.current),
    },
  );
  assert.ok(liveStarted);
  f.registerWindow();
  const [groupId, siblingId] = await Promise.all([f.create('宿主入口'), f.create('并发邻群')]);
  assert.notEqual(groupId, siblingId);
  f.endRound(groupId, ['one']);
  f.endRound(siblingId, ['two']);
  assert.deepEqual(await Promise.all([f.run('continue', groupId), f.run('continue', siblingId)]), [{ ok: true }, { ok: true }]);
  await until(() => f.dispatches.length === 2);
  const firstTurn = f.dispatches.find(item => item.targetSessionId === `lane-${groupId}-one`);
  const siblingTurn = f.dispatches.find(item => item.targetSessionId === `lane-${siblingId}-two`);
  assert.ok(firstTurn && siblingTurn);
  assert.equal(await liveStarted.settleLocalGroupTurn!({
    sessionId: firstTurn.targetSessionId, activeInputClientId: firstTurn.clientId, outcome: 'done', resultText: '收到',
  }), true);
  await until(() => f.messages(groupId).filter(row => row.kind === 'round-end').length === 2);
  const persisted = f.messages(groupId).filter(row => row.authorKind === 'bot');
  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted.map(row => [row.groupId, row.authorBotId, row.content]), [[groupId, 'one', '收到']]);
  assert.ok(f.events.some(event => event.type === 'group_resource_changed' && event.groupId === groupId));
  await liveStarted.dispose();
  const eventsAfterDispose = f.events.length;
  assert.equal(await liveStarted.settleLocalGroupTurn!({
    sessionId: siblingTurn.targetSessionId, activeInputClientId: siblingTurn.clientId, outcome: 'done', resultText: '退役后',
  }), false);
  await turns();
  assert.deepEqual(f.messages(siblingId).filter(row => row.authorKind === 'bot'), []);
  assert.equal(f.messages(groupId).filter(row => row.authorKind === 'bot').length, 1);
  assert.equal(f.events.length, eventsAfterDispose);
  await assert.rejects(f.run('create', { name: '退役后建群', botIds: ['one', 'two'] }));
  assert.equal(f.client.drizzle.select().from(botGroups).all().length, 2);
});

const MEMBER_TURN_TIMEOUT_MS = 2 * 60 * 60_000;

function observeMemberTimers(t: TestContext) {
  const timers: Array<{ handle: ReturnType<typeof setTimeout>; cleared: boolean }> = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delayMs?: number, ...args: unknown[]) => {
    const handle = origSetTimeout(fn, delayMs, ...args);
    if (delayMs === MEMBER_TURN_TIMEOUT_MS) timers.push({ handle, cleared: false });
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    const found = timers.find(item => item.handle === handle);
    if (found) found.cleared = true;
    return origClearTimeout(handle);
  }) as typeof clearTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  });
  return timers;
}

for (const terminalTiming of ['during-hold', 'after-release', 'never'] as const) {
  test(`continue after hold and release retires stale round (${terminalTiming}) without auto-replay and keeps same-gen idempotency`, async t => {
    const timers = observeMemberTimers(t);
    const f = await fixture(t);
    const groupId = await f.create(`恢复-${terminalTiming}`);
    f.endRound(groupId, ['one']);
    assert.deepEqual(await f.run('continue', groupId), { ok: true });
    await until(() => f.dispatches.length === 1 && timers.length === 1);
    const first = f.dispatches[0];
    const firstTimer = timers[0];
    assert.equal(firstTimer.cleared, false);
    const eventsBeforeHold = f.events.length;

    f.hold();
    if (terminalTiming === 'during-hold') {
      assert.equal(await f.reply(first, '持锁期迟到'), false);
      await turns();
      assert.equal(firstTimer.cleared, true);
      assert.equal(f.events.length, eventsBeforeHold);
      assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);
    }

    f.release();
    await turns();
    assert.equal(f.dispatches.length, 1);
    assert.equal(f.events.length, eventsBeforeHold);
    assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);

    if (terminalTiming === 'after-release') {
      assert.equal(await f.reply(first, '释放后迟到'), false);
      await turns();
      assert.equal(firstTimer.cleared, true);
      assert.equal(f.events.length, eventsBeforeHold);
      assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);
    }

    assert.deepEqual(await f.run('continue', groupId), { ok: true });
    await until(() => f.dispatches.length === 2 && timers.length === 2);
    assert.equal(firstTimer.cleared, true);
    const second = f.dispatches[1];
    const secondTimer = timers[1];
    assert.equal(second.targetSessionId, first.targetSessionId);
    assert.notEqual(second.clientId, first.clientId);
    assert.equal(secondTimer.cleared, false);

    assert.deepEqual(await f.run('continue', groupId), { ok: true });
    await turns();
    assert.equal(f.dispatches.length, 2);

    const eventsBeforeStale = f.events.length;
    assert.equal(await f.reply(first, '旧代再迟到'), false);
    await turns();
    assert.equal(f.events.length, eventsBeforeStale);
    assert.equal(secondTimer.cleared, false);
    assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);

    assert.equal(await f.reply(second, `新代回复-${terminalTiming}`), true);
    await until(() => f.messages(groupId).filter(row => row.kind === 'round-end').length === 2);
    assert.equal(secondTimer.cleared, true);
    const persisted = f.messages(groupId).filter(row => row.authorKind === 'bot');
    assert.deepEqual(persisted.map(row => [row.authorBotId, row.content]), [['one', `新代回复-${terminalTiming}`]]);
    assert.deepEqual(f.stopped, []);
  });
}

test('startHostProductionOwnerWithLocalGroupRooms recovers after hold and release when no terminal ever arrives', async t => {
  const timers = observeMemberTimers(t);
  const f = await fixture(t);
  await f.handle.dispose();
  const started = startHostProductionOwnerWithLocalGroupRooms(
    await f.owners.beginStartup(),
    f.sources,
    {
      ownerId: f.ownerId, accountEpoch: f.live.owner.ownerGeneration, accountRealm: f.live.realm,
      fallbackRegion: () => 'global', startupLease: f.live.originalLease, originalDatabase: f.live.database,
      originalGraph: f.live.graph,
      readCurrent: () => ({ graph: f.live.graph, lease: f.state.connected ? f.live.originalLease : null }),
      queue: f.live.queue, worktrees: () => f.inputs.worktrees, assertWritable: f.inputs.assertWritable,
      registerWave4OwnerPorts: f.owners.registerOwnerPorts, captureWave4: f.owners.capture,
      onCompensationError: unexpected, iconPartition: { credentials: { read: unexpected, write: unexpected }, outbound: unexpected },
      orca: { endTeam: unexpected }, drainHistories: unexpected, closeRuntime: unexpected,
      disposeSession: unexpected, clearSessionIntent: unexpected, pinned: unexpected,
      markManuallyRenamed: unexpected, acknowledgeSessionRead: unexpected,
    },
    {
      translate: f.localGroupRooms.translate, log: f.localGroupRooms.log, drainTimeoutMs: 200,
      deviceId: () => 'device', bindExecution: () => scope => f.localGroupRooms.bind(scope.current),
    },
  );
  assert.ok(started);
  t.after(started.dispose);
  f.registerWindow();

  const groupId = await f.create('主入口无终态恢复');
  f.endRound(groupId, ['one']);
  assert.deepEqual(await f.run('continue', groupId), { ok: true });
  await until(() => f.dispatches.length === 1 && timers.length === 1);
  const first = f.dispatches[0];
  const firstTimer = timers[0];

  f.hold();
  f.release();
  await turns();
  assert.equal(f.dispatches.length, 1);

  assert.deepEqual(await f.run('continue', groupId), { ok: true });
  await until(() => f.dispatches.length === 2 && timers.length === 2);
  assert.equal(firstTimer.cleared, true);
  const second = f.dispatches[1];
  assert.notEqual(second.clientId, first.clientId);

  assert.equal(await started.settleLocalGroupTurn!({
    sessionId: first.targetSessionId, activeInputClientId: first.clientId, outcome: 'done', resultText: '过期回复',
  }), false);
  await turns();
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);

  assert.equal(await started.settleLocalGroupTurn!({
    sessionId: second.targetSessionId, activeInputClientId: second.clientId, outcome: 'done', resultText: '主入口新回复',
  }), true);
  await until(() => f.messages(groupId).filter(row => row.kind === 'round-end').length === 2);
  assert.equal(timers[1].cleared, true);
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot').map(row => row.content), ['主入口新回复']);
});

test('in-flight dispatch returning late across hold and second hold never clears or aborts newer same-lane waiter', async t => {
  const timers = observeMemberTimers(t);
  const f = await fixture(t);
  const groupId = await f.create('在途派发与再次持锁');
  f.endRound(groupId, ['one']);

  const firstDispatchReturn = Promise.withResolvers<void>();
  const firstDispatchEntered = Promise.withResolvers<void>();
  let callIndex = 0;
  f.maker.afterAccepted = async () => {
    callIndex++;
    if (callIndex === 1) {
      firstDispatchEntered.resolve();
      await firstDispatchReturn.promise;
    }
  };

  try {
    assert.deepEqual(await f.run('continue', groupId), { ok: true });
    await firstDispatchEntered.promise;
    assert.equal(f.dispatches.length, 1);
    const first = f.dispatches[0];

    f.hold();
    f.release();
    await turns();
    assert.equal(f.dispatches.length, 1);

    assert.deepEqual(await f.run('continue', groupId), { ok: true });
    await until(() => f.dispatches.length === 2 && timers.length === 1);
    const second = f.dispatches[1];
    const secondTimer = timers[0];
    assert.equal(second.targetSessionId, first.targetSessionId);
    assert.notEqual(second.clientId, first.clientId);

    const eventsBeforeLateReturn = f.events.length;
    firstDispatchReturn.resolve();
    await turns();
    assert.equal(secondTimer.cleared, false);
    assert.equal(f.events.length, eventsBeforeLateReturn);
    assert.deepEqual(f.stopped, []);
    assert.equal(await f.reply(first, '旧在途迟到'), false);
    assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);

    f.hold();
    f.release();
    await turns();
    assert.equal(f.dispatches.length, 2);

    assert.deepEqual(await f.run('continue', groupId), { ok: true });
    await until(() => f.dispatches.length === 3 && timers.length === 2);
    assert.equal(secondTimer.cleared, true);
    const third = f.dispatches[2];
    const thirdTimer = timers[1];
    assert.equal(third.targetSessionId, first.targetSessionId);
    assert.notEqual(third.clientId, first.clientId);
    assert.notEqual(third.clientId, second.clientId);

    assert.equal(await f.reply(first, '一代迟到'), false);
    assert.equal(await f.reply(second, '二代迟到'), false);
    await turns();
    assert.equal(thirdTimer.cleared, false);
    assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot'), []);

    assert.equal(await f.reply(third, '三代合法回复'), true);
    await until(() => f.messages(groupId).filter(row => row.kind === 'round-end').length === 2);
    assert.equal(thirdTimer.cleared, true);
    assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot').map(row => row.content), ['三代合法回复']);
    assert.deepEqual(f.stopped, []);
  } finally {
    firstDispatchReturn.resolve();
  }
});

test('pendingInteraction paused round retires cleanly after hold and release without blocking continue', async t => {
  const timers = observeMemberTimers(t);
  const f = await fixture(t);
  const groupId = await f.create('等待交互后恢复');
  f.endRound(groupId, ['one']);
  f.state.pendingInteraction = true;

  assert.deepEqual(await f.run('continue', groupId), { ok: true });
  await until(() => f.dispatches.length === 1 && f.pendingQueries.includes(`lane-${groupId}-one`));
  const first = f.dispatches[0];
  assert.equal(timers.length, 0);

  f.hold();
  f.release();
  await turns();
  assert.equal(f.dispatches.length, 1);

  f.state.pendingInteraction = false;
  assert.deepEqual(await f.run('continue', groupId), { ok: true });
  await until(() => f.dispatches.length === 2 && timers.length === 1);
  const second = f.dispatches[1];
  assert.notEqual(second.clientId, first.clientId);

  assert.equal(await f.reply(first, '旧交互回复'), false);
  assert.equal(await f.reply(second, '新交互恢复回复'), true);
  await until(() => f.messages(groupId).filter(row => row.kind === 'round-end').length === 2);
  assert.equal(timers[0].cleared, true);
  assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot').map(row => row.content), ['新交互恢复回复']);
});

test('controls: normal two rounds, stop vs drain abort channels, owner switch, and unaffected sibling group remain isolated', async t => {
  const timers = observeMemberTimers(t);
  const f = await fixture(t);
  const normalGroup = await f.create('正常两轮');
  f.endRound(normalGroup, ['one']);
  assert.deepEqual(await f.run('continue', normalGroup), { ok: true });
  await until(() => f.dispatches.length === 1 && timers.length === 1);
  const r1 = f.dispatches[0];
  assert.equal(await f.reply(r1, '正常回合1'), true);
  await until(() => f.messages(normalGroup).filter(row => row.kind === 'round-end').length === 2);
  assert.equal(timers[0].cleared, true);

  assert.deepEqual(await f.run('continue', normalGroup), { ok: true });
  await until(() => f.dispatches.length === 2 && timers.length === 2);
  const r2 = f.dispatches[1];
  assert.notEqual(r2.clientId, r1.clientId);
  assert.equal(await f.reply(r2, '正常回合2'), true);
  await until(() => f.messages(normalGroup).filter(row => row.kind === 'round-end').length === 3);
  assert.equal(timers[1].cleared, true);
  assert.deepEqual(f.messages(normalGroup).filter(row => row.authorKind === 'bot').map(row => row.content), ['正常回合1', '正常回合2']);

  const stopGroup = await f.create('显式停止通道');
  f.endRound(stopGroup, ['one']);
  assert.deepEqual(await f.run('continue', stopGroup), { ok: true });
  await until(() => f.dispatches.length === 3 && timers.length === 3);
  const stopFirst = f.dispatches[2];
  f.hold();
  f.release();
  assert.deepEqual(await f.run('stop', stopGroup), { ok: true });
  await turns();
  assert.equal(timers[2].cleared, true);
  assert.deepEqual(f.stopped, [`close:lane-${stopGroup}-one`]);
  assert.deepEqual(await f.run('continue', stopGroup), { ok: true });
  await until(() => f.dispatches.length === 4 && timers.length === 4);
  assert.notEqual(f.dispatches[3].clientId, stopFirst.clientId);
  assert.equal(await f.reply(f.dispatches[3], '停后恢复'), true);
  await until(() => f.messages(stopGroup).filter(row => row.kind === 'round-end').length === 2);

  const staleGroup = await f.create('失权群A');
  const siblingGroup = await f.create('未失权群B');
  f.endRound(staleGroup, ['one']);
  f.endRound(siblingGroup, ['two']);
  assert.deepEqual(await f.run('continue', staleGroup), { ok: true });
  await until(() => f.dispatches.length === 5 && timers.length === 5);
  const staleA = f.dispatches[4];
  f.hold();
  f.release();

  assert.deepEqual(await f.run('continue', siblingGroup), { ok: true });
  await until(() => f.dispatches.length === 6 && timers.length === 6);
  const liveB = f.dispatches[5];
  const liveBTimer = timers[5];

  assert.equal(await f.reply(staleA, '群A旧代迟到'), false);
  assert.deepEqual(await f.run('continue', staleGroup), { ok: true });
  await until(() => f.dispatches.length === 7 && timers.length === 7);
  const liveA = f.dispatches[6];
  assert.notEqual(liveA.clientId, staleA.clientId);
  assert.equal(liveBTimer.cleared, false);

  assert.equal(await f.reply(liveB, '群B未受干扰'), true);
  await until(() => f.messages(siblingGroup).filter(row => row.kind === 'round-end').length === 2);
  assert.equal(liveBTimer.cleared, true);
  assert.deepEqual(f.messages(siblingGroup).filter(row => row.authorKind === 'bot').map(row => row.content), ['群B未受干扰']);

  assert.equal(await f.reply(liveA, '群A新代回复'), true);
  await until(() => f.messages(staleGroup).filter(row => row.kind === 'round-end').length === 2);
  assert.deepEqual(f.messages(staleGroup).filter(row => row.authorKind === 'bot').map(row => row.content), ['群A新代回复']);

  const drainGroup = await f.create('切主排空');
  f.endRound(drainGroup, ['one']);
  assert.deepEqual(await f.run('continue', drainGroup), { ok: true });
  await until(() => f.dispatches.length === 8 && timers.length === 8);
  const beforeDrain = f.dispatches[7];
  const drainStoppedBefore = f.stopped.length;
  await f.handle.dispose();
  assert.equal(timers[7].cleared, true);
  assert.deepEqual(f.stopped.slice(drainStoppedBefore), [`lane-${drainGroup}-one`]);
  assert.equal(await f.reply(beforeDrain, '退役后迟到'), false);
  assert.deepEqual(f.messages(drainGroup).filter(row => row.authorKind === 'bot'), []);

  const reopened = completeProductionOwnerWithLocalGroupRooms(await f.owners.beginStartup(), f.sources, f.inputs, f.localGroupRooms);
  t.after(reopened.dispose);
  f.registerWindow();
  assert.deepEqual(await f.run('continue', drainGroup), { ok: true });
  await until(() => f.dispatches.length === 9 && timers.length === 9);
  const afterReopen = f.dispatches[8];
  assert.notEqual(afterReopen.clientId, beforeDrain.clientId);
  assert.equal(await reopened.settleLocalGroupTurn!({
    sessionId: afterReopen.targetSessionId, activeInputClientId: afterReopen.clientId, outcome: 'done', resultText: '新主恢复',
  }), true);
  await until(() => f.messages(drainGroup).filter(row => row.kind === 'round-end').length === 2);
  assert.deepEqual(f.messages(drainGroup).filter(row => row.authorKind === 'bot').map(row => row.content), ['新主恢复']);
});

test('early terminal arriving before dispatch returns settles once, rejects duplicate, and preserves hold revocation', async t => {
  const f = await fixture(t);
  const groupId = await f.create('早到终态与拒重');
  f.endRound(groupId, ['one']);

  const releaseDispatch = Promise.withResolvers<void>();
  const earlySettled: boolean[] = [];
  const duplicateSettled: boolean[] = [];
  let mode: 'early' | 'hold' = 'early';
  f.maker.afterAccepted = async input => {
    if (mode === 'early') {
      earlySettled.push(await f.reply(input, '本机早到回复'));
      duplicateSettled.push(await f.reply(input, '本机重复回复'));
      await releaseDispatch.promise;
    } else {
      f.hold();
      earlySettled.push(await f.reply(input, '持锁早到回复'));
    }
  };

  try {
    assert.deepEqual(await f.run('continue', groupId), { ok: true });
    await until(() => earlySettled.length === 1 && duplicateSettled.length === 1);
    assert.deepEqual(earlySettled, [true]);
    assert.deepEqual(duplicateSettled, [false]);
    releaseDispatch.resolve();
    await until(() => f.messages(groupId).filter(row => row.kind === 'round-end').length === 2);
    assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot').map(row => row.content), ['本机早到回复']);

    mode = 'hold';
    assert.deepEqual(await f.run('continue', groupId), { ok: true });
    await until(() => earlySettled.length === 2);
    assert.equal(earlySettled[1], false);
    f.release();
    await turns();
    assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot').map(row => row.content), ['本机早到回复']);

    f.maker.afterAccepted = async () => {};
    assert.deepEqual(await f.run('continue', groupId), { ok: true });
    await until(() => f.dispatches.length === 3);
    assert.equal(await f.reply(f.dispatches[2], '失权后恢复回复'), true);
    await until(() => f.messages(groupId).filter(row => row.kind === 'round-end').length === 3);
    assert.deepEqual(f.messages(groupId).filter(row => row.authorKind === 'bot').map(row => row.content), ['本机早到回复', '失权后恢复回复']);
  } finally {
    releaseDispatch.resolve();
  }
});
