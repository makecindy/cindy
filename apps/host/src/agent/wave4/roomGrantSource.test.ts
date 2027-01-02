import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, LOCAL_DATA_OWNER_ID } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostGroupEntry } from '../group-entry.js';
import { createHostGroupToolAuthority } from '../group-execution-local.js';
import { bindHostGroupExecutionRuntime } from '../group-execution-runtime.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { createRequestDocumentRegistry } from '../../assembly/request-document.js';
import { createRoomGrantSource } from './roomGrantSource.js';
import { createGroupRoomsExecutionRuntime } from './groupRoomsExecutionRuntime.js';

const unexpected = (): never => { throw Error('Unexpected operation'); };
const self = randomUUID(), groupId = randomUUID();
const update = 'maker:bot-group:update', remove = 'maker:bot-group:delete';
const input = { groupId, name: 'Edited' };
type Action = Parameters<ReturnType<typeof createRoomGrantSource>>[2];

const tokenFor = (issuer: string, subject: string) => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ iss: issuer, sub: subject })}.sig`;
};

async function fixture(t: TestContext) {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), 'group-rooms-')));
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
  const state = { held: false, generation: 0, realm: 'global', writable: true,
    detached: false, before: (): void => {}, after: (_id: string): void => {}, snapshot: (): void => {} };
  const hold = () => { state.held = true; state.generation++; };
  const layout = hostRuntimeLayout();
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const lease = occupancy.admission!;
  const ownerId = 'original', issuer = 'https://auth.test';
  configureHostOwner({ userDataDir: profile, ownerId, mode: 'cloud' });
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
  const person = { id: self, externalId: `${issuer}#${ownerId}`, kind: 'human', name: 'Human' };
  const member = { ...person, ownerActorId: self, state: 'joined', role: 'owner', guestAccess: 'none', accessRevision: 1 };
  const bot = { ...member, kind: 'bot', id: randomUUID(), role: 'member' };
  const room = { id: groupId, kind: 'group', revision: 1, archived: false, state: 'joined' };
  const writes: string[] = [], requests: string[] = [], changes: string[] = [];
  let client: WebSocket, peer: WebSocket;
  let cursor = 0;
  const frame = (change: object, scope = 'actor:' + self) => JSON.stringify({
    type: 'changes', scope, cursor: String(++cursor), changes: [{ entityId: groupId, ...change }],
  });
  const raw = (change: object, scope?: string) => client.emit('message', frame(change, scope));
  const dispatch = (route: string, method: string, body: Record<string, unknown>) => {
    requests.push(route);
    if (route === '/me') return { actor: person, deviceId: 'device', capabilities: {
      companionHome: true, workAvailabilityVersion: 1, workNotificationsVersion: 1 } };
    if (route === '/actors') return [person];
    if (route === '/executions/availability') return { items: [] };
    if (route === '/conversations/' + groupId + '/snapshot') {
      const result = structuredClone({ room, members: [member, bot], messages: [], cursor: '1' });
      state.snapshot();
      return result;
    }
    if (method === 'GET') return unexpected();
    writes.push(route);
    state.after(String(body.operationId));
    return { ...room, ...body };
  };
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const subscribed = Promise.withResolvers<void>();
  server.on('connection', ws => (peer = ws).on('message', bytes => {
    const { type } = JSON.parse(bytes.toString());
    if (type === 'auth') ws.send(JSON.stringify({ type: 'ready', actorId: self }));
    if (type === 'subscribe') subscribed.resolve();
  }));
  entry = createHostGroupEntry({
    translate: key => key,
    endpoint: () => 'http://127.0.0.1:' + address.port, token: () => tokenFor(issuer, ownerId), openSocket: async url => client = new WebSocket(url),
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

  const registry = createRequestDocumentRegistry();
  const admission = () => lease;
  const groupEntry = () => state.detached ? null : entry;
  const window = () => {
    const life = new AbortController();
    const registration = { connection: Symbol(), document: randomUUID(), owner, signal: life.signal };
    const prefetch = createRoomGrantSource({ profile, admission, groupEntry, realm: () => state.realm }, registration);
    function request() {
      const abort = new AbortController(), replies: Array<() => boolean> = [], finish: Array<() => void> = [];
      const ctx: HostIpcHandlerContext = { caller: 'local', callerDocument: registration.document, owner,
        signal: abort.signal, registerReplyCheck: fn => replies.push(fn), onReplyFinished: fn => finish.push(fn),
        assertCallerAuthorized() { if (!state.writable) throw Error('REVOKED'); } };
      registry.bindAuthenticatedRequest(ctx, registration);
      const original = registry.capture(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent })!;
      const scope = { ...original, assertBeforeCommit: lease.assertCurrent };
      const prepare = (channel: Action = update, payload: unknown = input) => prefetch(ctx, scope, channel, payload);
      async function invoke(channel: typeof update | typeof remove = update, actual = channel) {
        const payload = channel === remove ? groupId : input;
        const grant = await prepare(channel, payload);
        const execute = createGroupRoomsExecutionRuntime({ profile, lease: admission, groupEntry,
          profileHeld: () => state.held, holdGeneration: () => state.generation, assertWritable: lease.assertCurrent,
          capture: grant.capture, local: unexpected });
        return grant.run(() => execute(actual, [payload], ctx));
      }
      return { prepare, invoke, ctx, abort, scope, prefetch, valid: () => replies.every(fn => fn()), finish: () => finish.forEach(fn => fn()) };
    }
    return { request, life };
  };
  return { entry, window, state, room, person, member, bot, raw, writes, changes, requests, hold, release: occupancy.release, issuer, ownerId,
    async disconnect() {
      const closed = once(client, 'close');
      peer.terminate();
      await closed;
    },
    rebind: () => setCurrentDbClient(db, ownerId), switchOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'other' }),
    reset: () => client.emit('message', JSON.stringify({ type: 'scope_error', scope: 'actor:' + self, code: 'RESET_REQUIRED',
      error: { code: 'RESET_REQUIRED', details: { head: '5' } } })),
    async change(row: object) {
      const seen = once(client, 'message');
      peer.send(frame(row));
      await seen;
    },
  };
}

