import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import {
  BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID, BOT_GROUP_REMOTE_RESOURCE_KIND,
  type BotGroupDetail, type BotGroupGetResult,
} from '@cindy/maker-shared/botGroupChat';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createSqliteChatHistoryStore } from '../../../desktop/src/main/maker-ipc/chatHistoryStore.ts';
import { chatLocalHistory } from '../../../desktop/src/main/maker-ipc/chatLocalHistory.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGroupEntry } from '../agent/group-entry.ts';
import { buildCloudChatIdentity, createCloudChatRoomsCore } from '../agent/wave4/cloudChatRoomsCore.ts';
import { createBotGroupReadGrant } from '../agent/wave4/botGroupReadGrant.ts';
import { createConversationListState } from '@cindy/maker-shared/chatConversationList';
import { bindHostBotGroupGet, createHostBotGroupReads } from './wave4-bot-group-get.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

async function openOwner(dir: string, ownerId: string) {
  configureHostOwner({ userDataDir: dir, ownerId });
  const layout = hostRuntimeLayout();
  const handle = await openOwnerDatabase({
    userDataDir: dir, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const sql = handle.db;
  let client: ReturnType<typeof createDbClientForHandle>;
  try {
    client = createDbClientForHandle({ db: handle.db, drizzle: handle.drizzle, dispose: async () => { handle.db.close(); } });
    setCurrentDbClient(client, ownerId);
  } catch (error) {
    sql.close();
    throw error;
  }
  return {
    client,
    changes: () => (sql.prepare('SELECT total_changes() AS n').get() as { n: number }).n,
    rows: () => sql.prepare('SELECT namespace, room_id AS room, state, version FROM chat_cache_rooms').all() as
      Array<{ namespace: string; room: string; state: string; version: number }>,
    clearHistory() { sql.exec('DELETE FROM chat_cache_messages; DELETE FROM chat_cache_rooms;'); },
  };
}

async function openOtherOwner(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-history-b-'));
  let owner: Awaited<ReturnType<typeof openOwner>> | undefined;
  t.after(async () => {
    if (owner) await owner.client.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  owner = await openOwner(dir, 'owner-b');
  return owner;
}

async function chatCloud(t: TestContext, self: string, kind: 'group' | 'direct' = 'group') {
  const room = randomUUID();
  const peer = { id: randomUUID(), kind: 'human', name: 'Dana', nickname: 'Dana', avatar: null, state: 'joined', role: 'member' };
  const member = () => ({ id: self, kind: 'human', name: 'Chris', nickname: 'Chris', avatar: null, state: state.selfState, role: 'owner' });
  const members = () => [member(), peer];
  const message = (seq: number, threadRootId: string | null = null) => ({
    id: randomUUID(), seq: String(seq), authorId: self, author: { kind: 'human', name: 'Chris' },
    content: [{ type: 'text', text: `message ${seq}` }] as Array<{ type: string; text?: string; namespace?: string; schemaRevision?: number; data?: Record<string, unknown>; fallback?: string }>,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString(),
    deleted: false, threadRootId, replyCount: 0, revision: 1,
  });
  const state = {
    messages: Array.from({ length: 120 }, (_, index) => message(index + 1)),
    cursor: 120, readSeq: '100', gone: false, selfState: 'joined', log: [] as Array<{ cursor: number; changes: unknown[] }>,
    gate: undefined as undefined | { acceptsRoute(route: string): boolean; arrived(): void; release: Promise<void> },
    readers: false, othersRead: undefined as undefined | Array<{ thread_key: string; read_seq: string }>,
    noMainRead: false, failMe: false, failSnapshot: false,
    mainNotificationScope: undefined as 'all' | 'mentions' | null | undefined,
    threadIndex: false, threadReads: [] as Array<{ thread_key: string; read_seq: string; following?: boolean }>,
    failPage: undefined as undefined | ((route: string) => boolean),
    chatMode: undefined as 'standard' | 'topic' | undefined, topicLock: false,
  };
  const calls: string[] = [];
  const subscribed: Array<{ scope: string; after: string }> = [];
  const sockets = new Set<WebSocket>();
  const roomJson = () => ({
    id: room, kind, name: 'Launch', topic: '', description: '', avatar: null, state: 'joined', role: 'owner',
    response_mode: 'mentioned', speaking_mode: 'auto', revision: 1, archived: false, dissolved_at: null, latest_seq: String(state.cursor),
    ...(state.chatMode ? { chat_mode: state.chatMode } : {}),
    created_at: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
  });
  const main = () => state.messages.filter(row => !row.threadRootId);
  const routes = (route: string): unknown => {
    if (route === '/me' && state.failMe) {
      state.failMe = false;
      throw Object.assign(new Error('SERVER_ERROR'), { status: 500 });
    }
    if (route === '/me') return { actor: { id: self, kind: 'human', name: 'Chris' }, deviceId: 'device-1',
      capabilities: { conversationListStateVersion: 1, ...(state.readers ? { messageReaders: 1 } : {}), ...(state.threadIndex ? { groupThreadIndex: 1 } : {}),
        ...(state.topicLock ? { groupTopicMode: 1, groupTopicLock: 1 } : {}) } };
    if (route === '/actors') return [{ id: self, kind: 'human', name: 'Chris' }];
    if (route.startsWith('/conversation-list-state')) return [];
    if (state.gone && (route.startsWith(`/conversations/${room}`) || route.startsWith(`/changes?scope=conversation:${room}&`))) {
      throw Object.assign(new Error('CONVERSATION_NOT_FOUND'), { status: 404 });
    }
    if (route === `/conversations/${room}/snapshot`) {
      if (state.failSnapshot) throw Object.assign(new Error('SERVER_ERROR'), { status: 500 });
      const window = [...state.messages].sort((left, right) => Number(left.seq) - Number(right.seq)).slice(-100).reverse();
      return { room: roomJson(), members: members(), messages: window, cursor: String(state.cursor),
        reads: state.noMainRead ? [...state.threadReads] : [
          { thread_key: 'main', read_seq: state.readSeq, following: true, muted: false, notification_scope: state.mainNotificationScope },
          ...state.threadReads,
        ],
        ...(state.othersRead ? { othersRead: state.othersRead } : {}) };
    }
    const single = /^\/conversations\/([^/?]+)\/messages\/([^/?]+)$/.exec(route);
    if (single?.[1] === room) {
      const found = state.messages.find(row => row.id === single[2]);
      if (!found) throw Object.assign(new Error('MESSAGE_NOT_FOUND'), { status: 404 });
      return found;
    }
    const page = /^\/conversations\/([^/?]+)\/messages\?(.*)$/.exec(route);
    if (page?.[1] === room && state.failPage?.(route)) {
      state.failPage = undefined;
      throw Object.assign(new Error('SERVER_ERROR'), { status: 500 });
    }
    if (page?.[1] === room) {
      const query = new URLSearchParams(page[2]);
      if (query.has('kind') || query.has('namespace')) return [];
      const limit = Number(query.get('limit') ?? 100);
      const before = query.get('before');
      const rootId = query.get('threadRootId');
      if (rootId) {
        return state.messages.filter(row => row.threadRootId === rootId && (!before || Number(row.seq) < Number(before))).slice(-limit).reverse();
      }
      const after = query.get('after');
      const rows = main().filter(row => (!before || Number(row.seq) < Number(before)) && (!after || Number(row.seq) > Number(after)));
      return (after ? rows.slice(0, limit) : rows.slice(-limit)).reverse();
    }
    const changes = /^\/changes\?(.*)$/.exec(route);
    if (changes) {
      const after = Number(new URLSearchParams(changes[1]).get('after'));
      return { cursor: String(state.cursor), changes: state.log.filter(row => row.cursor > after).flatMap(row => row.changes), hasMore: false };
    }
    throw Object.assign(new Error(`UNEXPECTED_ROUTE ${route}`), { status: 500 });
  };
  const server = http.createServer(async (request, response) => {
    const route = request.url!.replace(/^\/v1/, '');
    calls.push(route);
    let status = 200;
    let body: string;
    try {
      if (request.method === 'POST' && route === `/conversations/${room}/read`) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { readSeq?: string };
        if (typeof payload.readSeq === 'string' && /^\d+$/.test(payload.readSeq) && BigInt(payload.readSeq) > BigInt(state.readSeq)) {
          state.readSeq = payload.readSeq;
        }
        body = JSON.stringify({ readSeq: state.readSeq });
      } else {
        body = JSON.stringify(routes(route));
      }
    } catch (error) {
      const failure = error as Error & { status?: number };
      status = failure.status ?? 500;
      body = JSON.stringify({ error: { code: failure.message } });
    }
    const gate = state.gate;
    if (gate?.acceptsRoute(route)) {
      state.gate = undefined;
      gate.arrived();
      await gate.release;
    }
    response.writeHead(status, { 'content-type': 'application/json' }).end(body);
  });
  const sockServer = new WebSocketServer({ server, path: '/v1/ws' });
  sockServer.on('connection', ws => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('message', raw => {
      const event = JSON.parse(String(raw));
      if (event.type === 'auth') ws.send(JSON.stringify({ type: 'ready', actorId: self }));
      if (event.type === 'subscribe') subscribed.push({ scope: event.scope, after: event.after });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    sockServer.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const push = (scope: string, cursor: number, changes: unknown[]) => {
    for (const ws of sockets) ws.send(JSON.stringify({ type: 'changes', scope, cursor: String(cursor), changes }));
  };
  return {
    room, peerId: peer.id, endpoint, calls, subscribed, state, message, push,
    async request(route: string, method = 'GET', body?: unknown) {
      const response = await fetch(`${endpoint}/v1${route}`, {
        method, headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const value = await response.json() as { error?: { code?: string } };
      if (!response.ok) throw Object.assign(new Error(value.error?.code ?? `HTTP_${response.status}`), { status: response.status, code: value.error?.code });
      return value;
    },
    roomEvent(changes: unknown[]) {
      state.cursor++;
      state.log.push({ cursor: state.cursor, changes });
      push(`conversation:${room}`, state.cursor, changes);
    },
    gateChanges() {
      return this.gateRoute(route => route.startsWith('/changes?'), 'the gated catch-up reaching the server');
    },
    gateRoute(acceptsRoute: (route: string) => boolean, label = 'the gated request reaching the server') {
      let reached = false;
      const release = Promise.withResolvers<void>();
      state.gate = { acceptsRoute, arrived: () => { reached = true; }, release: release.promise };
      return { arrived: until(label, () => reached), release: release.resolve };
    },
    thread(rootSeq: number, replySeqs: number[]) {
      const root = state.messages.find(row => row.seq === String(rootSeq))!;
      const replies = replySeqs.map(seq => Object.assign(state.messages.find(row => row.seq === String(seq))!, {
        threadRootId: root.id, authorId: peer.id, author: { kind: 'human', name: 'Dana' }, content: [{ type: 'text', text: `reply ${seq}` }],
      }));
      root.replyCount += replies.length;
      return { root, replies };
    },
    reply(root: { id: string; replyCount: number }, seq: number, text = `reply ${seq}`) {
      const value = { ...message(seq, root.id), authorId: peer.id, author: { kind: 'human', name: 'Dana' }, content: [{ type: 'text', text }] };
      state.messages.push(value);
      root.replyCount++;
      return value;
    },
    share(seq: number, source: { id: string; threadRootId: string | null }) {
      const value = { ...message(seq), content: [{ type: 'card', namespace: 'cindy.thread-share', schemaRevision: 1, fallback: '↪ Dana',
        data: { messageId: source.id, threadRootId: source.threadRootId! } }] };
      state.messages.push(value);
      return value;
    },
    dropSockets() { for (const ws of sockets) ws.terminate(); },
    threadPages: () => calls.filter(call => call.includes('threadRootId=')).length,
    olderMainPages: () => calls.filter(call => call.startsWith(`/conversations/${room}/messages?limit=100&before=`)).length,
    logEvent(changes: unknown[]) {
      state.cursor++;
      state.log.push({ cursor: state.cursor, changes });
    },
    scopeError(code: string) {
      for (const ws of sockets) ws.send(JSON.stringify({ type: 'scope_error', scope: `conversation:${room}`, error: { code } }));
    },
    receipt(readSeq: string, frame: Record<string, unknown> = {}, conversationId = room) {
      const value = { type: 'ephemeral', scope: `actor:${self}`, actorId: peer.id, kind: 'receipt',
        data: JSON.stringify({ conversationId, threadRootId: null, readSeq }), ...frame };
      for (const ws of sockets) ws.send(JSON.stringify(value));
    },
    snapshots: () => calls.filter(call => call === `/conversations/${room}/snapshot`).length,
  };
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

async function until(label: string, done: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5_000;
  while (!await done()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    // real-wait: poll loopback WebSocket push delivery into the committed history and the coalesced SQLite write
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

const ok = (result: BotGroupGetResult) => { assert.equal(result.ok, true, JSON.stringify(result)); return (result as Extract<BotGroupGetResult, { ok: true }>).group; };
const failure = (result: BotGroupGetResult) => (result.ok ? 'ok' : result.errorCode);

async function rig(t: TestContext, options: { store?: boolean; kind?: 'group' | 'direct' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-group-history-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  configureAppDataDir(path.join(dir, 'app-data'));
  const db = await openOwner(dir, 'owner-a');
  const self = randomUUID();
  const cloud = await chatCloud(t, self, options.kind);
  const changed: string[] = [];
  const warnings: unknown[][] = [];
  let held = false;
  let hold = 0;
  let skew = 0;
  const display: Array<ReturnType<typeof chatLocalHistory>> = [];
  const store = (endpoint: string, human: string, reader: string, current: () => boolean) => {
    const owner = getCurrentDbClientSnapshot();
    if (!owner) throw new Error('OWNER_CHANGED');
    return createSqliteChatHistoryStore(owner.client, endpoint, human, reader, current);
  };
  const open = () => {
    const entry = createHostGroupEntry({
      translate: key => key,
      endpoint: () => cloud.endpoint, token: () => 'token', openSocket: async url => new WebSocket(url),
      hasViewer: () => true, now: () => Date.now() + skew, captureAccess: () => () => {}, changed: id => { changed.push(id); },
      log: { warn: (...args) => { warnings.push(args); } },
      profileHoldGeneration: () => hold, profileHeld: () => held,
      request: (route: string, _signal: AbortSignal, method?: string, body?: unknown) => cloud.request(route, method, body) as never,
    });
    const reads = createHostBotGroupReads({
      groupEntry: () => entry, endpoint: () => cloud.endpoint, profileHeld: () => held, profileHoldGeneration: () => hold,
      openHistory(url, current) {
        const value = chatLocalHistory(url, current);
        display.push(value);
        return value;
      },
      ...(options.store === false ? {} : { chatHistoryStore: store }),
    });
    return { entry, reads };
  };
  let { entry, reads } = open();
  t.after(async () => {
    reads.dispose();
    entry.dispose();
    clearCurrentDbClient();
    await db.client.dispose();
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const savedFile = () => path.join(ownerScopedUserDataPath('chat-history', digest(cloud.endpoint)), `${digest(cloud.room)}.json`);
  return {
    dir, db, self, cloud, display, savedFile, store, changed, warnings,
    get entry() { return entry; },
    get reads() { return reads; },
    restart(between?: () => void) {
      reads.dispose();
      entry.dispose();
      between?.();
      ({ entry, reads } = open());
    },
    hold(value: boolean) { held = value; if (value) hold++; },
    skip(ms: number) { skew += ms; },
    flush() { for (const value of display) value.flush(); },
    async following() {
      await until('the room subscription', () => cloud.subscribed.some(row => row.scope === `conversation:${cloud.room}`));
    },
  };
}

test('the first page follows the committed history: a writable live read writes once, real changes reach cacheOnly without any request', async t => {
  const r = await rig(t);
  const owner = window();
  const namespace = digest(JSON.stringify([r.cloud.endpoint, r.self, r.self]));
  const live = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.deepEqual([live.messages.length, live.messages[0]!.sequence, live.messages.at(-1)!.sequence, live.hasMoreBefore], [100, 21, 120, true]);
  assert.ok(r.cloud.calls.includes(`/conversations/${r.cloud.room}/snapshot`) && r.cloud.calls.includes(`/conversations/${r.cloud.room}/messages?limit=100`));
  const [row] = r.db.rows();
  assert.deepEqual([r.db.rows().length, row!.namespace, row!.room], [1, namespace, r.cloud.room], 'one SQLite history per account, endpoint, reader and room');
  assert.equal(JSON.parse(row!.state).generation, live.historyRevision, 'the live page carries the history revision it was read from');

  const calls = r.cloud.calls.length;
  const writes = r.db.changes();
  const cached = ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
  assert.deepEqual(cached.messages.map(view => view.id), live.messages.map(view => view.id));
  assert.deepEqual([cached.historyRevision, cached.readSequence, cached.hasMoreBefore, cached.threadReadSignature],
    [live.historyRevision, '100', true, live.threadReadSignature]);

  await r.following();
  const created = r.cloud.message(121);
  r.cloud.state.messages.push(created);
  r.cloud.roomEvent([{ type: 'message.created', entityId: created.id, data: { message: created } }]);
  await until('the pushed message in the committed snapshot', async () =>
    ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)).messages.at(-1)?.id === created.id);
  const root = live.messages.at(-1)!;
  const reply = r.cloud.message(122, root.id);
  r.cloud.state.messages.push(reply);
  r.cloud.roomEvent([{ type: 'message.created', entityId: reply.id, data: { message: reply } }]);
  r.cloud.push(`actor:${r.self}`, 7, [
    { type: 'read.changed', entityId: r.cloud.room, data: { threadRootId: null, readSeq: '121', following: true, muted: false } },
    { type: 'read.changed', entityId: r.cloud.room, data: { threadRootId: root.id, readSeq: '122', following: true, muted: false } },
  ]);
  await until('the pushed read state', async () =>
    ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)).readSequence === '121');
  const moved = ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
  assert.equal(moved.messages.at(-1)!.id, created.id, 'thread replies stay out of the main page');
  assert.ok(!moved.messages.some(view => view.id === reply.id));
  assert.equal(moved.historyRevision, live.historyRevision, 'pushed changes extend the same history generation');
  assert.notEqual(moved.threadReadSignature, live.threadReadSignature, 'the read version follows the committed read state');
  assert.equal(r.cloud.calls.length, calls, 'cacheOnly and pushed changes never reach the server');
  await until('the coalesced history write', () => JSON.parse(r.db.rows()[0]!.state).cursor === '122');
  assert.ok(r.db.changes() > writes, 'only the history itself persisted the pushed changes');

  const quiet = r.db.changes();
  for (const options of [{ cacheOnly: true, afterSequence: '100' }, { cacheOnly: true, beforeSequence: 50 }]) {
    assert.equal(failure(await r.reads.getGroup(r.cloud.room, options, owner.authority)), 'INVALID_PARAMS', 'a cached window is refused, never served as the first page');
  }
  assert.equal(r.db.changes(), quiet);
  const older = ok(await r.reads.getGroup(r.cloud.room, { beforeSequence: 21, limit: 10 }, owner.authority));
  assert.deepEqual(older.messages.map(view => view.sequence), [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  const forward = ok(await r.reads.getGroup(r.cloud.room, { afterSequence: '100', limit: 5 }, owner.authority));
  assert.deepEqual([forward.messages.map(view => view.sequence), forward.forwardCursor], [[101, 102, 103, 104, 105], '105']);
  assert.ok(r.cloud.calls.includes(`/conversations/${r.cloud.room}/messages?limit=5&after=100`), 'afterSequence reaches the server');
  assert.ok(!r.cloud.calls.some(call => /\/plans|\/executions/.test(call)), 'reading never starts or loads plans');
});

test('the cached first page projects topic lock permission from the committed snapshot after the room switches mode', async t => {
  const r = await rig(t);
  const owner = window();
  r.cloud.state.chatMode = 'standard';
  r.cloud.state.topicLock = true;
  const first = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  const rootId = first.messages.at(-1)!.id;
  assert.equal(first.chatMode, 'standard');
  assert.equal(first.messages.find(view => view.id === rootId)?.canLock, undefined, 'a standard room root cannot be locked');
  await r.following();
  const switchMode = async (mode: 'standard' | 'topic') => {
    r.cloud.state.chatMode = mode;
    r.cloud.roomEvent([{ type: 'membership.changed', entityId: r.cloud.peerId, data: { actorId: r.cloud.peerId, state: 'joined' } }]);
    await until(`the committed snapshot in ${mode} mode`, async () =>
      ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)).chatMode === mode);
    return ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
  };
  const topic = await switchMode('topic');
  assert.equal(topic.chatMode, 'topic');
  assert.equal(topic.messages.find(view => view.id === rootId)?.canLock, true, 'the root follows the committed topic mode');
  const standard = await switchMode('standard');
  assert.equal(standard.chatMode, 'standard');
  assert.equal(standard.messages.find(view => view.id === rootId)?.canLock, undefined, 'the root drops lock permission when the room returns to standard');
});

test('leaving, a lost scope or a fresh removal clears the committed page and the saved page; only a writable live read shows the room again', async t => {
  const r = await rig(t);
  const owner = window();
  ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  r.flush();
  assert.ok(fs.existsSync(r.savedFile()));
  await r.following();
  r.cloud.push(`actor:${r.self}`, 3, [{ type: 'membership.changed', entityId: r.cloud.room, data: { actorId: r.self, state: 'left' } }]);
  await until('the departure', async () => failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)) === 'NOT_FOUND');
  await until('the cleared SQLite history', () => r.db.rows().length === 0);
  r.flush();
  assert.equal(fs.existsSync(r.savedFile()), false, 'the saved page is forgotten as well, so a restart cannot revive it');

  const back = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)).historyRevision, back.historyRevision);
  r.cloud.scopeError('FORBIDDEN');
  await until('the lost scope', async () => failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)) === 'NOT_FOUND');
  await until('the cleared SQLite history after the lost scope', () => r.db.rows().length === 0);

  ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  r.cloud.state.gone = true;
  assert.equal(failure(await r.reads.getGroup(r.cloud.room, {}, owner.authority)), 'NOT_FOUND');
  assert.equal(failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)), 'NOT_FOUND');
  assert.equal(r.db.rows().length, 0, 'a lost room removes its SQLite history');
  r.cloud.state.gone = false;
  const reader = window({ open: true, writable: false });
  ok(await r.reads.getGroup(r.cloud.room, {}, reader.authority));
  assert.equal(failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, reader.authority)), 'NOT_FOUND', 'a read-only page never revives the room');
  assert.equal(r.db.rows().length, 0, 'a read-only document never writes the history');
  const shown = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
  r.cloud.state.selfState = 'left';
  r.cloud.state.cursor++;
  r.cloud.state.log.push({ cursor: r.cloud.state.cursor,
    changes: [{ type: 'membership.changed', entityId: r.self, data: { actorId: r.self, state: 'left' } }] });
  const marker = r.cloud.calls.length;
  const closing = () => {
    if (r.cloud.calls.slice(marker).some(call => call.startsWith(`/changes?scope=conversation:${r.cloud.room}&`))) throw new Error('DOCUMENT_CHANGED');
  };
  await assert.rejects(r.entry.readGroupDetail(r.cloud.room, {}, closing, { store: r.store, canCommit: () => true }), /DOCUMENT_CHANGED/);
  assert.equal(r.db.rows().length, 1, 'the document closing right after the catch-up keeps the committed snapshot that has left');
  assert.equal(r.entry.firstGroupPage(r.cloud.room, shown), null, 'a committed snapshot that has left never falls back to the saved page');
  assert.equal(failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)), 'NOT_FOUND');
  assert.equal(ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority)).id, r.cloud.room);
  assert.equal(r.db.rows().length, 0, 'a writer read that finds the account has left clears the committed history');
  assert.equal(failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)), 'NOT_FOUND');
});

