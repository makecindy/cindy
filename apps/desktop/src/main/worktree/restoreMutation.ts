/**
 * worktree 恢复（P1，对齐 Codex Desktop 的 snapshot-restore 思路）：
 * 会话的 worktree 被回收后（删除/归档/历史误删），从保留的 `cindy/<name>`
 * 或历史 `xdt/<name>` 分支重建
 * worktree，并把回收时留下的内容快照（refs/xdt/snapshots/<sessionId>，见 dirty.ts）
 * apply 回去，一键恢复到回收前的状态。
 *
 * 数据来源：sessions.worktree_path（回收时刻意不清，见 worktreeStore.del 注释）。
 * 路径必须能解析为 `<baseRepo>/.cindy-worktrees/<name>` 或历史
 * `<baseRepo>/.xdt-worktrees/<name>` 托管形态，其它一律按 no-worktree
 * 处理——绝不对非托管路径做 git 写操作。
 */

import {
  clearSnapshotRef,
  getRestorableAutoStashSha,
  getRestorableSnapshotSha,
  markSnapshotConsumed,
} from './dirty';
import { gitExec, GitExecError } from './gitExec';
import { ensureManagedWorktreeExcluded } from './managedWorktreeExclude';
import {
  buildMultiboxGitEnv,
  buildMultiboxRestoreArgs,
  deferCarriedMultiboxConfig,
  logMultiboxAddResult,
  parseMultiboxAddResult,
  shouldUseMultibox,
} from './multibox';
import { withMultiboxHeavyOpQueue } from './worktreeConcurrency';
import { applyWorktreeIncludeFile } from './includePatternsEngine';
import { pathKey } from './liveSessionRefs';
import { copyClaudeSiviDirs } from './WorktreeManager';
import { clearBackgroundCheckoutFailure } from './backgroundCheckoutFailure';
import {
  findPendingSnapshot,
  type getWorktreeRestorePlan,
  localBranchRef,
  originBranchRef,
  parseManagedWorktreePath,
  type ParsedManagedPath,
} from './restorePlanCore';
import * as store from './worktreeStore';
import { createLogger } from '../logger';

import type { WorktreeMeta } from './types';

const log = createLogger('worktreeRestore');

interface RestoredWorktreeExtras {
  multibox?: boolean;
  multiboxEnv?: Record<string, string>;
  multiboxWarnings?: string[];
}

const pendingRestoredExtras = new Map<string, RestoredWorktreeExtras>();

function pendingExtrasKey(sessionId: string, worktreePath: string, owner: string): string {
  return JSON.stringify([owner, sessionId, pathKey(worktreePath)]);
}

export interface WorktreeRestoreResult {
  ok: boolean;
  /** ok=true 时：脏内容快照是否成功 apply（无快照时为 true）。 */
  snapshotApplied?: boolean;
  /** ok=false 时的稳定原因；renderer 侧负责 i18n 映射。 */
  reason?: 'gone' | 'no-worktree' | 'git-error';
  /** 诊断细节，不直接展示为用户文案。 */
  detail?: string;
}

