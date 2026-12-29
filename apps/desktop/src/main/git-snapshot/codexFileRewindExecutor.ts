import { randomUUID } from 'node:crypto';
import { lstatSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { withWorktreeGitAdmission, gitExec, GitExecError } from '../worktree/gitExec';
import { gitPathOutput } from '../worktree/gitPathOutput';
import { buildCommitMessage, type SnapshotMeta } from './snapshotTrailers';
import { getHead } from './gitSnapshotService';
import { enqueueGitRepoWrite } from './gitRepoWriteQueue';
import type { CodexRewindPlan } from './codexFileRewindPlanner';

export class CodexFileRewindExecutionError extends Error {
  constructor(readonly code: 'REWIND_GIT_CONFLICT' | 'REWIND_GIT_FAILED', message: string, readonly conflictFiles?: string[]) { super(message); this.name = 'CodexFileRewindExecutionError'; }
}

export interface CodexFileRewindExecutionResult {
  repoRoot: string; rollbackId: string; protectRef: string; rollbackCommit: string | null; revertedCommits: string[]; skippedCommits: string[];
}

type CompletedCodexFileRewindExecutionResult = CodexFileRewindExecutionResult & { rollbackCommit: string };

interface CodexFileRewindExecutorDeps { beforeWrite?: () => void; gitExec: typeof gitExec; getHead: (repoRoot: string) => Promise<string>; createRollbackId: () => string; }
export interface CodexFileRewindLockedRollbackHooks<T> {
  commitThreadRollback: (execution: CodexFileRewindExecutionResult | null) => Promise<T>;
  onCompensationError?: (error: unknown, execution: CompletedCodexFileRewindExecutionResult) => void;
}

const defaultDeps: CodexFileRewindExecutorDeps = { gitExec, getHead, createRollbackId: randomUUID };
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
  await d.gitExec(['update-ref', protectRef, 'HEAD'], plan.repoRoot);

  const applied = await applyProtectedReverts(plan.repoRoot, protectRef, plan.revertCommitsNewestFirst, 'Codex 文件 rewind 遇到 Git 冲突，已中止', d);
  const revertedCommits = plan.revertCommitsNewestFirst.filter((commit) => !applied.skippedCommits.includes(commit));
  if (revertedCommits.length === 0 || !(await hasStagedChanges(plan.repoRoot, d))) {
    await finishReverts(plan.repoRoot, protectRef, d);
    return { repoRoot: plan.repoRoot, rollbackId, protectRef, rollbackCommit: null, revertedCommits: [], skippedCommits: applied.skippedCommits.length ? applied.skippedCommits : [...plan.revertCommitsNewestFirst] };
  }

  const rollbackCommit = await commitProtectedRewind(plan.repoRoot, 'Codex rewind files', { sessionId: plan.sessionId, kind: 'rollback', rollbackId, rollbackTarget: plan.targetMessageClientId, reverts: revertedCommits, protectRef, branch: plan.currentBranch }, protectRef, d, applied.expected);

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
  await d.gitExec(['update-ref', protectRef, 'HEAD'], execution.repoRoot);
  const applied = await applyProtectedReverts(execution.repoRoot, protectRef, [execution.rollbackCommit], 'Codex 文件 rewind 补偿遇到 Git 冲突，已中止', d);
  if (!(await hasStagedChanges(execution.repoRoot, d))) { await finishReverts(execution.repoRoot, protectRef, d); return; }

  await commitProtectedRewind(execution.repoRoot, 'Codex rewind compensation', { sessionId, kind: 'rollback-undo', rollbackId, rollbackTarget: execution.rollbackCommit, reverts: [execution.rollbackCommit], protectRef }, protectRef, d, applied.expected);
}

const readOnlyDiff = ['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false', 'diff'];

async function stagedEntries(repoRoot: string, base: string, deps: CodexFileRewindExecutorDeps) {
  const { stdout } = await deps.gitExec([...readOnlyDiff, '--cached', '--raw', '--no-abbrev', '--no-renames', '-z', base], repoRoot);
  const entries = stdout.split('\0');
  const result = new Map<string, string>();
  for (let i = 0; i < entries.length - 1; i += 2) result.set(entries[i + 1], entries[i]);
  return result;
}

