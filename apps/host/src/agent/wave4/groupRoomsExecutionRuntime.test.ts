import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, LOCAL_DATA_OWNER_ID } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { botProfiles, botGroups, botGroupMembers } from '../../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { ChatResponseError } from '../../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { hostOutbound } from '../../outbound.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostGroupEntry } from '../group-entry.js';
import { createHostGroupToolAuthority } from '../group-execution-local.js';
import { bindHostGroupExecutionRuntime } from '../group-execution-runtime.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { createHostChatRoomOwnerBridge } from './chatRoomOwnerBridge.js';
import { createGroupRoomsExecutionRuntime } from './groupRoomsExecutionRuntime.js';

const unexpected = (): never => { throw Error('Unexpected operation'); };
type Channel = Parameters<ReturnType<typeof createGroupRoomsExecutionRuntime>>[0];
const groupId = randomUUID(), planId = randomUUID(), rootId = randomUUID(), self = randomUUID();
const create = { name: 'Group', botIds: ['one', 'two'] };
const topic = { groupId, rootId };
const reply = () => ({ ...topic, clientId: randomUUID(), text: 'reply', mentions: { all: false, botIds: [] } });

async function fixture(t: TestContext, local = false, legacy = false) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'group-rooms-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(dir, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(source);
  const state = { held: false, generation: 0, member: true, revision: 1, writable: true, document: 1,
    detached: false, slowmode: false, before: () => {}, after: () => {}, afterTx: () => {} };
  const hold = () => { state.held = true; state.generation++; };
  const layout = hostRuntimeLayout();
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const lease = occupancy.admission!;
  const admission = legacy ? { profile: lease.profile, assertCurrent: lease.assertCurrent } : lease;
  const ownerId = local ? LOCAL_DATA_OWNER_ID : 'original';
  configureHostOwner({ userDataDir: profile, ownerId, mode: local ? 'local' : 'cloud' });
  configureAppDataDir(dir);
  const owner = getActiveDataOwnerPushStamp();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(db, ownerId);
  let server: WebSocketServer | undefined;
  let entry: ReturnType<typeof createHostGroupEntry> | null = null;
  t.after(async () => {
    entry?.dispose();
    if (server) {
      for (const ws of server.clients) ws.terminate();
      await new Promise<void>(resolve => server!.close(() => resolve()));
    }
    clearCurrentDbClient(db);
    await db.dispose();
    opened.db.close();
    occupancy.release();
    await rm(dir, { recursive: true, force: true });
  });
  const tx = db.tx.bind(db);
  db.tx = async <R>(...args: Parameters<typeof db.tx>) => {
    state.before();
    const result = await tx<R>(...args);
    state.afterTx();
    return result;
  };
  for (const id of ['one', 'two', 'three'])
    await db.drizzle.insert(botProfiles).values({ id, displayName: id, createdAt: 1, updatedAt: 1 }).run();
  const changes: string[] = [];
  const writes: Array<{ route: string; body: Record<string, unknown> }> = [];
  const actors = ['one', 'two', 'three'].map(externalId => ({
    id: randomUUID(), kind: 'bot', externalId, name: externalId, homeDeviceId: 'other-device',
  }));
  const person = { id: self, externalId: ownerId, kind: 'human', name: 'Human' };
  const members = [person, ...actors].map(actor => ({ ...actor, ownerActorId: self,
    state: actor.name === 'three' ? 'removed' : 'joined', role: actor.id === self ? 'owner' : 'member' }));
  const room = { id: groupId, kind: 'group', state: 'joined', name: 'Group', revision: 1, archived: false,
    response_mode: 'mentioned', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
  const plan = { id: planId, creator_id: self, kind: 'work', status: 'proposed', revision: 1, source_message_id: rootId,
    steps: actors.slice(0, 2).map(({ id }, position) => ({ position, botId: id, status: 'pending' })) };
  const message = { id: rootId, conversationId: groupId, authorId: self, author: person, origin: 'user',
    threadRootId: null as string | null, seq: '1', revision: 1, created_at: room.created_at, content: [{ type: 'text', text: 'Topic' }] };
  const messages = [message];
  const path = '/conversations/' + groupId;
  const dispatch = (route: string, method: string, body: Record<string, unknown>) => {
    if (route === '/me') return { actor: person, deviceId: 'device', capabilities: { companionHome: true,
      workAvailabilityVersion: 1, workNotificationsVersion: 1, independentReplies: 1, groupDiscussionParity: 1 } };
    if (route === '/actors') return [person, ...actors];
    if (route === '/executions/availability') return { items: [] };
    if (method === 'GET') {
      if (route === path + '/snapshot') return structuredClone({ room, members, messages, cursor: '1',
        reads: [{ thread_key: rootId, read_seq: '17' }] });
      if (route.startsWith(path + '/messages?')) return messages;
      if (route.startsWith(path + '/messages/')) return messages.find(m => route === path + '/messages/' + m.id);
      if (route === path + '/executions') return [];
      if (route.startsWith(path + '/plans')) return [structuredClone(plan)];
      throw Error('Unexpected read ' + route);
    }
    writes.push({ route, body });
    if (route === '/conversations') return { id: randomUUID() };
    if (route === path + '/read') return { following: body.following };
    if (route === path + '/media') return { id: randomUUID(), uploadUrl: 'https://upload.invalid/file' };
    if (route.startsWith(path + '/media/') && route.endsWith('/complete')) return {};
    if (route === path + '/messages') {
      if (state.slowmode) throw new ChatResponseError('SLOWMODE_LIMITED', 429);
      const id = randomUUID();
      messages.push({ ...message, id, content: body.content as typeof message.content, threadRootId: body.threadRootId ? rootId : null });
      return { id };
    }
    if (route === path + '/members') {
      const member = members.find(row => row.id === body.actorId)!;
      member.state = body.action === 'remove' ? 'removed' : 'invited';
      return member;
    }
    if (route === path + '/plans/' + planId) {
      assert.equal(body.expectedRevision, plan.revision++);
      return plan;
    }
    if (route === path) return Object.assign(room, body);
    if (route === path + '/messages/' + rootId + '/continue') return {};
    throw Error('Unexpected write ' + route);
  };
  if (!local) {
    server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const subscribed = Promise.withResolvers<void>();
    server.on('connection', ws => ws.on('message', bytes => {
      const { type } = JSON.parse(bytes.toString());
      if (type === 'auth') ws.send(JSON.stringify({ type: 'ready', actorId: self }));
      if (type === 'subscribe') subscribed.resolve();
    }));
    entry = createHostGroupEntry({
      translate: key => key,
      endpoint: () => 'http://127.0.0.1:' + address.port, token: () => 'fixture', openSocket: async url => new WebSocket(url),
      changed: id => changes.push(id), profileHeld: () => state.held, profileHoldGeneration: () => state.generation,
      captureAccess: unexpected,
      async request<T>(route: string, signal: AbortSignal, method = 'GET', body?: unknown, _actor?: string,
        check?: () => void, _readOnly?: boolean, prepare?: () => void | Promise<void>, beforeDispatch?: () => void) {
        signal.throwIfAborted();
        await prepare?.();
        check?.();
        const mutation = method !== 'GET' && route.startsWith('/conversations');
        if (mutation) state.before();
        beforeDispatch?.();
        const response = dispatch(route, method, body as Record<string, unknown>);
        if (mutation) state.after();
        return response as T;
      },
      execution: { deviceId: () => 'device', log: error => subscribed.reject(error),
        bind: scope => bindHostGroupExecutionRuntime(scope, {
          input: { dispatchGroup: unexpected, isGroupInputLive: unexpected, stopGroupInput: unexpected, closeRuntime: unexpected },
          authority: createHostGroupToolAuthority(key => key), maker: () => null, companionCanClaim: () => false,
          readPrimaryRoute: unexpected, openDefaults: unexpected, readLocalActivity: unexpected, pendingInteraction: unexpected,
          worktree: createHostWorktreeLifecycle(profile), sessionCreated: unexpected, sessionPatched: unexpected,
          decidePlan: unexpected, translate: key => key, log: { warn: unexpected },
        }),
      },
    });
    entry.refreshExecution();
    await subscribed.promise;
    assert.equal(entry.executionReady(), true);
    changes.length = 0;
  }
  const document = { id: 1, revision: 1, assertCurrent() { if (state.document !== 1) throw Error('NAVIGATED'); } };
  const win = { document, registrationId: randomUUID(), focusGeneration: 1, role: 'main' as const, visible: () => true,
    sender: { id: 1, mainFrame: {}, isDestroyed: () => false, isFocused: () => true } };
  const abort = new AbortController();
  const checks: Array<() => boolean> = [];
  const ctx: HostIpcHandlerContext = { caller: 'local', callerDocument: randomUUID(), owner, signal: abort.signal,
    registerReplyCheck: check => checks.push(check), assertCallerAuthorized: () => document.assertCurrent() };
  const assertMember = (roomId?: string) => {
    if (roomId !== undefined && (roomId !== groupId || !state.member)) throw Error('MEMBERSHIP_RETIRED');
  };
  const writable = () => { if (!state.writable) throw Error('WRITE_REVOKED'); };
  const lifetime = new AbortController();
  let requestId = randomUUID();
  const bridge = createHostChatRoomOwnerBridge({
    currentSession: () => ({ owner: ownerId, generation: owner.ownerGeneration, realm: 'global', profile, admission,
      holdGeneration: state.generation, profileHeld: state.held }),
    groupEntry: () => entry, currentWindow: () => win,
    capture: () => ({
      requestId, registerReplyCheck: check => checks.push(check), assertMember, assertWritable: writable,
      registerForeground: unexpected, avatars: { directory: profile, scopeKey: ownerId, authorize: unexpected,
        localBlob: unexpected, get: unexpected, put: unexpected, fetchPublic: unexpected, fetchFromDevice: unexpected },
      queries: {
        status: unexpected, ownedBots: unexpected, joined: unexpected, changed: unexpected, resolveToken: unexpected, preview: unexpected,
        projections: { mask: unexpected, mentions: unexpected, thread: unexpected, listThreads: unexpected, readers: unexpected, reactorsPage: unexpected },
        group: { cached: unexpected, hidden: unexpected, isLocal: unexpected, canDisplayCached: unexpected,
          local: unexpected, detail: unexpected, forget: unexpected, save: unexpected, missingOrDenied: unexpected },
        mutateMask: unexpected, markMentions: unexpected, markThread: unexpected, reactorPage: unexpected,
        reactorMembers: unexpected, invitation: unexpected, notifyRevoke: unexpected,
      },
    }),
  });
  const execute = createGroupRoomsExecutionRuntime({
    profile, lease: () => admission, profileHeld: () => state.held, holdGeneration: () => state.generation,
    assertWritable: () => admission.assertCurrent(), groupEntry: () => state.detached ? null : entry,
    capture(_ctx, roomId) {
      const revision = state.revision;
      return {
        revision: String(revision),
        authority: local ? { principal: ownerId, requestId, receiptLifetime: lifetime.signal,
          assertReadable: assertMember, assertWritable: writable } : bridge(document).authority,
        assertGrantCurrent() {
          if (state.revision !== revision) throw Error('GRANT_REPLACED');
          assertMember(roomId);
        },
      };
    },
    local: check => ({
      now: Date.now, createId: () => groupId, captureScope: () => undefined, serialize: (_id, run) => run(),
      runtime: () => undefined, forgetRuntime: check, emit: (_id, event) => changes.push(event),
      cancelRound: async () => check(), cancelPlanning: () => false, haltStep: async () => check(),
      stopPlan: unexpected, startRound: unexpected,
    }),
  });
  const run = (channel: Channel, input: unknown, id = randomUUID()) => {
    requestId = id;
    return execute(channel, [input], ctx);
  };
  return { dir, run, state, writes, changes, hold, db, members, checks, abort, release: occupancy.release,
    rebind: () => setCurrentDbClient(db, ownerId),
    switchOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'successor' }),
    disconnect: () => entry?.dispose() };
}

