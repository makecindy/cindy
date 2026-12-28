import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { withWorktreeGitAdmission, gitExec, GitExecError } from '../worktree/gitExec';
import { gitPathOutput } from '../worktree/gitPathOutput';
import { buildCommitMessage, type SnapshotMeta } from './snapshotTrailers';
import { getHead } from './gitSnapshotService';
import { enqueueGitRepoWrite } from './gitRepoWriteQueue';
import { isolatedGitExec, readConfiguredFilterDrivers } from './isolatedGitExec';
import {
  assertSafeMaterializedCheckout,
  type SnapshotCheckoutCommitTarget,
  type SnapshotCheckoutGitExec,
} from './snapshotCheckoutSafety';
import type { CodexRewindPlan } from './codexFileRewindPlanner';

export class CodexFileRewindExecutionError extends Error {
  constructor(readonly code: 'REWIND_GIT_CONFLICT' | 'REWIND_GIT_FAILED', message: string, readonly conflictFiles?: string[]) { super(message); this.name = 'CodexFileRewindExecutionError'; }
}

export interface CodexFileRewindExecutionResult {
  repoRoot: string; rollbackId: string; protectRef: string; rollbackCommit: string | null; revertedCommits: string[]; skippedCommits: string[];
}

type CompletedCodexFileRewindExecutionResult = CodexFileRewindExecutionResult & { rollbackCommit: string };

interface CodexFileRewindExecutorDeps { beforeWrite?: () => void; gitExec: SnapshotCheckoutGitExec; getHead: (repoRoot: string) => Promise<string>; createRollbackId: () => string; }
export interface CodexFileRewindLockedRollbackHooks<T> {
  commitThreadRollback: (execution: CodexFileRewindExecutionResult | null) => Promise<T>;
  onCompensationError?: (error: unknown, execution: CompletedCodexFileRewindExecutionResult) => void;
}

const defaultDeps: CodexFileRewindExecutorDeps = { gitExec: isolatedGitExec, getHead, createRollbackId: randomUUID };
const BLOCKED_GIT_STATE_MARKERS = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'] as const;
const GITFILE_MAX_BYTES = 64 * 1024;

export async function executeCodexFileRewindPlan(plan: CodexRewindPlan, deps: Partial<CodexFileRewindExecutorDeps> = {}): Promise<CodexFileRewindExecutionResult | null> {
  if (plan.mode !== 'file-rewind') return null;
  return enqueueGitRepoWrite(plan.repoRoot, () => executeCodexFileRewindPlanLocked(plan, deps));
}

export async function executeCodexFileRewindPlanWithThreadRollback<T>(
  plan: CodexRewindPlan,
  sessionId: string,
  hooks: CodexFileRewindLockedRollbackHooks<T>,
  deps: Partial<CodexFileRewindExecutorDeps> = {},
): Promise<{ fileRewind: CodexFileRewindExecutionResult | null; threadRollback: T }> {
  if (plan.mode !== 'file-rewind') {
    return { fileRewind: null, threadRollback: await hooks.commitThreadRollback(null) };
  }

  const execute = async () => {
    deps.beforeWrite?.();
    const fileRewind = await executeCodexFileRewindPlanLocked(plan, deps);
    try {
      deps.beforeWrite?.();
      return { fileRewind, threadRollback: await hooks.commitThreadRollback(fileRewind) };
    } catch (err) {
      if (fileRewind.rollbackCommit) {
        const completedExecution = { ...fileRewind, rollbackCommit: fileRewind.rollbackCommit };
        try {
          deps.beforeWrite?.();
          await compensateCodexFileRewindExecutionLocked(completedExecution, sessionId, deps);
        } catch (compErr) {
          hooks.onCompensationError?.(compErr, completedExecution);
        }
      }
      throw err;
    }
  };
  return enqueueGitRepoWrite(plan.repoRoot, () => deps.beforeWrite ? withWorktreeGitAdmission(deps.beforeWrite, execute) : execute());
}

