import { timedStallWork } from '@/debug/stallWork';
import { settleHistoryMessages, settleHistoryViewItems, type HistoryEarlierWindow, type HistoryViewItem, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { getActiveMobileSessionRealm } from '@/config/env';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import {
  createHistoryEntrySizes,
  HistoryDiskStore,
  HISTORY_DISK_DOCUMENT_BUDGET_BYTES,
  HISTORY_DISK_ITEM_BYTES,
  historyExactValueBytes,
  historyUpperBoundBytes,
  historyValueBytes,
} from './historyDiskStore';
import type { RemoteMessage } from './types';
import { captureSessionMessageCacheWriteAuthority, retireCoveredSessionMessages } from './mobileSessionMessageCache';

let store: Promise<HistoryDiskStore> | null = null;
let loadedStore: HistoryDiskStore | null = null;
let epoch = 0;
const MAX_TRACKED_EPOCHS = 512;
const deviceEpochs = new Map<string, number>();
const sessionEpochs = new Map<string, number>();
const keyEpochs = new Map<string, number>();
const chatRoomEpochs = new Map<string, number>();
function chatRoomEpochKey(realm: string, accountId: string | null | undefined, deviceId: string, sessionId: string): string | null {
  if (!accountId || deviceId !== 'chat-server') return null;
  try {
    const parsed = JSON.parse(sessionId) as unknown;
    return Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0]
      ? JSON.stringify([realm, accountId, parsed[0]])
      : null;
  } catch {
    return null;
  }
}
function chatRoomEpochForAuthorityKey(key: string): number {
  try {
    const [realm, accountId, deviceId, sessionId] = JSON.parse(key) as [string, string, string, string];
    const roomKey = chatRoomEpochKey(realm, accountId, deviceId, sessionId);
    return roomKey ? (chatRoomEpochs.get(roomKey) ?? 0) : 0;
  } catch {
    return 0;
  }
}
const bumpScopedEpoch = (map: Map<string, number>, key: string) => {
  const next = (map.get(key) ?? 0) + 1;
  map.delete(key);
  map.set(key, next);
  if (deviceEpochs.size + sessionEpochs.size + keyEpochs.size + chatRoomEpochs.size > MAX_TRACKED_EPOCHS) {
    epoch++;
    deviceEpochs.clear();
    sessionEpochs.clear();
    keyEpochs.clear();
    chatRoomEpochs.clear();
  }
};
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
  const deviceEpoch = deviceEpochs.get(deviceId) ?? 0;
  const sessionEpoch = sessionEpochs.get(sessionId) ?? 0;
  const keyEpoch = keyEpochs.get(key) ?? 0;
  const roomKey = chatRoomEpochKey(realm, owner.accountId, deviceId, sessionId);
  const roomEpoch = roomKey ? (chatRoomEpochs.get(roomKey) ?? 0) : 0;
  const ownerCurrent = () => !!owner.accountId && isMobileAuthOwnerCurrent(owner) && realm === getActiveMobileSessionRealm();
  return {
    key,
    deviceId,
    sessionId,
    ownerCurrent,
    deviceCurrent: () => !!owner.accountId && !!deviceId
      && generation === epoch
      && deviceEpoch === (deviceEpochs.get(deviceId) ?? 0)
      && ownerCurrent(),
    current: () => !!owner.accountId && !!deviceId && !!sessionId
      && generation === epoch
      && deviceEpoch === (deviceEpochs.get(deviceId) ?? 0)
      && sessionEpoch === (sessionEpochs.get(sessionId) ?? 0)
      && keyEpoch === (keyEpochs.get(key) ?? 0)
      && (!roomKey || roomEpoch === (chatRoomEpochs.get(roomKey) ?? 0))
      && ownerCurrent(),
  };
}
type Authority = ReturnType<typeof historyDiskAuthority>;