test('native entry routes eleven group commands and three thread writes through the original planner and room', async t => {
  const f = await fixture(t);
  const invoke = async (key: Channel, input: unknown) => {
    const result = await f.run(key, input) as { ok: boolean; messageId?: string };
    assert.equal(result.ok, true, key + JSON.stringify(result));
    return result;
  };
  await invoke('maker:bot-group:create', create);
  await invoke('maker:bot-group:update', { groupId, name: 'Renamed', autoContinue: false });
  await invoke('maker:bot-group:continue', groupId);
  for (const action of ['start', 'continue', 'retry', 'edit', 'dismiss'] as const)
    await invoke(`maker:bot-group:plan-${action}`, { groupId, planId, ...(action === 'edit' ? { action: 'remove', position: 1 } : {}) });
  await invoke('maker:bot-group:stop', groupId);
  assert.deepEqual(f.writes.filter(w => w.route.includes('/plans/')).map(w => w.body.action),
    ['start', 'continue', 'retry', 'remove', 'dismiss', 'stop']);
  assert.ok(f.writes.some(w => w.route.endsWith(rootId + '/continue')));
  await invoke('maker:chat-server:followThread', { ...topic, following: true });
  assert.equal(f.writes.at(-1)?.body.readSeq, '17');
  const messageId = (await invoke('maker:chat-server:reply', reply())).messageId;
  assert.ok(messageId);
  assert.equal(f.writes.at(-1)?.body.independentReplies, true);
  await invoke('maker:chat-server:reply', { ...reply(), quote: { messageId } });
  assert.equal(f.writes.at(-1)?.body.replyToId, messageId);
  await invoke('maker:chat-server:shareToMain', { groupId, messageId });
  assert.deepEqual(f.writes.at(-1)?.body.mentions, [self]);
  await invoke('maker:bot-group:set-members', { groupId, botIds: ['one'] });
  assert.equal(f.members[2].state, 'removed');
  await invoke('maker:bot-group:delete', groupId);
  assert.equal(f.checks.every(check => check()), true);
});

