import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activeOwnerScopeKey, beginAppSessionBoundary, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { botGroupMessages, botGroups, botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { chatMigrationReceipts } from '../../../desktop/src/main/maker-ipc/chatMigrationReceipts.ts';
import { chatLocalHistory } from '../../../desktop/src/main/maker-ipc/chatLocalHistory.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGroupEntry } from '../agent/group-entry.ts';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createBotGroupReadGrant } from '../agent/wave4/botGroupReadGrant.ts';
import { bindHostBotGroupGet, createHostBotGroupReads } from './wave4-bot-group-get.ts';

const endpoint = 'https://chat.example.test';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const cacheFile = (room: string) => path.join(ownerScopedUserDataPath('chat-history', digest(endpoint)), `${digest(room)}.json`);

async function openOwner(dir: string, ownerId: string) {
  configureHostOwner({ userDataDir: dir, ownerId });
  const layout = hostRuntimeLayout();
  const handle = await openOwnerDatabase({
    userDataDir: dir, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({ db: handle.db, drizzle: handle.drizzle, dispose: async () => { handle.db.close(); } });
  setCurrentDbClient(database, ownerId);
  return database;
}

function chatServer(selfId: string) {
  const roomId = randomUUID();
  const hiddenId = randomUUID();
  const goneId = randomUUID();
  const routes: string[] = [];
  const member = (id: string, kind: string, name: string) => ({ id, kind, name, nickname: name, avatar: null, state: 'joined', role: 'owner' });
  const room = (id: string, name: string) => ({
    id, kind: 'group', name, topic: '', description: '', avatar: null, state: 'joined', role: 'owner',
    response_mode: 'mentioned', speaking_mode: 'auto', revision: 1, archived: false, dissolved_at: null, latest_seq: '9',
    created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
  });
  const message = (seq: number) => ({
    id: randomUUID(), seq: String(seq), authorId: selfId, author: { kind: 'human', name: 'Chris' },
    content: [{ type: 'text', text: `message ${seq}` }], createdAt: new Date(Date.UTC(2026, 11, 1, 0, seq)).toISOString(),
    deleted: false, threadRootId: null,
  });
  const history = Array.from({ length: 9 }, (_, index) => message(index + 1));
  const snapshot = (id: string, name: string) => ({ room: room(id, name), members: [member(selfId, 'human', 'Chris')], messages: history.slice(-3), cursor: '9' });
  const state = { gone: false, gate: undefined as Promise<void> | undefined };
  async function request(route: string) {
    routes.push(route);
    await state.gate;
    if (route === '/me') return { actor: { id: selfId, kind: 'human', name: 'Chris' }, deviceId: 'device-1', capabilities: { conversationListStateVersion: 1 } };
    if (route === '/actors') return [{ id: selfId, kind: 'human', name: 'Chris' }];
    if (route.startsWith('/conversation-list-state')) return [{ conversationId: hiddenId, hidden: true, revision: 1 }];
    if (route === `/conversations/${roomId}/snapshot`) return snapshot(roomId, 'Launch');
    if (route === `/conversations/${hiddenId}/snapshot`) return snapshot(hiddenId, 'Hidden');
    if (route === `/conversations/${goneId}/snapshot`) {
      if (state.gone) throw Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 });
      return snapshot(goneId, 'Gone');
    }
    if (/^\/conversations\/[^/]+\/snapshot$/.test(route)) throw Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 });
    const page = /^\/conversations\/([^/]+)\/messages\?(.*)$/.exec(route);
    if (page) {
      const query = new URLSearchParams(page[2]);
      if (query.has('kind') || query.has('namespace')) return [];
      const limit = Number(query.get('limit'));
      const before = query.get('before');
      const after = query.get('after');
      const rows = history.filter(row => (!before || Number(row.seq) < Number(before)) && (!after || Number(row.seq) > Number(after)));
      return (after ? rows.slice(0, limit) : rows.slice(-limit)).reverse();
    }
    throw new Error(`Unexpected route: ${route}`);
  }
  return { roomId, hiddenId, goneId, routes, state, request };
}

function window(state = { open: true, writable: true }) {
  const authority = {
    assertReadable() { if (!state.open) throw new Error('DOCUMENT_CHANGED'); },
    assertWritable() {
      if (!state.open) throw new Error('DOCUMENT_CHANGED');
      if (!state.writable) throw new Error('READ_ONLY_DOCUMENT');
    },
    retainWriter() {
      authority.assertWritable();
      return () => state.open && state.writable;
    },
  };
  return { state, authority };
}