async function executeCodexFileRewindPlanLocked(plan: Extract<CodexRewindPlan, { mode: 'file-rewind' }>, deps: Partial<CodexFileRewindExecutorDeps>): Promise<CodexFileRewindExecutionResult> {
  const d = { ...defaultDeps, ...deps };
  const rollbackId = d.createRollbackId();
  const protectRef = `refs/xdt/pre-rollback/${rollbackId}`;

  if (await d.getHead(plan.repoRoot) !== plan.currentHead) throw new CodexFileRewindExecutionError('REWIND_GIT_FAILED', 'Git HEAD 已变化，已中止 Codex 文件 rewind');
  await ensureCleanWorktree(plan.repoRoot, d);
  await assertSafeRevertCommits(plan.repoRoot, plan.currentHead, plan.revertCommitsNewestFirst, d);
  try {
    await d.gitExec(['update-ref', protectRef, 'HEAD'], plan.repoRoot);
  } catch (err) {
    throw toRewindGitFailed(err);
  }

  const applied = await applyProtectedReverts(plan.repoRoot, protectRef, plan.revertCommitsNewestFirst, 'Codex 文件 rewind 遇到 Git 冲突，已中止，当前工作区未改变', d);
  const revertedCommits = plan.revertCommitsNewestFirst.filter((commit) => !applied.skippedCommits.includes(commit));
  if (revertedCommits.length === 0 || !(await hasStagedChanges(plan.repoRoot, d))) {
    await abortAndDeleteProtectRef(plan.repoRoot, protectRef, d);
    return { repoRoot: plan.repoRoot, rollbackId, protectRef, rollbackCommit: null, revertedCommits: [], skippedCommits: applied.skippedCommits.length ? applied.skippedCommits : [...plan.revertCommitsNewestFirst] };
  }

  const rollbackCommit = await commitProtectedRewind(plan.repoRoot, 'Codex rewind files', { sessionId: plan.sessionId, kind: 'rollback', rollbackId, rollbackTarget: plan.targetMessageClientId, reverts: revertedCommits, protectRef, branch: plan.currentBranch }, protectRef, d);

  return { repoRoot: plan.repoRoot, rollbackId, protectRef, rollbackCommit, revertedCommits, skippedCommits: applied.skippedCommits };
}

export async function compensateCodexFileRewindExecution(execution: CodexFileRewindExecutionResult | null, sessionId: string, deps: Partial<CodexFileRewindExecutorDeps> = {}): Promise<void> {
  if (!execution?.rollbackCommit) return;
  const completedExecution = { ...execution, rollbackCommit: execution.rollbackCommit };
  await enqueueGitRepoWrite(execution.repoRoot, () => compensateCodexFileRewindExecutionLocked(completedExecution, sessionId, deps));
}

async function compensateCodexFileRewindExecutionLocked(execution: CompletedCodexFileRewindExecutionResult, sessionId: string, deps: Partial<CodexFileRewindExecutorDeps>): Promise<void> {
  const d = { ...defaultDeps, ...deps };
  const rollbackId = d.createRollbackId();
  const protectRef = `refs/xdt/pre-undo-rollback/${rollbackId}`;

  await ensureCleanWorktree(execution.repoRoot, d);
  await assertSafeRevertCommits(execution.repoRoot, await d.getHead(execution.repoRoot), [execution.rollbackCommit], d);
  try {
    await d.gitExec(['update-ref', protectRef, 'HEAD'], execution.repoRoot);
  } catch (err) {
    throw toRewindGitFailed(err);
  }
  await applyProtectedReverts(execution.repoRoot, protectRef, [execution.rollbackCommit], 'Codex 文件 rewind 补偿遇到 Git 冲突，已中止', d);
  if (!(await hasStagedChanges(execution.repoRoot, d))) { await abortAndDeleteProtectRef(execution.repoRoot, protectRef, d); return; }

  await commitProtectedRewind(execution.repoRoot, 'Codex rewind compensation', { sessionId, kind: 'rollback-undo', rollbackId, rollbackTarget: execution.rollbackCommit, reverts: [execution.rollbackCommit], protectRef }, protectRef, d);
}

async function applyProtectedReverts(repoRoot: string, protectRef: string, commitsNewestFirst: readonly string[], conflictMessage: string, deps: CodexFileRewindExecutorDeps): Promise<{ skippedCommits: string[]; conflictFiles?: string[] }> {
  let applied: Awaited<ReturnType<typeof applyRevertsNoCommit>>;
  try { applied = await applyRevertsNoCommit(repoRoot, commitsNewestFirst, deps); } catch (err) { await abortAndDeleteProtectRef(repoRoot, protectRef, deps); throw err; }
  if (!applied.conflictFiles) return applied;
  await abortAndDeleteProtectRef(repoRoot, protectRef, deps);
  throw new CodexFileRewindExecutionError('REWIND_GIT_CONFLICT', conflictMessage, applied.conflictFiles);
}

