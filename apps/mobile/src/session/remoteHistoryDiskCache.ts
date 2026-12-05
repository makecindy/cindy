import type { HistoryViewItem, HistoryViewSnapshot, HistoryWorkSummary } from '@cindy/maker-shared/message-window';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { getActiveMobileSessionRealm } from '@/config/env';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import {
  HistoryDiskStore,
  HISTORY_DISK_DOCUMENT_BUDGET_BYTES,
  HISTORY_DISK_ITEM_BYTES,
  historyExactValueBytes,
  historyValueBytes,
} from './historyDiskStore';
import type { RemoteMessage } from './types';
import { captureSessionMessageCacheWriteAuthority, retireCoveredSessionMessages } from './mobileSessionMessageCache';

let store: Promise<HistoryDiskStore> | null = null;
let loadedStore: HistoryDiskStore | null = null;
let epoch = 0;
const keyEpochs = new Map<string, number>();
const disk = () => store ??= import('./historyDiskStoreExpo')
  .then(({ createHistoryDiskIO }) => {
    let crypto: Promise<typeof import('expo-crypto')> | undefined;
    loadedStore = new HistoryDiskStore(
      createHistoryDiskIO('history-views-v1', { storage: 'document' }),
      async text => {
        const { CryptoDigestAlgorithm, digestStringAsync } = await (crypto ??= import('expo-crypto'));
        return digestStringAsync(CryptoDigestAlgorithm.SHA256, text);
      },
      HISTORY_DISK_DOCUMENT_BUDGET_BYTES,
    );
    return loadedStore;
  });
export function historyDiskAuthority(deviceId: string, sessionId: string) {
  const owner = getMobileAuthOwner();
  const realm = getActiveMobileSessionRealm();
  const generation = epoch;
  const key = JSON.stringify([realm, owner.accountId, deviceId, sessionId]);
  const keyEpoch = keyEpochs.get(key) ?? 0;
  keyEpochs.set(key, keyEpoch);
  const ownerCurrent = () => !!owner.accountId && isMobileAuthOwnerCurrent(owner) && realm === getActiveMobileSessionRealm();
  return {
    key,
    deviceId,
    sessionId,
    ownerCurrent,
    current: () => !!owner.accountId && !!deviceId && !!sessionId
      && generation === epoch && keyEpoch === (keyEpochs.get(key) ?? 0)
      && ownerCurrent(),
  };
}
type Authority = ReturnType<typeof historyDiskAuthority>;

// Leaving a task used to serialize its whole snapshot synchronously on the JS thread (size walk,
// row copies, JSON.stringify), twice: on blur and again on unmount. With a few hundred messages
// that held the back navigation for seconds. A left task keeps its in-memory controller for
// reentry, so its disk copy only serves a cold start: park the latest snapshot and write it when
// the app goes to the background. Any later write for the same task (read-ahead, outbox handoff)
// is newer and replaces the parked one.
const PARKED_HISTORY_WRITES_MAX = 16;
const parkedHistoryWrites = new Map<string, { authority: Authority; snapshot: HistoryViewSnapshot<RemoteMessage>; seq: number }>();
// Monotonic sequence per key fences overflow-evicted async writes against newer parks,
// direct writes, or clears for the same key.
const keyWriteSeq = new Map<string, number>();
const nextKeyWriteSeq = (key: string) => {
  const next = (keyWriteSeq.get(key) ?? 0) + 1;
  keyWriteSeq.set(key, next);
  return next;
};
// Weakly keyed by snapshot.items so evicted/superseded tasks are immediately eligible for GC
// (respecting the 5-task in-memory retention cap) while setActive(false) wrapper snapshots that
// reuse the exact same items/details/expanded references still short-circuit in O(1).
type WrittenSnapshotStamp = {
  key: string;
  generation: string;
  file: string;
  details: HistoryViewSnapshot<RemoteMessage>['details'];
  expanded: HistoryViewSnapshot<RemoteMessage>['expanded'];
  nextCursor: string | null;
  hasMore: boolean;
  readReceipt: HistoryViewSnapshot<RemoteMessage>['readReceipt'];
};
const writtenHistoryStamps = new WeakMap<readonly HistoryViewItem<RemoteMessage>[], WrittenSnapshotStamp>();
const diskGeneration = (key: string) => `${key}\u0000${epoch}\u0000${keyEpochs.get(key) ?? 0}`;

