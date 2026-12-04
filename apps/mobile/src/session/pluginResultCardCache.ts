import AsyncStorage from '@react-native-async-storage/async-storage';
import type { RemoteResourceBlock, RemoteResourceChangedPayload } from '@cindy/device-link';

/** Matches the Host's PR status cache TTL (PrStatusService default 60s). */
export const PLUGIN_RESOURCE_PR_REFRESH_MS = 60_000;

/** Bounded LRU memory budget (entries + UTF-8 payload bytes), mirroring Desktop's ghostCardStore. */
export const MAX_PLUGIN_RESOURCE_CACHE_ENTRIES = 256;
export const MAX_PLUGIN_RESOURCE_CACHE_BYTES = 4 * 1024 * 1024;

/** Cold-start disk persistence bounds (lightweight non-mail cards only, well inside Android's 6 MiB AsyncStorage cap). */
const STORAGE_KEY_PREFIX = 'cindy.mobile.pluginResultCard.v1.';
export const MAX_PERSISTED_CARD_ENTRIES = 120;
export const MAX_PERSISTED_CARD_BYTES = 256 * 1024;
export const MAX_PERSISTED_CARD_ENTRY_BYTES = 16 * 1024;
const PERSIST_DEBOUNCE_MS = 1_200;

export interface PluginResourceCacheMeta {
  binding: string;
  accountGeneration: number;
  deviceId: string;
  sessionId: string;
  initialCallId: string;
  collectionId: string;
  kind: string;
  followMailReplacement: boolean;
  /** Signed-in user ID for account-scoped cold-start persistence; omitted when unknown. */
  persistUserId?: string;
}

export interface PluginResourceSnapshot {
  callId: string;
  blocks: RemoteResourceBlock[];
  title: string;
  error: boolean;
  pollsPrStatus: boolean;
  superseded: boolean;
}

export interface CachedPluginResource extends PluginResourceCacheMeta, PluginResourceSnapshot {
  fetchedAt: number;
  connectionEpoch: number;
  stale: boolean;
  bytes: number;
}

interface StoredCardRow {
  deviceId: string;
  sessionId: string;
  initialCallId: string;
  callId: string;
  title: string;
  blocks: RemoteResourceBlock[];
  pollsPrStatus: boolean;
  superseded: boolean;
}

interface InFlightRead {
  meta: PluginResourceCacheMeta;
  connectionEpoch: number;
  clearEpoch: number;
  deviceEpoch: number;
  version: number;
  promise: Promise<PluginResourceSnapshot>;
  activeConsumers: Set<() => boolean>;
}

// Child discovery can mount hundreds of cold cards. Keep those GETs out of the
// transport's 12-active/128-queued admission burst; ordinary roots keep their
// existing path. Pending work is bounded by the execution card-store ceiling.
const MAX_ACTIVE_SPAWN_READS = 4;
const MAX_QUEUED_SPAWN_READS = 5000;
interface QueuedSpawnRead {
  current(): boolean;
  run(): Promise<PluginResourceSnapshot>;
  resolve(value: PluginResourceSnapshot): void;
  reject(error: Error): void;
}
interface SpawnReadQueue { active: number; pending: Map<string, QueuedSpawnRead> }
const spawnReadQueues = new Map<string, SpawnReadQueue>();

function drainSpawnReads(deviceId: string, queue: SpawnReadQueue): void {
  while (queue.active < MAX_ACTIVE_SPAWN_READS && queue.pending.size) {
    const [binding, job] = queue.pending.entries().next().value!;
    queue.pending.delete(binding);
    if (!job.current()) { job.reject(new Error(PLUGIN_RESOURCE_SUPERSEDED_ERROR)); continue; }
    queue.active += 1;
    void Promise.resolve().then(() => {
      if (!job.current()) throw new Error(PLUGIN_RESOURCE_SUPERSEDED_ERROR);
      return job.run();
    }).then(job.resolve, job.reject).finally(() => {
      queue.active -= 1;
      drainSpawnReads(deviceId, queue);
    });
  }
  if (!queue.active && !queue.pending.size && spawnReadQueues.get(deviceId) === queue) spawnReadQueues.delete(deviceId);
}