async function applyRevertsNoCommit(repoRoot: string, commitsNewestFirst: readonly string[], deps: CodexFileRewindExecutorDeps): Promise<{ skippedCommits: string[]; conflictFiles?: string[] }> {
  const skippedCommits: string[] = [];
  for (const commit of commitsNewestFirst) {
    try {
      await deps.gitExec(['revert', '--no-commit', commit], repoRoot);
    } catch (err) {
      const conflictFiles = await safeListConflictFiles(repoRoot, deps);
      if (conflictFiles.length > 0 || isConflictError(err)) return { skippedCommits, conflictFiles };
      if (isEmptyRevertError(err)) {
        await deps.gitExec(['revert', '--quit'], repoRoot).catch(() => undefined); skippedCommits.push(commit); continue;
      }
      await abortRevert(repoRoot, deps);
      throw toRewindGitFailed(err);
    }
  }
  return { skippedCommits };
}

async function commitXdtRewind(repoRoot: string, label: string, meta: SnapshotMeta, deps: CodexFileRewindExecutorDeps): Promise<string> {
  await deps.gitExec(['commit', '--no-verify', '--no-gpg-sign', '-m', buildCommitMessage(label, meta)], repoRoot);
  return deps.getHead(repoRoot);
}

async function commitProtectedRewind(repoRoot: string, label: string, meta: SnapshotMeta, protectRef: string, deps: CodexFileRewindExecutorDeps): Promise<string> {
  try { return await commitXdtRewind(repoRoot, label, meta, deps); } catch (err) { await abortAndDeleteProtectRef(repoRoot, protectRef, deps); throw toRewindGitFailed(err); }
}

async function abortAndDeleteProtectRef(repoRoot: string, protectRef: string, deps: CodexFileRewindExecutorDeps): Promise<void> {
  await abortRevert(repoRoot, deps); await resetToProtectRef(repoRoot, protectRef, deps); await deleteProtectRef(repoRoot, protectRef, deps);
}

async function abortRevert(repoRoot: string, deps: CodexFileRewindExecutorDeps): Promise<void> {
  await deps.gitExec(['revert', '--abort'], repoRoot).catch(() => undefined);
}

async function resetToProtectRef(repoRoot: string, protectRef: string, deps: CodexFileRewindExecutorDeps): Promise<void> {
  await deps.gitExec(['reset', '--merge', protectRef], repoRoot).catch(() => undefined);
}

async function deleteProtectRef(repoRoot: string, protectRef: string, deps: CodexFileRewindExecutorDeps): Promise<void> {
  await deps.gitExec(['update-ref', '-d', protectRef], repoRoot).catch(() => undefined);
}

async function ensureCleanWorktree(repoRoot: string, deps: CodexFileRewindExecutorDeps): Promise<void> {
  try {
    await ensureNoActiveGitOperation(repoRoot, deps);
    const { stdout } = await deps.gitExec(['status', '--porcelain=v1', '--untracked-files=no'], repoRoot);
    if (!stdout.trim()) return;
  } catch (err) { throw toRewindGitFailed(err); }
  throw new CodexFileRewindExecutionError('REWIND_GIT_FAILED', 'Codex 文件 rewind 需要干净的 Git 工作区，请先提交、stash 或撤销当前改动');
}

function hasGitDirEnvOverride(): boolean {
  return Object.keys(process.env).some(
    (key) => /^(?:GIT_DIR|GIT_COMMON_DIR)$/i.test(key) && Boolean(process.env[key]?.trim()),
  );
}