test('each original registration has one principal, each call a fresh id and exactly one target', async t => {
  const f = await fixture(t);
  const a = f.window(), b = f.window();
  const req = a.request();
  const first = await req.prepare();
  const { authority, revision } = first.capture(req.ctx, groupId);
  const second = a.request(), other = b.request();
  const same = (await second.prepare()).capture(second.ctx, groupId).authority;
  const distinct = (await other.prepare()).capture(other.ctx, groupId).authority;
  assert.equal(authority.receiptLifetime, f.entry.captureConnectionLifetime()!.signal);
  assert.equal(same.principal, authority.principal);
  assert.notEqual(distinct.principal, authority.principal);
  assert.notEqual(same.requestId, authority.requestId);
  assert.throws(() => authority.assertWritable(groupId));
  first.run(() => {
    authority.assertWritable(groupId);
    assert.throws(() => same.assertWritable(groupId));
  });
  assert.throws(() => first.run(unexpected), /Original room authorization/);
  assert.throws(() => first.capture(other.ctx, groupId));
  await assert.rejects(req.prefetch(req.ctx, { ...req.scope, registration: { ...req.scope.registration } }, update, input));
  assert.throws(() => authority.assertReadable(randomUUID()));
  f.bot.accessRevision++;
  const next = a.request();
  assert.notEqual((await next.prepare()).capture(next.ctx, groupId).revision, revision);
  req.finish();
  assert.throws(() => authority.assertReadable(groupId));
  a.life.abort();
  assert.equal(second.valid(), false);
  assert.equal(other.valid(), true);
  f.rebind();
  assert.equal(other.valid(), false);
});

test('create and preview have no room privileges, reads cannot advance a thread without markRead', async t => {
  const f = await fixture(t);
  const request = f.window().request;
  for (const key of ['maker:bot-group:create', 'maker:chat-server:previewInvite'] as const) {
    const r = request();
    const grant = await r.prepare(key, {});
    const { authority } = grant.capture(r.ctx, undefined);
    assert.throws(() => authority.assertReadable(groupId));
    grant.run(() => {
      if (key.endsWith('create')) authority.assertWritable();
      else assert.throws(() => authority.assertWritable());
    });
  }
  assert.ok(!f.requests.some(route => route.endsWith('/snapshot')));
  for (const markRead of [true, false]) {
    const r = request();
    const grant = await r.prepare('maker:chat-server:thread', { groupId, markRead });
    const { authority } = grant.capture(r.ctx, groupId);
    grant.run(() => {
      if (markRead) authority.assertWritable(groupId);
      else assert.throws(() => authority.assertWritable(groupId));
    });
  }
  f.state.generation++;
  f.state.held = true;
  const count = f.requests.length;
  await assert.rejects(request().prepare());
  assert.equal(f.requests.length, count);
});

test('missing membership, wrong actor, inactive room and malformed access never reach a mutation', async t => {
  const f = await fixture(t);
  const request = f.window().request;
  for (const patch of [{ state: 'removed' }, { role: 'member' }, { ownerActorId: randomUUID() },
    { accessRevision: -1 }, { guestAccess: 'bad' }, { role: 'guest', guestAccess: 'tools' }]) {
    const prior = { ...f.member };
    Object.assign(f.member, patch);
    await assert.rejects(request().prepare());
    Object.assign(f.member, prior);
  }
  f.member.role = 'guest';
  await assert.rejects(request().prepare('maker:chat-server:reply'));
  f.member.guestAccess = 'chat';
  await request().prepare('maker:chat-server:reply');
  await assert.rejects(request().prepare('maker:bot-group:plan-start'));
  f.member.role = 'owner';
  f.room.archived = true;
  await assert.rejects(request().prepare());
  f.room.archived = false;
  f.person.id = randomUUID();
  await assert.rejects(request().prepare());
  assert.deepEqual(f.writes, []);
});

