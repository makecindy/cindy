import { app } from 'electron';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';

import { createLogger } from '../logger';
import { withCrossProcessLock } from './crossProcessLock';
import {
  bumpClearedCounter,
  cacheLockPath,
  clearPendingMark,
  listClearCounterKeys,
  listPendingClearScopes,
  CLEARED_ACCOUNT,
} from './mirrorCacheBarrier';

const log = createLogger('device-link:mirror-cache-purge');

const QUEUE_FILE = 'device-link-mirror-cache-purge.json';
const MIRROR_CACHE_DIR_NAME = 'device-link-mirror-cache';
const MAX_ENTRIES = 32;
const MAX_PATHS_PER_ENTRY = 200;

interface PurgeEntry {
  root: string;
  paths?: string[];
  barriers?: string[];
  tombstones?: string[];
  since: number;
  attempts: number;
}

interface StoredQueue {
  version: 1;
  entries: PurgeEntry[];
}

const memoryQueue = new Map<string, PurgeEntry>();

let queueLock: Promise<unknown> = Promise.resolve();

function withQueueLock<T>(task: (held: boolean) => Promise<T>): Promise<T> {
  const guarded = (): Promise<T> => withFileLock(task);
  const next = queueLock.then(guarded, guarded);
  queueLock = next.catch(() => undefined);
  return next;
}

const QUEUE_PENDING_DIR = `${QUEUE_FILE}.pending`;

const QUEUE_LOCK_FILE = `${QUEUE_FILE}.lock`;

async function withFileLock<T>(task: (held: boolean) => Promise<T>): Promise<T> {
  return withCrossProcessLock(
    path.join(app.getPath('userData'), QUEUE_LOCK_FILE),
    { label: 'purge-queue' },
    (status) => task(status.held),
  );
}

function queueFilePath(): string {
  return path.join(app.getPath('userData'), QUEUE_FILE);
}

function ownersRoot(): string {
  return path.join(app.getPath('userData'), 'owners');
}

function entryKey(entry: PurgeEntry): string {
  return `${path.resolve(entry.root)}|${[...(entry.paths ?? [])].sort().join('')}`;
}

export function isPurgableRoot(root: string, ownersRootPath: string): boolean {
  if (!root || typeof root !== 'string') return false;
  const resolved = path.resolve(root);
  const base = path.resolve(ownersRootPath);
  const rel = path.relative(base, resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  return parts.length === 2 && parts[1] === MIRROR_CACHE_DIR_NAME;
}

const MAX_BARRIERS_PER_ENTRY = 16;
const BARRIER_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/;

function safeBarrierKeys(keys: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const key of keys ?? []) {
    if (typeof key !== 'string' || !BARRIER_KEY_RE.test(key)) continue;
    if (!out.includes(key)) out.push(key);
    if (out.length >= MAX_BARRIERS_PER_ENTRY) break;
  }
  return out;
}

