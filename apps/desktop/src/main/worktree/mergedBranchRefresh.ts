/**
 * 发消息时自动重建被回收的 worktree 之后，若旧工作已经全部进了最新默认分支、目录里也
 * 没有未提交的改动，就把任务分支移到最新默认分支：对用户来说相当于从最新主分支重新开始，
 * 而不是回到一个早已合并、基底过时的旧分支上继续。
 *
 * 判断「已合并」只看内容：把任务分支三方合并进最新默认分支，结果树与默认分支的树完全
 * 相同，说明分支上的改动都已在默认分支里（普通合并、快进、squash 与 rebase 合并都成立）。
 * 任何一步拿不准（取不到远端、有改动、合并有冲突、HEAD 不在任务分支上）都保持原分支不动，
 * 最坏结果就是照旧恢复原分支，不丢任何东西。移动分支用 `reset --keep`：不跑 hook，
 * 本地有改动时 Git 自己拒绝；旧提交仍在分支 reflog 里。
 */

import path from 'node:path';
import { gitExec, GitExecError } from './gitExec';
import { resolveFreshSourceBranch } from './freshBase';
import { assertMergeTreeRunsNoProgram, createReadOnlyGitBudget, readOnlyGitOptions } from './readOnlyGit';
import { withWorktreeResourceLock } from './resourceLock';
import { createLogger } from '../logger';

const log = createLogger('worktreeMergedRefresh');

/** 发送路径上的网络等待上限；超时退本地远端引用（可能过期，那就多半判不出已合并而保持原分支）。 */
const FETCH_BUDGET_MS = 8_000;

const localOpts = { extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } };

export type MergedBranchRefreshResult =
  | {
      refreshed: true;
      /** 完整远端引用，如 `refs/remotes/origin/main`。 */
      baseRef: string;
      /** 给人和模型看的短名，如 `origin/main`。 */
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

/** 分支上的改动都已在 base 里：合并进 base 不产生任何变化。冲突或旧版 Git 一律按「未合并」。 */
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

/**
 * 调用方须持有该会话的 worktree 恢复互斥（restore.ts 在同一次自愈里调用），保证没有
 * 并发发送在此期间启动 Agent。网络 fetch 不占 worktree 资源锁；检查与移动分支在锁内完成。
 */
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
    // 先做便宜的本地判断，不满足就不必联网。
    if ((await optionalText(['symbolic-ref', '-q', 'HEAD'], worktreePath)) !== `refs/heads/${branch}`) {
      return { refreshed: false, reason: 'head-not-on-branch' };
    }
    if (!(await isClean(worktreePath))) return { refreshed: false, reason: 'uncommitted-changes' };
    if (!input.canMoveBranch()) return { refreshed: false, reason: 'manual-restore' };

    const source = await resolveFreshSourceBranch(baseRepo, branch, input.fetchBudgetMs ?? FETCH_BUDGET_MS);
    if (!source.sourceBranch.startsWith('refs/remotes/')) return { refreshed: false, reason: 'no-remote-base' };
    const baseRef = source.sourceBranch;

    return await withWorktreeResourceLock(worktreePath, async () => {
      // 联网期间状态可能变化：锁内重新确认全部前提。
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
      // 旧上游指向已合并的远端分支：保留它会让状态显示「已分叉」、推送被拒。新工作推送时再设。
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
