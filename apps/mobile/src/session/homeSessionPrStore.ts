import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  cardPrLinkKey,
  createPrReadSupport,
  parsePushedPrStatusResult,
  prStatusQuery,
  qualifiedCardPrKey,
  orderSessionPrs,
  remotePrStatuses,
} from '@cindy/maker-shared';
import type { RemoteResourceBlock } from '@cindy/device-link';
import type { DeviceLinkContextValue } from '@/device-link/DeviceLinkContext';
import { getActiveSelfHostedRelay, subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { coldStartRelayKey } from './mobileColdStartCache';
import { utf8ByteLength } from './mobileHomeListCache';
import {
  PR_STATUS_REFRESH_INTERVAL_MS,
  MAX_STATUS_QUERIES,
  prStatusKey,
  type PrStatusKind,
  type PrStatusResult,
  type SessionPrRef,
} from '@cindy/maker-shared';

export interface HomeSessionPrInfo {
  ref: SessionPrRef;
  status: PrStatusResult | null;
  additional?: HomeSessionPrInfo[];
}

type Invoke = <T>(deviceId: string, channel: string, args: unknown[]) => Promise<T>;

type PrReadLink = Pick<
  DeviceLinkContextValue,
  'connectionEpoch' | 'getConnectionEpoch' | 'getDevicePresenceEpoch' | 'getPeerLinkIdentity'
>;

const prReadSupport = createPrReadSupport();

export function prReadLinkGeneration(link: PrReadLink, scope: string, deviceId: string): string {
  const peerLink = link.getPeerLinkIdentity?.(deviceId);
  return JSON.stringify([
    scope,
    link.getConnectionEpoch?.(deviceId) ?? link.connectionEpoch,
    peerLink?.linkGeneration ?? 0,
    peerLink?.sessionGeneration ?? 0,
    link.getDevicePresenceEpoch?.(deviceId) ?? 0,
  ]);
}

export function guardPrReads(invoke: Invoke, linkGeneration: (deviceId: string) => string): Invoke {
  return <T>(deviceId: string, channel: string, args: unknown[]) =>
    prReadSupport.guard(deviceId, linkGeneration(deviceId), channel, () => invoke<T>(deviceId, channel, args));
}

export interface HomeSessionPrPersistTarget {
  scope: string;
  userId: string;
  deviceId: string;
  sessionId: string;
  related: boolean;
}

interface Entry {
  parsedKey: ParsedPrCacheKey | null;
  value: HomeSessionPrInfo | null;
  fetchedAt: number;
  refreshKey: string | undefined;
  inflight: boolean;
  cancelLoad?: () => void;
  confirmed?: boolean;
  persist?: HomeSessionPrPersistTarget;
  statusAt?: number;
}

const MIN_REFETCH_MS = 10_000;
const HOST_STATUS_CACHE_MS = 60_000;
const IN_FLIGHT_RETRY_MS = 1_000;
const MAX_ENTRIES = 300;
const MAX_PUSH_SEQ_ENTRIES = 1_000;
const MAX_CARD_SYNC_ENTRIES = 300;
const DEVICE_PR_REFS_ALL_CHANNEL = 'git-context:pr-refs:list-all';
const DEVICE_PR_REFS_ALL_CACHE_MS = 10_000;
const DEVICE_PR_REFS_ALL_TRUNCATED_CACHE_MS = 5 * 60_000;
const DEVICE_PR_REFS_ALL_LIMIT = 2_000;
const MAX_DEVICE_PR_REFS_CACHE = 32;
const MAX_CONCURRENT_PR_READS_PER_DEVICE = 2;

interface DevicePrRefsAllEntry {
  deviceId: string;
  fetchedAt: number;
  bySession: Map<string, SessionPrRef[]> | null;
  truncated: boolean;
  unsupported: boolean;
  promise?: Promise<DevicePrRefsAllEntry>;
}

interface DevicePrReadQueue {
  active: number;
  waiters: Array<() => void>;
}

const entries = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();
const invalidationListeners = new Map<string, Set<() => void>>();
const deviceStatusListeners = new Map<string, Set<(status: PrStatusResult) => void>>();
const devicePrRefsCache = new Map<string, DevicePrRefsAllEntry>();
const devicePrReadQueues = new Map<string, DevicePrReadQueue>();
interface LatestDeviceStatusEntry {
  status: PrStatusResult;
  fromPush: boolean;
}

const lastPushSeq = new Map<string, number>();
const lastPushObservedAt = new Map<string, number>();
const latestDeviceStatuses = new Map<string, LatestDeviceStatusEntry>();
const lastCardSyncTrigger = new Map<string, string>();
const remotePrPushOwnerGen = new Map<string, { dataOwnerId: string; ownerGeneration: number }>();
let pushSeq = 0;

interface ParsedPrCacheKey {
  scope: string;
  deviceId: string;
  sessionId: string;
  kind: 'single' | 'related' | 'strip';
}

function parseHomeSessionPrCacheKey(key: string): ParsedPrCacheKey | null {
  let raw = key;
  let kind: ParsedPrCacheKey['kind'] = 'single';
  if (raw.endsWith(':strip')) {
    raw = raw.slice(0, -':strip'.length);
    kind = 'strip';
  } else if (raw.endsWith(':related')) {
    raw = raw.slice(0, -':related'.length);
    kind = 'related';
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed)
      && parsed.length === 3
      && typeof parsed[0] === 'string'
      && typeof parsed[1] === 'string'
      && typeof parsed[2] === 'string'
    ) {
      return { scope: parsed[0], deviceId: parsed[1], sessionId: parsed[2], kind };
    }
  } catch {
    return null;
  }
  return null;
}

function deviceStatusScopeKey(scope: string, deviceId: string): string {
  return JSON.stringify([scope, deviceId]);
}