function isPurgablePath(target: string, root: string): boolean {
  if (!target || typeof target !== 'string') return false;
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function classifyPurgePaths(
  root: string,
  paths: readonly string[] | undefined,
): { wholeRoot: boolean; paths: string[] } {
  const resolvedRoot = path.resolve(root);
  let wholeRoot = false;
  const safe: string[] = [];
  for (const target of paths ?? []) {
    if (!target || typeof target !== 'string') continue;
    if (path.resolve(target) === resolvedRoot) {
      wholeRoot = true;
      continue;
    }
    if (isPurgablePath(target, root)) safe.push(target);
  }
  return { wholeRoot, paths: safe };
}

async function readPersistedQueue(): Promise<PurgeEntry[]> {
  const fromMain = await readQueueFile(queueFilePath());
  const main = fromMain ?? (await readQueueFile(`${queueFilePath()}.bak`)) ?? [];
  const pending = (await readPendingEntries()).items;
  if (pending.length === 0) return main;
  const merged = new Map<string, PurgeEntry>();
  for (const entry of [...main, ...pending.map((p) => p.entry)]) merged.set(entryKey(entry), entry);
  return compactEntries([...merged.values()]);
}

function pendingDirPath(): string {
  return path.join(app.getPath('userData'), QUEUE_PENDING_DIR);
}

async function readPendingEntries(): Promise<{
  items: Array<{ file: string; entry: PurgeEntry }>;
  unreadable: boolean;
}> {
  let names: string[];
  try {
    names = (await fsp.readdir(pendingDirPath(), { withFileTypes: true }))
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const absent = code === 'ENOENT' || code === 'ENOTDIR';
    return { items: [], unreadable: !absent };
  }
  const out: Array<{ file: string; entry: PurgeEntry }> = [];
  let unreadable = false;
  for (const name of names) {
    const file = path.join(pendingDirPath(), name);
    const parsed = await readQueueFile(file);
    if (parsed === null) {
      unreadable = true;
      continue;
    }
    for (const entry of parsed) out.push({ file, entry });
  }
  return { items: out, unreadable };
}

async function appendPendingEntry(entry: PurgeEntry): Promise<void> {
  const dir = pendingDirPath();
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(
    dir,
    `${digestOfKey(entryKey(entry))}-${randomBytes(6).toString('hex')}.json`,
  );
  const payload: StoredQueue = { version: 1, entries: [entry] };
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8');
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

function digestOfKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

async function readQueueFile(file: string): Promise<PurgeEntry[] | null> {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const entries =
      parsed && typeof parsed === 'object' && Array.isArray((parsed as StoredQueue).entries)
        ? (parsed as StoredQueue).entries
        : [];
    return compactEntries(
      entries
        .filter((entry): entry is PurgeEntry => !!entry && typeof entry.root === 'string')
        .map((entry) => {
          const paths = Array.isArray(entry.paths)
            ? entry.paths.filter((p): p is string => typeof p === 'string')
            : undefined;
          return {
            root: entry.root,
            barriers: safeBarrierKeys(Array.isArray(entry.barriers) ? entry.barriers : undefined),
            tombstones: safeBarrierKeys(
              Array.isArray(entry.tombstones) ? entry.tombstones : undefined,
            ),
            paths: paths && paths.length > MAX_PATHS_PER_ENTRY ? undefined : paths,
            since: typeof entry.since === 'number' ? entry.since : Date.now(),
            attempts: typeof entry.attempts === 'number' ? entry.attempts : 0,
          };
        }),
    );
  } catch {
    return null;
  }
}

async function readQueue(): Promise<PurgeEntry[]> {
  const merged = new Map<string, PurgeEntry>();
  for (const entry of await readPersistedQueue()) merged.set(entryKey(entry), entry);
  for (const [key, entry] of memoryQueue) merged.set(key, entry);
  return compactEntries([...merged.values()]);
}

function compactEntries(entries: readonly PurgeEntry[]): PurgeEntry[] {
  if (entries.length <= MAX_ENTRIES) return [...entries];
  const byRoot = new Map<string, PurgeEntry>();
  for (const entry of entries) {
    const key = path.resolve(entry.root);
    const existing = byRoot.get(key);
    const barriers = safeBarrierKeys([...(existing?.barriers ?? []), ...(entry.barriers ?? [])]);
    const tombstones = safeBarrierKeys([
      ...(existing?.tombstones ?? []),
      ...(entry.tombstones ?? []),
    ]);
    byRoot.set(key, {
      root: entry.root,
      paths: undefined,
      ...(barriers.length > 0 ? { barriers } : {}),
      ...(tombstones.length > 0 ? { tombstones } : {}),
      since: existing ? Math.min(existing.since, entry.since) : entry.since,
      attempts: Math.max(existing?.attempts ?? 0, entry.attempts),
    });
  }
  const collapsed = [...byRoot.values()];
  log.warn(
    `mirror cache purge queue overflow (${entries.length} entries); collapsed to ${collapsed.length} root-level entr(ies)`,
  );
  return collapsed.sort((a, b) => a.since - b.since);
}

async function writeQueue(entries: readonly PurgeEntry[]): Promise<void> {
  const file = queueFilePath();
  if (entries.length === 0) {
    for (const target of [file, `${file}.bak`]) {
      try {
        await fsp.rm(target, { force: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        throw err;
      }
    }
    return;
  }
  const compacted = compactEntries(entries);
  const overflow = compacted.slice(MAX_ENTRIES);
  for (const entry of overflow) {
    try {
      await appendPendingEntry(entry);
    } catch (err) {
      log.error('failed to spill overflow purge entry to pending dir', err);
      throw err;
    }
  }
  const payload: StoredQueue = { version: 1, entries: compacted.slice(0, MAX_ENTRIES) };
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8');
    await commitQueueFile(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

async function commitQueueFile(tmp: string, file: string): Promise<void> {
  try {
    await fsp.rename(tmp, file);
    await fsp.rm(`${file}.bak`, { force: true }).catch(() => undefined);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY' && code !== 'EEXIST') throw err;
  }
  const bak = `${file}.bak`;
  await fsp.rm(bak, { force: true }).catch(() => undefined);
  await fsp.rename(file, bak).catch(() => undefined);
  try {
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rename(bak, file).catch(() => undefined);
    throw err;
  }
  await fsp.rm(bak, { force: true }).catch(() => undefined);
}

export async function enqueuePurge(
  root: string,
  paths?: readonly string[],
  barriers?: readonly string[],
  tombstones?: readonly string[],
): Promise<void> {
  return withQueueLock((held) => enqueuePurgeLocked(root, paths, barriers, tombstones, held));
}

async function enqueuePurgeLocked(
  root: string,
  paths?: readonly string[],
  barriers?: readonly string[],
  tombstones?: readonly string[],
  lockHeld = true,
): Promise<void> {
  const base = ownersRoot();
  if (!isPurgableRoot(root, base)) {
    log.warn(`refusing to enqueue purge outside owners dir: ${root}`);
    return;
  }
  const classified = classifyPurgePaths(root, paths);
  const safePaths = classified.wholeRoot ? [] : classified.paths;
  if (!classified.wholeRoot && (paths?.length ?? 0) > 0 && safePaths.length === 0) {
    log.warn(`refusing to enqueue purge paths outside root: ${root}`);
    return;
  }
  const chunks: Array<string[] | undefined> =
    safePaths.length === 0
      ? [undefined]
      : Array.from({ length: Math.ceil(safePaths.length / MAX_PATHS_PER_ENTRY) }, (_, i) =>
          safePaths.slice(i * MAX_PATHS_PER_ENTRY, (i + 1) * MAX_PATHS_PER_ENTRY),
        );

  let persistError: unknown = null;
  for (const chunk of chunks) {
    const entry: PurgeEntry = {
      root,
      paths: chunk,
      barriers: safeBarrierKeys(barriers),
      tombstones: safeBarrierKeys(tombstones),
      since: Date.now(),
      attempts: 1,
    };
    if (entry.barriers?.length === 0) delete entry.barriers;
    if (entry.tombstones?.length === 0) delete entry.tombstones;
    const key = entryKey(entry);
    const existing = (await readQueue()).find((candidate) => entryKey(candidate) === key);
    if (existing) {
      entry.since = existing.since;
      entry.attempts = existing.attempts + 1;
      const merged = safeBarrierKeys([...(existing.barriers ?? []), ...(entry.barriers ?? [])]);
      if (merged.length > 0) entry.barriers = merged;
      const marks = safeBarrierKeys([...(existing.tombstones ?? []), ...(entry.tombstones ?? [])]);
      if (marks.length > 0) entry.tombstones = marks;
    }
    memoryQueue.set(key, entry);
    try {
      if (lockHeld) {
        const entries = (await readQueue()).filter((candidate) => entryKey(candidate) !== key);
        entries.push(entry);
        await writeQueue(entries);
      } else {
        await appendPendingEntry(entry);
      }
    } catch (err) {
      persistError = persistError ?? err;
    }
  }
  if (persistError) {
    log.error('failed to persist mirror cache purge queue (kept in memory only)', persistError);
    throw persistError;
  }
}

export async function hasPendingPurgeRecords(): Promise<boolean> {
  if (memoryQueue.size > 0) return true;
  for (const file of [queueFilePath(), `${queueFilePath()}.bak`]) {
    try {
      await fsp.stat(file);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return true;
    }
  }
  const pending = await readPendingEntries();
  return pending.unreadable || pending.items.length > 0;
}

export async function drainPurgeQueue(): Promise<{ purged: number; pending: number }> {
  return withQueueLock(drainPurgeQueueLocked);
}

async function drainPurgeQueueLocked(
  lockHeld = true,
): Promise<{ purged: number; pending: number }> {
  const pendingRead = lockHeld ? await readPendingEntries() : { items: [], unreadable: false };
  const pendingFiles = pendingRead.items;
  const entries = await readQueue();
  if (entries.length === 0) return { purged: 0, pending: 0 };
  const base = ownersRoot();
  const keep: PurgeEntry[] = [];
  const purgedKeys = new Set<string>();
  const purgedRoots = new Set<string>();
  let purged = 0;
  for (const entry of entries) {
    const key = entryKey(entry);
    if (!isPurgableRoot(entry.root, base)) {
      log.warn(`dropping purge entry outside owners dir: ${entry.root}`);
      memoryQueue.delete(key);
      purgedKeys.add(key);
      continue;
    }
    const classified = classifyPurgePaths(entry.root, entry.paths);
    const targets = classified.paths;
    try {
      const purgeWholeRoot = classified.wholeRoot || !(entry.paths && entry.paths.length > 0);
      const barrierKeys = safeBarrierKeys(entry.barriers);
      const keysToBump = purgeWholeRoot
        ? [
            ...new Set([
              ...(await listClearCounterKeys(entry.root)),
              CLEARED_ACCOUNT,
              ...barrierKeys,
            ]),
          ]
        : barrierKeys.length > 0
          ? barrierKeys
          : [CLEARED_ACCOUNT];
      const lockFile = cacheLockPath(entry.root);
      await fsp.mkdir(path.dirname(lockFile), { recursive: true }).catch(() => undefined);
      await withCrossProcessLock(lockFile, { label: 'mirror-cache' }, async (status) => {
        if (!status.held) {
          log.warn(`purging ${entry.root} without the mirror-cache lock; relying on barriers`);
        }
        for (const key of keysToBump) await bumpClearedCounter(entry.root, key);
        if (!purgeWholeRoot) {
          const stuck: string[] = [];
          for (const target of targets) {
            try {
              await fsp.rm(target, { recursive: true, force: true });
            } catch {
              stuck.push(target);
            }
          }
          if (stuck.length > 0) throw new Error(`${stuck.length} path(s) still undeletable`);
        } else {
          await fsp.rm(entry.root, { recursive: true, force: true });
        }
        for (const key of keysToBump) await bumpClearedCounter(entry.root, key);
        const scopes = purgeWholeRoot
          ? await listPendingClearScopes(entry.root)
          : safeBarrierKeys(entry.tombstones);
        for (const scope of scopes) await clearPendingMark(entry.root, scope);
      });
      purged += 1;
      purgedKeys.add(key);
      memoryQueue.delete(key);
      if (purgeWholeRoot) purgedRoots.add(path.resolve(entry.root));
      log.info(`purged leftover device-link mirror cache: ${entry.root}`);
    } catch (err) {
      const retried = { ...entry, attempts: entry.attempts + 1 };
      keep.push(retried);
      memoryQueue.set(key, retried);
      log.warn(`retry purge still failing (attempt ${retried.attempts}): ${entry.root}`, err);
    }
  }
  const merged = new Map<string, PurgeEntry>();
  for (const entry of await readQueue()) merged.set(entryKey(entry), entry);
  for (const entry of keep) merged.set(entryKey(entry), entry);
  for (const key of purgedKeys) merged.delete(key);
  if (purgedRoots.size > 0) {
    const kept = new Set(keep.map(entryKey));
    const subsumed = (key: string, entry: PurgeEntry) => !kept.has(key) && purgedRoots.has(path.resolve(entry.root));
    for (const [key, entry] of memoryQueue) if (subsumed(key, entry)) memoryQueue.delete(key);
    for (const [key, entry] of merged) if (subsumed(key, entry)) merged.delete(key);
  }
  if (!lockHeld) {
    log.warn('drained without cross-process lock; leaving queue bookkeeping to a later run');
    return { purged, pending: keep.length };
  }
  let persisted = true;
  await writeQueue([...merged.values()]).catch((err: unknown) => {
    persisted = false;
    log.error('failed to persist purge queue after drain (kept in memory only)', err);
  });
  if (persisted) {
    for (const { file } of pendingFiles) await fsp.rm(file, { force: true }).catch(() => undefined);
  }
  return { purged, pending: keep.length + (pendingRead.unreadable ? 1 : 0) };
}

export const __testing = {
  queueFileName: QUEUE_FILE,
  lockFileName: QUEUE_LOCK_FILE,
  pendingDirName: QUEUE_PENDING_DIR,
  maxEntries: MAX_ENTRIES,
  readQueue,
  compactEntries,
  resetMemoryQueue(): void {
    memoryQueue.clear();
  },
  memoryQueueSize(): number {
    return memoryQueue.size;
  },
};