/** True when this snapshot's persistable content references are already committed on disk. */
export function isHistorySnapshotWritten(
  authority: Authority,
  snapshot: HistoryViewSnapshot<RemoteMessage>,
): boolean {
  const stamp = writtenHistoryStamps.get(snapshot.items);
  if (!stamp || stamp.key !== authority.key || stamp.generation !== diskGeneration(authority.key)) return false;
  return loadedStore?.isResident(authority.key, stamp.file) === true
    && stamp.details === snapshot.details
    && stamp.expanded === snapshot.expanded
    && stamp.nextCursor === snapshot.nextCursor
    && stamp.hasMore === snapshot.hasMore
    && stamp.readReceipt === snapshot.readReceipt;
}

function recordWrittenSnapshot(
  authority: Authority,
  generation: string,
  snapshot: HistoryViewSnapshot<RemoteMessage>,
  file: string,
): void {
  writtenHistoryStamps.set(snapshot.items, {
    key: authority.key,
    generation,
    file,
    details: snapshot.details,
    expanded: snapshot.expanded,
    nextCursor: snapshot.nextCursor,
    hasMore: snapshot.hasMore,
    readReceipt: snapshot.readReceipt,
  });
}

/** Write later, when the app goes to the background; see flushParkedHistoryDiskWrites. */
export function parkHistoryDiskWrite(authority: Authority, snapshot: HistoryViewSnapshot<RemoteMessage>): void {
  if (!authority.current() || isHistorySnapshotWritten(authority, snapshot)) return;
  const seq = nextKeyWriteSeq(authority.key);
  parkedHistoryWrites.delete(authority.key);
  parkedHistoryWrites.set(authority.key, { authority, snapshot, seq });
  // On overflow, schedule an off-frame async write instead of silently losing a viewed task's snapshot.
  while (parkedHistoryWrites.size > PARKED_HISTORY_WRITES_MAX) {
    const oldestKey = parkedHistoryWrites.keys().next().value!;
    const evicted = parkedHistoryWrites.get(oldestKey);
    parkedHistoryWrites.delete(oldestKey);
    if (evicted) {
      setTimeout(() => {
        if (keyWriteSeq.get(oldestKey) === evicted.seq && evicted.authority.current()) {
          void writeHistoryDisk(evicted.authority, evicted.snapshot);
        }
      }, 0);
    }
  }
}

/**
 * Write parked snapshots one after another: all of them when the app goes to the background,
 * or one task's when its in-memory controller is evicted and disk becomes its only copy.
 */
export async function flushParkedHistoryDiskWrites(deviceId?: string, sessionId?: string): Promise<void> {
  const keys = [...parkedHistoryWrites.keys()].filter((key) => {
    if (deviceId === undefined) return true;
    try {
      const [, , device, session] = JSON.parse(key);
      return device === deviceId && session === sessionId;
    } catch { return false; }
  });
  for (const key of keys) {
    // Read each entry only when its turn comes: while an earlier task was writing, this one may
    // have been written directly (removing it) or parked again with a newer snapshot.
    const parked = parkedHistoryWrites.get(key);
    if (parked) await writeHistoryDisk(parked.authority, parked.snapshot);
  }
}

/** Chat Server pages share the same account-scoped disk and logout/delete fences. */
export async function readConversationDisk<T>(authority: Authority, validate: (value: unknown) => value is T): Promise<T | null> {
  if (!authority.current()) return null;
  try {
    const text = await (await disk()).read(authority.key, authority.current);
    const value: unknown = text ? JSON.parse(text) : null;
    return authority.current() && validate(value) ? value : null;
  } catch { return null; }
}

export async function writeConversationDisk(authority: Authority, value: unknown): Promise<boolean> {
  if (!authority.current()) return false;
  if (historyValueBytes(value, HISTORY_DISK_ITEM_BYTES) > HISTORY_DISK_ITEM_BYTES) return false;
  try { return await (await disk()).write(authority.key, JSON.stringify(value), authority.current); }
  catch { return false; }
}

