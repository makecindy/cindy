import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ChatOperationReceipts, createChatRoomOperations, type RoomAuthority } from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import { createChatInviteShares } from '../../../../desktop/src/main/maker-ipc/chatInviteSharesCore.js';
import { createChatGroupProjection, type Member, type Message, type Snapshot } from '../../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { ChatResponseError } from '../../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { admitHostProfile } from '../handover-admission.js';
import { createChatServerReadsRuntime, type ChatReadsLease, type ChatReadsSession } from './chatServerReadsRuntime.js';

const ROOM = '00000000-0000-4000-8000-000000000001';
const ROOT = '00000000-0000-4000-8000-000000000002';
const ME = '00000000-0000-4000-8000-0000000000a1';
const ANN = '00000000-0000-4000-8000-0000000000a2';
const BOB = '00000000-0000-4000-8000-0000000000a3';
const M1 = '00000000-0000-4000-8000-0000000000b1';
const R1 = '00000000-0000-4000-8000-0000000000c1';
const R2 = '00000000-0000-4000-8000-0000000000c2';
const actor = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TOKEN = 'T'.repeat(43);
const SHARE = 'S'.repeat(32);
const SHARE_LINK = `http://127.0.0.1/chat-invite/${SHARE}`;

function member(id: string, name: string, kind = 'human', state = 'joined'): Member {
  return { id, kind, name, state, role: 'member' } as unknown as Member;
}

function message(id: string, seq: number, authorId: string, text: string, threadRootId: string | null = ROOT): Message {
  return {
    id, seq: String(seq), authorId, author: { kind: 'human', name: authorId }, threadRootId, origin: 'human', deleted: false,
    createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(), content: [{ type: 'text', text }],
  } as unknown as Message;
}

type Handler = (req: IncomingMessage, body: Record<string, unknown> | undefined) => unknown | Promise<unknown>;

