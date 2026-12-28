import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getAllKeys: async () => [], getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined,
} }));
vi.mock('expo-file-system', () => ({ Directory: class { exists = false; delete() {} } }));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///fixtures/', cacheDirectory: 'file:///fixtures-cache/',
  deleteAsync: async () => undefined, makeDirectoryAsync: async () => undefined, copyAsync: async () => undefined,
  getInfoAsync: async () => ({ exists: true, isDirectory: false, size: 1 }), readDirectoryAsync: async () => [],
}));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  read: async (key: string) => disk.get(key) ?? null,
  write: async (key: string, value: string) => { disk.set(key, value); },
  remove: async (key: string) => { disk.delete(key); },
  files: async () => [...disk.keys()],
}) }));
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createChatOutboxDelivery, enqueueChatMessage, hasUnsavedChatReceipt } from '@/chat/chatOutbox';
import { createChatServerClient, type ChatSendBody } from '@/chat/chatServerClient';
import { createDurableOutbox } from '@/session/durableOutbox';

const room = '00000000-0000-4000-8000-000000000001';
const self = '00000000-0000-4000-8000-000000000002';
const threadRoot = '00000000-0000-4000-8000-000000000003';
const messageId = (index: number) => `00000000-0000-4000-8000-${String(1000 + index).padStart(12, '0')}`;
const rejection = (status: number) => Object.assign(new Error('Rejected'), { status });

type Reply = (deliver: () => { id: string }) => unknown;

function createServer() {
  const stored: { id: string; operationId: string }[] = [];
  const requests: ChatSendBody[] = [];
  const shares: ChatSendBody[] = [];
  const replies: Reply[] = [];
  const deliver = (body: ChatSendBody) => {
    const known = stored.find(message => message.operationId === body.operationId);
    if (known) return { id: known.id };
    const message = { id: messageId(stored.length), operationId: body.operationId };
    stored.push(message);
    return { id: message.id };
  };
  const client = createChatServerClient(async <T,>(path: string, method = 'GET', body?: unknown): Promise<T> => {
    if (path === '/me') return { actor: { id: self, kind: 'human' } } as T;
    if (method === 'POST' && path === `/conversations/${room}/messages`) {
      const sent = body as ChatSendBody;
      requests.push(sent);
      const reply = replies.shift();
      return await (reply ? reply(() => deliver(sent)) : deliver(sent)) as T;
    }
    if (method === 'POST' && path.includes('/share')) { shares.push(body as ChatSendBody); return { messageId: messageId(900) } as T; }
    throw new Error('Unexpected request');
  });
  return { client, stored, requests, shares, replies, operations: () => requests.map(body => body.operationId) };
}

function createStorage() {
  const data = new Map<string, string>();
  const storage = {
    beforeWrite: undefined as undefined | ((value: string) => void),
    getAllKeys: async () => [...data.keys()],
    getItem: async (key: string) => data.get(key) ?? null,
    setItem: async (key: string, value: string) => { storage.beforeWrite?.(value); data.set(key, value); },
    removeItem: async (key: string) => { data.delete(key); },
  };
  return storage;
}

function held() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
}

const receiptOf = (value: string) => (JSON.parse(value) as { chat?: { messageId?: string } }).chat?.messageId;

