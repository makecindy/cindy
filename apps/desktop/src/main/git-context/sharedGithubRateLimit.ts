/**
 * Cross-process shared GitHub API rate-limit state (`~/.cache/cindy-pr/.rate-limit.json`).
 *
 * Shared with `cindy-github` plugin / `pr-heartbeat-gate.mjs` so Desktop, plugin tools,
 * and background gate scripts observe each other's GraphQL and REST quota pressure and
 * rate-limit backoffs without duplicating failed API calls.
 *
 * Security & reliability invariants:
 *   - Stores ONLY numeric quota/reset timestamps and fixed generic labels — never tokens,
 *     usernames, repo names, scopes, or raw error text.
 *   - Async atomic writes (0o700 dir, 0o600 temp file + rename); all read/write errors
 *     degrade silently and never block or fail GitHub requests.
 *   - Backward-compatible with legacy gate files that only contain top-level `until`:
 *     top-level `until` is synced ONLY when the `graphql` bucket is rate-limited.
 */

import { randomBytes } from 'node:crypto';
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

export interface SharedRateLimitSnapshot {
  until: number;
  bucket?: GithubRateLimitBucket;
  reportedAt?: number;
  reportedBy?: string;
  summary?: string;
  updatedAt: number;
  buckets: Partial<Record<GithubRateLimitBucket, SharedRateLimitBucketState>>;
}

export interface SharedRateLimitObservation {
  bucket: GithubRateLimitBucket;
  until?: number;
  remaining?: number;
  limit?: number;
  resetAt?: number;
  /** True for rate-limit hits and pressure-level transitions (bypasses normal throttle). */
  immediate: boolean;
  now: number;
}

export interface SharedGithubRateLimitStore {
  /** True when the in-memory read cache is still fresh at `now` (avoids unnecessary microtask yield). */
  isCacheFresh(now: number): boolean;
  /** Return the latest in-memory snapshot without sync I/O; triggers async refresh if stale. */
  readCached(now: number): SharedRateLimitSnapshot | null;
  /** Refresh the snapshot asynchronously if the short read cache (default 5s) has expired. */
  refresh(now: number, force?: boolean): Promise<SharedRateLimitSnapshot | null>;
  /** Merge and atomically persist a rate-limit or quota observation (best-effort, never throws). */
  record(observation: SharedRateLimitObservation): Promise<void>;
  /** Wait for any queued async writes to settle (useful in tests). */
  flush(): Promise<void>;
  /** Drop cached and queued observations; ignore older bucket data when writing. */
  clearMemoryCache(ignoreBefore: number): void;
}

export interface SharedGithubRateLimitStoreOptions {
  /** Override state directory (`null` disables disk persistence completely; default uses CINDY_PR_STATE_DIR or ~/.cache/cindy-pr). */
  stateDir?: string | null;
  /** Short read cache TTL in ms (default 5s). */
  readCacheMs?: number;
  /** Throttle window for ordinary quota watermark writes in ms (default 30s). */
  writeThrottleMs?: number;
}

/** Primary GitHub quota windows are 1 hour; cap external timestamps at 2 hours against clock skew. */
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

  // Backward compatibility with legacy pr-heartbeat-gate.mjs files that only wrote top-level `until`.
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

  if (topUntil === 0 && !buckets.graphql && !buckets.rest) return null;

  return {
    until: topUntil,
    ...(topBucket ? { bucket: topBucket } : {}),
    ...(reportedAt !== undefined ? { reportedAt } : {}),
    updatedAt,
    buckets,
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

/** Create a non-blocking, silently degrading cross-process GitHub rate-limit store. */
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

  const readCached = (now: number): SharedRateLimitSnapshot | null => {
    const filePath = resolveRateLimitFilePath(options.stateDir);
    if (!filePath) return null;
    if (now - lastReadAt >= readCacheMs && !inFlightRead) {
      void refresh(now).catch(() => undefined);
    }
    return cachedSnapshot;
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
      // A full snapshot read/merge/write must share this lock with other writers.
      // Legacy readers can keep reading atomically without taking the lock.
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

        // Keep top-level `until` synced ONLY when GraphQL is actively rate-limited so older
        // pr-heartbeat-gate.mjs scripts stay compatible without falsely pausing on REST-only limits.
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
