/**
 * Best-effort Git bootstrap for newly opened local project folders.
 *
 * Empty non-Git folders are initialized only after the user opts into Git
 * safety snapshots, so Codex file rewind can anchor to a real HEAD without
 * silently mutating default-off projects. Non-empty folders are left untouched
 * until a future explicit-confirmation flow exists.
 */

import { promises as nativeFs, type BigIntStats } from 'node:fs';
import { operationFileSystem } from '../utils/operationFileSystem';
import { operationCheckpoint, operationWait } from '../utils/operationBudget';
import path from 'node:path';

import { detectCwd } from '../worktree/detectCwd';
import { gitExec, GitExecError } from '../worktree/gitExec';
import { createLogger } from '../logger';
import { createSnapshotDetailed, type CreateSnapshotDetailedResult } from './gitSnapshotService';

const log = createLogger('project-git-bootstrap');
const fs = operationFileSystem(nativeFs);
const INITIAL_PROJECT_LABEL = 'Initialize project snapshot';
const FALLBACK_SESSION_ID = 'project-bootstrap';

export type ProjectGitBootstrapStatus = 'initialized' | 'already-git' | 'skipped' | 'failed';

export interface ProjectGitBootstrapRequest {
  workingDir?: string | null;
  workspaceKind?: string | null;
  remoteHostId?: string | null;
  sessionId?: string | null;
  autoSnapshotEnabled?: boolean | null;
  autoInitProjectGit?: boolean | null;
  source?: string;
  assertCurrent?: () => void;
}

export interface ProjectGitBootstrapResult {
  status: ProjectGitBootstrapStatus;
  repoRoot?: string;
  commit?: string | null;
  includedFiles?: string[];
  skippedFiles?: CreateSnapshotDetailedResult['skippedFiles'];
  reason?: string;
}

const bootstrapQueues = new Map<string, Promise<void>>();
const pendingInitialSnapshots = new Map<string, { sessionId: string; head: BigIntStats }>();
const MAX_PENDING_INITIAL_SNAPSHOTS = 128;
const IGNORED_EMPTY_DIR_ENTRIES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

export function shouldBootstrapProjectGit(request: ProjectGitBootstrapRequest): boolean {
  return getProjectGitBootstrapSkipReason(request) === null;
}

function getProjectGitBootstrapSkipReason(request: ProjectGitBootstrapRequest): string | null {
  const workingDir = request.workingDir?.trim();
  const remoteHostId = request.remoteHostId?.trim();
  if (!workingDir) return 'not-local-project';
  if (request.workspaceKind === 'dialogue') return 'not-local-project';
  if (remoteHostId) return 'not-local-project';
  if ((request.autoInitProjectGit ?? request.autoSnapshotEnabled) !== true) {
    return 'git-safety-disabled';
  }
  return null;
}

export async function ensureProjectGitInitialized(
  request: ProjectGitBootstrapRequest,
): Promise<ProjectGitBootstrapResult> {
  const skipReason = getProjectGitBootstrapSkipReason(request);
  if (skipReason) {
    return { status: 'skipped', reason: skipReason };
  }

  const workingDir = path.resolve(request.workingDir!);
  return withProjectBootstrapQueue(workingDir, () =>
    ensureProjectGitInitializedInner({ ...request, workingDir }),
  );
}

