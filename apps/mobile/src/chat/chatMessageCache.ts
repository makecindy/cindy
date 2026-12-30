import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { registerBackgroundCacheFlusher } from '@/session/backgroundCacheFlushRegistry';
import { HISTORY_DISK_ITEM_BYTES, historyValueBytes } from '@/session/historyDiskStore';
import { registerMemoryPressureReleaser } from '@/session/memoryPressureRegistry';
import {
  clearConversationDisk,
  historyDiskAuthority,
  isConversationDiskResident,
  readConversationDiskWithResidency,
  writeConversationDiskWithResidency,
  type ConversationDiskResidency,
} from '@/session/remoteHistoryDiskCache';
import { forgetChatServerMediaRoom } from './chatServerMediaCache';
import type { ChatActor, ChatMessage, ChatPage, ThreadBackfill } from './chatServerClient';

export interface CachedChatPage { version: 1; page: ChatPage; self: string; actors: ChatActor[] }
export interface CachedChatThreadIndex { version: 1; roomId: string; cursor: string; revision?: string; mentionVersion: string; result: ThreadBackfill }
interface SerializedChatThreadIndex { version: 1; roomId: string; cursor: string; revision?: string; mentionVersion: string; messages: ChatMessage[]; roots: Record<string, ChatMessage | null>; retryRoots: string[]; pendingEdits: string[] }
const device = 'chat-server';
const SHRINK_CHAT_MESSAGE_COUNTS = [100, 50, 20, 10, 5, 1] as const;

function isCachedChatPage(value: unknown): value is CachedChatPage {
  return !!value && typeof value === 'object' && 'page' in value && !!(value as CachedChatPage).page
    && Array.isArray((value as CachedChatPage).page.messages);
}

function isCachedChatThreadIndex(value: unknown): value is CachedChatThreadIndex {
  return !!value && typeof value === 'object' && 'result' in value && !!(value as CachedChatThreadIndex).result
    && typeof (value as CachedChatThreadIndex).roomId === 'string';
}

