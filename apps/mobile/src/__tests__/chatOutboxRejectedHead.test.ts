import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Platform: { OS: 'ios' }, AppRegistry: {},
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async () => null, setItem: async () => {}, removeItem: async () => {}, getAllKeys: async () => [], multiRemove: async () => {},
} }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'fixture-operation-id' }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-file-system', () => ({ Directory: class {} }));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///fixtures/', deleteAsync: async () => {}, makeDirectoryAsync: async () => {}, copyAsync: async () => {},
  getInfoAsync: async () => ({ exists: true, isDirectory: false, size: 42 }),
}));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  read: async () => null, write: async () => {}, remove: async () => {}, files: async () => [],
}) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key }, i18n: { t: (key: string) => key } }));

import { apiFetchRaw } from '@/api/client';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createChatOutboxDelivery, enqueueChatMessage, hasReleasedChatOutboxHead, hasUnsavedChatReceipt, retryChatMessage, suspendChatOutbox } from '@/chat/chatOutbox';
import { peekChatMessages } from '@/chat/chatMessageCache';
import { createChatServerClient, type ChatSendInput } from '@/chat/chatServerClient';
import { createDurableOutbox, type DurableOutboxRecord, type DurableOutboxStore } from '@/session/durableOutbox';
import { clearMobileBotGroupSlowmodeCooldown } from '@/session/botGroupSlowmode';

const roomA = '00000000-0000-4000-8000-000000000101';
const roomB = '00000000-0000-4000-8000-000000000102';
const self = '00000000-0000-4000-8000-000000000002';
const topicOne = '00000000-0000-4000-8000-000000000201';
const topicTwo = '00000000-0000-4000-8000-000000000202';

type Refusal = { status: number; code?: string; message?: string; details?: Record<string, unknown> };
type Reply = 'accept' | 'accept-then-drop' | 'drop' | Refusal | (() => Promise<Reply>);

const invalidInput: Refusal = { status: 422, code: 'INVALID_INPUT', message: '消息内容不符合要求' };

let disk: Map<string, string>;
let failWrites: ((value: string) => boolean) | undefined;
let store: DurableOutboxStore;
let posts: { room: string; operationId: string; body: any }[];
let committed: Map<string, { room: string; body: any }>;
let replies: Map<string, Reply[]>;
let readRefusal: Refusal | undefined;
let readHistory: ((room: string) => Promise<Refusal | void>) | undefined;
let historyReads: string[];

const storage = {
  getAllKeys: async () => [...disk.keys()],
  getItem: async (key: string) => disk.get(key) ?? null,
  setItem: async (key: string, value: string) => {
    if (failWrites?.(value)) throw new Error('disk full');
    disk.set(key, value);
  },
  removeItem: async (key: string) => { disk.delete(key); },
};

const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

const receiptId = (operationId: string) => `00000000-0000-4000-8000-${String([...committed.keys()].indexOf(operationId) + 1).padStart(12, '9')}`;

async function fetchHistory(path: string, messageRoom?: string): Promise<Response> {
  const [, room, resource] = path.match(/^\/v1\/conversations\/([^/]+)\/(snapshot|messages|executions|execution-failures|plans)$/) ?? [];
  if (!room) throw new Error(`Unexpected fixture request ${path}`);
  if (resource === 'snapshot') {
    historyReads.push(room);
    const refusal = await readHistory?.(room);
    if (refusal) return json(refusal.status, { error: refusal });
    return json(200, { cursor: '0', messages: [], members: [{ id: self, kind: 'human', state: 'joined', role: 'member', name: 'Self' }],
      room: { id: room, kind: 'group', state: 'joined', title: 'Fixture group', revision: 1 } });
  }
  if (!messageRoom) return json(200, []);
  return json(200, [...committed].filter(([, value]) => value.room === messageRoom).map(([operationId, value]) => ({
    id: receiptId(operationId), seq: String([...committed.keys()].indexOf(operationId) + 1), revision: 1, authorId: self,
    author: { kind: 'human', name: 'Self' }, createdAt: '2026-01-01T00:00:00.000Z', deleted: false,
    threadRootId: value.body.threadRootId ?? null, mentions: value.body.mentions, content: value.body.content,
  })).reverse());
}

async function fetchChat(url: string, init: RequestInit): Promise<Response> {
  const path = new URL(url).pathname;
  if (path === '/v1/me') return json(200, { actor: { id: self, kind: 'human' } });
  if (path.endsWith('/members') || path.endsWith('/actors')) return json(200, []);
  if (readRefusal && /\/messages\/[^/]+$/.test(path)) return json(readRefusal.status, { error: readRefusal });
  const room = path.match(/^\/v1\/conversations\/([^/]+)\/messages$/)?.[1];
  if (init.method !== 'POST') return fetchHistory(path, room);
  if (!room) throw new Error(`Unexpected fixture request ${path}`);
  const body = JSON.parse(String(init.body));
  posts.push({ room, operationId: body.operationId, body });
  let reply = replies.get(body.operationId)?.shift() ?? 'accept';
  if (typeof reply === 'function') reply = await reply();
  if (reply === 'drop') throw new TypeError('Network request failed');
  if (typeof reply === 'object') {
    return json(reply.status, reply.code || reply.message
      ? { error: { code: reply.code, message: reply.message, details: reply.details } } : null);
  }
  if (!committed.has(body.operationId)) committed.set(body.operationId, { room, body });
  if (reply === 'accept-then-drop') throw new TypeError('Network request failed');
  return json(200, { id: receiptId(body.operationId) });
}

const request = <T,>(path: string, method = 'GET', body?: unknown, _manager?: string, signal?: AbortSignal) =>
  apiFetchRaw<T>(`/v1${path}`, { baseUrl: 'https://chat.example.invalid', method, body, signal });

