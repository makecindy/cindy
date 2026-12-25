import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { gitExec, GitExecError, type GitExecOpts } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { createReadOnlyGitBudget, readOnlyGitExec, readOnlyStatusArgs } from './readOnlyGit';
import { SnapshotOperationDeadlineError } from '../utils/operationBudget';
import { createLogger } from '../logger';

const log = createLogger('worktree:dirty');

const UNMERGED_PORCELAIN_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const MIN_GIT_MINOR_FOR_FSMONITOR_REUSE = 38;

export type WorktreeStatusInspection =
  | { status: 'clean' }
  | { status: 'dirty' }
  | { status: 'unmerged' }
  | { status: 'timed-out' }
  | { status: 'error' };

function isTimedOutOrAbortedError(error: unknown): boolean {
  if (error instanceof SnapshotOperationDeadlineError) return true;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { timedOut?: unknown; aborted?: unknown; name?: unknown };
  return candidate.timedOut === true || candidate.aborted === true || candidate.name === 'AbortError';
}

type WorktreeStatusGitOpts = Pick<GitExecOpts, 'timeoutMs' | 'deadlineAtMs' | 'signal' | 'repairSafeDirectory'>;

async function canReuseRunningBuiltinFsMonitor(
  worktreePath: string,
  opts: WorktreeStatusGitOpts,
  exec: typeof gitExec,
): Promise<boolean> {
  try {
    const probeOpts = {
      ...opts,
      disableFsMonitor: true,
      avoidMacGitInstallPrompt: true,
      extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
    };
    await exec(['fsmonitor--daemon', 'status'], worktreePath, probeOpts);
    const { stdout: version } = await exec(['--version'], worktreePath, probeOpts);
    const release = /^git version (\d+)\.(\d+)\.\d+(?:\.windows\.\d+| \(Apple Git-[^)]+\))?$/.exec(version.trim());
    if (!release) return false;
    const major = Number(release[1]);
    const minor = Number(release[2]);
    if (major < 2 || (major === 2 && minor < MIN_GIT_MINOR_FOR_FSMONITOR_REUSE)) return false;

    const { stdout: indexModes } = await exec(['ls-files', '--format=%(objectmode)'], worktreePath, probeOpts);
    return !/^160000$/m.test(indexModes);
  } catch (error) {
    if (isTimedOutOrAbortedError(error)) throw error;
    return false;
  }
}

export async function inspectWorktreeStatus(
  worktreePath: string,
  opts?: WorktreeStatusGitOpts & { reuseRunningFsMonitor?: boolean },
  exec = gitExec,
): Promise<WorktreeStatusInspection> {
  try {
    const { reuseRunningFsMonitor, ...gitOpts } = opts ?? {};
    const reuseFsMonitor = reuseRunningFsMonitor === true
      && await canReuseRunningBuiltinFsMonitor(worktreePath, gitOpts, exec);
    const statusArgs = reuseFsMonitor
      ? ['status', '--porcelain', '--ignore-submodules=dirty']
      : ['status', '--porcelain'];
    const { stdout } = await exec(statusArgs, worktreePath, {
      ...gitOpts,
      avoidMacGitInstallPrompt: true,
      ...(reuseFsMonitor ? { reuseBuiltinFsMonitor: true } : { disableFsMonitor: true }),
      extraEnv: { GIT_OPTIONAL_LOCKS: '0' },
    });
    if (stdout.trim().length === 0) return { status: 'clean' };
    for (const line of stdout.split(/\r?\n/)) {
      if (line.length >= 2 && UNMERGED_PORCELAIN_CODES.has(line.slice(0, 2))) {
        return { status: 'unmerged' };
      }
    }
    return { status: 'dirty' };
  } catch (error) {
    if (isTimedOutOrAbortedError(error)) {
      return { status: 'timed-out' };
    }
    return { status: 'error' };
  }
}

export async function inspectWorktreeDirtyState(
  worktreePath: string,
): Promise<{ dirty: boolean; unmerged: boolean }> {
  const inspection = await inspectWorktreeStatus(worktreePath);
  if (inspection.status === 'clean') return { dirty: false, unmerged: false };
  if (inspection.status === 'unmerged') return { dirty: true, unmerged: true };
  return { dirty: true, unmerged: false };
}

export async function isWorktreeDirty(worktreePath: string): Promise<boolean> {
  return (await inspectWorktreeDirtyState(worktreePath)).dirty;
}