const PARKED_HISTORY_WRITES_MAX = 6;
type PendingHistoryWrite = { authority: Authority; snapshot: HistoryViewSnapshot<RemoteMessage> };
const parkedHistoryWrites = new Map<string, PendingHistoryWrite>();
const overflowWrites = new Map<string, { timer: ReturnType<typeof setTimeout>; pending: PendingHistoryWrite }>();
function cancelOverflowWrite(key: string) {
  const overflow = overflowWrites.get(key);
  if (!overflow) return;
  clearTimeout(overflow.timer);
  overflowWrites.delete(key);
}
type WrittenSnapshotStamp = {
  key: string;
  generation: string;
  file: string;
  details: HistoryViewSnapshot<RemoteMessage>['details'];
  expanded: HistoryViewSnapshot<RemoteMessage>['expanded'];
  nextCursor: string | null;
  hasMore: boolean;
  readReceipt: HistoryViewSnapshot<RemoteMessage>['readReceipt'];
  earlierWindows: readonly HistoryEarlierWindow<RemoteMessage>[] | undefined;
};
const writtenHistoryStamps = new WeakMap<readonly HistoryViewItem<RemoteMessage>[], WrittenSnapshotStamp>();
const diskGeneration = (authority: Authority) =>
  `${authority.key}\u0000${epoch}\u0000${deviceEpochs.get(authority.deviceId) ?? 0}\u0000${sessionEpochs.get(authority.sessionId) ?? 0}\u0000${keyEpochs.get(authority.key) ?? 0}\u0000${chatRoomEpochForAuthorityKey(authority.key)}`;

function sameEarlierWindows(
  left: readonly HistoryEarlierWindow<RemoteMessage>[] = [],
  right: readonly HistoryEarlierWindow<RemoteMessage>[] = [],
): boolean {
  return left.length === right.length && left.every((window, index) => window === right[index]);
}

export function isHistorySnapshotWritten(
  authority: Authority,
  snapshot: HistoryViewSnapshot<RemoteMessage>,
): boolean {
  const stamp = writtenHistoryStamps.get(snapshot.items);
  if (!stamp || stamp.key !== authority.key || stamp.generation !== diskGeneration(authority)) return false;
  return loadedStore?.isResident(authority.key, stamp.file) === true
    && stamp.details === snapshot.details
    && stamp.expanded === snapshot.expanded
    && stamp.nextCursor === snapshot.nextCursor
    && stamp.hasMore === snapshot.hasMore
    && stamp.readReceipt === snapshot.readReceipt
    && sameEarlierWindows(stamp.earlierWindows, snapshot.earlier?.windows);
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
    earlierWindows: snapshot.earlier?.windows,
  });
}

export function parkHistoryDiskWrite(authority: Authority, snapshot: HistoryViewSnapshot<RemoteMessage>): void {
  if (!authority.current() || isHistorySnapshotWritten(authority, snapshot)) return;
  cancelOverflowWrite(authority.key);
  parkedHistoryWrites.delete(authority.key);
  parkedHistoryWrites.set(authority.key, { authority, snapshot });
  while (parkedHistoryWrites.size > PARKED_HISTORY_WRITES_MAX) {
    const oldestKey = parkedHistoryWrites.keys().next().value!;
    const evicted = parkedHistoryWrites.get(oldestKey);
    parkedHistoryWrites.delete(oldestKey);
    if (evicted) {
      const timer = setTimeout(() => {
        overflowWrites.delete(oldestKey);
        if (evicted.authority.current()) void writeHistoryDisk(evicted.authority, evicted.snapshot);
      }, 0);
      overflowWrites.set(oldestKey, { timer, pending: evicted });
    }
  }
}

export async function flushParkedHistoryDiskWrites(deviceId?: string, sessionId?: string): Promise<void> {
  const keys = [...parkedHistoryWrites.keys()].filter((key) => {
    if (deviceId === undefined) return true;
    try {
      const [, , device, session] = JSON.parse(key);
      return device === deviceId && session === sessionId;
    } catch { return false; }
  });
  for (const key of keys) {
    const parked = parkedHistoryWrites.get(key);
    if (parked) await writeHistoryDisk(parked.authority, parked.snapshot);
  }
}

export type ConversationDiskResidency = {
  authority: Authority;
  generation: string;
  file: string;
};

export function isConversationDiskResident(residency: ConversationDiskResidency | null | undefined): boolean {
  if (!residency || !residency.authority.current()) return false;
  if (residency.generation !== diskGeneration(residency.authority)) return false;
  return loadedStore?.isResident(residency.authority.key, residency.file) === true;
}

