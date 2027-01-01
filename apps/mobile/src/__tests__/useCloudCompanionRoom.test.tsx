// @vitest-environment jsdom
import { act, createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ owner: 'owner:1:global', current: true, companionRoom: vi.fn(), companionClearBoundary: vi.fn(), history: vi.fn(), media: vi.fn(), readGate: null as Promise<void> | null, disk: new Map<string, string>(), appStateListeners: new Set<(state: string) => void>() }));
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  read: async (key: string) => { if (h.readGate) await h.readGate; return h.disk.get(key) ?? null; },
  write: async (key: string, value: string) => { h.disk.set(key, value); },
  remove: async (key: string) => { h.disk.delete(key); }, files: async () => [...h.disk.keys()],
}) }));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global' }));
vi.mock('react-native', () => ({ AppState: { addEventListener: (_event: string, listener: (state: string) => void) => {
  h.appStateListeners.add(listener);
  return { remove() { h.appStateListeners.delete(listener); } };
} } }));
vi.mock('expo-crypto', () => ({ digestStringAsync: vi.fn(async () => 'hash'), CryptoDigestAlgorithm: { SHA256: 'SHA-256' }, CryptoEncoding: { HEX: 'hex' } }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]) };
});
vi.mock('@/chat/useChatServer', async () => {
  const { useMemo } = await import('react');
  return { useChatClient: () => useMemo(() => ({ owner: h.owner, enabled: true, current: () => h.current,
    client: { companionRoom: h.companionRoom, companionClearBoundary: h.companionClearBoundary, history: h.history, media: h.media } }), [h.owner]) };
});
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { clearHistoryDisk } from '@/session/remoteHistoryDiskCache';
import { MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES, cacheCloudConversation, peekCloudConversation, readCloudConversation } from '@/chat/cloudConversationCache';
import { runMemoryPressureReleasers } from '@/session/memoryPressureRegistry';
import { useCloudCompanionRoom } from '@/chat/useCloudCompanionRoom';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const ROOM = '00000000-0000-4000-8000-0000000000aa';
const MEDIA = '00000000-0000-4000-8000-0000000000bb';
let root: Root;
let result: ReturnType<typeof useCloudCompanionRoom>;
const messageChanges = vi.fn();
function Probe() { result = useCloudCompanionRoom('actor', 'Writer', true); useEffect(() => { messageChanges(); }, [result.messages]); return null; }
const render = () => act(async () => root.render(createElement(Probe)));
beforeEach(async () => {
  setMobileAuthOwner(null); peekCloudConversation('actor'); await clearHistoryDisk(); setMobileAuthOwner('owner');
  vi.resetAllMocks(); h.owner = 'owner:1:global'; h.current = true; h.appStateListeners.clear();
  h.companionRoom.mockResolvedValue(ROOM); h.companionClearBoundary.mockResolvedValue(null); h.history.mockResolvedValue({ messages: [], before: null });
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

it('reuses unchanged cloud messages and still applies edited content and history resets', async () => {
  let text = 'original';
  let revision = 'A';
  h.history.mockImplementation(async () => ({ messages: [{ id: '1', seq: '1', content: [{ type: 'text', text }] }], before: null, historyRevision: revision }));
  await render();
  const first = result.messages;
  messageChanges.mockClear();
  for (let i = 0; i < 10; i++) await act(async () => { await result.reload(); });
  expect(h.history).toHaveBeenCalledTimes(11);
  expect(messageChanges).not.toHaveBeenCalled();
  expect(result.messages).toBe(first);
  text = 'edited';
  await act(async () => { await result.reload(); });
  expect(result.messages[0]?.content[0]?.text).toBe('edited');
  revision = 'B';
  await act(async () => { await result.reload(); });
  expect(result.historyRevision).toBe('B');
  h.history.mockRejectedValue({ status: 403 });
  await act(async () => { await result.reload(); });
  expect(result.status).toBe('error');
  expect(result.messages).toEqual([]);
});

it('fetches an attachment address from the 1:1 room and drops it when the account changed meanwhile', async () => {
  const file = { id: MEDIA, name: 'report.docx', mimeType: 'application/msword', size: 3, category: 'file', url: 'https://files.example/r', path: null };
  h.media.mockResolvedValue(file);
  await render();
  await expect(result.media(MEDIA)).resolves.toBe(file);
  expect(h.media).toHaveBeenCalledWith(ROOM, MEDIA);
  let complete!: (value: unknown) => void;
  h.media.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const late = result.media(MEDIA);
  h.current = false;
  complete(file);
  await expect(late).rejects.toThrow('OWNER_CHANGED');
});

it('has no address to fetch before the room is known', async () => {
  h.companionRoom.mockReturnValue(new Promise(() => {}));
  await render();
  await expect(result.media(MEDIA)).rejects.toThrow('OWNER_CHANGED');
  expect(h.media).not.toHaveBeenCalled();
});

it('updates old messages outside the latest private-chat page and drops them on a history reset', async () => {
  const message = (id: string, deleted = false) => ({ id, seq: id, deleted, content: [{ type: 'text', text: id }] });
  h.history.mockResolvedValueOnce({ messages: [message('2')], before: '2', historyRevision: 'A' });
  await render();
  h.history.mockResolvedValueOnce({ messages: [message('1')], before: null, historyRevision: 'A' });
  await act(async () => { await result.loadOlder(); });
  h.history.mockResolvedValueOnce({ messages: [message('3')], before: '3', historyRevision: 'A',
    messageUpdates: [{ ...message('2'), content: [{ type: 'text', text: 'edited' }] }, message('1', true)] });
  await act(async () => { await result.reload(); });
  expect(result.messages.map(value => [value.id, value.deleted, value.content[0]?.text])).toEqual([
    ['3', false, '3'], ['2', false, 'edited'], ['1', true, '1'],
  ]);
  h.history.mockResolvedValueOnce({ messages: [message('3')], before: null, historyRevision: 'B' });
  await act(async () => { await result.reload(); });
  expect(result.messages.map(value => value.id)).toEqual(['3']);
});

it('keeps the displaced oldest message when a full private-chat page refreshes', async () => {
  const message = (seq: number) => ({ id: String(seq), seq: String(seq), content: [{ type: 'text', text: String(seq) }] });
  h.history.mockResolvedValueOnce({ messages: Array.from({ length: 100 }, (_, i) => message(100 - i)), before: '1', historyRevision: 'A' });
  await render();
  h.history.mockResolvedValueOnce({ messages: Array.from({ length: 100 }, (_, i) => message(101 - i)), before: '2', historyRevision: 'A',
    messageUpdates: [{ ...message(1), content: [{ type: 'text', text: 'edited' }] }] });
  await act(async () => { await result.reload(); });
  expect(result.messages.map(value => value.id)).toEqual(Array.from({ length: 101 }, (_, i) => String(101 - i)));
  expect(result.messages.at(-1)?.content[0]?.text).toBe('edited');
  expect(result.before).toBe('1');
  expect(peekCloudConversation('actor')?.messages).toEqual(result.messages);
  expect(h.history).toHaveBeenCalledTimes(2);
});

it('ignores a delayed older private-chat page after the displayed history was reset', async () => {
  h.history.mockResolvedValueOnce({ messages: [{ id: 'new' }], before: '2', historyRevision: 'A' });
  await render();
  let finish!: (value: unknown) => void;
  h.history.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  let older!: Promise<void>;
  await act(async () => { older = result.loadOlder(); });
  h.history.mockResolvedValueOnce({ messages: [{ id: 'allowed' }], before: null, historyRevision: 'B' });
  await act(async () => { await result.reload(); });
  await act(async () => { finish({ messages: [{ id: 'no-longer-visible' }], before: null, historyRevision: 'A' }); await older; });
  expect(result.messages.map(value => value.id)).toEqual(['allowed']);
});

it.each(['success', 'failure'] as const)('releases stale pagination after a failed foreground refresh and older-page %s', async outcome => {
  h.history.mockResolvedValueOnce({ messages: [{ id: 'new' }], before: '2', historyRevision: 'A' });
  await render();
  let finish!: (value: unknown) => void;
  let fail!: (error: Error) => void;
  h.history.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
  let older!: Promise<void>;
  await act(async () => { older = result.loadOlder(); });
  expect(result.loadingOlder).toBe(true);
  h.history.mockRejectedValueOnce(new Error('NETWORK_ERROR'));
  await act(async () => { h.appStateListeners.forEach(listener => listener('active')); });
  await act(async () => {
    if (outcome === 'success') finish({ messages: [{ id: 'stale' }], before: null, historyRevision: 'A' });
    else fail(new Error('NETWORK_ERROR'));
    await older;
  });
  expect(result.loadingOlder).toBe(false);
  expect(result.status).toBe('ready');
  expect(result.messages.map(message => message.id)).toEqual(['new']);
  expect(result.before).toBe('2');
  h.history.mockResolvedValueOnce({ messages: [{ id: 'older' }], before: null, historyRevision: 'A' });
  await act(async () => { await result.loadOlder(); });
  expect(result.messages.map(message => message.id)).toEqual(['new', 'older']);
  expect(result.before).toBeNull();
});

it.each(['offline', 'revoked', 'updated'])('handles a late disk read after cloud conversation eviction when %s', async outcome => {
  const message = { id: 'saved', seq: '1', authorId: 'actor', author: { name: 'Writer', kind: 'bot' }, content: [{ type: 'text', text: 'Saved reply' }] };
  h.history.mockResolvedValueOnce({ messages: [message], before: null });
  await render();
  await act(async () => root.unmount());
  root = createRoot(document.createElement('div'));
  for (let i = 0; i < MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES; i++) {
    await cacheCloudConversation(`other-${i}`, { roomId: `room-${i}`, messages: [], before: null });
  }
  expect(peekCloudConversation('actor')).toBeNull();
  const fresh = { ...message, id: 'fresh', seq: '2' };
  if (outcome === 'updated') h.history.mockResolvedValueOnce({ messages: [fresh], before: null });
  else h.companionRoom.mockRejectedValueOnce(outcome === 'revoked' ? { status: 403 } : new Error('NETWORK_ERROR'));
  let release!: () => void;
  h.readGate = new Promise<void>(resolve => { release = resolve; });
  try {
    await render();
  } finally {
    h.readGate = null;
    await act(async () => { release(); });
  }
  expect(result.status).toBe(outcome === 'revoked' ? 'error' : 'ready');
  expect(result.messages).toEqual(outcome === 'revoked' ? [] : [outcome === 'updated' ? fresh : message]);
});

it('restores a saved cloud transcript across remount and process-cache loss, then purges revoked access', async () => {
  const message = { id: 'message', seq: '1', authorId: 'actor', author: { name: 'Writer', kind: 'bot' }, content: [{ type: 'text', text: 'Saved reply' }] };
  h.history.mockResolvedValue({ messages: [message], before: null });
  await render(); expect(result.messages).toEqual([message]);
  await act(async () => root.unmount());
  setMobileAuthOwner(null); peekCloudConversation('actor'); setMobileAuthOwner('owner');
  h.companionRoom.mockImplementation(() => new Promise(() => {}));
  root = createRoot(document.createElement('div')); await render();
  expect(result.status).toBe('ready'); expect(result.messages).toEqual([message]);
  h.history.mockRejectedValue({ status: 403 });
  await act(async () => result.reload());
  expect(result.messages).toEqual([]); expect(peekCloudConversation('actor')).toBeNull();
});

it('filters pre-clear cloud messages on reload and loadOlder, clamps before, and persists clearedAtMs', async () => {
  const clearAt = Date.parse('2026-08-10T00:10:00Z');
  const msg = (id: string, seq: string, createdAt: string) => ({
    id,
    seq,
    createdAt,
    authorId: 'actor',
    content: [{ type: 'text', text: id }],
  });
  h.companionClearBoundary.mockResolvedValueOnce(clearAt);
  h.history.mockResolvedValueOnce({
    messages: [
      msg('m3', '3', '2026-08-10T00:20:00Z'),
      msg('m2', '2', '2026-08-10T00:15:00Z'),
    ],
    before: '2',
    historyRevision: 'A',
  });
  await render();
  expect(result.messages.map(m => m.id)).toEqual(['m3', 'm2']);
  expect(result.before).toBe('2');
  expect(peekCloudConversation('actor')?.clearedAtMs).toBe(clearAt);

  h.history.mockResolvedValueOnce({
    messages: [
      msg('m1', '1', '2026-08-10T00:12:00Z'),
      msg('m0', '0', '2026-08-10T00:10:00Z'),
    ],
    before: '0',
    historyRevision: 'A',
  });
  await act(async () => { await result.loadOlder(); });
  expect(result.messages.map(m => m.id)).toEqual(['m3', 'm2', 'm1']);
  expect(result.before).toBeNull();

  const laterClear = Date.parse('2026-08-10T00:16:00Z');
  h.companionClearBoundary.mockResolvedValueOnce(laterClear);
  h.history.mockResolvedValueOnce({
    messages: [msg('m4', '4', '2026-08-10T00:25:00Z')],
    before: '4',
    historyRevision: 'A',
  });
  await act(async () => { await result.reload(); });
  expect(result.messages.map(m => m.id)).toEqual(['m4', 'm3']);
  expect(result.before).toBeNull();
  expect(peekCloudConversation('actor')?.clearedAtMs).toBe(laterClear);
});

it('retains the mounted cloud companion cache under memory pressure while evicting idle companions and reloading from disk', async () => {
  await cacheCloudConversation('idle-actor', {
    roomId: '00000000-0000-4000-8000-0000000000cc',
    before: null,
    messages: [{
      id: 'idle-1',
      seq: '1',
      authorId: 'u1',
      author: { kind: 'human', name: 'User' } as never,
      content: [{ type: 'text', text: 'idle message' } as never],
      createdAt: '2026-08-10T00:00:00Z',
    } as never],
  });
  h.history.mockResolvedValue({
    messages: [{
      id: 'active-1',
      seq: '1',
      authorId: 'u1',
      author: { kind: 'human', name: 'User' },
      content: [{ type: 'text', text: 'active message' }],
      createdAt: '2026-08-10T00:01:00Z',
    }],
    before: null,
  });

  await render();
  expect(result.status).toBe('ready');
  expect(peekCloudConversation('actor')?.roomId).toBe(ROOM);
  expect(peekCloudConversation('idle-actor')?.roomId).toBe('00000000-0000-4000-8000-0000000000cc');

  runMemoryPressureReleasers();

  expect(peekCloudConversation('actor')?.roomId).toBe(ROOM);
  expect(peekCloudConversation('idle-actor')).toBeNull();
  expect(result.messages.map(m => m.id)).toEqual(['active-1']);

  const reloaded = await readCloudConversation('idle-actor');
  expect(reloaded?.roomId).toBe('00000000-0000-4000-8000-0000000000cc');
  expect(reloaded?.messages.map(m => m.id)).toEqual(['idle-1']);
});
