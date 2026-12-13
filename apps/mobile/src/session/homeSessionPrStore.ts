import AsyncStorage from '@react-native-async-storage/async-storage';
import { createPrReadSupport, remotePrStatuses, prStatusQuery } from '@cindy/maker-shared';
import type { DeviceLinkContextValue } from '@/device-link/DeviceLinkContext';
import { utf8ByteLength } from './mobileHomeListCache';
import {
  PR_STATUS_REFRESH_INTERVAL_MS,
  MAX_STATUS_QUERIES,
  prStatusKey,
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
const entries = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();

export function homeSessionPrCacheKey(scope: string, deviceId: string, sessionId: string, related = false): string {
  return JSON.stringify([scope, deviceId, sessionId]) + (related ? ':related' : '');
}

export function readHomeSessionPr(key: string): HomeSessionPrInfo | null {
  return entries.get(key)?.value ?? null;
}

export function expireHomeSessionPr(key: string): void {
  const entry = entries.get(key);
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

export function refreshHomeSessionPr(
  key: string,
  load: (
    previous: HomeSessionPrInfo | null,
    options?: { reuseStatuses: boolean },
  ) => Promise<HomeSessionPrInfo | null> & { cancel?: () => void },
  options: {
    now: number;
    refreshKey?: string;
    eventful?: boolean;
    reuseRecentStatuses?: boolean;
    persist?: HomeSessionPrPersistTarget;
  },
): number {
  const entry = entries.get(key);
  let reuseStatuses = false;
  if (entry) {
    const age = options.now - entry.fetchedAt;
    const taskChanged = entry.refreshKey !== options.refreshKey;
    const homeResumeOnly = options.eventful === true && options.reuseRecentStatuses === true && !taskChanged;
    const eventful = options.eventful === true || taskChanged;
    const statusAt = entry.value ? entry.statusAt : entry.confirmed ? entry.fetchedAt : undefined;
    if (homeResumeOnly && age < HOST_STATUS_CACHE_MS
      && statusAt !== undefined && options.now - statusAt < HOST_STATUS_CACHE_MS) {
      return 0;
    }
    if (entry.inflight) return eventful ? Math.max(MIN_REFETCH_MS - age, IN_FLIGHT_RETRY_MS) : 0;
    if (age < (eventful ? MIN_REFETCH_MS : PR_STATUS_REFRESH_INTERVAL_MS)) {
      return eventful ? MIN_REFETCH_MS - age : 0;
    }
    reuseStatuses = (options.eventful !== true || options.reuseRecentStatuses === true)
      && (taskChanged || options.reuseRecentStatuses === true)
      && entry.statusAt !== undefined
      && options.now - entry.statusAt < HOST_STATUS_CACHE_MS;
  }
  const next: Entry = {
    fetchedAt: options.now,
    inflight: true,
    refreshKey: options.refreshKey,
    value: entry?.value ?? null,
    persist: options.persist ?? entry?.persist,
    confirmed: entry?.confirmed,
    statusAt: reuseStatuses ? entry?.statusAt : options.now,
  };
  entries.delete(key);
  entries.set(key, next);
  trimEntries();
  const pending = load(next.value, { reuseStatuses });
  next.cancelLoad = pending.cancel;
  void pending
    .then((value) => {
      if (entries.get(key) !== next) return;
      next.value = keepKnownStatus(value, next.value);
      next.confirmed = true;
      if (next.persist) schedulePersist(next.persist.scope, next.persist.userId);
    })
    .catch(() => undefined)
    .finally(() => {
      next.inflight = false;
      next.cancelLoad = undefined;
      listeners.get(key)?.forEach((listener) => listener());
    });
  return 0;
}

function keepKnownStatus(value: HomeSessionPrInfo | null, known: HomeSessionPrInfo | null): HomeSessionPrInfo | null {
  if (!value || !known) return value;
  const knownRows = [known, ...(known.additional ?? [])];
  const fill = (row: HomeSessionPrInfo): HomeSessionPrInfo => {
    if (row.status) return row;
    const status = knownRows.find((item) => prStatusKey(item.ref) === prStatusKey(row.ref))?.status ?? null;
    return status ? { ...row, status } : row;
  };
  const filled = fill(value);
  if (!value.additional) return filled;
  return { ...filled, additional: value.additional.map(fill) };
}

const confirmedMergedStatuses = new WeakSet<PrStatusResult>();

export function loadHomeSessionPr(
  invoke: Invoke,
  deviceId: string,
  sessionId: string,
  previous: HomeSessionPrInfo | null = null,
  includeRelated = false,
  reuseStatuses = false,
  periodic = false,
): Promise<HomeSessionPrInfo | null> & { cancel: () => void } {
  const controller = new AbortController();
  return Object.assign(loadHomeSessionPrData(invoke, deviceId, sessionId, previous, includeRelated, reuseStatuses, periodic, controller.signal), {
    cancel: () => controller.abort(),
  });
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
): Promise<HomeSessionPrInfo | null> {
  const refs = await invoke<unknown>(deviceId, 'git-context:pr-refs:list', [sessionId]);
  if (signal.aborted) return previous;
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
  try {
    statuses = await remotePrStatuses(queries, sessionId, async (channel, args) => {
      if (signal.aborted) throw new Error('PR read superseded');
      return invoke(deviceId, channel, args);
    });
  } catch {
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

function storageKeyForUser(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${userId}`;
}

export function hydrateHomeSessionPr(scope: string, userId: string): Promise<void> {
  if (!userId.trim()) return Promise.resolve();
  const hydrationKey = JSON.stringify([scope, userId]);
  const existing = hydrations.get(hydrationKey);
  if (existing) return existing;
  const epoch = storageEpoch;
  const task = AsyncStorage.getItem(storageKeyForUser(userId))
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
          entries.set(key, { fetchedAt: Number.NEGATIVE_INFINITY, inflight: false, persist, refreshKey: undefined, value: row.value });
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
  if (rows.length === 0) {
    await AsyncStorage.removeItem(storageKey).catch(() => undefined);
    return;
  }
  await AsyncStorage.setItem(storageKey, serialized).catch(() => undefined);
  if (epoch !== storageEpoch) await AsyncStorage.removeItem(storageKey).catch(() => undefined);
}

export async function clearHomeSessionPrCache(): Promise<void> {
  storageEpoch += 1;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = null;
  pendingPersist = null;
  hydrations.clear();
  entries.clear();
  prReadSupport.forget();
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
    hydrations.clear();
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = null;
    pendingPersist = null;
    prReadSupport.forget();
  },
  storageKeyForUser,
};