async function setup(t: TestContext, options: { legacy?: boolean } = {}) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'chat-reads-'));
  const profile = join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const source = join(dir, 'source');
  const oldDataDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  await mkdir(profile, { recursive: true });
  await mkdir(source);
  const state = { held: false, owner: 'account', self: ME, member: true, holdGeneration: 0, threadIndex: true, readers: true };
  const occupied = await admitHostProfile(profile, dir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [],
      telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => state.held);
  const production = occupied.admission!;
  const lease: ChatReadsLease = options.legacy ? { assertCurrent: () => production.assertCurrent() } : production;

  const members = [member(ME, 'Me'), member(ANN, 'Ann'), member(BOB, 'Bob', 'human', 'left')];
  const root = message(ROOT, 10, ANN, 'root text', null);
  const replies = [message(R1, 11, BOB, 'first'), message(R2, 14, ANN, 'second')];
  const hits = new Map<string, number>();
  const writes: Array<Record<string, unknown>> = [];
  const shareHits: string[] = [];
  const hooks: Record<string, Handler | undefined> = {};
  let reads: Array<{ thread_key: string; read_seq: string; following?: boolean }> = [{ thread_key: ROOT, read_seq: '11', following: true }];
  let reactorPages: string[][] = [[ANN, BOB]];

  const room = { id: ROOM, kind: 'group', name: 'Room', assistant: undefined as boolean | undefined };
  const routes: Array<[RegExp, Handler]> = [
    [/^GET \/conversations\/00000000-0000-4000-8000-000000000001\/snapshot$/, () => ({ room, members, messages: [], cursor: '0', reads })],
    [/^GET \/conversations\/00000000-0000-4000-8000-000000000001\/members$/, () => members],
    [/^GET \/conversations\/00000000-0000-4000-8000-000000000001\/messages\/00000000-0000-4000-8000-000000000002$/, () => root],
    [/^GET \/conversations\/00000000-0000-4000-8000-000000000001\/messages\?/, () => [...replies].reverse()],
    [/^GET \/conversations\/00000000-0000-4000-8000-000000000001\/threads\?/, () => ({
      threads: [{ replyCount: 2, lastReplySeq: '14', lastReplyAt: replies[1].createdAt, following: true, participated: true,
        unread: { count: 1, mentioned: false, latestSeq: '14' }, root, latestReply: replies[1],
        recentResponders: [{ id: R2, authorId: ANN, authorName: 'stale' }] }],
      hasMore: true, nextBefore: '9',
    })],
    [/^GET \/conversations\/00000000-0000-4000-8000-000000000001\/messages\/00000000-0000-4000-8000-0000000000b1\/reactions\?/, () => (reactorPages.shift() ?? []).map(actor_id => ({ actor_id }))],
    [/^GET \/conversations\/00000000-0000-4000-8000-000000000001\/messages\/00000000-0000-4000-8000-0000000000b1\/readers$/, () => ({
      messageId: M1, eligibleCount: 2, readCount: 1, listed: true, readers: [{ actorId: ANN, readAt: replies[0].createdAt }],
    })],
    [/^POST \/conversations\/00000000-0000-4000-8000-000000000001\/read$/, (_req, body) => { writes.push(body!); return { readSeq: body!.readSeq }; }],
    [/^POST \/invite-links\/preview$/, (_req, body) => (body!.token === TOKEN
      ? { groupId: ROOM, name: 'Room', inviterName: 'Ann', expiresAt: null, reusable: true, joined: false } : { bad: true })],
    [/^POST \/public-addresses\/preview$/, () => ({ groupId: ROOM, name: 'Public', joined: true })],
  ];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const key = `${req.method} ${req.url}`;
    const route = routes.find(([pattern]) => pattern.test(key));
    const name = route ? route[0].source : key;
    hits.set(name, (hits.get(name) ?? 0) + 1);
    const hook = Object.entries(hooks).find(([pattern]) => new RegExp(pattern).test(key))?.[1];
    try {
      const hooked = hook ? await hook(req, body) : undefined;
      if (hooked && typeof hooked === 'object' && 'status' in hooked) return send(res, (hooked as { status: number }).status, hooked);
      if (!route) return send(res, 404, { error: { code: 'NOT_FOUND' } });
      return send(res, 200, await route[1](req, body));
    } catch { return send(res, 500, {}); }
  });
  function send(res: ServerResponse, status: number, value: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const shareState = { realm: 'global', expireOnce: false, refreshes: 0, token: 'access-1' };
  const shareServer = createServer((req, res) => {
    shareHits.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`);
    if (req.url === `/api/chat-invites/${SHARE}/token`) {
      if (shareState.expireOnce) {
        shareState.expireOnce = false;
        return send(res, 401, { error: { code: 'TOKEN_EXPIRED' } });
      }
      return send(res, 200, { token: TOKEN });
    }
    return send(res, 404, {});
  });
  shareServer.listen(0, '127.0.0.1');
  await once(shareServer, 'listening');
  const shareBase = `http://127.0.0.1:${(shareServer.address() as AddressInfo).port}`;
  const shares = createChatInviteShares({
    endpoint: () => shareBase + '/', packaged: () => false, region: () => 'global',
    account: () => ({ ownerGeneration: 1, user: { id: state.owner }, mode: 'signed-in' }),
    realm: () => shareState.realm, token: () => shareState.token,
    refresh: async () => { shareState.refreshes++; shareState.token = 'access-2'; return true; },
    fetch: (url, init) => fetch(url, init),
  });

  let controller = new AbortController();
  let session: ChatReadsSession = { owner: 'account', connection: {}, signal: controller.signal, lease };
  const projection = createChatGroupProjection({
    selfId: () => state.self, assistantActorId: () => null, selfDeviceId: () => null, canChooseAssistantComputer: () => false,
    localBot: () => undefined, botId: () => undefined, actorHome: () => undefined,
    attachmentName: () => 'Attachment', attachment: (_room, mediaId, name) => ({ id: mediaId, name } as never),
  });
  const logs: unknown[] = [];
  const runtime = createChatServerReadsRuntime({
    reactorSnapshot: (room): Snapshot => ({
      room: { id: room, kind: 'group', name: 'Room', topic: '', description: '', response_mode: 'all', speaking_mode: 'auto',
        created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', revision: 1, archived: false },
      members, messages: [], cursor: '0',
    }),
    session: () => (state.owner === session.owner ? session : { ...session, owner: state.owner }),
    identity: () => ({
      self: state.self, projection,
      capabilities: { supportsGroupThreadIndex: state.threadIndex, supportsMessageReaders: state.readers },
      localBotId: actorId => (actorId === ANN ? 'bot-ann' : undefined),
    }),
    async request(route, signal, method = 'GET', body, _actor, beforeHop, _readOnly, _prepare, beforeDispatch) {
      beforeHop?.();
      beforeDispatch?.();
      const response = await fetch(base + route, {
        method, signal, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      const value = await response.json();
      if (!response.ok) throw new ChatResponseError(value?.error?.code ?? 'REQUEST_FAILED', response.status, value?.retryAt);
      return value;
    },
    shares,
    log: (_message, error) => logs.push(error),
  });
  const receipts = new ChatOperationReceipts();
  const receiptLifetime = new AbortController();
  let requestSeq = 0;
  const ops = () => {
    const auth: RoomAuthority = {
      principal: 'account', requestId: `req-${++requestSeq}`, receiptLifetime: receiptLifetime.signal,
      assertReadable() { if (!state.member) throw Error('ROOM_ACCESS_REVOKED'); },
      assertWritable() { if (state.held || state.holdGeneration) throw Error('HOLD_ADVANCED'); },
    };
    return createChatRoomOperations({
      projections: runtime.projections, reactorMembers: runtime.reactorMembers, reactorPage: runtime.reactorPage,
      markThread: runtime.markThread, resolveToken: runtime.resolveToken, preview: runtime.preview,
    } as never, auth, receipts);
  };
  t.after(async () => {
    receiptLifetime.abort();
    server.closeAllConnections();
    shareServer.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => shareServer.close(() => resolve()));
    occupied.release();
    if (oldDataDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = oldDataDir;
    await rm(dir, { recursive: true, force: true });
  });
  return {
    room, members, root, replies, state, ops, runtime, hits, writes, hooks, shareHits, shareState, logs, production,
    count: (pattern: string) => [...hits].filter(([key]) => key.replaceAll('\\/', '/').includes(pattern)).reduce((sum, [, n]) => sum + n, 0),
    setReads(next: typeof reads) { reads = next; },
    setReactorPages(next: string[][]) { reactorPages = next; },
    abort() { controller.abort(); },
    reconnect() { controller = new AbortController(); session = { ...session, connection: {}, signal: controller.signal }; },
  };
}

test('listThreads projects the server thread index through the shared core', async t => {
  const h = await setup(t);
  const value = await h.ops().listThreads({ groupId: ROOM, scope: 'mine', limit: 5, query: ' x ' });
  assert.equal(value.hasMore, true);
  assert.equal(value.nextBefore, '9');
  assert.equal(value.threads.length, 1);
  const [thread] = value.threads;
  assert.equal(thread.rootId, ROOT);
  assert.equal(thread.rootText, 'root text');
  assert.deepEqual(thread.unread, { count: 1, mentioned: false, latest: 14 });
  assert.deepEqual(thread.responders, [{ id: R2, authorBotId: 'bot-ann', authorName: 'Ann' }]);
  assert.equal(thread.lastReply?.text, 'second');
  assert.equal(thread.participated, true);
  assert.equal(h.count('threads'), 1);
  assert.equal(h.count('members'), 1);
  await assert.rejects(h.ops().listThreads({ groupId: ROOM, extra: 1 } as never), { name: 'ZodError' });
  h.state.threadIndex = false;
  await assert.rejects(h.ops().listThreads({ groupId: ROOM }), /UNSUPPORTED_OPERATION/);
});

test('listThreads rate limit defers later calls without contacting the server', async t => {
  const h = await setup(t);
  h.hooks['^GET /conversations/00000000-0000-4000-8000-000000000001/threads'] = () => ({ status: 429, error: { code: 'RATE_LIMITED' }, retryAt: Date.now() + 60_000 });
  await assert.rejects(h.ops().listThreads({ groupId: ROOM }), (error: { retryAt?: number }) => typeof error.retryAt === 'number');
  const before = h.count('threads');
  await assert.rejects(h.ops().listThreads({ groupId: ROOM }), (error: { retryAt?: number }) => typeof error.retryAt === 'number');
  assert.equal(h.count('threads'), before);
  delete h.hooks['^GET /conversations/00000000-0000-4000-8000-000000000001/threads'];
  h.reconnect();
  await h.ops().listThreads({ groupId: ROOM });
  assert.equal(h.count('threads'), before + 1);
  assert.equal(h.count('snapshot'), 2);
});

for (const [name, change] of [
  ['account switch', (h: Awaited<ReturnType<typeof setup>>) => { h.state.owner = 'other'; }],
  ['connection lost', (h: Awaited<ReturnType<typeof setup>>) => { h.abort(); }],
  ['connection replaced', (h: Awaited<ReturnType<typeof setup>>) => { h.reconnect(); }],
  ['lease released', (h: Awaited<ReturnType<typeof setup>>) => { h.production.release(); }],
  ['room access revoked', (h: Awaited<ReturnType<typeof setup>>) => { h.state.member = false; }],
] as const) {
  test(`read keys refuse delivery after ${name}`, async t => {
    const h = await setup(t);
    h.hooks['^GET /conversations/00000000-0000-4000-8000-000000000001/threads'] = () => { change(h); return undefined; };
    await assert.rejects(h.ops().listThreads({ groupId: ROOM }));
    const h2 = await setup(t);
    h2.hooks['readers$'] = () => { change(h2); return undefined; };
    await assert.rejects(h2.ops().readers({ groupId: ROOM, messageId: M1 }));
    const h3 = await setup(t);
    h3.hooks['reactions'] = () => { change(h3); return undefined; };
    await assert.rejects(h3.ops().reactors({ groupId: ROOM, messageId: M1, emoji: '👍' }));
    const h4 = await setup(t);
    h4.hooks['^POST /invite-links/preview'] = () => { change(h4); return undefined; };
    await assert.rejects(h4.ops().previewInvite({ link: TOKEN }));
  });
}

test('reads keep working while the profile is only held', async t => {
  const h = await setup(t);
  h.state.held = true;
  assert.equal((await h.ops().listThreads({ groupId: ROOM })).threads.length, 1);
  assert.equal((await h.ops().readers({ groupId: ROOM, messageId: M1 })).readers.readCount, 1);
  assert.equal((await h.ops().previewInvite({ link: TOKEN })).name, 'Room');
});

test('reactors pages through every reaction and rejects a stalled cursor', async t => {
  const h = await setup(t);
  const first = Array.from({ length: 100 }, (_, n) => n === 0 ? ME : n === 1 ? BOB : actor(n));
  h.setReactorPages([first, [ANN, actor(999)]]);
  const value = await h.ops().reactors({ groupId: ROOM, messageId: M1, emoji: '👍' });
  assert.equal(value.reactors.length, 102);
  assert.deepEqual(value.reactors[0], { actorId: ME, name: 'Me', isSelf: true, formerMember: false });
  assert.deepEqual(value.reactors[1], { actorId: BOB, name: 'Bob', isSelf: false, formerMember: true });
  assert.equal(h.count('reactions'), 2);
  h.setReactorPages([first, first]);
  await assert.rejects(h.ops().reactors({ groupId: ROOM, messageId: M1, emoji: '👍' }), /CHAT_RESPONSE_INVALID/);
});

test('readers caches only while writable and reports unsupported servers', async t => {
  const h = await setup(t);
  const first = await h.ops().readers({ groupId: ROOM, messageId: M1 });
  assert.deepEqual(first.readers.readers.map(r => r.actorId), [ANN]);
  await h.ops().readers({ groupId: ROOM, messageId: M1 });
  assert.equal(h.count('readers'), 1);
  const held = await setup(t);
  held.state.held = true;
  await held.ops().readers({ groupId: ROOM, messageId: M1 });
  await held.ops().readers({ groupId: ROOM, messageId: M1 });
  assert.equal(held.count('readers'), 2);
  held.state.readers = false;
  await assert.rejects(held.ops().readers({ groupId: ROOM, messageId: '00000000-0000-4000-8000-0000000000b2' }), /CHAT_UNAVAILABLE/);
});

test('readers cache follows the account, actor and connection', async t => {
  const h = await setup(t);
  const read = () => h.ops().readers({ groupId: ROOM, messageId: M1 });
  await read();
  h.state.owner = 'other';
  await read();
  await read();
  assert.equal(h.count('readers'), 2);
  h.state.self = ANN;
  await read();
  assert.equal(h.count('readers'), 3);
  h.reconnect();
  await read();
  assert.equal(h.count('readers'), 4);
});

test('a late readers response cannot populate a replacement connection', async t => {
  const h = await setup(t);
  const read = () => h.ops().readers({ groupId: ROOM, messageId: M1 });
  h.hooks['readers$'] = async () => {
    delete h.hooks['readers$'];
    h.reconnect();
    await h.ops().listThreads({ groupId: ROOM });
  };
  await assert.rejects(read(), /OWNER_CHANGED/);
  await read();
  assert.equal(h.count('readers'), 2);
});

test('readers rejects a malformed server reply', async t => {
  const h = await setup(t);
  h.hooks['readers$'] = () => ({ status: 200, eligibleCount: -1 });
  await assert.rejects(h.ops().readers({ groupId: ROOM, messageId: M1 }), /CHAT_RESPONSE_INVALID/);
});

test('readers projects large-group relevant read and unread members without fetching /members when covered', async t => {
  const h = await setup(t);
  const readAt = '2026-12-28T06:00:00.000Z';
  h.hooks['readers$'] = () => ({
    status: 200,
    messageId: M1,
    eligibleCount: 180,
    readCount: 37,
    listed: false,
    readers: [],
    relevant: {
      readers: [{ actorId: ANN, readAt }],
      unread: [{ actorId: ME }],
      truncated: true,
    },
  });
  const value = await h.ops().readers({ groupId: ROOM, messageId: M1 });
  assert.equal(value.readers.listed, false);
  assert.equal(value.readers.readCount, 37);
  assert.equal(value.readers.eligibleCount, 180);
  assert.deepEqual(value.readers.relevant, {
    readers: [{ actorId: ANN, name: 'Ann', readAt: Date.parse(readAt), formerMember: false }],
    unread: [{ actorId: ME, name: 'Me', readAt: null, formerMember: false }],
    truncated: true,
  });
  assert.equal(h.count('members'), 0);
});

test('thread excludes a disabled assistant from root and reply name conflicts', async t => {
  const h = await setup(t);
  h.room.assistant = false;
  h.members.splice(0, h.members.length,
    member(ME, 'Owner'),
    { ...member(ANN, 'Cindy', 'bot'), ownerActorId: ME, ownerName: 'Owner' },
    { ...member(BOB, 'Cindy', 'bot'), assistant: true, ownerActorId: BOB });
  h.replies[0] = message(R1, 11, ME, 'first');
  for (const row of [h.root, h.replies[1]]) {
    Object.assign(row, { author: { kind: 'bot', name: 'Cindy' }, origin: 'bot' });
  }
  const names = async () => {
    const page = await h.ops().thread({ groupId: ROOM, rootId: ROOT });
    return [page.root.authorName, page.replies.find(row => row.id === R2)?.authorName];
  };
  assert.deepEqual(await names(), ['Cindy', 'Cindy']);
  h.room.assistant = true;
  assert.deepEqual(await names(), ['Cindy (Owner)', 'Cindy (Owner)']);
});

test('thread without markRead is a pure read', async t => {
  const h = await setup(t);
  const value = await h.ops().thread({ groupId: ROOM, rootId: ROOT });
  assert.equal(value.root.id, ROOT);
  assert.deepEqual(value.replies.map(reply => reply.id), [R1, R2]);
  assert.equal(value.following, true);
  assert.equal(value.hasMore, false);
  assert.equal('readBefore' in value, false);
  await h.ops().thread({ groupId: ROOM, rootId: ROOT, before: 20, markRead: true });
  assert.equal(h.writes.length, 0);
});

test('thread markRead records the newest sequence once and returns the prior read', async t => {
  const h = await setup(t);
  const value = await h.ops().thread({ groupId: ROOM, rootId: ROOT, markRead: true });
  assert.equal(h.count('snapshot'), 1);
  assert.equal(value.readBefore, 11);
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].readSeq, '14');
  assert.equal(h.writes[0].threadRootId, ROOT);
  h.setReads([{ thread_key: ROOT, read_seq: '14' }]);
  assert.equal((await h.ops().thread({ groupId: ROOM, rootId: ROOT, markRead: true })).readBefore, 14);
  assert.equal(h.writes.length, 1);
});

test('thread markRead rejects a page from a previous connection', async t => {
  const h = await setup(t);
  const effects = {
    read() {}, write() {},
    request: async () => { throw Error('unexpected request'); },
    once: async () => { throw Error('unexpected dispatch'); },
  };
  const input = { groupId: ROOM, rootId: ROOT, markRead: true };
  const page = await h.runtime.projections.thread(input, effects);
  h.reconnect();
  await assert.rejects(h.runtime.markThread(input, page, effects), /CHAT_HISTORY_CHANGED/);
  assert.equal(h.writes.length, 0);
});

test('thread markRead refuses to write once the profile is held before dispatch', async t => {
  const h = await setup(t);
  h.hooks['^GET /conversations/00000000-0000-4000-8000-000000000001/messages\\?'] = () => { h.state.held = true; return undefined; };
  await assert.rejects(h.ops().thread({ groupId: ROOM, rootId: ROOT, markRead: true }), /WRITER_STILL_RUNNING|HOLD_ADVANCED/);
  assert.equal(h.writes.length, 0);
  assert.equal(h.count('/read'), 0);
});

test('thread markRead keeps the receipt when only a hold begins after commit', async t => {
  const h = await setup(t);
  h.hooks['^POST /conversations/00000000-0000-4000-8000-000000000001/read'] = () => { h.state.held = true; return undefined; };
  const value = await h.ops().thread({ groupId: ROOM, rootId: ROOT, markRead: true });
  assert.equal(value.readBefore, 11);
  assert.equal(h.writes.length, 1);
});

test('thread markRead with a legacy lease conservatively drops the receipt after a hold', async t => {
  const h = await setup(t, { legacy: true });
  h.hooks['^POST /conversations/00000000-0000-4000-8000-000000000001/read'] = () => { h.state.held = true; return undefined; };
  await assert.rejects(h.ops().thread({ groupId: ROOM, rootId: ROOT, markRead: true }), /WRITER_STILL_RUNNING/);
  assert.equal(h.writes.length, 1);
});

for (const [name, change, expected] of [
  ['lease released', (h: Awaited<ReturnType<typeof setup>>) => { h.production.release(); }, /HANDOVER_UNVERIFIED/],
  ['account switch', (h: Awaited<ReturnType<typeof setup>>) => { h.state.owner = 'other'; }, /OWNER_CHANGED/],
  ['connection lost', (h: Awaited<ReturnType<typeof setup>>) => { h.abort(); }, /aborted/],
] as const) {
  test(`thread markRead refuses delivery after commit when ${name}`, async t => {
    const h = await setup(t);
    h.hooks['^POST /conversations/00000000-0000-4000-8000-000000000001/read'] = () => { change(h); return undefined; };
    await assert.rejects(h.ops().thread({ groupId: ROOM, rootId: ROOT, markRead: true }), expected);
    assert.equal(h.writes.length, 1);
  });
}

test('thread markRead keeps the read when the server rejects the write', async t => {
  const h = await setup(t);
  h.hooks['^POST /conversations/00000000-0000-4000-8000-000000000001/read'] = () => ({ status: 409, error: { code: 'STALE_REVISION' } });
  const value = await h.ops().thread({ groupId: ROOM, rootId: ROOT, markRead: true });
  assert.equal(value.readBefore, 11);
  assert.equal(h.logs.length, 1);
});

test('previewInvite resolves share links through the share service and validates the reply', async t => {
  const h = await setup(t);
  const value = await h.ops().previewInvite({ link: `see ${SHARE_LINK}` });
  assert.deepEqual(value, { groupId: ROOM, name: 'Room', inviterName: 'Ann', expiresAt: null, reusable: true, joined: false });
  assert.deepEqual(h.shareHits, [`POST /api/chat-invites/${SHARE}/token `]);
  assert.equal(h.count('invite-links/preview'), 1);
  assert.equal(h.count('accept') + h.count('join'), 0);
  h.shareState.expireOnce = true;
  await assert.rejects(h.ops().previewInvite({ link: SHARE_LINK }), /AUTH_REQUIRED/);
  assert.equal(h.shareState.refreshes, 0);
  assert.equal(h.count('invite-links/preview'), 1);
});

test('previewInvite uses the public address path without a token', async t => {
  const h = await setup(t);
  const value = await h.ops().previewInvite({ link: 'cindy://public-group/open-room' });
  assert.deepEqual(value, { groupId: ROOM, name: 'Public', joined: true, expiresAt: null, reusable: true, publicAddress: 'open-room' });
  assert.equal(h.count('invite-links/preview'), 0);
  assert.equal(h.shareHits.length, 0);
  assert.equal(h.count('accept') + h.count('join'), 0);
});

test('previewInvite rejects malformed previews and unknown links', async t => {
  const h = await setup(t);
  await assert.rejects(h.ops().previewInvite({ link: 'U'.repeat(43) }), /CHAT_RESPONSE_INVALID/);
  await assert.rejects(h.ops().previewInvite({ link: 'not an invite' }), { name: 'ZodError' });
  h.hooks['^POST /public-addresses/preview'] = () => ({ status: 200, groupId: ROOM });
  await assert.rejects(h.ops().previewInvite({ link: 'cindy://public-group/open-room' }), /CHAT_RESPONSE_INVALID/);
});

test('previewInvite stops when the account changes while the share is resolved', async t => {
  const h = await setup(t);
  const resolving = h.ops().previewInvite({ link: SHARE_LINK });
  h.state.owner = 'other';
  await assert.rejects(resolving, /OWNER_CHANGED/);
  assert.equal(h.count('invite-links/preview'), 0);
});

test('slow filesystem samples are recorded when enabled', () => {
  const stamp = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  if (process.env.CINDY_TEST_SLOW_FS === '1') assert.ok(stamp?.first.some(delay => delay > 0));
  console.log('slow-fs', JSON.stringify(stamp?.first ?? null));
});
