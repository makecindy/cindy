import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { SnapshotAttemptStore } from '../git-snapshot/snapshotAttemptStore';
import { chunkPathspecArgs, createShadowMarker, createShadowSavepoint, getCurrentBranch, getHead, listShadowSavepoints, listSnapshots, writeWorktreeTreeForPaths, type SnapshotEntry } from '../git-snapshot/gitSnapshotService';
import { gitExec, withWorktreeGitAdmission } from '../worktree/gitExec';
import { detectCwdForHostRead } from '../worktree/detectCwd';
import type { DetectCwdResp } from '../worktree/types';
import {
  buildCodexFileRewindPlan,
  CodexFileRewindPlanError,
  type CodexFileRestorePlan,
  type CodexFileRewindRepoContext,
  type CodexRewindPlan,
  type CodexRewindSavepoint,
  type CodexRewindUserMessage,
} from '../git-snapshot/codexFileRewindPlanner';
import {
  CodexFileRewindExecutionError, executeCodexFileRewindPlanWithThreadRollback,
} from '../git-snapshot/codexFileRewindExecutor';
import {
  executeCodexFileRestorePlanWithThreadRollback,
} from '../git-snapshot/codexFileRestoreExecutor';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
import { listPathsHiddenFromSnapshot } from '../git-snapshot/snapshotIgnoreRules';

type Workspace = { workDir: string; remoteHostId?: string | null };
type Probe = (directory: string) => Promise<DetectCwdResp>;

function rewindError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

export async function collectRestoreAffectedPaths(plan: CodexFileRestorePlan): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of plan.restoreCommitsNewestFirst) {
    const { stdout } = await gitExec(
      ['diff', '--name-only', '--no-renames', '-z', entry.baselineCommit, entry.commit],
      plan.repoRoot,
    );
    for (const rawPath of stdout.split('\0')) {
      if (!rawPath || seen.has(rawPath)) continue;
      seen.add(rawPath);
      out.push(rawPath);
    }
  }
  return out;
}

export function buildSessionRewindPlan(ownerRoot: string, detectCwd: Probe, sessionId: string,
  targetMessageClientId: string, userMessages: readonly CodexRewindUserMessage[], makerSession: Workspace) {
  return readPlan(ownerRoot, sessionId, targetMessageClientId, userMessages,
    () => loadCodexFileRewindRepoContext(makerSession, sessionId, detectCwd));
}

async function readPlan(ownerRoot: string, sessionId: string, targetMessageClientId: string,
  userMessages: readonly CodexRewindUserMessage[], readRepo: () => Promise<CodexFileRewindRepoContext>) {
  try {
    const attempts = new SnapshotAttemptStore(ownerRoot).read(sessionId);
    const [repo, snapshotAttempts] = await Promise.all([readRepo(), attempts]);
    return buildCodexFileRewindPlan({ sessionId, targetMessageClientId, userMessages, repo, snapshotAttempts });
  } catch (err) {
    if (err instanceof CodexFileRewindPlanError) {
      if (err.code === 'MESSAGE_NOT_FOUND') throw rewindError('MESSAGE_NOT_FOUND', err.message);
      throw rewindError('REWIND_UNSUPPORTED_HISTORY', err.message);
    }
    throw err;
  }
}

function toPlannerSavepoint(snapshot: SnapshotEntry): CodexRewindSavepoint {
  return {
    commit: snapshot.commit,
    sessionId: snapshot.sessionId,
    kind: snapshot.kind,
    source: snapshot.source === 'cindy' ? 'shadow' : 'legacy',
    branch: snapshot.branch ?? '',
    parentCount: snapshot.parentCount,
    ...(snapshot.anchor ? { anchor: snapshot.anchor } : {}),
    ...(snapshot.label ? { label: snapshot.label } : {}),
    ...(snapshot.baselineCommit ? { baselineCommit: snapshot.baselineCommit } : {}),
    ...(snapshot.attemptId ? { attemptId: snapshot.attemptId } : {}),
  };
}

