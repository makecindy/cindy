/**
 * Lightweight process-wide epoch tracking whether a local `git` binary has been
 * observed running. Kept in its own leaf module so `detectCwd` can read it even
 * when callers or tests stub `gitExec.ts` directly.
 */

let gitAvailableEpoch = 0;

/**
 * Monotonic counter bumped whenever a `git` child process starts and exits with
 * a numeric exit code (including non-zero). Used by read-only discovery probes
 * to invalidate a missing-git negative cache immediately if Git runs elsewhere.
 */
export function getGitAvailableEpoch(): number {
  return gitAvailableEpoch;
}

/** Record that a `git` process successfully started and exited normally. */
export function recordGitProcessObserved(): void {
  gitAvailableEpoch++;
}
