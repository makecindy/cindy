import type { Logger, MakerSessionCloseFacts } from '@cindy/maker-core';

import { desktopMakerLogger } from './logger-adapter.js';

type Timer = ReturnType<typeof setTimeout>;

export function shouldSkipOnCloseSideEffects(
  close: MakerSessionCloseFacts,
  suppressedAtEntry: boolean,
): boolean {
  return close.transient || close.reason === 'runtime-refresh' || suppressedAtEntry;
}

export function createRehydrateCloseSuppression(
  log: Pick<Logger, 'debug' | 'warn'>,
  timeoutMs = 30_000,
) {
  const suppressed = new Map<string, Timer>();
  let shutdownSuppressed = false;

  function release(sessionId: string, timer?: Timer): void {
    const current = suppressed.get(sessionId);
    if (!current) return;
    if (timer && current !== timer) return;
    clearTimeout(current);
    suppressed.delete(sessionId);
  }

  async function withSuppressed<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    release(sessionId);
    const timer = setTimeout(() => {
      if (suppressed.get(sessionId) !== timer) return;
      log.warn('rehydrate suppress timeout, releasing', { sessionId });
      suppressed.delete(sessionId);
    }, timeoutMs);
    suppressed.set(sessionId, timer);
    try {
      return await fn();
    } finally {
      release(sessionId, timer);
    }
  }

  async function runOnCloseSideEffects(
    sessionId: string,
    fn: () => Promise<void>,
    opts?: { skip?: boolean },
  ): Promise<void> {
    if (opts?.skip === true) {
      log.debug('skip onClose side-effects: transient close', { sessionId });
      return;
    }
    if (shutdownSuppressed) {
      log.debug('skip onClose side-effects during shutdown', { sessionId });
      return;
    }
    if (suppressed.has(sessionId)) {
      log.debug('skip onClose side-effects during rehydrate', { sessionId });
      return;
    }
    await fn();
  }

  function suppressAllForShutdown(): void {
    shutdownSuppressed = true;
  }

  function resetForTest(): void {
    for (const timer of suppressed.values()) clearTimeout(timer);
    suppressed.clear();
    shutdownSuppressed = false;
  }

  return {
    withSuppressed,
    runOnCloseSideEffects,
    suppressAllForShutdown,
    resetForTest,
    isSuppressed: (sessionId: string) => suppressed.has(sessionId),
  };
}

export const rehydrateCloseSuppression = createRehydrateCloseSuppression(
  desktopMakerLogger.child('rehydrate-close'),
);

export function withRehydrateCloseSuppressed<T>(
  sessionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  return rehydrateCloseSuppression.withSuppressed(sessionId, fn);
}