function deliver(options: Partial<Parameters<typeof createChatOutboxDelivery>[0]> = {}) {
  return createChatOutboxDelivery({ store, client: createChatServerClient(request),
    current: () => true, canRun: () => true, accessLost: async () => {}, ...options });
}

async function enqueue(clientId: string, room = roomA, input: Partial<ChatSendInput> = {}) {
  return enqueueChatMessage(store, store.getAccountId(), room,
    { clientId, text: `text of ${clientId}`, mentions: { all: false, botIds: [] }, ...input }, 0);
}

const restart = async () => {
  const account = store.getAccountId();
  store = createDurableOutbox(storage);
  await store.activate(account);
};
const row = (clientId: string) => store.getSnapshot().find(item => item.item.clientId === clientId)!;
const posted = (room = roomA) => posts.filter(post => post.room === room).map(post => post.operationId);
const stored = (room = roomA) => [...committed].filter(([, value]) => value.room === room).map(([id]) => id);
const respond = (clientId: string, ...next: Reply[]) => replies.set(clientId, next);

beforeEach(async () => {
  disk = new Map(); failWrites = undefined; posts = []; committed = new Map(); replies = new Map(); readRefusal = undefined; readHistory = undefined; historyReads = [];
  setMobileAuthOwner('owner');
  clearMobileBotGroupSlowmodeCooldown(roomA);
  vi.stubGlobal('fetch', vi.fn(fetchChat));
  store = createDurableOutbox(storage);
  await store.activate('global:owner');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); setMobileAuthOwner(null); });

describe('group sends behind a message the server definitely refused', () => {
  it('sends the following messages in order and keeps the refused message intact', async () => {
    respond('a', invalidInput);
    await enqueue('a'); await enqueue('b'); await enqueue('c');
    await deliver().send(false);
    expect(posted()).toEqual(['a', 'b', 'c']);
    expect(stored()).toEqual(['b', 'c']);
    expect(row('a')).toMatchObject({ state: 'failed', enqueueStarted: false,
      item: { text: 'text of a' }, chat: { input: { clientId: 'a', text: 'text of a' } } });
    expect(row('a').chat?.body).toBeUndefined();
  });

  it.each([400, 422])('releases the queue on a %i INVALID_INPUT refusal', async status => {
    respond('a', { status, code: 'INVALID_INPUT' });
    await enqueue('a'); await enqueue('b');
    await deliver().send(false);
    expect(posted()).toEqual(['a', 'b']);
    expect(stored()).toEqual(['b']);
  });

  it('continues past consecutive refused messages without sending any of them twice', async () => {
    respond('a', invalidInput); respond('b', invalidInput);
    await enqueue('a'); await enqueue('b'); await enqueue('c');
    const runner = deliver();
    await runner.send(false);
    await runner.send(true);
    expect(posted()).toEqual(['a', 'b', 'c']);
    expect(stored()).toEqual(['c']);
    expect([row('a').state, row('b').state]).toEqual(['failed', 'failed']);
  });

  it('sends a message queued while the refusal is still in flight', async () => {
    let refuse!: () => void;
    respond('a', () => new Promise<Reply>(resolve => { refuse = () => resolve(invalidInput); }));
    await enqueue('a');
    const sending = deliver().send(false);
    await vi.waitFor(() => expect(posted()).toEqual(['a']));
    await enqueue('b');
    refuse();
    await sending;
    expect(posted()).toEqual(['a', 'b']);
    expect(stored()).toEqual(['b']);
  });

  it('keeps sending past the refused message after the app restarts', async () => {
    respond('a', invalidInput);
    await enqueue('a');
    await deliver().send(false);
    await restart();
    expect(row('a')).toMatchObject({ state: 'failed', item: { text: 'text of a' } });
    await enqueue('b'); await enqueue('c');
    await deliver().send(false);
    expect(posted()).toEqual(['a', 'b', 'c']);
    expect(stored()).toEqual(['b', 'c']);
  });

  it('releases the queue shared by the main chat and its topics', async () => {
    respond('topic-one', invalidInput);
    await enqueue('topic-one', roomA, { threadRootId: topicOne });
    await enqueue('main');
    await enqueue('topic-two', roomA, { threadRootId: topicTwo });
    await deliver().send(false);
    expect(posted()).toEqual(['topic-one', 'main', 'topic-two']);
    expect(stored()).toEqual(['main', 'topic-two']);
  });

  it('delivers ninety-nine messages in order behind one refused message', async () => {
    const ids = Array.from({ length: 100 }, (_, index) => `message-${index}`);
    respond(ids[0]!, invalidInput);
    for (const id of ids) await enqueue(id, roomA, { text: 'same text' });
    await deliver().send(false);
    expect(posted().join()).toBe(ids.join());
    expect(stored().join()).toBe(ids.slice(1).join());
    expect(row(ids[0]!).state).toBe('failed');
  });
});