function statusPushSeqKey(scope: string, deviceId: string, prKey: string): string {
  return JSON.stringify([scope, deviceId, prKey]);
}

function samePrStatus(a: PrStatusResult | null | undefined, b: PrStatusResult | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function isStaleByObservedAt(prev: PrStatusResult | null | undefined, next: PrStatusResult): boolean {
  return (
    prev?.ok === true
    && next.ok === true
    && typeof prev.observedAt === 'number'
    && typeof next.observedAt === 'number'
    && next.observedAt < prev.observedAt
  );
}

export function orderPrStripCards(rows: HomeSessionPrInfo[]): HomeSessionPrInfo[] {
  return orderSessionPrs(rows, (row) => row.ref, (row) => row.status);
}

function entryRows(value: HomeSessionPrInfo | null): HomeSessionPrInfo[] {
  if (!value) return [];
  return [{ ref: value.ref, status: value.status }, ...(value.additional ?? [])];
}

function rebuildEntryValue(rows: HomeSessionPrInfo[], kind: ParsedPrCacheKey['kind'] | undefined, preserveAdditional: boolean): HomeSessionPrInfo | null {
  if (rows.length === 0) return null;
  const ordered = kind === 'strip' ? orderPrStripCards(rows) : rows;
  const [first, ...rest] = ordered;
  if (!preserveAdditional && kind === 'single' && rest.length === 0) return first;
  return { ...first, additional: rest };
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

export function homeSessionPrCacheKey(scope: string, deviceId: string, sessionId: string, related = false): string {
  return JSON.stringify([scope, deviceId, sessionId]) + (related ? ':related' : '');
}

export function readHomeSessionPr(key: string): HomeSessionPrInfo | null {
  return entries.get(key)?.value ?? null;
}

function invalidateDevicePrRefsCache(deviceId: string | null): void {
  if (!deviceId) return;
  for (const [cacheKey, item] of devicePrRefsCache.entries()) {
    if (item.deviceId === deviceId && !item.unsupported && !item.truncated) {
      devicePrRefsCache.delete(cacheKey);
    }
  }
}

export function expireHomeSessionPr(key: string): void {
  const entry = entries.get(key);
  invalidateDevicePrRefsCache(entry?.persist?.deviceId ?? parseHomeSessionPrCacheKey(key)?.deviceId ?? null);
  if (!entry) return;
  entry.cancelLoad?.();
  entries.set(key, { ...entry, fetchedAt: Number.NEGATIVE_INFINITY, inflight: false, cancelLoad: undefined });
}

export function subscribeHomeSessionPr(key: string, listener: () => void): () => void {
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(key);
  };
}

export function subscribeHomeSessionPrInvalidation(key: string, listener: () => void): () => void {
  let set = invalidationListeners.get(key);
  if (!set) {
    set = new Set();
    invalidationListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) invalidationListeners.delete(key);
  };
}

export function notifyHomeSessionPrInvalidation(scope: string, deviceId: string, sessionId: string): void {
  invalidateDevicePrRefsCache(deviceId);
  const baseKey = homeSessionPrCacheKey(scope, deviceId, sessionId, false);
  const targets = [
    baseKey,
    homeSessionPrCacheKey(scope, deviceId, sessionId, true),
    `${baseKey}:strip`,
  ];
  for (const key of targets) {
    const active = invalidationListeners.get(key);
    if (active && active.size > 0) {
      active.forEach((listener) => listener());
    } else {
      expireHomeSessionPr(key);
    }
  }
}

export function subscribeDevicePrStatusChanges(
  scope: string,
  deviceId: string,
  listener: (status: PrStatusResult) => void,
): () => void {
  const key = deviceStatusScopeKey(scope, deviceId);
  let set = deviceStatusListeners.get(key);
  if (!set) {
    set = new Set();
    deviceStatusListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) deviceStatusListeners.delete(key);
  };
}

function notifyDeviceStatusListeners(scope: string, deviceId: string, status: PrStatusResult): void {
  deviceStatusListeners.get(deviceStatusScopeKey(scope, deviceId))?.forEach((listener) => listener(status));
}

export function acceptMobilePrPushOwnerStamp(
  deviceId: string,
  ownerStamp: unknown,
  controllerDataOwnerId: string | null | undefined,
): boolean {
  if (typeof controllerDataOwnerId !== 'string' || controllerDataOwnerId.length === 0) return false;
  if (!isRecord(ownerStamp)) return false;
  const dataOwnerId = ownerStamp.dataOwnerId;
  const ownerGeneration = ownerStamp.ownerGeneration;
  if (
    typeof dataOwnerId !== 'string'
    || dataOwnerId.length === 0
    || dataOwnerId !== controllerDataOwnerId
    || typeof ownerGeneration !== 'number'
    || !Number.isInteger(ownerGeneration)
    || ownerGeneration < 0
  ) {
    return false;
  }
  const previous = remotePrPushOwnerGen.get(deviceId);
  if (
    previous
    && previous.dataOwnerId === dataOwnerId
    && ownerGeneration < previous.ownerGeneration
  ) {
    return false;
  }
  setBoundedMap(remotePrPushOwnerGen, deviceId, { dataOwnerId, ownerGeneration }, MAX_ENTRIES);
  return true;
}

export function resetMobilePrPushOwnerFence(deviceId?: string): void {
  if (deviceId !== undefined) {
    remotePrPushOwnerGen.delete(deviceId);
    return;
  }
  remotePrPushOwnerGen.clear();
}

export function readLatestDevicePrStatus(scope: string, deviceId: string, prKey: string): PrStatusResult | undefined {
  return latestDeviceStatuses.get(statusPushSeqKey(scope, deviceId, prKey))?.status;
}