test('a read-only document, a hold or an account switch never uses another scope\'s committed page or writes the history', async t => {
  const r = await rig(t);
  const reader = window({ open: true, writable: false });
  const first = ok(await r.reads.getGroup(r.cloud.room, {}, reader.authority));
  assert.equal(first.historyRevision, undefined, 'without the writer the read goes straight to the server');
  assert.equal(r.db.rows().length, 0);
  const owner = window();
  ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(r.db.rows().length, 1);

  r.hold(true);
  const held = r.db.changes();
  const duringHold = await r.reads.getGroup(r.cloud.room, {}, owner.authority);
  assert.equal(duringHold.ok && duringHold.group.historyRevision, undefined, 'a held profile reads without the history');
  assert.equal(r.db.changes(), held, 'a hold never writes the history');
  const direct = await r.entry.readGroupDetail(r.cloud.room, {}, () => {}, { store: r.store, canCommit: () => true });
  assert.equal(direct.group.historyRevision, undefined, 'the entry itself refuses the history while the profile is held');
  assert.equal(r.db.changes(), held);
  r.hold(false);

  const second = await openOtherOwner(t);
  assert.equal(failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)), 'NOT_FOUND',
    'another account never sees the first account\'s committed or saved page');
  assert.equal(second.rows().length, 0);
});

