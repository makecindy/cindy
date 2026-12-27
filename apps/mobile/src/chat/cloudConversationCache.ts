import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { HISTORY_DISK_ITEM_BYTES, historyValueBytes } from '@/session/historyDiskStore';
import { registerMemoryPressureReleaser } from '@/session/memoryPressureRegistry';
import {
  clearHistoryDisk,
  historyDiskAuthority,
  isConversationDiskResident,
  readConversationDiskWithResidency,
  writeConversationDiskWithResidency,
  type ConversationDiskResidency,
} from '@/session/remoteHistoryDiskCache';
import type { ChatMessage } from './chatServerClient';

export interface CachedCloudConversation { roomId: string; messages: ChatMessage[]; before: string | null; historyRevision?: string; clearedAtMs?: number | null }
const namespace = 'cloud-companion';
const SHRINK_CLOUD_MESSAGE_COUNTS = [100, 50, 20, 10, 5, 1] as const;

function shrinkCloudConversationForDisk(page: CachedCloudConversation): CachedCloudConversation {
  const lean: CachedCloudConversation = {
    roomId: page.roomId,
    messages: page.messages,
    before: page.before,
    ...(page.historyRevision !== undefined ? { historyRevision: page.historyRevision } : {}),
    ...(typeof page.clearedAtMs === 'number' && Number.isSafeInteger(page.clearedAtMs) && page.clearedAtMs > 0
      ? { clearedAtMs: page.clearedAtMs } : {}),
  };
  if (historyValueBytes(lean, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return lean;
  for (const keep of SHRINK_CLOUD_MESSAGE_COUNTS) {
    if (lean.messages.length <= keep) continue;
    const messages = lean.messages.slice(0, keep);
    const oldest = messages.at(-1);
    const candidate: CachedCloudConversation = {
      ...lean,
      messages,
      before: oldest ? oldest.seq : lean.before,
    };
    if (historyValueBytes(candidate, HISTORY_DISK_ITEM_BYTES) <= HISTORY_DISK_ITEM_BYTES) return candidate;
  }
  return lean;
}

export const MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES = 16;
export const MAX_CLOUD_CONVERSATION_REVISIONS = 128;
type Authority = ReturnType<typeof historyDiskAuthority>;
type PersistedCloudEntry = { revision: number; residency: ConversationDiskResidency };
let owner = getMobileAuthOwner();
let ownerEpoch = 0;
const pages = new Map<string, CachedCloudConversation>();
let revisions = new Map<string, number>();
let persistedEntries = new Map<string, PersistedCloudEntry>();
let activeReads = new Map<string, number>();
let activeWrites = new Map<string, number>();
let pendingWriteValues = new Map<string, { value: CachedCloudConversation; authority: Authority; token: number }>();
let revisionCounter = 0;
let writeToken = 0;
const invalidated = new Set<(actorId: string) => void>();
const retainedActors = new Map<string, number>();
const retainedRoomIds = new Map<string, number>();

export function retainCloudConversationCache(actorId: string, roomId?: string | null): () => void {
  if (!actorId && !roomId) return () => {};
  if (actorId) retainedActors.set(actorId, (retainedActors.get(actorId) ?? 0) + 1);
  if (roomId) retainedRoomIds.set(roomId, (retainedRoomIds.get(roomId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (actorId) {
      const remaining = (retainedActors.get(actorId) ?? 1) - 1;
      if (remaining <= 0) retainedActors.delete(actorId);
      else retainedActors.set(actorId, remaining);
    }
    if (roomId) {
      const remaining = (retainedRoomIds.get(roomId) ?? 1) - 1;
      if (remaining <= 0) retainedRoomIds.delete(roomId);
      else retainedRoomIds.set(roomId, remaining);
    }
  };
}

export function getRetainedCloudRoomIds(): ReadonlySet<string> {
  return new Set(retainedRoomIds.keys());
}

export function releaseIdleCloudConversationCaches(): number {
  own();
  let evicted = 0;
  for (const actorId of [...pages.keys()]) {
    const currentRev = revisions.get(actorId) ?? 0;
    const persisted = persistedEntries.get(actorId);
    if (
      retainedActors.has(actorId)
      || pendingWriteValues.has(actorId)
      || activeWrites.has(actorId)
      || activeReads.has(actorId)
      || persisted?.revision !== currentRev
    ) {
      continue;
    }
    if (!isConversationDiskResident(persisted.residency)) {
      persistedEntries.delete(actorId);
      continue;
    }
    pages.delete(actorId);
    persistedEntries.delete(actorId);
    evicted += 1;
  }
  if (evicted > 0) pruneRevisions();
  return evicted;
}

registerMemoryPressureReleaser('cloud-conversation-memory', releaseIdleCloudConversationCaches);
export const __testing = {
  revisionCount: () => revisions.size,
  activeReadCount: () => activeReads.size,
  pendingWriteCount: () => pendingWriteValues.size,
};
function pruneRevisions(): void {
  if (revisions.size <= MAX_CLOUD_CONVERSATION_REVISIONS) return;
  for (const key of revisions.keys()) {
    if (revisions.size <= MAX_CLOUD_CONVERSATION_REVISIONS) break;
    if (pages.has(key) || pendingWriteValues.has(key) || activeWrites.has(key) || activeReads.has(key)) continue;
    revisions.delete(key);
  }
}
function readRevision(actorId: string): number {
  const rev = revisions.get(actorId) ?? 0;
  revisions.delete(actorId);
  revisions.set(actorId, rev);
  pruneRevisions();
  return rev;
}
function bumpRevision(actorId: string): number {
  revisionCounter += 1;
  revisions.delete(actorId);
  revisions.set(actorId, revisionCounter);
  pruneRevisions();
  return revisionCounter;
}
function beginActiveRead(actorId: string): () => void {
  const epoch = ownerEpoch;
  const reads = activeReads;
  reads.set(actorId, (reads.get(actorId) ?? 0) + 1);
  return () => {
    const remaining = (reads.get(actorId) ?? 1) - 1;
    if (remaining <= 0) reads.delete(actorId);
    else reads.set(actorId, remaining);
    if (epoch === ownerEpoch) pruneRevisions();
  };
}
function readPendingCloudConversation(actorId: string): CachedCloudConversation | null {
  const pending = pendingWriteValues.get(actorId);
  return pending && pending.authority.current() ? pending.value : null;
}
function rememberCloudConversation(actorId: string, page: CachedCloudConversation): void {
  pages.delete(actorId);
  pages.set(actorId, page);
  while (pages.size > MAX_CLOUD_CONVERSATION_MEMORY_ENTRIES) {
    const oldest = pages.keys().next().value;
    if (oldest === undefined) break;
    pages.delete(oldest);
    persistedEntries.delete(oldest);
  }
  pruneRevisions();
}
export function subscribeCloudConversationInvalidation(listener: (actorId: string) => void) {
  invalidated.add(listener); return () => { invalidated.delete(listener); };
}
function own() {
  if (!isMobileAuthOwnerCurrent(owner)) {
    owner = getMobileAuthOwner();
    ownerEpoch += 1;
    pages.clear();
    revisions = new Map();
    persistedEntries = new Map();
    activeReads = new Map();
    activeWrites = new Map();
    pendingWriteValues = new Map();
    revisionCounter = 0;
  }
}
export function peekCloudConversation(actorId: string) {
  own();
  if (!owner.accountId) return null;
  const cached = pages.get(actorId) ?? null;
  if (cached) {
    rememberCloudConversation(actorId, cached);
    return cached;
  }
  return readPendingCloudConversation(actorId);
}
export async function readCloudConversation(actorId: string) {
  own();
  const cached = peekCloudConversation(actorId);
  if (cached) return cached;
  const authority = historyDiskAuthority(namespace, actorId);
  if (!authority.current()) return null;
  const epoch = ownerEpoch;
  const endRead = beginActiveRead(actorId);
  try {
    const rev = readRevision(actorId);
    const saved = await readConversationDiskWithResidency(authority, (value): value is CachedCloudConversation => {
      const page = value as CachedCloudConversation | null;
      return !!page && typeof page.roomId === 'string' && (page.before === null || typeof page.before === 'string')
        && (page.clearedAtMs === undefined || page.clearedAtMs === null
          || (typeof page.clearedAtMs === 'number' && Number.isSafeInteger(page.clearedAtMs) && page.clearedAtMs > 0))
        && Array.isArray(page.messages) && page.messages.every(message => message && typeof message.id === 'string'
          && /^\d{1,30}$/.test(message.seq) && typeof message.authorId === 'string' && !!message.author
          && typeof message.author.name === 'string' && Array.isArray(message.content));
    });
    if (epoch !== ownerEpoch || !authority.current()) return null;
    if (rev !== (revisions.get(actorId) ?? 0)) return peekCloudConversation(actorId);
    if (saved && !pages.has(actorId)) {
      rememberCloudConversation(actorId, saved.value);
      if (!activeWrites.has(actorId)) persistedEntries.set(actorId, { revision: rev, residency: saved.residency });
    }
    return peekCloudConversation(actorId);
  } finally {
    endRead();
  }
}
export async function cacheCloudConversation(actorId: string, page: CachedCloudConversation) {
  own();
  const authority = historyDiskAuthority(namespace, actorId);
  if (!authority.current()) return;
  const epoch = ownerEpoch;
  const pendingMap = pendingWriteValues;
  const writesMap = activeWrites;
  const token = ++writeToken;
  const rev = bumpRevision(actorId);
  persistedEntries.delete(actorId);
  rememberCloudConversation(actorId, page);
  pendingMap.set(actorId, { value: page, authority, token });
  writesMap.set(actorId, (writesMap.get(actorId) ?? 0) + 1);
  let residency: ConversationDiskResidency | null = null;
  try {
    residency = await writeConversationDiskWithResidency(authority, shrinkCloudConversationForDisk(page));
  } finally {
    const remaining = (writesMap.get(actorId) ?? 1) - 1;
    if (remaining <= 0) writesMap.delete(actorId);
    else writesMap.set(actorId, remaining);
    if (pendingMap.get(actorId)?.token === token) pendingMap.delete(actorId);
    if (epoch === ownerEpoch) {
      if (
        residency
        && authority.current()
        && !writesMap.has(actorId)
        && revisions.get(actorId) === rev
        && pages.has(actorId)
      ) {
        persistedEntries.set(actorId, { revision: rev, residency });
      } else if (residency) {
        persistedEntries.delete(actorId);
      }
      pruneRevisions();
    }
  }
}
export function forgetCloudConversation(actorId: string) {
  own();
  bumpRevision(actorId);
  pages.delete(actorId);
  persistedEntries.delete(actorId);
  pendingWriteValues.delete(actorId);
  pruneRevisions();
  invalidated.forEach(listener => listener(actorId));
  return clearHistoryDisk(namespace, actorId);
}
