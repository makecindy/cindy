import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ root: '', boundaryPending: false, owner: { dataOwnerId: 'a', generation: 1 }, pin: vi.fn(), add: vi.fn(), remove: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: true } }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(state.root, state.owner.dataOwnerId, ...parts),
  getActiveAppSession: () => state.owner, isAppSessionBoundaryPending: () => state.boundaryPending,
  onAppSessionInvalidated: () => () => {},
}));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://chat.example' }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {} }) }));
vi.mock('../../cindy-media/blobStore.desktop.js', () => ({ parseBlobUrl: (url: string) => url === 'cindy-media://blob/held.png' ? { hash: 'held' } : null }));
vi.mock('../../cindy-media/ledger.js', () => ({ hasRef: async () => false, pinBlob: state.pin, addRef: state.add,
  removeRefById: state.remove, removeRefs: state.remove }));
import { chatLocalHistory } from '../chatLocalHistory.js';
import type { BotGroupDetail } from '../../../shared/botGroupChat.js';
import { createGroupThreadWrites, type GroupThreadWritePorts } from '../groupThreadWritesCore.js';
import { ChatResponseError } from '../chatServerErrors.js';
import { chatSendJournal } from '../chatSendJournal.js';
import { createChatThreadIndexCache, THREAD_INDEX_CACHE_VERSION, type CachedRoomThreadIndex } from '../chatThreadIndexCache.js';
import { accessBotGroupOutbox, commandBotGroupOutbox } from '../botGroupOutboxStorage.js';
import { accessChatDisplayCache } from '../chatDisplayCache.js';

beforeEach(() => {
  state.boundaryPending = false;
  state.root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-persistence-'));
  state.owner = { dataOwnerId: 'a', generation: 1 };
  state.pin.mockReset().mockResolvedValue(undefined); state.add.mockReset().mockResolvedValue('ref'); state.remove.mockReset().mockResolvedValue(1);
});
afterEach(() => rmSync(state.root, { recursive: true, force: true }));

function historyGroup(id: string, content: string): BotGroupDetail {
  const messages = [{ id: 'message-fixture', groupId: id, role: 'user', content, createdAt: 1, attachments: [] }];
  return {
    id, name: 'Room fixture', replyMode: 'all', speakingMode: 'auto', organizerBotId: null,
    projectDir: null, lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
    messages: messages as unknown as BotGroupDetail['messages'],
    members: [], plans: [], hasMoreBefore: false, round: { status: 'idle', speakers: [], canContinue: false },
  };
}

