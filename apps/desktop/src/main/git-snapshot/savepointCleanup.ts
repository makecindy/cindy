import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { inArray, isNotNull } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current';
import { sessions } from '../localDb/schema';
import { createLogger } from '../logger';
import { isExistingDirectory } from '../worktree/existingDirectory';
import { createGitUnavailableCheck } from '../worktree/gitAvailability';
import { gitExec } from '../worktree/gitExec';
import { createConsecutiveTimeoutBreaker, isGitTimeoutError } from '../worktree/gitProbeBreaker';
import { gitPathOutput } from '../worktree/gitPathOutput';
import {
  deleteSavepointRef,
  listSavepointRefs,
  SAVEPOINT_ABORT_KILL_GRACE_MS,
} from './savepointRefs';

const log = createLogger('git-snapshot');

const RECONCILE_MAX_WORKDIRS = 200;
const RECONCILE_MAX_DISTINCT_SCAN = 1_000;
const RECONCILE_GIT_OPTS = {
  timeoutMs: 5_000,
  lowPriority: true,
  repairSafeDirectory: false,
  avoidMacGitInstallPrompt: true,
  extraEnv: { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
};

export interface SavepointCleanupDeps {
  isDirectory?: (dirPath: string) => Promise<boolean>;
  signal?: AbortSignal;
}

type ResolveRepoRootResult =
  | { kind: 'repo'; repoRoot: string }
  | { kind: 'skip' }
  | { kind: 'git-missing' };

async function resolveSavepointRepoRoot(
  workingDir: string,
  isGitUnavailable: (err: unknown) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<ResolveRepoRootResult> {
  if (signal?.aborted) return { kind: 'skip' };
  const probeOpts = signal
    ? { ...RECONCILE_GIT_OPTS, signal, abortKillGraceMs: SAVEPOINT_ABORT_KILL_GRACE_MS }
    : RECONCILE_GIT_OPTS;
  try {
    let repoRoot = '';
    let gitDirRaw = '';
    let commonDirRaw = '';
    const combined = await gitExec(
      ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'],
      workingDir,
      probeOpts,
    );
    if (signal?.aborted) return { kind: 'skip' };
    const recordSeparator = process.platform === 'win32' ? /\r?\n/ : '\n';
    const lines = gitPathOutput(combined.stdout).split(recordSeparator);
    if (lines.length === 3) {
      [repoRoot, gitDirRaw, commonDirRaw] = lines;
    } else {
      repoRoot = gitPathOutput((await gitExec(['rev-parse', '--show-toplevel'], workingDir, probeOpts)).stdout);
      if (!repoRoot || signal?.aborted) return { kind: 'skip' };
      const [gitDir, commonDir] = await Promise.all([
        gitExec(['rev-parse', '--git-dir'], workingDir, probeOpts),
        gitExec(['rev-parse', '--git-common-dir'], workingDir, probeOpts),
      ]);
      gitDirRaw = gitPathOutput(gitDir.stdout);
      commonDirRaw = gitPathOutput(commonDir.stdout);
    }
    if (!repoRoot || !gitDirRaw || !commonDirRaw) return { kind: 'skip' };
    const isInsideWorktree =
      path.resolve(workingDir, gitDirRaw) !==
      path.resolve(workingDir, commonDirRaw);
    if (isInsideWorktree) return { kind: 'skip' };
    return { kind: 'repo', repoRoot };
  } catch (err) {
    if (signal?.aborted) return { kind: 'skip' };
    if (isGitTimeoutError(err)) throw err;
    if (await isGitUnavailable(err)) return { kind: 'git-missing' };
    return { kind: 'skip' };
  }
}

export async function reconcileSavepointRefsForDeletedSessions(
  deps?: SavepointCleanupDeps,
): Promise<void> {
  const signal = deps?.signal;
  if (signal?.aborted) return;
  const isDirectory = deps?.isDirectory ?? isExistingDirectory;
  let rows: Array<{ id: string; status: string | null; workingDir: string | null }>;
  try {
    const db = getDbClient().drizzle;
    rows = await db
      .select({ id: sessions.id, status: sessions.status, workingDir: sessions.workingDir })
      .from(sessions)
      .where(isNotNull(sessions.workingDir));
  } catch (err) {
    log.warn('[savepoint-cleanup] reconcile skipped: session query failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const workDirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const row of rows) {
    if (!row.workingDir || seenDirs.has(row.workingDir)) continue;
    seenDirs.add(row.workingDir);
    workDirs.push(row.workingDir);
    if (workDirs.length >= RECONCILE_MAX_DISTINCT_SCAN) break;
  }

  const seenRepoRoots = new Set<string>();
  const isGitUnavailable = createGitUnavailableCheck(
    gitExec,
    signal
      ? { ...RECONCILE_GIT_OPTS, signal, abortKillGraceMs: SAVEPOINT_ABORT_KILL_GRACE_MS }
      : RECONCILE_GIT_OPTS,
  );
  const refOpts = signal
    ? {
        signal,
        timeoutMs: RECONCILE_GIT_OPTS.timeoutMs,
        abortKillGraceMs: SAVEPOINT_ABORT_KILL_GRACE_MS,
      }
    : { timeoutMs: RECONCILE_GIT_OPTS.timeoutMs };
  const probes = createConsecutiveTimeoutBreaker();
  let probedExistingDirs = 0;
  let checkedDirs = 0;
  for (const workingDir of workDirs) {
    if (signal?.aborted) break;
    if (probes.tripped) {
      log.info('[savepoint-cleanup] stopping background scan after repeated Git timeouts', { probedExistingDirs });
      break;
    }
    if (probedExistingDirs >= RECONCILE_MAX_WORKDIRS) break;
    if (++checkedDirs % 128 === 0) await setImmediate();
    if (signal?.aborted) break;
    try {
      if (!(await isDirectory(workingDir))) continue;
      if (signal?.aborted) break;
      probedExistingDirs += 1;
      const probe = await probes.run(() => resolveSavepointRepoRoot(workingDir, isGitUnavailable, signal));
      if (signal?.aborted || probe.skipped) break;
      const resolved = probe.value;
      if (resolved.kind === 'git-missing') break;
      if (resolved.kind !== 'repo') continue;
      const { repoRoot } = resolved;
      if (seenRepoRoots.has(repoRoot)) continue;
      seenRepoRoots.add(repoRoot);

      const refs = await listSavepointRefs(repoRoot, refOpts);
      if (signal?.aborted) break;
      if (refs.length === 0) continue;

      const db = getDbClient().drizzle;
      const owners = await db
        .select({ id: sessions.id, status: sessions.status })
        .from(sessions)
        .where(inArray(sessions.id, refs.map((ref) => ref.sessionId)));
      if (signal?.aborted) break;
      const deletableIds = new Set(
        owners.filter((owner) => owner.status === 'deleted').map((owner) => owner.id),
      );

      for (const ref of refs) {
        if (signal?.aborted) break;
        if (!deletableIds.has(ref.sessionId)) continue;
        await deleteSavepointRef(repoRoot, ref.sessionId, refOpts);
        log.info('[savepoint-cleanup] orphan savepoint chain removed', {
          sessionId: ref.sessionId,
          repoRoot,
        });
      }
    } catch (err) {
      if (signal?.aborted) break;
      log.debug('[savepoint-cleanup] reconcile for workdir failed (continuing)', {
        workingDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