test('without a history store a departure still forgets the saved page, so leaving is never revived from the cache', async t => {
  const r = await rig(t, { store: false });
  const owner = window();
  const live = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(live.historyRevision, undefined);
  r.flush();
  assert.ok(fs.existsSync(r.savedFile()));
  assert.equal(ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)).id, r.cloud.room);
  await r.following();
  r.cloud.push(`actor:${r.self}`, 3, [{ type: 'membership.changed', entityId: r.cloud.room, data: { actorId: r.self, action: 'removed' } }]);
  await until('the departure', async () => failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)) === 'NOT_FOUND');
  r.flush();
  assert.equal(fs.existsSync(r.savedFile()), false);
  assert.equal(r.db.rows().length, 0, 'no history store means no SQLite history at all');
});

test('a direct conversation reads through the same committed history: the writer stores it once, the kind is checked, leaving clears it', async t => {
  const r = await rig(t, { kind: 'direct' });
  const owner = window();
  const direct = { conversationKind: 'direct' as const };
  const live = ok(await r.reads.getGroup(r.cloud.room, direct, owner.authority));
  assert.equal(live.conversationKind, 'direct');
  assert.ok(live.historyRevision, 'a direct page carries its history revision as on the desktop');
  const [row] = r.db.rows();
  assert.deepEqual([r.db.rows().length, row!.room, JSON.parse(row!.state).generation], [1, r.cloud.room, live.historyRevision]);
  assert.equal(failure(await r.reads.getGroup(r.cloud.room, {}, owner.authority)), 'NOT_FOUND', 'a direct conversation is never shown as a group');

  await r.following();
  const created = r.cloud.message(121);
  r.cloud.state.messages.push(created);
  r.cloud.roomEvent([{ type: 'message.created', entityId: created.id, data: { message: created } }]);
  await until('the pushed direct message in SQLite', () => JSON.parse(r.db.rows()[0]!.state).cursor === '121');
  const calls = r.cloud.calls.length;
  const again = ok(await r.reads.getGroup(r.cloud.room, direct, owner.authority));
  assert.deepEqual([again.messages.at(-1)!.id, again.historyRevision], [created.id, live.historyRevision], 'the push extends the same generation');
  assert.ok(r.cloud.calls.slice(calls).some(call => call.startsWith(`/changes?scope=conversation:${r.cloud.room}&`)), 'every live read is authorized by the server');

  r.flush();
  assert.ok(fs.existsSync(r.savedFile()));
  const quiet = r.cloud.calls.length;
  assert.equal(ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true, ...direct }, owner.authority)).id, r.cloud.room);
  assert.equal(r.cloud.calls.length, quiet, 'cacheOnly never reaches the server');
  r.cloud.push(`actor:${r.self}`, 3, [{ type: 'membership.changed', entityId: r.cloud.room, data: { actorId: r.self, state: 'left' } }]);
  await until('the direct departure', async () => failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true, ...direct }, owner.authority)) === 'NOT_FOUND');
  await until('the cleared direct history', () => r.db.rows().length === 0);
  r.flush();
  assert.equal(fs.existsSync(r.savedFile()), false, 'leaving forgets the saved direct page as well');
});

test('changes that land after a hold or an account switch are never written: an in-flight catch-up or a push leaves SQLite and the saved page alone', async t => {
  const r = await rig(t);
  const owner = window();
  ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(failure(await r.reads.getGroup(r.cloud.room, { conversationKind: 'direct' }, owner.authority)), 'NOT_FOUND', 'a group is never shown as a direct conversation');
  r.flush();
  await r.following();
  const saved = fs.readFileSync(r.savedFile(), 'utf8');
  const rows = JSON.stringify(r.db.rows());
  const writes = r.db.changes();
  const first = r.cloud.message(121);
  r.cloud.state.messages.push(first);
  r.cloud.logEvent([{ type: 'message.created', entityId: first.id, data: { message: first } }]);
  const held = r.cloud.gateChanges();
  const reading = r.reads.getGroup(r.cloud.room, {}, owner.authority);
  await held.arrived;
  r.hold(true);
  held.release();
  assert.equal(failure(await reading), 'HOST_NOT_READY', 'a read whose catch-up outlives the hold is refused');
  r.changed.length = 0;
  const second = r.cloud.message(122);
  r.cloud.state.messages.push(second);
  r.cloud.roomEvent([{ type: 'message.created', entityId: second.id, data: { message: second } }]);
  await until('the held push reaching the change feed', () => r.changed.includes(r.cloud.room));
  r.flush();
  assert.deepEqual([r.db.changes(), JSON.stringify(r.db.rows()), fs.readFileSync(r.savedFile(), 'utf8')], [writes, rows, saved],
    'neither the late catch-up nor the held push writes SQLite or the saved page');
  r.hold(false);
  const resumed = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.deepEqual(resumed.messages.slice(-2).map(view => view.id), [first.id, second.id], 'after the hold the writer catches up from the stored cursor');
  assert.equal(JSON.parse(r.db.rows()[0]!.state).cursor, '122');

  const before = { writes: r.db.changes(), rows: JSON.stringify(r.db.rows()) };
  const third = r.cloud.message(123);
  r.cloud.state.messages.push(third);
  r.cloud.logEvent([{ type: 'message.created', entityId: third.id, data: { message: third } }]);
  const switched = r.cloud.gateChanges();
  const switching = r.reads.getGroup(r.cloud.room, {}, owner.authority).then(failure, (error: Error) => error.message);
  await switched.arrived;
  const next = await openOtherOwner(t);
  switched.release();
  assert.equal(await switching, 'OWNER_CHANGED', 'a read whose catch-up outlives the account is refused');
  const fourth = r.cloud.message(124);
  r.cloud.state.messages.push(fourth);
  r.cloud.roomEvent([{ type: 'message.created', entityId: fourth.id, data: { message: fourth } }]);
  // real-wait: the switch resets every room interest, so no event marks the dropped push; allow twice the change coalescing window
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual([r.db.changes(), JSON.stringify(r.db.rows()), next.rows().length], [before.writes, before.rows, 0],
    'late changes never land in the previous account or the next one');
  assert.equal(failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)), 'NOT_FOUND');
  assert.equal(next.rows().length, 0);
});

function readUpTo(group: BotGroupDetail, views = group.messages) {
  assert.ok(views.every(view => typeof view.readByOthers === 'boolean'), 'every message of mine carries the check');
  const read = views.filter(view => view.readByOthers).map(view => view.sequence);
  assert.ok(views.every(view => view.readByOthers === (view.sequence <= Math.max(0, ...read))), 'the check follows the sequence');
  return Math.max(0, ...read);
}

function documentGrants(dir: string, entry: () => object | null) {
  const lease = { profile: fs.realpathSync.native(dir), retired: false,
    assertCurrent() { if (lease.retired) throw new Error('HOST_ADMISSION_RETIRED'); } };
  const life = new AbortController();
  const registration = { connection: Symbol('window'), document: 'document-1', owner: getActiveDataOwnerPushStamp(), signal: life.signal };
  const capture = createBotGroupReadGrant({ profile: dir, realm: () => 'global', admission: () => lease, groupEntry: entry }, registration);
  function open(options: { writable?: boolean; document?: string } = {}) {
    const state = { open: true, writable: options.writable ?? true, replies: [] as Array<() => boolean> };
    const request = new AbortController();
    const ctx = {
      caller: 'local', callerDocument: options.document ?? registration.document, owner: getActiveDataOwnerPushStamp(),
      signal: request.signal, assertCallerAuthorized() {},
      registerReplyCheck(check: () => boolean) { state.replies.push(check); },
    } as unknown as HostIpcHandlerContext;
    const scope = {
      registration, signal: request.signal,
      document: { assertCurrent() { if (!state.open) throw new Error('DOCUMENT_CLOSED'); } },
      assertCurrent() { if (!state.open) throw new Error('DOCUMENT_CHANGED'); },
      assertBeforeCommit() { if (!state.writable) throw new Error('READ_ONLY_DOCUMENT'); },
    };
    return { ctx, scope, state };
  }
  return { capture, open, close: () => life.abort() };
}

