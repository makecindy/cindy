import type { RemotePathStatResult } from '@/device-link/mobileMakerTransport';

export type RemotePathVerdict = 'file' | 'directory' | 'nonfile' | 'unknown';
type RemotePathVerdictOrigin = string | { deviceId: string; remoteHostId?: string; sessionId: string };

export type RemotePathStatFn = (absPath: string) => Promise<RemotePathStatResult>;

const VERDICT_CACHE_CAP = 1000;
const UNKNOWN_TTL_MS = 30_000;
const UNKNOWN_MAX_TTL_MS = 300_000;
const UNKNOWN_CACHE_CAP = 1000;
const STAT_MAX_CONCURRENCY = 3;

const verdictCache = new Map<string, RemotePathVerdict>();
const verdictInflight = new Map<string, Promise<RemotePathVerdict>>();
const unknownUntil = new Map<string, number>();
const unknownFailures = new Map<string, number>();

let statActive = 0;
const statWaiters: Array<() => void> = [];

function acquireStatSlot(): Promise<void> {
  if (statActive < STAT_MAX_CONCURRENCY) {
    statActive += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    statWaiters.push(resolve);
  });
}

function releaseStatSlot(): void {
  const next = statWaiters.shift();
  if (next) {
    next();
    return;
  }
  statActive -= 1;
}

function verdictKey(origin: RemotePathVerdictOrigin, workdir: string, absPath: string): string {
  const endpoint = typeof origin === 'string'
    ? ['device', origin]
    : origin.remoteHostId
      ? ['device-ssh', origin.deviceId, origin.remoteHostId, origin.sessionId]
      : ['device', origin.deviceId];
  return JSON.stringify([endpoint, workdir, absPath]);
}

function capMapSize(map: Map<string, unknown>, cap: number): void {
  if (map.size < cap) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

const changeListeners = new Set<(key: string) => void>();
const keyedListeners = new Map<string, Set<(key: string) => void>>();
let staleTimer: ReturnType<typeof setTimeout> | null = null;
let staleTimerDeadline = Number.POSITIVE_INFINITY;

export function subscribeRemotePathVerdictChange(
  listener: (key: string) => void,
  filterKey?: string,
): () => void {
  if (filterKey !== undefined) {
    let bucket = keyedListeners.get(filterKey);
    if (!bucket) {
      bucket = new Set();
      keyedListeners.set(filterKey, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = keyedListeners.get(filterKey);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) keyedListeners.delete(filterKey);
    };
  }
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function notifyVerdictChange(key: string): void {
  const bucket = keyedListeners.get(key);
  if (bucket) {
    for (const listener of [...bucket]) listener(key);
  }
  if (changeListeners.size > 0) {
    for (const listener of [...changeListeners]) listener(key);
  }
}

function readVerdictCache(key: string): RemotePathVerdict | undefined {
  const hit = verdictCache.get(key);
  if (hit !== undefined && verdictCache.size > VERDICT_CACHE_CAP / 2) {
    verdictCache.delete(key);
    verdictCache.set(key, hit);
  }
  return hit;
}

export function remotePathVerdictKey(origin: RemotePathVerdictOrigin, workdir: string, absPath: string): string {
  return verdictKey(origin, workdir, absPath);
}

export function peekRemotePathVerdictForRender(
  origin: RemotePathVerdictOrigin,
  workdir: string,
  absPath: string,
): RemotePathVerdict | undefined {
  const key = verdictKey(origin, workdir, absPath);
  const definitive = readVerdictCache(key);
  if (definitive) return definitive;
  const until = unknownUntil.get(key);
  return until !== undefined && until > Date.now() ? 'unknown' : undefined;
}

function scheduleStaleSweep(delayMs: number): void {
  const deadline = Date.now() + Math.max(1, delayMs);
  if (staleTimer !== null) {
    if (staleTimerDeadline <= deadline) return;
    clearTimeout(staleTimer);
  }
  staleTimerDeadline = deadline;
  staleTimer = setTimeout(() => {
    staleTimer = null;
    staleTimerDeadline = Number.POSITIVE_INFINITY;
    const now = Date.now();
    let earliest = Number.POSITIVE_INFINITY;
    const expired: string[] = [];
    for (const [key, until] of unknownUntil) {
      if (until <= now) expired.push(key);
      else if (until < earliest) earliest = until;
    }
    for (const key of expired) unknownUntil.delete(key);
    if (earliest !== Number.POSITIVE_INFINITY) scheduleStaleSweep(earliest - now);
    for (const key of expired) notifyVerdictChange(key);
  }, Math.max(1, delayMs));
}

export function peekRemotePathVerdict(
  origin: RemotePathVerdictOrigin,
  workdir: string,
  absPath: string,
): RemotePathVerdict | undefined {
  return readVerdictCache(verdictKey(origin, workdir, absPath));
}

export function verifyRemotePathCached(
  origin: RemotePathVerdictOrigin,
  workdir: string,
  absPath: string,
  stat: RemotePathStatFn,
): Promise<RemotePathVerdict> {
  const key = verdictKey(origin, workdir, absPath);
  const hit = readVerdictCache(key);
  if (hit) return Promise.resolve(hit);
  const pending = verdictInflight.get(key);
  if (pending) return pending;
  const negativeUntil = unknownUntil.get(key);
  if (negativeUntil !== undefined) {
    if (negativeUntil > Date.now()) return Promise.resolve('unknown');
    unknownUntil.delete(key);
  }
  const p = (async (): Promise<RemotePathVerdict> => {
    await acquireStatSlot();
    try {
      const res = await stat(absPath);
      if (res.kind === 'dir') return 'directory';
      if (res.kind === 'file') return 'file';
      return 'nonfile';
    } catch {
      return 'unknown';
    } finally {
      releaseStatSlot();
    }
  })()
    .then((verdict) => {
      if (verdict === 'unknown') {
        const failures = (unknownFailures.get(key) ?? 0) + 1;
        capMapSize(unknownFailures, UNKNOWN_CACHE_CAP);
        unknownFailures.delete(key);
        unknownFailures.set(key, failures);
        const ttlMs = Math.min(UNKNOWN_MAX_TTL_MS, UNKNOWN_TTL_MS * (2 ** Math.min(failures - 1, 4)));
        capMapSize(unknownUntil, UNKNOWN_CACHE_CAP);
        unknownUntil.delete(key);
        unknownUntil.set(key, Date.now() + ttlMs);
        scheduleStaleSweep(ttlMs);
      } else {
        unknownFailures.delete(key);
        unknownUntil.delete(key);
        capMapSize(verdictCache, VERDICT_CACHE_CAP);
        verdictCache.delete(key);
        verdictCache.set(key, verdict);
      }
      notifyVerdictChange(key);
      return verdict;
    })
    .finally(() => verdictInflight.delete(key));
  verdictInflight.set(key, p);
  return p;
}

export function _clearRemotePathVerdictCache(): void {
  verdictCache.clear();
  verdictInflight.clear();
  unknownUntil.clear();
  unknownFailures.clear();
  statActive = 0;
  statWaiters.length = 0;
  if (staleTimer !== null) {
    clearTimeout(staleTimer);
    staleTimer = null;
  }
  staleTimerDeadline = Number.POSITIVE_INFINITY;
  changeListeners.clear();
  keyedListeners.clear();
}