describe('chat outbox receipt recovery', () => {
  const account = () => getMobileAuthOwner().accountKey;
  let storage: ReturnType<typeof createStorage>;
  let store: ReturnType<typeof createDurableOutbox>;
  let server: ReturnType<typeof createServer>;
  const enqueue = (clientId: string, input: { text?: string; threadRootId?: string; alsoSendToMain?: true } = {}) =>
    enqueueChatMessage(store, account(), room, { clientId, text: clientId, mentions: { all: false, botIds: [] }, ...input }, 0);
  const row = (clientId: string) => store.getSnapshot().find(candidate => candidate.item.clientId === clientId);
  const deliveryFor = (options: Partial<Parameters<typeof createChatOutboxDelivery>[0]> = {}) => createChatOutboxDelivery({
    store, client: server.client, current: () => true, canRun: () => true, accessLost: async () => {}, ...options,
  });

  beforeEach(async () => {
    disk.clear();
    setMobileAuthOwner('owner');
    storage = createStorage();
    store = createDurableOutbox(storage);
    await store.activate(account());
    server = createServer();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps a receipt that arrives after the delivery window closed instead of posting again', async () => {
    let allowed = true;
    const arrival = held();
    const entered = held();
    server.replies.push(async deliver => { const receipt = deliver(); entered.open(); await arrival.opened; return receipt; });
    await enqueue('first');
    await enqueue('second');
    const sending = deliveryFor({ canRun: () => allowed }).send(false);
    await entered.opened;
    allowed = false;
    arrival.open();
    await sending;
    expect(row('first')).toMatchObject({ state: 'confirming', error: undefined, chat: { messageId: messageId(0) } });
    expect(server.operations()).toEqual(['first']);

    allowed = true;
    server.replies.push(deliver => {
      if (server.operations().at(-1) === 'first') throw rejection(422);
      return deliver();
    });
    await deliveryFor({ canRun: () => allowed }).send(true);
    expect(server.operations()).toEqual(['first', 'second']);
    expect(server.stored.map(message => message.operationId)).toEqual(['first', 'second']);
    expect(row('second')?.chat?.messageId).toBe(messageId(1));
  });

  it('writes a held receipt after a storage failure without posting the message again', async () => {
    let failures = 1;
    storage.beforeWrite = value => { if (receiptOf(value) && failures-- > 0) throw new Error('disk full'); };
    await enqueue('first');
    await enqueue('second');
    const delivery = deliveryFor();
    await delivery.send(false);
    expect(row('first')).toMatchObject({ state: 'queued', enqueueStarted: true });
    expect(row('first')?.chat?.messageId).toBeUndefined();

    server.replies.push(deliver => {
      if (server.operations().at(-1) === 'first') throw rejection(422);
      return deliver();
    });
    await deliveryFor().send(true);
    expect(server.operations()).toEqual(['first', 'second']);
    expect(row('first')?.chat?.messageId).toBe(messageId(0));
    expect(row('second')?.chat?.messageId).toBe(messageId(1));
  });

  it('keeps retrying only the local write while storage stays unavailable', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let writes = 0;
    storage.beforeWrite = value => { if (receiptOf(value)) { writes++; throw new Error('disk full'); } };
    await enqueue('first');
    await enqueue('second');
    const delivery = deliveryFor({ respectBackoff: true });
    for (let round = 0; round < 6; round++) {
      await delivery.send(true);
      await delivery.send(true);
      vi.setSystemTime(Date.now() + 5_000);
    }
    expect(server.operations()).toEqual(['first']);
    expect(writes).toBe(6);
    expect(row('first')).toMatchObject({ state: 'queued', enqueueStarted: true });
    expect(row('second')).toMatchObject({ state: 'queued', chat: { undelivered: true } });
    expect(row('second')?.enqueueStarted).toBeUndefined();
  });

  it('does not record a delivered message as definitely unsent when its room is hidden mid-request', async () => {
    const arrival = held();
    const entered = held();
    server.replies.push(async deliver => { const receipt = deliver(); entered.open(); await arrival.opened; return receipt; });
    await enqueue('first');
    const hidden = vi.spyOn(server.client.personalList, 'hidden').mockReturnValue(false);
    const sending = deliveryFor().send(false);
    await entered.opened;
    hidden.mockReturnValue(true);
    arrival.open();
    await sending;
    expect(row('first')).toMatchObject({ enqueueStarted: true, chat: { messageId: messageId(0), body: { operationId: 'first' } } });

    hidden.mockReturnValue(false);
    await enqueue('second');
    await deliveryFor().send(true);
    expect(server.operations()).toEqual(['first', 'second']);
  });

  it('keeps the result unknown when an accepted request returns no message id after its room was hidden', async () => {
    const hidden = vi.spyOn(server.client.personalList, 'hidden').mockReturnValue(false);
    server.replies.push(deliver => { deliver(); hidden.mockReturnValue(true); return {}; });
    await enqueue('first');
    await deliveryFor().send(false);
    expect(row('first')).toMatchObject({ enqueueStarted: true, chat: { body: { operationId: 'first' } } });
    expect(row('first')!.chat!.messageId).toBeUndefined();
  });

  it('applies a late receipt from a replaced runner after the replay was rejected', async () => {
    let live = true;
    const arrival = held();
    const entered = held();
    server.replies.push(async deliver => { const receipt = deliver(); entered.open(); await arrival.opened; return receipt; });
    server.replies.push(() => { throw rejection(422); });
    await enqueue('first');
    await enqueue('second');
    const replaced = deliveryFor({ current: () => live }).send(false);
    await entered.opened;
    live = false;
    await deliveryFor().send(false);
    expect(row('first')).toMatchObject({ state: 'failed', enqueueStarted: true });
    arrival.open();
    await replaced;
    expect(row('first')).toMatchObject({ state: 'confirming', chat: { messageId: messageId(0) } });
    await deliveryFor().send(true);
    expect(server.operations()).toEqual(['first', 'first', 'second']);
    expect(server.stored).toHaveLength(2);
  });

  it('shares a topic reply once after its receipt arrived outside the delivery window', async () => {
    let allowed = true;
    const arrival = held();
    const entered = held();
    server.replies.push(async deliver => { const receipt = deliver(); entered.open(); await arrival.opened; return receipt; });
    await enqueue('reply', { threadRootId: threadRoot, alsoSendToMain: true });
    const shareToMain = vi.spyOn(server.client, 'shareToMain').mockResolvedValue({ messageId: messageId(900), alreadyShared: false });
    const sending = deliveryFor({ canRun: () => allowed }).send(false);
    await entered.opened;
    allowed = false;
    arrival.open();
    await sending;
    expect(row('reply')?.chat).toMatchObject({ messageId: messageId(0), shareToMain: { state: 'pending' } });
    expect(shareToMain).not.toHaveBeenCalled();
    allowed = true;
    await deliveryFor({ canRun: () => allowed }).send(true);
    expect(server.operations()).toEqual(['reply']);
    expect(shareToMain).toHaveBeenCalledTimes(1);
    expect(shareToMain.mock.calls[0]!.slice(0, 3)).toEqual([room, messageId(0), threadRoot]);
  });

  it('never applies a late receipt to the same operation id in another account', async () => {
    const arrival = held();
    const entered = held();
    server.replies.push(async deliver => { const receipt = deliver(); entered.open(); await arrival.opened; return receipt; });
    await enqueue('shared-id');
    const sending = deliveryFor().send(false);
    await entered.opened;
    setMobileAuthOwner('other-owner');
    await store.activate(account());
    await enqueue('shared-id');
    arrival.open();
    await sending;
    expect(row('shared-id')).toMatchObject({ state: 'queued', accountId: account(), chat: { undelivered: true } });
    expect(row('shared-id')?.enqueueStarted).toBeUndefined();
    expect(row('shared-id')?.chat?.messageId).toBeUndefined();
  });

  it('gives each identical message only its own receipt', async () => {
    const clientIds = ['same-1', 'same-2', 'same-3', 'same-4', 'same-5'];
    let failures = 1;
    storage.beforeWrite = value => {
      if (receiptOf(value) === messageId(2) && failures-- > 0) throw new Error('disk full');
    };
    for (const clientId of clientIds) await enqueue(clientId, { text: 'identical' });
    await deliveryFor().send(false);
    await deliveryFor().send(true);
    expect(server.operations()).toEqual(clientIds);
    expect(clientIds.map(clientId => row(clientId)?.chat?.messageId)).toEqual(clientIds.map((_, index) => messageId(index)));
  });

  it.each([true, false])('keeps an unconfirmed send unknown when stored on the server is %s', async storedFirst => {
    server.replies.push(deliver => { if (storedFirst) deliver(); throw new Error('response lost'); });
    server.replies.push(() => { throw rejection(422); });
    await enqueue('first');
    await enqueue('second');
    await deliveryFor().send(false);
    await deliveryFor().send(true);
    await deliveryFor().send(true);
    expect(server.stored).toHaveLength(storedFirst ? 1 : 0);
    expect(server.operations()).toEqual(['first', 'first']);
    expect(server.requests[1]).toEqual(server.requests[0]);
    expect(row('first')).toMatchObject({ state: 'failed', enqueueStarted: true });
    expect(row('first')?.chat?.messageId).toBeUndefined();
    expect(row('second')).toMatchObject({ state: 'queued', chat: { undelivered: true } });
    expect(row('second')?.enqueueStarted).toBeUndefined();
  });

  it.each([null, {}, { id: '' }, { id: 7 }])('does not treat a malformed response %o as a receipt', async response => {
    server.replies.push(() => response);
    await enqueue('first');
    await deliveryFor().send(false);
    expect(row('first')).toMatchObject({ state: 'queued', enqueueStarted: true, error: 'INVALID_CHAT_RECEIPT' });
    expect(row('first')?.chat?.messageId).toBeUndefined();
  });
  it('recovers a late receipt after replacement, replay rejection and one failed disk write', async () => {
    let live = true;
    const arrival = held();
    const entered = held();
    server.replies.push(async deliver => { const receipt = deliver(); entered.open(); await arrival.opened; return receipt; });
    server.replies.push(() => { throw rejection(422); });
    await enqueue('first');
    await enqueue('second');
    const oldSend = deliveryFor({ current: () => live }).send(false);
    await entered.opened;
    live = false;
    const active = deliveryFor();
    await active.send(false);
    expect(row('first')).toMatchObject({ state: 'failed', enqueueStarted: true });
    let writes = 0;
    storage.beforeWrite = value => {
      if (receiptOf(value) && ++writes === 1) throw new Error('transient storage failure');
    };
    arrival.open();
    await oldSend;
    for (let i = 0; i < 3; i++) await active.send(true);
    expect(row('first')?.chat?.messageId).toBe(messageId(0));
    expect(server.operations()).toEqual(['first', 'first', 'second']);
    expect(server.stored.map(message => message.operationId)).toEqual(['first', 'second']);
    expect(row('second')?.chat?.messageId).toBe(messageId(1));
  });

  it('saves a late receipt on its own retry schedule and then releases the next message', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let live = true;
    const arrival = held();
    const entered = held();
    server.replies.push(async deliver => { const receipt = deliver(); entered.open(); await arrival.opened; return receipt; });
    server.replies.push(() => { throw rejection(422); });
    await enqueue('first');
    await enqueue('second');
    const waits: number[] = [];
    const onRetryScheduled = (waitMs: number) => {
      waits.push(waitMs);
      setTimeout(() => { void active.send(false); }, waitMs);
    };
    const active = deliveryFor({ respectBackoff: true, onRetryScheduled });
    const replaced = deliveryFor({ respectBackoff: true, onRetryScheduled, current: () => live }).send(false);
    await entered.opened;
    live = false;
    await active.send(false);
    let writes = 0;
    storage.beforeWrite = value => { if (receiptOf(value) === messageId(0) && ++writes <= 5) throw new Error('disk full'); };
    arrival.open();
    await replaced;
    expect(hasUnsavedChatReceipt(row('first')!)).toBe(true);
    await vi.advanceTimersByTimeAsync(13_499);
    expect(writes).toBe(5);
    expect(server.operations()).toEqual(['first', 'first']);
    await vi.advanceTimersByTimeAsync(1);
    expect(row('first')?.chat?.messageId).toBe(messageId(0));
    expect(server.operations()).toEqual(['first', 'first', 'second']);
    expect([...new Set(waits)].filter(wait => wait > 0)).toEqual([500, 1_000, 2_000, 5_000]);
    expect(hasUnsavedChatReceipt(row('first')!)).toBe(false);
  });

  it('does not post a replay when its receipt arrives just before the request', async () => {
    let live = true;
    const arrival = held();
    const entered = held();
    server.replies.push(async deliver => { const receipt = deliver(); entered.open(); await arrival.opened; return receipt; });
    await enqueue('first');
    const replaced = deliveryFor({ current: () => live }).send(false);
    await entered.opened;
    live = false;
    const synced = held();
    const syncing = held();
    vi.spyOn(server.client, 'syncListState').mockImplementationOnce(async () => { syncing.open(); await synced.opened; });
    let failures = 1;
    storage.beforeWrite = value => { if (receiptOf(value) && failures-- > 0) throw new Error('disk full'); };
    const replay = deliveryFor().send(false);
    await syncing.opened;
    arrival.open();
    await replaced;
    expect(row('first')?.chat?.messageId).toBeUndefined();
    synced.open();
    await replay;
    expect(server.operations()).toEqual(['first']);
    expect(row('first')?.chat?.messageId).toBe(messageId(0));
  });

  it('saves a receipt for a room that lost access without making it sendable again', async () => {
    const arrival = held();
    const entered = held();
    server.replies.push(async deliver => { const receipt = deliver(); entered.open(); await arrival.opened; return receipt; });
    await enqueue('first');
    await enqueue('second');
    const accessLost = vi.fn(async () => {});
    const hidden = vi.spyOn(server.client.personalList, 'hidden').mockReturnValue(false);
    let failures = 1;
    storage.beforeWrite = value => { if (receiptOf(value) && failures-- > 0) throw new Error('disk full'); };
    const delivery = deliveryFor({ accessLost });
    const sending = delivery.send(false);
    await entered.opened;
    hidden.mockReturnValue(true);
    arrival.open();
    await sending;
    expect(accessLost).toHaveBeenCalledTimes(1);
    await delivery.send(true);
    expect(row('first')).toMatchObject({ state: 'failed', suspended: true, chat: { messageId: messageId(0) } });
    expect(row('second')).toMatchObject({ state: 'failed', suspended: true, chat: { undelivered: true } });
    expect(row('second')?.enqueueStarted).toBeUndefined();
    expect(server.operations()).toEqual(['first']);
  });

  it('releases the next message when the runner is replaced while its receipt is being saved', async () => {
    const writing = held();
    const release = held();
    const write = storage.setItem;
    storage.setItem = async (key, value) => {
      if (receiptOf(value)) { writing.open(); await release.opened; }
      await write(key, value);
    };
    await enqueue('first');
    await enqueue('second');
    let live = true;
    const replaced = deliveryFor({ current: () => live }).send(false);
    await writing.opened;
    live = false;
    const active = deliveryFor({ respectBackoff: true }).send(false);
    await new Promise<void>(resolve => { setTimeout(resolve, 0); });
    release.open();
    await Promise.all([replaced, active]);
    expect(row('first')?.chat?.messageId).toBe(messageId(0));
    expect(server.operations()).toEqual(['first', 'second']);
  });

  it('retries a held receipt at once after the clock moves back', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await enqueue('first');
    await enqueue('second');
    let failures = 1;
    storage.beforeWrite = value => { if (receiptOf(value) && failures-- > 0) throw new Error('disk full'); };
    const delivery = deliveryFor({ respectBackoff: true });
    await delivery.send(false);
    expect(hasUnsavedChatReceipt(row('first')!)).toBe(true);
    vi.setSystemTime(Date.now() - 3_600_000);
    await delivery.send(false);
    expect(row('first')?.chat?.messageId).toBe(messageId(0));
    expect(server.operations()).toEqual(['first', 'second']);
  });

  it('clears a room that lost access even while every local write fails', async () => {
    await enqueue('first');
    storage.beforeWrite = value => { if (receiptOf(value)) throw new Error('disk full'); };
    await deliveryFor().send(false);
    vi.spyOn(server.client.personalList, 'hidden').mockReturnValue(true);
    storage.beforeWrite = () => { throw new Error('disk full'); };
    const accessLost = vi.fn(async () => {});
    await deliveryFor({ accessLost }).send(false);
    expect(accessLost).toHaveBeenCalledWith(room);
    expect(server.operations()).toEqual(['first']);
    expect(hasUnsavedChatReceipt(row('first')!)).toBe(true);
  });
});