describe('group sends that must keep holding their place', () => {
  it('stays blocked when an earlier attempt was already stored but its reply was lost', async () => {
    respond('a', 'accept-then-drop', invalidInput);
    await enqueue('a'); await enqueue('b');
    const runner = deliver();
    await runner.send(false); await runner.send(false); await runner.send(true);
    expect(posted()).toEqual(['a', 'a']);
    expect(row('a')).toMatchObject({ state: 'failed', enqueueStarted: true, chat: { body: { operationId: 'a' } } });
    expect(row('b').state).toBe('queued');
  });

  it('stays blocked when an earlier attempt has an unknown result', async () => {
    respond('a', 'drop', invalidInput);
    await enqueue('a'); await enqueue('b');
    const runner = deliver();
    await runner.send(false); await restart(); await deliver().send(false); await deliver().send(true);
    expect(posted()).toEqual(['a', 'a']);
    expect(row('a')).toMatchObject({ state: 'failed', enqueueStarted: true });
    expect(stored()).toEqual([]);
  });

  it.each<[string, Refusal]>([
    ['service unavailable', { status: 503 }],
    ['request timeout', { status: 408 }],
    ['rate limit', { status: 429, code: 'RATE_LIMITED', message: '请求过于频繁' }],
    ['expired sign-in', { status: 401, code: 'UNAUTHORIZED' }],
  ])('keeps retrying the first message on %s without letting the next one pass', async (_name, refusal) => {
    respond('a', refusal, refusal, refusal);
    await enqueue('a'); await enqueue('b');
    const runner = deliver();
    await runner.send(false); await runner.send(false); await runner.send(false);
    expect(posted()).toEqual(['a', 'a', 'a']);
    expect(row('a').state).toBe('queued');
  });

  it.each<[string, Refusal]>([
    ['slow mode', { status: 429, code: 'SLOWMODE_LIMITED', message: 'SLOWMODE_LIMITED' }],
    ['slow mode reported as a refusal', { status: 422, code: 'SLOWMODE_LIMITED', message: '慢速模式' }],
    ['locked topic', { status: 409, code: 'TOPIC_LOCKED', message: '话题已锁定' }],
    ['locked topic reported as invalid input', { status: 422, code: 'INVALID_INPUT', message: 'TOPIC_LOCKED' }],
    ['closed topic posting', { status: 422, code: 'TOPIC_POST_FORBIDDEN', message: '不能发话题' }],
    ['operation conflict', { status: 409, code: 'OPERATION_CONFLICT', message: '操作冲突' }],
    ['conflict reported as invalid input', { status: 409, code: 'INVALID_INPUT', message: '状态冲突' }],
    ['validation failure', { status: 422, code: 'VALIDATION_FAILED', message: '校验失败' }],
    ['validation failure reported as a bad request', { status: 400, code: 'VALIDATION_FAILED' }],
    ['refusal code not used for sending', { status: 422, code: 'INVALID_PARAMS', message: '参数错误' }],
    ['archived group', { status: 409, code: 'CONVERSATION_ARCHIVED', message: '群已归档' }],
    ['unknown refusal code', { status: 422, code: 'SOMETHING_NEW', message: '不支持' }],
    ['refusal without a code', { status: 422, message: 'INVALID_INPUT' }],
    ['refusal without a body', { status: 400 }],
    ['server text that imitates the saved refusal', { status: 422, code: 'SOMETHING_NEW', message: 'CHAT_POST_REJECTED' }],
    ['oversized payload', { status: 413 }],
    ['removed member', { status: 403, code: 'FORBIDDEN', message: '无权限' }],
    ['deleted group', { status: 404, code: 'CONVERSATION_NOT_FOUND', message: '群不存在' }],
  ])('keeps the queue blocked on %s', async (_name, refusal) => {
    respond('a', refusal, refusal);
    await enqueue('a'); await enqueue('b');
    await deliver().send(false);
    await restart();
    await deliver().send(true);
    expect(posted()).not.toContain('b');
    expect(stored()).toEqual([]);
    expect(row('a').item.text).toBe('text of a');
  });

  it.each([400, 422])('keeps the queue blocked when reading the quoted message is refused with %i before any send', async status => {
    readRefusal = { status, code: 'INVALID_INPUT', message: '引用无效' };
    await enqueue('a', roomA, { quote: { messageId: topicOne, authorName: 'Bot', content: 'quoted' } as never });
    await enqueue('b');
    await deliver().send(false);
    expect(posts).toEqual([]);
    expect(row('a')).toMatchObject({ state: 'failed', enqueueStarted: false });
    expect(row('b').state).toBe('queued');
  });

  it('keeps the queue blocked when the group is hidden after the message was stored', async () => {
    const client = createChatServerClient(request);
    let hidden = false;
    vi.spyOn(client.personalList, 'hidden').mockImplementation(() => hidden);
    respond('a', async () => { hidden = true; return 'accept'; });
    await enqueue('a'); await enqueue('b');
    await deliver({ client }).send(false);
    hidden = false;
    await deliver({ client }).send(true);
    expect(posted()).toEqual(['a']);
    expect(stored()).toEqual(['a']);
  });

  it('keeps the queue blocked when a saved request has no reliable first-attempt record', async () => {
    respond('a', invalidInput);
    const saved = await enqueue('a'); await enqueue('b');
    await store.update(saved, { chat: { ...saved.chat!, body: { operationId: 'a', content: [{ type: 'text', text: 'text of a' }], mentions: [] } } });
    await deliver().send(false);
    expect(posted()).toEqual(['a']);
  });

  it('keeps a refused direct message at the head of its conversation', async () => {
    respond('a', invalidInput);
    await enqueue('a', roomA, { conversationKind: 'direct' }); await enqueue('b', roomA, { conversationKind: 'direct' });
    await deliver().send(false);
    expect(posted()).toEqual(['a']);
  });

  it('keeps a refused message with an attachment at the head', async () => {
    respond('a', invalidInput);
    await enqueue('a', roomA, { attachments: [{ id: topicOne, name: 'plan.pdf', category: 'file', path: '' } as never] });
    await enqueue('b');
    await deliver().send(false);
    expect(posted()).toEqual(['a']);
    expect(row('a').state).toBe('failed');
  });

  it('keeps a refused message whose local files are still tracked at the head', async () => {
    respond('a', invalidInput);
    await enqueue('a');
    await deliver().send(false);
    await enqueue('b');
    posts = [];
    await store.update(row('a'), {
      uploads: [{ name: 'plan.pdf', mimeType: 'application/pdf', size: 42, uri: 'file:///fixtures/plan.pdf' } as never] });
    await deliver().send(true);
    expect(posted()).toEqual([]);
    await store.update(row('a'), { uploads: [] });
    await deliver().send(true);
    expect(posted()).toEqual(['b']);
  });

  it('keeps a refused reply that still has to reach the main chat at the head', async () => {
    respond('a', invalidInput);
    await enqueue('a', roomA, { threadRootId: topicOne, alsoSendToMain: true }); await enqueue('b');
    await deliver().send(false);
    expect(posted()).toEqual(['a']);
  });

  it('keeps a refusal saved by an older app version blocked', async () => {
    const saved = await enqueue('a'); await enqueue('b');
    await store.update(saved, { state: 'failed', enqueueStarted: false, error: '消息内容不符合要求' });
    await deliver().send(true);
    expect(posted()).toEqual([]);
  });

  it('blocks again when access to the group is lost after the refusal', async () => {
    respond('a', invalidInput);
    await enqueue('a');
    await deliver().send(false);
    await enqueue('b');
    await suspendChatOutbox(store, roomA);
    await deliver().send(true);
    expect(posted()).toEqual(['a']);
    expect(store.getSnapshot().every(item => item.suspended)).toBe(true);
  });
});

