import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';

import { gitExec, GitExecError, type GitExecOpts } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import type { WorktreeRecycleRecord } from './recycleJournal';
import {
  captureWorktreeConflictState,
  computeStage0IndexTree,
  hasActiveGitOperation,
  hasActiveGitOperationInDir,
  hasPreservableGitDirStateInDir,
  liveConflictStateMatches,
  readUnmergedIndexEntries,
  resolveWorktreeIndexAndGitDir,
  restoreWorktreeConflictState,
  WorktreeGitStateLockedError,
  WorktreeUnmergedIndexError,
  type CapturedConflictState,
  type UnmergedIndexEntry,
} from './conflictSnapshot';

export {
  hasActiveGitOperation,
  liveConflictStateMatches,
  restoreWorktreeConflictState,
  WorktreeUnmergedIndexError,
};

async function indexHash(worktreePath: string): Promise<string> {
  const { stdout } = await gitExec(['rev-parse', '--path-format=absolute', '--git-path', 'index'], worktreePath);
  return createHash('sha256').update(await fs.readFile(stdout.trim())).digest('hex');
}

/** Distinguish a deliberately detached HEAD from an unreadable symbolic ref. */
export async function readWorktreeHeadRef(worktreePath: string): Promise<string | null> {
  try {
    const { stdout } = await gitExec(['symbolic-ref', '--quiet', 'HEAD'], worktreePath);
    const ref = stdout.trim();
    if (!ref.startsWith('refs/heads/')) throw new Error('unsupported worktree HEAD ref');
    return ref;
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1) return null;
    throw error;
  }
}

export async function worktreeContentBaselineMatches(
  worktreePath: string,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
): Promise<boolean> {
  const { stdout } = await gitExec(['rev-parse', 'HEAD'], worktreePath);
  if (stdout.trim() !== snapshot.head) return false;
  const { indexPath, gitDir } = await resolveWorktreeIndexAndGitDir(worktreePath);
  const currentIndexHash = createHash('sha256').update(await fs.readFile(indexPath)).digest('hex');
  if (currentIndexHash !== snapshot.indexHash) return false;
  if (snapshot.headRef !== undefined && await readWorktreeHeadRef(worktreePath) !== snapshot.headRef) return false;
  if (snapshot.conflictTree) {
    return liveConflictStateMatches(worktreePath, snapshot.indexTree, snapshot.conflictTree, snapshot.head.length);
  }
  return !(await hasActiveGitOperationInDir(gitDir).catch(() => true));
}

/** Run Git against a throwaway index so the live index is never locked or rewritten. */
async function withTemporaryIndex<T>(run: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-index-'));
  try {
    return await run({ GIT_INDEX_FILE: path.join(temp, 'index'), GIT_OPTIONAL_LOCKS: '0' });
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

/**
 * Untracked nested repositories (`git clone` or `git init` inside the worktree). Git lists
 * them as `dir/` and does not descend into them; a snapshot could keep only a gitlink, and
 * one without a commit makes `git add` fail. Like ignored files they are not preserved.
 */
async function untrackedNestedRepositories(worktreePath: string, extraEnv: Record<string, string>): Promise<string[]> {
  const { stdout } = await gitExec(['ls-files', '--others', '--exclude-standard', '-z'], worktreePath, { extraEnv, maxBuffer: GIT_LISTING_MAX_BUFFER });
  return stdout.split('\0').filter((entry) => entry.endsWith('/')).map((entry) => entry.slice(0, -1));
}

async function* pathsMaskedByIndex(
  worktreePath: string,
  opts: GitExecOpts,
  exec: typeof gitExec = gitExec,
): AsyncGenerator<string> {
  const deadline = opts.timeoutMs === undefined ? Infinity : performance.now() + opts.timeoutMs;
  const { stdout } = await exec(['ls-files', '-v', '-z'], worktreePath, {
    ...opts,
    maxBuffer: opts.maxBuffer ?? GIT_LISTING_MAX_BUFFER,
  });
  let cursor = 0;
  let scanned = 0;
  while (cursor < stdout.length) {
    const nul = stdout.indexOf('\0', cursor);
    const end = nul === -1 ? stdout.length : nul;
    const len = end - cursor;
    const nextCursor = nul === -1 ? stdout.length : nul + 1;
    if (++scanned % 4_096 === 0) {
      if (performance.now() >= deadline) throw new Error('Timed out reading masked worktree paths');
      await setImmediate();
    }
    if (len >= 2 && stdout[cursor + 1] === ' ') {
      const tag = stdout[cursor];
      if (tag !== tag.toUpperCase() || tag === 'S') {
        const file = stdout.slice(cursor + 2, end);
        if (tag.toUpperCase() === 'S') {
          if (performance.now() >= deadline) throw new Error('Timed out reading masked worktree paths');
          try { await fs.lstat(path.join(worktreePath, file)); } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              cursor = nextCursor;
              continue;
            }
            throw error;
          }
        }
        yield file;
      }
    }
    cursor = nextCursor;
  }
}