async function hasInitializedSubmodule(
  worktreePath: string,
  indexEnv: Record<string, string>,
): Promise<boolean> {
  const { stdout: gitDirRaw } = await gitExec(
    ['rev-parse', '--path-format=absolute', '--git-dir'],
    worktreePath,
    { extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } },
  );
  const gitDir = gitDirRaw.trim();
  if (!gitDir) return true;
  try {
    await fs.lstat(path.join(gitDir, 'modules'));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return true;
  }

  const { stdout: stageEntries } = await gitExec(
    ['ls-files', '--stage', '-z'],
    worktreePath,
    { extraEnv: indexEnv, maxBuffer: GIT_LISTING_MAX_BUFFER, disableFsMonitor: true },
  );
  const worktreeRoot = path.resolve(worktreePath);
  for (const entry of stageEntries.split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx < 0) return true;
    const relpath = entry.slice(tabIdx + 1);
    const subPath = path.resolve(worktreeRoot, relpath);
    if (!subPath.startsWith(`${worktreeRoot}${path.sep}`)) return true;
    try {
      const stat = await fs.lstat(subPath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
      const children = await fs.readdir(subPath);
      if (children.length > 0) return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
  }
  return false;
}

export async function isIncompleteCheckoutWorktreeDirty(
  worktreePath: string,
  assertWriteAllowed?: () => void,
): Promise<boolean> {
  let tmpDir: string | null = null;
  try {
    const cached = await gitExec(
      ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--diff-filter=AMCRTU', '--name-only'],
      worktreePath,
      { extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' }, disableFsMonitor: true },
    );
    if (cached.stdout.trim().length > 0) return true;

    const budget = assertWriteAllowed ? createReadOnlyGitBudget() : undefined;
    const statusArgs = budget ? await readOnlyStatusArgs(worktreePath, budget) : undefined;
    assertWriteAllowed?.();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-wt-index-'));
    const tmpIndex = path.join(tmpDir, 'index');
    const indexEnv = {
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_INDEX_FILE: tmpIndex,
    };
    await gitExec(['read-tree', 'HEAD'], worktreePath, { extraEnv: indexEnv, disableFsMonitor: true });
    if (await hasInitializedSubmodule(worktreePath, indexEnv)) return true;
    const args = statusArgs ? [...statusArgs, '--porcelain=v1', '-z', '--untracked-files=all']
      : ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'];
    const listing = { extraEnv: indexEnv, maxBuffer: GIT_LISTING_MAX_BUFFER, disableFsMonitor: true };
    const { stdout } = budget ? await readOnlyGitExec(args, worktreePath, budget, listing)
      : await gitExec(args, worktreePath, listing);
    for (const entry of stdout.split('\0')) {
      if (!entry) continue;
      if (!entry.startsWith(' D ')) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function hasEquivalentFileAtBase(
  baseRepo: string,
  worktreePath: string,
  relpath: string,
): Promise<boolean> {
  const baseRoot = path.resolve(baseRepo);
  const worktreeRoot = path.resolve(worktreePath);
  const basePath = path.resolve(baseRoot, relpath);
  const worktreeFile = path.resolve(worktreeRoot, relpath);
  if (
    !basePath.startsWith(`${baseRoot}${path.sep}`)
    || !worktreeFile.startsWith(`${worktreeRoot}${path.sep}`)
  ) {
    return false;
  }

  try {
    const [baseStat, worktreeStat] = await Promise.all([
      fs.lstat(basePath),
      fs.lstat(worktreeFile),
    ]);
    if (baseStat.isSymbolicLink() || worktreeStat.isSymbolicLink()) {
      if (!baseStat.isSymbolicLink() || !worktreeStat.isSymbolicLink()) return false;
      const [baseTarget, worktreeTarget] = await Promise.all([
        fs.readlink(basePath),
        fs.readlink(worktreeFile),
      ]);
      return baseTarget === worktreeTarget;
    }
    if (!baseStat.isFile() || !worktreeStat.isFile()) return false;
    if (baseStat.size !== worktreeStat.size) return false;
    const [baseContent, worktreeContent] = await Promise.all([
      fs.readFile(basePath),
      fs.readFile(worktreeFile),
    ]);
    return baseContent.equals(worktreeContent);
  } catch {
    return false;
  }
}

export async function listNonReproducibleIgnoredFiles(
  baseRepo: string,
  worktreePath: string,
): Promise<string[]> {
  const { stdout } = await gitExec(
    ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'],
    worktreePath,
    { maxBuffer: GIT_LISTING_MAX_BUFFER, disableFsMonitor: true },
  );
  const ignored = stdout.split('\0').filter(Boolean);
  const nonReproducible: string[] = [];
  for (const relpath of ignored) {
    if (!(await hasEquivalentFileAtBase(baseRepo, worktreePath, relpath))) {
      nonReproducible.push(relpath);
    }
  }
  return nonReproducible;
}

export function snapshotRefForSession(sessionId: string): string {
  return `refs/xdt/snapshots/${sessionId}`;
}

function consumedSnapshotRefForSession(sessionId: string): string {
  return `refs/xdt/snapshots-consumed/${sessionId}`;
}

interface SnapshotProbeOptions {
  runGit?: typeof gitExec;
  strict?: boolean;
}

export async function getSnapshotSha(
  repoPath: string,
  sessionId: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  return readSnapshotRef(repoPath, snapshotRefForSession(sessionId), options);
}

async function readSnapshotRef(
  repoPath: string,
  ref: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  try {
    const { stdout } = await (options?.runGit ?? gitExec)(
      ['rev-parse', '--verify', '--quiet', ref],
      repoPath,
      options?.strict ? { repairSafeDirectory: false } : undefined,
    );
    return stdout.trim() || null;
  } catch (error) {
    if (!options?.strict || (
      error instanceof GitExecError && error.exitCode === 1
      && !error.stdout.trim() && !error.stderr.trim()
      && !error.timedOut && !error.aborted && !error.cleanupUnconfirmed
    )) return null;
    throw error;
  }
}

export async function getRestorableSnapshotSha(
  repoPath: string,
  sessionId: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  const sha = await getSnapshotSha(repoPath, sessionId, options);
  if (!sha) return null;
  const consumedSha = await readSnapshotRef(repoPath, consumedSnapshotRefForSession(sessionId), options);
  return consumedSha === sha ? null : sha;
}

export async function clearSnapshotRef(repoPath: string, sessionId: string): Promise<void> {
  try {
    await gitExec(['update-ref', '-d', snapshotRefForSession(sessionId)], repoPath);
    log.info(`[dirty] cleared stale snapshot ref for session ${sessionId}`);
  } catch {
  }
}

let stashOpChain: Promise<void> = Promise.resolve();

function withStashLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = stashOpChain.then(fn, fn);
  stashOpChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function listStashEntries(
  worktreePath: string,
  options?: SnapshotProbeOptions,
): Promise<Array<{ sha: string; subject: string }>> {
  const { stdout } = await (options?.runGit ?? gitExec)(
    ['stash', 'list', '--format=%H%x09%gs'],
    worktreePath,
    options?.strict ? { repairSafeDirectory: false } : undefined,
  );
  return stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, ...rest] = line.split('\t');
      return { sha: (sha ?? '').trim(), subject: rest.join('\t') };
    });
}

export async function getAutoStashSha(
  repoPath: string,
  sessionId: string,
  worktreeName?: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  try {
    const entries = await listStashEntries(repoPath, options);
    if (worktreeName) {
      const marker = `xdt-auto-stash: session ${sessionId} worktree=${worktreeName}`;
      return entries.find((e) => e.subject.endsWith(marker))?.sha ?? null;
    }
    const marker = `xdt-auto-stash: session ${sessionId} worktree=`;
    return entries.find((e) => e.subject.includes(marker))?.sha ?? null;
  } catch (err) {
    if (options?.strict) throw err;
    log.warn(
      `[dirty] stash fallback lookup failed for session ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

export async function getRestorableAutoStashSha(
  repoPath: string,
  sessionId: string,
  worktreeName?: string,
  options?: SnapshotProbeOptions,
): Promise<string | null> {
  const sha = await getAutoStashSha(repoPath, sessionId, worktreeName, options);
  if (!sha) return null;
  const consumedSha = await readSnapshotRef(repoPath, consumedSnapshotRefForSession(sessionId), options);
  return consumedSha === sha ? null : sha;
}

export async function markSnapshotConsumed(
  repoPath: string,
  sessionId: string,
  sha: string,
): Promise<void> {
  try {
    await gitExec(['update-ref', consumedSnapshotRefForSession(sessionId), sha], repoPath);
  } catch (err) {
    log.warn(
      `[dirty] failed to mark snapshot consumed for session ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

async function clearConsumedSnapshotRef(repoPath: string, sessionId: string): Promise<void> {
  try {
    await gitExec(['update-ref', '-d', consumedSnapshotRefForSession(sessionId)], repoPath);
  } catch {
  }
}

export async function autoStashDirtyWorktree(
  worktreePath: string,
  sessionId: string,
): Promise<boolean> {
  return withStashLock(() => autoStashDirtyWorktreeLocked(worktreePath, sessionId));
}

async function autoStashDirtyWorktreeLocked(
  worktreePath: string,
  sessionId: string,
): Promise<boolean> {
  const worktreeName = path.basename(worktreePath);
  const stashMarker = `xdt-auto-stash: session ${sessionId} worktree=${worktreeName}`;
  const stashMsg = `xdt-auto-stash op=${randomUUID()}: ${stashMarker}`;
  try {
    await gitExec(
      ['stash', 'push', '--include-untracked', '-m', stashMsg],
      worktreePath,
    );
    if (await isWorktreeDirty(worktreePath)) {
      await reapplyCreatedAutoStash(worktreePath, sessionId, stashMsg);
      log.warn(`[dirty] worktree at ${worktreePath} still dirty after stash, preserving`);
      return false;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no local changes to save/i.test(msg)) {
      log.info(`[dirty] no stashable changes in ${worktreePath}, preserving`);
    } else {
      log.warn(`[dirty] auto-stash failed for ${worktreePath}:`, msg);
    }
    return false;
  }

  const transferred = await moveStashEntryToSnapshotRef(worktreePath, sessionId, stashMsg);
  if (!transferred) {
    await reapplyCreatedAutoStash(worktreePath, sessionId, stashMsg);
  }
  return transferred;
}

async function reapplyCreatedAutoStash(
  worktreePath: string,
  sessionId: string,
  stashMsg: string,
): Promise<void> {
  let sha: string | undefined;
  try {
    const entries = await listStashEntries(worktreePath);
    sha = entries.find((entry) => entry.subject.endsWith(stashMsg))?.sha;
  } catch (err) {
    log.warn(
      `[dirty] created auto-stash lookup failed for session ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!sha) {
    log.info(
      `[dirty] this auto-stash invocation created no recoverable entry for session ${sessionId}; preserving without reapply`,
    );
    return;
  }
  try {
    await gitExec(['stash', 'apply', sha], worktreePath);
    await markSnapshotConsumed(worktreePath, sessionId, sha);
  } catch (err) {
    log.warn(
      `[dirty] partial auto-stash reapply failed for session ${sessionId} (${sha.slice(0, 12)}):`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function restoreAutoStashToPreservedWorktree(
  worktreePath: string,
  sessionId: string,
): Promise<boolean> {
  return withStashLock(async () => {
    const snapshotSha = await getSnapshotSha(worktreePath, sessionId);
    const sha = snapshotSha ?? (
      await getAutoStashSha(worktreePath, sessionId, path.basename(worktreePath))
    );
    if (!sha) {
      log.warn(`[dirty] preserved worktree snapshot not found for session ${sessionId}`);
      return false;
    }
    try {
      await gitExec(['stash', 'apply', sha], worktreePath);
      if (snapshotSha) {
        await clearSnapshotRef(worktreePath, sessionId);
      }
      await markSnapshotConsumed(worktreePath, sessionId, sha);
      return true;
    } catch (err) {
      log.warn(
        `[dirty] preserved worktree snapshot reapply failed for session ${sessionId} (${sha.slice(0, 12)}):`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  });
}

async function moveStashEntryToSnapshotRef(
  worktreePath: string,
  sessionId: string,
  stashMsg: string,
): Promise<boolean> {
  const ref = snapshotRefForSession(sessionId);

  let sha: string | undefined;
  let listFailed = false;
  try {
    const entries = await listStashEntries(worktreePath);
    sha = entries.find((e) => e.subject.endsWith(stashMsg))?.sha;
  } catch (err) {
    listFailed = true;
    log.warn(
      `[dirty] stash list failed for session ${sessionId}; entry left in stash list:`,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!sha) {
    if (!listFailed) {
      log.warn(`[dirty] stash entry not found for snapshot transfer (session ${sessionId}); left in stash list`);
    }
    await clearSnapshotRef(worktreePath, sessionId);
    return false;
  }

  try {
    await gitExec(['update-ref', ref, sha], worktreePath);
    await clearConsumedSnapshotRef(worktreePath, sessionId);
  } catch (err) {
    log.warn(
      `[dirty] update-ref failed for session ${sessionId}; entry left in stash list:`,
      err instanceof Error ? err.message : String(err),
    );
    await clearSnapshotRef(worktreePath, sessionId);
    return false;
  }

  log.info(
    `[dirty] snapshotted dirty worktree at ${worktreePath} → ${ref} (${sha.slice(0, 12)}). ` +
    `Recover with: git stash apply ${sha.slice(0, 12)}`,
  );
  return true;
}
