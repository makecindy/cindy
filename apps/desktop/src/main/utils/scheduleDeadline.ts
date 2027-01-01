const MAX_TIMEOUT_MS = 2_147_483_647;

function scheduleUnrefUntil(
  callback: () => void,
  deadlineAt: number,
  clock: () => number,
  initialRemaining: number,
): () => void {
  let timer: ReturnType<typeof setTimeout>;
  const segmented = initialRemaining > MAX_TIMEOUT_MS;

  function arm(remaining: number): void {
    timer = setTimeout(segmented ? check : callback, Math.min(Math.max(remaining, 0), MAX_TIMEOUT_MS));
    timer.unref?.();
  }

  function check(): void {
    const remaining = deadlineAt - clock();
    if (remaining > 0) arm(remaining);
    else callback();
  }

  arm(initialRemaining);
  return () => clearTimeout(timer);
}

export function scheduleUnrefDeadline(
  callback: () => void,
  deadlineAt: number,
  clock: () => number = Date.now,
): () => void {
  return scheduleUnrefUntil(callback, deadlineAt, clock, deadlineAt - clock());
}

export function scheduleUnrefTimeout(callback: () => void, delayMs: number): () => void {
  const delay = Math.max(0, delayMs);
  const clock = (): number => Date.now();
  return scheduleUnrefUntil(callback, clock() + delay, clock, delay);
}