describe('what a refusal leaves on disk', () => {
  const savedByOlderVersion = (clientId: string, error: string) => JSON.stringify({
    version: 1, accountId: 'global:owner', deviceId: '', createdAt: 1, state: 'failed', uploads: [], enqueueStarted: false,
    chat: { roomId: roomA, input: { clientId, text: `text of ${clientId}`, mentions: { all: false, botIds: [] } }, after: 0 },
    item: { clientId, sessionId: roomA, text: `text of ${clientId}`, quotesEncoded: false, agentReferences: [], pastedTextRanges: [],
      slashCommandRanges: [], permissionModeAtSend: 'default', attachmentSlots: [], slotMeta: [], slotByLocalId: {},
      waitingIds: [], failedIds: [], enqueueError: null, phase: 'uploading' },
    localSeq: 1, error,
  });
  const keyOf = (clientId: string) => [...disk.keys()].find(key => key.endsWith(`/${clientId}`))!;
  const edit = (clientId: string, change: (saved: any) => void) => {
    const saved = JSON.parse(disk.get(keyOf(clientId))!);
    change(saved);
    disk.set(keyOf(clientId), JSON.stringify(saved));
  };
  const refuse = async (reply: Reply = invalidInput) => {
    respond('a', reply);
    await enqueue('a');
    await deliver().send(false);
    posts = [];
  };

  it.each(['CHAT_POST_REJECTED', 'INVALID_INPUT', '消息内容不符合要求'])('keeps a row saved by an older version with the error %s blocked across restarts', async error => {
    await enqueue('b');
    disk.set(keyOf('b').replace(/b$/, 'a'), savedByOlderVersion('a', error));
    edit('b', saved => { saved.localSeq = 2; });
    for (let start = 0; start < 3; start += 1) {
      await restart();
      await deliver().send(true);
    }
    expect(posted()).toEqual([]);
    expect(row('a')).toEqual(JSON.parse(savedByOlderVersion('a', error)));
  });

  it('records the refusal apart from the error text', async () => {
    await refuse({ ...invalidInput, status: 400 });
    expect(row('a').error).toBeUndefined();
    expect(row('a').chat?.rejection).toEqual({ version: 1, operationId: 'a', code: 'INVALID_INPUT', message: '消息内容不符合要求' });
  });

  it.each<[string, (saved: any) => void]>([
    ['the record is missing', saved => { delete saved.chat.rejection; }],
    ['the record is null', saved => { saved.chat.rejection = null; }],
    ['the record is text', saved => { saved.chat.rejection = 'INVALID_INPUT'; }],
    ['the record is empty', saved => { saved.chat.rejection = {}; }],
    ['the record version is newer', saved => { saved.chat.rejection.version = 2; }],
    ['the record version has the wrong type', saved => { saved.chat.rejection.version = '1'; }],
    ['the code is not allowed', saved => { saved.chat.rejection.code = 'TOPIC_LOCKED'; }],
    ['the record belongs to another message', saved => { saved.chat.rejection.operationId = 'b'; }],
    ['an older version saved a later refusal', saved => { saved.error = '消息内容不符合要求'; }],
    ['the attempt marker is missing', saved => { delete saved.enqueueStarted; }],
    ['a request body is still saved', saved => { saved.chat.body = { operationId: 'a', content: [], mentions: [] }; }],
    ['the message has a server id and still has to reach the main chat', saved => { Object.assign(saved.chat, { messageId: topicOne, shareToMain: { state: 'pending' } }); saved.chat.input.threadRootId = topicOne; }],
    ['the conversation is direct', saved => { saved.chat.input.conversationKind = 'direct'; }],
  ])('blocks the queue but keeps the message when %s', async (_name, change) => {
    await refuse();
    edit('a', change);
    await restart();
    await enqueue('b');
    await deliver().send(true);
    expect(hasReleasedChatOutboxHead(row('a'))).toBe(false);
    expect(posted()).toEqual([]);
    expect(row('a').item.text).toBe('text of a');
  });

  it('still releases when the saved row carries fields it does not know', async () => {
    await refuse();
    edit('a', saved => { saved.fromTheFuture = { a: 1 }; saved.chat.rejection.extra = true; });
    await restart();
    await enqueue('b');
    await deliver().send(true);
    expect(posted()).toEqual(['b']);
    expect(row('a')).toMatchObject({ fromTheFuture: { a: 1 } });
  });

  it.each<[string, Refusal]>([
    ['400 INVALID_INPUT', { status: 400, code: 'INVALID_INPUT', message: '消息内容不符合要求' }],
    ['422 INVALID_INPUT', invalidInput],
    ['400 VALIDATION_FAILED', { status: 400, code: 'VALIDATION_FAILED', message: '校验失败' }],
    ['422 VALIDATION_FAILED', { status: 422, code: 'VALIDATION_FAILED', message: '校验失败' }],
    ['imitated marker text', { status: 422, code: 'INVALID_INPUT', message: 'CHAT_POST_REJECTED' }],
  ])('keeps the original reason of a direct message refused with %s', async (_name, refusal) => {
    await enqueue('b', roomA, { conversationKind: 'direct' });
    respond('b', refusal);
    await deliver().send(false);
    expect(row('b')).toMatchObject({ state: 'failed', enqueueStarted: false, error: refusal.message });
    expect(row('b').chat).not.toHaveProperty('rejection.version');
  });

  const attachment = { id: topicOne, name: 'plan.pdf', category: 'file', path: '' } as never;
  it.each<[string, Refusal, Partial<ChatSendInput>, boolean]>([
    ['an attachment', invalidInput, { attachments: [attachment] }, false],
    ['a file still tracked on the device', invalidInput, {}, true],
    ['a copy still owed to the main chat', invalidInput, { threadRootId: topicOne, alsoSendToMain: true }, false],
    ['an unknown code', { status: 422, code: 'SOMETHING_NEW', message: 'CHAT_POST_REJECTED' }, {}, false],
    ['a locked topic', { status: 422, code: 'INVALID_INPUT', message: 'TOPIC_LOCKED' }, {}, false],
    ['a conflict', { status: 409, code: 'INVALID_INPUT', message: '状态冲突' }, {}, false],
  ])('keeps the original reason of a group message refused with %s', async (_name, refusal, input, tracked) => {
    respond('a', refusal);
    const saved = await enqueue('a', roomA, input);
    if (tracked) {
      await store.update(saved, { uploads: [{ slot: 0, fileName: 'plan.pdf', name: 'plan.pdf', kind: 'file', size: 42 }],
        item: { ...saved.item, attachmentSlots: [attachment] } });
    }
    await enqueue('b');
    await deliver().send(false);
    expect(posted()).toEqual(['a']);
    expect(row('a')).toMatchObject({ state: 'failed', enqueueStarted: false, error: refusal.message });
    expect(row('a').chat).not.toHaveProperty('rejection.version');
  });

  it.each<[string, Reply, Partial<DurableOutboxRecord>]>([
    ['a lost reply', 'drop', { state: 'queued', enqueueStarted: true }],
    ['a busy service', { status: 503 }, { state: 'queued', enqueueStarted: true }],
    ['a removed member', { status: 403, code: 'FORBIDDEN', message: '无权限' }, { state: 'failed', suspended: true }],
  ])('clears the record on retry so that %s blocks the queue again', async (_name, reply, expected) => {
    respond('a', invalidInput, reply);
    await enqueue('a');
    await deliver().send(false);
    await retryChatMessage(store, row('a'));
    expect(JSON.parse(disk.get(keyOf('a'))!)).not.toHaveProperty('chat.rejection');
    await enqueue('b');
    await deliver().send(false);
    expect(row('a')).toMatchObject(expected);
    expect(JSON.parse(disk.get(keyOf('a'))!)).not.toHaveProperty('chat.rejection');
    expect(posted()).toEqual(['a', 'a']);
  });

  it('starts from a clean record when the message is cancelled and its id is used again', async () => {
    await refuse();
    await store.remove(row('a'));
    respond('a', { status: 409, code: 'TOPIC_LOCKED', message: 'TOPIC_LOCKED' });
    await enqueue('a'); await enqueue('b');
    await deliver().send(false);
    expect(posted()).toEqual(['a']);
    expect(row('a').error).toBe('TOPIC_LOCKED');
  });
});

