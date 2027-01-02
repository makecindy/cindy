import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { HISTORY_DISK_DOCUMENT_BUDGET_BYTES } from '@/session/historyDiskStore';

const ioState = vi.hoisted(() => ({
  files: new Map<string, string>(),
  readCount: 0,
  filesCount: 0,
}));

vi.mock('@/session/historyDiskStoreExpo', () => ({
  createHistoryDiskIO: () => ({
    read: async (name: string) => {
      ioState.readCount += 1;
      return ioState.files.get(name) ?? null;
    },
    write: async (name: string, value: string) => {
      ioState.files.set(name, value);
    },
    remove: async (name: string) => {
      ioState.files.delete(name);
    },
    files: async () => {
      ioState.filesCount += 1;
      return [...ioState.files.keys()];
    },
  }),
}));

vi.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'sha256' },
  digestStringAsync: async (algorithm: string, text: string) =>
    createHash(algorithm).update(text).digest('hex'),
}));

vi.mock('@/config/env', () => ({
  getActiveMobileSessionRealm: () => 'global',
}));

vi.mock('@/chat/chatServerMediaCache', () => ({
  forgetChatServerMediaRoom: vi.fn(),
}));

import {
  cacheChatMessages,
  cacheChatThreadIndex,
  flushChatMessageCache,
  forgetChatMessages,
  peekChatMessages,
  peekChatThreadIndex,
  prefetchChatMessages,
  readChatMessages,
  readChatThreadIndex,
  type CachedChatPage,
  type CachedChatThreadIndex,
} from '@/chat/chatMessageCache';
import {
  cacheCloudConversation,
  peekCloudConversation,
  readCloudConversation,
  type CachedCloudConversation,
} from '@/chat/cloudConversationCache';
import { runMemoryPressureReleasers } from '@/session/memoryPressureRegistry';
import {
  clearHistoryDisk,
  historyDiskAuthority,
  writeConversationDisk,
} from '@/session/remoteHistoryDiskCache';

function makeCloudPage(roomId: string, text: string): CachedCloudConversation {
  return {
    roomId,
    before: null,
    historyRevision: `rev-${text}`,
    messages: [{
      id: `m-${text}`,
      seq: '1',
      authorId: 'bot',
      author: { kind: 'bot', name: 'Cloud' },
      content: [{ type: 'text', text }],
      createdAt: '2026-12-21T00:00:00Z',
      deleted: false,
      threadRootId: null,
    }],
  };
}

function makeChatPage(roomId: string, text: string): CachedChatPage {
  return {
    version: 1,
    self: 'u-1',
    actors: [{ id: 'u-1', kind: 'human', externalId: 'ext-1', name: 'Me', avatar: null, homeDeviceId: null }],
    page: {
      snapshot: {
        room: {
          id: roomId,
          kind: 'group',
          name: `Room ${roomId}`,
          revision: 1,
          archived: false,
          created_at: '2026-12-21T00:00:00Z',
          updated_at: '2026-12-21T00:00:00Z',
          response_mode: 'all',
          speaking_mode: 'auto',
        },
        members: [{
          id: 'u-1',
          kind: 'human',
          name: 'Me',
          state: 'joined',
          ownerActorId: 'u-1',
          ownerName: 'Me',
          avatar: null,
          role: 'member',
        }],
        messages: [],
        cursor: '1',
      },
      before: null,
      messages: [{
        id: `m-${text}`,
        seq: '1',
        authorId: 'u-1',
        author: { kind: 'human', name: 'Me' },
        content: [{ type: 'text', text }],
        createdAt: '2026-12-21T00:00:00Z',
        deleted: false,
        threadRootId: null,
      }],
    },
  };
}

function makeThreadIndex(roomId: string, revision: string): CachedChatThreadIndex {
  return {
    version: 1,
    roomId,
    cursor: '1',
    revision,
    mentionVersion: 'v1',
    result: {
      messages: [],
      roots: {},
      retryRoots: [],
      pendingEdits: new Set<string>(),
    },
  };
}

function readIndexEntries(): Record<string, { file: string; bytes: number; accessed: number }> {
  const raw = ioState.files.get('index.json');
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, { file: string; bytes: number; accessed: number }>;
}