describe('room history cache', () => {
  let writes: number[];

  beforeEach(() => {
    writes = [];
    vi.useFakeTimers();
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      const bytes = typeof from === 'string' && from.startsWith(state.root + path.sep) && from.endsWith('.tmp')
        ? fs.statSync(from, { bigint: true }).size : undefined;
      rename(from, to);
      if (bytes !== undefined) writes.push(Number(bytes));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('does not replace the cache file on six identical saves', () => {
    const history = chatLocalHistory('https://chat.example', () => true);
    const room = 'same-room';
    const group = historyGroup(room, '中'.repeat(349_000));
    history.save(room, group);
    vi.advanceTimersByTime(500);
    expect(writes).toEqual([Buffer.byteLength(JSON.stringify({ version: 1, group }))]);
    writes.length = 0;
    for (let i = 0; i < 6; i++) {
      const copy = structuredClone(group);
      history.save(room, copy);
      expect(history.read(room)).toBe(copy);
    }
    vi.advanceTimersByTime(500);
    expect({ writes: writes.length, bytes: writes.reduce((total, bytes) => total + bytes, 0) }).toEqual({ writes: 0, bytes: 0 });
  });

  it('coalesces a burst of eight saves while every snapshot is immediately readable', () => {
    const history = chatLocalHistory('https://chat.example', () => true);
    const groups = Array.from({ length: 8 }, (_, i) => historyGroup('burst', `revision-${i}`));
    for (const group of groups) {
      history.save(group.id, group);
      expect(history.read(group.id)).toBe(group);
    }
    vi.advanceTimersByTime(500);
    expect(chatLocalHistory('https://chat.example', () => true).read('burst')).toEqual(groups.at(-1));
    expect({ writes: writes.length, bytes: writes.reduce((total, bytes) => total + bytes, 0) })
      .toEqual({ writes: 1, bytes: Buffer.byteLength(JSON.stringify({ version: 1, group: groups.at(-1) })) });
  });

  it('reads a pending snapshot after its recent entry is evicted', () => {
    const endpoint = 'https://chat.example';
    const history = chatLocalHistory(endpoint, () => true);
    const old = historyGroup('room', 'old');
    const updated = historyGroup(old.id, 'new');
    history.save(old.id, old);
    history.flush();
    history.save(old.id, updated);
    for (let i = 0; i < 33; i++) {
      const other = historyGroup(`other-${i}`, 'different room');
      history.save(other.id, other);
    }
    expect(chatLocalHistory(endpoint, () => true).read(old.id)).toEqual(old);
    expect(history.read(old.id)).toBe(updated);
    history.flush();
    expect(history.read(old.id)).toBe(updated);
    expect(chatLocalHistory(endpoint, () => true).read(old.id)).toEqual(updated);
  });

  it('retries the same snapshot after a failed atomic replacement', () => {
    const endpoint = 'https://chat.example';
    const history = chatLocalHistory(endpoint, () => true);
    const old = historyGroup('room', 'old');
    const updated = historyGroup(old.id, 'new');
    history.save(old.id, old);
    history.flush();
    writes.length = 0;
    vi.mocked(fs.renameSync).mockImplementationOnce(() => { throw new Error('temporary rename failure'); });
    history.save(old.id, updated);
    history.flush();
    expect(writes).toEqual([]);
    expect(history.read(old.id)).toBe(updated);
    expect(chatLocalHistory(endpoint, () => true).read(old.id)).toEqual(old);
    history.save(old.id, structuredClone(updated));
    vi.advanceTimersByTime(500);
    expect(writes).toHaveLength(1);
    expect(chatLocalHistory(endpoint, () => true).read(old.id)).toEqual(updated);
    expect(readdirSync(state.root, { recursive: true }).some(file => String(file).endsWith('.tmp'))).toBe(false);
  });

  it('cancels forgotten snapshots and removes the committed file and its backup', () => {
    const endpoint = 'https://chat.example';
    const onForget = vi.fn();
    const history = chatLocalHistory(endpoint, () => true, onForget);
    const group = historyGroup('room', 'saved');
    history.save(group.id, group);
    history.flush();
    const file = readdirSync(state.root, { recursive: true }).find(entry => String(entry).endsWith('.json'))!;
    const stored = path.join(state.root, String(file));
    fs.copyFileSync(stored, stored + '.bak');
    const schedule = vi.spyOn(globalThis, 'setTimeout');
    history.save(group.id, historyGroup(group.id, 'queued'));
    const staleCommit = schedule.mock.lastCall![0];
    schedule.mockRestore();
    writes.length = 0;
    history.forget(group.id);
    history.forget(group.id);
    history.flush();
    vi.advanceTimersByTime(500);
    expect(writes).toEqual([26, 26]);
    expect(onForget).toHaveBeenCalledExactlyOnceWith(group.id);
    expect(history.read(group.id)).toBeNull();
    expect(chatLocalHistory(endpoint, () => true).read(group.id)).toBeNull();
    expect(fs.existsSync(stored + '.bak')).toBe(false);
    history.save(group.id, group);
    staleCommit();
    expect(writes).toEqual([26, 26]);
    history.flush();
    expect(chatLocalHistory(endpoint, () => true).read(group.id)).toEqual(group);
  });

  it('releases room metadata after restoring and evicting forgotten rooms', () => {
    const history = chatLocalHistory('https://chat.example', () => true);
    const rooms = Array.from({ length: 96 }, (_, index) => `restored-room-${index}`);
    const roomIds = new Set(rooms);
    const roomMaps = new Set<Map<unknown, unknown>>();
    const set = Map.prototype.set;
    const record = vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, key, value) {
      if (typeof key === 'string' && roomIds.has(key)) roomMaps.add(this);
      return set.call(this, key, value);
    });
    try {
      for (const room of rooms) {
        const group = historyGroup(room, 'restored');
        history.save(room, group);
        history.flush();
        history.forget(room);
        expect(history.read(room)).toBeNull();
        history.save(room, group);
        history.flush();
      }
      const evicted = rooms.slice(0, -32);
      const maps = [...roomMaps];
      const retained = evicted.filter(room => maps.some(map => map.has(room)));
      expect(history.listRooms()).toEqual(rooms.slice(-32));
      expect(retained).toHaveLength(0);
    } finally {
      record.mockRestore();
      history.dispose();
    }
  });

  it('flushes current rooms and discards pending writes on owner change or disposal', () => {
    const endpoint = 'https://chat.example';
    const owner = state.owner;
    const history = chatLocalHistory(endpoint, () => state.owner === owner);
    const group = historyGroup('room', 'saved');
    history.save(group.id, group);
    history.flush();
    writes.length = 0;
    history.save(group.id, historyGroup(group.id, 'old owner'));
    state.owner = { dataOwnerId: 'b', generation: 2 };
    history.flush();
    expect(history.read(group.id)).toBeNull();
    const other = chatLocalHistory(endpoint, () => true);
    other.save(group.id, group);
    other.dispose();
    other.save(group.id, group);
    other.flush();
    vi.advanceTimersByTime(500);
    expect(writes).toEqual([]);
    expect(other.read(group.id)).toBeNull();
    expect(chatLocalHistory(endpoint, () => true).read(group.id)).toBeNull();
    state.owner = owner;
    expect(chatLocalHistory(endpoint, () => true).read(group.id)).toEqual(group);
  });

  it('keeps the last accepted snapshot when a save exceeds 8 MiB', () => {
    const history = chatLocalHistory('https://chat.example', () => true);
    const cap = 8 * 1024 * 1024;
    const empty = historyGroup('room', '');
    const exact = historyGroup(empty.id, 'x'.repeat(cap - Buffer.byteLength(JSON.stringify({ version: 1, group: empty }))));
    const oversized = historyGroup(empty.id, exact.messages[0].content + 'x');
    history.save(exact.id, exact);
    history.save(oversized.id, oversized);
    expect(history.read(exact.id)).toBe(exact);
    history.flush();
    expect(writes).toEqual([cap]);
  });
});

