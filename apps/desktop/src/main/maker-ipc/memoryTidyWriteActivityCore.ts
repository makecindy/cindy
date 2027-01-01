import { createHash, randomBytes } from 'node:crypto';
import fs, { constants } from 'node:fs';
import path from 'node:path';

import { getUserDataDir } from '../userDataPath.js';

const IS_WIN32 = process.platform === 'win32';
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
const MAX_KEYS = 512;
const MAX_PATH_KEYS = 1024;
const MAX_INTERVALS_PER_KEY = 64;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const CROSS_PROCESS_JOURNAL_FILE = 'global-memory-tidy-write-activity.jsonl';
const CROSS_PROCESS_MAX_BYTES = 64 * 1024;
const CROSS_PROCESS_MAX_READ_BYTES = 256 * 1024;
const CROSS_PROCESS_KEEP_LINES = 200;
const CROSS_PROCESS_ACTIVE_TTL_MS = 10 * 60 * 1000;

export interface ManualTeammateWriteTarget {
  botId?: string | null;
  workspace?: string | null;
  path?: string | null;
  paths?: readonly (string | null | undefined)[];
  crossProcess?: boolean;
  crossProcessDir?: string | null;
}

export interface ManualWriteOverlapOptions {
  crossProcessDir?: string | null;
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

interface CrossProcessStartEvent {
  t: 's';
  id: string;
  at: number;
  e: string[];
  a: string[];
}

interface CrossProcessEndEvent {
  t: 'e';
  id: string;
  start: number;
  end: number;
  e: string[];
  a: string[];
}

type CrossProcessEvent = CrossProcessStartEvent | CrossProcessEndEvent;

const buckets = new Map<string, WriteBucket>();
const pathBuckets = new Map<string, WriteBucket>();

function normalizePathKey(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let resolved = path.resolve(trimmed);
  const root = path.parse(resolved).root;
  while (resolved.length > root.length && resolved.endsWith(path.sep)) {
    resolved = resolved.slice(0, -1);
  }
  return IS_WIN32 ? resolved.toLowerCase() : resolved;
}

function realPathWithMissingSuffix(resolved: string): string | null {
  let cursor = resolved;
  const suffix: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const realAncestor = fs.realpathSync.native(cursor);
      const joined = suffix.length > 0 ? path.join(realAncestor, ...suffix.reverse()) : realAncestor;
      return normalizePathKey(joined);
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return null;
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
  return null;
}

function canonicalPathCandidates(raw: string): string[] {
  const normalized = normalizePathKey(raw);
  if (!normalized) return [];
  const real = realPathWithMissingSuffix(path.resolve(raw.trim()));
  if (real && real !== normalized) {
    return [normalized, real];
  }
  return [normalized];
}

function withTrailingSep(normalized: string): string {
  return normalized.endsWith(path.sep) ? normalized : `${normalized}${path.sep}`;
}

function pathsOverlap(workspacePath: string, trackedPath: string): boolean {
  return trackedPath === workspacePath
    || trackedPath.startsWith(withTrailingSep(workspacePath))
    || workspacePath.startsWith(withTrailingSep(trackedPath));
}

function hashNormalizedPath(normalized: string): string {
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function ancestorPaths(normalized: string): string[] {
  const list: string[] = [];
  let cursor = normalized;
  for (let depth = 0; depth < 64; depth += 1) {
    list.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return list;
}

function getUserDataDirSafe(): string | null {
  try {
    return getUserDataDir();
  } catch {
    return null;
  }
}

function resolveCrossProcessDir(target?: Pick<ManualTeammateWriteTarget, 'crossProcess' | 'crossProcessDir'>): string | null {
  const explicit = target?.crossProcessDir?.trim();
  if (explicit) return path.resolve(explicit);
  if (target?.crossProcess === true) return getUserDataDirSafe();
  return null;
}

function bucketKeysForTarget(target: ManualTeammateWriteTarget): string[] {
  const keys = new Set<string>();
  const botId = target.botId?.trim();
  if (botId) keys.add(`bot:${botId}`);
  if (target.workspace) {
    for (const candidate of canonicalPathCandidates(target.workspace)) {
      keys.add(`ws:${candidate}`);
    }
  }
  return [...keys];
}

function pathKeysForTarget(target: ManualTeammateWriteTarget): string[] {
  const keys = new Set<string>();
  if (target.path) {
    for (const candidate of canonicalPathCandidates(target.path)) {
      keys.add(candidate);
    }
  }
  if (target.paths) {
    for (const item of target.paths) {
      if (!item) continue;
      for (const candidate of canonicalPathCandidates(item)) {
        keys.add(candidate);
      }
    }
  }
  return [...keys];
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

function evictIdleKeys(map: Map<string, WriteBucket>, maxKeys: number, nowMs: number): void {
  if (map.size <= maxKeys) return;
  for (const [key, bucket] of map) {
    pruneBucket(bucket, nowMs);
    if (bucket.active.size === 0 && bucket.completed.length === 0) {
      map.delete(key);
    }
    if (map.size <= maxKeys) return;
  }
  for (const [key, bucket] of map) {
    if (bucket.active.size === 0) {
      map.delete(key);
      if (map.size <= maxKeys) return;
    }
  }
}

function getOrCreateBucket(map: Map<string, WriteBucket>, key: string): WriteBucket {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = { active: new Set(), completed: [] };
    map.set(key, bucket);
  }
  return bucket;
}

function bucketOverlaps(bucket: WriteBucket, sinceMs: number, untilMs: number): boolean {
  for (const active of bucket.active) {
    if (active.start <= untilMs) return true;
  }
  for (const interval of bucket.completed) {
    if (interval.end >= sinceMs && interval.start <= untilMs) return true;
  }
  return false;
}

function appendCrossProcessEvent(dir: string, event: CrossProcessEvent): void {
  const journalPath = path.join(dir, CROSS_PROCESS_JOURNAL_FILE);
  const line = `${JSON.stringify(event)}\n`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(
      journalPath,
      constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | NOFOLLOW_FLAG,
      IS_WIN32 ? undefined : 0o600,
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return;
    fs.writeFileSync(fd, line, 'utf8');
    if (stat.size + Buffer.byteLength(line, 'utf8') > CROSS_PROCESS_MAX_BYTES) {
      fs.closeSync(fd);
      fd = null;
      compactCrossProcessJournal(dir, journalPath);
    }
  } catch {
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function compactCrossProcessJournal(dir: string, journalPath: string): void {
  let readFd: number | null = null;
  try {
    readFd = fs.openSync(journalPath, constants.O_RDONLY | NOFOLLOW_FLAG);
    const stat = fs.fstatSync(readFd);
    if (!stat.isFile() || stat.size > CROSS_PROCESS_MAX_READ_BYTES) return;
    const raw = fs.readFileSync(readFd, 'utf8');
    fs.closeSync(readFd);
    readFd = null;
    const lines = raw.split('\n').filter((line) => line.length > 0);
    if (lines.length <= CROSS_PROCESS_KEEP_LINES) return;
    const kept = lines.slice(-CROSS_PROCESS_KEEP_LINES);
    const tmpPath = path.join(dir, `.${CROSS_PROCESS_JOURNAL_FILE}.${randomBytes(6).toString('hex')}.tmp`);
    const writeFd = fs.openSync(
      tmpPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW_FLAG,
      IS_WIN32 ? undefined : 0o600,
    );
    try {
      fs.writeFileSync(writeFd, `${kept.join('\n')}\n`, 'utf8');
    } finally {
      fs.closeSync(writeFd);
    }
    try {
      fs.renameSync(tmpPath, journalPath);
    } catch {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  } catch {
  } finally {
    if (readFd !== null) {
      try { fs.closeSync(readFd); } catch {}
    }
  }
}

function parseCrossProcessEvent(line: string): CrossProcessEvent | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.id !== 'string' || !Array.isArray(record.e) || !Array.isArray(record.a)) return null;
    const e = record.e.filter((item): item is string => typeof item === 'string');
    const a = record.a.filter((item): item is string => typeof item === 'string');
    if (record.t === 's' && typeof record.at === 'number' && Number.isFinite(record.at)) {
      return { t: 's', id: record.id, at: record.at, e, a };
    }
    if (
      record.t === 'e'
      && typeof record.start === 'number'
      && Number.isFinite(record.start)
      && typeof record.end === 'number'
      && Number.isFinite(record.end)
    ) {
      return { t: 'e', id: record.id, start: record.start, end: record.end, e, a };
    }
    return null;
  } catch {
    return null;
  }
}

function isMissingJournalError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function hasCrossProcessWriteOverlap(
  dir: string,
  workspaceCandidates: readonly string[],
  sinceMs: number,
  untilMs: number,
): boolean {
  const journalPath = path.join(dir, CROSS_PROCESS_JOURNAL_FILE);
  let fd: number | null = null;
  let raw = '';
  try {
    fd = fs.openSync(journalPath, constants.O_RDONLY | NOFOLLOW_FLAG);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return true;
    if (stat.size === 0) return false;
    if (stat.size > CROSS_PROCESS_MAX_READ_BYTES) return true;
    raw = fs.readFileSync(fd, 'utf8');
  } catch (error) {
    if (isMissingJournalError(error)) return false;
    return true;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }

  const wsExact = new Set<string>();
  const wsAncestors = new Set<string>();
  for (const candidate of workspaceCandidates) {
    wsExact.add(hashNormalizedPath(candidate));
    for (const anc of ancestorPaths(candidate)) {
      wsAncestors.add(hashNormalizedPath(anc));
    }
  }

  const matchesWorkspace = (event: CrossProcessEvent): boolean =>
    event.a.some((hash) => wsExact.has(hash)) || event.e.some((hash) => wsAncestors.has(hash));

  const endedIds = new Set<string>();
  const activeStarts: CrossProcessStartEvent[] = [];
  let lineCount = 0;
  let earliestAppendMs: number | null = null;
  let hasCorruptLine = false;

  for (const line of raw.split('\n')) {
    if (!line) continue;
    lineCount += 1;
    const event = parseCrossProcessEvent(line);
    if (!event) {
      hasCorruptLine = true;
      continue;
    }
    const appendMs = event.t === 'e' ? event.end : event.at;
    if (earliestAppendMs === null || appendMs < earliestAppendMs) {
      earliestAppendMs = appendMs;
    }
    if (event.t === 'e') {
      endedIds.add(event.id);
      if (event.end >= sinceMs && event.start <= untilMs && matchesWorkspace(event)) {
        return true;
      }
    } else {
      activeStarts.push(event);
    }
  }

  for (const startEvent of activeStarts) {
    if (endedIds.has(startEvent.id)) continue;
    if (
      startEvent.at <= untilMs
      && untilMs - startEvent.at <= CROSS_PROCESS_ACTIVE_TTL_MS
      && matchesWorkspace(startEvent)
    ) {
      return true;
    }
  }

  if (hasCorruptLine) return true;
  if (lineCount >= CROSS_PROCESS_KEEP_LINES && (earliestAppendMs === null || earliestAppendMs > sinceMs)) {
    return true;
  }
  return false;
}

export function beginManualTeammateWrite(target: ManualTeammateWriteTarget, nowMs = Date.now()): () => void {
  const keys = bucketKeysForTarget(target);
  const pathKeys = pathKeysForTarget(target);
  const crossProcessDir = resolveCrossProcessDir(target);

  const entries: Array<{ bucket: WriteBucket; active: ActiveWrite }> = [];
  for (const key of keys) {
    const bucket = getOrCreateBucket(buckets, key);
    const active: ActiveWrite = { start: nowMs };
    bucket.active.add(active);
    entries.push({ bucket, active });
  }
  for (const key of pathKeys) {
    const bucket = getOrCreateBucket(pathBuckets, key);
    const active: ActiveWrite = { start: nowMs };
    bucket.active.add(active);
    entries.push({ bucket, active });
  }

  let crossProcessContext: { dir: string; id: string; e: string[]; a: string[] } | null = null;
  if (crossProcessDir && pathKeys.length > 0) {
    const exactHashes = new Set<string>();
    const ancestorHashes = new Set<string>();
    for (const p of pathKeys) {
      exactHashes.add(hashNormalizedPath(p));
      for (const anc of ancestorPaths(p)) {
        ancestorHashes.add(hashNormalizedPath(anc));
      }
    }
    const id = randomBytes(6).toString('hex');
    const e = [...exactHashes];
    const a = [...ancestorHashes];
    crossProcessContext = { dir: crossProcessDir, id, e, a };
    appendCrossProcessEvent(crossProcessDir, { t: 's', id, at: nowMs, e, a });
  }

  if (entries.length === 0 && !crossProcessContext) return () => {};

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
    evictIdleKeys(buckets, MAX_KEYS, end);
    evictIdleKeys(pathBuckets, MAX_PATH_KEYS, end);
    if (crossProcessContext) {
      appendCrossProcessEvent(crossProcessContext.dir, {
        t: 'e',
        id: crossProcessContext.id,
        start: nowMs,
        end,
        e: crossProcessContext.e,
        a: crossProcessContext.a,
      });
    }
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
  options?: ManualWriteOverlapOptions,
): boolean {
  const keys = bucketKeysForTarget({ botId, workspace });
  for (const key of keys) {
    const bucket = buckets.get(key);
    if (bucket && bucketOverlaps(bucket, sinceMs, untilMs)) {
      return true;
    }
  }

  const workspaceCandidates = canonicalPathCandidates(workspace);
  if (workspaceCandidates.length > 0 && pathBuckets.size > 0) {
    for (const [trackedPath, bucket] of pathBuckets) {
      if (workspaceCandidates.some((ws) => pathsOverlap(ws, trackedPath)) && bucketOverlaps(bucket, sinceMs, untilMs)) {
        return true;
      }
    }
  }

  const crossProcessDir = options?.crossProcessDir?.trim()
    ? path.resolve(options.crossProcessDir.trim())
    : getUserDataDirSafe();
  if (crossProcessDir && workspaceCandidates.length > 0) {
    if (hasCrossProcessWriteOverlap(crossProcessDir, workspaceCandidates, sinceMs, untilMs)) {
      return true;
    }
  }

  return false;
}

export function clearManualTeammateWriteActivityForTests(): void {
  buckets.clear();
  pathBuckets.clear();
}