async function sourceUpdates(t: TestContext, kind: 'group' | 'direct') {
  const r = await rig(t, { kind });
  r.cloud.state.readers = kind === 'direct';
  r.cloud.state.othersRead = [{ thread_key: 'main', read_seq: '110' }];
  const owner = window();
  const options = kind === 'direct' ? { conversationKind: 'direct' as const } : {};
  const live = ok(await r.reads.getGroup(r.cloud.room, options, owner.authority));
  assert.deepEqual(live.messageUpdates, [], 'a writable live read always answers the shown sources, even when there are none');
  assert.ok(live.messages.every(view => !('readByOthers' in view)), 'no check without the server capability or in a direct conversation');
  assert.equal(typeof live.threadShareVersion, kind === 'direct' ? 'undefined' : 'number', 'a direct conversation has no thread decoration');
  const older = ok(await r.reads.getGroup(r.cloud.room, { ...options, beforeSequence: 21, limit: 10 }, owner.authority));
  const [removedView, editedView] = [older.messages[1]!, older.messages[4]!];
  assert.deepEqual([removedView.sequence, editedView.sequence], [12, 15]);
  await r.following();
  const source = (id: string) => r.cloud.state.messages.find(row => row.id === id)!;
  const edited = { ...source(editedView.id), content: [{ type: 'text', text: 'edited 15' }], revision: 2 };
  const removed = { ...source(removedView.id), deleted: true, content: [], revision: 2 };
  r.cloud.state.messages = r.cloud.state.messages.map(row => row.id === edited.id ? edited : row.id === removed.id ? removed : row);
  r.cloud.roomEvent([{ type: 'message.updated', entityId: edited.id, data: { message: edited } }]);
  r.cloud.roomEvent([{ type: 'message.deleted', entityId: removed.id, data: { message: removed } }]);
  await until('the pushed edit and deletion in SQLite', () => JSON.parse(r.db.rows()[0]!.state).cursor === String(r.cloud.state.cursor));

  const shown = ok(await r.reads.getGroup(r.cloud.room, { ...options, sourceMessageIds: [editedView.id, removedView.id, randomUUID()] }, owner.authority));
  assert.equal(shown.historyRevision, live.historyRevision, 'the updates belong to the same history revision');
  const updates = new Map(shown.messageUpdates!.map(view => [view.id, view]));
  assert.deepEqual([...updates.keys()].sort(), [editedView.id, removedView.id].sort(), 'an id the history never held is left out');
  assert.equal(updates.get(editedView.id)!.content, 'edited 15');
  assert.equal(updates.get(removedView.id)!.deleted, true);
  assert.ok(!shown.messages.some(view => view.id === editedView.id), 'the latest page stays the latest page');
  assert.ok([...updates.values()].every(view => !('readByOthers' in view)));

  const quiet = { calls: r.cloud.calls.length, writes: r.db.changes() };
  const cached = ok(await r.reads.getGroup(r.cloud.room, { ...options, cacheOnly: true, sourceMessageIds: [editedView.id] }, owner.authority));
  assert.deepEqual(cached.messageUpdates?.map(view => view.id), shown.messageUpdates!.map(view => view.id),
    'cacheOnly restores the saved first page as the desktop does, without asking the history for sources');
  assert.deepEqual({ calls: r.cloud.calls.length, writes: r.db.changes() }, quiet, 'cacheOnly never reaches the server or writes');
}

test('a group message shown from an older page comes back edited or deleted as a message update of the same history revision', async t => {
  await sourceUpdates(t, 'group');
});

test('a direct message shown from an older page comes back the same way, and a direct conversation never carries the others-read check', async t => {
  await sourceUpdates(t, 'direct');
});

test('my messages carry the others-read check from the snapshot and from live receipts; cacheOnly shows it without a request or a write', async t => {
  const r = await rig(t);
  r.cloud.state.readers = true;
  r.cloud.state.othersRead = [{ thread_key: 'main', read_seq: '110' }];
  const owner = window();
  const live = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(readUpTo(live), 110);
  assert.equal(live.supportsMessageReaders, undefined, 'the readers list itself stays on the desktop');
  const older = ok(await r.reads.getGroup(r.cloud.room, { beforeSequence: 21, limit: 10 }, owner.authority));
  assert.equal(readUpTo(older), 20);
  const outside = older.messages[4]!.id;
  const withSource = ok(await r.reads.getGroup(r.cloud.room, { sourceMessageIds: [outside] }, owner.authority));
  assert.deepEqual(withSource.messageUpdates!.map(view => [view.id, view.readByOthers]), [[outside, true]], 'a message outside the page is checked as well');

  const quiet = { calls: r.cloud.calls.length, writes: r.db.changes() };
  assert.equal(readUpTo(ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority))), 110);
  await r.following();
  r.changed.length = 0;
  r.cloud.receipt('120', { scope: `conversation:${r.cloud.room}` });
  r.cloud.receipt('120', {}, randomUUID());
  r.cloud.receipt('120', { kind: 'typing' });
  r.cloud.receipt('115');
  await until('the receipt reaching the change feed', () => r.changed.includes(r.cloud.room));
  const moved = ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
  assert.equal(readUpTo(moved), 115, 'only an actor receipt for a followed room moves the check');
  assert.deepEqual({ calls: r.cloud.calls.length, writes: r.db.changes() }, quiet, 'a receipt and cacheOnly never read or write');

  const snapshots = r.cloud.snapshots();
  assert.equal(readUpTo(ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority))), 115, 'a live read keeps the received check');
  assert.equal(r.cloud.snapshots(), snapshots, 'a fresh check needs no snapshot');
  r.cloud.state.othersRead = [{ thread_key: 'main', read_seq: '120' }];
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 30_000 });
  try {
    assert.equal(readUpTo(ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority))), 120,
      'messages still unread after a while read the snapshot again, so a lost receipt is made up for');
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(r.cloud.snapshots(), snapshots + 1);
});

test('through the formal document proxy the writer gets updates and checks, a read-only sidebar only the checks; a hold drops receipts and late reads', async t => {
  const r = await rig(t);
  r.cloud.state.readers = true;
  r.cloud.state.othersRead = [{ thread_key: 'main', read_seq: '110' }];
  const grants = documentGrants(r.dir, () => r.entry);
  t.after(grants.close);
  const get = bindHostBotGroupGet(r.reads, grants.capture);
  const writer = grants.open();
  const live = await get(writer.ctx, writer.scope, [r.cloud.room, {}]);
  assert.equal(readUpTo(ok(live)), 110);
  assert.deepEqual(ok(live).messageUpdates, []);
  const older = ok(await get(writer.ctx, writer.scope, [r.cloud.room, { beforeSequence: 21, limit: 10 }]));
  const outside = older.messages[0]!.id;
  const fromWriter = ok(await get(writer.ctx, writer.scope, [r.cloud.room, { sourceMessageIds: [outside] }]));
  assert.deepEqual(fromWriter.messageUpdates!.map(view => [view.id, view.readByOthers]), [[outside, true]]);

  const sidebar = grants.open({ writable: false });
  const writes = r.db.changes();
  const shown = ok(await get(sidebar.ctx, sidebar.scope, [r.cloud.room, { sourceMessageIds: [outside] }]));
  assert.deepEqual([shown.historyRevision, shown.messageUpdates], [undefined, undefined], 'a read-only window reads the server, never the history');
  assert.equal(readUpTo(shown), 110, 'the check itself needs no history');
  const calls = r.cloud.calls.length;
  assert.equal(readUpTo(ok(await get(sidebar.ctx, sidebar.scope, [r.cloud.room, { cacheOnly: true }]))), 110);
  assert.equal(r.cloud.calls.length, calls, 'cacheOnly in the sidebar never reaches the server');
  assert.equal(r.db.changes(), writes, 'the sidebar never writes');
  assert.ok(sidebar.state.replies.every(check => check()));
  const other = grants.open({ document: 'document-2' });
  await assert.rejects(get(other.ctx, other.scope, [r.cloud.room, { sourceMessageIds: [outside] }]), /Original document authorization required/);

  await r.following();
  r.hold(true);
  const held = ok(await get(writer.ctx, writer.scope, [r.cloud.room, { sourceMessageIds: [outside] }]));
  assert.deepEqual([held.historyRevision, held.messageUpdates, readUpTo(held)], [undefined, undefined, 110], 'a held read checks from the server alone');
  r.changed.length = 0;
  r.cloud.receipt('118');
  // real-wait: a dropped receipt emits nothing, so allow twice the change coalescing window before checking
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(!r.changed.includes(r.cloud.room), 'a receipt during a hold moves nothing, even for a page read during the hold');
  r.hold(false);
  assert.equal(readUpTo(ok(await get(writer.ctx, writer.scope, [r.cloud.room, { cacheOnly: true }]))), 110, 'a receipt during a hold is dropped');

  const gate = r.cloud.gateChanges();
  const reading = get(writer.ctx, writer.scope, [r.cloud.room, { sourceMessageIds: [outside] }]);
  await gate.arrived;
  r.hold(true);
  gate.release();
  assert.equal(failure(await reading), 'HOST_NOT_READY', 'a read whose catch-up outlives the hold never answers with old updates');
  r.hold(false);
});

function threadRoom(r: Awaited<ReturnType<typeof rig>>) {
  const busy = r.cloud.thread(100, Array.from({ length: 20 }, (_, index) => 101 + index));
  const { root, replies } = r.cloud.thread(5, [6, 7, 8]);
  const share = r.cloud.share(124, replies[1]!);
  const view = (group: BotGroupDetail, id: string) => group.messages.find(row => row.id === id)!;
  const preview = (group: BotGroupDetail, rootId = root.id) => view(group, rootId).threadPreview?.replies.map(row => row.text);
  return { busy, root, replies, share, view, preview };
}

const pause = async () => {
  // real-wait: a dropped background result emits nothing, so allow twice the change coalescing window before checking
  await new Promise(resolve => setTimeout(resolve, 300));
};