const parseHistoryJson = timedStallWork('history_json', (text: string) => JSON.parse(text));
const stringifyHistoryJson = timedStallWork('history_json', (value: unknown) => JSON.stringify(value));

export async function readConversationDiskWithResidency<T>(
  authority: Authority,
  validate: (value: unknown) => value is T,
): Promise<{ value: T; residency: ConversationDiskResidency } | null> {
  if (!authority.current()) return null;
  const generation = diskGeneration(authority);
  try {
    const result = await (await disk()).readWithFile(authority.key, authority.current);
    const value: unknown = result?.text ? parseHistoryJson(result.text) : null;
    if (!result || !authority.current() || !validate(value)) return null;
    return { value, residency: { authority, generation, file: result.file } };
  } catch { return null; }
}

export async function writeConversationDiskWithResidency(
  authority: Authority,
  value: unknown,
): Promise<ConversationDiskResidency | null> {
  if (!authority.current()) return null;
  if (historyValueBytes(value, HISTORY_DISK_ITEM_BYTES) > HISTORY_DISK_ITEM_BYTES) return null;
  const generation = diskGeneration(authority);
  try {
    const file = await (await disk()).writeWithFile(authority.key, stringifyHistoryJson(value), authority.current);
    if (!file || !authority.current()) return null;
    return { authority, generation, file };
  } catch { return null; }
}

export async function readConversationDisk<T>(authority: Authority, validate: (value: unknown) => value is T): Promise<T | null> {
  return (await readConversationDiskWithResidency(authority, validate))?.value ?? null;
}

export async function writeConversationDisk(authority: Authority, value: unknown): Promise<boolean> {
  return (await writeConversationDiskWithResidency(authority, value)) !== null;
}

export function clearConversationDisk(roomId: string): Promise<void> {
  const owner = getMobileAuthOwner();
  const realm = getActiveMobileSessionRealm();
  if (owner.accountId && roomId) {
    bumpScopedEpoch(chatRoomEpochs, JSON.stringify([realm, owner.accountId, roomId]));
  }
  const matches = (key: string) => {
    try { const [region, account, device, session] = JSON.parse(key); return region === realm && account === owner.accountId
      && device === 'chat-server' && JSON.parse(session)[0] === roomId; }
    catch { return false; }
  };
  for (const [key, value] of keyEpochs) if (matches(key)) keyEpochs.set(key, value + 1);
  return (loadedStore ? loadedStore.clear(matches) : disk().then(cache => cache.clear(matches))).catch(() => undefined);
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
function readEarlierWindows(value: unknown): HistoryEarlierWindow<RemoteMessage>[] {
  if (!Array.isArray(value)) return [];
  const windows: HistoryEarlierWindow<RemoteMessage>[] = value;
  return windows.every(window => window && validItems(window.items) && window.items.length > 0
    && typeof window.hasMore === 'boolean' && (window.nextCursor === null || typeof window.nextCursor === 'string'))
    ? windows : [];
}
export function prefetchHistoryDiskIndex(): void {
  void disk().then(cache => cache.warm()).catch(() => undefined);
}

function pendingHistorySnapshot(authority: Authority): HistoryViewSnapshot<RemoteMessage> | undefined {
  const pending = parkedHistoryWrites.get(authority.key) ?? overflowWrites.get(authority.key)?.pending;
  if (!pending?.authority.current()) return undefined;
  const { snapshot } = pending;
  return snapshot.ready && !snapshot.loading && !snapshot.error ? snapshot : undefined;
}

const cachedHistoryFields = timedStallWork('history_fit', function (snapshot: HistoryViewSnapshot<RemoteMessage>) {
  return {
    items: settleHistoryViewItems(snapshot.items),
    details: [...snapshot.details].filter(([, detail]) => detail.complete && !detail.loading && !detail.error)
      .map(([key, detail]) => [key, { ...detail, messages: settleHistoryMessages(detail.messages) }] as const),
  };
});

export async function readHistoryViewCache(authority: Authority): Promise<HistoryViewSnapshot<RemoteMessage> | null> {
  if (!authority.current()) return null;
  const pending = pendingHistorySnapshot(authority);
  if (!pending) return readHistoryDisk(authority);
  const { items, details } = cachedHistoryFields(pending);
  return { ...pending, items, details: new Map(details) };
}

export function peekHistoryDiskCached(authority: Authority): boolean {
  if (!authority.current()) return false;
  if (pendingHistorySnapshot(authority)) return true;
  return loadedStore?.peek(authority.key) === true;
}

export async function hasHistoryDisk(authority: Authority): Promise<boolean> {
  if (!authority.current()) return false;
  if (pendingHistorySnapshot(authority)) return true;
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
    const value = parseHistoryJson(text);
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
    const { earlierWindows, ...fields } = value;
    const windows = readEarlierWindows(earlierWindows);
    return { ...fields, details: new Map(value.details), expanded: new Set(value.expanded),
      ready: true, loading: false, error: null,
      ...(windows.length ? { earlier: { windows, loading: false } } : {}) };
  } catch { return null; }
}
export function fitsHistoryDisk(snapshot: HistoryViewSnapshot<RemoteMessage>): boolean {
  return historyValueBytes([snapshot.items, snapshot.details, snapshot.expanded, snapshot.nextCursor], HISTORY_DISK_ITEM_BYTES - 1024) <= HISTORY_DISK_ITEM_BYTES - 1024;
}
const HISTORY_DISK_SNAPSHOT_LIMIT = HISTORY_DISK_ITEM_BYTES - 1024;
const HISTORY_DISK_ENVELOPE_OVERHEAD = 512;
const entrySizes = createHistoryEntrySizes();