test('the original document receives a committed creation once across a hold cycle and concurrent replay', async t => {
  const f = await fixture(t);
  const id = randomUUID();
  const run = () => f.run('maker:bot-group:create', create, id);
  f.state.after = f.hold;
  const [first, duplicate] = await Promise.all([run(), run()]);
  assert.ok((first as { groupId: string }).groupId);
  assert.deepEqual(duplicate, first);
  assert.ok(f.checks.every(check => check()));
  assert.deepEqual(f.changes, []);
  f.state.held = false;
  assert.deepEqual(await run(), first);
  await assert.rejects(f.run('maker:bot-group:create', { ...create, name: 'Other' }, id), /OPERATION_CONFLICT/);
  assert.equal(f.writes.length, 1);
  f.state.document++;
  assert.equal(f.checks.at(-1)!(), false);
});

test('room, membership, permission, document and hold fences run at the last dispatch', async t => {
  const f = await fixture(t);
  for (const channel of ['maker:chat-server:followThread', 'maker:chat-server:reply', 'maker:chat-server:shareToMain'] as const) {
    await assert.rejects(f.run(channel, { ...reply(), groupId: randomUUID() }), /MEMBERSHIP_RETIRED/);
  }
  const cursor = () => f.run('maker:chat-server:followThread', { ...topic, following: true });
  f.state.before = () => { f.state.writable = false; };
  await assert.rejects(cursor(), /WRITE_REVOKED/);
  f.state.writable = true;
  f.state.before = () => { f.state.revision++; };
  await assert.rejects(f.run('maker:bot-group:plan-start', { groupId, planId }), /GRANT_REPLACED/);
  f.state.before = () => { f.state.document++; };
  await assert.rejects(f.run('maker:bot-group:set-members', { groupId, botIds: ['one'] }), /NAVIGATED/);
  f.state.document = 1;
  f.state.before = f.hold;
  await assert.rejects(f.run('maker:chat-server:reply', reply()));
  assert.equal(f.state.held, true);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.changes, []);
});