export async function hasTrackedPathsMaskedByIndex(
  worktreePath: string,
  opts: GitExecOpts,
  exec: typeof gitExec,
): Promise<boolean> {
  for await (const _file of pathsMaskedByIndex(worktreePath, opts, exec)) return true;
  return false;
}

/**
 * `git add` skips files marked assume-unchanged or skip-worktree, so local edits kept that way
 * would be neither saved nor noticed. Clear the marks in the temporary index only; the live
 * index keeps them. A skip-worktree file absent from disk (sparse checkout) keeps its mark,
 * otherwise it would be recorded as deleted.
 */
async function unmarkHiddenEdits(worktreePath: string, extraEnv: Record<string, string>): Promise<void> {
  const marked: string[] = [];
  for await (const file of pathsMaskedByIndex(worktreePath, { extraEnv, maxBuffer: GIT_LISTING_MAX_BUFFER })) {
    marked.push(file);
  }
  for (let start = 0; start < marked.length; start += 200) {
    await gitExec(
      ['update-index', '--no-assume-unchanged', '--no-skip-worktree', '--', ...marked.slice(start, start + 200)],
      worktreePath, { extraEnv },
    );
  }
}

async function runGitAdd(
  worktreePath: string,
  args: readonly string[],
  extraEnv: Record<string, string>,
): Promise<void> {
  try {
    // Sparse checkouts reject paths outside the cone (such as untracked files or locally
    // written sparse entries) unless --sparse is passed.
    await gitExec(['add', '--sparse', ...args], worktreePath, { extraEnv });
  } catch (error) {
    // Git < 2.34 exits 129 for unknown options regardless of locale; fall back cleanly.
    if (error instanceof GitExecError && error.exitCode === 129) {
      await gitExec(['add', ...args], worktreePath, { extraEnv });
      return;
    }
    throw error;
  }
}

/** Stage tracked edits and, with `--all`, new files into a temporary index, skipping nested repositories. */
async function addWorktreeContent(worktreePath: string, mode: '--all' | '--update', extraEnv: Record<string, string>): Promise<void> {
  await unmarkHiddenEdits(worktreePath, extraEnv);
  const nested = mode === '--all' ? await untrackedNestedRepositories(worktreePath, extraEnv) : [];
  if (nested.length === 0) {
    await runGitAdd(worktreePath, [mode, '--', '.'], extraEnv);
    return;
  }
  // A pathspec file avoids command-line length limits; it lives beside the temporary index.
  const pathspec = path.join(path.dirname(extraEnv.GIT_INDEX_FILE), 'pathspec');
  await fs.writeFile(pathspec, ['.', ...nested.map((entry) => `:(exclude,literal)${entry}`)].join('\0') + '\0');
  await runGitAdd(worktreePath, [mode, `--pathspec-from-file=${pathspec}`, '--pathspec-file-nul'], extraEnv);
}

/**
 * Copy the live index without advancing its mtime. Git compares each entry's mtime against the
 * index file's mtime to catch same-second, same-size ("racily clean") edits; a newer mtime on
 * the throwaway copy would skip hashing those files and miss uncommitted changes.
 */