test('uncoalesced changes fence an in-flight snapshot and the final dispatch with no viewer', async t => {
  const f = await fixture(t);
  const request = f.window().request;
  f.state.snapshot = () => f.raw({ type: 'membership.changed', data: { actorId: self, state: 'removed' } });
  await assert.rejects(request().prepare());
  f.state.snapshot = () => {};
  f.state.before = () => f.raw({ type: 'membership.changed', data: { actorId: self, role: 'member' } });
  await assert.rejects(request().invoke());
  f.state.before = f.hold;
  await assert.rejects(request().invoke());
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.changes, []);
});

test('actor and room deltas, reset, abort and loss of the original lease invalidate delivery immediately', async t => {
  const f = await fixture(t);
  const request = f.window().request;
  const r = request();
  await r.prepare();
  await f.change({ type: 'membership.changed', entityId: randomUUID() });
  assert.ok(r.valid());
  await f.change({ type: 'membership.changed', data: { actorId: self, state: 'removed' } });
  assert.equal(r.valid(), false);
  for (const revoke of [(q: typeof r) => q.abort.abort(), () => f.raw({ type: 'membership.changed', entityId: f.bot.id,
    data: { accessRevision: 3 } }, 'conversation:' + groupId), () => f.reset(), () => f.raw({ type: 'actor.changed' }),
    () => { f.state.realm = 'next'; }, () => { f.state.writable = false; }, f.release]) {
    f.state.writable = true;
    const q = request();
    await q.prepare();
    revoke(q);
    assert.equal(q.valid(), false);
  }
});

test('only the confirmed original update survives its echo and a hold stopping the last executor', async t => {
  const f = await fixture(t);
  const r = f.window().request();
  f.state.after = operationId => {
    f.raw({ type: 'conversation.updated', data: { operationId } });
    f.hold();
    f.entry.stopExecution();
  };
  assert.deepEqual(await r.invoke(), { ok: true });
  assert.equal(f.writes.length, 1);
  assert.ok(r.valid());
  assert.ok(f.entry.captureConnectionLifetime());
  await f.disconnect();
  assert.equal(r.valid(), false);
});

test('unconfirmed echo and membership drift during a second snapshot cannot authorize a reply', async t => {
  const f = await fixture(t);
  const request = f.window().request;
  await assert.rejects(request().invoke(remove, update), /Room action changed/);
  f.state.snapshot = () => { f.bot.accessRevision++; };
  await assert.rejects(request().invoke());
  assert.deepEqual(f.writes, []);
  f.state.snapshot = () => {};
  f.state.after = operationId => {
    f.raw({ type: 'conversation.updated', data: { operationId } });
    throw Error('LOST_RECEIPT');
  };
  const lost = request();
  await assert.rejects(lost.invoke());
  assert.equal(lost.valid(), false);
  assert.equal(f.writes.length, 1);
});

test('correlated archive delivers, external revision and subsequent owner replacement deny the receipt', async t => {
  const f = await fixture(t);
  const request = f.window().request;
  f.state.after = operationId => f.raw({ type: 'conversation.updated', data: { operationId, archived: true } });
  const r = request();
  assert.deepEqual(await r.invoke(remove), { ok: true });
  assert.ok(r.valid());
  f.member.role = 'member';
  f.state.after = operationId => f.raw({ type: 'membership.changed', data: { operationId, actorId: self, state: 'left' } });
  const leave = request();
  assert.deepEqual(await leave.invoke(remove), { ok: true });
  assert.ok(leave.valid());
  f.member.role = 'owner';
  f.state.after = () => f.raw({ type: 'conversation.updated', data: { operationId: randomUUID() } });
  await assert.rejects(request().invoke());
  assert.equal(r.valid(), false);
  const last = request();
  await last.prepare();
  f.switchOwner();
  assert.equal(last.valid(), false);
});

const localKeys = ['maker:bot-group:create', 'maker:bot-group:update', 'maker:bot-group:set-members', 'maker:bot-group:delete',
  'maker:bot-group:continue', 'maker:bot-group:stop'] as const;
