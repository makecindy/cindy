import path from 'node:path';

const IS_WIN32 = process.platform === 'win32';
const MAX_KEYS = 512;
const MAX_INTERVALS_PER_KEY = 64;
const RETENTION_MS = 24 * 60 * 60 * 1000;

export interface ManualTeammateWriteTarget {
  botId?: string | null;
  workspace?: string | null;
}

interface ActiveWrite {
  start: number;
}

interface CompletedWrite {
  start: number;
  end: number;
}

interface WriteBucket {
  active: Set<ActiveWrite>;
  completed: CompletedWrite[];
}

const buckets = new Map<string, WriteBucket>();

function normalizeWorkspaceKey(workspace: string): string | null {
  const trimmed = workspace.trim();
  if (!trimmed) return null;
  const resolved = path.resolve(trimmed);
  return `ws:${IS_WIN32 ? resolved.toLowerCase() : resolved}`;
}

function keysForTarget(target: ManualTeammateWriteTarget): string[] {
  const keys: string[] = [];
  const botId = target.botId?.trim();
  if (botId) keys.push(`bot:${botId}`);
  const wsKey = target.workspace ? normalizeWorkspaceKey(target.workspace) : null;
  if (wsKey) keys.push(wsKey);
  return keys;
}

function pruneBucket(bucket: WriteBucket, nowMs: number): void {
  const cutoff = nowMs - RETENTION_MS;
  while (bucket.completed.length > 0 && bucket.completed[0]!.end < cutoff) {
    bucket.completed.shift();
  }
  if (bucket.completed.length > MAX_INTERVALS_PER_KEY) {
    bucket.completed.splice(0, bucket.completed.length - MAX_INTERVALS_PER_KEY);
  }
}

function evictIdleKeys(nowMs: number): void {
  if (buckets.size <= MAX_KEYS) return;
  for (const [key, bucket] of buckets) {
    pruneBucket(bucket, nowMs);
    if (bucket.active.size === 0 && bucket.completed.length === 0) {
      buckets.delete(key);
    }
    if (buckets.size <= MAX_KEYS) return;
  }
  for (const [key, bucket] of buckets) {
    if (bucket.active.size === 0) {
      buckets.delete(key);
      if (buckets.size <= MAX_KEYS) return;
    }
  }
}

function getOrCreateBucket(key: string): WriteBucket {
  let bucket = buckets.get(key);
  if (!bucket) {
    bucket = { active: new Set(), completed: [] };
    buckets.set(key, bucket);
  }
  return bucket;
}

export function beginManualTeammateWrite(target: ManualTeammateWriteTarget, nowMs = Date.now()): () => void {
  const keys = keysForTarget(target);
  if (keys.length === 0) return () => {};
  const entries = keys.map((key) => {
    const bucket = getOrCreateBucket(key);
    const active: ActiveWrite = { start: nowMs };
    bucket.active.add(active);
    return { bucket, active };
  });
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const end = Math.max(nowMs, Date.now());
    for (const { bucket, active } of entries) {
      bucket.active.delete(active);
      bucket.completed.push({ start: active.start, end });
      pruneBucket(bucket, end);
    }
    evictIdleKeys(end);
  };
}

export async function trackManualTeammateWrite<T>(
  target: ManualTeammateWriteTarget,
  run: () => Promise<T>,
): Promise<T> {
  const finish = beginManualTeammateWrite(target);
  try {
    return await run();
  } finally {
    finish();
  }
}

export function trackManualTeammateWriteSync<T>(
  target: ManualTeammateWriteTarget,
  run: () => T,
): T {
  const finish = beginManualTeammateWrite(target);
  try {
    return run();
  } finally {
    finish();
  }
}

export function hasManualTeammateWriteOverlap(
  botId: string,
  workspace: string,
  sinceMs: number,
  untilMs: number,
): boolean {
  const keys = keysForTarget({ botId, workspace });
  for (const key of keys) {
    const bucket = buckets.get(key);
    if (!bucket) continue;
    for (const active of bucket.active) {
      if (active.start <= untilMs) return true;
    }
    for (const interval of bucket.completed) {
      if (interval.end >= sinceMs && interval.start <= untilMs) return true;
    }
  }
  return false;
}

export function clearManualTeammateWriteActivityForTests(): void {
  buckets.clear();
}
