import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const disk = vi.hoisted(() => new Map<string, string>());
const files = vi.hoisted(() => new Map<string, string>());
const io = vi.hoisted(() => ({
  read: vi.fn(async (key: string) => files.get(key) ?? null),
  write: vi.fn(async (key: string, value: string) => { files.set(key, value); }),
  remove: vi.fn(async (key: string) => { files.delete(key); }),
  files: vi.fn(async () => [...files.keys()]),
}));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => io }));
const digest = vi.hoisted(() => vi.fn(async (_algorithm: string, text: string) => `sha:${text}`));
vi.mock('expo-crypto', () => ({ CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, digestStringAsync: digest }));
vi.mock('@/session/cacheWriteNotice', () => ({ notifyCacheWriteFailure: vi.fn() }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => disk.get(key) ?? null,
  setItem: async (key: string, value: string) => {
    const total = [...disk].filter(([existing]) => existing !== key).reduce((sum, [, text]) => sum + text.length, value.length);
    if (total > 6 * 1024 * 1024) throw new Error('SQLITE_FULL');
    disk.set(key, value);
  },
  removeItem: async (key: string) => { disk.delete(key); },
} }));
import { createMobileChatHistoryStore, clearMobileChatHistoryStore, flushMobileChatHistoryStore } from '@/chat/chatHistoryStore';
import { listBackgroundCacheFlushers } from '@/session/backgroundCacheFlushRegistry';
import { createChatHistory, type ChatHistory, type ChatHistoryState } from '@cindy/maker-shared/chat-history';
const state: ChatHistoryState = { generation: 'a', cursor: '12', metadataDirty: false,
  snapshot: { room: { id: 'room' }, cursor: '12', messages: [] }, pages: { 'limit=100': ['m'] }, messages: { m: { id: 'm', seq: '1', revision: 2, deleted: true } } };
const store = (owner = 'owner', realm = 'global', endpoint = 'https://chat.example', human = 'human', current = () => true) =>
  createMobileChatHistoryStore(owner, realm, endpoint, human, current);
afterEach(() => { vi.useRealTimers(); });
beforeEach(async () => { await clearMobileChatHistoryStore(); disk.clear(); files.clear(); vi.clearAllMocks(); });
it('restores data and cursor together and partitions owner, region, server and verified identity', async () => {
  const first = store(); await first.read('room'); await first.write('room', state);
  expect(await store().read('room')).toEqual(state);
  for (const other of [store('other'), store(undefined, 'cn'), store(undefined, undefined, 'https://other.example'), store(undefined, undefined, undefined, 'other-human')])
    expect(await other.read('room')).toBeUndefined();
  let current = true; const old = store(undefined, undefined, undefined, undefined, () => current);
  await old.read('room'); current = false;
  await expect(old.write('room', null)).rejects.toThrow('OWNER_CHANGED');
  expect(await store().read('room')).toEqual(state);
});
it('prevents concurrent mounts from overwriting a newer durable cursor', async () => {
  const a = store(), b = store(); await a.read('room'); await b.read('room');
  await a.write('room', state);
  await expect(b.write('room', null)).rejects.toThrow('CHAT_CACHE_CONFLICT');
  await expect(b.write('room', { ...state, cursor: '3' })).rejects.toThrow('CHAT_CACHE_CONFLICT');
  expect(await store().read('room')).toEqual(state);
  await b.read('room'); await a.write('room', null);
  await a.write('room', { ...state, generation: 'rebuilt' });
  await expect(b.write('room', null)).rejects.toThrow('CHAT_CACHE_CONFLICT');
  await expect(b.write('room', state)).rejects.toThrow('CHAT_CACHE_CONFLICT');
  expect(await store().read('room')).toMatchObject({ generation: 'rebuilt', cursor: '12' });
  await a.write('room', null); expect(await b.read('room')).toBeUndefined();
});

it('checks a room it already knows without reading the file again, and still detects another mount', async () => {
  const a = store(); await a.read('room');
  io.read.mockClear();
  await a.write('room', state); await a.write('room', { ...state, cursor: '13' });
  expect(io.read).not.toHaveBeenCalled();
  const b = store(); await b.read('room'); await b.write('room', { ...state, cursor: '14' });
  await expect(a.write('room', { ...state, cursor: '15' })).rejects.toThrow('CHAT_CACHE_CONFLICT');
  expect(await store().read('room')).toMatchObject({ cursor: '14' });
});