export function clearConversationDisk(roomId: string): Promise<void> {
  const owner = getMobileAuthOwner();
  const realm = getActiveMobileSessionRealm();
  const matches = (key: string) => {
    try { const [region, account, device, session] = JSON.parse(key); return region === realm && account === owner.accountId
      && device === 'chat-server' && JSON.parse(session)[0] === roomId; }
    catch { return false; }
  };
  for (const [key, value] of keyEpochs) if (matches(key)) keyEpochs.set(key, value + 1);
  return disk().then(cache => cache.clear(matches)).catch(() => undefined);
}

function validSummary(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > 32) return false;
  const s = value as Record<string, unknown>;
  return ['key', 'firstMessageId', 'lastMessageId', 'revision'].every(key => typeof s[key] === 'string')
    && ['startedAtMs', 'endedAtMs', 'messageCount', 'toolCount'].every(key => typeof s[key] === 'number' && Number.isFinite(s[key]))
    && (s.parentToolUseId === undefined || typeof s.parentToolUseId === 'string')
    && typeof s.isStreaming === 'boolean' && (!s.preview || validSummary(s.preview, depth + 1));
}
function validItems(value: unknown, depth = 0): boolean {
  if (!Array.isArray(value) || depth > 32) return false;
  return value.every(item => item && typeof item.key === 'string' && (
    item.type === 'messages' ? Array.isArray(item.messages) && item.messages.every((m: RemoteMessage) =>
      m && typeof m.id === 'string' && typeof m.clientId === 'string' && typeof m.role === 'string'
      && typeof m.createdAt === 'string') && (!item.deferred || validSummary(item.deferred))
      : item.type === 'work' && validSummary(item.summary)
        && (!item.children || validItems(item.children, depth + 1))
  ));
}
export function prefetchHistoryDiskIndex(): void {
  void disk().then(cache => cache.warm()).catch(() => undefined);
}

/** Synchronous cache-hit check when a snapshot is parked or index.json is already warm. */
export function peekHistoryDiskCached(authority: Authority): boolean {
  if (!authority.current()) return false;
  if (parkedHistoryWrites.has(authority.key)) return true;
  return loadedStore?.peek(authority.key) === true;
}

/** Lightweight index-only check for whether this task has a cached history snapshot on disk. */
export async function hasHistoryDisk(authority: Authority): Promise<boolean> {
  if (!authority.current()) return false;
  if (parkedHistoryWrites.has(authority.key)) return true;
  try {
    return await (await disk()).has(authority.key, authority.current);
  } catch {
    return false;
  }
}

export async function readHistoryDisk(authority: Authority): Promise<HistoryViewSnapshot<RemoteMessage> | null> {
  if (!authority.current()) return null;
  try {
    const text = await (await disk()).read(authority.key, authority.current);
    if (!text || !authority.current()) return null;
    const value = JSON.parse(text);
    if (value.version !== 1 || !validItems(value.items) || typeof value.hasMore !== 'boolean'
      || (value.nextCursor !== null && typeof value.nextCursor !== 'string')
      || !Array.isArray(value.expanded) || !value.expanded.every((key: unknown) => typeof key === 'string')
      || !Array.isArray(value.details) || !value.details.every((entry: unknown[]) => Array.isArray(entry)
        && typeof entry[0] === 'string' && entry[1] && typeof entry[1] === 'object'
        && (entry[1] as { complete: unknown }).complete === true
        && (entry[1] as { loading: unknown }).loading === false
        && typeof (entry[1] as { revision: unknown }).revision === 'string'
        && typeof (entry[1] as { lastMessageId: unknown }).lastMessageId === 'string'
        && validItems([{ type: 'messages', key: '', messages: (entry[1] as { messages: unknown }).messages }]))) return null;
    return { ...value, details: new Map(value.details), expanded: new Set(value.expanded),
      ready: true, loading: false, error: null };
  } catch { return null; }
}
export function fitsHistoryDisk(snapshot: HistoryViewSnapshot<RemoteMessage>): boolean {
  return historyValueBytes([snapshot.items, snapshot.details, snapshot.expanded, snapshot.nextCursor], HISTORY_DISK_ITEM_BYTES - 1024) <= HISTORY_DISK_ITEM_BYTES - 1024;
}
const HISTORY_DISK_SNAPSHOT_LIMIT = HISTORY_DISK_ITEM_BYTES - 1024;
const HISTORY_DISK_ENVELOPE_OVERHEAD = 512;