it('fences warm room history on forget and owner changes', () => {
  const owner = state.owner;
  const current = () => owner === state.owner;
  const forgotten = vi.fn();
  const history = chatLocalHistory('https://chat.example', current, forgotten);
  const group: BotGroupDetail = { id: 'room', name: 'Room', replyMode: 'all', speakingMode: 'auto', organizerBotId: null,
    projectDir: null, lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
    messages: [], members: [], plans: [], hasMoreBefore: false, round: { status: 'idle', speakers: [], canContinue: false } };
  history.save('room', group);
  expect(history.read('room')).toBe(group);
  history.forget('room');
  history.forget('room');
  expect(forgotten.mock.calls).toEqual([['room']]);
  expect(history.read('room')).toBeNull();
  expect(chatLocalHistory('https://chat.example', current).read('room')).toBeNull();
  history.save('room', group);
  state.owner = { dataOwnerId: 'b', generation: 2 };
  expect(history.read('room')).toBeNull();
});

it('restores display snapshots, removes them durably and rejects late writes from another login', () => {
  const owner = state.owner;
  const value = { messages: [{ id: 'saved-message', text: 'saved' }] };
  accessChatDisplayCache({ action: 'write', key: 'companion:bot', owner, value });
  expect(accessChatDisplayCache({ action: 'read', key: 'companion:bot', owner })).toEqual(value);
  accessChatDisplayCache({ action: 'remove', key: 'companion:bot', owner });
  expect(accessChatDisplayCache({ action: 'read', key: 'companion:bot', owner })).toBeNull();
  accessChatDisplayCache({ action: 'write', key: 'groups', owner, value });
  state.owner = { dataOwnerId: 'b', generation: 2 };
  expect(() => accessChatDisplayCache({ action: 'read', key: 'groups', owner })).toThrow('OWNER_CHANGED');
  expect(() => accessChatDisplayCache({ action: 'write', key: 'groups', owner, value })).toThrow('OWNER_CHANGED');
  expect(accessChatDisplayCache({ action: 'read', key: 'groups', owner: state.owner })).toBeNull();
  state.owner = { dataOwnerId: owner.dataOwnerId, generation: 3 };
  expect(() => accessChatDisplayCache({ action: 'remove', key: 'groups', owner })).toThrow('OWNER_CHANGED');
  expect(accessChatDisplayCache({ action: 'read', key: 'groups', owner: state.owner })).toEqual(value);
});