function recordLatestDeviceStatus(
  scope: string,
  deviceId: string,
  status: PrStatusResult,
  fromPush = false,
): boolean {
  if (!status.ok && status.reason !== 'not-found') return false;
  const seqKey = statusPushSeqKey(scope, deviceId, prStatusKey(status));
  const existing = latestDeviceStatuses.get(seqKey);
  if (!fromPush && isStaleByObservedAt(existing?.status, status)) return false;
  const changed = !samePrStatus(existing?.status, status);
  setBoundedMap(
    latestDeviceStatuses,
    seqKey,
    { status, fromPush: fromPush || existing?.fromPush === true },
    MAX_PUSH_SEQ_ENTRIES,
  );
  return changed;
}

function updateEntriesWithStatus(
  scope: string,
  deviceId: string,
  status: PrStatusResult,
  options?: { excludeKey?: string; fromPush?: boolean; recordPush?: 'always' | 'if-changed' | false },
): boolean {
  if (!status.ok && status.reason !== 'not-found') return false;
  const prKey = prStatusKey(status);
  const latestChanged = recordLatestDeviceStatus(scope, deviceId, status, options?.fromPush === true);
  if (status.ok && status.status === 'merged') {
    confirmedMergedStatuses.add(status);
  }
  let anyChanged = false;
  for (const [entryKey, entry] of entries) {
    if (entryKey === options?.excludeKey || !entry.value) continue;
    const parsed = entry.parsedKey;
    if (!parsed || parsed.scope !== scope || parsed.deviceId !== deviceId) continue;
    const rows = entryRows(entry.value);
    let entryChanged = false;
    const nextRows = rows.map((row) => {
      if (prStatusKey(row.ref) !== prKey) return row;
      if ((!options?.fromPush && isStaleByObservedAt(row.status, status)) || samePrStatus(row.status, status)) return row;
      entryChanged = true;
      return { ...row, status };
    });
    if (!entryChanged) continue;
    entry.value = rebuildEntryValue(nextRows, parsed.kind, entry.value.additional !== undefined);
    if (entry.persist) schedulePersist(entry.persist.scope, entry.persist.userId);
    listeners.get(entryKey)?.forEach((listener) => listener());
    anyChanged = true;
  }
  if (options?.recordPush === 'always' || (options?.recordPush === 'if-changed' && (anyChanged || latestChanged))) {
    pushSeq += 1;
    setBoundedMap(lastPushSeq, statusPushSeqKey(scope, deviceId, prKey), pushSeq, MAX_PUSH_SEQ_ENTRIES);
  }
  return anyChanged;
}

function isStaleAgainstTrackedEntries(
  scope: string,
  deviceId: string,
  prKey: string,
  status: PrStatusResult,
): boolean {
  if (!status.ok || typeof status.observedAt !== 'number') return false;
  const latest = latestDeviceStatuses.get(statusPushSeqKey(scope, deviceId, prKey));
  if (isStaleByObservedAt(latest?.status, status)) return true;
  for (const entry of entries.values()) {
    if (!entry.value) continue;
    const parsed = entry.parsedKey;
    if (!parsed || parsed.scope !== scope || parsed.deviceId !== deviceId) continue;
    for (const row of entryRows(entry.value)) {
      if (prStatusKey(row.ref) !== prKey) continue;
      if (isStaleByObservedAt(row.status, status)) return true;
    }
  }
  return false;
}

export function applyHomeSessionPrStatus(
  scope: string,
  deviceId: string,
  status: PrStatusResult,
  options?: { notifyDeviceListeners?: boolean; source?: 'push' | 'card' },
): boolean {
  if (!status.ok && status.reason !== 'not-found') return false;
  const prKey = prStatusKey(status);
  const seqKey = statusPushSeqKey(scope, deviceId, prKey);
  const fromPush = options?.source !== 'card';
  if (fromPush) {
    const prevPushObservedAt = lastPushObservedAt.get(seqKey);
    if (
      status.ok
      && typeof status.observedAt === 'number'
      && prevPushObservedAt !== undefined
      && status.observedAt < prevPushObservedAt
    ) {
      return false;
    }
    if (status.ok && typeof status.observedAt === 'number') {
      setBoundedMap(lastPushObservedAt, seqKey, status.observedAt, MAX_PUSH_SEQ_ENTRIES);
    }
  } else {
    if (latestDeviceStatuses.get(seqKey)?.fromPush) return false;
    if (isStaleAgainstTrackedEntries(scope, deviceId, prKey, status)) return false;
  }
  const changed = updateEntriesWithStatus(scope, deviceId, status, {
    fromPush,
    recordPush: fromPush ? 'always' : 'if-changed',
  });
  if (options?.notifyDeviceListeners !== false) {
    notifyDeviceStatusListeners(scope, deviceId, status);
  }
  return changed;
}

const VALID_CARD_PR_STATES: ReadonlySet<string> = new Set(['open', 'draft', 'merged', 'closed']);