const cloudKeys = ['maker:bot-group:plan-start', 'maker:bot-group:plan-edit', 'maker:bot-group:plan-retry',
  'maker:bot-group:plan-continue', 'maker:bot-group:plan-dismiss', 'maker:chat-server:followThread', 'maker:chat-server:reply', 'maker:chat-server:reply:v2',
  'maker:chat-server:shareToMain', 'maker:chat-server:listThreads', 'maker:chat-server:previewInvite',
  'maker:chat-server:readers', 'maker:chat-server:reactors', 'maker:chat-server:thread', 'maker:chat-server:acceptInvite',
  'maker:chat-server:createInvite', 'maker:chat-server:manage', 'maker:chat-server:mask', 'maker:chat-server:mentions',
  'maker:chat-server:ownedBots', 'maker:chat-server:react', 'maker:chat-server:revokeInvite'] as const;

async function localFixture(t: TestContext) {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), 'local-rooms-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  await mkdir(profile, { recursive: true });
  await mkdir(join(dir, 'source'));
  const state = { held: false, realm: 'global', writable: true };
  const layout = hostRuntimeLayout();
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: join(dir, 'source'), assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const lease = occupancy.admission!;
  configureHostOwner({ userDataDir: profile, ownerId: LOCAL_DATA_OWNER_ID, mode: 'local' });
  configureAppDataDir(dir);
  const owner = getActiveDataOwnerPushStamp();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: LOCAL_DATA_OWNER_ID, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(db, LOCAL_DATA_OWNER_ID);
  t.after(async () => {
    clearCurrentDbClient(db);
    await db.dispose();
    opened.db.close();
    occupancy.release();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const registry = createRequestDocumentRegistry();
  const life = new AbortController();
  const registration = { connection: Symbol(), document: randomUUID(), owner, signal: life.signal };
  const prefetch = createRoomGrantSource({ profile, admission: () => lease, groupEntry: () => null, realm: () => state.realm },
    registration);
  function request() {
    const abort = new AbortController(), replies: Array<() => boolean> = [], finish: Array<() => void> = [];
    const ctx: HostIpcHandlerContext = { caller: 'local', callerDocument: registration.document, owner,
      signal: abort.signal, registerReplyCheck: fn => replies.push(fn), onReplyFinished: fn => finish.push(fn),
      assertCallerAuthorized() { if (!state.writable) throw Error('REVOKED'); } };
    registry.bindAuthenticatedRequest(ctx, registration);
    const original = registry.capture(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent })!;
    const scope = { ...original, assertBeforeCommit: lease.assertCurrent };
    const prepare = (channel: Action = update, payload: unknown = input) => prefetch(ctx, scope, channel, payload);
    return { ctx, abort, scope, prepare, valid: () => replies.every(fn => fn()), finish: () => finish.forEach(fn => fn()) };
  }
  return { state, life, registration, request, prefetch, release: occupancy.release, profile,
    rebind: () => setCurrentDbClient(db, LOCAL_DATA_OWNER_ID),
    switchOwner: () => configureHostOwner({ userDataDir: profile, ownerId: 'successor', mode: 'cloud' }) };
}

test('a local account receives a single-use local grant for exactly the six local group keys', async t => {
  const f = await localFixture(t);
  const principals = new Set<string>();
  for (const key of localKeys) {
    const r = f.request();
    const payload = key === 'maker:bot-group:create' ? { name: 'Room', botIds: [] } : key === 'maker:bot-group:delete' ? groupId : input;
    const room = key === 'maker:bot-group:create' ? undefined : groupId;
    const grant = await r.prepare(key, payload);
    assert.equal(grant.snapshot, undefined);
    const { authority, revision, assertGrantCurrent } = grant.capture(r.ctx, room);
    principals.add(authority.principal);
    assert.match(authority.principal, /"local"/);
    assert.match(revision, /^local:/);
    assert.equal(authority.receiptLifetime.aborted, false);
    assert.throws(() => authority.assertWritable(room), /Original room authorization/);
    assert.throws(() => authority.assertReadable(randomUUID()));
    assert.throws(() => grant.capture(f.request().ctx, room));
    assert.equal(grant.run(() => { authority.assertWritable(room); return 'ran'; }), 'ran');
    assert.throws(() => grant.run(unexpected), /Original room authorization/);
    assertGrantCurrent();
    assert.ok(r.valid());
    r.finish();
    assert.equal(r.valid(), false);
    assert.throws(() => authority.assertReadable(room));
  }
  assert.equal(principals.size, 1);
  for (const key of cloudKeys) await assert.rejects(f.request().prepare(key, { groupId }), { code: 'PERMISSION_DENIED' }, key);
  await assert.rejects(f.prefetch(f.request().ctx, { ...f.request().scope, registration: { ...f.registration } }, update, input),
    { code: 'PERMISSION_DENIED' });
});