test('Host bot-group reads page cloud rooms, refuse hidden and local rooms, and cache only writable latest pages', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-get-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  configureAppDataDir(path.join(dir, 'app-data'));
  const database = await openOwner(dir, 'owner-a');
  let held = false;
  let hold = 0;
  const selfId = randomUUID();
  const server = chatServer(selfId);
  const entry = createHostGroupEntry({
    translate: key => key,
    endpoint: () => endpoint, now: () => 1_000, captureAccess: () => () => {},
    profileHoldGeneration: () => hold, profileHeld: () => held,
    request: (route: string) => server.request(route) as never,
  });
  const histories: Array<ReturnType<typeof chatLocalHistory>> = [];
  const reads = createHostBotGroupReads({
    groupEntry: () => entry, endpoint: () => endpoint, profileHeld: () => held, profileHoldGeneration: () => hold,
    openHistory(url, current) {
      const value = chatLocalHistory(url, current);
      histories.push(value);
      return value;
    },
  });
  t.after(async () => {
    reads.dispose();
    entry.dispose();
    clearCurrentDbClient();
    await database.dispose();
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const flushes: number[] = [];
  const flush = () => {
    const started = performance.now();
    for (const value of histories) value.flush();
    flushes.push(performance.now() - started);
  };
  const owner = window();

  const latest = await reads.getGroup(server.roomId, { limit: 4 }, owner.authority);
  assert.equal(latest.ok, true);
  assert.deepEqual(latest.ok && latest.group.messages.map(row => row.sequence), [6, 7, 8, 9]);
  assert.equal(latest.ok && latest.group.hasMoreBefore, true);
  assert.equal(latest.ok && 'forwardCursor' in latest.group, false, 'only forward reads carry a forward cursor');
  assert.ok(server.routes.includes(`/conversations/${server.roomId}/messages?limit=4`));

  const older = await reads.getGroup(server.roomId, { beforeSequence: 6, limit: 4 }, owner.authority);
  assert.deepEqual(older.ok && older.group.messages.map(row => row.sequence), [2, 3, 4, 5]);
  assert.ok(server.routes.includes(`/conversations/${server.roomId}/messages?limit=4&before=6`));
  const newer = await reads.getGroup(server.roomId, { afterSequence: '7', limit: 10 }, owner.authority);
  assert.deepEqual(newer.ok && newer.group.messages.map(row => row.sequence), [8, 9]);
  assert.equal(newer.ok && newer.group.hasMoreBefore, false);
  assert.ok(server.routes.includes(`/conversations/${server.roomId}/messages?limit=10&after=7`));
  assert.equal(newer.ok && newer.group.forwardCursor, null, 'a short forward page has reached the newest message');
  const forward = await reads.getGroup(server.roomId, { afterSequence: '3', limit: 4 }, owner.authority);
  assert.deepEqual(forward.ok && forward.group.messages.map(row => row.sequence), [4, 5, 6, 7]);
  assert.equal(forward.ok && forward.group.forwardCursor, '7', 'a full forward page continues from its newest sequence, whatever order the server used');

  flush();
  const cached = await reads.getGroup(server.roomId, { cacheOnly: true }, window({ open: true, writable: false }).authority);
  assert.deepEqual(cached.ok && cached.group.messages.map(row => row.sequence), [6, 7, 8, 9], 'cacheOnly shows the latest page, not older or newer windows');
  assert.ok(fs.existsSync(cacheFile(server.roomId)), 'the writable latest page reaches the shared display cache');

  const before = server.routes.length;
  const hidden = await reads.getGroup(server.hiddenId, {}, owner.authority);
  assert.equal(!hidden.ok && hidden.errorCode, 'NOT_FOUND');
  assert.ok(!server.routes.slice(before).includes(`/conversations/${server.hiddenId}/snapshot`), 'hidden rooms are refused before the snapshot read');

  await database.drizzle.insert(botGroups).values({ id: server.roomId, name: 'Launch', createdAt: 1, updatedAt: 1 });
  const lane = await reads.getGroup(server.roomId, { limit: 4 }, owner.authority);
  assert.equal(lane.ok, true, 'a lane row never turns a cloud room into a device-only room');
  const localId = randomUUID();
  await database.drizzle.insert(botGroups).values({ id: localId, name: 'Local', createdAt: 1, updatedAt: 1 });
  const local = await reads.getGroup(localId, {}, owner.authority);
  assert.equal(!local.ok && local.errorCode, 'HOST_NOT_READY', 'a device-only room stays retryable until Host owns local reads');
  const laneId = randomUUID();
  await database.drizzle.insert(botGroups).values({ id: laneId, name: 'Lane', createdAt: 1, updatedAt: 1 });
  await database.drizzle.insert(sessions).values({ id: 'lane-session', source: 'bot', title: 'lane', createdAt: 1, updatedAt: 1 });
  await database.drizzle.insert(botProfiles).values({ id: 'lane-bot', displayName: 'Lane bot', canonicalSessionId: 'lane-session', createdAt: 1, updatedAt: 1 });
  await database.drizzle.insert(botSessionLinks).values({ id: 'lane-link', botId: 'lane-bot', sessionId: 'lane-session',
    role: 'group', routeKey: `group:${laneId}:access:owner:1`, createdAt: 1 });
  const vanishedLane = await reads.getGroup(laneId, {}, owner.authority);
  assert.equal(!vanishedLane.ok && vanishedLane.errorCode, 'NOT_FOUND', 'a mirrored lane row is not evidence of a device-only room');
  const direct = await reads.getGroup(server.roomId, { conversationKind: 'direct' }, owner.authority);
  assert.equal(!direct.ok && direct.errorCode, 'NOT_FOUND', 'a group is never shown as a direct conversation');

  const viewer = window({ open: true, writable: false });
  assert.equal((await reads.getGroup(server.goneId, {}, viewer.authority)).ok, true);
  flush();
  const viewerCache = await reads.getGroup(server.goneId, { cacheOnly: true }, owner.authority);
  assert.equal(!viewerCache.ok && viewerCache.errorCode, 'NOT_FOUND', 'a read-only window never writes the display cache');
  assert.equal(fs.existsSync(cacheFile(server.goneId)), false);

  assert.equal((await reads.getGroup(server.goneId, {}, owner.authority)).ok, true);
  held = true;
  hold = 1;
  flush();
  assert.equal(fs.existsSync(cacheFile(server.goneId)), false, 'a hold after the read cancels the queued cache write');
  const heldRead = await reads.getGroup(server.goneId, {}, owner.authority);
  assert.equal(heldRead.ok, true, 'reads continue while the profile is held');
  flush();
  assert.equal(fs.existsSync(cacheFile(server.goneId)), false, 'reads during a hold never queue a cache write');
  held = false;

  assert.equal((await reads.getGroup(server.goneId, {}, owner.authority)).ok, true);
  flush();
  assert.equal(fs.existsSync(cacheFile(server.goneId)), true);
  let release!: () => void;
  const started = server.routes.length;
  server.state.gate = new Promise(resolve => { release = resolve; });
  const straddling = reads.getGroup(server.goneId, { limit: 3 }, owner.authority);
  for (let turn = 0; server.routes.length === started; turn++) {
    assert.ok(turn < 10_000, 'the read reached the chat server');
    await new Promise(resolve => setImmediate(resolve));
  }
  hold = 2;
  server.state.gate = undefined;
  release();
  const interrupted = await straddling;
  assert.equal(!interrupted.ok && interrupted.errorCode, 'HOST_NOT_READY', 'a hold landing mid-read asks the window to retry instead of reporting the room gone');
  assert.equal(fs.existsSync(cacheFile(server.goneId)), true, 'an interrupted read keeps the display cache');
  assert.equal((await reads.getGroup(server.goneId, { cacheOnly: true }, owner.authority)).ok, true);
  server.state.gone = true;
  assert.equal((await reads.getGroup(server.goneId, { cacheOnly: true }, viewer.authority)).ok, true);
  const goneForViewer = await reads.getGroup(server.goneId, {}, viewer.authority);
  assert.equal(!goneForViewer.ok && goneForViewer.errorCode, 'NOT_FOUND');
  const blocked = await reads.getGroup(server.goneId, { cacheOnly: true }, owner.authority);
  assert.equal(!blocked.ok && blocked.errorCode, 'NOT_FOUND', 'a removal seen by any window stops the old cache from showing');
  assert.equal(fs.existsSync(cacheFile(server.goneId)), true, 'a read-only window cannot delete the cache file');
  const gone = await reads.getGroup(server.goneId, {}, owner.authority);
  assert.equal(!gone.ok && gone.errorCode, 'NOT_FOUND');
  const retired = await reads.getGroup(server.goneId, { cacheOnly: true }, owner.authority);
  assert.equal(!retired.ok && retired.errorCode, 'NOT_FOUND', 'the writable window retires the vanished room');
  assert.equal(fs.existsSync(cacheFile(server.goneId)), false);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slowFs = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] };
    assert.ok(slowFs.first.some(delay => delay > 0));
    t.diagnostic(`slow fs seed=${slowFs.seed} cache flush max ms=${Math.max(...flushes).toFixed(1)}`);
  }
});

