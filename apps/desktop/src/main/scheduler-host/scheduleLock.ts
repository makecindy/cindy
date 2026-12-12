const inflight = new Map<string, Promise<void>>();

export async function withScheduleLock<T>(
  scheduleId: string,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = inflight.get(scheduleId) ?? Promise.resolve();
  let started = false;
  let rejectQueuedAbort!: (reason: Error) => void;
  const queuedAbort = new Promise<never>((_, reject) => {
    rejectQueuedAbort = reject;
  });
  const runWhenNotAborted = async (): Promise<T> => {
    if (signal.aborted) {
      throw new Error('schedule execution aborted before acquiring schedule lock');
    }
    started = true;
    return fn();
  };
  const next = prev.then(runWhenNotAborted, runWhenNotAborted);
  const marker = next.then(
    () => undefined,
    () => undefined,
  );
  inflight.set(scheduleId, marker);
  const cleanup = (): void => {
    if (inflight.get(scheduleId) === marker) {
      inflight.delete(scheduleId);
    }
  };
  void next.then(cleanup, cleanup);
  const onAbort = (): void => {
    if (!started) {
      rejectQueuedAbort(new Error('schedule execution aborted while waiting for schedule lock'));
    }
  };
  try {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    return await Promise.race([next, queuedAbort]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