test('a hold refuses local writes before commit while the same account still receives its committed result', async t => {
  const f = await localFixture(t);
  f.state.held = true;
  await assert.rejects(f.request().prepare());
  f.state.held = false;
  const r = f.request();
  const grant = await r.prepare();
  const { authority, assertGrantCurrent } = grant.capture(r.ctx, groupId);
  grant.run(() => {
    authority.assertWritable(groupId);
    f.state.held = true;
    assert.throws(() => authority.assertWritable(groupId));
  });
  assertGrantCurrent();
  assert.ok(r.valid());
});

for (const [name, change, lasting] of [
  ['another account', (f: Awaited<ReturnType<typeof localFixture>>) => f.switchOwner(), true],
  ['a new owner generation', (f: Awaited<ReturnType<typeof localFixture>>) =>
    configureHostOwner({ userDataDir: f.profile, ownerId: LOCAL_DATA_OWNER_ID, mode: 'local' }), true],
  ['a replaced database', (f: Awaited<ReturnType<typeof localFixture>>) => f.rebind(), false],
  ['a closed window', (f: Awaited<ReturnType<typeof localFixture>>) => f.life.abort(), true],
  ['a lost lease', (f: Awaited<ReturnType<typeof localFixture>>) => f.release(), true],
  ['a revoked caller', (f: Awaited<ReturnType<typeof localFixture>>) => { f.state.writable = false; }, true],
  ['a new realm', (f: Awaited<ReturnType<typeof localFixture>>) => { f.state.realm = 'next'; }, false],
] as const) {
  test(`${name} invalidates a local grant for writes and delivery`, async t => {
    const f = await localFixture(t);
    const r = f.request();
    const grant = await r.prepare();
    const { authority, assertGrantCurrent } = grant.capture(r.ctx, groupId);
    change(f);
    assert.throws(assertGrantCurrent);
    assert.equal(r.valid(), false);
    assert.throws(() => grant.run(unexpected));
    assert.throws(() => authority.assertReadable(groupId));
    if (lasting) await assert.rejects(f.request().prepare());
    else await f.request().prepare();
  });
}

test('an aborted request ends its local grant at once', async t => {
  const f = await localFixture(t);
  const r = f.request();
  const grant = await r.prepare();
  const { authority } = grant.capture(r.ctx, groupId);
  r.abort.abort();
  assert.equal(authority.receiptLifetime.aborted, true);
  assert.equal(r.valid(), false);
  assert.throws(() => grant.run(unexpected));
});

test('human actor externalId matches the trusted session issuer and account subject', async t => {
  const f = await fixture(t);
  const request = f.window().request;
  await request().prepare();
  f.person.externalId = `${f.issuer}#${f.ownerId}`;
  await request().prepare();
  f.person.externalId = `https://other.test#${f.ownerId}`;
  await assert.rejects(request().prepare(), /\[PERMISSION_DENIED\] Chat identity does not match the active account/);
  f.person.externalId = `${f.issuer}#other`;
  await assert.rejects(request().prepare(), /\[PERMISSION_DENIED\]/);
  f.person.externalId = f.ownerId;
  await assert.rejects(request().prepare(), /\[PERMISSION_DENIED\]/);
});

test('detail prefetch rechecks the original write admission when the room snapshot returns', async t => {
  const f = await fixture(t);
  const w = f.window();
  const r = w.request();
  let current = true;
  const scope = { ...r.scope, assertBeforeCommit() {
    r.scope.assertBeforeCommit();
    if (!current) throw Error('WRITE_ADMISSION_ENDED');
  } };
  f.state.snapshot = () => { current = false; };
  await assert.rejects(r.prefetch(r.ctx, scope, 'maker:bot-group:get', { groupId }), /WRITE_ADMISSION_ENDED/);
  assert.equal(current, false);
  r.finish();
  f.state.snapshot = () => {};
  const fresh = w.request();
  const prepared = await fresh.prepare('maker:bot-group:get', { groupId });
  const { authority } = prepared.capture(fresh.ctx, groupId);
  prepared.run(() => {
    authority.assertReadable(groupId);
    assert.throws(() => authority.assertWritable(groupId));
  });
  fresh.finish();
  assert.deepEqual(f.writes, []);
});

test('group detail and direct read keep their own room kind checks', async t => {
  const f = await fixture(t);
  const request = f.window().request;
  const directRead = { groupId, action: { type: 'read', messageId: randomUUID(), conversationKind: 'direct' } };
  await assert.rejects(request().prepare('maker:chat-server:manage', directRead), /CONVERSATION_NOT_FOUND/);
  await assert.rejects(request().prepare('maker:bot-group:get', { groupId, options: { conversationKind: 'direct' } }), /NOT_A_GROUP/);
  const group = request();
  const prepared = await group.prepare('maker:bot-group:get', { groupId, options: {} });
  prepared.run(() => prepared.capture(group.ctx, groupId).authority.assertReadable(groupId));
  group.finish();
  assert.deepEqual(f.writes, []);
});