function firstItemSourceId(item: HistoryViewItem<RemoteMessage> | undefined): string | null {
  const id = item?.type === 'work' ? item.summary.firstMessageId : item?.messages[0]?.id;
  return typeof id === 'string' && id.length > 0 && !id.startsWith('history-live:') ? id : null;
}

type ShrinkResult =
  | { snapshot: HistoryViewSnapshot<RemoteMessage>; stage: 'none' | 'drop-earlier' | 'drop-collapsed' | 'drop-details' | 'trim-items'; droppedDetails: number }
  | null;

const shrinkHistorySnapshotForDisk = timedStallWork('history_fit', function (snapshot: HistoryViewSnapshot<RemoteMessage>): ShrinkResult {
  const limit = HISTORY_DISK_SNAPSHOT_LIMIT;
  if (snapshot.earlier) {
    const loaded = [snapshot.items, snapshot.details, snapshot.expanded, snapshot.nextCursor, snapshot.earlier.windows];
    if (historyValueBytes(loaded, limit, 0, entrySizes) <= limit) return { snapshot, stage: 'none', droppedDetails: 0 };
    const withoutDetails = { ...snapshot, details: new Map(), expanded: new Set<string>() };
    if (historyValueBytes([snapshot.items, snapshot.nextCursor, snapshot.earlier.windows], limit, 0, entrySizes) <= limit) {
      return { snapshot: withoutDetails, stage: 'drop-details', droppedDetails: snapshot.details.size };
    }
    const latest = shrinkHistorySnapshotForDisk({ ...snapshot, earlier: undefined });
    return latest && { ...latest, stage: latest.stage === 'none' ? 'drop-earlier' : latest.stage };
  }
  const fields = [snapshot.items, snapshot.details, snapshot.expanded, snapshot.nextCursor];
  const full = { snapshot, stage: 'none' as const, droppedDetails: 0 };
  if (historyUpperBoundBytes(fields, limit, 0, entrySizes) <= limit) return full;

  let itemBytes = 0;
  let bestStart = -1;
  for (let i = snapshot.items.length - 1; i >= 0; i -= 1) {
    const item = snapshot.items[i]!;
    const remaining = limit - itemBytes - 16;
    const size = historyExactValueBytes(item, remaining, 2, entrySizes);
    if (size > remaining) {
      itemBytes = Infinity;
      break;
    }
    itemBytes += size + 16;
    if (i > 0) {
      const cursor = firstItemSourceId(item);
      const cursorLimit = limit - itemBytes - HISTORY_DISK_ENVELOPE_OVERHEAD;
      if (cursor && historyExactValueBytes(cursor, cursorLimit) <= cursorLimit) bestStart = i;
    }
  }
  const folded: HistoryViewSnapshot<RemoteMessage> = { ...snapshot, details: new Map(), expanded: new Set() };
  const metadataLimit = limit - itemBytes;
  const fitsMetadata = (candidate: HistoryViewSnapshot<RemoteMessage>) =>
    historyValueBytes([[], candidate.details, candidate.expanded, candidate.nextCursor], metadataLimit, 0, entrySizes) <= metadataLimit;
  if (metadataLimit > 0) {
    if (fitsMetadata(snapshot)) return full;
    if (snapshot.details.size > 0) {
      const expandedDetails = new Map(
        [...snapshot.details].filter(([key, detail]) =>
          snapshot.expanded.has(key) && detail.complete && !detail.loading && !detail.error),
      );
      const dropped = snapshot.details.size - expandedDetails.size;
      const withoutCollapsed = { ...snapshot, details: expandedDetails };
      if (dropped > 0 && fitsMetadata(withoutCollapsed)) {
        return { snapshot: withoutCollapsed, stage: 'drop-collapsed', droppedDetails: dropped };
      }
    }
    if (fitsMetadata(folded)) {
      return { snapshot: folded, stage: 'drop-details', droppedDetails: snapshot.details.size };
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
});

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
  if (!authority.current() || !snapshot.ready || snapshot.loading || snapshot.error) return false;
  cancelOverflowWrite(authority.key);
  parkedHistoryWrites.delete(authority.key);
  const generation = diskGeneration(authority);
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
    const text = stringifyHistoryJson({ version: 1, readReceipt: toWrite.readReceipt, ...cachedHistoryFields(toWrite),
      expanded: [...toWrite.expanded], nextCursor: toWrite.nextCursor, hasMore: toWrite.hasMore,
      ...(toWrite.earlier ? { earlierWindows: toWrite.earlier.windows } : {}),
    });
    const cache = await disk();
    const file = await cache.writeWithFile(authority.key, text, authority.current);
    if (!file) return false;
    recordWrittenSnapshot(authority, generation, snapshot, file);
    const committed = () => authority.current() && cache.isResident(authority.key, file);
    if (rawAuthority && readReceipt) await retireCoveredSessionMessages(rawAuthority, readReceipt, committed);
    return committed();
  } catch { return false; }
}