describe('isolation and interrupted work around a refused message', () => {
  it('does not change delivery in another group', async () => {
    respond('a', invalidInput);
    await enqueue('a'); await enqueue('other-1', roomB); await enqueue('b'); await enqueue('other-2', roomB);
    await deliver().send(false);
    expect(posted(roomA)).toEqual(['a', 'b']);
    expect(posted(roomB)).toEqual(['other-1', 'other-2']);
  });

  it('keeps accounts apart even when they reuse the same message id', async () => {
    respond('same', invalidInput);
    await enqueue('same'); await enqueue('b');
    await deliver().send(false);
    const ownerRow = row('same');
    await store.activate('global:other');
    await enqueue('same');
    await deliver().send(false);
    expect(posted()).toEqual(['same', 'b', 'same']);
    await store.activate('global:owner');
    expect(row('same')).toEqual(JSON.parse(JSON.stringify(ownerRow)));
  });

  it('does not touch the next account when the refusal arrives after an account switch', async () => {
    let refuse!: () => void;
    respond('a', () => new Promise<Reply>(resolve => { refuse = () => resolve(invalidInput); }));
    await enqueue('a'); await enqueue('b');
    const sending = deliver({ current: () => store.getAccountId() === 'global:owner' }).send(false);
    await vi.waitFor(() => expect(posted()).toEqual(['a']));
    await store.activate('global:other');
    await enqueue('a');
    refuse();
    await sending;
    expect(row('a')).toMatchObject({ accountId: 'global:other', state: 'queued' });
    expect(posted()).toEqual(['a']);
    await store.activate('global:owner');
    expect(row('a')).toMatchObject({ state: 'sending', enqueueStarted: true });
  });

  it('holds the queue and does not spin when the refusal cannot be saved', async () => {
    respond('a', invalidInput, invalidInput);
    await enqueue('a'); await enqueue('b');
    failWrites = value => JSON.parse(value).state === 'failed';
    const runner = deliver();
    await runner.send(false);
    expect(posted()).toEqual(['a']);
    failWrites = undefined;
    await runner.send(false);
    expect(posted()).toEqual(['a', 'a']);
    expect(row('a')).toMatchObject({ state: 'failed', enqueueStarted: true });
    expect(stored()).toEqual([]);
  });

  it('sends each message once when several wake-ups arrive together', async () => {
    respond('a', invalidInput);
    await enqueue('a'); await enqueue('b'); await enqueue('c');
    const runner = deliver();
    await Promise.all([runner.send(true), runner.send(false), runner.run(), runner.send(true)]);
    expect(posted()).toEqual(['a', 'b', 'c']);
  });

  it('drains hundreds of messages with consecutive refusals exactly once each', async () => {
    const ids = Array.from({ length: 300 }, (_, index) => `message-${index}`);
    for (const id of ids.slice(0, 150)) respond(id, invalidInput);
    for (const id of ids) await enqueue(id);
    await deliver().send(false);
    expect(posted().join()).toBe(ids.join());
    expect(stored().join()).toBe(ids.slice(150).join());
  });
});