test('join-control grants enforce applicant withdrawal without membership, read-only listing, manager decisions, and strict dispatch allowlists', async t => {
  const f = await fixture(t);
  const request = f.window().request;
  const targetRoom = randomUUID();
  const reqId = randomUUID();

  let snapshotCalled = false;
  f.state.snapshot = () => { snapshotCalled = true; };
  const withdrawReq = request();
  const withdrawGrant = await withdrawReq.prepare('maker:chat-server:manage', {
    groupId: targetRoom, action: { type: 'withdrawJoinRequest' },
  });
  assert.equal(snapshotCalled, false);
  assert.ok('writable' in withdrawGrant);
  assert.equal(withdrawGrant.writable, true);
  assert.ok(withdrawGrant.onDispatch);
  withdrawGrant.run(() => {
    const { authority } = withdrawGrant.capture(withdrawReq.ctx, undefined);
    authority.assertWritable(undefined);
    assert.throws(() => authority.assertReadable(targetRoom), /PERMISSION_DENIED/);
    assert.throws(() => withdrawGrant.onDispatch!(`/conversations/${targetRoom}/members`, 'POST', { operationId: randomUUID() }), /PERMISSION_DENIED/);
    assert.throws(() => withdrawGrant.onDispatch!(`/conversations/${groupId}/join-requests/mine`, 'DELETE', { operationId: randomUUID() }), /PERMISSION_DENIED/);
    assert.throws(() => withdrawGrant.onDispatch!(`/conversations/${targetRoom}/join-requests/mine`, 'POST', { operationId: randomUUID() }), /PERMISSION_DENIED/);
    const commit = withdrawGrant.onDispatch!(`/conversations/${targetRoom}/join-requests/mine`, 'DELETE', { operationId: randomUUID() });
    commit();
    assert.throws(() => withdrawGrant.onDispatch!(`/conversations/${targetRoom}/join-requests/mine`, 'DELETE', { operationId: randomUUID() }), /PERMISSION_DENIED/);
  });
  withdrawReq.finish();

  await assert.rejects(request().prepare('maker:chat-server:manage', {
    groupId: 'not-a-uuid', action: { type: 'withdrawJoinRequest' },
  }));
  f.state.held = true;
  await assert.rejects(request().prepare('maker:chat-server:manage', {
    groupId: targetRoom, action: { type: 'withdrawJoinRequest' },
  }));
  f.state.held = false;
  f.state.snapshot = () => {};

  const joinReq = request();
  const joinGrant = await joinReq.prepare('maker:chat-server:acceptInvite', {
    link: 'https://share.invalid/g/team-alpha', clientId: randomUUID(), mode: 'request',
  });
  assert.ok('onDispatch' in joinGrant && joinGrant.onDispatch);
  joinGrant.run(() => {
    assert.throws(() => joinGrant.onDispatch!(`/conversations/${groupId}/members`, 'POST', { operationId: randomUUID() }), /PERMISSION_DENIED/);
    assert.throws(() => joinGrant.onDispatch!('/invite-links/request', 'GET', { operationId: randomUUID() }), /PERMISSION_DENIED/);
    for (const route of ['/public-addresses/join', '/invite-links/accept', '/public-addresses/request', '/invite-links/request']) {
      joinGrant.onDispatch!(route, 'POST', { operationId: randomUUID() })();
    }
  });
  joinReq.finish();

  const listReq = request();
  const listGrant = await listReq.prepare('maker:chat-server:manage', {
    groupId, action: { type: 'listJoinRequests', status: 'pending' },
  });
  assert.ok('writable' in listGrant);
  assert.equal(listGrant.writable, false);
  listGrant.run(() => {
    const { authority } = listGrant.capture(listReq.ctx, groupId);
    authority.assertReadable(groupId);
    assert.throws(() => authority.assertWritable(groupId), /PERMISSION_DENIED/);
  });
  listReq.finish();

  f.room.archived = true;
  const archivedList = request();
  const archivedListGrant = await archivedList.prepare('maker:chat-server:manage', {
    groupId, action: { type: 'listJoinRequests', status: 'pending' },
  });
  archivedListGrant.run(() => archivedListGrant.capture(archivedList.ctx, groupId).authority.assertReadable(groupId));
  archivedList.finish();
  await assert.rejects(request().prepare('maker:chat-server:manage', {
    groupId, action: { type: 'decideJoinRequest', requestId: reqId, decision: 'approve' },
  }), /PERMISSION_DENIED/);
  f.room.archived = false;

  f.member.role = 'member';
  await assert.rejects(request().prepare('maker:chat-server:manage', {
    groupId, action: { type: 'listJoinRequests', status: 'pending' },
  }), /PERMISSION_DENIED/);
  await assert.rejects(request().prepare('maker:chat-server:manage', {
    groupId, action: { type: 'decideJoinRequest', requestId: reqId, decision: 'approve' },
  }), /PERMISSION_DENIED/);
  f.member.role = 'owner';

  await assert.rejects(request().prepare('maker:chat-server:manage', {
    groupId, action: { type: 'decideJoinRequest', requestId: 'bad-id', decision: 'approve' },
  }));

  const decideReq = request();
  const decideGrant = await decideReq.prepare('maker:chat-server:manage', {
    groupId, action: { type: 'decideJoinRequest', requestId: reqId, decision: 'approve' },
  });
  assert.ok('onDispatch' in decideGrant && decideGrant.onDispatch);
  const opId = randomUUID();
  const applicantActorId = randomUUID();
  decideGrant.run(() => {
    const { authority } = decideGrant.capture(decideReq.ctx, groupId);
    assert.throws(() => decideGrant.onDispatch!(`/conversations/${groupId}/join-requests/${randomUUID()}/decide`, 'POST', { operationId: opId }), /PERMISSION_DENIED/);
    assert.throws(() => decideGrant.onDispatch!(`/conversations/${groupId}/members`, 'POST', { operationId: opId }), /PERMISSION_DENIED/);
    const commit = decideGrant.onDispatch!(`/conversations/${groupId}/join-requests/${reqId}/decide`, 'POST', { operationId: opId });
    f.raw({ type: 'membership.changed', data: { operationId: opId, actorId: applicantActorId, role: 'member', state: 'joined' } });
    f.raw({ type: 'conversation.updated', data: { operationId: opId, pendingJoinRequestCount: 0 } });
    assert.equal(decideReq.valid(), false);
    commit();
    assert.equal(decideReq.valid(), true);
    authority.assertReadable(groupId);
  });
  decideReq.finish();

  const selfDemoteReq = request();
  const selfDemoteGrant = await selfDemoteReq.prepare('maker:chat-server:manage', {
    groupId, action: { type: 'decideJoinRequest', requestId: reqId, decision: 'approve' },
  });
  assert.ok('onDispatch' in selfDemoteGrant && selfDemoteGrant.onDispatch);
  const opId2 = randomUUID();
  selfDemoteGrant.run(() => {
    const { authority } = selfDemoteGrant.capture(selfDemoteReq.ctx, groupId);
    const commit = selfDemoteGrant.onDispatch!(`/conversations/${groupId}/join-requests/${reqId}/decide`, 'POST', { operationId: opId2 });
    f.raw({ type: 'membership.changed', data: { operationId: opId2, actorId: f.person.id, role: 'member' } });
    commit();
    assert.equal(selfDemoteReq.valid(), false);
    assert.throws(() => authority.assertReadable(groupId));
  });
  selfDemoteReq.finish();

  const externalChangeReq = request();
  const externalChangeGrant = await externalChangeReq.prepare('maker:chat-server:manage', {
    groupId, action: { type: 'decideJoinRequest', requestId: reqId, decision: 'reject' },
  });
  assert.ok('onDispatch' in externalChangeGrant && externalChangeGrant.onDispatch);
  const opId3 = randomUUID();
  externalChangeGrant.run(() => {
    const { authority } = externalChangeGrant.capture(externalChangeReq.ctx, groupId);
    const commit = externalChangeGrant.onDispatch!(`/conversations/${groupId}/join-requests/${reqId}/decide`, 'POST', { operationId: opId3 });
    f.raw({ type: 'membership.changed', data: { operationId: randomUUID(), actorId: applicantActorId, state: 'joined' } });
    commit();
    assert.equal(externalChangeReq.valid(), false);
    assert.throws(() => authority.assertReadable(groupId));
  });
  externalChangeReq.finish();
});

