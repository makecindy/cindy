export async function restartBotRuntime(
  sessionId: string,
  assertOwnerCurrent: () => void,
  deps: {
    stopInput(sessionId: string): void;
    withSessionLock<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
    rebuild(sessionId: string, assertCurrent: () => void, signal: AbortSignal): Promise<void>;
    onClosed(sessionId: string): void;
  },
): Promise<void> {
  const controller = new AbortController();
  const assertCurrent = () => {
    assertOwnerCurrent();
    controller.signal.throwIfAborted();
  };
  assertCurrent();
  deps.stopInput(sessionId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error('Bot restart timed out');
      controller.abort(error);
      reject(error);
    }, 30_000);
  });
  const operation = deps.withSessionLock(sessionId, async () => {
    assertCurrent();
    await deps.rebuild(sessionId, assertCurrent, controller.signal);
    assertCurrent();
    deps.onClosed(sessionId);
  });
  try {
    await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function rebuildAndClearPendingSwitch<TCaptured>(
  sessionId: string,
  assertCurrent: () => void,
  deps: {
    capturePending(sessionId: string): Promise<TCaptured | undefined>;
    prepareRebuild(sessionId: string, assertCurrent: () => void): Promise<void>;
    clearPendingIfUnchanged(sessionId: string, captured: TCaptured): Promise<boolean>;
    onPendingCleared?(sessionId: string): void;
  },
): Promise<void> {
  const pendingBeforeRebuild = await deps.capturePending(sessionId);
  assertCurrent();
  await deps.prepareRebuild(sessionId, assertCurrent);
  if (pendingBeforeRebuild !== undefined) {
    assertCurrent();
    if (await deps.clearPendingIfUnchanged(sessionId, pendingBeforeRebuild)) {
      deps.onPendingCleared?.(sessionId);
    }
  }
}