export function syncPluginCardPrStatuses(
  scope: string,
  deviceId: string,
  sessionId: string,
  blocks: readonly RemoteResourceBlock[] | undefined,
  skipPrKeys?: ReadonlySet<string>,
): void {
  if (!blocks || blocks.length === 0) return;
  const observedStates: Array<{ key: string; state: PrStatusKind }> = [];
  const appliedKeys = new Set<string>();
  let needsRefresh = false;
  const baseKey = homeSessionPrCacheKey(scope, deviceId, sessionId, false);
  const stripKey = `${baseKey}:strip`;
  const sessionKeys = [stripKey, baseKey, homeSessionPrCacheKey(scope, deviceId, sessionId, true)];
  const stripTracked = entries.get(stripKey)?.confirmed === true
    || (listeners.get(stripKey)?.size ?? 0) > 0
    || (invalidationListeners.get(stripKey)?.size ?? 0) > 0;
  const stripHasPr = (prKey: string): boolean => {
    const value = entries.get(stripKey)?.value;
    return !!value && entryRows(value).some((row) => prStatusKey(row.ref) === prKey);
  };

  for (const block of blocks) {
    if (block.primitive !== 'plugin-card-actions' || !isRecord(block.data)) continue;
    if (typeof block.data.supersededBy === 'string') continue;
    if (Array.isArray(block.data.prStatus)) {
      for (const slot of block.data.prStatus) {
        if (!isRecord(slot) || !slot.status) continue;
        const parsed = parsePushedPrStatusResult(slot.status);
        if (!parsed) continue;
        const prKey = prStatusKey(parsed);
        appliedKeys.add(prKey);
        if (skipPrKeys?.has(prKey)) continue;
        applyHomeSessionPrStatus(scope, deviceId, parsed, { source: 'card' });
        if (stripTracked && !stripHasPr(prKey)) {
          needsRefresh = true;
          observedStates.push({ key: prKey, state: parsed.ok ? parsed.status : 'open' });
        }
      }
    }
    if (Array.isArray(block.data.items)) {
      for (const item of block.data.items) {
        if (!isRecord(item) || typeof item.url !== 'string' || typeof item.prState !== 'string') continue;
        if (!VALID_CARD_PR_STATES.has(item.prState)) continue;
        const prKey = qualifiedCardPrKey(cardPrLinkKey(item.url) ?? null);
        if (!prKey || appliedKeys.has(prKey) || skipPrKeys?.has(prKey)) continue;
        const prState = item.prState as PrStatusKind;
        observedStates.push({ key: prKey, state: prState });
        let matchedKnown = false;
        for (const targetKey of sessionKeys) {
          const value = entries.get(targetKey)?.value;
          if (!value) continue;
          const row = entryRows(value).find((itemRow) => prStatusKey(itemRow.ref) === prKey);
          if (!row) continue;
          matchedKnown = true;
          const currentState = row.status?.ok ? row.status.status : null;
          if (currentState !== prState && !(currentState === 'merged' && (prState === 'open' || prState === 'draft'))) {
            needsRefresh = true;
          }
        }
        if (!matchedKnown && stripTracked && !stripHasPr(prKey)) {
          needsRefresh = true;
        }
      }
    }
  }

  if (!needsRefresh || observedStates.length === 0) return;
  let anyNewTrigger = false;
  for (const { key, state } of observedStates) {
    const triggerKey = JSON.stringify([scope, deviceId, sessionId, key]);
    if (lastCardSyncTrigger.get(triggerKey) === state) continue;
    setBoundedMap(lastCardSyncTrigger, triggerKey, state, MAX_CARD_SYNC_ENTRIES);
    anyNewTrigger = true;
  }
  if (!anyNewTrigger) return;
  notifyHomeSessionPrInvalidation(scope, deviceId, sessionId);
}

export function refreshHomeSessionPr(
  key: string,
  load: (
    previous: HomeSessionPrInfo | null,
    options?: { reuseStatuses: boolean },
  ) => Promise<HomeSessionPrInfo | null> & { cancel?: () => void; isCancelled?: () => boolean },
  options: {
    now: number;
    refreshKey?: string;
    eventful?: boolean;
    reuseRecentStatuses?: boolean;
    reuseTaskStatuses?: boolean;
    bypassMinRefetch?: boolean;
    persist?: HomeSessionPrPersistTarget;
  },
): number {
  const entry = entries.get(key);
  let reuseStatuses = false;
  if (entry) {
    const age = options.now - entry.fetchedAt;
    const taskChanged = entry.refreshKey !== options.refreshKey;
    const forceImmediate = options.bypassMinRefetch === true;
    const homeResumeOnly = !forceImmediate && options.eventful === true && options.reuseRecentStatuses === true && !taskChanged;
    const eventful = forceImmediate || options.eventful === true || taskChanged;
    const statusAt = entry.value ? entry.statusAt : entry.confirmed ? entry.fetchedAt : undefined;
    if (homeResumeOnly && age < HOST_STATUS_CACHE_MS
      && statusAt !== undefined && options.now - statusAt < HOST_STATUS_CACHE_MS) {
      return 0;
    }
    if (entry.inflight) {
      if (forceImmediate) return IN_FLIGHT_RETRY_MS;
      return eventful ? Math.max(MIN_REFETCH_MS - age, IN_FLIGHT_RETRY_MS) : 0;
    }
    if (!forceImmediate) {
      const periodicAge = !eventful && entry.value && entry.statusAt !== undefined
        ? Math.max(age, options.now - entry.statusAt)
        : age;
      if (periodicAge < (eventful ? MIN_REFETCH_MS : PR_STATUS_REFRESH_INTERVAL_MS)) {
        return eventful ? MIN_REFETCH_MS - age : 0;
      }
      reuseStatuses = options.reuseTaskStatuses !== false
        && (options.eventful !== true || options.reuseRecentStatuses === true)
        && (taskChanged || options.reuseRecentStatuses === true)
        && entry.statusAt !== undefined
        && options.now - entry.statusAt < HOST_STATUS_CACHE_MS;
    }
  }
  const previousEntry = entry;
  const previousSnapshot = entry?.value ?? null;
  const startedPushSeq = pushSeq;
  const parsedKey = entry ? entry.parsedKey : parseHomeSessionPrCacheKey(key);
  const next: Entry = {
    parsedKey,
    fetchedAt: options.now,
    inflight: true,
    refreshKey: options.refreshKey,
    value: previousSnapshot,
    persist: options.persist ?? entry?.persist,
    confirmed: entry?.confirmed,
    statusAt: reuseStatuses ? entry?.statusAt : options.now,
  };
  entries.delete(key);
  entries.set(key, next);
  trimEntries();
  const pending = load(next.value, { reuseStatuses });
  next.cancelLoad = pending.cancel;
  let cancelled = false;
  void pending
    .then((value) => {
      if (entries.get(key) !== next) return;
      if (pending.isCancelled?.()) {
        cancelled = true;
        if (previousEntry) {
          entries.set(key, {
            ...previousEntry,
            inflight: false,
            cancelLoad: undefined,
            ...(next.value !== previousSnapshot
              ? { value: next.value, persist: previousEntry.persist ?? next.persist }
              : {}),
          });
        } else if (next.value !== previousSnapshot) {
          entries.set(key, {
            ...next,
            fetchedAt: Number.NEGATIVE_INFINITY,
            refreshKey: undefined,
            statusAt: undefined,
            inflight: false,
            cancelLoad: undefined,
          });
        } else {
          entries.delete(key);
        }
        return;
      }
      const knownBeforeMerge = next.value;
      const merged = keepKnownStatus(value, knownBeforeMerge, parsedKey, startedPushSeq);
      next.value = parsedKey?.kind === 'strip' && merged
        ? rebuildEntryValue(entryRows(merged), 'strip', merged.additional !== undefined)
        : merged;
      next.confirmed = true;
      if (next.persist) schedulePersist(next.persist.scope, next.persist.userId);
      if (parsedKey && next.value && !reuseStatuses) {
        const knownByKey = new Map(
          entryRows(knownBeforeMerge).map((row) => [prStatusKey(row.ref), row.status] as const),
        );
        for (const row of entryRows(next.value)) {
          if (!row.status?.ok) continue;
          const prKey = prStatusKey(row.ref);
          if (isStaleAgainstTrackedEntries(parsedKey.scope, parsedKey.deviceId, prKey, row.status)) continue;
          const prevStatus = knownByKey.get(prKey);
          const latestBefore = latestDeviceStatuses.get(statusPushSeqKey(parsedKey.scope, parsedKey.deviceId, prKey))?.status;
          recordLatestDeviceStatus(parsedKey.scope, parsedKey.deviceId, row.status);
          if (samePrStatus(prevStatus, row.status) || samePrStatus(latestBefore, row.status)) continue;
          updateEntriesWithStatus(parsedKey.scope, parsedKey.deviceId, row.status, { excludeKey: key });
          notifyDeviceStatusListeners(parsedKey.scope, parsedKey.deviceId, row.status);
        }
      }
    })
    .catch(() => undefined)
    .finally(() => {
      next.inflight = false;
      next.cancelLoad = undefined;
      if (!cancelled) {
        listeners.get(key)?.forEach((listener) => listener());
      }
    });
  return 0;
}