test('a lost post response remains unknown without sending a second reply', async t => {
  const f = await fixture(t);
  const value = reply();
  f.state.after = () => { f.hold(); f.state.held = false; throw Error('reply lost'); };
  for (let i = 0; i < 2; ++i)
    await assert.rejects(f.run('maker:chat-server:reply', value, value.clientId), { code: 'RESULT_UNKNOWN' });
  assert.equal(f.writes.length, 1);
  await assert.rejects(f.run('maker:chat-server:reply', value), { code: 'RESULT_UNKNOWN' });
  await assert.rejects(f.run('maker:chat-server:reply', { ...value, text: 'Changed' }), /OPERATION_CONFLICT/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].body.operationId, value.clientId);
});

for (const failure of ['upload', 'slowmode', 'lost response']) {
  test('retrying a thread reply with an attachment after ' + failure, async t => {
    const f = await fixture(t);
    const path = join(f.dir, 'note.txt');
    await writeFile(path, 'note');
    const input = { ...reply(), attachments: [{ id: randomUUID(), name: 'note.txt', path, category: 'text', mimeType: 'text/plain' }] };
    let offline = failure === 'upload';
    t.mock.method(hostOutbound, 'outboundFetch', async () => {
      if (offline) throw Error('offline');
      return new Response();
    });
    const send = () => f.run('maker:chat-server:reply', input) as Promise<{ ok: boolean; errorCode?: string }>;
    const posts = () => f.writes.filter(write => write.route.endsWith('/messages')).length;
    if (failure === 'lost response') {
      f.state.after = () => { if (posts()) throw Error('lost'); };
      await assert.rejects(send(), { code: 'RESULT_UNKNOWN' });
      f.state.revision++;
      await assert.rejects(send(), { code: 'RESULT_UNKNOWN' });
      assert.equal(posts(), 1);
      return;
    }
    f.state.slowmode = failure === 'slowmode';
    const failed = await send();
    assert.equal(failed.errorCode, offline ? 'SERVICE_ERROR' : 'SLOWMODE_LIMITED');
    assert.equal(posts(), offline ? 0 : 1);
    assert.ok(f.writes.some(write => write.route.endsWith('/media')));
    offline = f.state.slowmode = false;
    if (failure === 'slowmode') f.state.revision++;
    assert.equal((await send()).ok, true);
    assert.equal(posts(), failure === 'upload' ? 1 : 2);
  });
}