function readSpawnCard(
  meta: PluginResourceCacheMeta, current: () => boolean, run: () => Promise<PluginResourceSnapshot>,
): Promise<PluginResourceSnapshot> {
  if (meta.collectionId !== 'plugin-results' || meta.kind !== 'card' || !meta.initialCallId.includes('::sp')) return run();
  return new Promise((resolve, reject) => {
    const queue = spawnReadQueues.get(meta.deviceId) ?? { active: 0, pending: new Map<string, QueuedSpawnRead>() };
    const previous = queue.pending.get(meta.binding);
    if (previous) { queue.pending.delete(meta.binding); previous.reject(new Error(PLUGIN_RESOURCE_SUPERSEDED_ERROR)); }
    if (queue.pending.size >= MAX_QUEUED_SPAWN_READS) {
      for (const [key, job] of queue.pending) {
        if (!job.current()) {
          queue.pending.delete(key);
          job.reject(new Error(PLUGIN_RESOURCE_SUPERSEDED_ERROR));
        }
      }
    }
    if (queue.pending.size >= MAX_QUEUED_SPAWN_READS) { reject(new Error('Too many pending plugin cards')); return; }
    spawnReadQueues.set(meta.deviceId, queue);
    queue.pending.set(meta.binding, { current, run, resolve, reject });
    drainSpawnReads(meta.deviceId, queue);
  });
}

const entries = new Map<string, CachedPluginResource>();
const inflight = new Map<string, InFlightRead>();
const listeners = new Map<string, Set<() => void>>();
const requestVersions = new Map<string, number>();
const activeReadCounts = new Map<string, { count: number }>();
const deviceEvictionEpochs = new Map<string, number>();
const deletedBindings = new Set<string>();
const hydrations = new Map<string, Promise<void>>();
const pendingHydrations = new Set<string>();

let clearEpoch = 0;
let storageEpoch = 0;
let highestAccountGeneration = 0;
let totalBytes = 0;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPersist: { accountGeneration: number; userId: string } | null = null;
let activePersistScope: { accountGeneration: number; userId: string } | null = null;
let diskQueue: Promise<void> = Promise.resolve();

/** Serialize AsyncStorage mutations so revoke/clear can never race with an in-flight debounced snapshot write. */
function enqueueDiskOp(op: () => Promise<void>): Promise<void> {
  const next = diskQueue.then(op, op);
  diskQueue = next.catch(() => undefined);
  return next;
}