function fresherKnownStatus(a: PrStatusResult | null, b: PrStatusResult | null): PrStatusResult | null {
  if (!a) return b;
  if (!b) return a;
  if (isStaleByObservedAt(b, a)) return b;
  if (isStaleByObservedAt(a, b)) return a;
  return b;
}

function keepKnownStatus(
  value: HomeSessionPrInfo | null,
  known: HomeSessionPrInfo | null,
  parsedKey: ParsedPrCacheKey | null,
  startedPushSeq: number,
): HomeSessionPrInfo | null {
  if (!value) return value;
  const knownRows = known ? [known, ...(known.additional ?? [])] : [];
  const fill = (row: HomeSessionPrInfo): HomeSessionPrInfo => {
    const prKey = prStatusKey(row.ref);
    const entryKnown = knownRows.find((item) => prStatusKey(item.ref) === prKey)?.status ?? null;
    const deviceKnown = parsedKey
      ? latestDeviceStatuses.get(statusPushSeqKey(parsedKey.scope, parsedKey.deviceId, prKey))?.status ?? null
      : null;
    const knownStatus = fresherKnownStatus(entryKnown, deviceKnown);
    if (!row.status) return knownStatus ? { ...row, status: knownStatus } : row;
    if (knownStatus && parsedKey) {
      const pushedSeq = lastPushSeq.get(statusPushSeqKey(parsedKey.scope, parsedKey.deviceId, prKey)) ?? 0;
      if (pushedSeq > startedPushSeq || isStaleByObservedAt(knownStatus, row.status)) {
        return { ...row, status: knownStatus };
      }
    }
    return row;
  };
  const filled = fill(value);
  if (!value.additional) return filled;
  return { ...filled, additional: value.additional.map(fill) };
}

const confirmedMergedStatuses = new WeakSet<PrStatusResult>();

function isUnsupportedPrRefsAllError(error: unknown): boolean {
  const structuredCode =
    error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const code =
    typeof structuredCode === 'string'
      ? structuredCode
      : (/(?:^|: Error: )\[([A-Z0-9_]+)\]/.exec(message)?.[1] ??
        /^([A-Z0-9_]+)(?=:|$)/.exec(message)?.[1]);
  return (
    code === 'CHANNEL_NOT_ALLOWED'
    || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
    || code === 'UNSUPPORTED_CAPABILITY'
    || code === 'NOT_FOUND'
    || code === 'UNKNOWN_CHANNEL'
  );
}

function trimDevicePrRefsCache(): void {
  while (devicePrRefsCache.size > MAX_DEVICE_PR_REFS_CACHE) {
    const oldest = devicePrRefsCache.keys().next().value;
    if (oldest === undefined) return;
    devicePrRefsCache.delete(oldest);
  }
}

function groupSessionPrRefs(raw: unknown[]): Map<string, SessionPrRef[]> {
  const bySession = new Map<string, SessionPrRef[]>();
  for (const item of raw) {
    const valid = latestPrRef([item]);
    if (!valid || typeof valid.sessionId !== 'string' || !valid.sessionId) continue;
    let bucket = bySession.get(valid.sessionId);
    if (!bucket) {
      bucket = [];
      bySession.set(valid.sessionId, bucket);
    }
    bucket.push(valid);
  }
  return bySession;
}

