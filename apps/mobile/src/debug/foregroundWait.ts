export function createForegroundWait(thresholdMs: number, report: (durationMs: number) => void) {
  let elapsed = 0;
  let started: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reported = false;
  let closed = false;

  function sync(active: boolean): number {
    if (closed) return elapsed;
    clearTimeout(timer);
    timer = undefined;
    const now = performance.now();
    if (started !== undefined) elapsed += Math.max(0, now - started);
    started = active ? now : undefined;
    if (!reported && elapsed >= thresholdMs) {
      reported = true;
      report(elapsed);
    } else if (active && !reported) {
      timer = setTimeout(() => {
        if (started !== undefined) sync(true);
      }, Math.ceil(thresholdMs - elapsed));
    }
    return elapsed;
  }

  function dispose() {
    closed = true;
    clearTimeout(timer);
    timer = undefined;
    started = undefined;
  }

  return { sync, dispose };
}
