import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { resolveApprovedUserDataRoot } from '../utils/approvedUserDataRoot.js';
import { pinDirectory, replacePinnedSibling } from '../utils/pinnedDirectory';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { getUserDataDir, getAppDataDir } from '../userDataPath.js';

import { physicalWorktreeKey, withWorktreeResourceLocks, worktreeResourceId } from './resourceLock';
import { gitExec, GitExecError } from './gitExec';
import { recyclePolicy, type WorktreeRecyclePolicy } from './recyclePolicy';
import { formatDirectoryIdentity, isSameDirectoryIdentity } from './resourceSafety';
import type { WorktreeMeta } from './types';
import type { WorktreeRecoveryArchive } from './recoveryArchive';
import { createLogger } from '../logger';
import { watchPath } from '../pathWatch';
import { notifyWorktreeRecycleRecordChanged } from './recycleEvents';
import { InvalidRecycleRecordError, worktreeGeneration } from './recycleRecordCore';
import { isValidSparseWorktreeCheckoutProfile, type SparseWorktreeCheckoutProfile } from './sparseProfiles';
import {
  captureOwnerStamp,
  isStrictlyUnderNormalizedBase,
  normalizeOldRelocationPrefixes,
  rewriteRelocatedPath,
} from './worktreeStoreCore.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';

export { InvalidRecycleRecordError, worktreeGeneration } from './recycleRecordCore';

const log = createLogger('worktreeRecycleJournal');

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
  directoryIdentity?: string | null;
  discardRecovery?: true;
  discardUnmerged?: { head: string; headRef?: string | null; indexHash: string; tree: string };
  discardedSnapshot?: Pick<NonNullable<WorktreeRecycleRecord['snapshot']>, 'ref' | 'commit'>;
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
  restoreCheckoutPath?: string;
  multiboxRestore?: true;
  archive?: WorktreeRecoveryArchive;
  legacyArchiveRetry?: true;
  largeListingRetry?: true;
  deviceIdDriftRetry?: true;
  sparseOrSubmoduleRetry?: true;
  asarRmRetry?: true;
  conflictSnapshotRetry?: true;
  emptiedTreeRetry?: true;
  removingSince?: number;
  removalDiscardable?: string[];
  removalIgnored?: string[];
  standardPosixCheckoutPermissions?: true;
  losslessSparseProfile?: SparseWorktreeCheckoutProfile;
  losslessVerify?: {
    preserveBranch?: true;
    lfsTree?: string;
  };
}

export function recycleJournalRoot(): string {
  return path.join(getUserDataDir(), 'worktree-recycle');
}

function sharedJournalLocationsRoot(): string {
  return path.join(getAppDataDir(), 'Cindy', 'shared-worktree-recycle-journals');
}

async function publishJournalLocation(root: string, assertCurrent?: () => void): Promise<void> {
  const directory = sharedJournalLocationsRoot();
  const id = createHash('sha256').update(root).digest('hex');
  await withJournalDirectory(getAppDataDir(), directory, assertCurrent, (pinned, check) =>
    writeRecordFile(path.join(pinned, `${id}.json`), { version: 1, root }, check, Boolean(check)));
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

function isValidLosslessVerify(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'preserveBranch' && key !== 'lfsTree') return false;
  }
  if (record.lfsTree !== undefined) return record.preserveBranch === true && isGitObjectId(record.lfsTree);
  return record.preserveBranch === undefined || record.preserveBranch === true;
}

function hasValidLosslessSparseProfile(record: WorktreeRecycleRecord): boolean {
  const profile = record.losslessSparseProfile;
  return profile === undefined || (record.losslessVerify?.preserveBranch === true
    && isValidSparseWorktreeCheckoutProfile(profile) && profile.id === record.meta.sparseProfile);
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
    || (record.removalIgnored !== undefined && (
      !Array.isArray(record.removalIgnored) || record.removalIgnored.some(entry => typeof entry !== 'string' || !entry)
      || !Array.isArray(record.removalDiscardable) || record.removalDiscardable.length !== 0))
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
      !record.discardedSnapshot || (record.phase !== 'removed' && !(
        (record.phase === 'restoring' || record.phase === 'restored')
        && typeof record.restoredGeneration === 'string' && record.restoredGeneration.length > 0
        && hasRestoredHeadPin(record)))
      || typeof record.discardedSnapshot.ref !== 'string'
      || typeof record.discardedSnapshot.commit !== 'string'))
    || (record.multiboxRestore !== undefined && record.multiboxRestore !== true)
    || (record.standardPosixCheckoutPermissions !== undefined
      && (record.standardPosixCheckoutPermissions !== true || record.losslessVerify?.preserveBranch !== true || record.archive !== undefined))
    || !isValidLosslessVerify(record.losslessVerify)
    || !hasValidLosslessSparseProfile(record)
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
  return readRecycleRecordFrom(id, sessionId, {
    read: name => fs.readFile(path.join(recycleJournalRoot(), name), 'utf8'),
    history: () => fs.readdir(path.join(recycleJournalRoot(), 'history')),
  });
}