test('thread previews and share cards fill in the background, refresh the room, and follow new, edited and recalled replies', async t => {
  const r = await rig(t);
  const room = threadRoom(r);
  const owner = window();
  const read = async (options = {}) => ok(await r.reads.getGroup(r.cloud.room, options, owner.authority));
  const first = await read();
  assert.equal(room.preview(first), undefined, 'replies outside the snapshot are fetched in the background');
  assert.equal(room.view(first, room.share.id).threadShare?.status, 'loading');
  assert.equal(typeof first.threadShareVersion, 'number');
  await until('the background fill refreshing the room', () => r.changed.includes(r.cloud.room));
  const filled = await read();
  assert.deepEqual(room.preview(filled), ['reply 7', 'reply 8'], 'the newest replies, oldest first');
  assert.deepEqual(room.view(filled, room.root.id).threadPreview!.responders!.map(row => row.id), [room.replies[2]!.id]);
  assert.deepEqual([room.view(filled, room.share.id).threadShare?.status, room.view(filled, room.share.id).threadShare?.content], ['available', 'reply 7']);
  assert.ok(r.cloud.calls.includes(`/conversations/${r.cloud.room}/messages/${room.replies[1]!.id}`));
  const pages = r.cloud.threadPages();
  await read();
  assert.equal(r.cloud.threadPages(), pages, 'a filled preview is served from memory');

  await r.following();
  const edited = { ...room.replies[2]!, content: [{ type: 'text', text: 'edited 8' }], revision: 2 };
  r.cloud.state.messages = r.cloud.state.messages.map(row => row.id === edited.id ? edited : row);
  r.cloud.roomEvent([{ type: 'message.updated', entityId: edited.id, data: { message: edited } }]);
  await until('the edited reply in the preview', async () => room.preview(await read())?.at(-1) === 'edited 8');
  assert.ok((await read()).threadShareVersion! > filled.threadShareVersion!, 'an edit moves the share version');

  const recalled = { ...room.replies[1]!, deleted: true, content: [], revision: 2 };
  r.cloud.state.messages = r.cloud.state.messages.map(row => row.id === recalled.id ? recalled : row);
  r.cloud.roomEvent([{ type: 'message.deleted', entityId: recalled.id, data: { message: recalled } }]);
  await until('the recalled reply leaving the preview and the share card', async () => {
    const group = await read();
    return room.preview(group)?.join() === 'reply 6,edited 8' && room.view(group, room.share.id).threadShare?.status === 'unavailable';
  });

  const added = r.cloud.reply(room.root, 125);
  r.cloud.roomEvent([{ type: 'message.created', entityId: added.id, data: { message: added } }]);
  await until('the new reply in the preview', async () => room.preview(await read())?.join() === 'edited 8,reply 125');

  const shareId = randomUUID();
  const outside = { shownShares: [{ id: shareId, messageId: room.replies[0]!.id, threadRootId: room.root.id, sharerId: r.self }] };
  await until('the share card shown from an older page', async () => (await read(outside)).threadShareUpdates?.[shareId]?.status === 'available');
  const updated = (await read(outside)).threadShareUpdates![shareId]!;
  assert.deepEqual([updated.content, updated.sharedByAuthor], ['reply 6', false]);
});

test('a background thread page landing after a hold or its release, a departure, a reconnect or an account switch is dropped and never refreshes or overwrites the next session', async t => {
  const r = await rig(t);
  const room = threadRoom(r);
  const owner = window();
  const read = async () => ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  await read();
  await r.following();
  const target = room.replies[2]!;
  const late = async (label: string, interrupt: () => Promise<void> | void) => {
    const gate = r.cloud.gateRoute(route => route.includes(`threadRootId=${room.root.id}`), `the ${label} thread page reaching the server`);
    let reached = false;
    void gate.arrived.then(() => { reached = true; }, () => {});
    target.content = [{ type: 'text', text: `before ${label}` }];
    target.revision += 1;
    r.cloud.roomEvent([{ type: 'message.updated', entityId: target.id, data: { message: { ...target } } }]);
    await until(`the ${label} thread page in flight`, async () => { await read(); return reached; });
    target.content = [{ type: 'text', text: `after ${label}` }];
    await interrupt();
    await pause();
    r.changed.length = 0;
    gate.release();
    await pause();
    assert.ok(!r.changed.includes(r.cloud.room), `a thread page that outlives the ${label} never refreshes the room`);
    await until(`the preview read again after the ${label}`, async () => room.preview(await read())?.at(-1) === `after ${label}`);
  };

  await late('hold', () => { r.hold(true); });
  await late('unhold', () => { r.hold(false); });
  await late('departure seen only by a read', async () => {
    r.cloud.state.selfState = 'left';
    r.cloud.logEvent([{ type: 'membership.changed', entityId: r.self, data: { actorId: r.self, state: 'left' } }]);
    ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
    assert.equal(r.db.rows().length, 0, 'the read found the account has left');
    r.cloud.state.selfState = 'joined';
  });
  await r.following();
  await late('reconnect', async () => {
    const before = r.cloud.subscribed.length;
    r.cloud.dropSockets();
    await until('the reconnected subscription', () => r.cloud.subscribed.length > before);
  });
  await late('departure', async () => {
    r.cloud.push(`actor:${r.self}`, 3, [{ type: 'membership.changed', entityId: r.cloud.room, data: { actorId: r.self, action: 'removed' } }]);
    await until('the departure', async () => failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)) === 'NOT_FOUND');
  });
  await r.following();
  await late('account switch', async () => {
    await openOtherOwner(t);
  });
});

test('through the formal document proxy a read-only sidebar shows the same previews without writing; another document is refused and cacheOnly stays offline', async t => {
  const r = await rig(t);
  const room = threadRoom(r);
  const grants = documentGrants(r.dir, () => r.entry);
  t.after(grants.close);
  const get = bindHostBotGroupGet(r.reads, grants.capture);
  const sidebar = grants.open({ writable: false });
  const writes = r.db.changes();
  const read = async (caller: ReturnType<typeof grants.open>, options = {}) => ok(await get(caller.ctx, caller.scope, [r.cloud.room, options]));
  await read(sidebar);
  await until('the sidebar preview', async () => room.preview(await read(sidebar))?.join() === 'reply 7,reply 8');
  const shareId = randomUUID();
  const outside = { shownShares: [{ id: shareId, messageId: room.replies[0]!.id, threadRootId: room.root.id }] };
  await until('the sidebar share update', async () => (await read(sidebar, outside)).threadShareUpdates?.[shareId]?.status === 'available');
  assert.equal(r.db.changes(), writes, 'a read-only window and its background pages never write');
  assert.ok(sidebar.state.replies.every(check => check()));
  const other = grants.open({ document: 'document-2' });
  await assert.rejects(get(other.ctx, other.scope, [r.cloud.room, outside]), /Original document authorization required/);

  const writer = grants.open();
  const pages = r.cloud.threadPages();
  const written = await read(writer);
  assert.deepEqual(room.preview(written), ['reply 7', 'reply 8'], 'the original document shares the filled previews');
  assert.equal(r.cloud.threadPages(), pages);
  r.flush();
  const calls = r.cloud.calls.length;
  const cached = await read(sidebar, { cacheOnly: true });
  assert.equal(r.cloud.calls.length, calls, 'cacheOnly never reaches the server');
  assert.equal(room.view(cached, room.share.id).threadShare?.status, 'loading', 'the offline page shows only what the snapshot holds');
  assert.equal(room.view(cached, room.share.id).threadShare?.version, written.threadShareVersion, 'with the live projection version');
  assert.ok(cached.messages.every(row => row.threadPreview === undefined), 'nor any preview');
});

test('a reaction change moves only that message\'s revision; a reconnect, a hold, a departure and an account switch start fresh revisions', async t => {
  const r = await rig(t);
  const owner = window();
  const read = async () => ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  const first = await read();
  assert.equal(typeof first.reactionRevision, 'number');
  assert.deepEqual(first.reactionRevisions, {});
  await r.following();
  r.changed.length = 0;
  const [target, other] = [r.cloud.state.messages.at(-1)!, r.cloud.state.messages.at(-2)!];
  const react = (id: string) => r.cloud.roomEvent([{ type: 'reaction.changed', entityId: id, data: { messageId: id } }]);
  react(target.id);
  react(target.id);
  await until('the reaction reaching the read', async () => (await read()).reactionRevisions?.[target.id] === 2);
  const moved = await read();
  assert.deepEqual([moved.reactionRevision, moved.reactionRevisions], [first.reactionRevision, { [target.id]: 2 }], 'only the reacted message moves');
  await until('the reaction refreshing the room', () => r.changed.includes(r.cloud.room));

  let previous = moved.reactionRevision!;
  const fresh = async (label: string) => {
    const value = await read();
    assert.ok(value.reactionRevision! > previous, `${label} starts a new room revision`);
    assert.deepEqual(value.reactionRevisions, {}, `${label} drops the message revisions`);
    previous = value.reactionRevision!;
  };
  const roomSubscriptions = () => r.cloud.subscribed.filter(row => row.scope === `conversation:${r.cloud.room}`).length;
  const before = roomSubscriptions();
  r.cloud.dropSockets();
  await until('the reconnected room subscription', () => roomSubscriptions() > before);
  await fresh('a reconnect');

  react(other.id);
  await until('the next reaction', async () => (await read()).reactionRevisions?.[other.id] === 1);
  r.hold(true);
  await fresh('a hold');
  r.hold(false);

  await read();
  r.cloud.push(`actor:${r.self}`, 3, [{ type: 'membership.changed', entityId: r.cloud.room, data: { actorId: r.self, action: 'removed' } }]);
  await until('the departure', async () => failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)) === 'NOT_FOUND');
  await fresh('a departure');
  r.cloud.state.selfState = 'left';
  r.cloud.logEvent([{ type: 'membership.changed', entityId: r.self, data: { actorId: r.self, state: 'left' } }]);
  ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(r.db.rows().length, 0, 'the read found the account has left');
  r.cloud.state.selfState = 'joined';
  await fresh('a departure seen only by a read');

  await openOtherOwner(t);
  await fresh('an account switch');
});

function historyRoom(r: Awaited<ReturnType<typeof rig>>) {
  const { cloud } = r;
  cloud.state.messages = Array.from({ length: 450 }, (_, index) => cloud.message(index + 1));
  cloud.state.cursor = 450;
  cloud.state.readSeq = '450';
  const old = cloud.thread(40, [41, 42, 43]);
  const recent = cloud.thread(300, [301, 302]);
  const indexFile = (namespace = 'host-chat-thread-index') =>
    path.join(ownerScopedUserDataPath(namespace, digest(`${cloud.endpoint}\0${r.self}`)), `${digest(cloud.room)}.json`);
  const saved = () => fs.existsSync(indexFile()) ? JSON.parse(fs.readFileSync(indexFile(), 'utf8')) as {
    historyRevision?: string; cursor: string; backfillComplete: boolean; deletedRootIds?: string[];
    entries: Record<string, { summary: { replyCount: number; lastReply: { text: string } | null } }>;
  } : null;
  const roots = (group: BotGroupDetail) => group.threads?.map(row => row.rootId);
  const thread = (group: BotGroupDetail, rootId: string) => group.threads?.find(row => row.rootId === rootId);
  const brief = (group: BotGroupDetail) => group.threads?.map(row => [row.rootId, row.replyCount, row.lastReply?.text, row.rootText]);
  const backfill = (route: string) => route.startsWith(`/conversations/${cloud.room}/messages?limit=100&before=`);
  return { old, recent, indexFile, saved, roots, thread, brief, backfill, listed: [recent.root.id, old.root.id] };
}