function storageKeyForUser(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${userId}`;
}

export function buildPluginResourceCacheKey(
  accountGeneration: number,
  deviceId: string | undefined,
  sessionId: string,
  callId: string,
  collectionId: string,
  kind: string,
  followMailReplacement: boolean,
): string {
  return JSON.stringify([accountGeneration, deviceId, sessionId, callId, collectionId, kind, followMailReplacement]);
}

function estimateUtf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function estimateSnapshotBytes(snapshot: Pick<PluginResourceSnapshot, 'blocks' | 'title'>): number {
  let serialized = '';
  try {
    serialized = JSON.stringify(snapshot.blocks);
  } catch {
    serialized = '';
  }
  return estimateUtf8Bytes(serialized) + estimateUtf8Bytes(snapshot.title);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Persist only lightweight, non-mail, non-form plugin cards (such as PR/MR cards).
 * Mail drafts / editable forms stay memory-only for privacy; plugin icons stay memory-only for size.
 */
function isPersistableCardBlocks(blocks: readonly RemoteResourceBlock[], bytes: number): boolean {
  if (bytes > MAX_PERSISTED_CARD_ENTRY_BYTES) return false;
  for (const block of blocks) {
    const data = isRecord(block.data) ? block.data : undefined;
    if (block.primitive === 'plugin-card-actions' && data) {
      if (data.mail || data.legacyMail) return false;
      if (Array.isArray(data.form) && data.form.length > 0) return false;
    }
    if (typeof data?.url === 'string' && data.url.startsWith('data:')) return false;
  }
  return true;
}

function isPersistableEntry(entry: CachedPluginResource): boolean {
  return (
    entry.collectionId === 'plugin-results' &&
    entry.kind === 'card' &&
    !entry.followMailReplacement &&
    !entry.error &&
    isPersistableCardBlocks(entry.blocks, entry.bytes)
  );
}

function notifyBinding(binding: string): void {
  const bucket = listeners.get(binding);
  if (!bucket) return;
  for (const listener of [...bucket]) listener();
}

function notifyAllBindings(bindings: Iterable<string>): void {
  for (const binding of bindings) notifyBinding(binding);
}

function bumpVersion(binding: string): number {
  const next = (requestVersions.get(binding) ?? 0) + 1;
  requestVersions.set(binding, next);
  return next;
}

function releaseUnusedVersion(binding: string): void {
  if (!entries.has(binding) && !listeners.has(binding) && !activeReadCounts.has(binding)) {
    requestVersions.delete(binding);
  }
}

function deviceEpochOf(deviceId: string): number {
  return deviceEvictionEpochs.get(deviceId) ?? 0;
}

function removeEntry(binding: string): CachedPluginResource | undefined {
  const existing = entries.get(binding);
  if (!existing) return undefined;
  entries.delete(binding);
  totalBytes = Math.max(0, totalBytes - existing.bytes);
  releaseUnusedVersion(binding);
  return existing;
}

export const PLUGIN_RESOURCE_SUPERSEDED_ERROR = 'PLUGIN_RESOURCE_SUPERSEDED';

export function isPluginResourceUnavailableError(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return /NOT_FOUND|FORBIDDEN|UNAUTHORIZED/.test(String(code ?? '') + String(error));
}

function evictOverflow(protectedBinding?: string): void {
  for (const binding of [...entries.keys()]) {
    if (entries.size <= MAX_PLUGIN_RESOURCE_CACHE_ENTRIES && totalBytes <= MAX_PLUGIN_RESOURCE_CACHE_BYTES) break;
    // Never evict an entry currently displayed by a mounted subscriber.
    if (binding === protectedBinding || listeners.has(binding)) continue;
    removeEntry(binding);
  }
}

/** Pure lookup safe to call inside useSyncExternalStore getSnapshot during React render. */
export function peekPluginResourceCache(binding: string): CachedPluginResource | undefined {
  return entries.get(binding);
}

/** Refresh LRU recency outside render (in useEffect) so hot cards survive eviction. */
export function touchPluginResourceCache(binding: string): void {
  const existing = entries.get(binding);
  if (!existing) return;
  entries.delete(binding);
  entries.set(binding, existing);
}

export function subscribePluginResourceCache(binding: string, listener: () => void): () => void {
  let bucket = listeners.get(binding);
  if (!bucket) {
    bucket = new Set();
    listeners.set(binding, bucket);
  }
  bucket.add(listener);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) {
      listeners.delete(binding);
      releaseUnusedVersion(binding);
    }
  };
}

export function isPluginResourceReadCurrent(
  binding: string,
  deviceId: string,
  accountGeneration: number,
  epoch: number,
  deviceEpoch: number,
  version: number,
): boolean {
  return (
    epoch === clearEpoch &&
    accountGeneration >= highestAccountGeneration &&
    deviceEpoch === deviceEpochOf(deviceId) &&
    (requestVersions.get(binding) ?? 0) === version
  );
}

/** Monotonic fence for non-cached (oversized) local fallbacks so revoke/clear hides them too. */
export function isPluginResourceFenceCurrent(deviceId: string, epoch: number, deviceEpoch: number): boolean {
  return epoch === clearEpoch && deviceEpoch === deviceEpochOf(deviceId);
}

export interface PluginResourceReadHandle {
  promise: Promise<PluginResourceSnapshot>;
  joined: boolean;
  clearEpoch: number;
  deviceEpoch: number;
  version: number;
}

/**
 * Deduplicate concurrent ordinary reads for the same (binding, connectionEpoch), while
 * allowing forced refreshes (push, foreground, retry, reconnect, PR poll) to bypass older
 * in-flight requests so stale replies never overwrite newer state.
 */
export function beginPluginResourceRead(
  meta: PluginResourceCacheMeta,
  options: {
    force: boolean;
    connectionEpoch: number;
    isActive?: () => boolean;
    loader: (isStillCurrent: () => boolean) => Promise<PluginResourceSnapshot>;
  },
): PluginResourceReadHandle {
  if (meta.accountGeneration > highestAccountGeneration) {
    highestAccountGeneration = meta.accountGeneration;
  }
  const currentDeviceEpoch = deviceEpochOf(meta.deviceId);
  if (!options.force) {
    const pending = inflight.get(meta.binding);
    if (
      pending &&
      pending.connectionEpoch === options.connectionEpoch &&
      pending.clearEpoch === clearEpoch &&
      pending.deviceEpoch === currentDeviceEpoch &&
      pending.version === (requestVersions.get(meta.binding) ?? 0)
    ) {
      pending.activeConsumers.add(options.isActive ?? (() => true));
      return {
        promise: pending.promise,
        joined: true,
        clearEpoch: pending.clearEpoch,
        deviceEpoch: pending.deviceEpoch,
        version: pending.version,
      };
    }
  }
  const epoch = clearEpoch;
  const version = bumpVersion(meta.binding);
  const activeReads = activeReadCounts.get(meta.binding) ?? { count: 0 };
  activeReads.count += 1;
  activeReadCounts.set(meta.binding, activeReads);
  const handleRef = { clearEpoch: epoch, deviceEpoch: currentDeviceEpoch, version };
  const activeConsumers = new Set([options.isActive ?? (() => true)]);
  const isStillCurrent = () =>
    isPluginResourceReadCurrent(
      meta.binding,
      meta.deviceId,
      meta.accountGeneration,
      epoch,
      currentDeviceEpoch,
      version,
    );
  const promise = Promise.resolve()
    .then(() => readSpawnCard(meta,
      () => isStillCurrent() && [...activeConsumers].some(isActive => isActive()),
      () => options.loader(isStillCurrent)))
    .then(
      (snapshot) => {
        commitPluginResourceCache(meta, snapshot, handleRef, options.connectionEpoch);
        return snapshot;
      },
      (error) => {
        if (!(error instanceof Error && error.message === PLUGIN_RESOURCE_SUPERSEDED_ERROR)) {
          if (isPluginResourceUnavailableError(error)) deleteCachedPluginResource(meta, handleRef);
          else markCachedPluginResourceStale(meta, handleRef);
        }
        throw error;
      },
    );
  inflight.set(meta.binding, {
    meta,
    connectionEpoch: options.connectionEpoch,
    clearEpoch: epoch,
    deviceEpoch: currentDeviceEpoch,
    version,
    promise,
    activeConsumers,
  });
  void promise
    .finally(() => {
      if (inflight.get(meta.binding)?.promise === promise) {
        inflight.delete(meta.binding);
      }
      activeReads.count -= 1;
      if (activeReads.count === 0 && activeReadCounts.get(meta.binding) === activeReads) {
        activeReadCounts.delete(meta.binding);
      }
      // The Hook also checks this version after awaiting the read.
      queueMicrotask(() => releaseUnusedVersion(meta.binding));
    })
    .catch(() => undefined);
  return { promise, joined: false, clearEpoch: epoch, deviceEpoch: currentDeviceEpoch, version };
}

export function commitPluginResourceCache(
  meta: PluginResourceCacheMeta,
  snapshot: PluginResourceSnapshot,
  handle: Pick<PluginResourceReadHandle, 'clearEpoch' | 'deviceEpoch' | 'version'>,
  connectionEpoch: number,
  now = Date.now(),
): boolean {
  if (
    !isPluginResourceReadCurrent(
      meta.binding,
      meta.deviceId,
      meta.accountGeneration,
      handle.clearEpoch,
      handle.deviceEpoch,
      handle.version,
    )
  ) {
    return false;
  }
  deletedBindings.delete(meta.binding);
  const bytes = estimateSnapshotBytes(snapshot);
  if (bytes > MAX_PLUGIN_RESOURCE_CACHE_BYTES) {
    const removed = removeEntry(meta.binding);
    if (removed) {
      notifyBinding(meta.binding);
      if (removed.persistUserId && isPersistableEntry(removed)) {
        schedulePersist(removed.accountGeneration, removed.persistUserId);
      }
    }
    return false;
  }
  const previous = removeEntry(meta.binding);
  const persistUserId = meta.persistUserId || previous?.persistUserId;
  const next: CachedPluginResource = {
    ...meta,
    ...(persistUserId ? { persistUserId } : {}),
    ...snapshot,
    fetchedAt: now,
    connectionEpoch,
    stale: false,
    bytes,
  };
  entries.set(meta.binding, next);
  totalBytes += bytes;
  evictOverflow(meta.binding);
  notifyBinding(meta.binding);
  if (persistUserId && (isPersistableEntry(next) || (previous && isPersistableEntry(previous)))) {
    schedulePersist(next.accountGeneration, persistUserId);
  }
  return true;
}

export function deleteCachedPluginResource(
  meta: Pick<PluginResourceCacheMeta, 'binding' | 'deviceId' | 'accountGeneration' | 'persistUserId'>,
  handle: Pick<PluginResourceReadHandle, 'clearEpoch' | 'deviceEpoch' | 'version'>,
): boolean {
  if (
    !isPluginResourceReadCurrent(
      meta.binding,
      meta.deviceId,
      meta.accountGeneration,
      handle.clearEpoch,
      handle.deviceEpoch,
      handle.version,
    )
  ) {
    return false;
  }
  if (meta.persistUserId && pendingHydrations.has(JSON.stringify([meta.accountGeneration, meta.persistUserId]))) {
    deletedBindings.add(meta.binding);
  }
  const removed = removeEntry(meta.binding);
  if (!removed) return false;
  notifyBinding(meta.binding);
  const persistUserId = meta.persistUserId || removed.persistUserId;
  if (persistUserId && isPersistableEntry(removed)) {
    schedulePersist(meta.accountGeneration, persistUserId);
  }
  return true;
}

/** Keep last-known blocks visible after a transient failure, but force the next remount to revalidate. */
export function markCachedPluginResourceStale(
  meta: Pick<PluginResourceCacheMeta, 'binding' | 'deviceId' | 'accountGeneration'>,
  handle: Pick<PluginResourceReadHandle, 'clearEpoch' | 'deviceEpoch' | 'version'>,
): void {
  if (
    !isPluginResourceReadCurrent(
      meta.binding,
      meta.deviceId,
      meta.accountGeneration,
      handle.clearEpoch,
      handle.deviceEpoch,
      handle.version,
    )
  ) {
    return;
  }
  const existing = entries.get(meta.binding);
  if (existing && !existing.stale) {
    entries.set(meta.binding, { ...existing, stale: true });
  }
}

function matchesPush(
  target: { deviceId: string; collectionId: string; kind: string; sessionId: string; initialCallId: string; callId?: string },
  deviceId: string,
  payload: RemoteResourceChangedPayload,
): boolean {
  if (target.deviceId !== deviceId || target.collectionId !== payload.collectionId) return false;
  if (!payload.resourceRefs?.length) return true;
  const initialId = JSON.stringify([target.sessionId, target.initialCallId]);
  const resolvedId = target.callId && target.callId !== target.initialCallId
    ? JSON.stringify([target.sessionId, target.callId])
    : initialId;
  return payload.resourceRefs.some(
    (ref) => ref.kind === target.kind && (ref.id === initialId || ref.id === resolvedId),
  );
}

/**
 * Mark matching cached plugin cards/identities stale when the Host pushes a resource change,
 * including cards currently scrolled off-screen (unmounted) so returning revalidates without flashing loading.
 */
export function invalidatePluginResourceCache(
  deviceId: string,
  payload: RemoteResourceChangedPayload,
): void {
  if (payload.collectionId !== 'plugin-results' && payload.collectionId !== 'plugin-identities') return;
  for (const [binding, entry] of [...entries]) {
    if (!matchesPush(entry, deviceId, payload)) continue;
    bumpVersion(binding);
    inflight.delete(binding);
    if (!entry.stale) entries.set(binding, { ...entry, stale: true });
  }
  for (const [binding, pending] of [...inflight]) {
    if (!matchesPush(pending.meta, deviceId, payload)) continue;
    bumpVersion(binding);
    inflight.delete(binding);
  }
}

/**
 * Retain cached display blocks while marking them stale so offline / backgrounded / unsubscribed
 * intervals never flash "Loading", yet silently revalidate once online & focused again.
 */
export function markPluginResultCardCacheStaleForDevice(deviceId?: string): void {
  for (const [binding, entry] of [...entries]) {
    if (deviceId !== undefined && entry.deviceId !== deviceId) continue;
    bumpVersion(binding);
    inflight.delete(binding);
    if (!entry.stale) entries.set(binding, { ...entry, stale: true });
  }
  for (const [binding, pending] of [...inflight]) {
    if (deviceId !== undefined && pending.meta.deviceId !== deviceId) continue;
    bumpVersion(binding);
    inflight.delete(binding);
  }
}

export function markPluginResultCardCacheStaleForReleasedTopics(
  deviceId: string,
  topics: readonly string[],
): void {
  if (topics.includes('sessions')) markPluginResultCardCacheStaleForDevice(deviceId);
}

/**
 * Drop all cached entries for a revoked or removed device, fence any in-flight reads,
 * and scrub that device's persisted snapshots from AsyncStorage so restart never revives them.
 */
export function evictPluginResultCardCacheForDevice(deviceId: string): void {
  deviceEvictionEpochs.set(deviceId, deviceEpochOf(deviceId) + 1);
  const removed = new Set<string>();
  for (const [binding, entry] of [...entries]) {
    if (entry.deviceId !== deviceId) continue;
    bumpVersion(binding);
    inflight.delete(binding);
    if (removeEntry(binding)) removed.add(binding);
  }
  for (const [binding, pending] of [...inflight]) {
    if (pending.meta.deviceId !== deviceId) continue;
    bumpVersion(binding);
    inflight.delete(binding);
  }
  for (const binding of [...listeners.keys()]) {
    if (removed.has(binding)) continue;
    try {
      const parsed: unknown = JSON.parse(binding);
      if (Array.isArray(parsed) && parsed[1] === deviceId) removed.add(binding);
    } catch {
      // Ignore malformed keys
    }
  }
  notifyAllBindings(removed);
  void purgeDeviceFromPersistedStorage(deviceId);
}

/**
 * Hydrate persisted lightweight plugin cards for this account into process memory.
 * Hydrated entries start marked stale (fetchedAt=0, connectionEpoch=-1) so cold starts
 * paint immediately and silently revalidate as soon as the Host is reachable.
 */
export function hydratePluginResultCardCache(accountGeneration: number, userId: string): Promise<void> {
  if (!userId.trim()) return Promise.resolve();
  activePersistScope = { accountGeneration, userId };
  const hydrationKey = JSON.stringify([accountGeneration, userId]);
  const existing = hydrations.get(hydrationKey);
  if (existing) return existing;
  pendingHydrations.add(hydrationKey);
  const epoch = storageEpoch;
  const capturedClearEpoch = clearEpoch;
  const task = AsyncStorage.getItem(storageKeyForUser(userId))
    .catch(() => null)
    .then((raw) => {
      if (!raw || epoch !== storageEpoch || capturedClearEpoch !== clearEpoch) return;
      const notified: string[] = [];
      // Stored newest-first; reverse so newest entries land at the LRU tail.
      for (const row of parseStoredRows(raw).reverse()) {
        if (deviceEpochOf(row.deviceId) > 0) continue;
        const binding = buildPluginResourceCacheKey(
          accountGeneration,
          row.deviceId,
          row.sessionId,
          row.initialCallId,
          'plugin-results',
          'card',
          false,
        );
        // Never overwrite a live response or resurrect a card already confirmed deleted/revoked.
        if (entries.has(binding) || deletedBindings.has(binding)) continue;
        const bytes = estimateSnapshotBytes({ blocks: row.blocks, title: row.title });
        if (!isPersistableCardBlocks(row.blocks, bytes)) continue;
        const entry: CachedPluginResource = {
          binding,
          accountGeneration,
          deviceId: row.deviceId,
          sessionId: row.sessionId,
          initialCallId: row.initialCallId,
          callId: row.callId,
          collectionId: 'plugin-results',
          kind: 'card',
          followMailReplacement: false,
          persistUserId: userId,
          blocks: row.blocks,
          title: row.title,
          error: false,
          pollsPrStatus: row.pollsPrStatus,
          superseded: row.superseded,
          fetchedAt: 0,
          connectionEpoch: -1,
          stale: true,
          bytes,
        };
        entries.set(binding, entry);
        totalBytes += bytes;
        notified.push(binding);
      }
      evictOverflow();
      notifyAllBindings(notified);
    }).finally(() => {
      if (epoch !== storageEpoch || capturedClearEpoch !== clearEpoch) return;
      pendingHydrations.delete(hydrationKey);
      // Tombstones only fence the disk read that was in progress.
      if (pendingHydrations.size === 0) deletedBindings.clear();
    });
  hydrations.set(hydrationKey, task);
  return task;
}

function schedulePersist(accountGeneration: number, userId: string): void {
  if (!userId.trim()) return;
  activePersistScope = { accountGeneration, userId };
  pendingPersist = { accountGeneration, userId };
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const target = pendingPersist;
    pendingPersist = null;
    if (target) void writeSnapshot(target.accountGeneration, target.userId);
  }, PERSIST_DEBOUNCE_MS);
}

async function writeSnapshot(accountGeneration: number, userId: string): Promise<void> {
  const epoch = storageEpoch;
  // Wait for cold-start hydration first so the first live card does not overwrite older stored cards.
  await hydrations.get(JSON.stringify([accountGeneration, userId]));
  if (epoch !== storageEpoch) return;
  await enqueueDiskOp(async () => {
    if (epoch !== storageEpoch) return;
    const rows: StoredCardRow[] = [];
    for (const entry of [...entries.values()].reverse()) {
      if (
        entry.accountGeneration !== accountGeneration ||
        entry.persistUserId !== userId ||
        !isPersistableEntry(entry)
      ) {
        continue;
      }
      rows.push({
        deviceId: entry.deviceId,
        sessionId: entry.sessionId,
        initialCallId: entry.initialCallId,
        callId: entry.callId,
        title: entry.title,
        blocks: entry.blocks,
        pollsPrStatus: entry.pollsPrStatus,
        superseded: entry.superseded,
      });
      if (rows.length >= MAX_PERSISTED_CARD_ENTRIES) break;
    }
    const storageKey = storageKeyForUser(userId);
    let serialized = JSON.stringify({ version: 1, rows });
    while (estimateUtf8Bytes(serialized) > MAX_PERSISTED_CARD_BYTES && rows.length > 0) {
      rows.length = Math.floor(rows.length / 2);
      serialized = JSON.stringify({ version: 1, rows });
    }
    if (rows.length === 0) {
      await AsyncStorage.removeItem(storageKey).catch(() => undefined);
      return;
    }
    await AsyncStorage.setItem(storageKey, serialized).catch(() => undefined);
    if (epoch !== storageEpoch) await AsyncStorage.removeItem(storageKey).catch(() => undefined);
  });
}

async function purgeDeviceFromPersistedStorage(deviceId: string): Promise<void> {
  const epoch = storageEpoch;
  if (activePersistScope) {
    await hydrations.get(JSON.stringify([activePersistScope.accountGeneration, activePersistScope.userId]));
    if (epoch !== storageEpoch) return;
  }
  await enqueueDiskOp(async () => {
    if (epoch !== storageEpoch) return;
    const keys = await AsyncStorage.getAllKeys().catch(() => [] as readonly string[]);
    if (epoch !== storageEpoch) return;
    const targets = keys.filter((key) => key.startsWith(STORAGE_KEY_PREFIX));
    for (const key of targets) {
      if (epoch !== storageEpoch) return;
      const raw = await AsyncStorage.getItem(key).catch(() => null);
      if (!raw || epoch !== storageEpoch) continue;
      const parsed = parseStoredRows(raw);
      const filtered = parsed.filter((row) => row.deviceId !== deviceId);
      if (filtered.length === parsed.length) continue;
      if (filtered.length === 0) {
        await AsyncStorage.removeItem(key).catch(() => undefined);
      } else {
        await AsyncStorage.setItem(key, JSON.stringify({ version: 1, rows: filtered })).catch(() => undefined);
        if (epoch !== storageEpoch) await AsyncStorage.removeItem(key).catch(() => undefined);
      }
    }
  });
}

function parseStoredBlock(value: unknown): RemoteResourceBlock | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || typeof value.primitive !== 'string' || typeof value.fallbackMarkdown !== 'string') {
    return null;
  }
  if (value.data !== undefined && !isRecord(value.data)) return null;
  return {
    id: value.id,
    primitive: value.primitive,
    fallbackMarkdown: value.fallbackMarkdown,
    ...(value.data !== undefined ? { data: value.data } : {}),
  };
}

function parseStoredRows(raw: string): StoredCardRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rows = isRecord(parsed) && parsed.version === 1 && Array.isArray(parsed.rows) ? parsed.rows : [];
  const out: StoredCardRow[] = [];
  for (const row of rows.slice(0, MAX_PERSISTED_CARD_ENTRIES)) {
    if (
      !isRecord(row) ||
      typeof row.deviceId !== 'string' ||
      !row.deviceId ||
      typeof row.sessionId !== 'string' ||
      !row.sessionId ||
      typeof row.initialCallId !== 'string' ||
      !row.initialCallId ||
      typeof row.callId !== 'string' ||
      !row.callId ||
      typeof row.title !== 'string' ||
      !Array.isArray(row.blocks)
    ) {
      continue;
    }
    const blocks: RemoteResourceBlock[] = [];
    let valid = true;
    for (const rawBlock of row.blocks.slice(0, 64)) {
      const block = parseStoredBlock(rawBlock);
      if (!block) {
        valid = false;
        break;
      }
      blocks.push(block);
    }
    if (!valid || blocks.length === 0) continue;
    out.push({
      deviceId: row.deviceId,
      sessionId: row.sessionId,
      initialCallId: row.initialCallId,
      callId: row.callId,
      title: row.title,
      blocks,
      pollsPrStatus: row.pollsPrStatus === true,
      superseded: row.superseded === true,
    });
  }
  return out;
}

/** Clear every cached entry in memory (synchronously) and on disk on account switch / sign out. */
export async function clearPluginResultCardCache(): Promise<void> {
  clearEpoch += 1;
  storageEpoch += 1;
  highestAccountGeneration = 0;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  pendingPersist = null;
  activePersistScope = null;
  hydrations.clear();
  pendingHydrations.clear();
  deletedBindings.clear();
  const affected = new Set<string>([...entries.keys(), ...listeners.keys()]);
  entries.clear();
  inflight.clear();
  requestVersions.clear();
  activeReadCounts.clear();
  deviceEvictionEpochs.clear();
  totalBytes = 0;
  notifyAllBindings(affected);
  await enqueueDiskOp(async () => {
    const keys = await AsyncStorage.getAllKeys().catch(() => [] as readonly string[]);
    const targets = keys.filter((key) => key.startsWith(STORAGE_KEY_PREFIX));
    if (targets.length > 0) await AsyncStorage.multiRemove(targets).catch(() => undefined);
  });
}

export const __testing = {
  size: () => entries.size,
  bytes: () => totalBytes,
  versionCount: () => requestVersions.size,
  storageKeyForUser,
  resetMemoryOnly(): void {
    clearEpoch += 1;
    highestAccountGeneration = 0;
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
    pendingPersist = null;
    activePersistScope = null;
    hydrations.clear();
    pendingHydrations.clear();
    deletedBindings.clear();
    const affected = new Set<string>([...entries.keys(), ...listeners.keys()]);
    entries.clear();
    inflight.clear();
    requestVersions.clear();
    activeReadCounts.clear();
    deviceEvictionEpochs.clear();
    totalBytes = 0;
    notifyAllBindings(affected);
  },
};