async function loadCodexFileRewindRepoContext(makerSession: Workspace, sessionId: string, detectCwd: Probe) {
  if (makerSession.remoteHostId) return { kind: 'remote-session' as const };
  const cwd = await detectCwd(makerSession.workDir);
  if (!cwd.gitInstalled || !cwd.isGitRepo || !cwd.repoRoot || cwd.isInsideWorktree) return { kind: 'non-git-workdir' as const };

  const repoRoot = cwd.repoRoot;
  return enqueueGitRepoWrite(repoRoot, () => readLockedRepo(repoRoot, sessionId));
}

async function readLockedRepo(repoRoot: string, sessionId: string) {
  const [shadowResult, legacySnapshots] = await Promise.all([
    listShadowSavepoints(repoRoot, sessionId),
    listSnapshots(repoRoot),
  ]);
  const savepointsNewestFirst = [
    ...shadowResult.entries.map(toPlannerSavepoint),
    ...legacySnapshots.map(toPlannerSavepoint),
  ];
  if (savepointsNewestFirst.length === 0 && !shadowResult.truncated) return { kind: 'local-git' as const, repoRoot, currentHead: '', currentBranch: '', savepointsNewestFirst: [] };

  const [currentHead, currentBranch] = await Promise.all([
    getHead(repoRoot).catch(() => ''),
    getCurrentBranch(repoRoot).catch(() => ''),
  ]);

  return {
    kind: 'local-git' as const,
    repoRoot,
    currentHead,
    currentBranch,
    savepointsNewestFirst,
    ...(shadowResult.truncated ? { shadowSavepointsTruncated: true } : {}),
  };
}

type CompensationError = (error: unknown, execution: { rollbackCommit: string | null }) => void;
type Admission = {
  check(): void;
  verifyLocked(): Promise<void>;
  verifyFiles(): void;
  verifyApplied(targetCommit: string): Promise<void>;
};

async function worktreeMatchesCommit(repoRoot: string, targetCommit: string, paths: readonly string[], targetIsSnapshot: boolean): Promise<boolean> {
  const pathspecs = paths.map((file) => `:(literal)${file}`);
  return writeWorktreeTreeForPaths(repoRoot, paths, async (worktreeTree, diff) => {
    const changed: string[] = [];
    for (const chunk of chunkPathspecArgs(pathspecs)) {
      const stdout = await diff(['--name-only', '--no-renames', '-z', worktreeTree, targetCommit, '--', ...chunk]);
      changed.push(...stdout.split('\0').filter(Boolean));
    }
    if (changed.length === 0) return true;
    if (!targetIsSnapshot) return false;
    const kept = await listPathsHiddenFromSnapshot(repoRoot, targetCommit, changed);
    return changed.every(file => kept.has(file));
  });
}

async function assertSupportedTargetTree(repoRoot: string, targetCommit: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const pathSet = new Set(paths);
  const pathspecs = paths.map((file) => `:(literal)${file}`);
  for (const chunk of chunkPathspecArgs(pathspecs)) {
    const { stdout } = await gitExec(['ls-tree', '-z', targetCommit, '--', ...chunk], repoRoot);
    for (const entry of stdout.split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab <= 0) conflict();
      const [mode, type] = entry.slice(0, tab).split(' ');
      const file = entry.slice(tab + 1);
      if (!pathSet.has(file) || type !== 'blob' || (mode !== '100644' && mode !== '100755')) conflict();
    }
  }
}