test('an old server fills the historical thread list in the background; a failed page waits out its cooldown, a restart lists the saved index at once and a new history revision rebuilds it', async t => {
  const r = await rig(t);
  const room = historyRoom(r);
  const owner = window();
  const read = async (options = {}) => ok(await r.reads.getGroup(r.cloud.room, { includeHistoricalThreads: true, ...options }, owner.authority));
  const plain = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.deepEqual([plain.threads, plain.threadsSyncing, plain.threadsReady, r.cloud.olderMainPages()], [[], undefined, undefined, 0],
    'without the historical list only known threads are listed, never ready while older pages are unscanned, and nothing is scanned');

  r.changed.length = 0;
  r.cloud.state.failPage = room.backfill;
  const syncing = await read();
  assert.deepEqual([syncing.threads, syncing.threadsSyncing, syncing.threadsReady], [[], true, undefined]);
  await until('the failed page refreshing the room', () => r.changed.includes(r.cloud.room));
  const failed = await read();
  assert.deepEqual([failed.threads, failed.threadsSyncing, failed.threadsReady, r.cloud.olderMainPages()], [[], undefined, undefined, 1],
    'a failed page stops syncing and is not asked again inside its cooldown');

  r.skip(61_000);
  let ready!: BotGroupDetail;
  await until('the historical list after the cooldown', async () => (ready = await read()).threadsReady === true);
  assert.deepEqual(room.roots(ready), room.listed, 'the newest reply first');
  assert.deepEqual([room.thread(ready, room.old.root.id)!.replyCount, room.thread(ready, room.old.root.id)!.lastReply?.text], [3, 'reply 43']);
  assert.equal(ready.threadsSyncing, undefined);
  const pages = { older: r.cloud.olderMainPages(), threads: r.cloud.threadPages() };
  assert.equal(pages.older, 5, 'four older pages after the failed one, never more');
  await until('the finished index on disk', () => room.saved()?.entries[room.old.root.id]?.summary.lastReply?.text === 'reply 43');
  const index = room.saved()!;
  assert.deepEqual([index.historyRevision, index.cursor, index.backfillComplete, Object.keys(index.entries).sort()],
    [ready.historyRevision, '450', true, [...room.listed].sort()]);
  assert.equal(fs.existsSync(path.dirname(room.indexFile('chat-thread-index'))), false, 'the desktop thread index is never written');

  r.restart();
  const restarted = await read();
  assert.deepEqual(room.brief(restarted), room.brief(ready), 'a restart lists the saved threads at once');
  assert.deepEqual([restarted.threadsReady, restarted.threadsSyncing], [true, undefined]);
  assert.deepEqual({ older: r.cloud.olderMainPages(), threads: r.cloud.threadPages() }, pages, 'from the index, without scanning or fetching again');

  r.restart(() => r.db.clearHistory());
  const rebuilt = await read();
  assert.notEqual(rebuilt.historyRevision, ready.historyRevision);
  assert.deepEqual([rebuilt.threads, rebuilt.threadsSyncing, rebuilt.threadsReady], [[], true, undefined], 'a new history revision drops the old index and scans again');
  await until('the rebuilt list', async () => (await read()).threadsReady === true);
  assert.equal(r.cloud.olderMainPages(), pages.older + 4);
  await until('the rebuilt index on disk', () => room.saved()?.historyRevision === rebuilt.historyRevision && room.saved()!.backfillComplete);
});

test('a background history page landing after a hold, a reconnect, a departure or an account switch is dropped: no refresh, no index, and the next read scans again', async t => {
  const r = await rig(t);
  const room = historyRoom(r);
  const owner = window();
  const read = async () => ok(await r.reads.getGroup(r.cloud.room, { includeHistoricalThreads: true }, owner.authority));
  let scans = 0;
  const late = async (label: string, interrupt: () => Promise<void> | void) => {
    const gate = r.cloud.gateRoute(room.backfill, `the history page before the ${label} reaching the server`);
    const syncing = await read();
    assert.deepEqual([syncing.threads, syncing.threadsSyncing], [[], true], `a new scan before the ${label}, with nothing from an earlier late page`);
    await gate.arrived;
    assert.equal(r.cloud.olderMainPages(), ++scans, `exactly one new scan before the ${label}`);
    const file = room.indexFile();
    await interrupt();
    await pause();
    r.changed.length = 0;
    gate.release();
    await pause();
    assert.ok(!r.changed.includes(r.cloud.room), `a history page that outlives the ${label} never refreshes the room`);
    assert.equal(fs.existsSync(file), false, `nor writes the thread index after the ${label}`);
  };

  await late('hold', () => { r.hold(true); });
  const held = await read();
  assert.deepEqual([held.threads, held.threadsSyncing, held.historyRevision, r.cloud.olderMainPages()], [[], undefined, undefined, scans],
    'a held read lists known threads only and starts no scan');
  r.hold(false);
  await late('departure seen only by a read', async () => {
    r.cloud.state.selfState = 'left';
    r.cloud.logEvent([{ type: 'membership.changed', entityId: r.self, data: { actorId: r.self, state: 'left' } }]);
    ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
    assert.equal(r.db.rows().length, 0, 'the read found the account has left');
    r.cloud.state.selfState = 'joined';
  });
  const sidebar = window({ open: true, writable: false });
  await late('departure seen only by a read-only window', async () => {
    r.cloud.state.selfState = 'left';
    ok(await r.reads.getGroup(r.cloud.room, {}, sidebar.authority));
    r.cloud.state.selfState = 'joined';
  });
  await late('reconnect', async () => {
    await r.following();
    const before = r.cloud.subscribed.length;
    r.cloud.dropSockets();
    await until('the reconnected subscription', () => r.cloud.subscribed.length > before);
  });
  await late('departure', async () => {
    r.cloud.push(`actor:${r.self}`, 3, [{ type: 'membership.changed', entityId: r.cloud.room, data: { actorId: r.self, action: 'removed' } }]);
    await until('the departure', async () => failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)) === 'NOT_FOUND');
  });
  r.hold(true);
  await read();
  r.hold(false);
  await until('a full scan after the interruptions and a hold', async () => (await read()).threadsReady === true);
  await until('the index saved again after the hold', () => room.saved()?.backfillComplete === true);
  await r.following();
  r.cloud.push(`actor:${r.self}`, 4, [{ type: 'membership.changed', entityId: r.cloud.room, data: { actorId: r.self, action: 'removed' } }]);
  await until('the departure forgetting the saved index', () => !fs.existsSync(room.indexFile()));
  scans = r.cloud.olderMainPages();
  await late('account switch', async () => {
    await openOtherOwner(t);
  });
  assert.equal(fs.existsSync(path.dirname(room.indexFile())), false, 'the next account never gets the late index either');
});

test('through the formal document proxy a read-only sidebar never scans or writes, another document is refused, and cacheOnly shows the saved list offline', async t => {
  const r = await rig(t);
  const room = historyRoom(r);
  const grants = documentGrants(r.dir, () => r.entry);
  t.after(grants.close);
  const get = bindHostBotGroupGet(r.reads, grants.capture);
  const read = async (caller: ReturnType<typeof grants.open>, options = {}) =>
    ok(await get(caller.ctx, caller.scope, [r.cloud.room, { includeHistoricalThreads: true, ...options }]));
  const sidebar = grants.open({ writable: false });
  const writes = r.db.changes();
  const shown = await read(sidebar);
  assert.deepEqual([shown.threads, shown.threadsSyncing, shown.historyRevision], [[], undefined, undefined]);
  await pause();
  assert.deepEqual([r.cloud.olderMainPages(), r.db.changes(), fs.existsSync(path.dirname(room.indexFile()))], [0, writes, false],
    'a read-only window never scans older pages or writes');
  assert.ok(sidebar.state.replies.every(check => check()));
  const other = grants.open({ document: 'document-2' });
  await assert.rejects(get(other.ctx, other.scope, [r.cloud.room, { includeHistoricalThreads: true }]), /Original document authorization required/);

  const writer = grants.open();
  let listed!: BotGroupDetail;
  await until('the writer list', async () => (listed = await read(writer)).threadsReady === true);
  assert.deepEqual(room.roots(listed), room.listed);
  const pages = r.cloud.olderMainPages();
  const shared = await read(sidebar);
  assert.deepEqual(room.brief(shared), room.brief(listed), 'the sidebar shows what the original document scanned');
  assert.equal(r.cloud.olderMainPages(), pages);
  await until('the index on disk', () => room.saved()?.backfillComplete === true);
  r.flush();
  const quiet = { calls: r.cloud.calls.length, writes: r.db.changes() };
  const cached = await read(sidebar, { cacheOnly: true });
  assert.deepEqual([room.brief(cached), cached.threadsReady], [room.brief(listed), true], 'cacheOnly shows the saved list');
  assert.deepEqual({ calls: r.cloud.calls.length, writes: r.db.changes() }, quiet, 'cacheOnly never reaches the server or writes');
});

test('a direct conversation never lists threads, scans older pages or writes a thread index, even when asked for history', async t => {
  const r = await rig(t, { kind: 'direct' });
  const room = historyRoom(r);
  const owner = window();
  const direct = ok(await r.reads.getGroup(r.cloud.room, { conversationKind: 'direct', includeHistoricalThreads: true }, owner.authority));
  assert.deepEqual([direct.threads, direct.threadsSyncing, direct.threadsReady, direct.supportsGroupThreadIndex], [undefined, undefined, undefined, undefined]);
  await pause();
  assert.deepEqual([r.cloud.olderMainPages(), fs.existsSync(path.dirname(room.indexFile()))], [0, false]);
});

test('a server with its own thread index lists only known threads and never scans', async t => {
  const r = await rig(t);
  r.cloud.state.threadIndex = true;
  const room = threadRoom(r);
  const owner = window();
  const indexed = ok(await r.reads.getGroup(r.cloud.room, { includeHistoricalThreads: true }, owner.authority));
  assert.equal(indexed.supportsGroupThreadIndex, true);
  assert.deepEqual(indexed.threads?.map(row => [row.rootId, row.replyCount, row.unread.count]), [[room.busy.root.id, 20, 20], [room.root.id, 3, 0]],
    'the busy unread thread first, the older one from the page');
  assert.deepEqual([indexed.threadsSyncing, indexed.threadsReady], [undefined, undefined], 'the renderer takes the full list from the server index');
  await pause();
  assert.equal(r.cloud.olderMainPages(), 0);
});

test('an empty short room is an empty, ready list at once, and an older page is never ready', async t => {
  const empty = await rig(t);
  const owner = window();
  empty.cloud.state.messages = Array.from({ length: 30 }, (_, index) => empty.cloud.message(index + 1));
  empty.cloud.state.cursor = 30;
  const plain = ok(await empty.reads.getGroup(empty.cloud.room, { includeHistoricalThreads: true }, owner.authority));
  assert.deepEqual([plain.threads, plain.threadsSyncing, plain.threadsReady], [[], undefined, true], 'a short room with no thread is an empty, ready list');
  const older = ok(await empty.reads.getGroup(empty.cloud.room, { includeHistoricalThreads: true, beforeSequence: 10, limit: 5 }, owner.authority));
  assert.deepEqual([older.threads, older.threadsReady], [[], undefined], 'an older page is never ready');
  assert.equal(empty.cloud.olderMainPages(), 0);
});

