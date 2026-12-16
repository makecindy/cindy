export const CODEX_DEFAULT_LIMIT_BUCKET = '__default__';

export const UNSAFE_BUCKET_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export const GENERIC_BUCKET_KEYS_BY_PRIORITY: readonly string[] = [
  'codex',
  CODEX_DEFAULT_LIMIT_BUCKET,
];

export const GENERIC_BUCKET_KEYS: ReadonlySet<string> = new Set(GENERIC_BUCKET_KEYS_BY_PRIORITY);

export function codexScopedQuotaGroupKey(bucketKeys: readonly string[]): string | null {
  const scoped = bucketKeys.filter((key) => !GENERIC_BUCKET_KEYS.has(key)).sort();
  return scoped.length ? 'pool:codex:' + JSON.stringify(scoped) : null;
}

export const STALE_BUCKET_GRACE_MS = 24 * 60 * 60 * 1000;

export interface BucketWindowLike {
  usedPercent?: number;
  windowMinutes?: number | null;
  resetsAt?: number | null;
}

export interface BucketSnapshotLike {
  limitId?: string | null;
  limitName?: string | null;
  primary?: BucketWindowLike | null;
  secondary?: BucketWindowLike | null;
}

export function codexLimitBucketKey(snapshot: BucketSnapshotLike | null | undefined): string {
  const limitId = snapshot?.limitId;
  if (typeof limitId !== 'string' || limitId.length === 0) return CODEX_DEFAULT_LIMIT_BUCKET;
  return UNSAFE_BUCKET_KEYS.has(limitId) ? CODEX_DEFAULT_LIMIT_BUCKET : limitId;
}

export function isCodexBucketStale(
  bucket: BucketSnapshotLike | null | undefined,
  nowMs: number,
): boolean {
  if (!bucket) return true;
  const windows = [bucket.primary, bucket.secondary].filter(
    (window): window is BucketWindowLike => Boolean(window),
  );
  if (windows.length === 0) return false;
  const resets = windows
    .map((window) => window.resetsAt)
    .filter((value): value is number => typeof value === 'number'
      && Number.isFinite(value)
      && value > 0);
  if (resets.length !== windows.length) return false;
  return Math.max(...resets) * 1000 + STALE_BUCKET_GRACE_MS < nowMs;
}

function normalizeModelToken(value: string | null | undefined): string {
  return typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
}

export function matchCodexBucketForModel<T extends BucketSnapshotLike>(
  buckets: Record<string, T> | null | undefined,
  modelId: string | null | undefined,
  nowMs: number = Date.now(),
): T | null {
  return matchCodexBucketEntryForModel(buckets, modelId, nowMs)?.[1] ?? null;
}

export function matchCodexBucketEntryForModel<T extends BucketSnapshotLike>(
  buckets: Record<string, T> | null | undefined,
  modelId: string | null | undefined,
  nowMs: number = Date.now(),
): [string, T] | null {
  const entries = Object.entries(buckets ?? {}).filter(
    ([, bucket]) => !isCodexBucketStale(bucket, nowMs),
  );
  if (entries.length === 0) return null;
  const model = normalizeModelToken(modelId);
  if (model) {
    let longest: { entry: [string, T]; length: number } | null = null;
    for (const entry of entries) {
      const name = normalizeModelToken(entry[1].limitName);
      if (!name) continue;
      if (name === model) return entry;
      if (model.includes(name) && (longest === null || name.length > longest.length)) {
        longest = { entry, length: name.length };
      }
    }
    if (longest) return longest.entry;
  }
  for (const key of GENERIC_BUCKET_KEYS_BY_PRIORITY) {
    const hit = entries.find(([entryKey]) => entryKey === key);
    if (hit) return hit;
  }
  return null;
}

export function selectCodexUsageForModel(input: {
  fallback?: unknown;
  byLimitId?: unknown;
  appServerBuckets?: unknown;
  modelId?: string | null;
  nowMs?: number;
}): unknown {
  const nowMs = input.nowMs ?? Date.now();
  const buckets = resolveCodexBucketTable(input);
  if (!buckets) return input.fallback ?? null;
  return matchCodexBucketForModel(buckets, input.modelId, nowMs);
}

export function resolveCodexBucketTable(input: {
  byLimitId?: unknown;
  appServerBuckets?: unknown;
}): Record<string, BucketSnapshotLike> | null {
  return readBucketTable(input.byLimitId) ?? readBucketTable(input.appServerBuckets);
}

export function nextCodexBucketStaleAtMs(buckets: unknown, nowMs: number): number | null {
  const table = readBucketTable(buckets);
  if (!table) return null;
  let soonest: number | null = null;
  for (const bucket of Object.values(table)) {
    if (isCodexBucketStale(bucket, nowMs)) continue;
    const windows = [bucket.primary, bucket.secondary].filter(
      (window): window is BucketWindowLike => Boolean(window),
    );
    if (windows.length === 0) continue;
    const resets = windows
      .map((window) => window.resetsAt)
      .filter((value): value is number => typeof value === 'number'
        && Number.isFinite(value)
        && value > 0);
    if (resets.length !== windows.length) continue;
    const staleAt = Math.max(...resets) * 1000 + STALE_BUCKET_GRACE_MS;
    if (staleAt >= nowMs && (soonest === null || staleAt < soonest)) soonest = staleAt;
  }
  return soonest;
}

function readBucketTable(value: unknown): Record<string, BucketSnapshotLike> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, BucketSnapshotLike> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (UNSAFE_BUCKET_KEYS.has(key)) continue;
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      out[key] = entry as BucketSnapshotLike;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}


export interface CompanionQuotaWindow {
  minutes?: number | null;
  remainingPercent: number;
  resetsAt?: number | null;
}

export function companionQuotaRows(
  windows: readonly CompanionQuotaWindow[],
  observedAt: number | null | undefined,
  now = Date.now(),
) {
  const fresh = observedAt != null && Number.isFinite(observedAt)
    && observedAt >= now - 5 * 60_000 && observedAt <= now + 60_000;
  return [300, 10_080].map(minutes => {
    const item = windows.find(window => window.minutes === minutes);
    const resetMs = item?.resetsAt == null ? null : item.resetsAt * 1000;
    if (!fresh || !item || !Number.isFinite(item.remainingPercent)
      || item.remainingPercent < 0 || item.remainingPercent > 100
      || (resetMs !== null && (!Number.isFinite(new Date(resetMs).getTime()) || resetMs <= now))) {
      return { minutes, remaining: null, resetMs: null };
    }
    return { minutes, remaining: Math.round(item.remainingPercent), resetMs };
  });
}