test('leave grant allows committed transfer followed by leave and single uncommitted leave retry', async t => {
  const f = await fixture(t);
  const successor = randomUUID();
  const transferPayload = {
    groupId,
    action: { type: 'member', action: 'leave', actorId: self, transferToActorId: successor },
  };
  const r = f.window().request();
  const grant = await r.prepare('maker:chat-server:manage', transferPayload);
  assert.ok('onDispatch' in grant);
  const { onDispatch } = grant;
  grant.run(() => {
    const transferId = randomUUID();
    const commitTransfer = onDispatch(`/conversations/${groupId}/transfer`, 'POST', {
      operationId: transferId,
      actorId: successor,
    });
    assert.throws(() => onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: randomUUID(),
      actorId: self,
      action: 'leave',
    }), /Original room authorization/);
    commitTransfer();
    f.raw({ type: 'membership.changed', entityId: successor, data: { operationId: transferId, role: 'owner' } }, 'conversation:' + groupId);
    f.raw({ type: 'membership.changed', data: { operationId: transferId, actorId: self, role: 'admin', state: 'joined' } });
    assert.throws(() => onDispatch(`/conversations/${groupId}/transfer`, 'POST', {
      operationId: randomUUID(),
      actorId: successor,
    }), /Original room authorization/);
    assert.throws(() => onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: transferId,
      actorId: self,
      action: 'leave',
    }), /Original room authorization/);
    assert.throws(() => onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: randomUUID(),
      actorId: self,
      action: 'leave',
      transferOwnerTo: successor,
    }), /Original room authorization/);
    const leaveId = randomUUID();
    onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: leaveId,
      actorId: self,
      action: 'leave',
    });
    assert.throws(() => onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: randomUUID(),
      actorId: self,
      action: 'leave',
    }), /Original room authorization/);
    const commitLeave = onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: leaveId,
      actorId: self,
      action: 'leave',
    });
    assert.throws(() => onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: leaveId,
      actorId: self,
      action: 'leave',
    }), /Original room authorization/);
    commitLeave();
    f.raw({ type: 'membership.changed', data: { operationId: leaveId, actorId: self, state: 'left' } });
    assert.throws(() => onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: leaveId,
      actorId: self,
      action: 'leave',
    }), /Original room authorization/);
  });
  assert.ok(r.valid());
  r.finish();
});