async function loadDevicePrRefsForSession(
  invoke: Invoke,
  deviceId: string,
  sessionId: string,
  generationKey: string,
  signal: AbortSignal,
  shouldContinue?: () => boolean,
): Promise<unknown> {
  const cacheKey = JSON.stringify([generationKey, deviceId]);
  let entry = devicePrRefsCache.get(cacheKey);
  const now = Date.now();
  const fallback = () => runWithDevicePrReadSlot(deviceId, signal,
    () => invoke<unknown>(deviceId, 'git-context:pr-refs:list', [sessionId]), shouldContinue);
  if (entry?.unsupported) return fallback();
  for (const previous of devicePrRefsCache.values()) {
    if (previous.deviceId === deviceId && previous.truncated && now >= previous.fetchedAt
      && now - previous.fetchedAt < DEVICE_PR_REFS_ALL_TRUNCATED_CACHE_MS) return fallback();
  }
  if (entry?.promise) {
    entry = await entry.promise;
  } else if (!entry || !entry.bySession || now - entry.fetchedAt >= DEVICE_PR_REFS_ALL_CACHE_MS) {
    const next: DevicePrRefsAllEntry = {
      deviceId,
      fetchedAt: now,
      bySession: null,
      truncated: false,
      unsupported: false,
    };
    const task = (async (): Promise<DevicePrRefsAllEntry> => {
      try {
        const raw = await invoke<unknown>(deviceId, DEVICE_PR_REFS_ALL_CHANNEL, []);
        if (Array.isArray(raw)) {
          next.truncated = raw.length >= DEVICE_PR_REFS_ALL_LIMIT;
          next.bySession = next.truncated ? null : groupSessionPrRefs(raw);
          next.fetchedAt = Date.now();
        } else if (raw === null) {
          next.bySession = new Map();
          next.truncated = false;
          next.fetchedAt = Date.now();
          if (devicePrRefsCache.get(cacheKey) === next) {
            devicePrRefsCache.delete(cacheKey);
          }
        } else {
          next.bySession = null;
          if (devicePrRefsCache.get(cacheKey) === next) {
            devicePrRefsCache.delete(cacheKey);
          }
        }
        return next;
      } catch (error) {
        if (isUnsupportedPrRefsAllError(error)) {
          next.unsupported = true;
          next.fetchedAt = Date.now();
          return next;
        }
        if (devicePrRefsCache.get(cacheKey) === next) {
          devicePrRefsCache.delete(cacheKey);
        }
        throw error;
      } finally {
        next.promise = undefined;
      }
    })();
    next.promise = task;
    devicePrRefsCache.delete(cacheKey);
    devicePrRefsCache.set(cacheKey, next);
    trimDevicePrRefsCache();
    entry = await task;
  }
  if (signal.aborted) return [];
  if (entry.unsupported || entry.bySession === null) return fallback();
  return entry.bySession.get(sessionId) ?? [];
}

async function runWithDevicePrReadSlot<T>(
  deviceId: string,
  signal: AbortSignal,
  task: () => Promise<T>,
  shouldContinue?: () => boolean,
): Promise<T> {
  if (signal.aborted || (shouldContinue && !shouldContinue())) throw new Error('PR read superseded');
  let queue = devicePrReadQueues.get(deviceId);
  if (!queue) {
    queue = { active: 0, waiters: [] };
    devicePrReadQueues.set(deviceId, queue);
  }
  if (queue.active >= MAX_CONCURRENT_PR_READS_PER_DEVICE) {
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        queue!.active += 1;
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = queue!.waiters.indexOf(wake);
        if (idx >= 0) queue!.waiters.splice(idx, 1);
        if (queue!.active === 0 && queue!.waiters.length === 0 && devicePrReadQueues.get(deviceId) === queue) {
          devicePrReadQueues.delete(deviceId);
        }
        reject(new Error('PR read superseded'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      queue!.waiters.push(wake);
    });
  } else {
    queue.active += 1;
  }
  try {
    if (signal.aborted || (shouldContinue && !shouldContinue())) throw new Error('PR read superseded');
    return await task();
  } finally {
    queue.active = Math.max(0, queue.active - 1);
    const next = queue.waiters.shift();
    if (next) {
      next();
    } else if (queue.active === 0 && devicePrReadQueues.get(deviceId) === queue) {
      devicePrReadQueues.delete(deviceId);
    }
  }
}

export interface LoadHomeSessionPrOptions {
  batchGenerationKey?: string;
  shouldContinue?: () => boolean;
}

export function loadHomeSessionPr(
  invoke: Invoke,
  deviceId: string,
  sessionId: string,
  previous: HomeSessionPrInfo | null = null,
  includeRelated = false,
  reuseStatuses = false,
  periodic = false,
  options?: LoadHomeSessionPrOptions,
): Promise<HomeSessionPrInfo | null> & { cancel: () => void; isCancelled: () => boolean } {
  const controller = new AbortController();
  const state = { cancelled: false };
  return Object.assign(
    loadHomeSessionPrData(
      invoke,
      deviceId,
      sessionId,
      previous,
      includeRelated,
      reuseStatuses,
      periodic,
      controller.signal,
      options,
      state,
    ),
    {
      cancel: () => {
        state.cancelled = true;
        controller.abort();
      },
      isCancelled: () => state.cancelled || controller.signal.aborted,
    },
  );
}

