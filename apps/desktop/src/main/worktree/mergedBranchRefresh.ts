import path from 'node:path';
import { gitExec, GitExecError } from './gitExec';
import { resolveFreshSourceBranch } from './freshBase';
import { assertMergeTreeRunsNoProgram, createReadOnlyGitBudget, readOnlyGitOptions } from './readOnlyGit';
import { withWorktreeResourceLock } from './resourceLock';
import { createLogger } from '../logger';

const log = createLogger('worktreeMergedRefresh');

const FETCH_BUDGET_MS = 8_000;

const localOpts = { extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } };

export type MergedBranchRefreshResult =
  | {
      refreshed: true;
      baseRef: string;
      baseLabel: string;
      head: string;
      previousHead: string;
    }
  | { refreshed: false; reason: MergedBranchRefreshSkipReason };

export type MergedBranchRefreshSkipReason =
  | 'head-not-on-branch'
  | 'uncommitted-changes'
  | 'no-remote-base'
  | 'already-current'
  | 'not-merged'
  | 'working-directory-not-in-base'
  | 'ignored-file-collision'
  | 'manual-restore'
  | 'git-error';

async function text(args: readonly string[], cwd: string): Promise<string> {
  return (await gitExec(args, cwd, localOpts)).stdout.trim();
}

async function optionalText(args: readonly string[], cwd: string): Promise<string | null> {
  try {
    return await text(args, cwd);
  } catch {
    return null;
  }
}

async function isClean(worktreePath: string): Promise<boolean> {
  const status = await text(['status', '--porcelain=v1', '-z', '--untracked-files=all'], worktreePath);
  return status.length === 0;
}

async function contentAlreadyInBase(baseRepo: string, head: string, base: string): Promise<boolean> {
  try {
    const budget = createReadOnlyGitBudget();
    await assertMergeTreeRunsNoProgram(baseRepo, budget);
    const { stdout } = await gitExec(
      ['merge-tree', '--write-tree', '--no-messages', head, base],
      baseRepo,
      readOnlyGitOptions(budget),
    );
    const mergedTree = stdout.split(/\r?\n/, 1)[0]?.trim();
    return !!mergedTree && mergedTree === (await text(['rev-parse', `${base}^{tree}`], baseRepo));
  } catch (error) {
    if (!(error instanceof GitExecError) || error.exitCode !== 1) {
      log.warn('[merged-refresh] merge-tree unavailable:', error instanceof Error ? error.message : String(error));
    }
    return false;
  }
}

async function baseContainsWorkingDirectory(baseRepo: string, base: string, root: string, cwd: string): Promise<boolean> {
  const relative = path.relative(root, cwd);
  if (!relative) return true;
  if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return false;
  const treePath = relative.split(path.sep).join('/');
  return await optionalText(['cat-file', '-t', `${base}:${treePath}`], baseRepo) === 'tree';
}

async function wouldOverwriteIgnoredFiles(worktreePath: string, head: string, base: string): Promise<boolean> {
  const { stdout } = await gitExec(
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], worktreePath, localOpts,
  );
  const normalize = (file: string) => file.replace(/\/$/, '').normalize('NFC').toLowerCase();
  const ignored = new Set(stdout.split('\0').filter(Boolean).map(normalize));
  if (!ignored.size) return false;
  const changes = await gitExec(['diff', '--no-renames', '--name-only', '-z', head, base, '--'], worktreePath, localOpts);
  const changed = new Set(changes.stdout.split('\0').filter(Boolean).map(normalize));
  const hasAncestorIn = (file: string, paths: ReadonlySet<string>): boolean => {
    for (let end = file.lastIndexOf('/'); end > 0; end = file.lastIndexOf('/', end - 1)) {
      if (paths.has(file.slice(0, end))) return true;
    }
    return false;
  };
  for (const file of ignored) if (changed.has(file) || hasAncestorIn(file, changed)) return true;
  for (const file of changed) if (hasAncestorIn(file, ignored)) return true;
  return false;
}

export async function refreshMergedTaskBranch(input: {
  baseRepo: string;
  worktreePath: string;
  branch: string;
  canMoveBranch: () => boolean;
  readWorkingDirectories: () => Promise<readonly string[] | null>;
  fetchBudgetMs?: number;
}): Promise<MergedBranchRefreshResult> {
  const { baseRepo, worktreePath, branch } = input;
  try {
    if ((await optionalText(['symbolic-ref', '-q', 'HEAD'], worktreePath)) !== `refs/heads/${branch}`) {
      return { refreshed: false, reason: 'head-not-on-branch' };
    }
    if (!(await isClean(worktreePath))) return { refreshed: false, reason: 'uncommitted-changes' };
    if (!input.canMoveBranch()) return { refreshed: false, reason: 'manual-restore' };

    const source = await resolveFreshSourceBranch(baseRepo, branch, input.fetchBudgetMs ?? FETCH_BUDGET_MS);
    if (!source.sourceBranch.startsWith('refs/remotes/')) return { refreshed: false, reason: 'no-remote-base' };
    const baseRef = source.sourceBranch;

    return await withWorktreeResourceLock(worktreePath, async () => {
      if ((await optionalText(['symbolic-ref', '-q', 'HEAD'], worktreePath)) !== `refs/heads/${branch}`) {
        return { refreshed: false, reason: 'head-not-on-branch' } as const;
      }
      if (!(await isClean(worktreePath))) return { refreshed: false, reason: 'uncommitted-changes' } as const;
      const previousHead = await text(['rev-parse', '--verify', 'HEAD^{commit}'], worktreePath);
      const base = await text(['rev-parse', '--verify', `${baseRef}^{commit}`], baseRepo);
      if (previousHead === base) return { refreshed: false, reason: 'already-current' } as const;
      if (!(await contentAlreadyInBase(baseRepo, previousHead, base))) {
        return { refreshed: false, reason: 'not-merged' } as const;
      }
      const workingDirectories = await input.readWorkingDirectories();
      if (!workingDirectories?.length) return { refreshed: false, reason: 'working-directory-not-in-base' } as const;
      for (const cwd of new Set(workingDirectories)) {
        if (!(await baseContainsWorkingDirectory(baseRepo, base, worktreePath, cwd))) {
          return { refreshed: false, reason: 'working-directory-not-in-base' } as const;
        }
      }
      if (await wouldOverwriteIgnoredFiles(worktreePath, previousHead, base)) {
        return { refreshed: false, reason: 'ignored-file-collision' } as const;
      }
      if (!input.canMoveBranch()) return { refreshed: false, reason: 'manual-restore' } as const;
      await gitExec(['reset', '--keep', base], worktreePath, { ...localOpts, repairSafeDirectory: false });
      if (await optionalText(['config', '--get', `branch.${branch}.remote`], worktreePath)) {
        await gitExec(['branch', '--unset-upstream', branch], worktreePath, localOpts).catch((error) => {
          log.warn('[merged-refresh] unset upstream failed:', error instanceof Error ? error.message : String(error));
        });
      }
      const baseLabel = baseRef.slice('refs/remotes/'.length);
      log.info(
        `[merged-refresh] ${worktreePath}: ${branch} moved from ${previousHead.slice(0, 12)} to ${baseLabel} ${base.slice(0, 12)}`,
      );
      return { refreshed: true, baseRef, baseLabel, head: base, previousHead } as const;
    });
  } catch (error) {
    log.warn('[merged-refresh] skipped after git error:', error instanceof Error ? error.message : String(error));
    return { refreshed: false, reason: 'git-error' };
  }
}