it('rejects another display cache owner even at the same generation', () => {
  const owner = { ...state.owner, dataOwnerId: 'b' };
  expect(() => accessChatDisplayCache({ action: 'read', key: 'groups', owner })).toThrow('OWNER_CHANGED');
});

it('uses the delegated owner generation for client display snapshots while retaining local owner boundaries', () => {
  let hostOwner = { dataOwnerId: 'a', ownerGeneration: 7 };
  const readRequestOwner = () => hostOwner;
  const request = { key: 'groups', owner: { dataOwnerId: 'a', generation: 7 } };
  accessChatDisplayCache({ ...request, action: 'write', value: 'saved' }, readRequestOwner);
  expect(accessChatDisplayCache({ ...request, action: 'read' }, readRequestOwner)).toBe('saved');
  expect(accessChatDisplayCache({ ...request, owner: state.owner, action: 'read' })).toBe('saved');
  state.boundaryPending = true;
  expect(() => accessChatDisplayCache({ ...request, action: 'remove' }, readRequestOwner)).toThrow('OWNER_CHANGED');
  state.boundaryPending = false;
  hostOwner = { dataOwnerId: 'b', ownerGeneration: 7 };
  expect(() => accessChatDisplayCache({ ...request, action: 'read' }, readRequestOwner)).toThrow('OWNER_CHANGED');
  hostOwner = { dataOwnerId: 'a', ownerGeneration: 7 };
  hostOwner = { ...hostOwner, ownerGeneration: 8 };
  expect(() => accessChatDisplayCache({ ...request, action: 'read' }, readRequestOwner)).toThrow('OWNER_CHANGED');
  const currentRequest = { ...request, owner: { dataOwnerId: 'a', generation: 8 } };
  expect(accessChatDisplayCache({ ...currentRequest, action: 'read' }, readRequestOwner)).toBe('saved');
  state.owner = { dataOwnerId: 'b', generation: 2 };
  expect(() => accessChatDisplayCache({ ...currentRequest, action: 'write', value: 'replacement' }, readRequestOwner)).toThrow('OWNER_CHANGED');
  state.owner = { dataOwnerId: 'a', generation: 3 };
  accessChatDisplayCache({ ...currentRequest, action: 'remove' }, readRequestOwner);
  expect(accessChatDisplayCache({ ...currentRequest, action: 'read' }, readRequestOwner)).toBeNull();
});

it('holds display cache reads, writes and removal during an account boundary', () => {
  const request = { key: 'groups', owner: state.owner };
  accessChatDisplayCache({ ...request, action: 'write', value: 'original' });
  state.boundaryPending = true;
  expect(() => accessChatDisplayCache({ ...request, action: 'read' })).toThrow('OWNER_CHANGED');
  expect(() => accessChatDisplayCache({ ...request, action: 'write', value: 'replacement' })).toThrow('OWNER_CHANGED');
  expect(() => accessChatDisplayCache({ ...request, action: 'remove' })).toThrow('OWNER_CHANGED');
  state.boundaryPending = false;
  expect(accessChatDisplayCache({ ...request, action: 'read' })).toBe('original');
});

it('limits each serialized display snapshot to 8 MiB and preserves the last accepted value', () => {
  const request = { key: 'groups', owner: state.owner };
  const value = 'x'.repeat(8 * 1024 * 1024 - 2);
  accessChatDisplayCache({ ...request, action: 'write', value });
  expect(() => accessChatDisplayCache({ ...request, action: 'write', value: value + 'x' })).toThrow('CACHE_TOO_LARGE');
  expect(accessChatDisplayCache({ ...request, action: 'read' })).toBe(value);
});

it('replays the frozen intent after restart, compacts its receipt and fences another owner', () => {
  const owner = state.owner;
  const current = () => state.owner === owner;
  const journal = chatSendJournal('https://chat.example', current);
  const intent = { route: '/conversations/room/messages', body: { operationId: 'client-a', mentions: ['original-recipient'], content: [{ type: 'text', text: 'saved' }] } };
  journal.save('send', 'signature', intent);
  const restarted = chatSendJournal('https://chat.example', current);
  expect(restarted.read('send', 'signature')).toMatchObject({ intent });
  expect(() => restarted.read('send', 'changed')).toThrow('INVALID_INPUT');
  restarted.confirm('send', 'signature', 'server-message');
  expect(chatSendJournal('https://chat.example', current).read('send', 'signature')).toMatchObject({ receipt: 'server-message' });
  state.owner = { dataOwnerId: 'b', generation: 2 };
  expect(() => restarted.save('late', 'signature', intent)).toThrow('OWNER_CHANGED');
  expect(chatSendJournal('https://chat.example', () => true).read('send', 'signature')).toBeNull();
});