test('an edit or a recall reaches the saved thread index: the edited reply is fetched again and a recalled root leaves the list, also after a restart', async t => {
  const r = await rig(t);
  const room = historyRoom(r);
  const owner = window();
  const read = async () => ok(await r.reads.getGroup(r.cloud.room, { includeHistoricalThreads: true }, owner.authority));
  await until('the historical list', async () => (await read()).threadsReady === true);
  await r.following();
  const reply = room.recent.replies[1]!;
  const edited = { ...reply, content: [{ type: 'text', text: 'edited 302' }], revision: 2 };
  r.cloud.state.messages = r.cloud.state.messages.map(row => row.id === edited.id ? edited : row);
  r.cloud.roomEvent([{ type: 'message.updated', entityId: edited.id, data: { message: edited } }]);
  await until('the edited reply in the list', async () => room.thread(await read(), room.recent.root.id)?.lastReply?.text === 'edited 302');

  const recalled = { ...room.old.root, deleted: true, content: [], revision: 2 };
  r.cloud.state.messages = r.cloud.state.messages.map(row => row.id === recalled.id ? recalled : row);
  r.cloud.roomEvent([{ type: 'message.deleted', entityId: recalled.id, data: { message: recalled } }]);
  await until('the recalled root leaving the list', async () => {
    const group = await read();
    return group.threadsReady === true && room.roots(group)?.join() === room.recent.root.id;
  });
  await until('the index on disk following both', () => {
    const index = room.saved();
    return !!index && !(room.old.root.id in index.entries) && index.entries[room.recent.root.id]?.summary.lastReply?.text === 'edited 302';
  });
  assert.ok(room.saved()!.deletedRootIds?.includes(room.old.root.id));
  r.restart();
  const restarted = await read();
  assert.deepEqual(room.roots(restarted), [room.recent.root.id]);
  assert.equal(room.thread(restarted, room.recent.root.id)?.lastReply?.text, 'edited 302');
});

test('a departure arriving after a reconnect forgets the saved thread index even though the live holder retired', async t => {
  const r = await rig(t);
  r.cloud.state.messages = Array.from({ length: 30 }, (_, index) => r.cloud.message(index + 1));
  r.cloud.state.cursor = 30;
  r.cloud.state.readSeq = '30';
  const root = r.cloud.thread(5, [6, 7, 8]);
  const indexFile = path.join(ownerScopedUserDataPath('host-chat-thread-index', digest(`${r.cloud.endpoint}\0${r.self}`)), `${digest(r.cloud.room)}.json`);
  const owner = window();
  ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  await until('the saved thread index', () => fs.existsSync(indexFile));
  assert.equal(JSON.parse(fs.readFileSync(indexFile, 'utf8')).entries[root.root.id].summary.replyCount, 3);
  await r.following();
  const before = r.cloud.subscribed.filter(row => row.scope === `conversation:${r.cloud.room}`).length;
  r.cloud.dropSockets();
  await until('the reconnected subscription', () => r.cloud.subscribed.filter(row => row.scope === `conversation:${r.cloud.room}`).length > before);
  r.cloud.push(`actor:${r.self}`, 3, [{ type: 'membership.changed', entityId: r.cloud.room, data: { actorId: r.self, state: 'left' } }]);
  await until('the departure', async () => failure(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority)) === 'NOT_FOUND');
  await until('the saved thread index removed', () => !fs.existsSync(indexFile));
});

function groupReader(r: Awaited<ReturnType<typeof rig>>) {
  const controller = new AbortController();
  const identity = buildCloudChatIdentity(
    { actor: { id: r.self, kind: 'human', name: 'Chris' }, deviceId: 'device-1', capabilities: { conversationListStateVersion: 1, ...(r.cloud.state.readers ? { messageReaders: 1 } : {}) } } as never,
    [{ id: r.self, externalId: 'owner-a', kind: 'human', name: 'Chris', disabled: false, avatar: null, homeDeviceId: null }],
  );
  const cloudRooms = createCloudChatRoomsCore({
    request: (route, _signal, method, body) => r.cloud.request(route, method, body) as never,
    shares: {
      createChatInviteShare: async () => { throw new Error('UNUSED'); },
      resolveChatInviteShare: async () => { throw new Error('UNUSED'); },
      notifyChatInviteRevoked: async () => {},
      chatInviteShareBase: () => 'https://share.invalid',
    },
    ossBaseUrl: () => undefined,
    token: () => 'token',
    outboundFetch: () => Promise.reject(new Error('UNUSED')),
    readLocalProfiles: async () => [],
    personalList: () => createConversationListState(),
    onChanged: groupId => { r.entry.emitChanged(groupId); },
    onReadStateChanged: (groupId, body, reply, shouldPublish, options) => r.entry.noteReadState(groupId, body, reply, shouldPublish, options),
  });
  return (latest: BotGroupDetail['messages'][number]) => cloudRooms.manage({
    authority: {
      principal: 'owner-a',
      requestId: randomUUID(),
      receiptLifetime: controller.signal,
      assertReadable() {},
      assertWritable() {},
      assertDeliveryCurrent() {},
    },
    revision: 'rev-1',
    signal: controller.signal,
    document: 'doc-1',
    identity,
    canFinalize: () => true,
    onDispatch: () => () => {},
  }, { groupId: r.cloud.room, action: { type: 'read', messageId: latest.id, readSeq: latest.serverSequence } });
}

async function unreadRoom(t: TestContext) {
  const r = await rig(t);
  for (const row of r.cloud.state.messages.slice(100)) {
    row.authorId = r.cloud.peerId;
    row.author = { kind: 'human', name: 'Dana' };
  }
  const { authority } = window();
  const get = (cacheOnly = false) => r.reads.getGroup(r.cloud.room, { cacheOnly }, authority);
  const initial = ok(await get());
  assert.deepEqual([initial.readSequence, initial.serverUnread?.count], ['100', 20]);
  r.flush();
  const posts = () => r.cloud.calls.filter(route => route === `/conversations/${r.cloud.room}/read`).length;
  const position = async (cacheOnly = true) => {
    const page = ok(await get(cacheOnly));
    return [page.readSequence, page.serverUnread?.count];
  };
  return { r, get, initial, posts, position, reportRead: groupReader(r) };
}

for (const covered of [false, true]) {
  test(`cold start with only the display page advances a confirmed read after a failed detail (covered=${covered})`, async t => {
    const { r, get, posts, position, reportRead } = await unreadRoom(t);
    r.restart();
    const latest = ok(await get(true)).messages.at(-1)!;
    assert.equal(latest.serverSequence, '120');
    r.cloud.state.failMe = true;
    assert.equal(failure(await get()), 'SERVICE_ERROR');
    if (covered) r.cloud.state.readSeq = '120';
    const changed = r.changed.length;
    assert.deepEqual(await reportRead(latest), { ok: true });
    assert.equal(posts(), covered ? 0 : 1);
    assert.equal(r.cloud.state.readSeq, '120');
    assert.deepEqual(await position(), ['120', 0]);
    assert.equal(r.changed.length, changed + 1);
    assert.equal(JSON.parse(r.db.rows()[0]!.state).snapshot.reads[0].read_seq, '120');
    assert.deepEqual(await position(false), ['120', 0]);
    assert.deepEqual(await position(), ['120', 0]);
  });
}

test('group read cache warnings are limited to exhausted conflicts and throttled across reports', async t => {
  const { r, initial, reportRead, posts } = await unreadRoom(t);
  const writer = window();
  const read = { readSeq: '110' };
  const closing = r.entry.noteReadState(r.cloud.room, read, read, writer.authority.retainWriter());
  writer.state.open = false;
  await closing;
  const interrupted = r.entry.noteReadState(r.cloud.room, read, read);
  r.hold(true);
  await interrupted;
  r.hold(false);
  assert.deepEqual(r.warnings, []);

  let conflicts = 9;
  r.entry.useHistoryStore((...args) => {
    const local = r.store(...args);
    const other = r.store(...args);
    return {
      read: local.read,
      async write(room, state, delta) {
        if (conflicts > 0) {
          await other.write(room, (await other.read(room))!);
          conflicts--;
        }
        return local.write(room, state, delta);
      },
    };
  });
  const report = () => reportRead(initial.messages.at(-1)!);
  const warning = ['Host group read cache write failed', { code: 'CHAT_CACHE_CONFLICT' }];
  assert.deepEqual(await report(), { ok: true });
  assert.equal(conflicts, 6);
  assert.deepEqual(r.warnings, [warning]);
  assert.deepEqual(await report(), { ok: true });
  assert.equal(conflicts, 3);
  assert.deepEqual(r.warnings, [warning]);
  r.skip(60_000);
  assert.deepEqual(await report(), { ok: true });
  assert.equal(conflicts, 0);
  assert.deepEqual(r.warnings, [warning, warning]);
  assert.equal(JSON.parse(r.db.rows()[0]!.state).snapshot.reads[0].read_seq, '100');
  r.skip(60_000);
  conflicts = 2;
  assert.deepEqual(await report(), { ok: true });
  assert.equal(JSON.parse(r.db.rows()[0]!.state).snapshot.reads[0].read_seq, '120');
  assert.deepEqual(r.warnings, [warning, warning]);
  assert.equal(posts(), 1);
});

test('a remote group read after restart updates the saved main page without discarding later unread messages', async t => {
  const { r, get, posts, position } = await unreadRoom(t);
  r.restart();
  const page = ok(await get(true));
  const resourceRef = { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: page.id };
  const read = (sequence: number) => r.entry.invoke!({ controllerDeviceId: 'phone-1' }, {
    client: { protocolVersion: 1, primitives: [BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE], locale: 'zh-CN' },
    collectionId: resourceRef.collectionId, resourceRef, actionId: 'read',
    input: { messageId: page.messages.find(row => row.sequence === sequence)!.id },
  });
  await read(115);
  assert.equal(posts(), 1);
  assert.deepEqual(await position(), ['115', 5]);
  r.restart();
  assert.deepEqual(await position(), ['115', 5]);
  r.cloud.state.readSeq = '120';
  await read(115);
  assert.equal(posts(), 1);
  assert.deepEqual(await position(), ['120', 0]);
});

for (const reset of ['hold', 'restart', 'immediate restart']) {
  test(`first cached page retains the confirmed read after ${reset} without a live refresh`, async t => {
    const { r, initial, position, reportRead } = await unreadRoom(t);
    assert.deepEqual(await reportRead(initial.messages.at(-1)!), { ok: true });
    if (reset !== 'immediate restart') r.flush();
    if (reset === 'hold') { r.hold(true); r.hold(false); }
    else r.restart();
    const calls = r.cloud.calls.length;
    assert.deepEqual(await position(), ['120', 0]);
    assert.equal(r.cloud.calls.length, calls);
  });
}