export async function refExists(baseRepo: string, ref: string): Promise<boolean> {
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', '--quiet', ref], baseRepo);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * PR cleanup may have removed the local managed branch while leaving its origin tracking ref.
 * Recreate only that exact local branch from the already-fetched tracking ref; restore never
 * performs network I/O, changes the primary checkout, or guesses a different commit.
 */
async function ensureLocalBranchForRestore(baseRepo: string, branch: string): Promise<void> {
  if (await refExists(baseRepo, localBranchRef(branch))) return;
  const remoteRef = originBranchRef(branch);
  if (!(await refExists(baseRepo, remoteRef))) {
    throw new Error(`restorable branch not found: ${branch}`);
  }
  try {
    await gitExec(['branch', branch, remoteRef], baseRepo);
  } catch (err) {
    // Another Cindy instance or manual recovery may have created it after our first probe.
    if (await refExists(baseRepo, localBranchRef(branch))) return;
    throw err;
  }
}

async function addRestoredWorktree(
  baseRepo: string,
  worktreePath: string,
  branch: string,
  snapshot?: string,
): Promise<RestoredWorktreeExtras> {
  await ensureManagedWorktreeExcluded(baseRepo, worktreePath);
  // Multibox also carries a local untracked .multibox.toml. If the pending stash holds
  // that path, defer only the just-copied base-identical config until snapshot apply.
  // Errors stay visible, never retried as a plain `git worktree add`.
  if (await shouldUseMultibox(baseRepo, { purpose: 'restore' })) {
    const { stdout } = await withMultiboxHeavyOpQueue(
      () => gitExec(buildMultiboxRestoreArgs(worktreePath, branch), baseRepo, { extraEnv: buildMultiboxGitEnv() }),
      { baseRepo },
    );
    const parsed = parseMultiboxAddResult(stdout);
    logMultiboxAddResult(worktreePath, stdout, parsed);
    if (snapshot) await deferCarriedMultiboxConfig(baseRepo, worktreePath, snapshot);
    const multiboxEnv = parsed && Object.keys(parsed.environment).length > 0 ? parsed.environment : undefined;
    const multiboxWarnings = parsed && parsed.warnings.length > 0 ? parsed.warnings : undefined;
    return {
      multibox: true,
      ...(multiboxEnv ? { multiboxEnv } : {}),
      ...(multiboxWarnings ? { multiboxWarnings } : {}),
    };
  }
  const addArgs = ['-c', 'core.longpaths=true', 'worktree', 'add', worktreePath, branch];
  try {
    await gitExec(addArgs, baseRepo);
  } catch (err) {
    if (!(err instanceof GitExecError) || !/filename too long|core\.longpaths/i.test(err.stderr)) {
      throw err;
    }
    await gitExec(['config', '--global', 'core.longpaths', 'true']);
    await gitExec(addArgs, baseRepo);
  }
  return {};
}

async function applyPendingSnapshot(
  baseRepo: string,
  worktreePath: string,
  sessionId: string,
  worktreeName: string,
): Promise<boolean> {
  const pending = await findPendingSnapshot({ getRestorableSnapshotSha, getRestorableAutoStashSha }, baseRepo, sessionId, worktreeName);
  if (!pending) return true;
  try {
    // stash-form commit 可直接 apply，不依赖 stash 栈。ref 在成功 apply 后清理：
    // 内容已回到 worktree，后续再次回收如果仍 dirty 会生成新的 snapshot。
    await gitExec(['stash', 'apply', pending.sha], worktreePath);
    if (pending.source === 'snapshot') {
      await clearSnapshotRef(baseRepo, sessionId);
    }
    await markSnapshotConsumed(baseRepo, sessionId, pending.sha);
    return true;
  } catch (err) {
    log.warn(
      `[restore] snapshot apply failed for ${worktreePath} (${pending.sha.slice(0, 12)}):`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

function restoredWorktreeMeta(
  sessionId: string,
  parsed: ParsedManagedPath,
  worktreePath: string,
  branch: string,
  extras?: RestoredWorktreeExtras,
): WorktreeMeta {
  return {
    sessionId,
    name: parsed.name,
    path: worktreePath,
    baseRepo: parsed.baseRepo,
    branch,
    // 原始 sourceBranch 在回收时随 store 条目丢失,恢复后以自身分支占位
    // (仅影响 UI 显示,不参与任何 git 操作)。
    sourceBranch: branch,
    createdAt: new Date().toISOString(),
    ...(extras?.multibox ? { multibox: true } : {}),
    ...(extras?.multiboxEnv ? { multiboxEnv: extras.multiboxEnv } : {}),
    ...(extras?.multiboxWarnings?.length ? { multiboxWarnings: extras.multiboxWarnings } : {}),
  };
}

async function finishRestoredWorktree(
  sessionId: string,
  parsed: ParsedManagedPath,
  worktreePath: string,
  branch: string,
  extras?: RestoredWorktreeExtras,
): Promise<void> {
  await copyClaudeSiviDirs(parsed.baseRepo, worktreePath, {
    overwriteExisting: false,
  }).catch((err) => {
    log.warn(
      `[restore] copy .claude/.sivi failed for ${worktreePath}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  await applyWorktreeIncludeFile(parsed.baseRepo, worktreePath, {
    overwriteExisting: false,
  }).catch((err) => {
    log.warn(
      `[restore] apply worktree include files failed for ${worktreePath}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  await store.set(sessionId, restoredWorktreeMeta(sessionId, parsed, worktreePath, branch, extras));
}

/**
 * 一键恢复：用 Store 保存的精确分支，或唯一命中的 cindy/* / xdt/* 分支重建，
 * 然后 apply 内容快照并重新登记 store。
 * 快照 apply 失败时保留目录与快照，但移除 store 登记，避免后续回收把新编辑
 * 覆盖到同一个 snapshot ref；重试成功后才恢复本地配置并重新登记。
 */
export async function restoreWorktreeFromPlan(
  sessionId: string, plan: Awaited<ReturnType<typeof getWorktreeRestorePlan>>,
  restoreRecordedWorktree: (sessionId: string, worktreePath: string) => Promise<boolean | null>,
  owner = '',
): Promise<WorktreeRestoreResult> {
  const { status } = plan;
  if ('worktreePath' in status && !plan.recordUnreadable) {
    try {
      const restored = await restoreRecordedWorktree(sessionId, status.worktreePath);
      if (restored !== null) return { ok: restored, snapshotApplied: restored, ...(restored ? {} : { reason: 'git-error' as const }) };
    } catch (error) {
      return { ok: false, reason: 'git-error', detail: error instanceof Error ? error.message : String(error) };
    }
  }
  if (status.state === 'present') {
    if (plan.recordUnreadable) return { ok: true, snapshotApplied: status.hasSnapshot === false };
    const parsed = plan.parsed ?? parseManagedWorktreePath(status.worktreePath);
    if (!parsed) return { ok: true, snapshotApplied: true };
    const extrasKey = pendingExtrasKey(sessionId, status.worktreePath, owner);
    if (!status.hasSnapshot) {
      if (!store.get(sessionId) && plan.branch) {
        const extras = pendingRestoredExtras.get(extrasKey);
        await finishRestoredWorktree(sessionId, parsed, status.worktreePath, plan.branch, extras);
        pendingRestoredExtras.delete(extrasKey);
      }
      return { ok: true, snapshotApplied: true };
    }
    if (!plan.branch) {
      log.warn(
        `[restore] preserved pending snapshot for ${status.worktreePath}: ` +
          'cannot confirm the expected managed HEAD branch',
      );
      return { ok: true, snapshotApplied: false };
    }
    const snapshotApplied = await applyPendingSnapshot(
      parsed.baseRepo,
      status.worktreePath,
      sessionId,
      parsed.name,
    );
    if (!snapshotApplied) {
      await store.del(sessionId);
      return { ok: true, snapshotApplied: false };
    }
    if (!store.get(sessionId) && plan.branch) {
      const extras = pendingRestoredExtras.get(extrasKey);
      await finishRestoredWorktree(sessionId, parsed, status.worktreePath, plan.branch, extras);
      pendingRestoredExtras.delete(extrasKey);
    }
    return { ok: true, snapshotApplied };
  }
  if (status.state !== 'restorable') {
    return { ok: false, reason: status.state === 'gone' ? 'gone' : 'no-worktree' };
  }
  const parsed = plan.parsed!;
  const branch = plan.branch!;
  let snapshotApplied: boolean;

  try {
    // 目录被手动删过时 git 元数据可能残留，先 prune 对账再 add。
    await gitExec(['worktree', 'prune'], parsed.baseRepo).catch(() => undefined);
    await ensureLocalBranchForRestore(parsed.baseRepo, branch);
    const pending = await findPendingSnapshot({ getRestorableSnapshotSha, getRestorableAutoStashSha }, parsed.baseRepo, sessionId, parsed.name);
    const restoredExtras = await addRestoredWorktree(parsed.baseRepo, status.worktreePath, branch, pending?.sha);
    const extrasKey = pendingExtrasKey(sessionId, status.worktreePath, owner);
    // 快照必须先于本地配置恢复：未跟踪文件可能同时命中 .claude/.sivi 或
    // .xdtworktreeinclude / .worktreeinclude，提前拷贝会让 git stash apply 因目标已存在而失败。
    snapshotApplied = await applyPendingSnapshot(
      parsed.baseRepo,
      status.worktreePath,
      sessionId,
      parsed.name,
    );
    if (!snapshotApplied) {
      if (restoredExtras.multibox || restoredExtras.multiboxEnv || restoredExtras.multiboxWarnings?.length) {
        pendingRestoredExtras.set(extrasKey, restoredExtras);
      } else {
        pendingRestoredExtras.delete(extrasKey);
      }
      await store.del(sessionId);
      return { ok: true, snapshotApplied: false };
    }
    await finishRestoredWorktree(sessionId, parsed, status.worktreePath, branch, restoredExtras);
    pendingRestoredExtras.delete(extrasKey);
    clearBackgroundCheckoutFailure(sessionId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[restore] worktree add failed for ${status.worktreePath}:`, msg);
    return { ok: false, reason: 'git-error', detail: msg };
  }

  log.info(
    `[restore] worktree restored at ${status.worktreePath} (session ${sessionId}, snapshotApplied=${snapshotApplied})`,
  );
  return { ok: true, snapshotApplied };
}
