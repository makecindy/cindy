import { createHash, randomUUID } from 'node:crypto';
import { type BigIntStats, constants as fsConstants, lstatSync, promises as fs } from 'node:fs';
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
  withPathspecFile,
  writeWorktreeTreeForPaths,
  type CreateShadowMarkerInput,
  type CreateShadowSavepointInput,
  type ShadowSavepointResult,
} from './gitSnapshotService';
import { isSameOrInside, isStrictlyInside } from './pathContainment';
import { resolveSnapshotGitPath } from './snapshotFileFilter';

const log = createLogger('git-snapshot');

const DIAGNOSTIC_ERRNO_CODES: ReadonlySet<string> = new Set([
  'EACCES', 'EBUSY', 'EEXIST', 'EIO', 'EISDIR', 'ELOOP', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOMEM',
  'ENOSPC', 'ENOTDIR', 'ENOTEMPTY', 'EPERM', 'EROFS',
]);

interface WorktreeApplyProgress {
  deleted: number;
  restoring: boolean;
  stage: 'delete' | 'restore';
  preRollbackCommit?: string;
}

export interface CodexFileRestoreExecutionResult {
  repoRoot: string;
  rollbackId: string;
  preRollbackCommit: string;
  rollbackCommit: string | null;
  restoredFiles: string[];
  deletedFiles: string[];
  affectedPaths: string[];
}

interface CodexFileRestoreExecutorDeps {
  beforeWrite?: () => void;
  gitExec: (args: readonly string[], cwd?: string, opts?: { assertBeforeSpawn: () => void }) => Promise<GitExecResult>;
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
  return enqueueGitRepoWrite(plan.repoRoot, () => executeCodexFileRestorePlanLocked(plan, deps));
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

  const execute = async () => {
    deps.beforeWrite?.();
    const fileRestore = await executeCodexFileRestorePlanLocked(plan, deps);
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
  };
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

async function executeCodexFileRestorePlanLocked(
  plan: CodexFileRestorePlan,
  deps: Partial<CodexFileRestoreExecutorDeps>,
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
    const stats = await fs.lstat(abs, { bigint: true }).catch(() => null);
    if (stats && !stats.isDirectory()) unprotected.push(p);
  }
  if (unprotected.length > 0) {
    throw new CodexFileRewindExecutionError(
      'REWIND_GIT_FAILED',
      `文件回退已中止:${unprotected.slice(0, 5).join('、')}${unprotected.length > 5 ? ' 等' : ''} 当前处于安全过滤范围(敏感路径/超大文件/嵌套仓库),回退前快照无法完整保护其内容,请先手动备份或移出这些文件后重试`,
    );
  }

  const progress: WorktreeApplyProgress = { deleted: 0, restoring: false, stage: 'delete', preRollbackCommit };
  let applied: WorktreeApplyResult;
  try {
    applied = await makeWorktreeMatchCommit(plan.repoRoot, plan.baselineCommit, affectedPaths, d, progress);
  } catch (err) {
    if (progress.deleted || progress.restoring) {
      try {
        log.warn('[file-restore] stopped after changing files', {
          stage: progress.stage,
          errorCode: diagnosticErrorCode(err),
        });
      } catch {
      }
      throw new CodexFileRewindExecutionError(
        'REWIND_GIT_FAILED',
        `文件回退未完成，已删除 ${progress.deleted} 个文件，部分路径可能已更改。请检查工作区，按需从回退前快照 ${preRollbackCommit} 恢复。`,
      );
    }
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
      execution.preRollbackCommit,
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

function pathVersion(abs: string): string | null {
  try {
    const stat = lstatSync(abs, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isDirectory()) return `dir:${stat.dev}:${stat.ino}`;
    if (!stat.isFile()) return 'unsupported';
    return fileVersion(stat);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
    throw err;
  }
}

function fileVersion(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(':');
}

function unlinkStableIdentity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mode, stat.uid, stat.gid, stat.mtimeNs].join(':');
}

