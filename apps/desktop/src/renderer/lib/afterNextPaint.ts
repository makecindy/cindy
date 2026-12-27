const DEFAULT_FALLBACK_MS = 32;

export function scheduleAfterNextPaint(
  callback: () => void,
  fallbackMs = DEFAULT_FALLBACK_MS,
): () => void {
  let done = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const clearPending = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    timerId = null;
  };

  const run = () => {
    if (done) return;
    done = true;
    clearPending();
    callback();
  };

  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(run);
    timerId = setTimeout(run, fallbackMs);
  } else {
    timerId = setTimeout(run, 0);
  }

  return () => {
    done = true;
    clearPending();
  };
}
