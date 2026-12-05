import type { HistoryViewItem, HistoryViewSnapshot, HistoryWorkSummary } from '@cindy/maker-shared/message-window';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { getActiveMobileSessionRealm } from '@/config/env';
import { HistoryDiskStore, HISTORY_DISK_ITEM_BYTES, historyValueBytes } from './historyDiskStore';
import type { RemoteMessage } from './types';

let store: Promise<HistoryDiskStore> | null = null;
let loadedStore: HistoryDiskStore | null = null;
let epoch = 0;
const keyEpochs = new Map<string, number>();
const disk = () => store ??= import('./historyDiskStoreExpo')
  .then(({ createHistoryDiskIO }) => {
    loadedStore = new HistoryDiskStore(createHistoryDiskIO());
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
const PARKED_HISTORY_WRITES_MAX = 8;
const parkedHistoryWrites = new Map<string, { authority: Authority; snapshot: HistoryViewSnapshot<RemoteMessage> }>();
// The disk generation a snapshot object was last written under; the same object is not
// serialized again until a clear or account change moves that generation.
const writtenHistorySnapshots = new WeakMap<object, string>();
const diskGeneration = (key: string) => `${key}\u0000${epoch}\u0000${keyEpochs.get(key) ?? 0}`;

/** Write later, when the app goes to the background; see flushParkedHistoryDiskWrites. */
export function parkHistoryDiskWrite(authority: Authority, snapshot: HistoryViewSnapshot<RemoteMessage>): void {
  if (!authority.current() || writtenHistorySnapshots.get(snapshot) === diskGeneration(authority.key)) return;
  parkedHistoryWrites.delete(authority.key);
  parkedHistoryWrites.set(authority.key, { authority, snapshot });
  // Overflow only loses a cold-start cache entry; the reopened task reads the host again.
  while (parkedHistoryWrites.size > PARKED_HISTORY_WRITES_MAX) {
    parkedHistoryWrites.delete(parkedHistoryWrites.keys().next().value!);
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
export async function writeHistoryDisk(authority: Authority, snapshot: HistoryViewSnapshot<RemoteMessage>): Promise<boolean> {
  // Any write for this task is at least as new as a parked one.
  parkedHistoryWrites.delete(authority.key);
  if (!authority.current() || !snapshot.ready || snapshot.loading || snapshot.error) return false;
  const generation = diskGeneration(authority.key);
  if (writtenHistorySnapshots.get(snapshot) === generation) return true;
  if (!fitsHistoryDisk(snapshot)) return false;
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
    const text = JSON.stringify({ version: 1, readReceipt: snapshot.readReceipt, items: items(snapshot.items),
      details: [...snapshot.details].filter(([, detail]) => detail.complete && !detail.loading && !detail.error)
        .map(([key, detail]) => [key, { ...detail, messages: messages(detail.messages) }]),
      expanded: [...snapshot.expanded], nextCursor: snapshot.nextCursor, hasMore: snapshot.hasMore,
    });
    const saved = await (await disk()).write(authority.key, text, authority.current);
    if (saved) writtenHistorySnapshots.set(snapshot, generation);
    return saved;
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
  if (deviceId === undefined && sessionId === undefined) { epoch++; keyEpochs.clear(); }
  else for (const [key, value] of keyEpochs) if (matches(key)) keyEpochs.set(key, value + 1);
  for (const key of [...parkedHistoryWrites.keys()]) if (matches(key)) parkedHistoryWrites.delete(key);
  return disk().then(cache => cache.clear(matches)).catch(() => undefined);
}