it('keeps unresolved thread posts on disk across restarts and drops only definitively refused intents', async () => {
  const groupId = '40000000-0000-4000-8000-000000000211';
  const rootId = '40000000-0000-4000-8000-000000000212';
  const input = { groupId, rootId, text: 'Hello', clientId: 'thread-retry', mentions: { all: false, botIds: [] } };
  const api = vi.fn().mockRejectedValueOnce(new ChatResponseError('TIMEOUT', 408))
    .mockResolvedValueOnce({ id: 'stored' }).mockRejectedValueOnce(new ChatResponseError('TOPIC_LOCKED', 409))
    .mockResolvedValueOnce({ id: 'after-unlock' });
  const resolveReply = vi.fn().mockResolvedValueOnce({ recipients: ['original'] }).mockResolvedValue({ recipients: ['new'] });
  const start = (endpoint = 'https://chat.example') => createGroupThreadWrites({
    journal: { endpoint, current: () => true }, self: () => 'self', resolveGroup: async () => groupId,
    replySnapshot: () => undefined, resolveReply, namedBroadcastMentions: () => ({}), caps: () => ({}),
    api, changed: vi.fn(),
  } as unknown as GroupThreadWritePorts);
  await expect(start().reply(input)).rejects.toThrow('TIMEOUT');
  await expect(start().reply({ ...input, text: 'changed' })).rejects.toThrow('INVALID_INPUT');
  expect(await start().reply(input)).toEqual({ messageId: 'stored' });
  expect(api.mock.calls[1]).toEqual(api.mock.calls[0]);
  expect(resolveReply).toHaveBeenCalledOnce();
  expect(await start().reply(input)).toEqual({ messageId: 'stored' });
  expect(api).toHaveBeenCalledTimes(2);
  const other = 'https://other.example';
  await expect(start(other).reply(input)).rejects.toThrow('TOPIC_LOCKED');
  expect(await start(other).reply(input)).toEqual({ messageId: 'after-unlock' });
  expect(resolveReply).toHaveBeenCalledTimes(3);
  expect(await start().reply(input)).toEqual({ messageId: 'stored' });
  expect(api).toHaveBeenCalledTimes(4);
});

it('restores independent queued messages and holds media until a durable removal', async () => {
  const owner = state.owner;
  const entry = { input: { groupId: 'room', clientId: 'client-a', text: 'saved', mentions: { all: false, botIds: [] } }, createdAt: 1,
    draft: 'saved', signature: 'saved', attachmentScope: 'room', after: 0, tracked: [], attachments: [],
    status: 'sending' as const, files: [{ url: 'cindy-media://blob/held.png' }] };
  await accessBotGroupOutbox({ action: 'put', owner, entry });
  await accessBotGroupOutbox({ action: 'put', owner, entry: { ...entry, input: { ...entry.input, clientId: 'client-b' }, files: [] } });
  expect(state.pin).toHaveBeenCalledWith('held', expect.anything());
  expect(await accessBotGroupOutbox({ action: 'list', owner })).toHaveLength(2);
  await accessBotGroupOutbox({ action: 'remove', owner, groupId: 'room', clientId: 'client-a' });
  expect((await accessBotGroupOutbox({ action: 'list', owner })).map(row => row.input.clientId)).toEqual(['client-b']);
  expect(state.remove).toHaveBeenCalled();
  state.owner = { dataOwnerId: 'b', generation: 2 };
  await expect(accessBotGroupOutbox({ action: 'put', owner, entry })).rejects.toThrow('OUTBOX_OWNER_CHANGED');
  expect(await accessBotGroupOutbox({ action: 'list', owner: state.owner })).toEqual([]);
});