test('retrying a thread reply with the same clientId survives room revision changes', async t => {
  await t.test('pre-dispatch failure then revision change', async child => {
    const f = await fixture(child);
    const first = reply();
    f.state.before = () => { throw Error('offline'); };
    const failed = await f.run('maker:chat-server:reply', first, first.clientId) as { ok: boolean };
    assert.equal(failed.ok, false);
    assert.equal(f.writes.length, 0);
    f.state.before = () => {};
    f.state.revision++;
    const retried = await f.run('maker:chat-server:reply', first) as { ok: boolean; messageId: string };
    assert.equal(retried.ok, true);
    assert.ok(retried.messageId);
    assert.equal(f.writes.length, 1);
  });

  await t.test('pre-dispatch failure then revision and mentions change', async child => {
    const f = await fixture(child);
    const rich = reply();
    f.state.before = () => { throw Error('offline'); };
    const failed = await f.run('maker:chat-server:reply', rich) as { ok: boolean };
    assert.equal(failed.ok, false);
    assert.equal(f.writes.length, 0);
    f.state.before = () => {};
    f.state.revision++;
    const richRetried = await f.run('maker:chat-server:reply', {
      ...rich,
      mentions: { all: false, botIds: ['one'] },
    }) as { ok: boolean; messageId: string };
    assert.equal(richRetried.ok, true);
    assert.ok(richRetried.messageId);
    assert.equal(f.writes.length, 1);
  });

  await t.test('lost post response then revision change', async child => {
    const f = await fixture(child);
    const lost = reply();
    f.state.after = () => { f.hold(); f.state.held = false; throw Error('reply lost'); };
    await assert.rejects(f.run('maker:chat-server:reply', lost, lost.clientId), { code: 'RESULT_UNKNOWN' });
    assert.equal(f.writes.length, 1);
    f.state.revision++;
    await assert.rejects(f.run('maker:chat-server:reply', lost), { code: 'RESULT_UNKNOWN' });
    await assert.rejects(f.run('maker:chat-server:reply', lost, lost.clientId), { code: 'RESULT_UNKNOWN' });
    await assert.rejects(f.run('maker:chat-server:reply', { ...lost, text: 'Changed' }), /OPERATION_CONFLICT/);
    assert.equal(f.writes.length, 1);
  });
});

for (const reason of ['abort', 'release', 'owner', 'connection', 'grant', 'membership', 'entry', 'database', 'legacy'] as const)
  test('committed thread cursor cannot cross ' + reason, async t => {
    const f = await fixture(t, false, reason === 'legacy');
    f.state.after = {
      abort: () => f.abort.abort(), release: f.release, owner: f.switchOwner, connection: f.disconnect,
      grant: () => { f.state.revision++; }, membership: () => { f.state.member = false; },
      entry: () => { f.state.detached = true; }, database: f.rebind, legacy: f.hold,
    }[reason];
    await assert.rejects(f.run('maker:chat-server:followThread', { ...topic, following: true }));
    assert.equal(f.writes.length, 1);
    assert.equal(f.checks.at(-1)!(), false);
    assert.deepEqual(f.changes, []);
  });

