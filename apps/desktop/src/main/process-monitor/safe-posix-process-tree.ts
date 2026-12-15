import type { OsProcessRow, OsProcessSnapshot } from './agent-scan.js';

export type SafePosixTreeTerminationResult = 'terminated' | 'root-not-found';

export interface SafePosixTreeTerminationOptions {
  rootPid: number;
  rootStartIdentity: string;
  rootStateBeforeStop: string | null;
  scan(): OsProcessSnapshot;
  signal(pid: number, signal: NodeJS.Signals): void;
  isExpectedRoot(row: OsProcessRow): boolean;
}

function isMissingProcess(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ESRCH';
}

function isPosixStoppedOrZombie(state: string | null): boolean {
  return state != null && /^[TZ]/.test(state);
}

function resumeStoppedProcesses(
  stoppedPids: readonly number[],
  signal: SafePosixTreeTerminationOptions['signal'],
): unknown[] {
  const errors: unknown[] = [];
  for (let index = stoppedPids.length - 1; index >= 0; index -= 1) {
    try {
      signal(stoppedPids[index]!, 'SIGCONT');
    } catch (error) {
      if (!isMissingProcess(error)) errors.push(error);
    }
  }
  return errors;
}

interface FrozenProcessIdentity {
  pid: number;
  ppid: number;
  startIdentity: string;
  root: boolean;
}

export function terminateSafePosixProcessTree(
  opts: SafePosixTreeTerminationOptions,
): SafePosixTreeTerminationResult {
  const { rootPid, rootStartIdentity, rootStateBeforeStop, scan, signal, isExpectedRoot } = opts;
  const stoppedPids: number[] = [];
  const resumeOnFailurePids: number[] = [];
  const seen = new Set<number>([rootPid]);
  let completed = false;
  let result: SafePosixTreeTerminationResult | undefined;
  let primaryError: unknown;
  let failed = false;

  const execute = (): SafePosixTreeTerminationResult => {
    try {
      signal(rootPid, 'SIGSTOP');
    } catch (error) {
      if (isMissingProcess(error)) return 'root-not-found';
      throw error;
    }
    stoppedPids.push(rootPid);
    if (!isPosixStoppedOrZombie(rootStateBeforeStop)) resumeOnFailurePids.push(rootPid);

    let frontier: FrozenProcessIdentity[] = [
      { pid: rootPid, ppid: -1, startIdentity: rootStartIdentity, root: true },
    ];
    while (frontier.length > 0) {
      const snapshot = scan();
      const rowsByPid = new Map(snapshot.rows.map((row) => [row.pid, row]));
      const nextFrontier: FrozenProcessIdentity[] = [];

      for (const expected of frontier) {
        const current = rowsByPid.get(expected.pid);
        if (expected.root && (!current || !isExpectedRoot(current))) {
          if (current && current.startIdentity !== expected.startIdentity) {
            const recoveryIndex = resumeOnFailurePids.indexOf(rootPid);
            if (recoveryIndex >= 0) resumeOnFailurePids.splice(recoveryIndex, 1);
          }
          return 'root-not-found';
        }
        if (
          !current ||
          (!expected.root &&
            (current.ppid !== expected.ppid || current.startIdentity !== expected.startIdentity))
        ) {
          throw new Error(`stopped process identity changed before confirmation: ${expected.pid}`);
        }
        if (!isPosixStoppedOrZombie(current.state)) {
          throw new Error(`process did not enter stopped state: ${expected.pid}`);
        }
      }

      for (const parent of frontier) {
        for (const childPid of snapshot.childrenByParent.get(parent.pid) ?? []) {
          if (seen.has(childPid)) continue;
          const child = rowsByPid.get(childPid);
          if (!child || child.ppid !== parent.pid || !child.startIdentity) continue;

          try {
            signal(childPid, 'SIGSTOP');
          } catch (error) {
            if (isMissingProcess(error)) {
              throw new Error(`process exited before its descendants could be frozen: ${childPid}`);
            }
            throw error;
          }

          seen.add(childPid);
          stoppedPids.push(childPid);
          if (!isPosixStoppedOrZombie(child.state)) resumeOnFailurePids.push(childPid);
          nextFrontier.push({
            pid: childPid,
            ppid: parent.pid,
            startIdentity: child.startIdentity,
            root: false,
          });
        }
      }

      frontier = nextFrontier;
    }

    for (let index = stoppedPids.length - 1; index >= 0; index -= 1) {
      try {
        signal(stoppedPids[index]!, 'SIGKILL');
      } catch (error) {
        if (!isMissingProcess(error)) throw error;
      }
    }

    return 'terminated';
  };

  try {
    result = execute();
    completed = result === 'terminated';
  } catch (error) {
    failed = true;
    primaryError = error;
  }

  if (!completed) {
    const recoveryErrors = resumeStoppedProcesses(resumeOnFailurePids, signal);
    if (recoveryErrors.length > 0) {
      throw new AggregateError(
        failed ? [primaryError, ...recoveryErrors] : recoveryErrors,
        'failed to recover stopped POSIX processes',
      );
    }
  }
  if (failed) throw primaryError;
  return result!;
}