async function copyLiveIndex(sourcePath: string, targetPath: string): Promise<void> {
  const stat = await fs.stat(sourcePath);
  await fs.copyFile(sourcePath, targetPath);
  await fs.utimes(targetPath, Math.floor(stat.atimeMs / 1000), Math.floor(stat.mtimeMs / 1000));
}

/** Tracked and untracked content that `.gitignore` does not exclude, as a tree. */
async function fullContentTree(worktreePath: string): Promise<string> {
  return withTemporaryIndex(async (extraEnv) => {
    const { stdout: indexPath } = await gitExec(['rev-parse', '--path-format=absolute', '--git-path', 'index'], worktreePath);
    await copyLiveIndex(indexPath.trim(), extraEnv.GIT_INDEX_FILE);
    await addWorktreeContent(worktreePath, '--all', extraEnv);
    const { stdout } = await gitExec(['write-tree'], worktreePath, { extraEnv });
    return stdout.trim();
  });
}

/**
 * Same HEAD, staged content and non-ignored files as a snapshot that includes untracked files.
 * Compares content rather than index bytes, so a `git status` stat refresh by an editor does
 * not keep an archived worktree waiting. Older snapshots saved untracked bytes only in the
 * recovery archive, so they never match: callers take a new snapshot before deleting anything.
 */
export async function worktreeContentMatches(
  worktreePath: string,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
): Promise<boolean> {
  // `git add --all` folds staged and unstaged states into one tree, so HEAD and staged content
  // are checked on both sides of it: a stage or reset meanwhile cannot pass unnoticed.
  return snapshot.untracked === true
    && await worktreeStagedContentMatches(worktreePath, snapshot)
    && await fullContentTree(worktreePath) === snapshot.tree
    && await worktreeStagedContentMatches(worktreePath, snapshot);
}

/**
 * Files still present in a partially removed or reused checkout must be a subset of the
 * snapshot: missing files are fine, while edited or new non-ignored files stop recovery.
 * Nested repositories were never part of a snapshot and are left alone.
 */
export async function presentFilesMatchSnapshotTree(
  worktreePath: string,
  tree: string,
  allowExtraFile?: (relative: string) => Promise<boolean>,
  requireComplete = false,
): Promise<boolean> {
  return withTemporaryIndex(async (extraEnv) => {
    await gitExec(['read-tree', tree], worktreePath, { extraEnv });
    await gitExec(['update-index', '-q', '--refresh'], worktreePath, { extraEnv }).catch(() => undefined);
    const { stdout: changed } = await gitExec(['diff-files', '--name-status', '-z'], worktreePath, { extraEnv, maxBuffer: GIT_LISTING_MAX_BUFFER });
    const fields = changed.split('\0').filter(Boolean);
    for (let index = 0; index < fields.length; index += 2) {
      if (requireComplete || fields[index] !== 'D') return false;
    }
    const { stdout: extra } = await gitExec(['ls-files', '--others', '--exclude-standard', '-z'], worktreePath, { extraEnv, maxBuffer: GIT_LISTING_MAX_BUFFER });
    for (const entry of extra.split('\0')) {
      if (entry === '' || entry.endsWith('/')) continue;
      if (!allowExtraFile || !(await allowExtraFile(entry))) return false;
    }
    return true;
  });
}

/** Write snapshot files that are missing; existing files are never overwritten. */
export async function checkoutMissingSnapshotFiles(worktreePath: string, tree: string): Promise<void> {
  await withTemporaryIndex(async (extraEnv) => {
    await gitExec(['read-tree', tree], worktreePath, { extraEnv });
    // Without --force Git skips existing paths and reports them as errors; completeness is checked below.
    await gitExec(['checkout-index', '--all', '--quiet'], worktreePath, { extraEnv }).catch(() => undefined);
    await gitExec(['update-index', '-q', '--refresh'], worktreePath, { extraEnv }).catch(() => undefined);
    const { stdout } = await gitExec(['diff-files', '--name-status', '-z', '--diff-filter=D'], worktreePath, { extraEnv, maxBuffer: GIT_LISTING_MAX_BUFFER });
    if (stdout.length > 0) throw new Error('snapshot files could not be restored');
  });
}

