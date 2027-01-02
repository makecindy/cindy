import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { createLogger } from '../logger';
import { withWorktreeGitAdmission, gitExec, GitExecError, type GitExecResult } from '../worktree/gitExec';
import {
  CodexFileRewindExecutionError,
  findBlockedGitOperationMarker,
} from './codexFileRewindExecutor';
import type { CodexRewindPlan, CodexFileRestorePlan } from './codexFileRewindPlanner';
import { enqueueGitRepoWrite } from './gitRepoWriteQueue';
import {
  chunkPathspecArgs,
  createShadowMarker,
  createShadowSavepoint,
  protectPreRollbackTree,
  withPathspecFile,
  writeWorktreeTreeForPaths,
  type CreateShadowMarkerInput,
  type CreateShadowSavepointInput,
  type ShadowSavepointResult,
} from './gitSnapshotService';
import { isSameOrInside, isStrictlyInside } from './pathContainment';
import { resolveSnapshotGitPath } from './snapshotFileFilter';
import { listPathsHiddenFromSnapshot } from './snapshotIgnoreRules';

const log = createLogger('git-snapshot');

export interface CodexFileRestoreExecutionResult {
  repoRoot: string;
  rollbackId: string;
  preRollbackCommit: string;
  preRollbackTree?: string;
  rollbackCommit: string | null;
  restoredFiles: string[];
  deletedFiles: string[];
  affectedPaths: string[];
}

interface CodexFileRestoreExecutorDeps {
  beforeWrite?: () => void;
  gitExec: (args: readonly string[], cwd?: string) => Promise<GitExecResult>;
  createRollbackId: () => string;
  createShadowSavepoint: (
    repoPath: string,
    input: CreateShadowSavepointInput,
  ) => Promise<ShadowSavepointResult>;
  createShadowMarker: (
    repoPath: string,
    input: CreateShadowMarkerInput,
  ) => Promise<string | null>;
  writeWorktreeTree: (repoPath: string, pathspecs: readonly string[]) => Promise<string>;
}

export interface CodexFileRestoreLockedRollbackHooks<T> {
  commitThreadRollback: (execution: CodexFileRestoreExecutionResult | null) => Promise<T>;
  onCompensationError?: (error: unknown, execution: CodexFileRestoreExecutionResult) => void;
}

const defaultDeps: CodexFileRestoreExecutorDeps = {
  gitExec,
  createRollbackId: randomUUID,
  createShadowSavepoint,
  createShadowMarker,
  writeWorktreeTree: writeWorktreeTreeForPaths,
};

export async function executeCodexFileRestorePlan(
  plan: CodexRewindPlan,
  deps: Partial<CodexFileRestoreExecutorDeps> = {},
): Promise<CodexFileRestoreExecutionResult | null> {
  if (plan.mode !== 'file-restore') return null;
  return enqueueGitRepoWrite(plan.repoRoot, () =>
    withPreRollbackProtection((protect) => executeCodexFileRestorePlanLocked(plan, deps, protect)));
}

export async function executeCodexFileRestorePlanWithThreadRollback<T>(
  plan: CodexRewindPlan,
  sessionId: string,
  hooks: CodexFileRestoreLockedRollbackHooks<T>,
  deps: Partial<CodexFileRestoreExecutorDeps> = {},
): Promise<{ fileRestore: CodexFileRestoreExecutionResult | null; threadRollback: T }> {
  if (plan.mode !== 'file-restore') {
    return { fileRestore: null, threadRollback: await hooks.commitThreadRollback(null) };
  }

  const execute = () => withPreRollbackProtection(async (protect) => {
    deps.beforeWrite?.();
    const fileRestore = await executeCodexFileRestorePlanLocked(plan, deps, protect);
    try {
      deps.beforeWrite?.();
      return { fileRestore, threadRollback: await hooks.commitThreadRollback(fileRestore) };
    } catch (err) {
      if (fileRestore.restoredFiles.length > 0 || fileRestore.deletedFiles.length > 0) {
        try {
          deps.beforeWrite?.();
          await compensateCodexFileRestoreExecutionLocked(fileRestore, sessionId, deps);
        } catch (compErr) {
          hooks.onCompensationError?.(compErr, fileRestore);
        }
      }
      throw err;
    }
  });
  return enqueueGitRepoWrite(plan.repoRoot, () => deps.beforeWrite ? withWorktreeGitAdmission(deps.beforeWrite, execute) : execute());
}