export async function executeSessionRewindPlan<T>(plan: CodexRewindPlan, commitThreadRollback: () => Promise<T>,
  onCompensationError: CompensationError, admission?: Admission): Promise<T> {
  const hooks = { commitThreadRollback, onCompensationError };
  if (plan.mode === 'file-restore') {
    const execute = executeCodexFileRestorePlanWithThreadRollback;
    let initial = true;
    let marked = false;
    const restoreHooks = admission ? {
      async commitThreadRollback() {
        await admission.verifyApplied(plan.baselineCommit);
        return commitThreadRollback();
      },
      onCompensationError,
    } : hooks;
    const result = admission ? await execute(plan, plan.sessionId, restoreHooks, {
      beforeWrite: admission.check,
      async writeWorktreeTree(root, paths) {
        const tree = await writeWorktreeTreeForPaths(root, paths);
        if (initial) {
          initial = false;
          admission.verifyFiles();
        }
        return tree;
      },
      async createShadowSavepoint(root, input) {
        await admission.verifyLocked();
        return createShadowSavepoint(root, input);
      },
      async createShadowMarker(root, input) {
        if (!marked && input.meta.kind === 'rollback') {
          marked = true;
          await admission.verifyApplied(plan.baselineCommit);
        }
        return createShadowMarker(root, input);
      },
    }) : await execute(plan, plan.sessionId, hooks);
    return result.threadRollback;
  }
  const execute = executeCodexFileRewindPlanWithThreadRollback;
  let initial = true;
  const rewindHooks = admission && plan.mode === 'file-rewind' ? {
    async commitThreadRollback(execution: { rollbackCommit: string | null } | null) {
      await admission.verifyApplied(execution?.rollbackCommit ?? plan.currentHead);
      return commitThreadRollback();
    },
    onCompensationError,
  } : hooks;
  const result = admission ? await execute(plan, plan.sessionId, rewindHooks, {
    beforeWrite: admission.check,
    async getHead(root) {
      if (initial) {
        initial = false;
        await admission.verifyLocked();
      }
      return getHead(root);
    },
  }) : await execute(plan, plan.sessionId, hooks);
  return result.threadRollback;
}

function conflict(): never {
  throw new CodexFileRewindExecutionError('REWIND_GIT_CONFLICT', 'Rewind workspace or preview changed');
}

function directoryId(root: string) {
  if (!path.isAbsolute(root) || realpathSync.native(root) !== root) conflict();
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) conflict();
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function fileRevision(root: string, workDir: string, file: string) {
  const parts = file.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes('\\') || part.includes(':'))) conflict();
  const relative = path.relative(workDir, path.join(root, file));
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) conflict();
  let cursor = root;
  const revision = [];
  for (const part of parts) {
    cursor = path.join(cursor, part);
    const stat = lstatSync(cursor, { bigint: true, throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) conflict();
    revision.push([stat.dev, stat.ino, stat.mode, ...(stat.isFile() ? [stat.size, stat.mtimeNs, stat.ctimeNs] : [])].join(':'));
  }
  return [file, ...revision];
}

type Engine = Workspace & { id: string; sdkSessionId?: string; isTurnRunning(): boolean };
type Guard = () => void;

export async function prepareSessionRewindWorkspace(input: Parameters<typeof planSessionRewindWorkspace>[0]) {
  return await planSessionRewindWorkspace(input) ??
    (() => { throw rewindError('REWIND_UNSUPPORTED_HISTORY', 'No complete local file restore plan'); })();
}

