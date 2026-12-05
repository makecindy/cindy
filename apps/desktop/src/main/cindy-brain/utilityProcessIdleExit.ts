/**
 * Give an Electron utilityProcess the exit rule of a plain Node process.
 *
 * A Node process ends once nothing referenced is left in its event loop. An
 * Electron utilityProcess does not: with an empty loop it stays resident until
 * someone calls `process.exit()` or the parent kills it (verified on Electron 42:
 * no `beforeExit`, no exit, for as long as the main process lives). Code written
 * for Node that relies on draining to finish therefore leaks one ~50 MB process
 * per run on Desktop while behaving correctly in the Node Host.
 *
 * This samples `process.getActiveResourcesInfo()` (which lists only referenced
 * handles, requests and timers) on an unreferenced interval and exits once the
 * loop has been empty for `idleSamples` consecutive samples — the moment Node
 * would already have exited on its own. The interval is unreferenced so it never
 * keeps the loop alive or counts as activity itself.
 */
export interface UtilityProcessIdleExitOptions {
  pollMs?: number;
  idleSamples?: number;
  activeResources?: () => readonly string[];
  /** Defaults to `process.exit()`, which keeps any `process.exitCode` already set. */
  exit?: () => void;
}

export function exitWhenEventLoopIdle(options: UtilityProcessIdleExitOptions = {}): void {
  const pollMs = options.pollMs ?? 1_000;
  const idleSamples = Math.max(1, options.idleSamples ?? 2);
  const activeResources = options.activeResources ?? (() => process.getActiveResourcesInfo());
  const exit = options.exit ?? (() => process.exit());
  let idle = 0;
  const timer = setInterval(() => {
    if (activeResources().length > 0) {
      idle = 0;
      return;
    }
    idle += 1;
    if (idle < idleSamples) return;
    clearInterval(timer);
    exit();
  }, pollMs);
  timer.unref?.();
}