test('leave grant supports atomic transferOwnerTo and rejects abuse or forged echoes', async t => {
  const f = await fixture(t);
  const successor = randomUUID();
  const transferPayload = {
    groupId,
    action: { type: 'member', action: 'leave', actorId: self, transferToActorId: successor },
  };
  const atomic = f.window().request();
  const atomicGrant = await atomic.prepare('maker:chat-server:manage', transferPayload);
  assert.ok('onDispatch' in atomicGrant);
  atomicGrant.run(() => {
    const leaveId = randomUUID();
    const commit = atomicGrant.onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: leaveId,
      actorId: self,
      action: 'leave',
      transferOwnerTo: successor,
    });
    commit();
    f.raw({ type: 'membership.changed', data: { operationId: leaveId, actorId: successor, role: 'owner' } });
    f.raw({ type: 'membership.changed', data: { operationId: leaveId, actorId: self, state: 'left' } });
    assert.throws(() => atomicGrant.onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: randomUUID(),
      actorId: self,
      action: 'leave',
    }), /Original room authorization/);
  });
  assert.ok(atomic.valid());
  atomic.finish();

  const plainLeave = f.window().request();
  const plainGrant = await plainLeave.prepare('maker:chat-server:manage', {
    groupId,
    action: { type: 'member', action: 'leave', actorId: self },
  });
  assert.ok('onDispatch' in plainGrant);
  plainGrant.run(() => {
    assert.throws(() => plainGrant.onDispatch(`/conversations/${groupId}/transfer`, 'POST', {
      operationId: randomUUID(),
      actorId: successor,
    }), /Original room authorization/);
    assert.throws(() => plainGrant.onDispatch(`/conversations/${groupId}`, 'PATCH', {
      operationId: randomUUID(),
      archived: true,
    }), /Original room authorization/);
    assert.throws(() => plainGrant.onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: randomUUID(),
      actorId: successor,
      action: 'leave',
    }), /Original room authorization/);
    const leaveId = randomUUID();
    plainGrant.onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: leaveId,
      actorId: self,
      action: 'leave',
    });
    f.raw({ type: 'membership.changed', data: { operationId: leaveId, actorId: self, state: 'left' } });
    assert.throws(() => plainGrant.onDispatch(`/conversations/${groupId}/members`, 'POST', {
      operationId: leaveId,
      actorId: self,
      action: 'leave',
    }), /Original room authorization/);
  });
  assert.equal(plainLeave.valid(), false);
  plainLeave.finish();

  for (const departure of [
    { state: 'removed' },
    { state: 'left' },
    { action: 'removed' },
    { action: 'banned' },
    { state: 'joined', action: 'removed' },
  ]) {
    const forgedEcho = f.window().request();
    const forgedGrant = await forgedEcho.prepare('maker:chat-server:manage', transferPayload);
    assert.ok('onDispatch' in forgedGrant);
    forgedGrant.run(() => {
      const transferId = randomUUID();
      const commitTransfer = forgedGrant.onDispatch(`/conversations/${groupId}/transfer`, 'POST', {
        operationId: transferId,
        actorId: successor,
      });
      commitTransfer();
      f.raw({ type: 'membership.changed', data: { operationId: transferId, actorId: self, ...departure } });
      assert.throws(() => forgedGrant.onDispatch(`/conversations/${groupId}/members`, 'POST', {
        operationId: randomUUID(),
        actorId: self,
        action: 'leave',
      }), /Original room authorization/);
    });
    assert.equal(forgedEcho.valid(), false);
    forgedEcho.finish();
  }
});