it('persists many room histories without consuming the preferences database', async () => {
  const cache = store();
  const large = { ...state, messages: { m: { ...state.messages.m, text: 'x'.repeat(250_000) } } };
  for (let index = 0; index < 30; index++) await cache.write(`room-${index}`, large);
  expect(await store().read('room-29')).toEqual(large);
  expect(disk.size).toBe(0);
});

it('drains a delayed write on account cleanup and fences old and queued instances', async () => {
  const old = store(); await old.write('room', state);
  await flushMobileChatHistoryStore();
  let finish!: () => void;
  io.write.mockImplementationOnce(async (key, value) => {
    await new Promise<void>(resolve => { finish = resolve; }); files.set(key, value);
  });
  await old.write('room', { ...state, cursor: '13' });
  const flushing = flushMobileChatHistoryStore();
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { interval: 1 });
  const clearing = clearMobileChatHistoryStore();
  await expect(old.write('another', state)).rejects.toThrow('OWNER_CHANGED');
  finish(); await flushing; await clearing;
  expect(files.size).toBe(0);
  await expect(old.read('room')).rejects.toThrow('OWNER_CHANGED');
  expect(await store().read('room')).toBeUndefined();
});

it('attempts every deletion and retries failures before a new account can persist', async () => {
  const old = store(); await old.write('a', state); await old.write('b', state);
  await flushMobileChatHistoryStore();
  io.remove.mockRejectedValueOnce(new Error('busy'));
  await expect(clearMobileChatHistoryStore()).rejects.toThrow('Chat cache cleanup failed');
  expect(files.size).toBe(1);
  await clearMobileChatHistoryStore(); expect(files.size).toBe(0);
  const next = store('new-owner'); await next.write('room', state);
  expect(await next.read('room')).toEqual(state);
});

it('skips disk write and version bump when state content is unchanged', async () => {
  vi.useFakeTimers();
  const a = store();
  await a.read('room');
  await a.write('room', structuredClone(state));
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(1);
  const firstPayload = JSON.parse(io.write.mock.calls[0]![1]);
  expect(firstPayload.version).toBe(1);

  await a.write('room', structuredClone(state));
  await a.write('room', structuredClone(state));
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(1);

  const b = store();
  expect(await b.read('room')).toEqual(state);
  await b.write('room', structuredClone(state));
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(1);

  await b.write('room', { ...structuredClone(state), cursor: '13' });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(io.write.mock.calls[1]![1]).version).toBe(2);
});

it('coalesces rapid writes across push and read updates while keeping read, delete, clear, and background flush coherent', async () => {
  vi.useFakeTimers();
  const a = store();
  await a.read('room');
  for (let seq = 13; seq <= 22; seq += 1) {
    await a.write('room', { ...structuredClone(state), cursor: String(seq) });
  }
  expect(io.write).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(1);
  expect(JSON.parse(io.write.mock.calls[0]![1]).state.cursor).toBe('22');

  await a.write('room', { ...structuredClone(state), cursor: '23' });
  expect(io.write).toHaveBeenCalledTimes(1);
  expect(await store().read('room')).toMatchObject({ cursor: '23' });
  expect(io.write).toHaveBeenCalledTimes(2);

  await a.write('room', { ...structuredClone(state), cursor: '24' });
  expect(io.write).toHaveBeenCalledTimes(2);
  await Promise.all(listBackgroundCacheFlushers().map(flush => flush()));
  expect(io.write).toHaveBeenCalledTimes(3);
  expect(JSON.parse(io.write.mock.calls[2]![1]).state.cursor).toBe('24');

  await a.write('room', { ...structuredClone(state), cursor: '25' });
  await a.write('room', null);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(3);
  expect(files.size).toBe(0);

  await a.write('room', { ...structuredClone(state), cursor: '26' });
  await clearMobileChatHistoryStore();
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(3);
  expect(files.size).toBe(0);

  let active = true;
  const stale = store(undefined, undefined, undefined, undefined, () => active);
  await stale.write('room', { ...structuredClone(state), cursor: '27' });
  active = false;
  const fresh = store();
  await fresh.write('room', { ...structuredClone(state), cursor: '28' });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(await store().read('room')).toMatchObject({ cursor: '28' });
});