async function applyProtectedReverts(repoRoot: string, protectRef: string, commitsNewestFirst: readonly string[], conflictMessage: string, deps: CodexFileRewindExecutorDeps) {
  const skippedCommits: string[] = [];
  const completed: string[] = [];
  let expected = new Map<string, string>();
  for (const commit of commitsNewestFirst) {
    try {
      await deps.gitExec(['revert', '--no-commit', commit], repoRoot);
    } catch (err) {
      const conflictFiles = await safeListConflictFiles(repoRoot, deps);
      if (conflictFiles.length > 0 || isConflictError(err)) {
        await finishReverts(repoRoot, protectRef, deps, [...completed, commit], expected, commit);
        throw new CodexFileRewindExecutionError('REWIND_GIT_CONFLICT', conflictMessage, conflictFiles);
      }
      if (isEmptyRevertError(err)) {
        try {
          await deps.gitExec(['revert', '--quit'], repoRoot);
        } catch (quitError) {
          await finishReverts(repoRoot, protectRef, deps, completed, expected);
          throw toRewindGitFailed(quitError);
        }
        skippedCommits.push(commit);
        continue;
      }
      await finishReverts(repoRoot, protectRef, deps, completed, expected);
      throw toRewindGitFailed(err);
    }
    completed.push(commit);
    try {
      expected = await stagedEntries(repoRoot, protectRef, deps);
    } catch {
      throw cleanupFailed(protectRef);
    }
  }
  return { skippedCommits, expected };
}

async function commitXdtRewind(repoRoot: string, label: string, meta: SnapshotMeta, deps: CodexFileRewindExecutorDeps): Promise<string> {
  await withDisabledHooks((hooksPath) => deps.gitExec(['-c', `core.hooksPath=${toGitConfigPath(hooksPath)}`, 'commit', '--no-verify', '--no-gpg-sign', '-m', buildCommitMessage(label, meta)], repoRoot));
  return deps.getHead(repoRoot);
}

async function withDisabledHooks<T>(fn: (hooksPath: string) => Promise<T>): Promise<T> {
  const hooksPath = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-rewind-hooks-'));
  try { return await fn(hooksPath); } finally { await fs.rm(hooksPath, { recursive: true, force: true }); }
}

function toGitConfigPath(filePath: string): string {
  return filePath.replace(/\\/g, '/');
}

async function commitProtectedRewind(repoRoot: string, label: string, meta: SnapshotMeta, protectRef: string, deps: CodexFileRewindExecutorDeps, expected: ReadonlyMap<string, string>): Promise<string> {
  try { return await commitXdtRewind(repoRoot, label, meta, deps); } catch (err) { await finishReverts(repoRoot, protectRef, deps, meta.reverts, expected); throw toRewindGitFailed(err); }
}

