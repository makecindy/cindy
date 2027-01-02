import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';

export type GithubRateLimitBucket = 'graphql' | 'rest';

export interface SharedRateLimitBucketState {
  until: number;
  remaining?: number;
  limit?: number;
  resetAt?: number;
  updatedAt: number;
}

export interface SharedRateLimitScopeState {
  buckets: Partial<Record<GithubRateLimitBucket, SharedRateLimitBucketState>>;
  updatedAt: number;
}

export interface SharedRateLimitSnapshot {
  until: number;
  bucket?: GithubRateLimitBucket;
  reportedAt?: number;
  reportedBy?: string;
  summary?: string;
  updatedAt: number;
  buckets: Partial<Record<GithubRateLimitBucket, SharedRateLimitBucketState>>;
  scopes?: Record<string, SharedRateLimitScopeState>;
}

export interface SharedRateLimitObservation {
  bucket: GithubRateLimitBucket;
  until?: number;
  remaining?: number;
  limit?: number;
  resetAt?: number;
  immediate: boolean;
  now: number;
  scope?: string;
}

export interface SharedGithubRateLimitStore {
  isCacheFresh(now: number): boolean;
  readCached(now: number, scope?: string): SharedRateLimitSnapshot | null;
  refresh(now: number, force?: boolean): Promise<SharedRateLimitSnapshot | null>;
  record(observation: SharedRateLimitObservation): Promise<void>;
  flush(): Promise<void>;
  clearMemoryCache(ignoreBefore: number): void;
}

const scopeStorageKey = (scope: string) => createHash('sha256').update(scope).digest('hex');

function snapshotForScope(snapshot: SharedRateLimitSnapshot | null, scope?: string): SharedRateLimitSnapshot | null {
  if (!snapshot || !scope) return snapshot;
  const scopes = snapshot.scopes;
  if (!scopes || Object.keys(scopes).length === 0) return snapshot;
  const entry = scopes[scopeStorageKey(scope)];
  if (!entry) return null;
  return { ...snapshot, buckets: entry.buckets };
}

export interface SharedGithubRateLimitStoreOptions {
  stateDir?: string | null;
  readCacheMs?: number;
  writeThrottleMs?: number;
}

export const MAX_SHARED_RATE_LIMIT_MS = 2 * 60 * 60_000;
export const DEFAULT_SHARED_READ_CACHE_MS = 5_000;
export const DEFAULT_SHARED_WRITE_THROTTLE_MS = 30_000;
const SIGNIFICANT_DROP_MIN_INTERVAL_MS = 5_000;
const SAME_WINDOW_TOLERANCE_MS = 60_000;
const RATE_LIMIT_FILENAME = '.rate-limit.json';

function resolveRateLimitFilePath(configuredDir: string | null | undefined): string | null {
  if (configuredDir === null) return null;
  if (typeof configuredDir === 'string') {
    const trimmed = configuredDir.trim();
    return trimmed ? path.join(trimmed, RATE_LIMIT_FILENAME) : null;
  }
  const envDir = process.env.CINDY_PR_STATE_DIR?.trim();
  if (envDir) return path.join(envDir, RATE_LIMIT_FILENAME);
  try {
    const home = os.homedir();
    return home ? path.join(home, '.cache', 'cindy-pr', RATE_LIMIT_FILENAME) : null;
  } catch {
    return null;
  }
}

function clampTimestampMs(value: unknown, now: number): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(Math.floor(num), now + MAX_SHARED_RATE_LIMIT_MS);
}

function parseNonNegativeInt(value: unknown): number | undefined {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return Math.floor(num);
}

function parsePositiveInt(value: unknown): number | undefined {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return Math.floor(num);
}

function parseBucketState(raw: unknown, now: number): SharedRateLimitBucketState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const until = clampTimestampMs(obj.until, now);
  const remaining = parseNonNegativeInt(obj.remaining);
  const limit = parsePositiveInt(obj.limit);
  const resetAt = clampTimestampMs(obj.resetAt, now) || undefined;
  const updatedAt = parseNonNegativeInt(obj.updatedAt) ?? 0;
  if (until === 0 && remaining === undefined && limit === undefined && resetAt === undefined) {
    return undefined;
  }
  return {
    until,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    updatedAt,
  };
}