function shrinkChatValueForDisk(value: unknown): unknown {
  if (historyValueBytes(value, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return value;
  if (!isCachedChatPage(value)) return value;
  const { cachedMessages: _cached, messageUpdates: _updates, ...leanPage } = value.page;
  const stripped: CachedChatPage = { ...value, page: leanPage };
  if (historyValueBytes(stripped, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return stripped;
  const { threadRootId, messages } = leanPage;
  const root = threadRootId ? messages.find(message => message.id === threadRootId) : undefined;
  const timeline = root ? messages.filter(message => message.id !== threadRootId) : messages;
  for (const keep of SHRINK_CHAT_MESSAGE_COUNTS) {
    if (timeline.length <= keep) continue;
    const keptTimeline = timeline.slice(0, keep);
    const oldestKept = keptTimeline.at(-1);
    const nextMessages = root ? [...keptTimeline, root] : keptTimeline;
    const candidate: CachedChatPage = {
      ...stripped,
      page: {
        ...leanPage,
        messages: nextMessages,
        before: oldestKept ? oldestKept.seq : leanPage.before,
      },
    };
    if (historyValueBytes(candidate, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return candidate;
  }
  return stripped;
}

let owner = getMobileAuthOwner();
let ownerEpoch = 0;
export const MAX_CHAT_PAGE_MEMORY_ENTRIES = 16;
export const MAX_CHAT_REVISIONS = 128;
type PersistedChatEntry = { revision: number; residency: ConversationDiskResidency };
const memory = new Map<string, CachedChatPage>();
const threadIndexMemory = new Map<string, CachedChatThreadIndex>();
let revisions = new Map<string, number>();
let persistedEntries = new Map<string, PersistedChatEntry>();
let activeReads = new Map<string, number>();
let inFlightReads = new Map<string, Promise<CachedChatPage | null>>();
let activeWrites = new Map<string, number>();
let revisionCounter = 0;
let writeToken = 0;
const invalidated = new Set<(roomId: string) => void>();
const retainedRooms = new Map<string, number>();

export function retainChatMessageCache(roomId: string): () => void {
  if (!roomId) return () => {};
  retainedRooms.set(roomId, (retainedRooms.get(roomId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (retainedRooms.get(roomId) ?? 1) - 1;
    if (remaining <= 0) retainedRooms.delete(roomId);
    else retainedRooms.set(roomId, remaining);
  };
}

export function getRetainedChatRoomIds(): ReadonlySet<string> {
  return new Set(retainedRooms.keys());
}

function roomIdFromCacheKey(key: string): string {
  return (JSON.parse(key) as [string])[0];
}

export function releaseIdleChatMessageCaches(): number {
  own();
  let evicted = 0;
  for (const key of [...memory.keys()]) {
    const roomId = roomIdFromCacheKey(key);
    const currentRev = revisions.get(key) ?? 0;
    const persisted = persistedEntries.get(key);
    if (
      retainedRooms.has(roomId)
      || queued.has(key)
      || pendingWriteValues.has(key)
      || activeWrites.has(key)
      || activeReads.has(key)
      || persisted?.revision !== currentRev
    ) {
      continue;
    }
    if (!isConversationDiskResident(persisted.residency)) {
      persistedEntries.delete(key);
      continue;
    }
    memory.delete(key);
    persistedEntries.delete(key);
    evicted += 1;
  }
  for (const key of [...threadIndexMemory.keys()]) {
    const roomId = roomIdFromCacheKey(key);
    const currentRev = revisions.get(key) ?? 0;
    const persisted = persistedEntries.get(key);
    if (
      retainedRooms.has(roomId)
      || queued.has(key)
      || pendingWriteValues.has(key)
      || activeWrites.has(key)
      || activeReads.has(key)
      || persisted?.revision !== currentRev
    ) {
      continue;
    }
    if (!isConversationDiskResident(persisted.residency)) {
      persistedEntries.delete(key);
      continue;
    }
    threadIndexMemory.delete(key);
    persistedEntries.delete(key);
    evicted += 1;
  }
  if (evicted > 0) pruneRevisions();
  return evicted;
}

registerMemoryPressureReleaser('chat-message-memory', releaseIdleChatMessageCaches);
const DISK_WRITE_DELAY_MS = 400;
type Authority = ReturnType<typeof historyDiskAuthority>;
const queued = new Map<string, { value: unknown; cached: CachedChatPage | CachedChatThreadIndex; authority: Authority; epoch: number; revision: number; settle: Array<(saved: boolean) => void>; timer: ReturnType<typeof setTimeout> }>();
let pendingWriteValues = new Map<string, { value: CachedChatPage | CachedChatThreadIndex; authority: Authority; token: number }>();
const inFlightWrites = new Set<Promise<unknown>>();
export const __testing = {
  revisionCount: () => revisions.size,
  activeReadCount: () => activeReads.size,
  queuedCount: () => queued.size,
  pendingWriteCount: () => pendingWriteValues.size,
};
function pruneRevisions(): void {
  if (revisions.size <= MAX_CHAT_REVISIONS) return;
  for (const key of revisions.keys()) {
    if (revisions.size <= MAX_CHAT_REVISIONS) break;
    if (
      memory.has(key)
      || threadIndexMemory.has(key)
      || queued.has(key)
      || pendingWriteValues.has(key)
      || activeWrites.has(key)
      || activeReads.has(key)
    ) {
      continue;
    }
    revisions.delete(key);
  }
}
function readRevision(key: string): number {
  const rev = revisions.get(key) ?? 0;
  revisions.delete(key);
  revisions.set(key, rev);
  pruneRevisions();
  return rev;
}
function bumpRevision(key: string): number {
  revisionCounter += 1;
  inFlightReads.delete(key);
  revisions.delete(key);
  revisions.set(key, revisionCounter);
  pruneRevisions();
  return revisionCounter;
}
function beginActiveRead(key: string): () => void {
  const epoch = ownerEpoch;
  const reads = activeReads;
  reads.set(key, (reads.get(key) ?? 0) + 1);
  return () => {
    const remaining = (reads.get(key) ?? 1) - 1;
    if (remaining <= 0) reads.delete(key);
    else reads.set(key, remaining);
    if (epoch === ownerEpoch) pruneRevisions();
  };
}
function readPendingChatPage(key: string): CachedChatPage | null {
  const waiting = queued.get(key);
  if (waiting && waiting.authority.current() && isCachedChatPage(waiting.cached)) return waiting.cached;
  const pending = pendingWriteValues.get(key);
  if (pending && pending.authority.current() && isCachedChatPage(pending.value)) return pending.value;
  return null;
}
function readPendingThreadIndex(key: string): CachedChatThreadIndex | null {
  const waiting = queued.get(key);
  if (waiting && waiting.authority.current() && isCachedChatThreadIndex(waiting.cached)) return waiting.cached;
  const pending = pendingWriteValues.get(key);
  if (pending && pending.authority.current() && isCachedChatThreadIndex(pending.value)) return pending.value;
  return null;
}
function rememberChatPage(key: string, value: CachedChatPage): void {
  memory.delete(key);
  memory.set(key, value);
  while (memory.size > MAX_CHAT_PAGE_MEMORY_ENTRIES) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
    persistedEntries.delete(oldest);
    if (queued.has(oldest)) void writeQueued(oldest);
  }
  pruneRevisions();
}
function writeQueued(key: string): Promise<boolean> {
  const entry = queued.get(key);
  if (!entry) return Promise.resolve(false);
  queued.delete(key); clearTimeout(entry.timer);
  const epoch = entry.epoch;
  const isSameEpoch = epoch === ownerEpoch;
  const pendingMap = isSameEpoch ? pendingWriteValues : null;
  const writesMap = isSameEpoch ? activeWrites : null;
  const token = ++writeToken;
  const rev = entry.revision;
  const isThreadIndex = isCachedChatThreadIndex(entry.cached);
  if (pendingMap && entry.authority.current()) {
    pendingMap.set(key, { value: entry.cached, authority: entry.authority, token });
  }
  if (writesMap) {
    writesMap.set(key, (writesMap.get(key) ?? 0) + 1);
  }
  const write = writeConversationDiskWithResidency(entry.authority, shrinkChatValueForDisk(entry.value)).catch(() => null)
    .then(residency => {
      const saved = residency !== null;
      if (writesMap) {
        const remaining = (writesMap.get(key) ?? 1) - 1;
        if (remaining <= 0) writesMap.delete(key);
        else writesMap.set(key, remaining);
      }
      if (pendingMap?.get(key)?.token === token) pendingMap.delete(key);
      if (epoch === ownerEpoch) {
        const inMemory = isThreadIndex ? threadIndexMemory.has(key) : memory.has(key);
        if (
          residency
          && entry.authority.current()
          && !queued.has(key)
          && !activeWrites.has(key)
          && revisions.get(key) === rev
          && inMemory
        ) {
          persistedEntries.set(key, { revision: rev, residency });
        } else if (residency) {
          persistedEntries.delete(key);
        }
        pruneRevisions();
      }
      for (const settle of entry.settle) settle(saved);
      return saved;
    });
  inFlightWrites.add(write);
  void write.finally(() => {
    inFlightWrites.delete(write);
  });
  return write;
}
export async function flushChatMessageCache(): Promise<void> {
  while (queued.size > 0 || inFlightWrites.size > 0) {
    const pending: Array<Promise<unknown>> = [...inFlightWrites];
    for (const key of [...queued.keys()]) {
      pending.push(writeQueued(key));
    }
    await Promise.allSettled(pending);
  }
}
registerBackgroundCacheFlusher('chat-messages', flushChatMessageCache);
export function subscribeChatInvalidation(listener: (roomId: string) => void) {
  invalidated.add(listener); return () => { invalidated.delete(listener); };
}
function own() {
  if (!isMobileAuthOwnerCurrent(owner)) {
    owner = getMobileAuthOwner();
    ownerEpoch += 1;
    for (const waiting of queued.values()) {
      clearTimeout(waiting.timer);
      for (const settle of waiting.settle) settle(false);
    }
    queued.clear();
    memory.clear();
    threadIndexMemory.clear();
    revisions = new Map();
    persistedEntries = new Map();
    activeReads = new Map();
    inFlightReads = new Map();
    activeWrites = new Map();
    pendingWriteValues = new Map();
    revisionCounter = 0;
  }
}
const keyFor = (roomId: string, threadRootId?: string) => JSON.stringify([roomId, threadRootId ?? null]);
export function chatMessageCacheAuthority(roomId: string, threadRootId?: string) {
  return historyDiskAuthority(device, keyFor(roomId, threadRootId));
}
const threadIndexKeyFor = (roomId: string) => JSON.stringify([roomId, '__thread_index__']);
function validThreadIndex(value: unknown): value is SerializedChatThreadIndex {
  const e = value as SerializedChatThreadIndex | null;
  return e?.version === 1 && typeof e.roomId === 'string' && typeof e.cursor === 'string' && /^\d{1,30}$/.test(e.cursor) && typeof e.mentionVersion === 'string'
    && Array.isArray(e.messages) && !!e.roots && typeof e.roots === 'object' && !Array.isArray(e.roots)
    && Array.isArray(e.retryRoots) && Array.isArray(e.pendingEdits);
}
const MAX_THREAD_INDEX_MEMORY_ROOMS = 8;
function rememberThreadIndex(key: string, value: CachedChatThreadIndex): void {
  threadIndexMemory.delete(key);
  threadIndexMemory.set(key, value);
  while (threadIndexMemory.size > MAX_THREAD_INDEX_MEMORY_ROOMS) {
    const oldest = threadIndexMemory.keys().next().value;
    if (oldest === undefined) break;
    threadIndexMemory.delete(oldest);
    persistedEntries.delete(oldest);
    if (queued.has(oldest)) void writeQueued(oldest);
  }
  pruneRevisions();
}
export function peekChatThreadIndex(roomId: string): CachedChatThreadIndex | null {
  own();
  if (!owner.accountId) return null;
  const key = threadIndexKeyFor(roomId);
  const value = threadIndexMemory.get(key) ?? null;
  if (value) {
    rememberThreadIndex(key, value);
    return value;
  }
  return readPendingThreadIndex(key);
}
export async function readChatThreadIndex(roomId: string): Promise<CachedChatThreadIndex | null> {
  own();
  const key = threadIndexKeyFor(roomId);
  const immediate = peekChatThreadIndex(roomId);
  if (immediate) return immediate;
  const epoch = ownerEpoch;
  const endRead = beginActiveRead(key);
  try {
    const rev = readRevision(key);
    const authority = historyDiskAuthority(device, key);
    const saved = await readConversationDiskWithResidency(authority, validThreadIndex);
    if (epoch !== ownerEpoch || !authority.current() || rev !== (revisions.get(key) ?? 0)) return null;
    if (saved && saved.value.roomId === roomId) {
      const v = saved.value;
      rememberThreadIndex(key, {
        version: 1, roomId: v.roomId, cursor: v.cursor, ...(v.revision !== undefined ? { revision: v.revision } : {}), mentionVersion: v.mentionVersion,
        result: { messages: v.messages, roots: v.roots, retryRoots: v.retryRoots, pendingEdits: new Set(v.pendingEdits) },
      });
      if (!queued.has(key) && !activeWrites.has(key)) persistedEntries.set(key, { revision: rev, residency: saved.residency });
    }
    return peekChatThreadIndex(roomId);
  } finally {
    endRead();
  }
}
export function cacheChatThreadIndex(roomId: string, value: CachedChatThreadIndex): void {
  own();
  const key = threadIndexKeyFor(roomId);
  const authority = historyDiskAuthority(device, key);
  if (!authority.current()) return;
  const rev = bumpRevision(key);
  persistedEntries.delete(key);
  rememberThreadIndex(key, value);
  const serialized: SerializedChatThreadIndex = {
    version: 1, roomId: value.roomId, cursor: value.cursor, ...(value.revision !== undefined ? { revision: value.revision } : {}), mentionVersion: value.mentionVersion,
    messages: value.result.messages, roots: value.result.roots, retryRoots: value.result.retryRoots, pendingEdits: [...value.result.pendingEdits],
  };
  const waiting = queued.get(key);
  if (waiting) {
    waiting.value = serialized;
    waiting.cached = value;
    waiting.authority = authority;
    waiting.epoch = ownerEpoch;
    waiting.revision = rev;
  } else {
    queued.set(key, { value: serialized, cached: value, authority, epoch: ownerEpoch, revision: rev, settle: [], timer: setTimeout(() => writeQueued(key), DISK_WRITE_DELAY_MS) });
  }
}
export function forgetChatThreadIndex(roomId: string): void {
  own();
  const key = threadIndexKeyFor(roomId);
  bumpRevision(key);
  threadIndexMemory.delete(key);
  persistedEntries.delete(key);
  pendingWriteValues.delete(key);
  const waiting = queued.get(key);
  if (waiting) { queued.delete(key); clearTimeout(waiting.timer); for (const settle of waiting.settle) settle(false); }
  pruneRevisions();
}
function valid(value: unknown): value is CachedChatPage {
  const entry = value as CachedChatPage | null;
  return entry?.version === 1 && typeof entry.self === 'string' && Array.isArray(entry.actors)
    && entry.actors.every(actor => actor && typeof actor.id === 'string')
    && typeof entry.page?.snapshot?.room?.id === 'string' && typeof entry.page.snapshot.room.name === 'string'
    && Array.isArray(entry.page.snapshot.members) && entry.page.snapshot.members.every(member => member
      && typeof member.id === 'string' && typeof member.name === 'string' && typeof member.state === 'string')
    && (entry.page.before === null || typeof entry.page.before === 'string')
    && Array.isArray(entry.page.messages) && entry.page.messages.every(message => message
      && typeof message.id === 'string' && /^\d{1,30}$/.test(message.seq) && typeof message.authorId === 'string'
      && typeof message.author?.kind === 'string' && typeof message.author.name === 'string'
      && Array.isArray(message.content) && message.content.every(block => block && typeof block.type === 'string'));
}
export function peekChatMessages(roomId: string, threadRootId?: string): CachedChatPage | null {
  own();
  if (!owner.accountId) return null;
  const key = keyFor(roomId, threadRootId);
  const value = memory.get(key) ?? null;
  if (value) {
    rememberChatPage(key, value);
    return value;
  }
  return readPendingChatPage(key);
}
export function readChatMessages(roomId: string, threadRootId?: string): Promise<CachedChatPage | null> {
  own();
  const key = keyFor(roomId, threadRootId);
  const immediate = peekChatMessages(roomId, threadRootId);
  if (immediate) return Promise.resolve(immediate);
  const existing = inFlightReads.get(key);
  if (existing) return existing;
  const epoch = ownerEpoch;
  const readsMap = inFlightReads;
  const endRead = beginActiveRead(key);
  const pending = (async () => {
    const revision = readRevision(key);
    const authority = historyDiskAuthority(device, key);
    const saved = await readConversationDiskWithResidency(authority, valid);
    if (epoch !== ownerEpoch || !authority.current() || revision !== (revisions.get(key) ?? 0)) return null;
    if (saved && saved.value.page.snapshot.room.id === roomId && saved.value.page.threadRootId === threadRootId) {
      rememberChatPage(key, saved.value);
      if (!queued.has(key) && !activeWrites.has(key)) persistedEntries.set(key, { revision, residency: saved.residency });
    }
    return peekChatMessages(roomId, threadRootId);
  })();
  const tracked = pending.finally(() => {
    if (readsMap.get(key) === tracked) readsMap.delete(key);
    endRead();
  });
  readsMap.set(key, tracked);
  return tracked;
}
export function prefetchChatMessages(roomId: string, threadRootId?: string): void {
  if (!roomId) return;
  if (peekChatMessages(roomId, threadRootId)) return;
  void readChatMessages(roomId, threadRootId).catch(() => undefined);
}
export async function cacheChatMessages(roomId: string, value: CachedChatPage, afterPaint = false): Promise<boolean> {
  own();
  const key = keyFor(roomId, value.page.threadRootId);
  const authority = chatMessageCacheAuthority(roomId, value.page.threadRootId);
  if (!authority.current()) return false;
  const rev = bumpRevision(key);
  persistedEntries.delete(key);
  rememberChatPage(key, value);
  return new Promise<boolean>(resolve => {
    const waiting = queued.get(key);
    if (waiting) {
      waiting.value = value;
      waiting.cached = value;
      waiting.authority = authority;
      waiting.epoch = ownerEpoch;
      waiting.revision = rev;
      waiting.settle.push(resolve);
    } else {
      queued.set(key, { value, cached: value, authority, epoch: ownerEpoch, revision: rev, settle: [resolve], timer: setTimeout(() => writeQueued(key), DISK_WRITE_DELAY_MS) });
    }
    if (!afterPaint) writeQueued(key);
  });
}
export async function forgetChatMessages(roomId: string): Promise<void> {
  own();
  forgetChatServerMediaRoom(roomId);
  forgetChatThreadIndex(roomId);
  const keys = new Set([
    ...memory.keys(),
    ...revisions.keys(),
    ...persistedEntries.keys(),
    ...activeReads.keys(),
    ...activeWrites.keys(),
    ...queued.keys(),
    ...pendingWriteValues.keys(),
    keyFor(roomId),
  ]);
  for (const key of keys) {
    if (JSON.parse(key)[0] !== roomId) continue;
    bumpRevision(key);
    memory.delete(key);
    persistedEntries.delete(key);
    pendingWriteValues.delete(key);
    const waiting = queued.get(key);
    if (waiting) { queued.delete(key); clearTimeout(waiting.timer); for (const settle of waiting.settle) settle(false); }
  }
  pruneRevisions();
  invalidated.forEach(listener => listener(roomId));
  await clearConversationDisk(roomId);
}