function firstItemSourceId(item: HistoryViewItem<RemoteMessage> | undefined): string | null {
  const id = item?.type === 'work' ? item.summary.firstMessageId : item?.messages[0]?.id;
  return typeof id === 'string' && id.length > 0 && !id.startsWith('history-live:') ? id : null;
}

type ShrinkResult =
  | { snapshot: HistoryViewSnapshot<RemoteMessage>; stage: 'none' | 'drop-collapsed' | 'drop-details' | 'trim-items'; droppedDetails: number }
  | null;

/**
 * Progressively shrink an oversized snapshot before writing to disk so the latest messages
 * always stay fresh on device instead of silently failing and leaving an ancient cache behind.
 * Item trimming walks once backwards from newest to oldest, accumulating bytes against the cap.
 */
function shrinkHistorySnapshotForDisk(snapshot: HistoryViewSnapshot<RemoteMessage>): ShrinkResult {
  if (fitsHistoryDisk(snapshot)) return { snapshot, stage: 'none', droppedDetails: 0 };
  if (snapshot.details.size > 0) {
    const expandedDetails = new Map(
      [...snapshot.details].filter(([key, detail]) =>
        snapshot.expanded.has(key) && detail.complete && !detail.loading && !detail.error),
    );
    const dropped = snapshot.details.size - expandedDetails.size;
    if (dropped > 0) {
      const withoutCollapsed: HistoryViewSnapshot<RemoteMessage> = { ...snapshot, details: expandedDetails };
      if (fitsHistoryDisk(withoutCollapsed)) {
        return { snapshot: withoutCollapsed, stage: 'drop-collapsed', droppedDetails: dropped };
      }
    }
  }
  const folded: HistoryViewSnapshot<RemoteMessage> = {
    ...snapshot,
    details: new Map(),
    expanded: new Set(),
  };
  if (fitsHistoryDisk(folded)) {
    return { snapshot: folded, stage: 'drop-details', droppedDetails: snapshot.details.size };
  }
  let usedBytes = HISTORY_DISK_ENVELOPE_OVERHEAD;
  let bestStart = -1;
  for (let i = snapshot.items.length - 1; i >= 0; i -= 1) {
    const item = snapshot.items[i]!;
    const remaining = HISTORY_DISK_SNAPSHOT_LIMIT - usedBytes - 16;
    const itemBytes = historyExactValueBytes(item, remaining);
    if (itemBytes > remaining) break;
    usedBytes += itemBytes + 16;
    if (i > 0) {
      const cursor = firstItemSourceId(item);
      if (cursor) {
        const cursorOverhead = historyExactValueBytes(cursor, HISTORY_DISK_SNAPSHOT_LIMIT);
        if (usedBytes + cursorOverhead <= HISTORY_DISK_SNAPSHOT_LIMIT) bestStart = i;
      }
    }
  }
  if (bestStart > 0) {
    const trimmedItems = snapshot.items.slice(bestStart);
    const cursor = firstItemSourceId(trimmedItems[0])!;
    const candidate: HistoryViewSnapshot<RemoteMessage> = {
      ...folded,
      items: trimmedItems,
      hasMore: true,
      nextCursor: cursor,
    };
    return { snapshot: candidate, stage: 'trim-items', droppedDetails: snapshot.details.size };
  }
  return null;
}

export function fitHistorySnapshotForDisk(
  snapshot: HistoryViewSnapshot<RemoteMessage>,
): HistoryViewSnapshot<RemoteMessage> | null {
  return shrinkHistorySnapshotForDisk(snapshot)?.snapshot ?? null;
}

function diagnosticRefs(key: string): { hostRef?: string; sessionRef?: string } {
  try {
    const [, , device, session] = JSON.parse(key);
    return {
      ...(typeof device === 'string' ? { hostRef: device.slice(0, 8) } : {}),
      ...(typeof session === 'string' ? { sessionRef: session.slice(0, 8) } : {}),
    };
  } catch { return {}; }
}