export async function planSessionRewindWorkspace(input: {
  original: Engine;
  current(): Engine | undefined;
  ownerRoot: string;
  targetMessageClientId: string;
  userMessages(): readonly CodexRewindUserMessage[];
  assertCurrent: Guard;
}) {
  const { original, ownerRoot, targetMessageClientId, assertCurrent } = input;
  const { workDir, id, sdkSessionId } = original;
  assertCurrent();
  const identity = directoryId(workDir);
  let boundSdk = sdkSessionId;
  const check = () => {
    assertCurrent();
    if (input.current() !== original || original.id !== id || original.remoteHostId ||
        original.sdkSessionId !== boundSdk || original.workDir !== workDir || directoryId(workDir) !== identity) conflict();
    if (original.isTurnRunning()) throw rewindError('SESSION_RUNNING', '会话进行中，无法回滚');
  };
  check();
  const messages = () => input.userMessages().map(({ clientId, createdAt }) => ({ clientId, createdAt }));
  const timeline = messages();
  const plan = await withWorktreeGitAdmission(check, () => buildSessionRewindPlan(ownerRoot,
    cwd => detectCwdForHostRead(cwd, {}), id, targetMessageClientId, timeline, original));
  check();
  if (plan.mode === 'conversation-only') return null;
  if (!plan.currentHead)
    throw rewindError('REWIND_UNSUPPORTED_HISTORY', 'No complete local file restore plan');
  const root = plan.repoRoot;
  const repo = directoryId(root);
  const subdir = path.relative(root, workDir);
  if (subdir === '..' || subdir.startsWith('..' + path.sep) || path.isAbsolute(subdir)) conflict();
  const paths = await withWorktreeGitAdmission(check, async () => {
    if (plan.mode === 'file-restore') {
      const affected = await collectRestoreAffectedPaths(plan);
      await assertSupportedTargetTree(root, plan.baselineCommit, affected);
      return affected;
    }
    const names = new Set<string>();
    for (const commit of plan.revertCommitsNewestFirst) {
      const { stdout } = await gitExec(['diff-tree', '--root', '--no-commit-id', '-r', '--no-renames', '-z', commit], root);
      const tokens = stdout.split('\0');
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        const meta = tokens[i];
        const file = tokens[i + 1];
        if (!meta || !file) continue;
        if (!meta.startsWith(':') || meta.startsWith('::')) conflict();
        const oldMode = meta.slice(1, meta.indexOf(' '));
        if (oldMode !== '000000' && oldMode !== '100644' && oldMode !== '100755') conflict();
        names.add(file);
      }
    }
    return [...names];
  });
  const files = () => paths.map(file => fileRevision(root, workDir, file));
  const version = (candidate: CodexRewindPlan) => createHash('sha256')
    .update(JSON.stringify([workDir, identity, repo, sdkSessionId, timeline, candidate, files()])).digest('hex');
  const revision = version(plan);
  check();
  let consumed = false;
  return {
    revision,
    async commit<N extends { sdkSessionId?: string } | undefined, R>(expected: string, effects: {
      beforeWrite: Guard;
      native(check: Guard): Promise<N>;
      history(receipt: N, check: Guard): Promise<R>;
      onCompensationError: CompensationError;
    }): Promise<R> {
      if (consumed || expected !== revision) conflict();
      if (typeof effects.native !== 'function' || typeof effects.history !== 'function' ||
          typeof effects.beforeWrite !== 'function' || typeof effects.onCompensationError !== 'function')
        throw rewindError('REWIND_UNSUPPORTED_HISTORY', 'Rewind effects unavailable');
      consumed = true;
      let applied: string | undefined;
      let compensating = false;
      let invalid = false;
      const guard = () => {
        check();
        if (invalid || directoryId(root) !== repo) conflict();
        if (applied !== undefined) {
          if (JSON.stringify(files()) !== applied) conflict();
          if (compensating) applied = undefined;
        }
        effects.beforeWrite();
      };
      const verifyLocked = async () => {
        const latest = messages();
        if (JSON.stringify(timeline) !== JSON.stringify(latest)) conflict();
        const candidate = await readPlan(ownerRoot, id, targetMessageClientId, latest, () => readLockedRepo(root, id));
        if (version(candidate) !== revision) conflict();
        guard();
      };
      const verifyFiles = () => {
        invalid = true;
        if (version(plan) !== revision) conflict();
        invalid = false;
        guard();
      };
      const verifyApplied = async (targetCommit: string) => {
        if (applied !== undefined) {
          guard();
          return;
        }
        guard();
        let verified = false;
        try {
          const snapshot = JSON.stringify(files());
          if (paths.length > 0) {
            if (paths.some(file => lstatSync(path.join(root, file), { bigint: true, throwIfNoEntry: false })?.isDirectory())) conflict();
            if (!(await worktreeMatchesCommit(root, targetCommit, paths, plan.mode === 'file-restore'))) conflict();
          }
          if (JSON.stringify(files()) !== snapshot) conflict();
          applied = snapshot;
          verified = true;
        } finally {
          if (!verified) invalid = true;
        }
        guard();
      };
      return executeSessionRewindPlan(plan, async () => {
        try {
          guard();
          let sent = false;
          const receipt = await effects.native(() => {
            guard();
            sent = true;
          });
          if (!sent) conflict();
          if (receipt?.sdkSessionId && original.sdkSessionId === receipt.sdkSessionId) boundSdk = receipt.sdkSessionId;
          guard();
          return await effects.history(receipt, guard);
        } catch (error) {
          compensating = true;
          throw error;
        }
      }, effects.onCompensationError, { check: guard, verifyLocked, verifyFiles, verifyApplied });
    },
  };
}
