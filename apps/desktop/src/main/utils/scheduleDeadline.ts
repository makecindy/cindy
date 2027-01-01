const MAX_TIMEOUT_MS = 2_147_483_647;

export function scheduleUnrefTimeout(callback: () => void, delayMs: number): () => void {
  const deadline = Date.now() + delayMs;
  let timer: ReturnType<typeof setTimeout>;

  function checkDeadline(): void {
    const remaining = deadline - Date.now();
    if (remaining > 0) arm(remaining);
    else callback();
  }

  function arm(remaining: number): void {
    timer = setTimeout(delayMs > MAX_TIMEOUT_MS ? checkDeadline : callback, Math.min(remaining, MAX_TIMEOUT_MS));
    timer.unref?.();
  }

  arm(delayMs);
  return () => clearTimeout(timer);
}