export function parseSharedRateLimitPayload(raw: unknown, now: number): SharedRateLimitSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const topUntil = clampTimestampMs(obj.until, now);
  const topBucket: GithubRateLimitBucket | undefined =
    obj.bucket === 'graphql' || obj.bucket === 'rest' ? obj.bucket : undefined;
  const updatedAt = parseNonNegativeInt(obj.updatedAt) ?? parseNonNegativeInt(obj.reportedAt) ?? 0;
  const reportedAt = parseNonNegativeInt(obj.reportedAt);

  const buckets: Partial<Record<GithubRateLimitBucket, SharedRateLimitBucketState>> = {};
  if (obj.buckets && typeof obj.buckets === 'object' && !Array.isArray(obj.buckets)) {
    const rawBuckets = obj.buckets as Record<string, unknown>;
    const gql = parseBucketState(rawBuckets.graphql, now);
    const rest = parseBucketState(rawBuckets.rest, now);
    if (gql) buckets.graphql = gql;
    if (rest) buckets.rest = rest;
  }

  if (topUntil > now) {
    const targetBucket: GithubRateLimitBucket = topBucket ?? 'graphql';
    const existing = buckets[targetBucket];
    if (!existing || topUntil > existing.until) {
      buckets[targetBucket] = {
        ...existing,
        until: topUntil,
        updatedAt: Math.max(existing?.updatedAt ?? 0, updatedAt),
      };
    }
  }

  const scopes: Record<string, SharedRateLimitScopeState> = {};
  if (obj.scopes && typeof obj.scopes === 'object' && !Array.isArray(obj.scopes)) {
    for (const [key, raw] of Object.entries(obj.scopes as Record<string, unknown>)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const scopeObj = raw as Record<string, unknown>;
      const rawBuckets = scopeObj.buckets && typeof scopeObj.buckets === 'object' && !Array.isArray(scopeObj.buckets)
        ? scopeObj.buckets as Record<string, unknown>
        : {};
      const scopedBuckets: Partial<Record<GithubRateLimitBucket, SharedRateLimitBucketState>> = {};
      const gql = parseBucketState(rawBuckets.graphql, now);
      const rest = parseBucketState(rawBuckets.rest, now);
      if (gql) scopedBuckets.graphql = gql;
      if (rest) scopedBuckets.rest = rest;
      if (!scopedBuckets.graphql && !scopedBuckets.rest) continue;
      scopes[key] = { buckets: scopedBuckets, updatedAt: parseNonNegativeInt(scopeObj.updatedAt) ?? 0 };
    }
  }

  if (topUntil === 0 && !buckets.graphql && !buckets.rest && Object.keys(scopes).length === 0) return null;

  return {
    until: topUntil,
    ...(topBucket ? { bucket: topBucket } : {}),
    ...(reportedAt !== undefined ? { reportedAt } : {}),
    updatedAt,
    buckets,
    ...(Object.keys(scopes).length > 0 ? { scopes } : {}),
  };
}

async function readRateLimitFile(filePath: string, now: number): Promise<SharedRateLimitSnapshot | null> {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return parseSharedRateLimitPayload(JSON.parse(text), now);
  } catch {
    return null;
  }
}