async function resolveDirectGitDir(repoRoot: string): Promise<string | null> {
  if (hasGitDirEnvOverride()) return null;
  const dotGitPath = path.join(repoRoot, '.git');
  try {
    const stat = await fs.stat(dotGitPath);
    if (stat.isDirectory()) return path.resolve(dotGitPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > GITFILE_MAX_BYTES) return null;
    const raw = await fs.readFile(dotGitPath, 'utf8');
    const match = /^gitdir: ([^\r\n\0]+)\r?\n?$/u.exec(raw);
    if (!match) return null;
    const target = match[1];
    if (!target || target.startsWith(' ') || target.endsWith(' ')) return null;
    const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(repoRoot, target);
    const targetStat = await fs.stat(resolved);
    return targetStat.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

export async function findBlockedGitOperationMarker(
  repoRoot: string,
  runGitExec: CodexFileRewindExecutorDeps['gitExec'] = gitExec,
): Promise<string | null> {
  if (runGitExec === gitExec || runGitExec === isolatedGitExec) {
    const directGitDir = await resolveDirectGitDir(repoRoot);
    if (directGitDir) {
      const checks = await Promise.all(
        BLOCKED_GIT_STATE_MARKERS.map((marker) => pathExists(path.join(directGitDir, marker))),
      );
      const hitIndex = checks.findIndex(Boolean);
      return hitIndex >= 0 ? BLOCKED_GIT_STATE_MARKERS[hitIndex] : null;
    }
  }
  const { stdout } = await runGitExec(
    ['rev-parse', ...BLOCKED_GIT_STATE_MARKERS.flatMap((marker) => ['--git-path', marker])],
    repoRoot,
  );
  const paths = gitPathOutput(stdout).split(process.platform === 'win32' ? /\r?\n/ : /\n/);
  const usable = stdout.endsWith('\n')
    && paths.length === BLOCKED_GIT_STATE_MARKERS.length
    && paths.every((value, index) => value.length > 0 && !value.includes('\0') && path.basename(value) === BLOCKED_GIT_STATE_MARKERS[index]);
  if (usable) {
    const resolvedPaths = paths.map((value) => (path.isAbsolute(value) ? path.resolve(value) : path.resolve(repoRoot, value)));
    const checks = await Promise.all(resolvedPaths.map((markerPath) => pathExists(markerPath)));
    const hitIndex = checks.findIndex(Boolean);
    return hitIndex >= 0 ? BLOCKED_GIT_STATE_MARKERS[hitIndex] : null;
  }
  for (const marker of BLOCKED_GIT_STATE_MARKERS) {
    const markerPath = await resolveGitInternalPath(repoRoot, marker, runGitExec);
    if (markerPath && (await pathExists(markerPath))) {
      return marker;
    }
  }
  return null;
}

async function ensureNoActiveGitOperation(repoRoot: string, deps: CodexFileRewindExecutorDeps): Promise<void> {
  if (await findBlockedGitOperationMarker(repoRoot, deps.gitExec)) {
    throw new CodexFileRewindExecutionError('REWIND_GIT_FAILED', 'Codex 文件 rewind 需要 Git 仓库没有进行中的 merge/rebase/cherry-pick/revert，请先完成或中止当前 Git 操作');
  }
}

async function resolveGitInternalPath(repoRoot: string, marker: string, runGitExec: CodexFileRewindExecutorDeps['gitExec']): Promise<string | null> {
  const { stdout } = await runGitExec(['rev-parse', '--git-path', marker], repoRoot);
  const gitPath = gitPathOutput(stdout).trim();
  if (!gitPath) return null;
  return path.isAbsolute(gitPath) ? path.resolve(gitPath) : path.resolve(repoRoot, gitPath);
}

async function pathExists(filePath: string): Promise<boolean> {
  return fs.access(filePath).then(
    () => true,
    () => false,
  );
}

async function hasStagedChanges(repoRoot: string, deps: CodexFileRewindExecutorDeps): Promise<boolean> {
  try {
    await deps.gitExec(['diff', '--cached', '--quiet'], repoRoot); return false;
  } catch (err) {
    if (err instanceof GitExecError && err.exitCode === 1) return true;
    throw toRewindGitFailed(err);
  }
}

async function safeListConflictFiles(repoRoot: string, deps: CodexFileRewindExecutorDeps): Promise<string[]> {
  try {
    const { stdout } = await deps.gitExec(['diff', '--name-only', '--diff-filter=U'], repoRoot);
    return stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}

function isConflictError(err: unknown): boolean {
  if (!(err instanceof GitExecError)) return false;
  const text = `${err.stderr}\n${err.stdout}`;
  return /conflict|CONFLICT|could not revert|after resolving the conflicts/i.test(text);
}

function isEmptyRevertError(err: unknown): boolean {
  if (!(err instanceof GitExecError)) return false;
  const text = `${err.stderr}\n${err.stdout}`;
  return /nothing to commit|is empty|previous .* is now empty|empty commit set/i.test(text);
}

async function assertSafeRevertCommits(
  repoRoot: string,
  currentHead: string,
  commitsNewestFirst: readonly string[],
  deps: CodexFileRewindExecutorDeps,
): Promise<void> {
  const targets: SnapshotCheckoutCommitTarget[] = [];
  const allAffected = new Set<string>();
  const priorTopologyPaths = new Set<string>();
  let activeFilters: ReadonlySet<string> | undefined;
  let mayRelocatePaths = false;
  try {
    for (const commit of commitsNewestFirst) {
      const historical = await readRevertTreeChanges(repoRoot, ['-m', '--first-parent', '--root', commit], deps);
      if (historical.paths.length === 0) continue;
      const revert = { added: historical.removed, removed: historical.added };
      activeFilters ??= await readConfiguredFilterDrivers(repoRoot);
      const current = commit === currentHead ? { added: [], removed: [] } :
        await readRevertTreeChanges(repoRoot, ['--diff-filter=AD', commit, currentHead], deps);
      const currentAdds = [...current.added, ...priorTopologyPaths];
      const currentRemoves = [...current.removed, ...priorTopologyPaths];
      mayRelocatePaths ||= (
        mayRelocateAddedPath(revert.added, currentRemoves, currentAdds)
        || mayRelocateAddedPath(currentAdds, revert.removed, revert.added)
      );
      if (activeFilters.size > 0 && mayRelocatePaths) {
        throw new Error('Codex 文件 rewind 无法确认目录重命名后的 Git 过滤路径，已在写入前中止');
      }
      const affected = new Set(historical.paths);
      const possibleDestinations = currentRemoves.some((filePath) => affected.has(filePath)) ? currentAdds : [];
      const paths = [...affected, ...possibleDestinations];
      for (const filePath of paths) allAffected.add(filePath);
      for (const filePath of [...revert.added, ...revert.removed, ...possibleDestinations]) priorTopologyPaths.add(filePath);
      targets.push({ commit, paths });
      const parentCommit = await resolveParentCommit(repoRoot, commit, deps);
      if (parentCommit) targets.push({ commit: parentCommit, paths });
    }
    if (allAffected.size === 0) return;
    targets.push({ commit: currentHead, paths: [...allAffected] });
    await assertSafeMaterializedCheckout(repoRoot, targets, deps.gitExec, activeFilters, mayRelocatePaths);
  } catch (err) {
    throw toRewindGitFailed(err);
  }
}

async function readRevertTreeChanges(repoRoot: string, refs: readonly string[], deps: CodexFileRewindExecutorDeps) {
  const { stdout } = await deps.gitExec(
    ['diff-tree', '--no-commit-id', '--name-status', '--no-renames', '-r', '-z', ...refs], repoRoot,
  );
  const paths: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const fields = stdout.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, filePath] = [fields[i], fields[i + 1]];
    paths.push(filePath);
    if (status === 'A') added.push(filePath);
    if (status === 'D') removed.push(filePath);
  }
  return { paths, added, removed };
}

function mayRelocateAddedPath(otherAdded: readonly string[], removed: readonly string[], added: readonly string[]): boolean {
  if (!otherAdded.length || !removed.length || !added.length) return false;
  const addedDirs = new Set(added.map((filePath) => path.posix.dirname(filePath)));
  const possibleSources = new Set<string>();
  for (const filePath of removed) {
    const dir = path.posix.dirname(filePath);
    if (addedDirs.size === 1 && addedDirs.has(dir)) continue;
    for (let ancestor = dir; ancestor !== '.'; ancestor = path.posix.dirname(ancestor)) {
      possibleSources.add(ancestor);
    }
  }
  return otherAdded.some((filePath) => {
    for (let dir = path.posix.dirname(filePath); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (possibleSources.has(dir)) return true;
    }
    return false;
  });
}

async function resolveParentCommit(
  repoRoot: string,
  commit: string,
  deps: CodexFileRewindExecutorDeps,
): Promise<string | null> {
  try {
    const { stdout } = await deps.gitExec(['rev-parse', '--verify', '--quiet', `${commit}^1^{commit}`], repoRoot);
    const parent = stdout.trim();
    return parent || null;
  } catch (err) {
    if (err instanceof GitExecError && (err.exitCode === 1 || err.exitCode === 128)) {
      return null;
    }
    throw toRewindGitFailed(err);
  }
}

function toRewindGitFailed(err: unknown): CodexFileRewindExecutionError {
  if (err instanceof CodexFileRewindExecutionError) return err;
  return new CodexFileRewindExecutionError('REWIND_GIT_FAILED', err instanceof Error ? err.message : String(err));
}