export async function compensateCodexFileRestoreExecution(
  execution: CodexFileRestoreExecutionResult | null,
  sessionId: string,
  deps: Partial<CodexFileRestoreExecutorDeps> = {},
): Promise<void> {
  if (!execution) return;
  if (execution.restoredFiles.length === 0 && execution.deletedFiles.length === 0) return;
  await enqueueGitRepoWrite(execution.repoRoot, () =>
    compensateCodexFileRestoreExecutionLocked(execution, sessionId, deps),
  );
}

type ProtectPreRollbackTree = (repoRoot: string, sessionId: string, tree: string) => Promise<void>;

async function withPreRollbackProtection<T>(run: (protect: ProtectPreRollbackTree) => Promise<T>): Promise<T> {
  let release: (() => Promise<void>) | undefined;
  try {
    return await run(async (repoRoot, sessionId, tree) => {
      release = await protectPreRollbackTree(repoRoot, sessionId, tree);
    });
  } finally {
    await release?.().catch((err: unknown) => {
      log.warn('[file-restore] temporary pre-rollback ref was not removed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

async function executeCodexFileRestorePlanLocked(
  plan: CodexFileRestorePlan,
  deps: Partial<CodexFileRestoreExecutorDeps>,
  protect: ProtectPreRollbackTree,
): Promise<CodexFileRestoreExecutionResult> {
  const d = { ...defaultDeps, ...deps };
  const rollbackId = d.createRollbackId();

  await ensureNoActiveGitOperation(plan.repoRoot, d);

  let preRollback: ShadowSavepointResult;
  try {
    preRollback = await d.createShadowSavepoint(plan.repoRoot, {
      sessionId: plan.sessionId,
      label: '回退前的工作区快照',
      meta: {
        kind: 'pre-rollback',
        rollbackId,
        rollbackTarget: plan.targetMessageClientId,
      },
    });
  } catch (err) {
    throw toRewindGitFailed(err);
  }
  const preRollbackCommit = preRollback.commit;
  if (!preRollbackCommit) {
    throw new CodexFileRewindExecutionError(
      'REWIND_GIT_FAILED',
      '回退前快照未产生提交，已中止文件回退',
    );
  }

  const affectedPaths = await collectAffectedPaths(plan, d);
  const base: CodexFileRestoreExecutionResult = {
    repoRoot: plan.repoRoot,
    rollbackId,
    preRollbackCommit,
    rollbackCommit: null,
    restoredFiles: [],
    deletedFiles: [],
    affectedPaths,
  };
  if (affectedPaths.length === 0) {
    return base;
  }

  const unprotectedSkips = new Set(preRollback.skippedFiles.map((file) => file.path));
  const unprotected: string[] = [];
  for (const p of affectedPaths) {
    if (!unprotectedSkips.has(p)) continue;
    const abs = resolveSnapshotGitPath(plan.repoRoot, p);
    if (!abs) continue;
    const stats = await fs.lstat(abs).catch(() => null);
    if (stats && !stats.isDirectory()) unprotected.push(p);
  }
  if (unprotected.length > 0) {
    throw new CodexFileRewindExecutionError(
      'REWIND_GIT_FAILED',
      `文件回退已中止:${unprotected.slice(0, 5).join('、')}${unprotected.length > 5 ? ' 等' : ''} 当前处于安全过滤范围(敏感路径/超大文件/嵌套仓库),回退前快照无法完整保护其内容,请先手动备份或移出这些文件后重试`,
    );
  }

  let preRollbackTree: string;
  let applied: WorktreeApplyResult;
  try {
    preRollbackTree = await d.writeWorktreeTree(plan.repoRoot, affectedPaths);
    await protect(plan.repoRoot, plan.sessionId, preRollbackTree);
  } catch (err) {
    throw toRewindGitFailed(err);
  }
  let writing = false;
  try {
    applied = await makeWorktreeMatchCommit(
      plan.repoRoot,
      plan.baselineCommit,
      affectedPaths,
      { ...d, beforeWrite: () => { d.beforeWrite?.(); writing = true; } },
      preRollbackTree,
      (paths) => listPathsHiddenFromSnapshot(plan.repoRoot, plan.baselineCommit, paths),
    );
  } catch (err) {
    if (writing) await makeWorktreeMatchCommit(plan.repoRoot, preRollbackTree, affectedPaths, d).catch(
      (healErr) => {
        log.warn('[file-restore] self-heal after failed restore also failed', {
          repoRoot: plan.repoRoot,
          rollbackId,
          error: healErr instanceof Error ? healErr.message : String(healErr),
        });
      },
    );
    throw toRewindGitFailed(err);
  }

  if (applied.restored.length === 0 && applied.deleted.length === 0) {
    return base;
  }

  const rollbackCommit = await d
    .createShadowMarker(plan.repoRoot, {
      sessionId: plan.sessionId,
      label: 'Codex rewind files',
      meta: {
        kind: 'rollback',
        rollbackId,
        rollbackTarget: plan.targetMessageClientId,
        reverts: plan.restoreCommitsNewestFirst.map((entry) => entry.commit),
        preRollbackCommit,
      },
    })
    .catch((err) => {
      log.warn('[file-restore] rollback marker failed (restore already applied)', {
        repoRoot: plan.repoRoot,
        rollbackId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });

  return {
    ...base,
    preRollbackTree,
    rollbackCommit,
    restoredFiles: applied.restored,
    deletedFiles: applied.deleted,
  };
}

async function compensateCodexFileRestoreExecutionLocked(
  execution: CodexFileRestoreExecutionResult,
  sessionId: string,
  deps: Partial<CodexFileRestoreExecutorDeps>,
): Promise<void> {
  const d = { ...defaultDeps, ...deps };
  await ensureNoActiveGitOperation(execution.repoRoot, d);
  try {
    await makeWorktreeMatchCommit(
      execution.repoRoot,
      execution.preRollbackTree ?? execution.preRollbackCommit,
      execution.affectedPaths,
      d,
    );
  } catch (err) {
    throw toRewindGitFailed(err);
  }
  await d
    .createShadowMarker(execution.repoRoot, {
      sessionId,
      label: 'Codex rewind compensation',
      meta: {
        kind: 'rollback-undo',
        rollbackId: d.createRollbackId(),
        rollbackTarget: execution.preRollbackCommit,
        ...(execution.rollbackCommit ? { reverts: [execution.rollbackCommit] } : {}),
        preRollbackCommit: execution.preRollbackCommit,
      },
    })
    .catch((err) => {
      log.warn('[file-restore] compensation marker failed (files already recovered)', {
        repoRoot: execution.repoRoot,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
}

async function collectAffectedPaths(
  plan: CodexFileRestorePlan,
  deps: CodexFileRestoreExecutorDeps,
): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of plan.restoreCommitsNewestFirst) {
    let stdout: string;
    try {
      ({ stdout } = await deps.gitExec(
        ['diff', '--name-only', '--no-renames', '-z', entry.baselineCommit, entry.commit],
        plan.repoRoot,
      ));
    } catch (err) {
      throw toRewindGitFailed(err);
    }
    for (const rawPath of stdout.split('\0')) {
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      out.push(rawPath);
    }
  }
  return out;
}

interface WorktreeApplyResult {
  restored: string[];
  deleted: string[];
}

async function makeWorktreeMatchCommit(
  repoRoot: string,
  targetCommit: string,
  paths: readonly string[],
  deps: CodexFileRestoreExecutorDeps,
  currentTree?: string,
  listPathsToKeep?: (deletions: readonly string[]) => Promise<ReadonlySet<string>>,
): Promise<WorktreeApplyResult> {
  const pathspecs = paths.map((p) => `:(literal)${p}`);
  const worktreeTree = currentTree ?? await deps.writeWorktreeTree(repoRoot, paths);

  const toRestore: string[] = [];
  const absentFromTarget: string[] = [];
  for (const chunk of chunkPathspecArgs(pathspecs)) {
    const { stdout } = await deps.gitExec(
      [
        'diff',
        '--name-status',
        '--no-renames',
        '-z',
        worktreeTree,
        targetCommit,
        '--',
        ...chunk,
      ],
      repoRoot,
    );
    const tokens = stdout.split('\0');
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const status = tokens[i];
      const filePath = tokens[i + 1];
      if (!status || !filePath) continue;
      if (status.startsWith('D')) absentFromTarget.push(filePath);
      else toRestore.push(filePath);
    }
  }

  const kept = await listPathsToKeep?.(absentFromTarget);
  const toDelete = absentFromTarget.filter((filePath) => !kept?.has(filePath));

  const repoReal = await fs.realpath(repoRoot);
  const affectedSet = new Set(paths);

  const deletions: Array<{ filePath: string; realAbs: string }> = [];
  for (const filePath of toDelete) {
    const abs = resolveSnapshotGitPath(repoRoot, filePath);
    if (!abs) continue;
    const resolved = await resolveRealPathInsideRepo(repoReal, abs);
    if (resolved.kind === 'missing') continue;
    if (resolved.kind === 'escaped') {
      throw fenceAbort(filePath, '待删除路径的真实父目录已在仓库外(符号链接)');
    }
    deletions.push({ filePath, realAbs: resolved.realAbs });
  }

  const collisionsToClear: Array<{ filePath: string; realAbs: string }> = [];
  for (const filePath of toRestore) {
    const abs = resolveSnapshotGitPath(repoRoot, filePath);
    if (!abs) continue;
    if (await nearestExistingAncestorEscapes(repoReal, abs)) {
      throw fenceAbort(filePath, '恢复目标的真实父目录已在仓库外(符号链接)');
    }
    const stats = await fs.lstat(abs).catch(() => null);
    if (!stats?.isDirectory()) continue;
    const resolved = await resolveRealPathInsideRepo(repoReal, abs);
    if (resolved.kind !== 'ok') {
      throw fenceAbort(filePath, '碰撞目录的真实路径已离开仓库');
    }
    const outOfScope = await listDescendantsOutsideScope(resolved.realAbs, filePath, affectedSet);
    if (outOfScope.length > 0) {
      throw new CodexFileRewindExecutionError(
        'REWIND_GIT_FAILED',
        `文件回退已中止:${filePath} 现在是目录,且包含本次回退范围之外的文件(如 ${outOfScope.slice(0, 3).join('、')}),请先移出或删除这些文件后重试`,
      );
    }
    collisionsToClear.push({ filePath, realAbs: resolved.realAbs });
  }

  for (const { realAbs } of deletions) {
    deps.beforeWrite?.();
    await fs.rm(realAbs, { recursive: true, force: true }).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return;
      throw err;
    });
    await pruneEmptyParents(repoReal, realAbs, deps.beforeWrite);
  }

  if (toRestore.length > 0) {
    for (const { realAbs } of collisionsToClear) {
      deps.beforeWrite?.();
      await fs.rm(realAbs, { recursive: true, force: true });
    }
    deps.beforeWrite?.();
    await withPathspecFile(
      toRestore.map((p) => `:(literal)${p}`),
      (pathspecFile) =>
        deps.gitExec(
          [
            'restore',
            `--source=${targetCommit}`,
            '--worktree',
            '--pathspec-from-file',
            pathspecFile,
            '--pathspec-file-nul',
          ],
          repoRoot,
        ),
    );
  }

  return { restored: toRestore, deleted: toDelete };
}

function fenceAbort(filePath: string, reason: string): CodexFileRewindExecutionError {
  return new CodexFileRewindExecutionError(
    'REWIND_GIT_FAILED',
    `文件回退已中止:${filePath} 未通过安全围栏(${reason}),为避免对话与文件不一致,本次未修改任何文件,请先处理该路径后重试`,
  );
}

async function nearestExistingAncestorEscapes(
  repoReal: string,
  absPath: string,
): Promise<boolean> {
  let dir = path.dirname(absPath);
  for (;;) {
    const real = await fs.realpath(dir).catch(() => null);
    if (real) {
      return !isSameOrInside(repoReal, real);
    }
    const parent = path.dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
}

async function listDescendantsOutsideScope(
  realDirPath: string,
  gitDirPath: string,
  affectedSet: ReadonlySet<string>,
): Promise<string[]> {
  const outOfScope: string[] = [];
  const stack: Array<{ realPath: string; gitPath: string }> = [
    { realPath: realDirPath, gitPath: gitDirPath },
  ];
  while (stack.length > 0) {
    const { realPath, gitPath } = stack.pop() as { realPath: string; gitPath: string };
    const entries = await fs.readdir(realPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const childGitPath = `${gitPath}/${entry.name}`;
      if (entry.isDirectory()) {
        stack.push({ realPath: path.join(realPath, entry.name), gitPath: childGitPath });
        continue;
      }
      if (!affectedSet.has(childGitPath)) outOfScope.push(childGitPath);
    }
  }
  return outOfScope.sort();
}

type RealPathResolution =
  | { kind: 'ok'; realAbs: string }
  | { kind: 'missing' }
  | { kind: 'escaped' };

async function resolveRealPathInsideRepo(
  repoReal: string,
  absPath: string,
): Promise<RealPathResolution> {
  const parentReal = await fs.realpath(path.dirname(absPath)).catch(() => null);
  if (!parentReal) return { kind: 'missing' };
  if (!isSameOrInside(repoReal, parentReal)) {
    return { kind: 'escaped' };
  }
  return { kind: 'ok', realAbs: path.join(parentReal, path.basename(absPath)) };
}

async function pruneEmptyParents(repoReal: string, realFilePath: string, beforeWrite?: () => void): Promise<void> {
  const repoRoot = path.resolve(repoReal);
  let dir = path.resolve(path.dirname(realFilePath));
  while (isStrictlyInside(repoRoot, dir)) {
    beforeWrite?.();
    try {
      await fs.rmdir(dir);
    } catch {
      return;
    }
    const parent = path.resolve(path.dirname(dir));
    if (parent === dir) return;
    dir = parent;
  }
}

async function ensureNoActiveGitOperation(
  repoRoot: string,
  deps: CodexFileRestoreExecutorDeps,
): Promise<void> {
  if (await findBlockedGitOperationMarker(repoRoot, deps.gitExec)) {
    throw new CodexFileRewindExecutionError(
      'REWIND_GIT_FAILED',
      '文件回退需要 Git 仓库没有进行中的 merge/rebase/cherry-pick/revert，请先完成或中止当前 Git 操作',
    );
  }
}

function toRewindGitFailed(err: unknown): CodexFileRewindExecutionError {
  if (err instanceof CodexFileRewindExecutionError) return err;
  if (err instanceof GitExecError) {
    return new CodexFileRewindExecutionError('REWIND_GIT_FAILED', err.message);
  }
  return new CodexFileRewindExecutionError(
    'REWIND_GIT_FAILED',
    err instanceof Error ? err.message : String(err),
  );
}
