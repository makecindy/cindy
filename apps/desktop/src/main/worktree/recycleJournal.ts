import { createHash, randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { getUserDataDir, getAppDataDir } from '../userDataPath.js';

import { physicalWorktreeKey, worktreeResourceId } from './resourceLock';
import type { WorktreeRecyclePolicy } from './recyclePolicy';
import type { WorktreeMeta } from './types';
import type { WorktreeRecoveryArchive } from './recoveryArchiveIO';
import { createLogger } from '../logger';
import { notifyWorktreeRecycleRecordChanged } from './recycleEvents';

const log = createLogger('worktreeRecycleJournal');

/** Durable deletion intent and recovery evidence, independent of the active task ledger. */
export interface WorktreeRecycleRecord {
  version: 1;
  id: string;
  generation: string;
  meta: WorktreeMeta;
  requestedAt: string;
  phase: 'pending' | 'snapshotted' | 'removing' | 'removed' | 'restoring' | 'restored';
  attempts: number;
  nextAttemptAt: number;
  reason?: string;
  retryPolicy?: WorktreeRecyclePolicy;
  /** null is a durable marker that recovery has reserved a previously absent directory. */
  directoryIdentity?: string | null;
  /** Release only this verified snapshot after removal succeeds. */
  discardRecovery?: true;
  /**
   * Frozen unmerged-index baseline when the user explicitly opted to discard uncommitted
   * changes in a conflicted worktree. Never treated as restorable recovery evidence.
   */
  discardUnmerged?: { head: string; headRef?: string | null; indexHash: string; tree: string };
  /** Keeps a failed Git ref deletion eligible for the startup sweep, without exposing recovery. */
  discardedSnapshot?: Pick<NonNullable<WorktreeRecycleRecord['snapshot']>, 'ref' | 'commit'>;
  /** `untracked` marks a tree that also holds new non-ignored files; older snapshots relied on `archive`. */
  snapshot?: {
    head: string;
    headRef?: string | null;
    tree: string;
    indexTree: string;
    conflictTree?: string;
    commit: string;
    ref: string;
    indexHash: string;
    untracked?: true;
  };
  restoredGeneration?: string;
  /** Temporary checkout used to repair a partially removed worktree. */
  restoreCheckoutPath?: string;
  /** Fresh Multibox snapshot checkout still needs its original HEAD/index reattached. */
  multiboxRestore?: true;
  /** Written only by older clients; still honoured when restoring their records. */
  archive?: WorktreeRecoveryArchive;
  /** The one fresh retry budget for a request an older client paused over its archive. */
  legacyArchiveRetry?: true;
  /**
   * The one fresh retry budget for a request paused before its snapshot, when Git listings of a
   * very large repository (~1M files) still exceeded the default output ceiling.
   */
  largeListingRetry?: true;
  /**
   * The one fresh retry budget for a request paused as `directory-replaced` after a volume
   * remount/reboot changed only `stat.dev` while inode and birthtime still identify the directory.
   */
  deviceIdDriftRetry?: true;
  /**
   * The one fresh retry budget for a pre-snapshot `recycle-failed` pause in a sparse-checkout
   * repository or a repository declaring Git submodules (uninitialized submodules now recycle;
   * initialized ones reclassify cleanly as `submodule-unsupported`).
   */
  sparseOrSubmoduleRetry?: true;
  /**
   * The one fresh retry budget for a removing request paused by `ENOTEMPTY` when an older client
   * ran fallback `fs.rm` through Electron's ASAR-patched `node:fs/promises`.
   */
  asarRmRetry?: true;
  /**
   * The one fresh retry budget for a historical `unmerged-conflict` pause created before
   * recovery snapshots preserved unresolved merge/rebase/cherry-pick conflict state natively.
   */
  conflictSnapshotRetry?: true;
  /**
   * The one fresh retry budget for a pause created before recycling finished directories that a
   * temporary-folder purge had emptied down to bare folders (the missing `.git` paused them).
   */
  emptiedTreeRetry?: true;
  /** When deletion was first allowed to start; files written since stop a resumed removal. */
  removingSince?: number;
  /** Ignored and nested paths a snapshot left out, captured when removal began. */
  removalDiscardable?: string[];
}

export function recycleJournalRoot(): string {
  return path.join(getUserDataDir(), 'worktree-recycle');
}

function sharedJournalLocationsRoot(): string {
  return path.join(getAppDataDir(), 'Cindy', 'shared-worktree-recycle-journals');
}

/** Keep publishing locators for older clients that may still borrow across profiles. */
async function publishJournalLocation(root: string): Promise<void> {
  const directory = sharedJournalLocationsRoot();
  const id = createHash('sha256').update(root).digest('hex');
  await fs.mkdir(directory, { recursive: true });
  await writeRecordFile(path.join(directory, `${id}.json`), { version: 1, root });
}

export function worktreeGeneration(meta: WorktreeMeta): string {
  return meta.generation ?? `${meta.sessionId}:${meta.createdAt}`;
}

/**
 * An existing journal could not be parsed or validated. The phase, when available,
 * is unvalidated and must not be used to authorize a journal mutation.
 */
export class InvalidRecycleRecordError extends Error {
  constructor(readonly phase?: string) {
    super('invalid worktree recycle record');
    this.name = 'InvalidRecycleRecordError';
  }
}

function isGitObjectId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

function hasRestoredHeadPin(record: WorktreeRecycleRecord): boolean {
  const { discardedSnapshot, snapshot } = record;
  if (!discardedSnapshot || !snapshot || !isGitObjectId(snapshot.head)
    || !isGitObjectId(discardedSnapshot.commit) || discardedSnapshot.commit.length !== snapshot.head.length
    || typeof discardedSnapshot.ref !== 'string') return false;
  const prefix = `refs/cindy/worktree-recovery/${record.id}/`;
  return discardedSnapshot.ref.startsWith(prefix)
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(discardedSnapshot.ref.slice(prefix.length))
    && snapshot.ref === `${discardedSnapshot.ref}-head` && snapshot.commit === snapshot.head;
}

function parseRecord(raw: string, id: string): WorktreeRecycleRecord {
  let record: WorktreeRecycleRecord;
  try {
    record = JSON.parse(raw) as WorktreeRecycleRecord;
  } catch {
    throw new InvalidRecycleRecordError();
  }
  if (!record || record.version !== 1 || record.id !== id || !record.meta
    || typeof record.generation !== 'string' || !record.generation
    || typeof record.meta.sessionId !== 'string' || !record.meta.sessionId
    || typeof record.meta.path !== 'string' || !path.isAbsolute(record.meta.path)
    || typeof record.meta.baseRepo !== 'string' || !path.isAbsolute(record.meta.baseRepo)
    || (record.restoreCheckoutPath !== undefined
      && (typeof record.restoreCheckoutPath !== 'string' || !path.isAbsolute(record.restoreCheckoutPath)))
    || (record.discardRecovery !== undefined && record.discardRecovery !== true)
    || (record.discardUnmerged !== undefined && (
      !record.discardUnmerged
      || typeof record.discardUnmerged.head !== 'string' || !record.discardUnmerged.head
      || (record.discardUnmerged.headRef !== undefined && record.discardUnmerged.headRef !== null
        && (typeof record.discardUnmerged.headRef !== 'string' || !record.discardUnmerged.headRef.startsWith('refs/heads/')))
      || typeof record.discardUnmerged.indexHash !== 'string' || !record.discardUnmerged.indexHash
      || typeof record.discardUnmerged.tree !== 'string' || !record.discardUnmerged.tree))
    || (record.deviceIdDriftRetry !== undefined && record.deviceIdDriftRetry !== true)
    || (record.sparseOrSubmoduleRetry !== undefined && record.sparseOrSubmoduleRetry !== true)
    || (record.asarRmRetry !== undefined && record.asarRmRetry !== true)
    || (record.conflictSnapshotRetry !== undefined && record.conflictSnapshotRetry !== true)
    || (record.emptiedTreeRetry !== undefined && record.emptiedTreeRetry !== true)
    || (record.snapshot?.conflictTree !== undefined
      && !isGitObjectId(record.snapshot.conflictTree))
    || (record.discardedSnapshot !== undefined && (
      // Restore carries the old ref forward for deferred cleanup alongside the recoverable HEAD pin.
      !record.discardedSnapshot || (record.phase !== 'removed' && !(
        (record.phase === 'restoring' || record.phase === 'restored')
        && typeof record.restoredGeneration === 'string' && record.restoredGeneration.length > 0
        && hasRestoredHeadPin(record)))
      || typeof record.discardedSnapshot.ref !== 'string'
      || typeof record.discardedSnapshot.commit !== 'string'))
    || (record.multiboxRestore !== undefined && record.multiboxRestore !== true)
    || typeof record.requestedAt !== 'string' || !Number.isFinite(Date.parse(record.requestedAt))
    || !Number.isInteger(record.attempts) || record.attempts < 0
    || (record.retryPolicy !== undefined && (!record.retryPolicy
      || !['retrying', 'waiting', 'paused', 'kept'].includes(record.retryPolicy.state)
      || !Number.isInteger(record.retryPolicy.failures) || record.retryPolicy.failures < 0
      || !Number.isFinite(record.retryPolicy.failedWorkMs) || record.retryPolicy.failedWorkMs < 0))
    || !Number.isFinite(record.nextAttemptAt)
    || !['pending', 'snapshotted', 'removing', 'removed', 'restoring', 'restored'].includes(record.phase)) {
    const phase = (record as { phase?: unknown } | null)?.phase;
    throw new InvalidRecycleRecordError(typeof phase === 'string' ? phase : undefined);
  }
  return record;
}

export async function readRecycleRecordById(id: string): Promise<WorktreeRecycleRecord | null> {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  try {
    return parseRecord(await fs.readFile(path.join(recycleJournalRoot(), `${id}.json`), 'utf8'), id);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readRecycleRecord(value: string, sessionId?: string): Promise<WorktreeRecycleRecord | null> {
  const id = worktreeResourceId(await physicalWorktreeKey(value));
  try {
    const record = parseRecord(await fs.readFile(path.join(recycleJournalRoot(), `${id}.json`), 'utf8'), id);
    if (!sessionId || record.meta.sessionId === sessionId) return record;
    const history = path.join(recycleJournalRoot(), 'history');
    let names: string[];
    try { names = await fs.readdir(history); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const matches: WorktreeRecycleRecord[] = [];
    for (const name of names.filter((name) => name.startsWith(`${id}-`) && name.endsWith('.json'))) {
      const candidate = parseRecord(await fs.readFile(path.join(history, name), 'utf8'), id);
      if (candidate.meta.sessionId === sessionId) matches.push(candidate);
    }
    return matches.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))[0] ?? null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Caller holds the physical resource lock. Atomic per-resource files cannot lose another resource's update. */
export async function writeRecycleRecord(record: WorktreeRecycleRecord): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(record.id)) throw new Error('invalid worktree resource id');
  const root = recycleJournalRoot();
  await fs.mkdir(root, { recursive: true });
  // Must be discoverable before committing an intent that permits destructive I/O.
  await publishJournalLocation(root);
  const removedSnapshot = record.snapshot ?? record.discardedSnapshot;
  if (removedSnapshot && record.phase === 'removed') {
    const history = path.join(root, 'history');
    await fs.mkdir(history, { recursive: true });
    const key = createHash('sha256').update(`${record.generation}:${record.requestedAt}:${removedSnapshot.commit}`).digest('hex');
    await writeRecordFile(path.join(history, `${record.id}-${key}.json`), record);
  }
  await writeRecordFile(path.join(root, `${record.id}.json`), record);
  notifyWorktreeRecycleRecordChanged(record.id);
}

/** Watch atomic journal replacements, not archive bytes, temporary files or history. */
export async function watchRecycleJournal(onChange: () => void, onError: (error: unknown) => void): Promise<() => void> {
  const root = recycleJournalRoot();
  await fs.mkdir(root, { recursive: true });
  // Expose pre-upgrade requests too, even when their retry deadline is in the future.
  await publishJournalLocation(root);
  const watcher = watch(root, { persistent: false }, (_event, filename) => {
    if (filename === null || /^[a-f0-9]{64}\.json$/.test(filename.toString())) onChange();
  });
  watcher.on('error', onError);
  return () => watcher.close();
}

async function writeRecordFile(target: string, record: WorktreeRecycleRecord | { version: 1; root: string }): Promise<void> {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(record));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, target);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

export async function newRecycleRecord(meta: WorktreeMeta): Promise<WorktreeRecycleRecord> {
  return {
    version: 1, id: worktreeResourceId(await physicalWorktreeKey(meta.path)),
    generation: worktreeGeneration(meta), meta, requestedAt: new Date().toISOString(),
    phase: 'pending', attempts: 0, nextAttemptAt: 0,
  };
}

const archiveNamePattern = /^[a-f0-9-]+\.tar\.gz\.enc$/;
/** Older clients may still be writing an archive in a shared profile; their writes finish well within this. */
const ORPHAN_ARCHIVE_MIN_AGE_MS = 2 * 60 * 60_000;

export async function listPresentRecoveryArchives(): Promise<ReadonlySet<string>> {
  let names: string[];
  try {
    names = await fs.readdir(recycleJournalRoot());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw error;
  }
  return new Set(names.filter((name) => archiveNamePattern.test(name)));
}

/**
 * Delete a named legacy recovery archive once startup reconciliation proves every referencing
 * record was restored or belongs exclusively to deleted tasks across all known databases.
 */
export async function removeObsoleteRecoveryArchive(fileName: string): Promise<boolean> {
  if (!archiveNamePattern.test(fileName)) return false;
  const target = path.join(recycleJournalRoot(), fileName);
  try {
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    await fs.rm(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Delete recovery archives no record points to. Older clients left one per interrupted attempt;
 * its key lived only in the unsaved record, so nothing can ever decrypt it. Any unreadable
 * record skips the sweep, since it might reference an archive.
 */
export async function pruneUnreferencedRecoveryArchives(now = Date.now()): Promise<number> {
  const root = recycleJournalRoot();
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const archives = names.filter((name) => archiveNamePattern.test(name));
  if (archives.length === 0) return 0;
  const records = await listRecycleRecordsWithHistory();
  if (!records) return 0;
  const referenced = new Set<string>();
  for (const record of records) if (record.archive?.file) referenced.add(record.archive.file);
  let removed = 0;
  for (const name of archives) {
    if (referenced.has(name)) continue;
    const file = path.join(root, name);
    try {
      if (now - (await fs.stat(file)).mtimeMs < ORPHAN_ARCHIVE_MIN_AGE_MS) continue;
      await fs.rm(file, { force: true });
      removed++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

/**
 * Current and history records, or null when any of them cannot be read: an unreadable record
 * might still need the evidence a sweep would otherwise discard.
 */
export async function listRecycleRecordsWithHistory(): Promise<WorktreeRecycleRecord[] | null> {
  const root = recycleJournalRoot();
  const files: Array<{ file: string; id: string }> = [];
  let scanned = 0;
  for (const [directory, pattern] of [[root, /^[a-f0-9]{64}\.json$/], [path.join(root, 'history'), /^[a-f0-9]{64}-[a-f0-9]{64}\.json$/]] as const) {
    let names: string[];
    try { names = await fs.readdir(directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names) {
      if (++scanned % 128 === 0) await setImmediate();
      if (pattern.test(name)) files.push({ file: path.join(directory, name), id: name.slice(0, 64) });
    }
  }
  const records: WorktreeRecycleRecord[] = [];
  for (const { file, id } of files) {
    try { records.push(parseRecord(await fs.readFile(file, 'utf8'), id)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      log.warn('worktree recycle sweep skipped: unreadable record', { resourceId: id });
      return null;
    }
  }
  return records;
}

/** Fail closed for a malformed file; callers report the failure without discarding evidence. */
export async function listRecycleRecords(): Promise<WorktreeRecycleRecord[]> {
  let names: string[];
  try {
    names = await fs.readdir(recycleJournalRoot());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: WorktreeRecycleRecord[] = [];
  for (const name of names.filter((value) => /^[a-f0-9]{64}\.json$/.test(value))) {
    try {
      records.push(parseRecord(await fs.readFile(path.join(recycleJournalRoot(), name), 'utf8'), name.slice(0, -5)));
    } catch {
      log.warn('invalid worktree recycle request preserved', { resourceId: name.slice(0, -5) });
    }
  }
  return records;
}