it('persists a confirmed Host send when Embedded loads a row left pending', async () => {
  const owner = state.owner;
  const input = { groupId: '00000000-0000-4000-8000-000000000001', text: 'saved', clientId: 'client-a', mentions: { all: false, botIds: [] } };
  const pending = { input, createdAt: 1, draft: input.text, signature: 'draft-signature', attachmentScope: input.groupId, after: 0,
    tracked: [], attachments: [], status: 'sending', files: [], coordinated: true, entryRevision: 1, queueOrdinal: 1,
    enqueueOperationId: 'enqueue-a', deliveryPending: true };
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const root = path.join(state.root, owner.dataOwnerId, 'bot-group-outbox');
  const filename = path.join(root, `${hash(JSON.stringify([input.groupId, input.clientId]))}.json`);
  mkdirSync(root, { recursive: true });
  writeFileSync(filename, JSON.stringify(pending));
  const journal = chatSendJournal('https://chat.example', () => state.owner === owner);
  journal.confirm(JSON.stringify([input.groupId, input.clientId, null]), hash(JSON.stringify(input)), 'server-message');

  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const snapshot = await commandBotGroupOutbox(sender, { owner, action: 'snapshot' });

  expect(snapshot.entries).toMatchObject([{ status: 'sent', messageId: 'server-message' }]);
  const saved = JSON.parse(readFileSync(filename, 'utf8'));
  expect(saved).toMatchObject({ status: 'sent', messageId: 'server-message', entryRevision: 1, queueOrdinal: 1 });
  expect(saved).not.toHaveProperty('deliveryPending');
});

it('restores a companion broadcast unchanged for a lost-receipt retry', async () => {
  const owner = state.owner;
  const input = { groupId: 'room', clientId: 'broadcast-a', text: '@All teammates hello',
    mentions: { all: false, allBots: true, botIds: [] } };
  const entry = { input, createdAt: 1, draft: input.text, signature: 'broadcast-signature',
    attachmentScope: 'room', after: 0, tracked: [], attachments: [], status: 'sending' as const, files: [] };
  await accessBotGroupOutbox({ action: 'put', owner, entry });
  const journal = chatSendJournal<{ input: typeof input }>('https://chat.example', () => state.owner === owner);
  journal.save(input.clientId, entry.signature, { input });
  const [restored] = await accessBotGroupOutbox({ action: 'list', owner });
  expect(restored!.input).toEqual(input);
  const restarted = chatSendJournal<{ input: typeof input }>('https://chat.example', () => state.owner === owner);
  expect(restarted.read(restored!.input.clientId, restored!.signature as string)?.intent?.input).toEqual(restored!.input);
  restarted.confirm(restored!.input.clientId, restored!.signature as string, 'broadcast-receipt');
  expect(chatSendJournal('https://chat.example', () => state.owner === owner)
    .read(restored!.input.clientId, restored!.signature as string)).toMatchObject({ receipt: 'broadcast-receipt' });
});

it('forgets only matching room entries while preserving confirmed receipts and other rooms', () => {
  const owner = state.owner;
  const journal = chatSendJournal<{ text: string }>('https://chat.example', () => state.owner === owner);
  journal.save('k-room-a', 'sig-a', { text: 'a' }, 'room-a');
  journal.save('k-room-b', 'sig-b', { text: 'b' }, 'room-b');
  journal.save('k-confirmed', 'sig-c', { text: 'c' }, 'room-a');
  journal.confirm('k-confirmed', 'sig-c', 'receipt-c');

  journal.forgetRoom('room-a');
  expect(journal.read('k-room-a', 'sig-a')).toBeNull();
  expect(journal.read('k-room-b', 'sig-b')).toMatchObject({ intent: { text: 'b' } });
  expect(journal.read('k-confirmed', 'sig-c')).toMatchObject({ receipt: 'receipt-c' });

  journal.forgetRoom('room-b');
  expect(journal.read('k-room-b', 'sig-b')).toBeNull();
  expect(journal.read('k-confirmed', 'sig-c')).toMatchObject({ receipt: 'receipt-c' });
});

