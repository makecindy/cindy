import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const state = vi.hoisted(() => ({ root: '', boundaryPending: false, owner: { dataOwnerId: 'a', generation: 1 }, pin: vi.fn(), add: vi.fn(), remove: vi.fn() }));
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
import { chatSendJournal } from '../chatSendJournal.js';
import { createChatThreadIndexCache, THREAD_INDEX_CACHE_VERSION, type CachedRoomThreadIndex } from '../chatThreadIndexCache.js';
import { accessBotGroupOutbox } from '../botGroupOutboxStorage.js';
import { accessChatDisplayCache } from '../chatDisplayCache.js';

beforeEach(() => {
  state.boundaryPending = false;
  state.root = mkdtempSync(path.join(tmpdir(), 'cindy-chat-persistence-'));
  state.owner = { dataOwnerId: 'a', generation: 1 };
  state.pin.mockReset().mockResolvedValue(undefined); state.add.mockReset().mockResolvedValue('ref'); state.remove.mockReset().mockResolvedValue(1);
});
afterEach(() => rmSync(state.root, { recursive: true, force: true }));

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

it.each(['forget', 'revert', 'forget-again'] as const)('keeps the latest thread index after %s', async (action) => {
  const open = () => createChatThreadIndexCache('https://chat.example', () => 'actor-1', () => true);
  const cache = open();
  const index: CachedRoomThreadIndex = {
    version: THREAD_INDEX_CACHE_VERSION, roomId: 'room', cursor: '1', backfillComplete: true, entries: {},
  };
  cache.save('room', index);
  await cache.flush();

  const updated = { ...index, cursor: '2' };
  if (action === 'revert') cache.save('room', updated);
  else cache.forget('room');
  const previous = cache.flush();
  const latest = action === 'revert' ? index : updated;
  cache.save('room', latest);
  const saving = cache.flush();
  if (action === 'forget-again') cache.forget('room');
  await Promise.all([previous, saving, cache.flush()]);
  cache.dispose();

  const restarted = open();
  expect(await restarted.load('room')).toEqual(action === 'forget-again' ? null : latest);
  restarted.dispose();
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
  state.owner = { dataOwnerId: 'b', generation: 2 };
  expect(await restarted.load(roomId)).toBeNull();
  restarted.dispose();
  otherActor.dispose();
});

function narrowThreadIndex(roomId: string, cursor: string): CachedRoomThreadIndex {
  return { version: THREAD_INDEX_CACHE_VERSION, roomId, cursor, historyRevision: 'fixture-rev', backfillComplete: true, entries: {} };
}

function suspendNextThreadIndexRead(rejectRead = false) {
  let started!: () => void;
  let release!: () => void;
  const captured = new Promise<void>((resolve) => { started = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(readFile).mockImplementationOnce(async (file) => {
    if (typeof file !== 'string') throw new Error('Expected a cache file path');
    const oldBytes = readFileSync(file, 'utf8');
    started();
    await released;
    if (rejectRead) throw new Error('fixture read failed');
    return oldBytes;
  });
  return { captured, release };
}

it('does not deduplicate a return to A against a stale pre-B file read', async () => {
  const create = () => createChatThreadIndexCache('https://chat.example', () => 'thread-index-regression', () => true);
  const room = 'fixture-room';
  const a = narrowThreadIndex(room, '1');
  const b = narrowThreadIndex(room, '2');
  const original = create();
  original.save(room, a);
  await original.flush();
  original.dispose();

  const cache = create();
  const read = suspendNextThreadIndexRead();
  const loading = cache.load(room);
  await read.captured;
  cache.save(room, b);
  await cache.flush();
  const verifyB = create();
  expect(await verifyB.load(room)).toEqual(b);
  verifyB.dispose();

  cache.save(room, a);
  read.release();
  await loading;
  await cache.flush();
  const restarted = create();
  expect(await restarted.load(room)).toEqual(a);
  restarted.dispose();
  cache.dispose();
});

it.each([false, true])('keeps the latest memory view after a delayed disk read settles (reject=%s)', async (rejectRead) => {
  const create = () => createChatThreadIndexCache('https://chat.example', () => 'thread-index-memory', () => true);
  const room = 'fixture-room';
  const a = narrowThreadIndex(room, '1');
  const b = narrowThreadIndex(room, '2');
  const original = create();
  original.save(room, a);
  await original.flush();
  original.dispose();
  const cache = create();
  const read = suspendNextThreadIndexRead(rejectRead);
  const loading = cache.load(room);
  await read.captured;
  cache.save(room, b);
  await cache.flush();
  read.release();
  await loading;
  expect(cache.peek(room)).toEqual(b);
  cache.dispose();
});

it('does not invalidate a different room disk read when saving or forgetting another room', async () => {
  const create = () => createChatThreadIndexCache('https://chat.example', () => 'thread-index-two-rooms', () => true);
  const room = 'fixture-room';
  const otherRoom = 'fixture-other';
  const a = narrowThreadIndex(room, '1');
  const original = create();
  original.save(room, a);
  await original.flush();
  original.dispose();
  const cache = create();
  const read = suspendNextThreadIndexRead();
  const loading = cache.load(room);
  await read.captured;
  cache.save(otherRoom, narrowThreadIndex(otherRoom, '2'));
  cache.forget(otherRoom);
  read.release();
  expect(await loading).toEqual(a);
  await cache.flush();
  expect(cache.peek(room)).toEqual(a);
  cache.dispose();
});

it('does not let an evicted pre-commit read replace the durable write marker', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const create = () => createChatThreadIndexCache('https://chat.example', () => 'thread-index-eviction', () => true);
    const room = 'fixture-room';
    const a = narrowThreadIndex(room, '1');
    const b = narrowThreadIndex(room, '2');
    const seed = create();
    seed.save(room, a);
    await seed.flush();
    seed.dispose();

    const cache = create();
    cache.save(room, b);
    for (let i = 0; i < 24; i++) {
      const filler = 'fixture-filler-' + i;
      cache.save(filler, narrowThreadIndex(filler, '0'));
    }
    expect(cache.peek(room)).toBeUndefined();
    const read = suspendNextThreadIndexRead();
    const loading = cache.load(room);
    await read.captured;
    await cache.flush();
    read.release();
    await loading;
    cache.save(room, a);
    await cache.flush();
    const restarted = create();
    expect(await restarted.load(room)).toEqual(a);
    cache.dispose();
    restarted.dispose();
  } finally {
    vi.useRealTimers();
  }
});

it('still ignores a slow read after forgetting its room', async () => {
  const create = () => createChatThreadIndexCache('https://chat.example', () => 'thread-index-forgotten', () => true);
  const room = 'fixture-room';
  const old = create();
  old.save(room, narrowThreadIndex(room, '1'));
  await old.flush();
  old.dispose();

  const cache = create();
  const read = suspendNextThreadIndexRead();
  const loading = cache.load(room);
  await read.captured;
  cache.forget(room);
  read.release();
  expect(await loading).toBeNull();
  await cache.flush();
  expect(cache.peek(room)).toBeNull();
  const restarted = create();
  expect(await restarted.load(room)).toBeNull();
  cache.dispose();
  restarted.dispose();
});