/** Staged content of the live index, read from a copy so the live index is never locked or rewritten. */
async function stagedTreeAndGitDir(worktreePath: string): Promise<{ tree: string; gitDir: string } | null> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-index-'));
  const index = path.join(temp, 'index');
  try {
    const { indexPath, gitDir } = await resolveWorktreeIndexAndGitDir(worktreePath);
    await copyLiveIndex(indexPath, index);
    const { stdout } = await gitExec(['write-tree'], worktreePath, {
      extraEnv: { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: '0' },
    });
    return { tree: stdout.trim(), gitDir };
  } catch (error) {
    // An index that no longer yields a tree (e.g. new merge conflicts) has changed.
    if (error instanceof GitExecError) return null;
    throw error;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

/**
 * Same HEAD and staged content as the baseline. Unlike the byte hash above, this tolerates
 * stat-cache refreshes (`git status` from another task rewrites the index without changing it),
 * so a long snapshot of a repository in active use is not discarded for nothing.
 */
export async function worktreeStagedContentMatches(
  worktreePath: string,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
): Promise<boolean> {
  const { stdout } = await gitExec(['rev-parse', 'HEAD'], worktreePath);
  if (stdout.trim() !== snapshot.head) return false;
  if (snapshot.headRef !== undefined && await readWorktreeHeadRef(worktreePath) !== snapshot.headRef) return false;
  if (snapshot.conflictTree) {
    return liveConflictStateMatches(worktreePath, snapshot.indexTree, snapshot.conflictTree, snapshot.head.length);
  }
  const staged = await stagedTreeAndGitDir(worktreePath);
  if (!staged || staged.tree !== snapshot.indexTree) return false;
  return !(await hasActiveGitOperationInDir(staged.gitDir).catch(() => true));
}

/** HEAD or the index moved while a snapshot was being captured. */
export class WorktreeChangedDuringSnapshotError extends Error {
  constructor() {
    super('worktree HEAD or index changed during snapshot');
  }
}

export interface UnmergedDiscardBaseline {
  head: string;
  headRef?: string | null;
  indexHash: string;
  tree: string;
}

/**
 * Freeze an unmerged worktree's HEAD, live index bytes, and full working-tree content when
 * the user explicitly chose to discard uncommitted changes. Never mutates the live index and
 * creates no synthetic recovery ref or commit.
 */
export async function captureUnmergedDiscardBaseline(
  worktreePath: string,
): Promise<UnmergedDiscardBaseline> {
  const { stdout: headOutput } = await gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], worktreePath);
  const head = headOutput.trim();
  const headRef = await readWorktreeHeadRef(worktreePath);
  const originalIndexHash = await indexHash(worktreePath);
  const tree = await fullContentTree(worktreePath);
  const { stdout: afterHead } = await gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], worktreePath);
  if (afterHead.trim() !== head
    || await readWorktreeHeadRef(worktreePath) !== headRef
    || await indexHash(worktreePath) !== originalIndexHash) {
    throw new WorktreeChangedDuringSnapshotError();
  }
  return { head, headRef, indexHash: originalIndexHash, tree };
}

/** Verify HEAD and index bytes still match a frozen unmerged-discard baseline. */
export async function unmergedDiscardHeadAndIndexMatches(
  worktreePath: string,
  baseline: UnmergedDiscardBaseline,
): Promise<boolean> {
  const { stdout } = await gitExec(['rev-parse', 'HEAD'], worktreePath);
  return stdout.trim() === baseline.head
    && (baseline.headRef === undefined || await readWorktreeHeadRef(worktreePath) === baseline.headRef)
    && await indexHash(worktreePath) === baseline.indexHash;
}

/** Verify HEAD, live index bytes, and full working-tree content match a frozen unmerged-discard baseline. */
export async function unmergedDiscardBaselineMatches(
  worktreePath: string,
  baseline: UnmergedDiscardBaseline,
): Promise<boolean> {
  return await unmergedDiscardHeadAndIndexMatches(worktreePath, baseline)
    && await fullContentTree(worktreePath) === baseline.tree
    && await unmergedDiscardHeadAndIndexMatches(worktreePath, baseline);
}