it('recovers CAS state on debounced flush failure so subsequent writes succeed with contiguous versions', async () => {
  vi.useFakeTimers();
  const a = store();
  await a.read('room');
  await a.write('room', structuredClone(state));
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(1);
  expect(JSON.parse(io.write.mock.calls[0]![1]).version).toBe(1);

  io.write.mockRejectedValueOnce(new Error('ENOSPC'));
  await a.write('room', { ...structuredClone(state), cursor: '13' });
  await a.write('room', { ...structuredClone(state), cursor: '14' });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(2);

  await a.write('room', { ...structuredClone(state), cursor: '15' });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(3);
  const persisted = JSON.parse(io.write.mock.calls[2]![1]);
  expect(persisted.version).toBe(2);
  expect(persisted.state.cursor).toBe('15');
  expect(await store().read('room')).toMatchObject({ cursor: '15' });
});

it('does not skip retrying identical content after a failed debounced flush', async () => {
  vi.useFakeTimers();
  const a = store();
  await a.read('room');

  io.write.mockRejectedValueOnce(new Error('disk busy'));
  await a.write('room', structuredClone(state));
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(1);
  expect(files.size).toBe(0);

  await a.write('room', structuredClone(state));
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(io.write.mock.calls[1]![1]).version).toBe(1);
  expect(await store().read('room')).toEqual(state);

  const nextState = { ...structuredClone(state), cursor: '13' };
  io.write.mockRejectedValueOnce(new Error('disk busy'));
  await a.write('room', nextState);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(3);

  await a.write('room', structuredClone(nextState));
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(4);
  const second = JSON.parse(io.write.mock.calls[3]![1]);
  expect(second.version).toBe(2);
  expect(second.state.cursor).toBe('13');
});

it('still detects genuine concurrent external writes after a failed debounced flush', async () => {
  vi.useFakeTimers();
  const a = store();
  const b = store();
  await a.read('room');
  await a.write('room', structuredClone(state));
  await vi.advanceTimersByTimeAsync(1_500);
  await b.read('room');

  io.write.mockRejectedValueOnce(new Error('disk busy'));
  await a.write('room', { ...structuredClone(state), cursor: '13' });
  await vi.advanceTimersByTimeAsync(1_500);

  await b.write('room', { ...structuredClone(state), cursor: '14' });
  await vi.advanceTimersByTimeAsync(1_500);

  await expect(a.write('room', { ...structuredClone(state), cursor: '15' })).rejects.toThrow('CHAT_CACHE_CONFLICT');
  expect(await store().read('room')).toMatchObject({ cursor: '14' });
});

