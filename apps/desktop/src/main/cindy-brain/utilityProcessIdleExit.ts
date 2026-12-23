export interface UtilityProcessIdleExitOptions {
  pollMs?: number;
  idleSamples?: number;
  activeResources?: () => readonly string[];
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