/**
 * Snapshot the actual HEAD, index and file tree without stashing or changing the live checkout.
 * `stagedContentOnly` checks consistency like {@link worktreeStagedContentMatches}, for callers
 * that only need the captured content; the default byte comparison suits destructive recycling.
 * `includeUntracked` also saves new files that `.gitignore` does not exclude, so recycling can
 * delete the directory without any other copy of its bytes.
 */
export async function captureWorktreeContent(
  worktreePath: string,
  ref: string,
  {
    stagedContentOnly = false,
    includeUntracked = false,
    captureConflictState = false,
  }: { stagedContentOnly?: boolean; includeUntracked?: boolean; captureConflictState?: boolean } = {},
): Promise<NonNullable<WorktreeRecycleRecord['snapshot']>> {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worktree-index-'));
  const index = path.join(temp, 'index');
  const options = { extraEnv: { GIT_INDEX_FILE: index, GIT_OPTIONAL_LOCKS: '0' } };
  try {
    const { stdout: headOutput } = await gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], worktreePath);
    const head = headOutput.trim();
    const headRef = await readWorktreeHeadRef(worktreePath);
    const { indexPath, gitDir } = await resolveWorktreeIndexAndGitDir(worktreePath);
    await copyLiveIndex(indexPath, index);
    const originalIndexHash = createHash('sha256').update(await fs.readFile(index)).digest('hex');
    const identity = {
      GIT_AUTHOR_NAME: 'Cindy', GIT_AUTHOR_EMAIL: 'worktree@localhost',
      GIT_COMMITTER_NAME: 'Cindy', GIT_COMMITTER_EMAIL: 'worktree@localhost',
    };
    let indexTree: string;
    let unmergedEntries: UnmergedIndexEntry[] = [];
    try {
      const { stdout: staged } = await gitExec(['write-tree'], worktreePath, options);
      indexTree = staged.trim();
    } catch (error) {
      if (!(error instanceof GitExecError)) throw error;
      unmergedEntries = await readUnmergedIndexEntries(worktreePath, options.extraEnv);
      if (unmergedEntries.length === 0) throw error;
      if (!captureConflictState) throw new WorktreeUnmergedIndexError();
      const stage0Index = path.join(temp, 'stage0.index');
      await copyLiveIndex(index, stage0Index);
      indexTree = await computeStage0IndexTree(worktreePath, stage0Index, unmergedEntries);
    }
    let conflict: CapturedConflictState | null = null;
    if (captureConflictState && (unmergedEntries.length > 0 || await hasPreservableGitDirStateInDir(gitDir))) {
      try {
        conflict = await captureWorktreeConflictState(worktreePath, temp, unmergedEntries, head, identity, gitDir);
      } catch (error) {
        if (error instanceof WorktreeGitStateLockedError) throw new WorktreeChangedDuringSnapshotError();
        throw error;
      }
    }
    // Ignored files (dependencies, build output) and nested repositories are never saved.
    await addWorktreeContent(worktreePath, includeUntracked ? '--all' : '--update', options.extraEnv);
    const { stdout: contents } = await gitExec(['write-tree'], worktreePath, options);
    const tree = contents.trim();
    // Retain both trees (and any conflict state/commits) through the snapshot ref.
    const commitOptions = { extraEnv: identity };
    const { stdout: indexCommit } = await gitExec(
      ['commit-tree', indexTree, '-p', head, '-m', 'Worktree index recovery'], worktreePath, commitOptions,
    );
    const commitArgs = ['commit-tree', tree, '-p', head, '-p', indexCommit.trim()];
    if (conflict) commitArgs.push('-p', conflict.conflictCommit);
    commitArgs.push('-m', 'Worktree content recovery');
    const { stdout: commitOutput } = await gitExec(commitArgs, worktreePath, commitOptions);
    const commit = commitOutput.trim();
    await gitExec(['update-ref', ref, commit], worktreePath);
    const snapshot = {
      head, headRef, tree, indexTree, commit, ref, indexHash: originalIndexHash,
      ...(conflict ? { conflictTree: conflict.conflictTree } : {}),
      ...(includeUntracked ? { untracked: true as const } : {}),
    };
    try {
      // Recycling rechecks the full tree before deleting; here only HEAD and staged content matter.
      const unchanged = stagedContentOnly || includeUntracked
        ? await worktreeStagedContentMatches(worktreePath, snapshot)
        : await worktreeContentBaselineMatches(worktreePath, snapshot);
      if (!unchanged) throw new WorktreeChangedDuringSnapshotError();
    } catch (error) {
      // No caller ever learns of this ref, so no journal or sweep could release it later.
      await gitExec(['update-ref', '-d', ref, commit], worktreePath).catch(() => undefined);
      throw error;
    }
    return snapshot;
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