export async function readRecycleRecordFrom(
  id: string,
  sessionId: string | undefined,
  reads: { read(name: string): Promise<string>; history(current: WorktreeRecycleRecord): Promise<string[]> },
): Promise<WorktreeRecycleRecord | null> {
  try {
    const record = parseRecord(await reads.read(`${id}.json`), id);
    if (!sessionId || record.meta.sessionId === sessionId) return record;
    let names: string[];
    try { names = await reads.history(record); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const matches: WorktreeRecycleRecord[] = [];
    for (const name of names.filter((name) => name.startsWith(`${id}-`) && name.endsWith('.json'))) {
      const candidate = parseRecord(await reads.read(path.join('history', name)), id);
      if (candidate.meta.sessionId === sessionId) matches.push(candidate);
    }
    return matches.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt))[0] ?? null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function withJournalDirectory<T>(base: string, directory: string, admit: (() => void) | undefined,
  run: (directory: string, check?: () => void) => Promise<T>): Promise<T> {
  if (!admit) {
    await fs.mkdir(directory, { recursive: true });
    return run(directory);
  }
  const parts = path.relative(base, directory).split(path.sep).filter(Boolean);
  if (parts.includes('..') || path.isAbsolute(path.relative(base, directory))) throw new Error('Unexpected journal directory');
  const pins: ReturnType<typeof pinDirectory>[] = [];
  const names: string[] = [];
  admit();
  const initial = resolveApprovedUserDataRoot(base);
  if (initial.status === 'missing' || initial.status === 'invalidated') throw new Error('Recycle journal directory changed');
  const rootStat = () => {
    if (initial.status !== 'approved') return lstatSync(base, { bigint: true, throwIfNoEntry: false });
    const live = resolveApprovedUserDataRoot(base);
    if (live.status !== 'approved' || live.configuredPath !== initial.configuredPath
      || live.physicalPath !== initial.physicalPath || live.logicalStat.dev !== initial.logicalStat.dev
      || live.logicalStat.ino !== initial.logicalStat.ino) throw new Error('Recycle journal directory changed');
    return live.physicalStat;
  };
  const check = () => {
    admit();
    for (const [index, name] of names.entries()) {
      const stat = index === 0 ? rootStat() : lstatSync(name, { bigint: true, throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.ino !== pins[index].stat.ino || stat.dev !== pins[index].stat.dev)
        throw new Error('Recycle journal directory changed');
    }
  };
  try {
    let current = base;
    pins.push(pinDirectory(base, base));
    names.push(base);
    for (const part of parts) {
      check();
      const child = path.join(pins[pins.length - 1].path, part);
      if (!lstatSync(child, { bigint: true, throwIfNoEntry: false })) {
        try { mkdirSync(child, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      current = path.join(current, part);
      pins.push(pinDirectory(base, current));
      names.push(current);
    }
    check();
    return await run(pins[pins.length - 1].path, check);
  } finally {
    while (pins.length) pins.pop()!.close();
  }
}

export async function writeRecycleRecord(record: WorktreeRecycleRecord, root = recycleJournalRoot(), assertCurrent?: () => void, assertDeliveryCurrent?: () => void): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(record.id)) throw new Error('invalid worktree resource id');
  if (!isValidLosslessVerify(record.losslessVerify)) throw new Error('invalid worktree lossless verification manifest');
  if (!hasValidLosslessSparseProfile(record)) throw new Error('invalid worktree lossless sparse profile');
  assertCurrent?.();
  await withJournalDirectory(path.dirname(root), root, assertDeliveryCurrent && assertCurrent, async (pinned, check) => {
    const admit = check ?? assertCurrent;
    admit?.();
    await publishJournalLocation(root, admit);
    const removedSnapshot = record.snapshot ?? record.discardedSnapshot;
    if (removedSnapshot && record.phase === 'removed') {
      const key = createHash('sha256').update(`${record.generation}:${record.requestedAt}:${removedSnapshot.commit}`).digest('hex');
      await withJournalDirectory(root, path.join(root, 'history'), admit, (history, verify) =>
        writeRecordFile(path.join(history, `${record.id}-${key}.json`), record, verify, Boolean(verify)));
    }
    await writeRecordFile(path.join(pinned, `${record.id}.json`), record, admit, Boolean(check));
  });
  assertDeliveryCurrent?.();
  notifyWorktreeRecycleRecordChanged(record.id);
}

export async function rollBackUnstartedRemoval(
  root: string,
  removing: WorktreeRecycleRecord,
  previous: WorktreeRecycleRecord | null,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(removing.id) || removing.phase !== 'removing'
    || (previous && previous.id !== removing.id)) throw new Error('invalid worktree removal rollback');
  const target = path.join(root, removing.id + '.json');
  if (await fs.readFile(target, 'utf8') !== JSON.stringify(removing)) {
    throw new Error('worktree removal journal changed before rollback');
  }
  if (previous) await writeRecordFile(target, previous);
  else await fs.unlink(target);
  notifyWorktreeRecycleRecordChanged(removing.id);
}

export async function watchRecycleJournal(onChange: () => void, onError: (error: unknown) => void): Promise<() => void> {
  const root = recycleJournalRoot();
  await fs.mkdir(root, { recursive: true });
  await publishJournalLocation(root);
  const watcher = watchPath(root, { persistent: false }, (_event, filename) => {
    if (filename === null || /^[a-f0-9]{64}\.json$/.test(filename.toString())) onChange();
  });
  watcher.on('error', onError);
  return () => watcher.close();
}

async function writeRecordFile(target: string, record: WorktreeRecycleRecord | { version: 1; root: string }, assertCurrent?: () => void, pinned = false): Promise<void> {
  const temp = `${target}.${randomUUID()}.tmp`;
  let created: BigIntStats | undefined;
  const same = () => {
    const current = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
    return !!created && !!created.ino && current?.isFile() && current.dev === created.dev && current.ino === created.ino;
  };
  let published = false;
  assertCurrent?.();
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      if (assertCurrent) created = await handle.stat({ bigint: true });
      assertCurrent?.();
      await handle.writeFile(JSON.stringify(record));
      await handle.sync();
    } finally {
      await handle.close();
    }
    assertCurrent?.();
    if (created && !same()) throw new Error('Recycle temporary file changed');
    if (pinned && created) await replacePinnedSibling(temp, target, created.ino, true);
    else await fs.rename(temp, target);
    published = true;
  } finally {
    if (!published && created && same()) unlinkSync(temp);
    if (!published && !assertCurrent) await fs.rm(temp, { force: true });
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

export async function removeObsoleteRecoveryArchive(fileName: string): Promise<boolean> {
  if (!archiveNamePattern.test(fileName)) return false;
  const target = path.join(recycleJournalRoot(), fileName);
  try {
    const stat = await fs.lstat(target, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    await fs.rm(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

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
  const cutoffMs = now - ORPHAN_ARCHIVE_MIN_AGE_MS;
  const wholeMs = Math.floor(cutoffMs);
  const cutoffNs = BigInt(wholeMs) * 1_000_000n + BigInt(Math.floor((cutoffMs - wholeMs) * 1_000_000));
  let removed = 0;
  for (const name of archives) {
    if (referenced.has(name)) continue;
    const file = path.join(root, name);
    try {
      if ((await fs.stat(file, { bigint: true })).mtimeNs > cutoffNs) continue;
      await fs.rm(file, { force: true });
      removed++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return removed;
}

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

function isActiveRecycleRecord(record: WorktreeRecycleRecord): boolean {
  if (record.phase === 'removed' || record.phase === 'restored') return false;
  if (record.phase === 'removing' || record.phase === 'restoring') return true;
  if (record.meta.pendingCommit !== undefined) return false;
  const state = recyclePolicy(record).state;
  return state !== 'kept' && state !== 'paused';
}

async function gitRefExistsAtCommit(
  baseRepo: string,
  ref: string,
  expectedCommit: string,
): Promise<boolean> {
  try {
    const stat = await fs.stat(baseRepo, { bigint: true });
    if (!stat.isDirectory()) return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
  try {
    const { stdout } = await gitExec(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
      baseRepo,
    );
    return stdout.trim() === expectedCommit;
  } catch (error) {
    if (
      error instanceof GitExecError &&
      error.exitCode === 1 &&
      !error.timedOut &&
      !error.aborted &&
      error.stderr.trim() === ''
    ) {
      return false;
    }
    throw error;
  }
}

async function readNonSymlinkDirectoryIdentity(dirPath: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(dirPath, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    return formatDirectoryIdentity(stat);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

async function resolveRelocatableLockTargets(
  sourcePath: string,
  targetPath: string,
): Promise<string[] | null> {
  const targets = targetPath === sourcePath ? [sourcePath] : [sourcePath, targetPath];
  for (const candidate of targets) {
    try {
      await physicalWorktreeKey(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
      throw error;
    }
  }
  return targets;
}

async function computeKnownWorktreeResourceIds(
  knownWorktreePaths: readonly string[] | undefined,
): Promise<Set<string>> {
  const ids = new Set<string>();
  if (!knownWorktreePaths?.length) return ids;
  for (const wtPath of knownWorktreePaths) {
    if (!wtPath) continue;
    try {
      ids.add(worktreeResourceId(await physicalWorktreeKey(wtPath)));
    } catch {
    }
  }
  return ids;
}

export async function collectRelocatableRecycleLockPaths(
  oldPrefixes: readonly string[],
  nextBaseDir: string,
  options?: {
    owner?: DataOwnerPushStamp;
    root?: string;
  },
): Promise<string[]> {
  const nextNormalizedBase = normalizeWorkingDirForStorage(nextBaseDir);
  if (!nextNormalizedBase) return [];
  const dedupedPrefixes = normalizeOldRelocationPrefixes(oldPrefixes, nextNormalizedBase);
  if (dedupedPrefixes.length === 0) return [];

  const root = options?.root ?? recycleJournalRoot();
  const owner = options?.owner ?? captureOwnerStamp();
  const ownerId = owner.dataOwnerId;
  const directories: Array<{ dir: string; isHistory: boolean; pattern: RegExp }> = [
    { dir: root, isHistory: false, pattern: /^[a-f0-9]{64}\.json$/ },
    { dir: path.join(root, 'history'), isHistory: true, pattern: /^([a-f0-9]{64})-([a-f0-9]{64})\.json$/ },
  ];
  const paths = new Set<string>();
  for (const { dir, isHistory, pattern } of directories) {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names) {
      const match = pattern.exec(name);
      if (!match) continue;
      const oldId = isHistory ? match[1]! : name.slice(0, 64);
      let raw: string;
      try {
        raw = await fs.readFile(path.join(dir, name), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      let candidate: WorktreeRecycleRecord;
      try {
        candidate = parseRecord(raw, oldId);
      } catch {
        continue;
      }
      if (ownerId && candidate.meta.ownerStamp?.dataOwnerId && candidate.meta.ownerStamp.dataOwnerId !== ownerId) {
        continue;
      }
      const nextBaseRepo = rewriteRelocatedPath(candidate.meta.baseRepo, dedupedPrefixes, nextNormalizedBase);
      const nextPath = rewriteRelocatedPath(candidate.meta.path, dedupedPrefixes, nextNormalizedBase);
      const nextQuarantinePath =
        typeof candidate.meta.quarantinePath === 'string'
          ? rewriteRelocatedPath(candidate.meta.quarantinePath, dedupedPrefixes, nextNormalizedBase)
          : null;
      if (nextBaseRepo === null && nextPath === null && nextQuarantinePath === null) continue;
      paths.add(candidate.meta.path);
      if (nextPath) paths.add(nextPath);
    }
  }
  return [...paths];
}

function isSameRecycleMigration(existing: WorktreeRecycleRecord, source: WorktreeRecycleRecord): boolean {
  return (
    existing.meta.sessionId === source.meta.sessionId &&
    existing.generation === source.generation &&
    (existing.meta.ownerStamp?.dataOwnerId ?? null) === (source.meta.ownerStamp?.dataOwnerId ?? null)
  );
}

async function inspectDestinationRecycleRecord(
  targetFile: string,
  oldFile: string,
  newId: string,
  source: WorktreeRecycleRecord,
): Promise<'none' | 'same-migration'> {
  if (targetFile === oldFile) return 'none';
  let existingRaw: string | null = null;
  try {
    existingRaw = await fs.readFile(targetFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existingRaw === null) return 'none';
  let existing: WorktreeRecycleRecord;
  try {
    existing = parseRecord(existingRaw, newId);
  } catch {
    throw new Error('RETAINED_WORKTREE_JOURNAL_CONFLICT');
  }
  if (!isSameRecycleMigration(existing, source)) {
    throw new Error('RETAINED_WORKTREE_JOURNAL_CONFLICT');
  }
  return 'same-migration';
}

async function withLocksUnlessHeld<T>(
  lockTargets: readonly string[],
  isLockHeld: ((physicalKey: string) => boolean) | undefined,
  preResolvedKeys: ReadonlyMap<string, string> | undefined,
  task: () => Promise<T>,
): Promise<T> {
  if (isLockHeld && lockTargets.length > 0) {
    const resolved = await Promise.all(
      lockTargets.map(async (target) => preResolvedKeys?.get(target) ?? (await physicalWorktreeKey(target))),
    );
    if (resolved.every((key) => isLockHeld(key))) {
      return task();
    }
    return withWorktreeResourceLocks(resolved, () => task());
  }
  return withWorktreeResourceLocks(lockTargets, () => task());
}

export async function assertRecycleRecordsRelocatable(
  oldPrefixes: readonly string[],
  nextBaseDir: string,
  options?: {
    owner?: DataOwnerPushStamp;
    assertCurrent?: () => void;
    root?: string;
    knownWorktreePaths?: readonly string[];
    isLockHeld?: (physicalKey: string) => boolean;
    preResolvedKeys?: ReadonlyMap<string, string>;
  },
): Promise<{ verifiedDirectoryIdentities: ReadonlyMap<string, string> }> {
  const verifiedDirectoryIdentities = new Map<string, string>();
  const nextNormalizedBase = normalizeWorkingDirForStorage(nextBaseDir);
  if (!nextNormalizedBase) return { verifiedDirectoryIdentities };
  const dedupedPrefixes = normalizeOldRelocationPrefixes(oldPrefixes, nextNormalizedBase);
  if (dedupedPrefixes.length === 0) return { verifiedDirectoryIdentities };

  const root = options?.root ?? recycleJournalRoot();
  const assertCurrent = options?.assertCurrent;
  const owner = options?.owner ?? captureOwnerStamp();
  const ownerId = owner.dataOwnerId;
  const affectedOldIds = await computeKnownWorktreeResourceIds(options?.knownWorktreePaths);

  const directories: Array<{ dir: string; isHistory: boolean; pattern: RegExp }> = [
    { dir: root, isHistory: false, pattern: /^[a-f0-9]{64}\.json$/ },
    { dir: path.join(root, 'history'), isHistory: true, pattern: /^([a-f0-9]{64})-([a-f0-9]{64})\.json$/ },
  ];

  for (const { dir, isHistory, pattern } of directories) {
    assertCurrent?.();
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names) {
      const match = pattern.exec(name);
      if (!match) continue;
      const oldId = isHistory ? match[1]! : name.slice(0, 64);
      const historySuffix = isHistory ? match[2]! : null;
      const oldFile = path.join(dir, name);
      assertCurrent?.();
      let raw: string;
      try {
        raw = await fs.readFile(oldFile, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      let candidate: WorktreeRecycleRecord;
      try {
        candidate = parseRecord(raw, oldId);
      } catch (parseError) {
        if (!isHistory && affectedOldIds.has(oldId)) throw parseError;
        continue;
      }
      if (ownerId && candidate.meta.ownerStamp?.dataOwnerId && candidate.meta.ownerStamp.dataOwnerId !== ownerId) {
        continue;
      }
      const nextBaseRepo = rewriteRelocatedPath(candidate.meta.baseRepo, dedupedPrefixes, nextNormalizedBase);
      const nextPath = rewriteRelocatedPath(candidate.meta.path, dedupedPrefixes, nextNormalizedBase);
      const nextQuarantinePath =
        typeof candidate.meta.quarantinePath === 'string'
          ? rewriteRelocatedPath(candidate.meta.quarantinePath, dedupedPrefixes, nextNormalizedBase)
          : null;
      if (nextBaseRepo === null && nextPath === null && nextQuarantinePath === null) continue;

      const targetPath = nextPath ?? candidate.meta.path;
      const lockTargets = await resolveRelocatableLockTargets(candidate.meta.path, targetPath);
      if (!lockTargets) {
        if (isHistory || !isActiveRecycleRecord(candidate)) continue;
        throw new Error('WORKTREE_RECYCLE_IN_PROGRESS');
      }
      await withLocksUnlessHeld(lockTargets, options?.isLockHeld, options?.preResolvedKeys, async () => {
        assertCurrent?.();
        let latestRaw: string;
        try {
          latestRaw = await fs.readFile(oldFile, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        const latest = parseRecord(latestRaw, oldId);
        if (ownerId && latest.meta.ownerStamp?.dataOwnerId && latest.meta.ownerStamp.dataOwnerId !== ownerId) {
          return;
        }
        const latestBaseRepo = rewriteRelocatedPath(latest.meta.baseRepo, dedupedPrefixes, nextNormalizedBase);
        const latestPath = rewriteRelocatedPath(latest.meta.path, dedupedPrefixes, nextNormalizedBase);
        const latestQuarantine =
          typeof latest.meta.quarantinePath === 'string'
            ? rewriteRelocatedPath(latest.meta.quarantinePath, dedupedPrefixes, nextNormalizedBase)
            : null;
        if (latestBaseRepo === null && latestPath === null && latestQuarantine === null) return;
        const resolvedNextPath = latestPath ?? latest.meta.path;
        const newId = worktreeResourceId(await physicalWorktreeKey(resolvedNextPath));
        if (!isHistory && isActiveRecycleRecord(latest)) {
          throw new Error('WORKTREE_RECYCLE_IN_PROGRESS');
        }
        const targetFile = isHistory
          ? path.join(dir, `${newId}-${historySuffix}.json`)
          : path.join(dir, `${newId}.json`);
        await inspectDestinationRecycleRecord(targetFile, oldFile, newId, latest);
        if (newId !== oldId && latest.snapshot) {
          const oldPinPrefix = `refs/cindy/worktree-recovery/${oldId}/`;
          if (hasRestoredHeadPin(latest) && latest.phase !== 'restored') {
            await gitRefExistsAtCommit(latest.meta.baseRepo, latest.snapshot.ref, latest.snapshot.commit);
            if (latest.discardedSnapshot) {
              await gitRefExistsAtCommit(
                latest.meta.baseRepo,
                latest.discardedSnapshot.ref,
                latest.discardedSnapshot.commit,
              );
            }
          } else if (
            latest.phase === 'snapshotted' &&
            !latest.losslessVerify?.lfsTree &&
            latest.snapshot.ref.startsWith(oldPinPrefix)
          ) {
            await gitRefExistsAtCommit(latest.meta.baseRepo, latest.snapshot.ref, latest.snapshot.commit);
          }
        }
        if (!isHistory && typeof latest.directoryIdentity === 'string' && latest.directoryIdentity) {
          const sourceIdentity = await readNonSymlinkDirectoryIdentity(latest.meta.path);
          if (
            sourceIdentity &&
            (await isSameDirectoryIdentity(latest.directoryIdentity, sourceIdentity, latest.meta.baseRepo))
          ) {
            verifiedDirectoryIdentities.set(oldId, latest.directoryIdentity);
          }
        }
      });
    }
  }
  return { verifiedDirectoryIdentities };
}

export async function relocateRecycleRecords(
  oldPrefixes: readonly string[],
  nextBaseDir: string,
  options?: {
    owner?: DataOwnerPushStamp;
    assertCurrent?: () => void;
    root?: string;
    knownWorktreePaths?: readonly string[];
    verifiedCopiedDirectoryIdentities?: ReadonlyMap<string, string>;
    isLockHeld?: (physicalKey: string) => boolean;
    preResolvedKeys?: ReadonlyMap<string, string>;
  },
): Promise<{ updatedCount: number; nestedReposUnderNextBase: string[] }> {
  const nextNormalizedBase = normalizeWorkingDirForStorage(nextBaseDir);
  if (!nextNormalizedBase) return { updatedCount: 0, nestedReposUnderNextBase: [] };
  const dedupedPrefixes = normalizeOldRelocationPrefixes(oldPrefixes, nextNormalizedBase);
  if (dedupedPrefixes.length === 0) return { updatedCount: 0, nestedReposUnderNextBase: [] };

  const root = options?.root ?? recycleJournalRoot();
  const assertCurrent = options?.assertCurrent;
  const owner = options?.owner ?? captureOwnerStamp();
  const ownerId = owner.dataOwnerId;
  const affectedOldIds = await computeKnownWorktreeResourceIds(options?.knownWorktreePaths);

  const directories: Array<{ dir: string; isHistory: boolean; pattern: RegExp }> = [
    { dir: root, isHistory: false, pattern: /^[a-f0-9]{64}\.json$/ },
    { dir: path.join(root, 'history'), isHistory: true, pattern: /^([a-f0-9]{64})-([a-f0-9]{64})\.json$/ },
  ];

  let updatedCount = 0;
  const nestedReposUnderNextBase: string[] = [];
  const seenNested = new Set<string>();
  const deferredOldPinCleanups = new Map<string, { baseRepo: string; ref: string; commit: string }>();
  const deferredOldFileCleanups: Array<{ oldFile: string; oldId: string; lockTargets: string[] }> = [];
  const recordNested = (baseRepo: string) => {
    if (!isStrictlyUnderNormalizedBase(baseRepo, nextNormalizedBase)) return;
    const key = normalizeWorkingDirForStorage(baseRepo) ?? baseRepo;
    if (seenNested.has(key)) return;
    seenNested.add(key);
    nestedReposUnderNextBase.push(baseRepo);
  };

  for (const { dir, isHistory, pattern } of directories) {
    assertCurrent?.();
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names) {
      const match = pattern.exec(name);
      if (!match) continue;
      const oldId = isHistory ? match[1]! : name.slice(0, 64);
      const historySuffix = isHistory ? match[2]! : null;
      const oldFile = path.join(dir, name);
      assertCurrent?.();
      let raw: string;
      try {
        raw = await fs.readFile(oldFile, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      let candidate: WorktreeRecycleRecord;
      try {
        candidate = parseRecord(raw, oldId);
      } catch (parseError) {
        if (!isHistory && affectedOldIds.has(oldId)) throw parseError;
        continue;
      }
      if (ownerId && candidate.meta.ownerStamp?.dataOwnerId && candidate.meta.ownerStamp.dataOwnerId !== ownerId) {
        continue;
      }
      const nextBaseRepo = rewriteRelocatedPath(candidate.meta.baseRepo, dedupedPrefixes, nextNormalizedBase);
      const nextPath = rewriteRelocatedPath(candidate.meta.path, dedupedPrefixes, nextNormalizedBase);
      const nextQuarantinePath =
        typeof candidate.meta.quarantinePath === 'string'
          ? rewriteRelocatedPath(candidate.meta.quarantinePath, dedupedPrefixes, nextNormalizedBase)
          : null;
      recordNested(nextBaseRepo ?? candidate.meta.baseRepo);
      if (nextBaseRepo === null && nextPath === null && nextQuarantinePath === null) continue;

      const targetPath = nextPath ?? candidate.meta.path;
      const lockTargets = await resolveRelocatableLockTargets(candidate.meta.path, targetPath);
      if (!lockTargets) {
        if (isHistory || !isActiveRecycleRecord(candidate)) continue;
        throw new Error('WORKTREE_RECYCLE_IN_PROGRESS');
      }
      await withLocksUnlessHeld(lockTargets, options?.isLockHeld, options?.preResolvedKeys, async () => {
        assertCurrent?.();
        let latestRaw: string;
        try {
          latestRaw = await fs.readFile(oldFile, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        const latest = parseRecord(latestRaw, oldId);
        if (ownerId && latest.meta.ownerStamp?.dataOwnerId && latest.meta.ownerStamp.dataOwnerId !== ownerId) {
          return;
        }
        const latestBaseRepo = rewriteRelocatedPath(latest.meta.baseRepo, dedupedPrefixes, nextNormalizedBase);
        const latestPath = rewriteRelocatedPath(latest.meta.path, dedupedPrefixes, nextNormalizedBase);
        const latestQuarantine =
          typeof latest.meta.quarantinePath === 'string'
            ? rewriteRelocatedPath(latest.meta.quarantinePath, dedupedPrefixes, nextNormalizedBase)
            : null;
        if (latestBaseRepo === null && latestPath === null && latestQuarantine === null) return;
        const nextMeta: WorktreeMeta = {
          ...latest.meta,
          ...(latestBaseRepo !== null ? { baseRepo: latestBaseRepo } : {}),
          ...(latestPath !== null ? { path: latestPath } : {}),
          ...(latestQuarantine !== null ? { quarantinePath: latestQuarantine } : {}),
        };
        const newId = worktreeResourceId(await physicalWorktreeKey(nextMeta.path));
        if (!isHistory && isActiveRecycleRecord(latest)) {
          throw new Error('WORKTREE_RECYCLE_IN_PROGRESS');
        }
        const oldPinPrefix = `refs/cindy/worktree-recovery/${oldId}/`;
        const hadRestoredHeadPin = newId !== oldId && hasRestoredHeadPin(latest);
        const hasRelocatableSnapshottedRef =
          newId !== oldId &&
          !hadRestoredHeadPin &&
          latest.phase === 'snapshotted' &&
          !latest.losslessVerify?.lfsTree &&
          Boolean(latest.snapshot?.ref.startsWith(oldPinPrefix));
        let nextSnapshot = latest.snapshot;
        let nextDiscardedSnapshot = latest.discardedSnapshot;
        let liveOldHeadPinRef: { ref: string; commit: string } | null = null;
        let survivingOldDiscardedRef: { ref: string; commit: string } | null = null;
        if (hadRestoredHeadPin && latest.discardedSnapshot && latest.snapshot) {
          const pinSuffix = latest.discardedSnapshot.ref.slice(oldPinPrefix.length);
          const nextDiscardedRef = `refs/cindy/worktree-recovery/${newId}/${pinSuffix}`;
          const nextHeadRef = `${nextDiscardedRef}-head`;
          nextDiscardedSnapshot = { ...latest.discardedSnapshot, ref: nextDiscardedRef };
          nextSnapshot = { ...latest.snapshot, ref: nextHeadRef };
          if (latest.phase !== 'restored') {
            if (await gitRefExistsAtCommit(nextMeta.baseRepo, latest.snapshot.ref, latest.snapshot.commit)) {
              liveOldHeadPinRef = { ref: latest.snapshot.ref, commit: latest.snapshot.commit };
            }
            if (
              await gitRefExistsAtCommit(
                nextMeta.baseRepo,
                latest.discardedSnapshot.ref,
                latest.discardedSnapshot.commit,
              )
            ) {
              survivingOldDiscardedRef = {
                ref: latest.discardedSnapshot.ref,
                commit: latest.discardedSnapshot.commit,
              };
            }
          }
        } else if (hasRelocatableSnapshottedRef && latest.snapshot) {
          const pinSuffix = latest.snapshot.ref.slice(oldPinPrefix.length);
          const nextSnapshotRef = `refs/cindy/worktree-recovery/${newId}/${pinSuffix}`;
          nextSnapshot = { ...latest.snapshot, ref: nextSnapshotRef };
          if (await gitRefExistsAtCommit(nextMeta.baseRepo, latest.snapshot.ref, latest.snapshot.commit)) {
            liveOldHeadPinRef = { ref: latest.snapshot.ref, commit: latest.snapshot.commit };
          }
        }
        let nextDirectoryIdentity = latest.directoryIdentity;
        if (
          !isHistory &&
          typeof latest.directoryIdentity === 'string' &&
          options?.verifiedCopiedDirectoryIdentities?.get(oldId) === latest.directoryIdentity
        ) {
          const copiedIdentity = await readNonSymlinkDirectoryIdentity(nextMeta.path);
          if (copiedIdentity) nextDirectoryIdentity = copiedIdentity;
        }
        const nextRecord: WorktreeRecycleRecord = {
          ...latest,
          id: newId,
          meta: nextMeta,
          ...(nextDirectoryIdentity !== undefined ? { directoryIdentity: nextDirectoryIdentity } : {}),
          ...(nextSnapshot !== undefined ? { snapshot: nextSnapshot } : {}),
          ...(nextDiscardedSnapshot !== undefined ? { discardedSnapshot: nextDiscardedSnapshot } : {}),
        };
        parseRecord(JSON.stringify(nextRecord), newId);
        const targetFile = isHistory
          ? path.join(dir, `${newId}-${historySuffix}.json`)
          : path.join(dir, `${newId}.json`);
        const destinationState = await inspectDestinationRecycleRecord(targetFile, oldFile, newId, latest);
        if (survivingOldDiscardedRef) {
          deferredOldPinCleanups.set(`${nextMeta.baseRepo}\0${survivingOldDiscardedRef.ref}`, {
            baseRepo: nextMeta.baseRepo,
            ref: survivingOldDiscardedRef.ref,
            commit: survivingOldDiscardedRef.commit,
          });
        }
        if (destinationState === 'same-migration') {
          if (liveOldHeadPinRef) {
            deferredOldPinCleanups.set(`${nextMeta.baseRepo}\0${liveOldHeadPinRef.ref}`, {
              baseRepo: nextMeta.baseRepo,
              ref: liveOldHeadPinRef.ref,
              commit: liveOldHeadPinRef.commit,
            });
          }
          deferredOldFileCleanups.push({ oldFile, oldId, lockTargets });
          updatedCount += 1;
          notifyWorktreeRecycleRecordChanged(newId);
          return;
        }
        if (liveOldHeadPinRef && nextSnapshot) {
          assertCurrent?.();
          await gitExec(['update-ref', nextSnapshot.ref, nextSnapshot.commit], nextMeta.baseRepo);
          deferredOldPinCleanups.set(`${nextMeta.baseRepo}\0${liveOldHeadPinRef.ref}`, {
            baseRepo: nextMeta.baseRepo,
            ref: liveOldHeadPinRef.ref,
            commit: liveOldHeadPinRef.commit,
          });
        }
        await writeRecordFile(targetFile, nextRecord, assertCurrent);
        if (targetFile !== oldFile) {
          deferredOldFileCleanups.push({ oldFile, oldId, lockTargets });
        }
        updatedCount += 1;
        notifyWorktreeRecycleRecordChanged(newId);
      });
    }
  }

  for (const cleanup of deferredOldPinCleanups.values()) {
    assertCurrent?.();
    if (await gitRefExistsAtCommit(cleanup.baseRepo, cleanup.ref, cleanup.commit)) {
      assertCurrent?.();
      await gitExec(['update-ref', '-d', cleanup.ref, cleanup.commit], cleanup.baseRepo);
    }
  }

  for (const { oldFile, oldId, lockTargets } of deferredOldFileCleanups) {
    assertCurrent?.();
    await withLocksUnlessHeld(lockTargets, options?.isLockHeld, options?.preResolvedKeys, async () => {
      assertCurrent?.();
      await fs.unlink(oldFile).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    });
    notifyWorktreeRecycleRecordChanged(oldId);
  }

  return { updatedCount, nestedReposUnderNextBase };
}