describe('conversation cache disk residency under real HistoryDiskStore 512 MiB budget', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T08:00:00.000Z'));
  });

  afterEach(async () => {
    await clearHistoryDisk();
    setMobileAuthOwner(null);
    ioState.files.clear();
    ioState.readCount = 0;
    ioState.filesCount = 0;
    vi.useRealTimers();
  });

  it('retains disk-evicted cloud conversations, chat pages, and thread indices offline while evicting still-resident entries with zero disk IO', async () => {
    const headroomBytes = 12_288;
    ioState.files.set('view-filler.json', '{}');
    ioState.files.set('index.json', JSON.stringify({
      filler: {
        file: 'view-filler.json',
        bytes: HISTORY_DISK_DOCUMENT_BUDGET_BYTES - headroomBytes,
        accessed: Date.now() + 3_600_000,
      },
    }));

    setMobileAuthOwner('u-residency');

    await cacheCloudConversation('actor-evicted', makeCloudPage('cloud-evicted', 'evicted-cloud'));
    await cacheChatMessages('room-evicted', makeChatPage('room-evicted', 'evicted-page'));
    cacheChatThreadIndex('room-evicted', makeThreadIndex('room-evicted', 'rev-evicted'));
    await flushChatMessageCache();

    vi.advanceTimersByTime(10_000);

    await cacheCloudConversation('actor-resident', makeCloudPage('cloud-resident', 'resident-cloud'));
    await cacheChatMessages('room-resident', makeChatPage('room-resident', 'resident-page'));
    cacheChatThreadIndex('room-resident', makeThreadIndex('room-resident', 'rev-resident'));
    await flushChatMessageCache();

    const evictedCloudKey = historyDiskAuthority('cloud-companion', 'actor-evicted').key;
    const evictedPageKey = historyDiskAuthority('chat-server', JSON.stringify(['room-evicted', null])).key;
    const evictedIndexKey = historyDiskAuthority('chat-server', JSON.stringify(['room-evicted', '__thread_index__'])).key;
    const residentCloudKey = historyDiskAuthority('cloud-companion', 'actor-resident').key;
    const residentPageKey = historyDiskAuthority('chat-server', JSON.stringify(['room-resident', null])).key;
    const residentIndexKey = historyDiskAuthority('chat-server', JSON.stringify(['room-resident', '__thread_index__'])).key;

    const indexBeforeOverflow = readIndexEntries();
    expect(indexBeforeOverflow[evictedCloudKey]).toBeDefined();
    expect(indexBeforeOverflow[evictedPageKey]).toBeDefined();
    expect(indexBeforeOverflow[evictedIndexKey]).toBeDefined();
    expect(indexBeforeOverflow[residentCloudKey]).toBeDefined();
    expect(indexBeforeOverflow[residentPageKey]).toBeDefined();
    expect(indexBeforeOverflow[residentIndexKey]).toBeDefined();

    const residentBytes = indexBeforeOverflow[residentCloudKey]!.bytes
      + indexBeforeOverflow[residentPageKey]!.bytes
      + indexBeforeOverflow[residentIndexKey]!.bytes;

    vi.advanceTimersByTime(10_000);

    const overflowWritten = await writeConversationDisk(
      historyDiskAuthority('other-device', 'overflow-session-1'),
      { payload: 'x'.repeat(headroomBytes - residentBytes - 64) },
    );
    expect(overflowWritten).toBe(true);

    const indexAfterOverflow = readIndexEntries();
    expect(indexAfterOverflow[evictedCloudKey]).toBeUndefined();
    expect(indexAfterOverflow[evictedPageKey]).toBeUndefined();
    expect(indexAfterOverflow[evictedIndexKey]).toBeUndefined();
    expect(indexAfterOverflow[residentCloudKey]).toBeDefined();
    expect(indexAfterOverflow[residentPageKey]).toBeDefined();
    expect(indexAfterOverflow[residentIndexKey]).toBeDefined();

    ioState.readCount = 0;
    ioState.filesCount = 0;
    runMemoryPressureReleasers();

    expect(ioState.readCount).toBe(0);
    expect(ioState.filesCount).toBe(0);

    expect(peekCloudConversation('actor-evicted')?.historyRevision).toBe('rev-evicted-cloud');
    expect(peekChatMessages('room-evicted')?.page.messages[0]?.id).toBe('m-evicted-page');
    expect(peekChatThreadIndex('room-evicted')?.revision).toBe('rev-evicted');
    expect((await readCloudConversation('actor-evicted'))?.historyRevision).toBe('rev-evicted-cloud');
    expect((await readChatMessages('room-evicted'))?.page.messages[0]?.id).toBe('m-evicted-page');
    expect((await readChatThreadIndex('room-evicted'))?.revision).toBe('rev-evicted');
    expect(ioState.readCount).toBe(0);

    expect(peekCloudConversation('actor-resident')).toBeNull();
    expect(peekChatMessages('room-resident')).toBeNull();
    expect(peekChatThreadIndex('room-resident')).toBeNull();

    expect((await readCloudConversation('actor-resident'))?.historyRevision).toBe('rev-resident-cloud');
    expect((await readChatMessages('room-resident'))?.page.messages[0]?.id).toBe('m-resident-page');
    expect((await readChatThreadIndex('room-resident'))?.revision).toBe('rev-resident');

    ioState.readCount = 0;
    ioState.filesCount = 0;
    runMemoryPressureReleasers();
    expect(ioState.readCount).toBe(0);
    expect(ioState.filesCount).toBe(0);
    expect(peekCloudConversation('actor-resident')).toBeNull();
    expect(peekChatMessages('room-resident')).toBeNull();
    expect(peekChatThreadIndex('room-resident')).toBeNull();

    expect((await readCloudConversation('actor-resident'))?.historyRevision).toBe('rev-resident-cloud');
    expect((await readChatMessages('room-resident'))?.page.messages[0]?.id).toBe('m-resident-page');
    expect((await readChatThreadIndex('room-resident'))?.revision).toBe('rev-resident');

    vi.advanceTimersByTime(10_000);
    const secondOverflowWritten = await writeConversationDisk(
      historyDiskAuthority('other-device', 'overflow-session-2'),
      { payload: 'y'.repeat(headroomBytes - 64) },
    );
    expect(secondOverflowWritten).toBe(true);

    const indexAfterSecondOverflow = readIndexEntries();
    expect(indexAfterSecondOverflow[residentCloudKey]).toBeUndefined();
    expect(indexAfterSecondOverflow[residentPageKey]).toBeUndefined();
    expect(indexAfterSecondOverflow[residentIndexKey]).toBeUndefined();

    ioState.readCount = 0;
    ioState.filesCount = 0;
    runMemoryPressureReleasers();
    expect(ioState.readCount).toBe(0);
    expect(ioState.filesCount).toBe(0);

    expect(peekCloudConversation('actor-resident')?.historyRevision).toBe('rev-resident-cloud');
    expect(peekChatMessages('room-resident')?.page.messages[0]?.id).toBe('m-resident-page');
    expect(peekChatThreadIndex('room-resident')?.revision).toBe('rev-resident');
    expect((await readCloudConversation('actor-resident'))?.historyRevision).toBe('rev-resident-cloud');
    expect((await readChatMessages('room-resident'))?.page.messages[0]?.id).toBe('m-resident-page');
    expect((await readChatThreadIndex('room-resident'))?.revision).toBe('rev-resident');
    expect(ioState.readCount).toBe(0);
  });

  it('invalidates same-turn unstarted chat writes when forgetChatMessages clears a warm store', async () => {
    setMobileAuthOwner('u-forget-race');
    await cacheChatMessages('room-warmup', makeChatPage('room-warmup', 'warmup'));
    await flushChatMessageCache();

    const writePromise = cacheChatMessages('room-same-turn', makeChatPage('room-same-turn', 'forgotten'));
    const forgetPromise = forgetChatMessages('room-same-turn');
    await Promise.all([writePromise, forgetPromise]);

    expect(peekChatMessages('room-same-turn')).toBeNull();
    expect(await readChatMessages('room-same-turn')).toBeNull();

    await cacheChatMessages('room-same-turn', makeChatPage('room-same-turn', 'fresh-after-forget'));
    await flushChatMessageCache();
    runMemoryPressureReleasers();
    expect(peekChatMessages('room-same-turn')).toBeNull();
    expect((await readChatMessages('room-same-turn'))?.page.messages[0]?.id).toBe('m-fresh-after-forget');
  });

  it('deduplicates concurrent prefetchChatMessages and readChatMessages into one disk read', async () => {
    setMobileAuthOwner('u-dedupe-read');
    await cacheChatMessages('room-dedupe', makeChatPage('room-dedupe', 'deduped'));
    await flushChatMessageCache();
    runMemoryPressureReleasers();
    expect(peekChatMessages('room-dedupe')).toBeNull();

    ioState.readCount = 0;
    prefetchChatMessages('room-dedupe');
    const [first, second] = await Promise.all([
      readChatMessages('room-dedupe'),
      readChatMessages('room-dedupe'),
    ]);
    expect(first?.page.messages[0]?.id).toBe('m-deduped');
    expect(second?.page.messages[0]?.id).toBe('m-deduped');
    expect(ioState.readCount).toBe(1);

    ioState.readCount = 0;
    prefetchChatMessages('room-dedupe');
    expect(ioState.readCount).toBe(0);
  });
});