export const SNAPSHOT_REF_PREFIX = 'refs/cindy/worktree-recovery/';

/**
 * Drop a recovery snapshot ref once nothing can restore from it (restored, superseded, or its
 * task deleted). Only the ref is removed; the repository's own gc reclaims the objects later.
 * The expected commit keeps a concurrently rewritten ref intact. Failure leaves the ref, which
 * is harmless.
 */
export async function releaseSnapshotRef(
  baseRepo: string,
  snapshot: Pick<NonNullable<WorktreeRecycleRecord['snapshot']>, 'ref' | 'commit'>,
  options?: Pick<GitExecOpts, 'timeoutMs' | 'deadlineAtMs'>,
): Promise<boolean> {
  if (!snapshot.ref.startsWith(SNAPSHOT_REF_PREFIX)) return false;
  try {
    await gitExec(['update-ref', '-d', snapshot.ref, snapshot.commit], baseRepo, options);
    return true;
  } catch {
    return false;
  }
}

/** Existing snapshot refs and the commits they point to, read with a single Git process. */
export async function listSnapshotRefs(
  baseRepo: string,
  options?: Pick<GitExecOpts, 'timeoutMs' | 'deadlineAtMs'>,
): Promise<Map<string, string>> {
  const { stdout } = await gitExec(
    ['for-each-ref', '--format=%(refname)%00%(objectname)', SNAPSHOT_REF_PREFIX], baseRepo, options,
  );
  const refs = new Map<string, string>();
  let scanned = 0;
  for (const line of stdout.split('\n')) {
    if (++scanned % 128 === 0) await setImmediate();
    const [ref, commit] = line.trim().split('\0');
    if (ref && commit) refs.set(ref, commit);
  }
  return refs;
}

/** Above this many entries a removal falls back to timestamps alone; it keeps the journal small. */
const MAX_DISCARDABLE_ENTRIES = 2_000;

/**
 * Paths a snapshot deliberately leaves out: ignored files (wholly ignored directories collapse
 * to `dir/`) and nested repositories. Recorded when removal begins, so a resumed removal can
 * tell such bytes from files that appeared afterwards. Null when the list would be too long.
 */
export async function discardableWorktreePaths(worktreePath: string): Promise<string[] | null> {
  const listed = async (args: string[]) => (await gitExec(['ls-files', ...args, '-z'], worktreePath, {
    extraEnv: { GIT_OPTIONAL_LOCKS: '0' }, maxBuffer: GIT_LISTING_MAX_BUFFER,
  })).stdout.split('\0').filter(Boolean);
  const ignored = await listed(['--others', '--ignored', '--exclude-standard', '--directory']);
  const nested = (await listed(['--others', '--exclude-standard'])).filter((entry) => entry.endsWith('/'));
  const entries = [...new Set([...ignored, ...nested])];
  return entries.length > MAX_DISCARDABLE_ENTRIES ? null : entries;
}

/** Every path a snapshot tree holds, read from the base repository with one Git process. */
export async function snapshotTreePaths(baseRepo: string, tree: string): Promise<Set<string>> {
  const { stdout } = await gitExec(['ls-tree', '-r', '-z', '--name-only', tree], baseRepo, { maxBuffer: GIT_LISTING_MAX_BUFFER });
  return new Set(stdout.split('\0').filter(Boolean));
}