async function ensureProjectGitInitializedInner(
  request: ProjectGitBootstrapRequest & { workingDir: string },
): Promise<ProjectGitBootstrapResult> {
  try {
    const stat = await fs.stat(request.workingDir, { bigint: true });
    if (!stat.isDirectory()) {
      return { status: 'skipped', reason: 'not-directory' };
    }

    const before = await detectCwd(request.workingDir, request.assertCurrent
      ? { repairSafeDirectory: false }
      : undefined);
    if (!before.gitInstalled) {
      return { status: 'skipped', reason: 'git-unavailable' };
    }
    const sessionId = request.sessionId?.trim();
    const guardedSessionId = request.assertCurrent ? sessionId : undefined;
    if (before.isGitRepo) {
      if (!guardedSessionId || !(await canResumeInitialSnapshot(request.workingDir, guardedSessionId))) {
        return { status: 'already-git', repoRoot: before.repoRoot };
      }
    } else {
      pendingInitialSnapshots.delete(request.workingDir);
      if (!(await isDirectoryEffectivelyEmpty(request.workingDir))) {
        return { status: 'skipped', reason: 'non-empty-project' };
      }

      await gitExec(['init'], request.workingDir, request.assertCurrent
        ? { assertBeforeSpawn: request.assertCurrent, repairSafeDirectory: false }
        : undefined);
      if (guardedSessionId) await rememberInitialSnapshot(request.workingDir, guardedSessionId);
    }

    request.assertCurrent?.();
    const snapshot = await createSnapshotDetailed(request.workingDir, {
      label: INITIAL_PROJECT_LABEL,
      meta: {
        sessionId: sessionId || FALLBACK_SESSION_ID,
        kind: 'manual',
      },
      allowEmpty: true,
      assertCurrent: request.assertCurrent,
    });
    pendingInitialSnapshots.delete(request.workingDir);

    log.info('[project-git-bootstrap] initialized empty project git repository', {
      source: request.source,
      workingDir: request.workingDir,
      commit: snapshot.commit?.slice(0, 8) ?? null,
      included: snapshot.includedFiles.length,
      skipped: snapshot.skippedFiles.length,
    });

    return {
      status: 'initialized',
      repoRoot: request.workingDir,
      commit: snapshot.commit,
      includedFiles: snapshot.includedFiles,
      skippedFiles: snapshot.skippedFiles,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn('[project-git-bootstrap] failed (swallowed)', {
      source: request.source,
      workingDir: request.workingDir,
      error: message,
    });
    return { status: 'failed', reason: message };
  }
}

function readBootstrapHead(dir: string): Promise<BigIntStats | null> {
  return fs.lstat(path.join(dir, '.git', 'HEAD'), { bigint: true }).then(
    (head) => head.isFile() && head.dev !== 0n && head.ino !== 0n ? head : null,
    () => null,
  );
}

async function rememberInitialSnapshot(dir: string, sessionId: string): Promise<void> {
  const head = await readBootstrapHead(dir);
  if (!head) return;
  if (pendingInitialSnapshots.size >= MAX_PENDING_INITIAL_SNAPSHOTS) {
    const oldest = pendingInitialSnapshots.keys().next().value;
    if (oldest !== undefined) pendingInitialSnapshots.delete(oldest);
  }
  pendingInitialSnapshots.set(dir, { sessionId, head });
}

async function canResumeInitialSnapshot(dir: string, sessionId: string): Promise<boolean> {
  const pending = pendingInitialSnapshots.get(dir);
  if (pending?.sessionId !== sessionId) return false;
  const head = await readBootstrapHead(dir);
  if (head?.dev === pending.head.dev && head.ino === pending.head.ino &&
      head.ctimeNs === pending.head.ctimeNs && await isDirectoryEffectivelyEmpty(dir, true)) {
    try {
      await gitExec(['rev-parse', '--verify', '--quiet', 'HEAD'], dir, { repairSafeDirectory: false });
    } catch (error) {
      if (error instanceof GitExecError && error.exitCode === 1) return true;
    }
  }
  pendingInitialSnapshots.delete(dir);
  return false;
}

async function isDirectoryEffectivelyEmpty(dir: string, skipRootGitDirectory = false): Promise<boolean> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (skipRootGitDirectory && entry.name === '.git' && entry.isDirectory()) continue;
    if (IGNORED_EMPTY_DIR_ENTRIES.has(entry.name)) continue;
    if (!entry.isDirectory()) return false;
    if (!(await isDirectoryEffectivelyEmpty(path.join(dir, entry.name)))) return false;
  }
  return true;
}

async function withProjectBootstrapQueue<T>(
  workingDir: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(workingDir);
  const previous = bootstrapQueues.get(key) ?? Promise.resolve();
  let releaseCurrent!: () => void;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  const queued = previous.then(
    () => current,
    () => current,
  );
  bootstrapQueues.set(key, queued);
  void queued.finally(() => {
    if (bootstrapQueues.get(key) === queued) bootstrapQueues.delete(key);
  });

  try {
    await operationWait(previous.catch(() => undefined));
    operationCheckpoint();
    return await task();
  } finally {
    releaseCurrent();
  }
}