async function loadHomeSessionPrData(
  invoke: Invoke,
  deviceId: string,
  sessionId: string,
  previous: HomeSessionPrInfo | null,
  includeRelated: boolean,
  reuseStatuses: boolean,
  periodic: boolean,
  signal: AbortSignal,
  options: LoadHomeSessionPrOptions | undefined,
  state: { cancelled: boolean },
): Promise<HomeSessionPrInfo | null> {
  const isCancelled = () => {
    if (signal.aborted || (options?.shouldContinue && !options.shouldContinue())) {
      state.cancelled = true;
      return true;
    }
    return false;
  };
  if (isCancelled()) return previous;
  let refs: unknown;
  try {
    refs = options?.batchGenerationKey
      ? await loadDevicePrRefsForSession(invoke, deviceId, sessionId, options.batchGenerationKey, signal, options.shouldContinue)
      : await invoke<unknown>(deviceId, 'git-context:pr-refs:list', [sessionId]);
  } catch (error) {
    if (isCancelled()) return previous;
    throw error;
  }
  if (isCancelled()) return previous;
  const ref = latestPrRef(refs);
  if (!ref) return null;
  const previousRows = previous ? [previous, ...(previous.additional ?? [])] : [];
  const selected = includeRelated && Array.isArray(refs)
    ? (refs as SessionPrRef[]).filter(item => latestPrRef([item]) !== null)
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned)
        || (b.priority ?? 0) - (a.priority ?? 0) || b.lastSeenAt - a.lastSeenAt)
      .slice(0, MAX_STATUS_QUERIES)
    : [ref];
  const build = (statuses: unknown): HomeSessionPrInfo => {
    const rows = selected.map(item => {
      const carried = previousRows.find(row => prStatusKey(row.ref) === prStatusKey(item))?.status ?? null;
      const next = Array.isArray(statuses) ? (statuses as PrStatusResult[]).find(status => status && prStatusKey(status) === prStatusKey(item)) : null;
      return { ref: item, status: includeRelated ? (next?.ok ? next : carried ?? next ?? null) : next ?? carried };
    });
    return { ...rows[0], ...(includeRelated ? { additional: rows.slice(1) } : {}) };
  };
  if (reuseStatuses && selected.every(item => previousRows.some(row => row.status?.ok && prStatusKey(row.ref) === prStatusKey(item)))) {
    return build(null);
  }
  const queries = selected.filter(item => {
    const cached = previousRows.find(row => prStatusKey(row.ref) === prStatusKey(item))?.status;
    if (periodic && cached && confirmedMergedStatuses.has(cached)) return false;
    if (cached) confirmedMergedStatuses.delete(cached);
    return true;
  }).map(prStatusQuery);
  if (!queries.length) return build(null);
  let statuses: PrStatusResult[];
  const readStatuses = () =>
    remotePrStatuses(queries, sessionId, async (channel, args) => {
      if (isCancelled()) throw new Error('PR read superseded');
      return invoke(deviceId, channel, args);
    });
  try {
    statuses = options?.batchGenerationKey
      ? await runWithDevicePrReadSlot(deviceId, signal, readStatuses, options.shouldContinue)
      : await readStatuses();
  } catch {
    if (isCancelled()) return previous;
    return build(null);
  }
  for (const status of statuses) {
    if (status?.ok && status.status === 'merged') confirmedMergedStatuses.add(status);
  }
  return build(statuses);
}

export function latestPrRef(value: unknown): SessionPrRef | null {
  if (!Array.isArray(value)) return null;
  let latest: SessionPrRef | null = null;
  for (const item of value as Partial<SessionPrRef>[]) {
    if (
      !item
      || typeof item.owner !== 'string'
      || typeof item.repo !== 'string'
      || typeof item.prNumber !== 'number'
      || !Number.isSafeInteger(item.prNumber)
      || item.prNumber <= 0
    ) continue;
    const ref = item as SessionPrRef;
    if (!latest || (ref.lastSeenAt ?? 0) > (latest.lastSeenAt ?? 0)) latest = ref;
  }
  return latest;
}

const STORAGE_KEY_PREFIX = 'cindy.mobile.homeSessionPr.v1.';
export const MAX_PERSISTED_PR_ROWS = 200;
export const MAX_PERSISTED_PR_BYTES = 128 * 1024;
const PERSIST_DEBOUNCE_MS = 1_200;

interface StoredRow {
  deviceId: string;
  sessionId: string;
  related: boolean;
  value: HomeSessionPrInfo;
}

const hydrations = new Map<string, Promise<void>>();
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPersist: { scope: string; userId: string } | null = null;
let storageEpoch = 0;
let clearEpoch = 0;
let purgeBarrier: Promise<unknown> | null = null;
const storageTails = new Map<string, Promise<unknown>>();

function runInKeyOrder<T>(storageKey: string, run: () => Promise<T>): Promise<T> {
  const waits = [purgeBarrier, storageTails.get(storageKey)].filter(Boolean);
  const result = waits.length > 0 ? Promise.all(waits).then(run) : run();
  const tail: Promise<unknown> = result.catch(() => undefined).then(() => {
    if (storageTails.get(storageKey) === tail) storageTails.delete(storageKey);
  });
  storageTails.set(storageKey, tail);
  return result;
}

function storageKeyForUser(userId: string): string {
  const relay = getActiveSelfHostedRelay();
  if (!relay) return `${STORAGE_KEY_PREFIX}${userId}`;
  return `${STORAGE_KEY_PREFIX}${userId}.${coldStartRelayKey(relay)}`;
}

export function hydrateHomeSessionPr(scope: string, userId: string): Promise<void> {
  if (!userId.trim()) return Promise.resolve();
  const hydrationKey = JSON.stringify([scope, userId]);
  const existing = hydrations.get(hydrationKey);
  if (existing) return existing;
  const epoch = storageEpoch;
  const storageKey = storageKeyForUser(userId);
  const task = runInKeyOrder(storageKey, () => AsyncStorage.getItem(storageKey))
    .catch(() => null)
    .then((raw) => {
      if (!raw || epoch !== storageEpoch) return;
      for (const row of parseStoredRows(raw).reverse()) {
        const key = homeSessionPrCacheKey(scope, row.deviceId, row.sessionId, row.related);
        const entry = entries.get(key);
        if (entry && (entry.value || entry.confirmed)) continue;
        const persist = { scope, userId, deviceId: row.deviceId, sessionId: row.sessionId, related: row.related };
        if (entry) {
          entry.value = row.value;
          entry.persist ??= persist;
        } else {
          entries.set(key, {
            parsedKey: { scope, deviceId: row.deviceId, sessionId: row.sessionId, kind: row.related ? 'related' : 'single' },
            fetchedAt: Number.NEGATIVE_INFINITY,
            inflight: false,
            persist,
            refreshKey: undefined,
            value: row.value,
          });
        }
        listeners.get(key)?.forEach((listener) => listener());
      }
      trimEntries();
    });
  hydrations.set(hydrationKey, task);
  return task;
}