async function writeRateLimitFileAtomic(filePath: string, payload: SharedRateLimitSnapshot): Promise<void> {
  const dir = path.dirname(filePath);
  const tmpFile = path.join(
    dir,
    `${RATE_LIMIT_FILENAME}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    const content = `${JSON.stringify(payload, null, 2)}\n`;
    await fs.writeFile(tmpFile, content, { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(tmpFile, 0o600).catch(() => undefined);
    await fs.rename(tmpFile, filePath);
  } catch {
    await fs.unlink(tmpFile).catch(() => undefined);
  }
}

function mergeBucketState(
  existing: SharedRateLimitBucketState | undefined,
  obs: SharedRateLimitObservation,
): SharedRateLimitBucketState {
  const now = obs.now;
  const obsUntil = obs.until !== undefined ? clampTimestampMs(obs.until, now) : undefined;
  const obsResetAt = obs.resetAt !== undefined ? clampTimestampMs(obs.resetAt, now) : undefined;
  const existingResetAt = existing?.resetAt ?? 0;
  const windowAdvanced =
    obsResetAt !== undefined &&
    obsResetAt > 0 &&
    existingResetAt > 0 &&
    obsResetAt > existingResetAt + SAME_WINDOW_TOLERANCE_MS;
  const existingActiveUntil = !windowAdvanced && existing && existing.until > now ? existing.until : 0;

  let nextUntil = existingActiveUntil;
  if (obsUntil !== undefined && obsUntil > now) {
    nextUntil = Math.max(existingActiveUntil, obsUntil);
  } else if (windowAdvanced) {
    nextUntil = obsUntil && obsUntil > now ? obsUntil : 0;
  } else if (obs.remaining !== undefined && obs.remaining > 0 && existingActiveUntil <= now) {
    nextUntil = 0;
  }

  const remaining =
    obs.remaining !== undefined
      ? Math.max(0, Math.floor(obs.remaining))
      : !windowAdvanced
        ? existing?.remaining
        : undefined;
  const limit =
    obs.limit !== undefined && obs.limit > 0
      ? Math.floor(obs.limit)
      : !windowAdvanced
        ? existing?.limit
        : undefined;
  const resetAt =
    obsResetAt && obsResetAt > 0
      ? obsResetAt
      : !windowAdvanced && existingResetAt > now
        ? existingResetAt
        : undefined;

  return {
    until: nextUntil,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    updatedAt: now,
  };
}

export function createSharedGithubRateLimitStore(
  options: SharedGithubRateLimitStoreOptions = {},
): SharedGithubRateLimitStore {
  const readCacheMs = Math.max(0, options.readCacheMs ?? DEFAULT_SHARED_READ_CACHE_MS);
  const writeThrottleMs = Math.max(0, options.writeThrottleMs ?? DEFAULT_SHARED_WRITE_THROTTLE_MS);

  let cachedSnapshot: SharedRateLimitSnapshot | null = null;
  let lastReadAt = -Infinity;
  let inFlightRead: Promise<SharedRateLimitSnapshot | null> | null = null;
  let writeQueue: Promise<void> = Promise.resolve();
  let ignoreBefore = 0;
  let generation = 0;
  const lastWritten = new Map<GithubRateLimitBucket, { at: number; remaining?: number; resetAt?: number; until: number }>();

  const shouldWrite = (obs: SharedRateLimitObservation): boolean => {
    if (obs.immediate) return true;
    const prev = lastWritten.get(obs.bucket);
    if (!prev) return true;
    const elapsed = obs.now - prev.at;
    const windowChanged =
      obs.resetAt !== undefined &&
      prev.resetAt !== undefined &&
      Math.abs(obs.resetAt - prev.resetAt) > SAME_WINDOW_TOLERANCE_MS;
    if (windowChanged) return true;
    if (
      obs.remaining !== undefined &&
      prev.remaining !== undefined &&
      elapsed >= SIGNIFICANT_DROP_MIN_INTERVAL_MS
    ) {
      const dropThreshold = Math.max(100, Math.floor((obs.limit ?? 5000) * 0.05));
      if (prev.remaining - obs.remaining >= dropThreshold) return true;
    }
    if (elapsed >= writeThrottleMs && (obs.remaining !== prev.remaining || obs.resetAt !== prev.resetAt)) {
      return true;
    }
    return false;
  };

  const refresh = async (now: number, force = false): Promise<SharedRateLimitSnapshot | null> => {
    const filePath = resolveRateLimitFilePath(options.stateDir);
    if (!filePath) return null;
    if (!force && now - lastReadAt < readCacheMs) {
      return cachedSnapshot;
    }
    if (inFlightRead) return inFlightRead;
    const readGeneration = generation;
    const op = readRateLimitFile(filePath, now)
      .then((snap) => {
        if (readGeneration !== generation) return null;
        cachedSnapshot = snap;
        lastReadAt = now;
        return snap;
      })
      .finally(() => {
        if (inFlightRead === op) inFlightRead = null;
      });
    inFlightRead = op;
    return op;
  };

  const readCached = (now: number, scope?: string): SharedRateLimitSnapshot | null => {
    const filePath = resolveRateLimitFilePath(options.stateDir);
    if (!filePath) return null;
    if (now - lastReadAt >= readCacheMs && !inFlightRead) {
      void refresh(now).catch(() => undefined);
    }
    return snapshotForScope(cachedSnapshot, scope);
  };

  const record = (obs: SharedRateLimitObservation): Promise<void> => {
    const filePath = resolveRateLimitFilePath(options.stateDir);
    if (!filePath || !shouldWrite(obs)) return Promise.resolve();

    lastWritten.set(obs.bucket, {
      at: obs.now,
      remaining: obs.remaining,
      resetAt: obs.resetAt,
      until: obs.until ?? 0,
    });

    const writeGeneration = generation;
    const run = async () => {
      if (writeGeneration !== generation) return;
      const dir = path.dirname(filePath);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.chmod(dir, 0o700).catch(() => undefined);
      await withCrossProcessLock(`${filePath}.lock`, { label: 'github-rate-limit', waitMs: 500 }, async ({ held }) => {
        if (!held || writeGeneration !== generation) return;
        const existing = await readRateLimitFile(filePath, obs.now);
        if (writeGeneration !== generation) return;
        const otherBucket: GithubRateLimitBucket = obs.bucket === 'graphql' ? 'rest' : 'graphql';
        const mergedBuckets: Partial<Record<GithubRateLimitBucket, SharedRateLimitBucketState>> = {};
        if (existing?.buckets[otherBucket]) {
          mergedBuckets[otherBucket] = existing.buckets[otherBucket];
        }
        const previousBucket = existing?.buckets[obs.bucket];
        const nextBucket = mergeBucketState(
          previousBucket && previousBucket.updatedAt >= ignoreBefore ? previousBucket : undefined,
          obs,
        );
        mergedBuckets[obs.bucket] = nextBucket;

        const scopes: Record<string, SharedRateLimitScopeState> = {};
        for (const [key, entry] of Object.entries(existing?.scopes ?? {})) {
          if (entry.updatedAt >= ignoreBefore) scopes[key] = entry;
        }
        const introducingScopes = Object.keys(scopes).length === 0;
        if (obs.scope) {
          const key = scopeStorageKey(obs.scope);
          const previous = scopes[key];
          const legacyBuckets: Partial<Record<GithubRateLimitBucket, SharedRateLimitBucketState>> = {};
          if (introducingScopes && existing?.buckets) {
            for (const [bucket, entry] of Object.entries(existing.buckets)) {
              if (entry && entry.updatedAt >= ignoreBefore) legacyBuckets[bucket as GithubRateLimitBucket] = entry;
            }
          }
          const baseBuckets = previous?.buckets ?? legacyBuckets;
          const previousBucket = baseBuckets[obs.bucket];
          const nextBucket = mergeBucketState(
            previousBucket && previousBucket.updatedAt >= ignoreBefore ? previousBucket : undefined,
            obs,
          );
          scopes[key] = {
            buckets: { ...baseBuckets, [obs.bucket]: nextBucket },
            updatedAt: obs.now,
          };
          const keys = Object.keys(scopes);
          if (keys.length > 32) {
            keys.sort((a, b) => scopes[a]!.updatedAt - scopes[b]!.updatedAt);
            for (const stale of keys.slice(0, keys.length - 32)) delete scopes[stale];
          }
        }
        const graphqlUntil = mergedBuckets.graphql?.until ?? 0;
        const topUntil = graphqlUntil > obs.now ? graphqlUntil : 0;
        const snapshot: SharedRateLimitSnapshot = {
          until: topUntil,
          ...(topUntil > 0
            ? {
                bucket: 'graphql',
                reportedAt: existing?.buckets.graphql?.until === topUntil
                  ? existing?.reportedAt ?? obs.now
                  : obs.now,
                reportedBy: 'cindy-desktop',
                summary: 'GitHub GraphQL API rate limit reached',
              }
            : {}),
          updatedAt: obs.now,
          buckets: mergedBuckets,
          ...(Object.keys(scopes).length > 0 ? { scopes } : {}),
        };

        await writeRateLimitFileAtomic(filePath, snapshot);
        if (writeGeneration !== generation) return;
        cachedSnapshot = snapshot;
        lastReadAt = obs.now;
      });
    };

    writeQueue = writeQueue.then(run).catch(() => undefined);
    return writeQueue;
  };

  return {
    isCacheFresh: (now: number) => now - lastReadAt < readCacheMs,
    readCached,
    refresh,
    record,
    flush: () => writeQueue,
    clearMemoryCache(invalidatedAt) {
      ignoreBefore = invalidatedAt;
      generation++;
      inFlightRead = null;
      cachedSnapshot = null;
      lastReadAt = -Infinity;
      lastWritten.clear();
    },
  };
}
