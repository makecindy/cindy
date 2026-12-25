export function createMakerStartupGate() {
  let complete = false;
  const waiters = new Set<() => void>();

  return {
    assertComplete(): void {
      if (!complete) throw new Error('Maker startup preparation has not completed');
    },
    complete(): void {
      complete = true;
      for (const wake of waiters) wake();
      waiters.clear();
    },
    wait(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
      if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false);
      if (complete) return Promise.resolve(true);
      return new Promise((resolve) => {
        const finish = (ready: boolean) => {
          clearTimeout(timer);
          waiters.delete(wake);
          signal?.removeEventListener('abort', abort);
          resolve(ready);
        };
        const wake = () => finish(true);
        const abort = () => finish(false);
        const timer = setTimeout(abort, timeoutMs);
        waiters.add(wake);
        signal?.addEventListener('abort', abort, { once: true });
      });
    },
  };
}

export const makerStartupGate = createMakerStartupGate();