test('thread delivery after hold does not schedule another cursor, post or notification', async t => {
  for (const channel of ['maker:chat-server:followThread', 'maker:chat-server:reply', 'maker:chat-server:shareToMain'] as const)
    await t.test(channel, async child => {
      const f = await fixture(child);
      const posted = await f.run('maker:chat-server:reply', reply()) as { messageId: string };
      f.changes.length = 0;
      f.state.after = f.hold;
      const input = channel.endsWith('followThread') ? { ...topic, following: true }
        : channel.endsWith('reply') ? reply() : { groupId, messageId: posted.messageId };
      const result = await f.run(channel, input) as { ok: boolean };
      assert.equal(result.ok, true);
      assert.equal(f.writes.length, 2);
      assert.deepEqual(f.changes, []);
      assert.ok(f.checks.every(check => check()));
    });
});

test('a lost local transaction response cannot dispatch the same creation again', async t => {
  const f = await fixture(t, true);
  const id = randomUUID();
  const run = () => f.run('maker:bot-group:create', create, id);
  let attempts = 0;
  f.state.before = () => { attempts++; };
  f.state.afterTx = () => { f.hold(); throw Error('response lost'); };
  await assert.rejects(run());
  assert.equal(f.db.drizzle.select().from(botGroups).all().length, 1);
  f.state.held = false;
  await assert.rejects(run());
  assert.equal(attempts, 1);
});

test('local member changes retry before dispatch while a committed update cannot overwrite a later rename', async t => {
  const f = await fixture(t, true);
  await f.run('maker:bot-group:create', create);
  const membersId = randomUUID();
  const setMembers = () => f.run('maker:bot-group:set-members', { groupId, botIds: ['two', 'three'] }, membersId);
  f.state.before = f.hold;
  await assert.rejects(setMembers(), { code: 'PRECONDITION_FAILED' });
  f.state.before = () => {};
  f.state.held = false;
  assert.deepEqual(await setMembers(), { ok: true });
  assert.deepEqual(f.db.drizzle.select().from(botGroupMembers).all().map(m => m.botId).sort(), ['three', 'two']);
  const updateId = randomUUID();
  const rename = () => f.run('maker:bot-group:update', { groupId, name: 'First' }, updateId);
  const first = rename();
  assert.equal(f.db.drizzle.select().from(botGroups).all()[0].name, 'First');
  f.state.writable = false;
  await assert.rejects(first, /WRITE_REVOKED/);
  f.state.writable = true;
  await f.run('maker:bot-group:update', { groupId, name: 'Later' });
  await assert.rejects(rename(), /WRITE_REVOKED/);
  assert.equal(f.db.drizzle.select().from(botGroups).all()[0].name, 'Later');
});

test('local SQLite commits survive hold with no subsequent side effect or cloud fallback', async t => {
  const f = await fixture(t, true);
  const groups = () => f.db.drizzle.select().from(botGroups).all();
  const id = randomUUID();
  const run = () => f.run('maker:bot-group:create', create, id);
  f.state.before = f.hold;
  await assert.rejects(run(), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.state.held, true);
  assert.deepEqual(groups(), []);
  f.state.held = false;
  f.state.before = () => {};
  f.state.afterTx = f.hold;
  const [created, duplicate] = await Promise.all([run(), run()]);
  assert.deepEqual(duplicate, created);
  assert.deepEqual(created, { ok: true, groupId });
  assert.equal(groups().length, 1);
  assert.deepEqual(await f.run('maker:bot-group:create', create, id), created);
  f.state.held = false;
  const update = f.run('maker:bot-group:update', { groupId, name: 'Updated' });
  assert.equal(groups()[0].name, 'Updated');
  f.hold();
  assert.deepEqual(await update, { ok: true });
  f.state.held = false;
  assert.deepEqual(await f.run('maker:bot-group:set-members', { groupId, botIds: ['two', 'three'] }), { ok: true });
  assert.deepEqual(f.db.drizzle.select().from(botGroupMembers).all().map(m => m.botId).sort(), ['three', 'two']);
  f.state.held = false;
  assert.deepEqual(await f.run('maker:bot-group:delete', groupId), { ok: true });
  assert.deepEqual(groups(), []);
  assert.deepEqual(f.changes, []);
  f.state.held = false;
  await assert.rejects(f.run('maker:chat-server:reply', reply()), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(f.writes, []);
});