async function finishReverts(
  repoRoot: string, protectRef: string, deps: CodexFileRewindExecutorDeps,
  applied: readonly string[] = [], expected?: ReadonlyMap<string, string>, conflict?: string,
): Promise<void> {
  const run = async (...args: string[]) => (await deps.gitExec(args, repoRoot)).stdout;
  const requireMatch = (ok: boolean) => {
    if (!ok) throw new Error('Rewind state changed');
  };
  try {
    const original = (await run('rev-parse', '--verify', protectRef)).trim();
    requireMatch(await deps.getHead(repoRoot) === original);
    const parents = new Map<string, string>();
    const conflicted = new Set<string>();
    if (conflict) requireMatch((await run('rev-parse', '--verify', 'REVERT_HEAD')).trim() === conflict);
    for (const commit of applied) {
      const raw = await run('--no-optional-locks', 'diff-tree', '--root', '-r', '--no-commit-id', '--no-renames', '--no-abbrev', '-z', commit);
      const entries = raw.split('\0');
      for (let i = 0; i < entries.length - 1; i += 2) {
        const [mode, , oid] = entries[i].slice(1).split(' ');
        const file = entries[i + 1];
        requireMatch(!!file && !file.includes('\uFFFD') && !!oid);
        parents.set(file, mode + ' ' + oid);
        if (commit === conflict) conflicted.add(file);
      }
    }
    if (parents.size) {
      const stamp = (file: string, allowLink: boolean) => {
        const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!stat) return null;
        requireMatch(stat.isFile() || (allowLink && stat.isSymbolicLink()));
        return [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(':');
      };
      const index = path.resolve(repoRoot, gitPathOutput(await run('rev-parse', '--git-path', 'index')));
      const versions = new Map([[index, stamp(index, false)]]);
      const diff = (...args: string[]) => run(...readOnlyDiff, ...args);
      const staged = await stagedEntries(repoRoot, original, deps);
      const clean: string[] = [];
      const merged: string[] = [];
      const unmerged: string[] = [];
      for (const [file, entry] of staged) {
        if (!parents.has(file)) continue;
        if (!conflicted.has(file)) requireMatch(expected?.get(file) === entry);
        const [, mode, , oid, status] = entry.split(' ');
        const absolute = path.join(repoRoot, file);
        const version = stamp(absolute, mode === '120000' || status === 'U');
        versions.set(absolute, version);
        const spec = `:(literal)${file}`;
        if (status === 'U') {
          requireMatch(conflicted.has(file));
          unmerged.push(spec);
        } else {
          if (parents.get(file) !== mode + ' ' + oid) merged.push(spec);
          if (status === 'D') requireMatch(version === null);
          clean.push(spec);
        }
      }
      if (conflict) requireMatch(unmerged.length > 0);
      if (merged.length) {
        let tree = original;
        for (const commit of applied) {
          const output = await run('merge-tree', '--write-tree', '--merge-base=' + commit, tree, commit + '^')
            .catch((error: unknown) => {
              if (commit === conflict && error instanceof GitExecError && error.exitCode === 1) return error.stdout;
              throw error;
            });
          tree = output.split('\n', 1)[0].trim();
          requireMatch(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree));
        }
        await diff('--cached', '--quiet', tree, '--', ...merged);
      }
      if (unmerged.length) await diff('--quiet', 'AUTO_MERGE', '--', ...unmerged);
      if (clean.length) await diff('--quiet', '--', ...clean);
      if (clean.length || unmerged.length) {
        const paths = [...clean, ...unmerged];
        requireMatch(await deps.getHead(repoRoot) === original);
        await deps.gitExec(['restore', `--source=${original}`, '--staged', '--worktree', '--', ...paths], repoRoot, {
          assertBeforeSpawn() {
            for (const [file, version] of versions) requireMatch(stamp(file, file !== index) === version);
          },
        });
        await diff('--quiet', original, '--', ...paths);
      }
    }
    await run('revert', '--quit');
    await run('update-ref', '-d', protectRef, original);
  } catch {
    throw cleanupFailed(protectRef);
  }
}

function cleanupFailed(protectRef: string): CodexFileRewindExecutionError {
  return new CodexFileRewindExecutionError('REWIND_GIT_FAILED', `文件回退清理未完成，请检查工作区和暂存区。已保留恢复引用 ${protectRef}`);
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
    const stat = await fs.stat(dotGitPath, { bigint: true });
    if (stat.isDirectory()) return path.resolve(dotGitPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > GITFILE_MAX_BYTES) return null;
    const raw = await fs.readFile(dotGitPath, 'utf8');
    const match = /^gitdir: ([^\r\n\0]+)\r?\n?$/u.exec(raw);
    if (!match) return null;
    const target = match[1];
    if (!target || target.startsWith(' ') || target.endsWith(' ')) return null;
    const resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(repoRoot, target);
    const targetStat = await fs.stat(resolved, { bigint: true });
    return targetStat.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

export async function findBlockedGitOperationMarker(
  repoRoot: string,
  runGitExec: CodexFileRewindExecutorDeps['gitExec'] = gitExec,
): Promise<string | null> {
  if (runGitExec === gitExec) {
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
    await deps.gitExec([...readOnlyDiff, '--cached', '--quiet'], repoRoot); return false;
  } catch (err) {
    if (err instanceof GitExecError && err.exitCode === 1) return true;
    throw toRewindGitFailed(err);
  }
}

async function safeListConflictFiles(repoRoot: string, deps: CodexFileRewindExecutorDeps): Promise<string[]> {
  try {
    const { stdout } = await deps.gitExec([...readOnlyDiff, '--name-only', '--diff-filter=U'], repoRoot);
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

function toRewindGitFailed(err: unknown): CodexFileRewindExecutionError {
  if (err instanceof CodexFileRewindExecutionError) return err;
  return new CodexFileRewindExecutionError('REWIND_GIT_FAILED', err instanceof Error ? err.message : String(err));
}