interface LinkedFileState {
  version: string;
  nlink: bigint;
  identity: string;
  digest: string;
}

async function hashExactly(handle: Awaited<ReturnType<typeof fs.open>>, size: number): Promise<string | null> {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(Math.min(size + 1, 64 * 1024));
  let total = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - total + 1), null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > size) return null;
    hash.update(buffer.subarray(0, bytesRead));
  }
  return total === size ? hash.digest('hex') : null;
}

async function readLinkedFileState(
  abs: string,
  expected: (stat: BigIntStats) => boolean,
): Promise<LinkedFileState | null> {
  if (pathVersion(abs) === null) return null;
  const onPath = lstatSync(abs, { bigint: true });
  if (!onPath.isFile() || !expected(onPath)) return null;
  const version = fileVersion(onPath);
  const handle = await fs.open(
    abs,
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || fileVersion(before) !== version || !expected(before)) return null;
    const digest = await hashExactly(handle, Number(before.size));
    if (digest === null) return null;
    const after = await handle.stat({ bigint: true });
    if (fileVersion(after) !== version || pathVersion(abs) !== version) return null;
    return { version, nlink: after.nlink, identity: unlinkStableIdentity(after), digest };
  } finally {
    await handle.close();
  }
}

async function makeWorktreeMatchCommit(
  repoRoot: string,
  targetCommit: string,
  paths: readonly string[],
  deps: CodexFileRestoreExecutorDeps,
  progress: WorktreeApplyProgress = { deleted: 0, restoring: false, stage: 'delete' },
): Promise<WorktreeApplyResult> {
  const versions = new Map<string, string | null>();
  for (const p of paths) {
    const abs = resolveSnapshotGitPath(repoRoot, p);
    if (abs) versions.set(p, pathVersion(abs));
  }
  function checkVersion(p: string) {
    const expected = versions.get(p);
    const abs = resolveSnapshotGitPath(repoRoot, p);
    if (!abs || expected === 'unsupported' || pathVersion(abs) !== expected) {
      throw fenceAbort(p, '路径类型或内容已变更');
    }
    return abs;
  }
  async function readOwnLinks(filePath: string) {
    const abs = checkVersion(filePath);
    if (lstatSync(abs, { bigint: true }).nlink < 2n) return null;
    const version = versions.get(filePath);
    const peers = [...versions.keys()].filter((p) => p !== filePath && versions.get(p) === version);
    if (peers.length === 0) return null;
    const state = await readLinkedFileState(abs, (stat) => fileVersion(stat) === version);
    if (!state) throw fenceAbort(filePath, '待删除文件已变化');
    return { state, peers };
  }
  async function acceptOwnUnlink({ state, peers }: { state: LinkedFileState; peers: string[] }) {
    let accepted: string | null = null;
    for (const p of peers) {
      const abs = resolveSnapshotGitPath(repoRoot, p);
      if (!abs) continue;
      if (accepted === null || pathVersion(abs) !== accepted) {
        const current = await readLinkedFileState(
          abs,
          (stat) => stat.nlink === state.nlink - 1n && unlinkStableIdentity(stat) === state.identity,
        );
        if (current?.digest !== state.digest) continue;
        accepted = current.version;
      }
      versions.set(p, accepted);
    }
  }
  const pathspecs = paths.map((p) => `:(literal)${p}`);
  const worktreeTree = await deps.writeWorktreeTree(repoRoot, paths);

  const restoreCandidates = new Set<string>();
  const deleteCandidates = new Set<string>();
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
      if (status.startsWith('D')) deleteCandidates.add(filePath);
      else restoreCandidates.add(filePath);
    }
  }
  const toRestore = [...restoreCandidates];
  const toDelete = [...deleteCandidates];

  const repoReal = await fs.realpath(repoRoot);
  const affectedSet = new Set(paths);

  const deletions: Array<{ filePath: string; realAbs: string }> = [];
  for (const filePath of toDelete) {
    const abs = resolveSnapshotGitPath(repoRoot, filePath);
    if (!abs) continue;
    const resolved = await resolveRealPathInsideRepo(repoReal, abs);
    if (resolved.kind === 'escaped') {
      throw fenceAbort(filePath, '待删除路径的真实父目录已在仓库外(符号链接)');
    }
    if (resolved.kind === 'missing' || !versions.get(filePath) || versions.get(filePath)?.startsWith('dir:')) {
      throw fenceAbort(filePath, '待删除文件已变化');
    }
    checkVersion(filePath);
    deletions.push({ filePath, realAbs: resolved.realAbs });
  }

  if (progress.preRollbackCommit && toDelete.length) {
    for (const chunk of chunkPathspecArgs(toDelete.map((p) => `:(literal)${p}`))) {
      const { stdout } = await deps.gitExec(
        ['diff', '--name-only', '-z', worktreeTree, progress.preRollbackCommit, '--', ...chunk],
        repoRoot,
      );
      if (stdout) throw fenceAbort(toDelete[0], '回退前快照与待删除内容不一致');
    }
  }

  const collisionsToClear: Array<{ filePath: string; realAbs: string }> = [];
  for (const filePath of toRestore) {
    const abs = resolveSnapshotGitPath(repoRoot, filePath);
    if (!abs) continue;
    if (await nearestExistingAncestorEscapes(repoReal, abs)) {
      throw fenceAbort(filePath, '恢复目标的真实父目录已在仓库外(符号链接)');
    }
    checkVersion(filePath);
    if (!versions.get(filePath)?.startsWith('dir:')) continue;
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

  for (const { filePath, realAbs } of deletions) {
    const ownLinks = await readOwnLinks(filePath);
    deps.beforeWrite?.();
    const current = await resolveRealPathInsideRepo(repoReal, checkVersion(filePath));
    if (current.kind !== 'ok' || current.realAbs !== realAbs) throw fenceAbort(filePath, '父目录已变化');
    checkVersion(filePath);
    await fs.rm(realAbs);
    progress.deleted++;
    if (ownLinks) await acceptOwnUnlink(ownLinks);
    await pruneEmptyParents(repoReal, realAbs, deps.beforeWrite);
  }

  if (toRestore.length > 0) {
    progress.stage = 'restore';
    for (const { filePath, realAbs } of collisionsToClear) {
      deps.beforeWrite?.();
      const abs = resolveSnapshotGitPath(repoRoot, filePath)!;
      if (pathVersion(abs) !== null) {
        const current = await resolveRealPathInsideRepo(repoReal, abs);
        if (current.kind !== 'ok' || current.realAbs !== realAbs) throw fenceAbort(filePath, '父目录已变化');
        checkVersion(filePath);
        await fs.rmdir(realAbs);
        progress.restoring = true;
      }
      versions.set(filePath, null);
    }
    await withPathspecFile(
      toRestore.map((p) => `:(literal)${p}`),
      (pathspecFile) => {
        deps.beforeWrite?.();
        const assertBeforeSpawn = () => {
          for (const p of toRestore) checkVersion(p);
        };
        assertBeforeSpawn();
        progress.restoring = true;
        return deps.gitExec(
          [
            'restore',
            `--source=${targetCommit}`,
            '--worktree',
            '--pathspec-from-file',
            pathspecFile,
            '--pathspec-file-nul',
          ],
          repoRoot,
          { assertBeforeSpawn },
        );
      },
    );
  }

  return { restored: toRestore, deleted: toDelete };
}

function diagnosticErrorCode(err: unknown): string {
  try {
    if (err instanceof CodexFileRewindExecutionError) return 'SAFETY_CHECK_FAILED';
    if (err instanceof GitExecError) return 'GIT_FAILED';
    const code = (err as { code?: unknown } | null | undefined)?.code;
    return typeof code === 'string' && DIAGNOSTIC_ERRNO_CODES.has(code) ? code : 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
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
    const entries = await fs.readdir(realPath, { withFileTypes: true });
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