describe('a refusal that follows an attempt with an unproven result', () => {
  const conflict: Refusal = { status: 409, code: 'OPERATION_CONFLICT', message: 'Conflict' };
  const saved = (clientId: string) => JSON.parse(disk.get([...disk.keys()].find(key => key.endsWith(`/${clientId}`))!)!);
  const retry = async (clientId = 'a') => {
    await retryChatMessage(store, row(clientId));
    await deliver().send(true);
  };

  it.each<[string, Refusal, Refusal]>([
    ['an operation conflict and then invalid input', conflict, invalidInput],
    ['a conflict without a code', { status: 409 }, invalidInput],
    ['a conflict with another code', { status: 409, code: 'CLIENT_ID_CONFLICT', message: 'Conflict' }, invalidInput],
    ['a conflict that names invalid input', { status: 409, code: 'INVALID_INPUT', message: 'Conflict' }, { ...invalidInput, status: 400 }],
    ['a refusal without a code', { status: 422 }, invalidInput],
    ['a refusal with an unknown code', { status: 422, code: 'SOMETHING_NEW' }, invalidInput],
    ['a closed topic', { status: 409, code: 'TOPIC_LOCKED', message: 'TOPIC_LOCKED' }, invalidInput],
    ['a missing resource', { status: 410 }, invalidInput],
    ['an operation conflict and then a validation failure', conflict, { status: 422, code: 'VALIDATION_FAILED', message: '校验失败' }],
    ['an operation conflict and then a refusal without a code', conflict, { status: 422, message: '校验失败' }],
    ['an operation conflict and then a bad request', conflict, { status: 400, code: 'INVALID_INPUT', message: '校验失败' }],
    ['an operation conflict and then another conflict', conflict, conflict],
    ['an oversized payload', { status: 413 }, invalidInput],
  ])('keeps the next message waiting after %s', async (_name, first, second) => {
    for (const restarted of [false, true]) {
      const [a, b] = restarted ? ['a2', 'b2'] : ['a', 'b'];
      const room = restarted ? roomB : roomA;
      respond(a, first, second);
      await enqueue(a, room); await enqueue(b, room);
      await deliver().send(false);
      expect(posted(room)).toEqual([a]);
      if (restarted) await restart();
      await retry(a);
      expect(posted(room)).toEqual([a, a]);
      await restart();
      await deliver().send(true);
      expect(posted(room)).toEqual([a, a]);
      expect(hasReleasedChatOutboxHead(row(a))).toBe(false);
      expect(row(a)).toMatchObject({ state: 'failed', error: second.message, item: { text: `text of ${a}` } });
      expect(row(b).state).toBe('queued');
    }
  });

  it.each<[string, Reply[], number]>([
    ['several conflicts', [conflict, conflict, conflict], 4],
    ['a conflict and a lost reply', [conflict, 'drop'], 3],
    ['a conflict and a busy service', [conflict, { status: 503 }], 3],
  ])('keeps the next message waiting when invalid input follows %s', async (_name, replies, attempts) => {
    respond('a', ...replies, invalidInput, invalidInput);
    await enqueue('a'); await enqueue('b');
    await deliver().send(false);
    while (posted().length < attempts) {
      await restart();
      if (row('a').state === 'failed') await retry();
      else await deliver().send(true);
    }
    expect(posted()).toEqual(Array(attempts).fill('a'));
    await retry();
    expect(posted()).toEqual(Array(attempts + 1).fill('a'));
    expect(hasReleasedChatOutboxHead(row('a'))).toBe(false);
  });

  it('sends the next message once the conflicting message is accepted', async () => {
    respond('a', conflict, invalidInput);
    await enqueue('a'); await enqueue('b');
    await deliver().send(false);
    await retry();
    await retry();
    expect(posted()).toEqual(['a', 'a', 'a', 'b']);
    expect(stored()).toEqual(['a', 'b']);
    expect(row('a')).toMatchObject({ state: 'confirming', chat: { messageId: expect.any(String) } });
  });

  it('sends the next message after the user cancels the conflicting message', async () => {
    respond('a', conflict, invalidInput);
    await enqueue('a'); await enqueue('b');
    await deliver().send(false);
    await retry();
    expect(row('a').enqueueStarted).toBe(false);
    await store.remove(row('a'));
    await deliver().send(true);
    expect(posted()).toEqual(['a', 'a', 'b']);
  });

  it('keeps the next message waiting when the conflict could not be saved before a restart', async () => {
    respond('a', conflict, invalidInput);
    await enqueue('a'); await enqueue('b');
    failWrites = value => JSON.parse(value).state === 'failed';
    await deliver().send(false);
    failWrites = undefined;
    await restart();
    await deliver().send(true);
    expect(posted()).toEqual(['a', 'a']);
    expect(row('a')).toMatchObject({ state: 'failed', enqueueStarted: true });
  });

  it('does not let a replaced sender turn the conflict into a release', async () => {
    let answer!: () => void;
    respond('a', () => new Promise<Reply>(resolve => { answer = () => resolve(conflict); }), invalidInput);
    await enqueue('a'); await enqueue('b');
    let active = true;
    const replaced = deliver({ current: () => active }).send(false);
    await vi.waitFor(() => expect(posted()).toEqual(['a']));
    active = false;
    await deliver().send(true);
    answer();
    await replaced;
    await deliver().send(true);
    expect(posted()).toEqual(['a', 'a']);
    expect(hasReleasedChatOutboxHead(row('a'))).toBe(false);
  });

  it('keeps the proof on disk only while no request has left the device', async () => {
    let onPost: any;
    respond('a', async () => { onPost = saved('a'); return conflict; }, invalidInput);
    await enqueue('a');
    expect(saved('a').chat.undelivered).toBe(true);
    expect(saved('a')).not.toHaveProperty('enqueueStarted');
    await deliver().send(false);
    expect(onPost).toMatchObject({ enqueueStarted: true, chat: { body: { operationId: 'a' } } });
    expect(onPost.chat).not.toHaveProperty('undelivered');
    expect(saved('a').chat).not.toHaveProperty('undelivered');
    await retry();
    expect(saved('a').chat).not.toHaveProperty('undelivered');
  });

  it('releases again after a released message is retried and refused for the same reason', async () => {
    respond('a', invalidInput, invalidInput);
    await enqueue('a'); await enqueue('b');
    await deliver().send(false);
    await restart();
    await enqueue('c');
    await retry();
    await enqueue('d');
    await deliver().send(false);
    expect(posted()).toEqual(['a', 'b', 'c', 'a', 'd']);
    expect(stored()).toEqual(['b', 'c', 'd']);
  });

  it.each<[string, (record: any) => void]>([
    ['was already queued by an older version', record => { delete record.chat.undelivered; record.enqueueStarted = false; }],
    ['was refused and queued again by an older version', record => { record.enqueueStarted = false; }],
    ['has no proof', record => { delete record.chat.undelivered; }],
    ['has an unreadable proof', record => { record.chat.undelivered = 'true'; }],
    ['was started', record => { record.enqueueStarted = true; }],
  ])('keeps the next message waiting when the refused message %s', async (_name, change) => {
    respond('a', invalidInput);
    await enqueue('a'); await enqueue('b');
    const key = [...disk.keys()].find(item => item.endsWith('/a'))!;
    const record = saved('a');
    change(record);
    disk.set(key, JSON.stringify(record));
    await restart();
    await deliver().send(false);
    await restart();
    await deliver().send(true);
    expect(posted()).toEqual(['a']);
    expect(row('a').state).toBe('failed');
  });

  it('keeps a released message waiting when it was saved without the proof', async () => {
    respond('a', invalidInput);
    await enqueue('a');
    await deliver().send(false);
    const { undelivered: _proof, ...chat } = row('a').chat!;
    await store.update(row('a'), { chat });
    await enqueue('b');
    await deliver().send(true);
    expect(posted()).toEqual(['a']);
  });

  it('holds the queue on a content refusal of a replay until the late receipt of the first attempt arrives', async () => {
    let arrive!: () => void;
    respond('a', () => new Promise<Reply>(resolve => { arrive = () => resolve('accept'); }), invalidInput);
    await enqueue('a'); await enqueue('b');
    let active = true;
    const replaced = deliver({ current: () => active }).send(false);
    await vi.waitFor(() => expect(posted()).toEqual(['a']));
    active = false;
    await deliver().send(true);
    expect(posted()).toEqual(['a', 'a']);
    expect(row('a')).toMatchObject({ state: 'failed', enqueueStarted: true });
    arrive();
    await replaced;
    expect(row('a').state).toBe('confirming');
    await deliver().send(true);
    expect(posted()).toEqual(['a', 'a', 'b']);
    expect(stored()).toEqual(['a', 'b']);
  });

  it('does not release a refusal record while the receipt of the same message is still waiting to be saved', async () => {
    await enqueue('a'); await enqueue('b');
    failWrites = value => !!JSON.parse(value).chat?.messageId;
    await deliver().send(false);
    const held = row('a');
    expect(hasUnsavedChatReceipt(held)).toBe(true);
    await store.update(held, { state: 'failed', error: undefined, enqueueStarted: false, chat: { ...held.chat!, body: undefined,
      undelivered: true, rejection: { version: 1, operationId: 'a', code: 'INVALID_INPUT', message: 'late' } } });
    expect(hasReleasedChatOutboxHead(row('a'))).toBe(false);
    await deliver().send(true);
    expect(posted()).toEqual(['a']);
    failWrites = undefined;
    await deliver().send(true);
    expect(posted()).toEqual(['a', 'b']);
    expect(stored()).toEqual(['a', 'b']);
  });
});