function conversationServer(selfId: string) {
  const peerId = randomUUID();
  const directId = randomUUID();
  const threadId = randomUUID();
  const leftId = randomUUID();
  const rootId = randomUUID();
  const calls: Array<{ route: string; method: string }> = [];
  const state = { left: false, removed: false };
  const person = (id: string, name: string, memberState = 'joined') => ({ id, kind: 'human', name, nickname: name, avatar: null, state: memberState, role: 'member' });
  const room = (id: string, kind: string, name: string) => ({
    id, kind, name, topic: '', description: '', avatar: null, state: 'joined', role: 'member',
    response_mode: 'mentioned', speaking_mode: 'auto', revision: 1, archived: false, dissolved_at: null, latest_seq: '6',
    created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
  });
  const row = (seq: number, author: string, extra: Record<string, unknown> = {}) => ({
    id: randomUUID(), seq: String(seq), authorId: author, author: { kind: 'human', name: author === selfId ? 'Chris' : 'Pat' },
    content: [{ type: 'text', text: `message ${seq}` }], createdAt: new Date(Date.UTC(2026, 11, 1, 0, seq)).toISOString(),
    deleted: false, threadRootId: null, ...extra,
  });
  const rows = new Map<string, Array<ReturnType<typeof row>>>([
    [directId, Array.from({ length: 6 }, (_, index) => row(index + 1, index % 2 ? peerId : selfId))],
    [threadId, [row(1, selfId), row(2, selfId, { id: rootId, replyCount: 3 }), row(3, peerId, { threadRootId: rootId }),
      row(4, peerId, { threadRootId: rootId }), row(5, selfId, { threadRootId: rootId }), row(6, peerId)]],
    [leftId, [row(1, selfId)]],
  ]);
  const members = [person(selfId, 'Chris'), person(peerId, 'Pat')];
  async function request(route: string, method = 'GET') {
    calls.push({ route, method });
    if (route === '/me') return { actor: { id: selfId, kind: 'human', name: 'Chris' }, deviceId: 'device-1', capabilities: { conversationListStateVersion: 1, groupThreadIndex: 1 } };
    if (route === '/actors') return [{ id: selfId, kind: 'human', name: 'Chris' }, { id: peerId, kind: 'human', name: 'Pat' }];
    if (route.startsWith('/conversation-list-state')) return [];
    if (route === `/conversations/${directId}/snapshot`) return { room: room(directId, 'direct', 'Pat'), members, messages: rows.get(directId)!.slice(-3), cursor: '6' };
    if (route === `/conversations/${threadId}/snapshot`) {
      return { room: room(threadId, 'group', 'Threads'), members, messages: rows.get(threadId), cursor: '6',
        reads: [{ thread_key: rootId, read_seq: '3' }], historicalMutationCursor: '6' };
    }
    if (route === `/conversations/${leftId}/snapshot`) {
      if (state.removed) throw Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 });
      return { room: room(leftId, 'group', 'Left'), members: [person(selfId, 'Chris', state.left ? 'left' : 'joined')], messages: rows.get(leftId), cursor: '1' };
    }
    const page = /^\/conversations\/([^/]+)\/messages\?(.*)$/.exec(route);
    if (page && rows.has(page[1]!)) {
      const query = new URLSearchParams(page[2]);
      if (query.has('kind') || query.has('namespace')) return [];
      const limit = Number(query.get('limit'));
      const before = query.get('before');
      const list = rows.get(page[1]!)!.filter(item => !before || Number(item.seq) < Number(before));
      return list.slice(-limit).reverse();
    }
    throw new Error(`Unexpected route: ${route}`);
  }
  return { directId, threadId, leftId, rootId, calls, state, request };
}

function listFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return (fs.readdirSync(root, { recursive: true }) as string[]).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.statSync(file);
    return `${name}:${stat.isFile() ? stat.size : 'dir'}:${stat.mtimeMs}`;
  });
}

test('direct conversations, thread read state and departures use the authorized live read; cacheOnly never reaches the server or writes', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-direct-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  configureAppDataDir(path.join(dir, 'app-data'));
  const database = await openOwner(dir, 'owner-a');
  const selfId = randomUUID();
  const server = conversationServer(selfId);
  const entry = createHostGroupEntry({
    translate: key => key,
    endpoint: () => endpoint, now: () => 1_000, captureAccess: () => () => {},
    profileHoldGeneration: () => 0, profileHeld: () => false,
    request: (route: string, _signal: AbortSignal, method?: string) => server.request(route, method) as never,
  });
  const histories: Array<ReturnType<typeof chatLocalHistory>> = [];
  const reads = createHostBotGroupReads({
    groupEntry: () => entry, endpoint: () => endpoint, profileHeld: () => false, profileHoldGeneration: () => 0,
    openHistory(url, current) {
      const value = chatLocalHistory(url, current);
      histories.push(value);
      return value;
    },
  });
  t.after(async () => {
    reads.dispose();
    entry.dispose();
    clearCurrentDbClient();
    await database.dispose();
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const flush = () => { for (const value of histories) value.flush(); };
  const owner = window();
  const viewer = window({ open: true, writable: false });

  const direct = await reads.getGroup(server.directId, { conversationKind: 'direct', limit: 4 }, owner.authority);
  assert.deepEqual(direct.ok && direct.group.messages.map(row => row.sequence), [3, 4, 5, 6]);
  assert.deepEqual(direct.ok && direct.group.teammateActivity, { phase: 'idle' });
  assert.equal(direct.ok && 'supportsGroupThreadIndex' in direct.group, false);
  assert.equal(direct.ok && 'threadReadSignature' in direct.group, false);
  const olderDirect = await reads.getGroup(server.directId, { conversationKind: 'direct', beforeSequence: 3, limit: 4 }, owner.authority);
  assert.deepEqual(olderDirect.ok && olderDirect.group.messages.map(row => row.sequence), [1, 2]);
  assert.ok(server.calls.some(call => call.route === `/conversations/${server.directId}/messages?limit=4&before=3`));
  const asGroup = await reads.getGroup(server.directId, {}, owner.authority);
  assert.equal(!asGroup.ok && asGroup.errorCode, 'NOT_FOUND', 'a direct conversation is never read as a group');

  const threads = await reads.getGroup(server.threadId, {}, owner.authority);
  assert.equal(threads.ok, true);
  const root = threads.ok ? threads.group.messages.find(row => row.id === server.rootId) : undefined;
  assert.deepEqual(root?.threadUnread, { count: 1, mentioned: false, latest: 4 });
  assert.equal(threads.ok && threads.group.supportsGroupThreadIndex, true);
  assert.equal(typeof (threads.ok && threads.group.threadReadSignature), 'string');
  assert.equal(typeof (threads.ok && threads.group.threadMutationSignature), 'string');

  assert.equal((await reads.getGroup(server.leftId, {}, owner.authority)).ok, true);
  flush();
  const cacheRoot = ownerScopedUserDataPath('chat-history', digest(endpoint));
  const files = listFiles(path.dirname(cacheRoot));
  const before = server.calls.length;
  for (const [id, options] of [[server.directId, { conversationKind: 'direct' }], [server.threadId, {}], [server.leftId, {}]] as const) {
    const cached = await reads.getGroup(id, { ...options, cacheOnly: true }, viewer.authority);
    assert.equal(cached.ok, true, `${id} is shown from the display cache`);
  }
  const cachedDirect = await reads.getGroup(server.directId, { conversationKind: 'direct', cacheOnly: true }, owner.authority);
  assert.deepEqual(cachedDirect.ok && cachedDirect.group.messages.map(row => row.sequence), [3, 4, 5, 6]);
  flush();
  assert.equal(server.calls.length, before, 'cacheOnly never reaches the chat server');
  assert.deepEqual(listFiles(path.dirname(cacheRoot)), files, 'cacheOnly never writes or deletes local files');

  server.state.left = true;
  const left = await reads.getGroup(server.leftId, {}, viewer.authority);
  assert.equal(left.ok, true, 'the live read still answers with what the server returned');
  const afterLeaving = await reads.getGroup(server.leftId, { cacheOnly: true }, owner.authority);
  assert.equal(!afterLeaving.ok && afterLeaving.errorCode, 'NOT_FOUND', 'leaving the room stops the old cache from showing');
  assert.equal(fs.existsSync(cacheFile(server.leftId)), true, 'a read-only window leaves the file for a writer');
  await reads.getGroup(server.leftId, {}, owner.authority);
  assert.equal(fs.existsSync(cacheFile(server.leftId)), false, 'the writable window retires the cache of a room it left');
  server.state.left = false;
  assert.equal((await reads.getGroup(server.leftId, {}, owner.authority)).ok, true);
  assert.equal((await reads.getGroup(server.leftId, { cacheOnly: true }, viewer.authority)).ok, true, 'rejoining shows the room again');
  server.state.removed = true;
  const removed = await reads.getGroup(server.leftId, {}, viewer.authority);
  assert.equal(!removed.ok && removed.errorCode, 'NOT_FOUND');
  const afterRemoval = await reads.getGroup(server.leftId, { cacheOnly: true }, owner.authority);
  assert.equal(!afterRemoval.ok && afterRemoval.errorCode, 'NOT_FOUND', 'removal blocks the cache in every window');
  assert.deepEqual(server.calls.filter(call => call.method !== 'GET'), [], 'reading never sends a write to the chat server');
});

test('a closed window, an owner boundary or an account switch rejects in-flight reads and isolates the display cache', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-get-owner-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  configureAppDataDir(path.join(dir, 'app-data'));
  let database = await openOwner(dir, 'owner-a');
  const selfId = randomUUID();
  const server = chatServer(selfId);
  const entry = createHostGroupEntry({
    translate: key => key,
    endpoint: () => endpoint, now: () => 1_000, captureAccess: () => () => {},
    profileHoldGeneration: () => 0, profileHeld: () => false,
    request: (route: string) => server.request(route) as never,
  });
  const histories: Array<ReturnType<typeof chatLocalHistory>> = [];
  const reads = createHostBotGroupReads({
    groupEntry: () => entry, endpoint: () => endpoint, profileHeld: () => false, profileHoldGeneration: () => 0,
    openHistory(url, current) {
      const value = chatLocalHistory(url, current);
      histories.push(value);
      return value;
    },
  });
  t.after(async () => {
    reads.dispose();
    entry.dispose();
    clearCurrentDbClient();
    await database.dispose();
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const first = window();
  const second = window();
  assert.equal((await reads.getGroup(server.roomId, {}, first.authority)).ok, true);
  for (const value of histories) value.flush();

  let release!: () => void;
  const reached = async (count: number) => {
    for (let turn = 0; server.routes.length < count; turn++) {
      assert.ok(turn < 10_000, 'the read reached the chat server');
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  const blocked = server.routes.length;
  server.state.gate = new Promise(resolve => { release = resolve; });
  const pending = reads.getGroup(server.roomId, { limit: 2 }, first.authority);
  const sibling = reads.getGroup(server.roomId, { limit: 2 }, second.authority);
  await reached(blocked + 2);
  first.state.open = false;
  server.state.gate = undefined;
  release();
  await assert.rejects(pending, /DOCUMENT_CHANGED/);
  assert.equal((await sibling).ok, true, 'another window keeps its own read');

  const waiting = server.routes.length;
  server.state.gate = new Promise(resolve => { release = resolve; });
  const boundaryRead = reads.getGroup(server.roomId, {}, second.authority);
  await reached(waiting + 1);
  const endBoundary = beginAppSessionBoundary();
  server.state.gate = undefined;
  release();
  await assert.rejects(boundaryRead, /OWNER_CHANGED/);
  endBoundary();

  const ownerA = activeOwnerScopeKey();
  clearCurrentDbClient();
  await database.dispose();
  database = await openOwner(dir, 'owner-b');
  assert.notEqual(activeOwnerScopeKey(), ownerA);
  const fresh = window();
  const otherOwnerCache = await reads.getGroup(server.roomId, { cacheOnly: true }, fresh.authority);
  assert.equal(!otherOwnerCache.ok && otherOwnerCache.errorCode, 'NOT_FOUND', 'the next account never sees the previous display cache');
  assert.equal(histories.length, 2, 'the previous owner cache was retired and a new one opened');
});

async function departureRig(t: import('node:test').TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-departure-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  configureAppDataDir(path.join(dir, 'app-data'));
  const database = await openOwner(dir, 'owner-a');
  const selfId = randomUUID();
  const server = conversationServer(selfId);
  const entry = createHostGroupEntry({
    translate: key => key,
    endpoint: () => endpoint, now: () => 1_000, captureAccess: () => () => {},
    profileHoldGeneration: () => 0, profileHeld: () => false,
    request: (route: string, _signal: AbortSignal, method?: string) =>
      (rig.offline ? Promise.reject(new Error('NETWORK_DOWN')) : server.request(route, method)) as never,
  });
  const rig = {
    server, entry, database, selfId, held: false, offline: false, histories: [] as Array<ReturnType<typeof chatLocalHistory>>,
    writer: window().authority, viewer: window({ open: true, writable: false }).authority,
    reads: undefined as unknown as ReturnType<typeof createHostBotGroupReads>,
    reopen() {
      rig.reads?.dispose();
      rig.reads = createHostBotGroupReads({
        groupEntry: () => entry, endpoint: () => endpoint, profileHeld: () => rig.held, profileHoldGeneration: () => 0,
        openHistory(url, current) {
          const value = chatLocalHistory(url, current);
          rig.histories.push(value);
          return value;
        },
      });
    },
  };
  rig.reopen();
  t.after(async () => {
    rig.reads.dispose();
    entry.dispose();
    clearCurrentDbClient();
    await database.dispose();
    if (sharedProfile === undefined) delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
    else process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return rig;
}

test('a held or read-only cacheOnly read never restores a backup and never reaches the server', async t => {
  const rig = await departureRig(t);
  const file = cacheFile(rig.server.leftId);
  assert.equal((await rig.reads.getGroup(rig.server.leftId, {}, rig.writer)).ok, true);
  rig.histories.at(-1)!.flush();
  assert.equal(fs.existsSync(file), true);
  rig.reopen();
  fs.renameSync(file, `${file}.bak`);
  rig.held = true;
  const before = rig.server.calls.length;
  for (const caller of [rig.viewer, rig.writer]) {
    const shown = await rig.reads.getGroup(rig.server.leftId, { cacheOnly: true }, caller);
    assert.equal(shown.ok && shown.group.id, rig.server.leftId, 'the backup is still shown read-only');
  }
  assert.deepEqual([fs.existsSync(file), fs.existsSync(`${file}.bak`), rig.server.calls.length - before], [false, true, 0]);
});

test('a page waiting to be saved is dropped once any window sees the user leave, and is not revived by flushing', async t => {
  const rig = await departureRig(t);
  const file = cacheFile(rig.server.leftId);
  assert.equal((await rig.reads.getGroup(rig.server.leftId, {}, rig.writer)).ok, true);
  assert.equal(fs.existsSync(file), false, 'the save is still pending');
  rig.server.state.removed = true;
  const removed = await rig.reads.getGroup(rig.server.leftId, {}, rig.viewer);
  assert.equal(!removed.ok && removed.errorCode, 'NOT_FOUND');
  assert.equal((await rig.reads.getGroup(rig.server.leftId, { cacheOnly: true }, rig.writer)).ok, false);
  rig.histories.at(-1)!.flush();
  assert.equal(fs.existsSync(file), false, 'the pre-departure page never reaches the disk');
});

test('a cached direct page is never shown for a group request, online or from the cache', async t => {
  const rig = await departureRig(t);
  const direct = await rig.reads.getGroup(rig.server.directId, { conversationKind: 'direct' }, rig.writer);
  assert.equal(direct.ok && direct.group.conversationKind, 'direct');
  rig.histories.at(-1)!.flush();
  const online = await rig.reads.getGroup(rig.server.directId, {}, rig.viewer);
  assert.equal(!online.ok && online.errorCode, 'NOT_FOUND');
  const cached = await rig.reads.getGroup(rig.server.directId, { cacheOnly: true }, rig.viewer);
  assert.equal(!cached.ok && cached.errorCode, 'NOT_FOUND');
  rig.reopen();
  const fromDisk = await rig.reads.getGroup(rig.server.directId, { cacheOnly: true }, rig.viewer);
  assert.equal(!fromDisk.ok && fromDisk.errorCode, 'NOT_FOUND', 'the disk copy is also checked for its kind');
  const right = await rig.reads.getGroup(rig.server.directId, { conversationKind: 'direct', cacheOnly: true }, rig.viewer);
  assert.equal(right.ok && right.group.id, rig.server.directId);
});

test('after a removal only a fresh first page from a writable window shows the room again; read-only paging never revives the old page', async t => {
  const rig = await departureRig(t);
  const file = cacheFile(rig.server.leftId);
  assert.equal((await rig.reads.getGroup(rig.server.leftId, {}, rig.writer)).ok, true);
  rig.histories.at(-1)!.flush();
  rig.server.state.removed = true;
  assert.equal((await rig.reads.getGroup(rig.server.leftId, {}, rig.viewer)).ok, false);
  assert.equal(fs.existsSync(file), true, 'a read-only window never deletes the cache');
  rig.server.state.removed = false;
  const paged = await rig.reads.getGroup(rig.server.leftId, { beforeSequence: 1 }, rig.viewer);
  assert.equal(paged.ok, true, 'the rejoined room still pages online');
  const latestViewer = await rig.reads.getGroup(rig.server.leftId, {}, rig.viewer);
  assert.equal(latestViewer.ok, true);
  for (const caller of [rig.viewer, rig.writer]) {
    const cached = await rig.reads.getGroup(rig.server.leftId, { cacheOnly: true }, caller);
    assert.equal(!cached.ok && cached.errorCode, 'NOT_FOUND', 'the old first page stays hidden');
  }
  const fresh = await rig.reads.getGroup(rig.server.leftId, {}, rig.writer);
  assert.equal(fresh.ok, true);
  const shown = await rig.reads.getGroup(rig.server.leftId, { cacheOnly: true }, rig.viewer);
  assert.equal(shown.ok && shown.group.id, rig.server.leftId, 'a fresh writable first page shows the room again');
  rig.histories.at(-1)!.flush();
  rig.reopen();
  const reopened = await rig.reads.getGroup(rig.server.leftId, { cacheOnly: true }, rig.viewer);
  assert.equal(reopened.ok, true, 'the fresh page replaced the old file');
});

function documentGrants(dir: string, entry: () => object | null) {
  const lease = { profile: fs.realpathSync.native(dir), retired: false,
    assertCurrent() { if (lease.retired) throw new Error('HOST_ADMISSION_RETIRED'); } };
  const life = new AbortController();
  const registration = { connection: Symbol('window'), document: 'document-1', owner: getActiveDataOwnerPushStamp(), signal: life.signal };
  const capture = createBotGroupReadGrant({ profile: dir, realm: () => 'global', admission: () => lease, groupEntry: entry }, registration);
  function open(options: { writable?: boolean; registration?: typeof registration; document?: string } = {}) {
    const state = { open: true, documentOpen: true, writable: options.writable ?? true, replies: [] as Array<() => boolean> };
    const request = new AbortController();
    const ctx = {
      caller: 'local', callerDocument: options.document ?? registration.document, owner: getActiveDataOwnerPushStamp(),
      signal: request.signal, assertCallerAuthorized() {},
      registerReplyCheck(check: () => boolean) { state.replies.push(check); },
    } as unknown as HostIpcHandlerContext;
    const scope = {
      registration: options.registration ?? registration, signal: request.signal,
      document: { assertCurrent() { if (!state.documentOpen) throw new Error('DOCUMENT_CLOSED'); } },
      assertCurrent() { if (!state.open) throw new Error('DOCUMENT_CHANGED'); },
      assertBeforeCommit() { if (!state.writable) throw new Error('READ_ONLY_DOCUMENT'); },
    };
    const finish = () => { state.open = false; request.abort(); };
    return { ctx, scope, state, finish };
  }
  return { lease, registration, capture, open, close: () => life.abort() };
}

test('the original document reads live without a room prefetch, and cacheOnly works offline without any request', async t => {
  const rig = await departureRig(t);
  const grants = documentGrants(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-grant-')), () => rig.entry);
  const get = bindHostBotGroupGet(rig.reads, grants.capture);
  const writer = grants.open();
  const before = rig.server.calls.length;
  const live = await get(writer.ctx, writer.scope, [rig.server.leftId, {}]);
  assert.equal(live.ok && live.group.id, rig.server.leftId);
  assert.deepEqual(rig.server.calls.slice(before).filter(call => call.route.endsWith('/snapshot')).length, 1, 'one snapshot: the read itself');
  const direct = await get(writer.ctx, writer.scope, [rig.server.directId, { conversationKind: 'direct' }]);
  assert.equal(direct.ok && direct.group.conversationKind, 'direct');
  rig.histories.at(-1)!.flush();
  rig.reopen();
  rig.offline = true;
  const offline = rig.server.calls.length;
  for (const reader of [grants.open({ writable: false }), grants.open()]) {
    const cached = await get(reader.ctx, reader.scope, [rig.server.leftId, { cacheOnly: true }]);
    assert.equal(cached.ok && cached.group.id, rig.server.leftId);
    const cachedDirect = await get(reader.ctx, reader.scope, [rig.server.directId, { conversationKind: 'direct', cacheOnly: true }]);
    assert.equal(cachedDirect.ok, true);
    assert.equal(reader.state.replies.every(check => check()), true);
  }
  assert.equal(rig.server.calls.length, offline, 'cacheOnly never reaches the chat server');
});

test('only the original writable document writes the display cache; read-only documents, holds and other windows cannot', async t => {
  const rig = await departureRig(t);
  const file = cacheFile(rig.server.leftId);
  const grants = documentGrants(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-grant-')), () => rig.entry);
  const get = bindHostBotGroupGet(rig.reads, grants.capture);
  const viewer = grants.open({ writable: false });
  assert.equal((await get(viewer.ctx, viewer.scope, [rig.server.leftId, {}])).ok, true);
  rig.histories.at(-1)!.flush();
  assert.equal(fs.existsSync(file), false, 'a read-only document never writes');
  assert.throws(() => grants.capture(viewer.ctx, viewer.scope).retainWriter(), /READ_ONLY_DOCUMENT/, 'a read-only document cannot keep a queued write');
  const bare = grants.open();
  assert.throws(() => grants.capture(bare.ctx, { ...bare.scope, document: undefined }).retainWriter(),
    /Original document authorization required/, 'a queued write needs the document lifetime check');
  rig.held = true;
  const heldWriter = grants.open();
  assert.equal((await get(heldWriter.ctx, heldWriter.scope, [rig.server.leftId, {}])).ok, true);
  rig.histories.at(-1)!.flush();
  assert.equal(fs.existsSync(file), false, 'neither a read-only document nor a held profile writes');
  rig.held = false;
  const otherWindow = { ...grants.registration, connection: Symbol('other'), document: 'document-2' };
  const other = grants.open({ registration: otherWindow, document: 'document-2' });
  await assert.rejects(get(other.ctx, other.scope, [rig.server.leftId, {}]), /Original document authorization required/);
  const forged = grants.open({ document: 'document-2' });
  await assert.rejects(get(forged.ctx, forged.scope, [rig.server.leftId, {}]), /Original document authorization required/);
  const writer = grants.open();
  assert.equal((await get(writer.ctx, writer.scope, [rig.server.leftId, {}])).ok, true);
  rig.histories.at(-1)!.flush();
  assert.equal(fs.existsSync(file), true, 'the original writable document saves the page');
  grants.lease.retired = true;
  const retired = grants.open();
  await assert.rejects(get(retired.ctx, retired.scope, [rig.server.leftId, { cacheOnly: true }]), /HOST_ADMISSION_RETIRED/);
  grants.lease.retired = false;
  const closing = grants.open();
  assert.equal((await get(closing.ctx, closing.scope, [rig.server.leftId, { cacheOnly: true }])).ok, true);
  closing.state.open = false;
  assert.equal(closing.state.replies.every(check => check()), false, 'a reply to a closed document is withheld');
});

test('the original writer\'s queued save lands after the reply is sent, but not once its document closes, the profile is held or the lease retires', async t => {
  const outcomes: Record<string, boolean> = {};
  const cases: Array<[string, (rig: Awaited<ReturnType<typeof departureRig>>, grants: ReturnType<typeof documentGrants>,
    writer: ReturnType<ReturnType<typeof documentGrants>['open']>) => void]> = [
    ['reply sent', () => {}],
    ['document closed', (_rig, _grants, writer) => { writer.state.documentOpen = false; }],
    ['registration closed', (_rig, grants) => grants.close()],
    ['profile held', rig => { rig.held = true; }],
    ['lease retired', (_rig, grants) => { grants.lease.retired = true; }],
  ];
  for (const [label, after] of cases) {
    const rig = await departureRig(t);
    const grants = documentGrants(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-grant-')), () => rig.entry);
    const get = bindHostBotGroupGet(rig.reads, grants.capture);
    const writer = grants.open();
    assert.equal((await get(writer.ctx, writer.scope, [rig.server.leftId, {}])).ok, true);
    writer.finish();
    after(rig, grants, writer);
    rig.histories.at(-1)!.flush();
    outcomes[label] = fs.existsSync(cacheFile(rig.server.leftId));
  }
  assert.deepEqual(outcomes, { 'reply sent': true, 'document closed': false, 'registration closed': false,
    'profile held': false, 'lease retired': false });
});

test('through the document grant a removal reaches the read itself, so no window falls back to the old page', async t => {
  const rig = await departureRig(t);
  const file = cacheFile(rig.server.leftId);
  const grants = documentGrants(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-grant-')), () => rig.entry);
  const get = bindHostBotGroupGet(rig.reads, grants.capture);
  const writer = grants.open();
  const viewer = grants.open({ writable: false });
  assert.equal((await get(writer.ctx, writer.scope, [rig.server.leftId, {}])).ok, true);
  rig.histories.at(-1)!.flush();
  rig.server.state.removed = true;
  const removed = await get(viewer.ctx, viewer.scope, [rig.server.leftId, {}]);
  assert.equal(!removed.ok && removed.errorCode, 'NOT_FOUND');
  for (const reader of [viewer, writer]) {
    const cached = await get(reader.ctx, reader.scope, [rig.server.leftId, { cacheOnly: true }]);
    assert.equal(!cached.ok && cached.errorCode, 'NOT_FOUND');
  }
  assert.equal(fs.existsSync(file), true, 'the read-only document left the file alone');
  const retire = await get(writer.ctx, writer.scope, [rig.server.leftId, {}]);
  assert.equal(!retire.ok && retire.errorCode, 'NOT_FOUND');
  assert.equal(fs.existsSync(file), false, 'the original writable document retires it');
});

test('an upgraded local group is read through its saved receipt without upgrading, repairing or writing anything', async t => {
  const rig = await departureRig(t);
  const receipts = chatMigrationReceipts(endpoint, rig.selfId, () => true);
  const receiptFile = (id: string) => path.join(ownerScopedUserDataPath('chat-upgrades', digest(`${endpoint}\n${rig.selfId}`)), `${id}.json`);
  const local = async (receipt?: { sequence: number; version?: 2 }) => {
    const id = randomUUID();
    await rig.database.drizzle.insert(botGroups).values({ id, name: 'Local', createdAt: 1, updatedAt: 1 });
    if (receipt) receipts.save(id, { roomId: rig.server.leftId, ...receipt });
    return id;
  };
  const stamp = (file: string) => [fs.existsSync(file) && fs.statSync(file).mtimeMs, fs.existsSync(`${file}.bak`)];
  const upgraded = await local({ sequence: 0, version: 2 });
  const before = stamp(receiptFile(upgraded));
  const calls = rig.server.calls.length;
  const read = await rig.reads.getGroup(upgraded, {}, rig.writer);
  assert.equal(read.ok && read.group.id, rig.server.leftId, 'the upgraded group opens its cloud room');
  assert.deepEqual(rig.server.calls.slice(calls).filter(call => call.method !== 'GET'), [], 'no upgrade request is sent');
  assert.deepEqual(stamp(receiptFile(upgraded)), before, 'the receipt is left as it was');
  const offline = rig.server.calls.length;
  const cached = await rig.reads.getGroup(upgraded, { cacheOnly: true }, rig.writer);
  assert.equal(!cached.ok && cached.errorCode, 'NOT_FOUND', 'cacheOnly does not resolve local ids, and misses like the desktop does');
  assert.equal(rig.server.calls.length, offline, 'cacheOnly stays off the network for local ids too');

  const backupOnly = await local({ sequence: 0, version: 2 });
  fs.renameSync(receiptFile(backupOnly), `${receiptFile(backupOnly)}.bak`);
  const fromBackup = await rig.reads.getGroup(backupOnly, {}, rig.viewer);
  assert.equal(fromBackup.ok && fromBackup.group.id, rig.server.leftId);
  assert.deepEqual([fs.existsSync(receiptFile(backupOnly)), fs.existsSync(`${receiptFile(backupOnly)}.bak`)], [false, true], 'the backup is not restored');

  const plansPending = await local({ sequence: 0 });
  const messagesPending = await local({ sequence: 0, version: 2 });
  await rig.database.drizzle.insert(botGroupMessages).values({ id: randomUUID(), groupId: messagesPending, sequence: 1, kind: 'message',
    authorKind: 'user', createdAt: 1 });
  const corrupt = await local();
  fs.mkdirSync(path.dirname(receiptFile(corrupt)), { recursive: true });
  fs.writeFileSync(receiptFile(corrupt), '{');
  const pendingCalls = rig.server.calls.length;
  for (const id of [plansPending, messagesPending, corrupt]) {
    const pending = await rig.reads.getGroup(id, {}, rig.writer);
    assert.equal(!pending.ok && pending.errorCode, 'HOST_NOT_READY', 'an unfinished upgrade stays retryable');
  }
  assert.equal(rig.server.calls.slice(pendingCalls).some(call => call.route.includes(rig.server.leftId)), false, 'an unfinished upgrade never reads the cloud room');
  assert.equal(fs.readFileSync(receiptFile(corrupt), 'utf8'), '{');

  rig.histories.at(-1)!.flush();
  assert.equal(fs.existsSync(cacheFile(rig.server.leftId)), true);
  rig.server.state.removed = true;
  const removed = await rig.reads.getGroup(upgraded, {}, rig.writer);
  assert.equal(!removed.ok && removed.errorCode, 'NOT_FOUND', 'a removed cloud room is gone, not retryable');
  assert.equal(fs.existsSync(cacheFile(rig.server.leftId)), false, 'the writable read retires the cloud cache');
  const groups = await rig.database.drizzle.select({ id: botGroups.id }).from(botGroups);
  assert.equal(groups.length, 5, 'reading never deletes or adds local groups');
});