it('reads only pending sends of the forgotten room and skips directory scans on a warm journal', () => {
  const journal = chatSendJournal('https://chat.example', () => true);
  journal.save('a', 's', {}, 'first');
  journal.save('b', 's', {}, 'second');
  journal.save('c', 's', {}, 'first');
  journal.confirm('c', 's', 'sent');
  journal.save('d', 's', {}, 'first');
  journal.save('d', 's', {}, 'second');
  const reads = vi.spyOn(fs, 'readFileSync');
  const listings = vi.spyOn(fs, 'readdirSync');
  const stats = vi.spyOn(fs, 'statSync');
  try {
    journal.forgetRoom('first');
    expect(reads).toHaveBeenCalledTimes(1);
    expect(listings).not.toHaveBeenCalled();
    expect(stats.mock.calls.filter(([file]) => String(file).endsWith('.json'))).toHaveLength(0);
    journal.forgetRoom('first');
    expect(reads).toHaveBeenCalledTimes(1);
    expect(listings).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
  expect(journal.read('a', 's')).toBeNull();
  expect(journal.read('b', 's')).toMatchObject({ roomId: 'second' });
  expect(journal.read('c', 's')).toMatchObject({ receipt: 'sent' });
  expect(journal.read('d', 's')).toMatchObject({ roomId: 'second' });
});

function changeJournalDirectoryTimestamp(endpoint: string) {
  const root = path.join(state.root, state.owner.dataOwnerId, 'chat-send-journal', createHash('sha256').update(endpoint).digest('hex'));
  fs.utimesSync(root, 1, 1);
}

it('rebuilds room membership from disk after restart or an independent atomic write', () => {
  const current = () => true;
  const first = chatSendJournal('https://chat.example', current);
  first.save('a', 's', {}, 'first');
  first.save('b', 's', {}, 'second');
  const restarted = chatSendJournal('https://chat.example', current);
  restarted.forgetRoom('first');
  expect(first.read('a', 's')).toBeNull();
  first.save('b', 's', {}, 'third');
  first.save('c', 's', {}, 'second');
  changeJournalDirectoryTimestamp('https://chat.example');
  restarted.save('d', 's', {}, 'second');
  restarted.forgetRoom('second');
  expect(first.read('b', 's')).toMatchObject({ roomId: 'third' });
  expect(first.read('c', 's')).toBeNull();
  expect(first.read('d', 's')).toBeNull();
});

it('leaves the owner check to the first journal operation when room preloading is disabled', () => {
  const current = vi.fn(() => true);
  const journal = chatSendJournal('https://chat.example', current, { preloadRooms: false });
  expect(journal.roomIndexPreload).toBeUndefined();
  expect(current).not.toHaveBeenCalled();
  journal.read('a', 's');
  expect(current).toHaveBeenCalledOnce();
});

it('preloads an existing journal without scanning on the first room cleanup', async () => {
  const writer = chatSendJournal('https://chat.example', () => true);
  for (let i = 0; i < 12; i++) writer.save(String(i), 's', {}, i < 2 ? 'first' : 'second');
  const reads = vi.spyOn(fs, 'readFileSync');
  const listings = vi.spyOn(fs, 'readdirSync');
  try {
    const journal = chatSendJournal('https://chat.example', () => true, { preloadRooms: true });
    await journal.roomIndexPreload;
    journal.forgetRoom('first');
    expect(listings).not.toHaveBeenCalled();
    expect(reads).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
  }
  expect(writer.read('0', 's')).toBeNull();
  expect(writer.read('1', 's')).toBeNull();
  expect(writer.read('2', 's')).toMatchObject({ roomId: 'second' });
});

it('discards a preload when the journal changes and never cleans a stale owner', async () => {
  const owner = state.owner;
  const writer = chatSendJournal('https://chat.example', () => true);
  writer.save('a', 's', {}, 'first');
  const journal = chatSendJournal('https://chat.example', () => state.owner === owner, { preloadRooms: true });
  writer.save('b', 's', {}, 'first');
  changeJournalDirectoryTimestamp('https://chat.example');
  await journal.roomIndexPreload;
  journal.forgetRoom('first');
  expect(writer.read('b', 's')).toBeNull();
  writer.save('c', 's', {}, 'second');
  state.owner = { dataOwnerId: 'b', generation: 2 };
  expect(() => journal.forgetRoom('second')).toThrow('OWNER_CHANGED');
  expect(writer.read('c', 's')).toMatchObject({ roomId: 'second' });
});

it('persists room thread index across restarts, fences owners and removes revoked rooms', async () => {
  const owner = state.owner;
  const current = () => state.owner === owner;
  const roomId = '10000000-0000-4000-8000-000000000099';
  const index: CachedRoomThreadIndex = {
    version: THREAD_INDEX_CACHE_VERSION,
    roomId,
    historyRevision: 'gen-1',
    cursor: '300',
    backfillComplete: true,
    deletedRootIds: ['20000000-0000-4000-8000-000000000099'],
    entries: {
      '20000000-0000-4000-8000-000000000010': {
        summary: {
          rootId: '20000000-0000-4000-8000-000000000010',
          rootAuthorName: 'Alice',
          rootAuthorBotId: 'alice',
          rootText: 'Persisted thread topic',
          rootCreatedAt: 1_700_000_000_000,
          replyCount: 3,
          unread: { count: 0, mentioned: false },
          following: true,
          participated: true,
          lastReply: { authorName: 'Me', text: 'Done', createdAt: 1_700_000_005_000 },
        },
        hydratedReplyCount: 3,
        rootResolved: true,
        latestSeq: '42',
      },
    },
  };
  const cache = createChatThreadIndexCache('https://chat.example', () => 'actor-1', current);
  cache.save(roomId, index);
  await cache.flush();
  cache.dispose();

  const restarted = createChatThreadIndexCache('https://chat.example', () => 'actor-1', current);
  expect(await restarted.load(roomId)).toEqual(index);
  const otherActor = createChatThreadIndexCache('https://chat.example', () => 'actor-2', current);
  expect(await otherActor.load(roomId)).toBeNull();
  restarted.forget(roomId);
  await restarted.flush();
  expect(await createChatThreadIndexCache('https://chat.example', () => 'actor-1', current).load(roomId)).toBeNull();
  const legacyDir = path.join(state.root, owner.dataOwnerId, 'chat-thread-index');
  const legacyCache = createChatThreadIndexCache('https://chat.example', () => 'actor-1', current);
  legacyCache.save(roomId, index);
  await legacyCache.flush();
  const [subDir] = readdirSync(legacyDir);
  const [file] = readdirSync(path.join(legacyDir, subDir!));
  writeFileSync(path.join(legacyDir, subDir!, file!), JSON.stringify({ ...index, version: 1 }));
  expect(await createChatThreadIndexCache('https://chat.example', () => 'actor-1', current).load(roomId)).toBeNull();
  legacyCache.dispose();
  const writer = { live: true };
  const guarded = createChatThreadIndexCache('https://chat.example', () => 'actor-3', current, 'guarded-thread-index');
  guarded.save(roomId, index, () => writer.live);
  guarded.save(roomId, { ...index, cursor: '300' });
  writer.live = false;
  await guarded.flush();
  expect(existsSync(path.join(state.root, owner.dataOwnerId, 'guarded-thread-index'))).toBe(false);
  expect(guarded.peek(roomId)).toBeUndefined();
  guarded.save(roomId, { ...index, cursor: '301' }, () => true);
  await guarded.flush();
  expect(await createChatThreadIndexCache('https://chat.example', () => 'actor-3', current, 'guarded-thread-index').load(roomId))
    .toEqual({ ...index, cursor: '301' });
  guarded.dispose();

  const revocable = createChatThreadIndexCache('https://chat.example', () => 'actor-4', current, 'revoked-thread-index');
  const onDisk = () => createChatThreadIndexCache('https://chat.example', () => 'actor-4', current, 'revoked-thread-index').load(roomId);
  revocable.save(roomId, index);
  expect(revocable.peek(roomId)).toEqual(index);
  await revocable.flush();
  const peeked = { live: true };
  revocable.save(roomId, { ...index, cursor: '400' }, () => peeked.live);
  peeked.live = false;
  expect(revocable.peek(roomId)).toBeUndefined();
  const loaded = { live: true };
  revocable.save(roomId, { ...index, cursor: '401' }, () => loaded.live);
  loaded.live = false;
  expect(await revocable.load(roomId)).toEqual(index);
  const derived = { live: true };
  revocable.save(roomId, { ...index, cursor: '402' }, () => derived.live);
  derived.live = false;
  revocable.save(roomId, { ...index, cursor: '403' });
  expect(revocable.peek(roomId)).toBeUndefined();
  await revocable.flush();
  expect(await onDisk()).toEqual(index);
  revocable.save(roomId, { ...index, cursor: '404' });
  expect(revocable.peek(roomId)?.cursor).toBe('404');
  await revocable.flush();
  expect((await onDisk())?.cursor).toBe('404');
  revocable.dispose();
  state.owner = { dataOwnerId: 'b', generation: 2 };
  expect(await restarted.load(roomId)).toBeNull();
  restarted.dispose();
  otherActor.dispose();
});