describe('history reads while a held receipt is saved again', () => {
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>(resolve => { open = resolve; });
    return { open, opened };
  };
  const receiptWrite = (value: string) => !!JSON.parse(value).chat?.messageId;
  const sendingB = (value: string) => { const saved = JSON.parse(value); return saved.item.clientId === 'b' && saved.state === 'sending'; };
  const holdReceipt = async (sent = ['a']) => {
    await enqueue('a'); await enqueue('b');
    failWrites = receiptWrite;
    await deliver().send(false);
    expect(hasUnsavedChatReceipt(row('a'))).toBe(true);
    expect(posted()).toEqual(sent);
    failWrites = undefined;
  };
  const holdWrite = (matches: (value: string) => boolean) => {
    const reached = gate(); const release = gate();
    const save = storage.setItem;
    vi.spyOn(storage, 'setItem').mockImplementation(async (key, value) => {
      if (matches(value)) { reached.open(); await release.opened; }
      await save(key, value);
    });
    return { reached: reached.opened, release: release.open };
  };
  const suspend = async () => { await suspendChatOutbox(store, roomA); };
  const ids = () => store.getSnapshot().map(saved => saved.item.clientId);

  afterEach(() => { vi.restoreAllMocks(); });

  it('settles both messages from a normal history read', async () => {
    await holdReceipt();
    const runner = deliver();
    await runner.run();
    await runner.confirm(true);
    expect(posted()).toEqual(['a', 'b']);
    expect(historyReads.length).toBeGreaterThan(0);
    expect(ids()).toEqual([]);
  });

  it('sends the next message while the history read is still open', async () => {
    await holdReceipt();
    const slow = gate();
    readHistory = async () => { await slow.opened; };
    const runner = deliver();
    await runner.send(true);
    expect(historyReads).toEqual([roomA]);
    expect(posted()).toEqual(['a', 'b']);
    expect(ids()).toEqual(['a', 'b']);
    slow.open();
    await runner.confirm(true);
    expect(ids()).toEqual([]);
    expect(posted()).toEqual(['a', 'b']);
  });

  it('keeps the receipt when an earlier history read finishes before it is saved', async () => {
    await enqueue('earlier');
    readHistory = async () => ({ status: 503 });
    const runner = deliver();
    await runner.run();
    expect(row('earlier').chat?.messageId).toBe(receiptId('earlier'));
    await holdReceipt(['earlier', 'a']);
    readHistory = undefined;
    const write = holdWrite(receiptWrite);
    const sending = runner.send(true);
    await write.reached;
    expect(peekChatMessages(roomA)).toBeFalsy();
    const reading = runner.confirm(true);
    await vi.waitFor(() => expect(peekChatMessages(roomA)?.page.messages).toHaveLength(2));
    expect(posted()).toEqual(['earlier', 'a']);
    expect(row('a').chat?.messageId).toBeUndefined();
    write.release();
    await Promise.all([sending, reading]);
    await runner.confirm(true);
    expect(posted()).toEqual(['earlier', 'a', 'b']);
    expect(ids()).toEqual([]);
  });

  it('settles only the saved receipt when the history read finishes before the next message is sent', async () => {
    await holdReceipt();
    const write = holdWrite(sendingB);
    const runner = deliver();
    const settled = new Promise<void>(resolve => { const stop = store.subscribe(() => { if (!row('a')) { stop(); resolve(); } }); });
    const sending = runner.send(true);
    await write.reached;
    await vi.waitFor(() => expect(historyReads).toEqual([roomA]));
    expect(posted()).toEqual(['a']);
    write.release();
    await Promise.all([sending, settled]);
    expect(posted()).toEqual(['a', 'b']);
    await runner.confirm(true);
    expect(ids()).toEqual([]);
  });

  it.each([403, 404])('stops the next message when the history read is refused with %i first', async status => {
    await holdReceipt();
    readHistory = async () => ({ status });
    const write = holdWrite(sendingB);
    const accessLost = vi.fn(suspend);
    const sending = deliver({ accessLost }).send(true);
    await write.reached;
    await vi.waitFor(() => expect(historyReads).toEqual([roomA]));
    write.release();
    await sending;
    await vi.waitFor(() => expect(row('b').suspended).toBe(true));
    expect(posted()).toEqual(['a']);
    expect(row('a')).toMatchObject({ suspended: true, chat: { messageId: receiptId('a') } });
    expect(accessLost).toHaveBeenCalled();
    readHistory = undefined;
    await deliver().send(true);
    expect(posted()).toEqual(['a']);
  });

  it.each([429, 503])('keeps the receipt and sends the next message when the history read answers %i', async status => {
    await holdReceipt();
    readHistory = async () => ({ status });
    await deliver().send(true);
    expect(posted()).toEqual(['a', 'b']);
    expect(row('a')).toMatchObject({ chat: { messageId: receiptId('a') } });
    expect(row('b')).toMatchObject({ state: 'confirming', chat: { messageId: receiptId('b') } });
    expect([row('a').suspended, row('b').suspended]).not.toContain(true);
  });

  it('settles the messages once a failed history read succeeds again', async () => {
    await holdReceipt();
    let failures = 1;
    readHistory = async () => (failures-- > 0 ? { status: 503 } : undefined);
    await deliver().run();
    expect(posted()).toEqual(['a', 'b']);
    await deliver().confirm(true);
    expect(ids()).toEqual([]);
    expect(posted()).toEqual(['a', 'b']);
  });

  it('stops the next message when the group is revoked during the history read', async () => {
    await holdReceipt();
    const client = createChatServerClient(request);
    let revoked = false;
    vi.spyOn(client.personalList, 'hidden').mockImplementation(() => revoked);
    const slow = gate();
    readHistory = async () => { await slow.opened; return { status: 404 }; };
    const write = holdWrite(sendingB);
    const sending = deliver({ client, accessLost: suspend }).send(true);
    await write.reached;
    revoked = true;
    write.release();
    await sending;
    slow.open();
    await vi.waitFor(() => expect(row('b').suspended).toBe(true));
    expect(posted()).toEqual(['a']);
  });

  it.each([1, 3])('never posts again when saving the receipt fails %i times', async failures => {
    respond('a', 'accept', invalidInput);
    await holdReceipt();
    failWrites = receiptWrite;
    const runner = deliver();
    for (let count = 1; count < failures; count += 1) await runner.send(true);
    expect(posted()).toEqual(['a']);
    expect(hasUnsavedChatReceipt(row('a'))).toBe(true);
    failWrites = undefined;
    await runner.send(true);
    expect(posted()).toEqual(['a', 'b']);
    expect(stored()).toEqual(['a', 'b']);
  });

  it('hands the held receipt to a replacement sender while the old one is still saving', async () => {
    await holdReceipt();
    let active = true;
    const write = holdWrite(receiptWrite);
    const replaced = deliver({ current: () => active }).send(true);
    await write.reached;
    active = false;
    const replacement = deliver().send(true);
    write.release();
    await Promise.all([replaced, replacement]);
    expect(posted()).toEqual(['a', 'b']);
    expect(stored()).toEqual(['a', 'b']);
  });

  it('does not post a held message again while its receipt still cannot be saved', async () => {
    respond('a', 'accept', invalidInput);
    await holdReceipt();
    failWrites = receiptWrite;
    await Promise.all([deliver().send(true), deliver().run(), deliver().confirm(true)]);
    expect(posted()).toEqual(['a']);
    expect(historyReads).toEqual([]);
    expect(row('a')).toMatchObject({ enqueueStarted: true });
    expect(hasReleasedChatOutboxHead(row('a'))).toBe(false);
  });
});