export async function writeHistoryDisk(
  authority: Authority,
  snapshot: HistoryViewSnapshot<RemoteMessage>,
  options?: { preFitted?: boolean },
): Promise<boolean> {
  // Any write for this task is at least as new as a parked one.
  nextKeyWriteSeq(authority.key);
  parkedHistoryWrites.delete(authority.key);
  if (!authority.current() || !snapshot.ready || snapshot.loading || snapshot.error) return false;
  const generation = diskGeneration(authority.key);
  if (isHistorySnapshotWritten(authority, snapshot)) return true;
  const shrunk = options?.preFitted
    ? { snapshot, stage: 'none' as const, droppedDetails: 0 }
    : shrinkHistorySnapshotForDisk(snapshot);
  if (!shrunk) {
    mobileDebugLog('warn', 'recovery', 'history disk write skipped', {
      ...diagnosticRefs(authority.key),
      reason: 'oversized',
      items: snapshot.items.length,
      details: snapshot.details.size,
    });
    return false;
  }
  const toWrite = shrunk.snapshot;
  const readReceipt = !toWrite.stale && toWrite.items.length > 0 ? toWrite.readReceipt : undefined;
  const rawAuthority = readReceipt
    ? captureSessionMessageCacheWriteAuthority(authority.deviceId, authority.sessionId) : null;
  if (shrunk.stage !== 'none') {
    mobileDebugLog('info', 'recovery', 'history disk write shrunk', {
      ...diagnosticRefs(authority.key),
      stage: shrunk.stage,
      beforeItems: snapshot.items.length,
      afterItems: toWrite.items.length,
      droppedDetails: shrunk.droppedDetails,
    });
  }
  try {
    const messages = (rows: readonly RemoteMessage[]) => rows.map(row =>
      row.agentMeta?.isStreaming === true || row.agentMeta?.streaming === true
        ? { ...row, agentMeta: { ...row.agentMeta,
          ...(row.agentMeta.isStreaming === true ? { isStreaming: false } : {}),
          ...(row.agentMeta.streaming === true ? { streaming: false } : {}),
        } } : row);
    const summary = (value: HistoryWorkSummary): HistoryWorkSummary => ({ ...value, isStreaming: false,
      ...(value.preview ? { preview: summary(value.preview) } : {}),
    });
    const items = (values: readonly HistoryViewItem<RemoteMessage>[]): HistoryViewItem<RemoteMessage>[] => values.map(item =>
      item.type === 'messages' ? { ...item, messages: messages(item.messages), ...(item.deferred ? { deferred: summary(item.deferred) } : {}) }
        : { ...item, summary: summary(item.summary), ...(item.children ? { children: items(item.children) } : {}) });
    const text = JSON.stringify({ version: 1, readReceipt: toWrite.readReceipt, items: items(toWrite.items),
      details: [...toWrite.details].filter(([, detail]) => detail.complete && !detail.loading && !detail.error)
        .map(([key, detail]) => [key, { ...detail, messages: messages(detail.messages) }]),
      expanded: [...toWrite.expanded], nextCursor: toWrite.nextCursor, hasMore: toWrite.hasMore,
    });
    const cache = await disk();
    const file = await cache.writeWithFile(authority.key, text, authority.current);
    if (!file) return false;
    recordWrittenSnapshot(authority, generation, snapshot, file);
    const committed = () => authority.current() && cache.isResident(authority.key, file);
    if (rawAuthority && readReceipt) await retireCoveredSessionMessages(rawAuthority, readReceipt, committed);
    return committed();
  } catch { return false; /* Retain outbox ownership when caching fails. */ }
}

export function clearHistoryDisk(deviceId?: string, sessionId?: string): Promise<void> {
  // Fence late reads, pending debounce callbacks and unmount writes synchronously.
  const matches = (key: string) => {
    try {
      const [, , device, session] = JSON.parse(key);
      return (deviceId === undefined || device === deviceId) && (sessionId === undefined || session === sessionId);
    } catch { return true; }
  };
  const isGlobal = deviceId === undefined && sessionId === undefined;
  if (isGlobal) {
    epoch++; keyEpochs.clear(); keyWriteSeq.clear();
  } else {
    for (const [key, value] of keyEpochs) if (matches(key)) keyEpochs.set(key, value + 1);
    for (const key of [...keyWriteSeq.keys()]) if (matches(key)) keyWriteSeq.delete(key);
  }
  for (const key of [...parkedHistoryWrites.keys()]) if (matches(key)) parkedHistoryWrites.delete(key);
  return disk().then(cache => cache.clear(isGlobal ? undefined : matches)).catch(() => undefined);
}
