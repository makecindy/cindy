import { createLogger } from '../logger';
import { gitExec, GitExecError } from '../worktree/gitExec';
import { snapshotNoHooksArgs } from './isolatedGitExec';

const log = createLogger('git-snapshot');

export const SAVEPOINT_REF_NAMESPACE = 'refs/cindy/savepoints/';
export const DEFAULT_SAVEPOINT_REF_TIMEOUT_MS = 5_000;
export const SAVEPOINT_ABORT_KILL_GRACE_MS = 200;

export interface SavepointRefGitOpts {
  signal?: AbortSignal;
  timeoutMs?: number;
  abortKillGraceMs?: number;
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class InvalidSavepointSessionIdError extends Error {
  constructor(readonly sessionId: string) {
    super('session id is not a valid savepoint ref component');
    this.name = 'InvalidSavepointSessionIdError';
  }
}

function refForSession(namespace: string, sessionId: string): string {
  if (!SAFE_SESSION_ID_RE.test(sessionId)) {
    throw new InvalidSavepointSessionIdError(sessionId);
  }
  return `${namespace}${sessionId}`;
}

export function savepointRefForSession(sessionId: string): string {
  return refForSession(SAVEPOINT_REF_NAMESPACE, sessionId);
}

export function preRollbackRefForSession(sessionId: string): string {
  return refForSession('refs/cindy/pre-rollback/', sessionId);
}

export async function readSavepointTip(
  repoRoot: string,
  sessionId: string,
  deadlineAtMs?: number,
): Promise<string | null> {
  const ref = savepointRefForSession(sessionId);
  try {
    const { stdout } = await gitExec(
      ['rev-parse', '--verify', '--quiet', ref],
      repoRoot,
      { avoidMacGitInstallPrompt: true, ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}) },
    );
    return stdout.trim() || null;
  } catch (err) {
    if (err instanceof GitExecError && err.exitCode === 1) return null;
    throw err;
  }
}

export async function deleteSavepointRef(
  repoRoot: string,
  sessionId: string,
  opts?: SavepointRefGitOpts,
): Promise<void> {
  if (opts?.signal?.aborted) return;
  let ref: string;
  try {
    ref = savepointRefForSession(sessionId);
  } catch {
    return;
  }
  try {
    const noHooksArgs = await snapshotNoHooksArgs();
    if (opts?.signal?.aborted) return;
    await gitExec([...noHooksArgs, 'update-ref', '-d', ref], repoRoot, {
      avoidMacGitInstallPrompt: true,
      timeoutMs: opts?.timeoutMs ?? DEFAULT_SAVEPOINT_REF_TIMEOUT_MS,
      ...(opts?.signal
        ? {
            signal: opts.signal,
            abortKillGraceMs: opts.abortKillGraceMs ?? SAVEPOINT_ABORT_KILL_GRACE_MS,
          }
        : {}),
    });
  } catch (err) {
    log.debug('[savepoint-refs] delete ref failed (ignored)', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function listSavepointRefs(
  repoRoot: string,
  opts?: SavepointRefGitOpts,
): Promise<Array<{ sessionId: string; sha: string }>> {
  const { stdout } = await gitExec(
    ['for-each-ref', '--format=%(refname)%00%(objectname)', SAVEPOINT_REF_NAMESPACE],
    repoRoot,
    {
      avoidMacGitInstallPrompt: true,
      timeoutMs: opts?.timeoutMs ?? DEFAULT_SAVEPOINT_REF_TIMEOUT_MS,
      ...(opts?.signal
        ? {
            signal: opts.signal,
            abortKillGraceMs: opts.abortKillGraceMs ?? SAVEPOINT_ABORT_KILL_GRACE_MS,
          }
        : {}),
    },
  );
  const out: Array<{ sessionId: string; sha: string }> = [];
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const [refname, sha] = line.split('\0');
    if (!refname?.startsWith(SAVEPOINT_REF_NAMESPACE) || !sha) continue;
    out.push({ sessionId: refname.slice(SAVEPOINT_REF_NAMESPACE.length), sha });
  }
  return out;
}