test('a pushed read never commits a pending display page after its original writer closes', async t => {
  const r = await rig(t);
  const writer = window();
  ok(await r.reads.getGroup(r.cloud.room, {}, writer.authority));
  writer.state.open = false;
  await r.following();
  r.cloud.push(`actor:${r.self}`, 7, [
    { type: 'read.changed', entityId: r.cloud.room, data: { threadRootId: null, readSeq: '120', following: true, muted: false } },
  ]);
  await until('the pushed read in SQLite', () => JSON.parse(r.db.rows()[0]!.state).snapshot.reads[0].read_seq === '120');
  r.flush();
  assert.equal(fs.existsSync(r.savedFile()), false);
});

async function pushedReadBeforeReply(t: TestContext, seq: number) {
  const { r, initial, position, reportRead } = await unreadRoom(t);
  await r.following();
  const gate = r.cloud.gateRoute(route => route.endsWith('/read'));
  const reporting = reportRead(initial.messages.find(row => row.sequence === seq)!);
  await gate.arrived;
  try {
    r.cloud.state.readSeq = '120';
    r.cloud.push(`actor:${r.self}`, 7, [
      { type: 'read.changed', entityId: r.cloud.room, data: { threadRootId: null, readSeq: '120', following: true, muted: false } },
    ]);
    await until('the pushed read on the cached page', async () => (await position())[0] === '120');
  } finally { gate.release(); }
  assert.deepEqual(await reporting, { ok: true });
  assert.deepEqual(await position(), ['120', 0]);
  return { r, position };
}

test('first cached page keeps a newer pushed read when an older POST finishes last', async t => {
  const { r, position } = await pushedReadBeforeReply(t, 115);
  r.flush();
  r.restart();
  assert.deepEqual(await position(), ['120', 0]);
});

for (const seq of [120, 115]) {
  test(`a pushed read at 120 before the POST reply at ${seq} keeps group details fresh without a snapshot`, async t => {
    const { r, position } = await pushedReadBeforeReply(t, seq);
    const snapshots = r.cloud.snapshots();
    assert.deepEqual(await position(false), ['120', 0]);
    assert.equal(r.cloud.snapshots(), snapshots);
  });
}

test('a pushed read before its POST reply keeps group details available when snapshots fail', async t => {
  const { r, position } = await pushedReadBeforeReply(t, 120);
  r.cloud.state.failSnapshot = true;
  assert.deepEqual(await position(false), ['120', 0]);
});

for (const seq of [120, 115]) {
  test(`unchanged read at ${seq} after hold does not rewrite or notify when SQLite already covers it`, async t => {
    const { r, initial, posts, reportRead } = await unreadRoom(t);
    assert.deepEqual(await reportRead(initial.messages.at(-1)!), { ok: true });
    r.hold(true);
    r.hold(false);
    const before = [r.changed.length, r.db.changes(), posts()];
    const snapshots = r.cloud.snapshots();
    assert.deepEqual(await reportRead(initial.messages.find(row => row.sequence === seq)!), { ok: true });
    assert.deepEqual([r.changed.length, r.db.changes(), posts()], before);
    assert.equal(r.cloud.snapshots(), snapshots + 1);
  });
}

test('marking a group read clears unread and advances readSequence on immediate refresh and reopen before read.changed arrives', async t => {
  const r = await rig(t);
  r.cloud.state.messages = r.cloud.state.messages.map(row => Number(row.seq) > 100
    ? { ...row, authorId: r.cloud.peerId, author: { kind: 'human', name: 'Dana' } }
    : row);
  const owner = window();
  const initial = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(initial.readSequence, '100');
  assert.equal(initial.serverUnread?.count, 20);
  const latest = initial.messages.at(-1)!;
  const managed = await groupReader(r)(latest);
  assert.deepEqual(managed, { ok: true });
  assert.equal(r.cloud.state.readSeq, '120');

  const refreshed = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(refreshed.readSequence, '120');
  assert.equal(refreshed.serverUnread?.count, 0);
  const reopenedCached = ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
  assert.equal(reopenedCached.readSequence, '120');
  assert.equal(reopenedCached.serverUnread?.count, 0);

  const snapshotsBefore = r.cloud.snapshots();
  await r.entry.noteReadState(r.cloud.room, { readSeq: '0', notificationMode: 'mentions' }, { readSeq: '0' });
  ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(r.cloud.snapshots(), snapshotsBefore + 1);
});

test('marking a group read with empty reads advances cacheOnly reopen before refresh and reconciles metadata on refresh', async t => {
  const r = await rig(t);
  r.cloud.state.noMainRead = true;
  r.cloud.state.readSeq = '0';
  r.cloud.state.messages = r.cloud.state.messages.map(row => Number(row.seq) > 100
    ? { ...row, authorId: r.cloud.peerId, author: { kind: 'human', name: 'Dana' } }
    : row);
  const owner = window();
  const initial = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(initial.readSequence, '0');
  assert.equal(initial.serverUnread?.count, 20);
  const latest = initial.messages.at(-1)!;
  const reportRead = groupReader(r);
  const managed = await reportRead(latest);
  assert.deepEqual(managed, { ok: true });
  assert.equal(r.cloud.state.readSeq, '120');

  const reopenedCached = ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
  assert.equal(reopenedCached.readSequence, '120');
  assert.equal(reopenedCached.serverUnread?.count, 0);

  const snapshotsBefore = r.cloud.snapshots();
  r.cloud.state.noMainRead = false;
  const refreshed = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(refreshed.readSequence, '120');
  assert.equal(refreshed.serverUnread?.count, 0);
  assert.equal(r.cloud.snapshots(), snapshotsBefore + 1);
});

test('marking a group read after a hold restores preferences and refreshes without another snapshot', async t => {
  const r = await rig(t);
  r.cloud.state.mainNotificationScope = 'mentions';
  r.cloud.state.messages = r.cloud.state.messages.map(row => Number(row.seq) > 100
    ? { ...row, authorId: r.cloud.peerId, author: { kind: 'human', name: 'Dana' } }
    : row);
  const owner = window();
  const initial = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(initial.readSequence, '100');
  const latest = initial.messages.at(-1)!;
  r.hold(true);
  r.hold(false);
  const changedBefore = r.changed.length;
  const reportRead = groupReader(r);
  const managed = await reportRead(latest);
  assert.deepEqual(managed, { ok: true });
  assert.equal(r.cloud.state.readSeq, '120');
  assert.equal(r.changed.length, changedBefore + 1);
  assert.equal(r.changed.at(-1), r.cloud.room);
  assert.deepEqual(JSON.parse(r.db.rows()[0]!.state).snapshot.reads[0], {
    thread_key: 'main', read_seq: '120', following: true, muted: false, notification_scope: 'mentions',
  });

  const cachedAfterRead = ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
  assert.equal(cachedAfterRead.readSequence, '120');
  assert.equal(cachedAfterRead.serverUnread?.count, 0);
  const snapshots = r.cloud.snapshots();
  r.cloud.state.failSnapshot = true;
  const refreshed = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(refreshed.readSequence, '120');
  assert.equal(refreshed.serverUnread?.count, 0);
  assert.equal(r.cloud.snapshots(), snapshots);
  const reopenedCached = ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
  assert.equal(reopenedCached.readSequence, '120');
  assert.equal(reopenedCached.serverUnread?.count, 0);

  r.cloud.state.failSnapshot = false;
  const readsBeforeRepeat = r.cloud.calls.filter(call => call === `/conversations/${r.cloud.room}/read`).length;
  const changedBeforeRepeat = r.changed.length;
  const repeated = await reportRead(latest);
  assert.deepEqual(repeated, { ok: true });
  assert.equal(r.cloud.calls.filter(call => call === `/conversations/${r.cloud.room}/read`).length, readsBeforeRepeat);
  assert.equal(r.changed.length, changedBeforeRepeat);
});

for (const readers of [true, false]) {
  test(`reporting an already-read message syncs a stale cache after hold without extra POST (readers=${readers})`, async t => {
    const r = await rig(t);
    r.cloud.state.readers = readers;
    r.cloud.state.messages = r.cloud.state.messages.map(row => Number(row.seq) > 100
      ? { ...row, authorId: r.cloud.peerId, author: { kind: 'human', name: 'Dana' } }
      : row);
    const owner = window();
    const initial = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
    assert.equal(initial.readSequence, '100');
    assert.equal(initial.serverUnread?.count, 20);
    const latest = initial.messages.at(-1)!;
    r.hold(true);
    r.hold(false);
    r.cloud.state.readSeq = '120';
    const readsBefore = r.cloud.calls.filter(call => call === `/conversations/${r.cloud.room}/read`).length;
    const changedBefore = r.changed.length;
    const reportRead = groupReader(r);
    const managed = await reportRead(latest);
    assert.deepEqual(managed, { ok: true });
    assert.equal(r.cloud.calls.filter(call => call === `/conversations/${r.cloud.room}/read`).length, readsBefore);
    assert.equal(r.changed.length, changedBefore + 1);
    const cachedAfterRead = ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
    assert.equal(cachedAfterRead.readSequence, '120');
    assert.equal(cachedAfterRead.serverUnread?.count, 0);
    const refreshed = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
    assert.equal(refreshed.readSequence, '120');
    assert.equal(refreshed.serverUnread?.count, 0);
    const reopenedCached = ok(await r.reads.getGroup(r.cloud.room, { cacheOnly: true }, owner.authority));
    assert.equal(reopenedCached.readSequence, '120');
    assert.equal(reopenedCached.serverUnread?.count, 0);
  });
}

test('marking a group read while still held never writes history', async t => {
  const r = await rig(t);
  r.cloud.state.messages = r.cloud.state.messages.map(row => Number(row.seq) > 100
    ? { ...row, authorId: r.cloud.peerId, author: { kind: 'human', name: 'Dana' } }
    : row);
  const owner = window();
  const initial = ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(initial.readSequence, '100');
  r.hold(true);
  const changesWhileHeld = r.db.changes();
  const changedBefore = r.changed.length;
  await r.entry.noteReadState(r.cloud.room, { readSeq: '120' }, { readSeq: '120' });
  assert.equal(r.db.changes(), changesWhileHeld);
  assert.equal(r.changed.length, changedBefore + 1);
  r.hold(false);
});

test('non-ordinary read state write after a hold cycle invalidates stale metadata for next refresh', async t => {
  const r = await rig(t);
  const owner = window();
  ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  r.hold(true);
  r.hold(false);
  const snapshotsBefore = r.cloud.snapshots();
  await r.entry.noteReadState(r.cloud.room, { readSeq: '0', notificationMode: 'mentions' }, { readSeq: '0' });
  ok(await r.reads.getGroup(r.cloud.room, {}, owner.authority));
  assert.equal(r.cloud.snapshots(), snapshotsBefore + 1);
});