export function clearHistoryDisk(deviceId?: string, sessionId?: string): Promise<void> {
  const matches = (key: string) => {
    try {
      const [, , device, session] = JSON.parse(key);
      return (deviceId === undefined || device === deviceId) && (sessionId === undefined || session === sessionId);
    } catch { return true; }
  };
  const isGlobal = deviceId === undefined && sessionId === undefined;
  if (isGlobal) {
    epoch++;
    deviceEpochs.clear();
    sessionEpochs.clear();
    keyEpochs.clear();
    chatRoomEpochs.clear();
  } else {
    if (deviceId !== undefined && sessionId !== undefined) {
      const targetKey = historyDiskAuthority(deviceId, sessionId).key;
      for (const key of [...keyEpochs.keys()]) {
        if (key !== targetKey && matches(key)) keyEpochs.delete(key);
      }
      bumpScopedEpoch(keyEpochs, targetKey);
    } else if (deviceId !== undefined) {
      for (const key of [...keyEpochs.keys()]) {
        if (matches(key)) keyEpochs.delete(key);
      }
      if (deviceId === 'chat-server') chatRoomEpochs.clear();
      bumpScopedEpoch(deviceEpochs, deviceId);
    } else if (sessionId !== undefined) {
      for (const key of [...keyEpochs.keys()]) {
        if (matches(key)) keyEpochs.delete(key);
      }
      bumpScopedEpoch(sessionEpochs, sessionId);
    }
  }
  for (const key of overflowWrites.keys()) if (matches(key)) cancelOverflowWrite(key);
  for (const key of [...parkedHistoryWrites.keys()]) if (matches(key)) parkedHistoryWrites.delete(key);
  return disk().then(cache => cache.clear(isGlobal ? undefined : matches)).catch(() => undefined);
}