function schedulePersist(scope: string, userId: string): void {
  pendingPersist = { scope, userId };
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const target = pendingPersist;
    pendingPersist = null;
    if (target) void writeSnapshot(target.scope, target.userId);
  }, PERSIST_DEBOUNCE_MS);
}

async function writeSnapshot(scope: string, userId: string): Promise<void> {
  const epoch = storageEpoch;
  await hydrations.get(JSON.stringify([scope, userId]));
  if (epoch !== storageEpoch) return;
  const rows: StoredRow[] = [];
  for (const entry of [...entries.values()].reverse()) {
    const target = entry.persist;
    if (!entry.value || !target || target.scope !== scope || target.userId !== userId) continue;
    rows.push({ deviceId: target.deviceId, related: target.related, sessionId: target.sessionId, value: entry.value });
    if (rows.length >= MAX_PERSISTED_PR_ROWS) break;
  }
  const storageKey = storageKeyForUser(userId);
  let serialized = JSON.stringify({ version: 1, rows });
  while (utf8ByteLength(serialized) > MAX_PERSISTED_PR_BYTES && rows.length > 0) {
    rows.length = Math.floor(rows.length / 2);
    serialized = JSON.stringify({ version: 1, rows });
  }
  const cleared = clearEpoch;
  await runInKeyOrder(storageKey, async () => {
    if (cleared !== clearEpoch) return;
    if (rows.length === 0) {
      await AsyncStorage.removeItem(storageKey).catch(() => undefined);
      return;
    }
    await AsyncStorage.setItem(storageKey, serialized).catch(() => undefined);
    if (cleared !== clearEpoch) await AsyncStorage.removeItem(storageKey).catch(() => undefined);
  });
}

function resetHomeSessionPrMemory(): void {
  storageEpoch += 1;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  pendingPersist = null;
  for (const entry of entries.values()) {
    entry.cancelLoad?.();
  }
  hydrations.clear();
  entries.clear();
  lastPushSeq.clear();
  lastPushObservedAt.clear();
  latestDeviceStatuses.clear();
  lastCardSyncTrigger.clear();
  remotePrPushOwnerGen.clear();
  devicePrRefsCache.clear();
  pushSeq = 0;
  prReadSupport.forget();
  for (const set of listeners.values()) {
    set.forEach((listener) => listener());
  }
}

subscribeSelfHostedRelayRoute(() => {
  resetHomeSessionPrMemory();
});

export async function clearHomeSessionPrCache(): Promise<void> {
  clearEpoch += 1;
  resetHomeSessionPrMemory();
  const purge = removePersistedHomeSessionPr();
  const barrier: Promise<unknown> = Promise.all([purgeBarrier, purge.catch(() => undefined)]).then(() => {
    if (purgeBarrier === barrier) purgeBarrier = null;
  });
  purgeBarrier = barrier;
  return purge;
}

async function removePersistedHomeSessionPr(): Promise<void> {
  const keys = await AsyncStorage.getAllKeys().catch(() => [] as readonly string[]);
  const targets = keys.filter((key) => key.startsWith(STORAGE_KEY_PREFIX));
  if (targets.length > 0) await AsyncStorage.multiRemove(targets).catch(() => undefined);
}

function parseStoredRows(raw: string): StoredRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const rows = isRecord(parsed) && Array.isArray(parsed.rows) ? parsed.rows : [];
  const out: StoredRow[] = [];
  for (const row of rows.slice(0, MAX_PERSISTED_PR_ROWS)) {
    if (!isRecord(row) || typeof row.deviceId !== 'string' || typeof row.sessionId !== 'string') continue;
    const value = parseStoredInfo(row.value, row.related === true);
    if (value) out.push({ deviceId: row.deviceId, related: row.related === true, sessionId: row.sessionId, value });
  }
  return out;
}

function parseStoredInfo(value: unknown, related: boolean): HomeSessionPrInfo | null {
  if (!isRecord(value)) return null;
  const ref = latestPrRef([value.ref]);
  if (!ref) return null;
  const status = isRecord(value.status) && typeof value.status.ok === 'boolean'
    ? value.status as unknown as PrStatusResult
    : null;
  if (!related) return { ref, status };
  const additional = Array.isArray(value.additional)
    ? value.additional.slice(0, MAX_STATUS_QUERIES).flatMap((item) => parseStoredInfo(item, false) ?? [])
    : [];
  return { additional, ref, status };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function trimEntries(): void {
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) return;
    entries.delete(oldest);
  }
}

export const __testing = {
  reset(): void {
    entries.clear();
    listeners.clear();
    invalidationListeners.clear();
    deviceStatusListeners.clear();
    lastPushSeq.clear();
    lastPushObservedAt.clear();
    latestDeviceStatuses.clear();
    lastCardSyncTrigger.clear();
    remotePrPushOwnerGen.clear();
    pushSeq = 0;
    hydrations.clear();
    devicePrRefsCache.clear();
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
    pendingPersist = null;
    purgeBarrier = null;
    storageTails.clear();
    prReadSupport.forget();
  },
  storageKeyForUser,
};