it('invalidates shared chat history on deferred flush failure so LRU eviction does not resurrect stale metadata', async () => {
  vi.useFakeTimers();
  let serverMuted = false;
  let serverReadSeq = '1';
  let snapshotFetches = 0;
  const api = vi.fn(async (route: string) => {
    if (route === '/conversations/r1/snapshot') {
      snapshotFetches += 1;
      return {
        room: { id: 'r1', kind: 'group' },
        cursor: '1',
        messages: [{ id: 'm1', seq: '1' }],
        reads: [{ thread_key: 'main', read_seq: serverReadSeq, following: true, muted: serverMuted }],
      };
    }
    if (route === '/conversations/r2/snapshot') {
      return {
        room: { id: 'r2', kind: 'group' },
        cursor: '2',
        messages: [{ id: 'm2a', seq: '1' }, { id: 'm2b', seq: '2' }],
        reads: [{ thread_key: 'main', read_seq: '2', following: true, muted: false }],
      };
    }
    if (route.startsWith('/changes?scope=conversation:r1')) {
      return { cursor: '1', changes: [], hasMore: false };
    }
    if (route.startsWith('/changes?scope=conversation:r2')) {
      return { cursor: '2', changes: [], hasMore: false };
    }
    throw new Error(`unexpected route: ${route}`);
  });
  let gen = 0;
  let history: ChatHistory | undefined;
  const onDeferredWriteError = vi.fn((room: string) => {
    history?.invalidate(room, true);
  });
  history = createChatHistory({
    api: api as never,
    current: () => true,
    newGeneration: () => `gen-${++gen}`,
    coalesceWrites: true,
    maxIdleMessages: 1,
    store: createMobileChatHistoryStore('owner', 'global', 'https://chat.example', 'human', () => true, onDeferredWriteError),
  });

  const initial = await history.snapshot('r1');
  expect(initial.reads?.[0]).toMatchObject({ read_seq: '1', muted: false });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(1);

  serverMuted = true;
  serverReadSeq = '2';
  io.write.mockRejectedValueOnce(new Error('disk busy'));
  expect(await history.readState('r1', { threadRootId: null, readSeq: '2', following: true, muted: true })).toBe(true);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(onDeferredWriteError).toHaveBeenCalledTimes(1);
  expect(onDeferredWriteError).toHaveBeenCalledWith('r1');
  expect(history.metadataStale('r1')).toBe(true);

  await history.snapshot('r2');
  await vi.advanceTimersByTimeAsync(1_500);

  const beforeRestoreFetches = snapshotFetches;
  const restored = await history.snapshot('r1');
  expect(snapshotFetches).toBe(beforeRestoreFetches + 1);
  expect(restored.reads?.[0]).toMatchObject({ read_seq: '2', muted: true });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(await store().read('r1')).toMatchObject({
    snapshot: { reads: [{ thread_key: 'main', read_seq: '2', following: true, muted: true }] },
  });

  serverMuted = false;
  serverReadSeq = '3';
  io.write.mockRejectedValueOnce(new Error('disk busy'));
  expect(await history.readState('r1', { threadRootId: null, readSeq: '3', following: true, muted: false })).toBe(true);
  await history.snapshot('r2');
  const fetchesBeforeReadFlushFailure = snapshotFetches;
  const restoredAfterReadFlushFailure = await history.snapshot('r1');
  expect(onDeferredWriteError).toHaveBeenCalledTimes(2);
  expect(snapshotFetches).toBe(fetchesBeforeReadFlushFailure + 1);
  expect(restoredAfterReadFlushFailure.reads?.[0]).toMatchObject({ read_seq: '3', muted: false });
});

it('does not invoke onDeferredWriteError when pending writes are dropped on delete or stale owner', async () => {
  vi.useFakeTimers();
  let active = true;
  const onDeferredWriteError = vi.fn();
  const s = createMobileChatHistoryStore('owner', 'global', 'https://chat.example', 'human', () => active, onDeferredWriteError);
  await s.read('room');
  await s.write('room', structuredClone(state));
  await s.write('room', null);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(onDeferredWriteError).not.toHaveBeenCalled();

  await s.write('room', structuredClone(state));
  active = false;
  await vi.advanceTimersByTimeAsync(1_500);
  expect(onDeferredWriteError).not.toHaveBeenCalled();
});

it('keeps saving when the phone cannot compare the new content with the saved one', async () => {
  vi.useFakeTimers();
  const a = store();
  await a.write('room', structuredClone(state));
  await vi.advanceTimersByTimeAsync(1_500);
  digest.mockRejectedValueOnce(new Error('unavailable'));
  await a.write('room', { ...structuredClone(state), cursor: '13' });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(2);
  digest.mockRejectedValueOnce(new Error('unavailable'));
  await a.write('room', { ...structuredClone(state), cursor: '13' });
  await vi.advanceTimersByTimeAsync(1_500);
  expect(io.write).toHaveBeenCalledTimes(3);
  expect(await store().read('room')).toMatchObject({ cursor: '13' });
});

it('does not save content for an account that signed out while it was being compared', async () => {
  let current = true;
  const a = store(undefined, undefined, undefined, undefined, () => current);
  await a.read('room');
  digest.mockImplementationOnce(async (_algorithm, text) => { current = false; return `sha:${text}`; });
  await expect(a.write('room', structuredClone(state))).rejects.toThrow('OWNER_CHANGED');
  await flushMobileChatHistoryStore();
  expect(files.size).toBe(0);
});
