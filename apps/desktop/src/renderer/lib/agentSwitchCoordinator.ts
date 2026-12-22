const switchQueues = new Map<string, Promise<void>>();
const writeSeqs = new Map<string, number>();
const pendingOperations = new Map<string, Set<symbol>>();
const pendingSendDispatches = new Map<string, Set<symbol>>();
const pendingListeners = new Set<() => void>();

function emitPendingChange(): void {
  for (const listener of pendingListeners) listener();
}

export function nextAgentSwitchWriteSeq(sessionId: string): number {
  const next = (writeSeqs.get(sessionId) ?? 0) + 1;
  writeSeqs.set(sessionId, next);
  return next;
}

export function getAgentSwitchWriteSeq(sessionId: string): number {
  return writeSeqs.get(sessionId) ?? 0;
}

export function runAgentSwitchExclusive<T>(
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  const base = switchQueues.get(sessionId) ?? Promise.resolve();
  const run = base.then(task, task);
  switchQueues.set(
    sessionId,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

export function reserveAgentSwitchExclusive(sessionId: string): {
  ready: Promise<void>;
  release: () => void;
} {
  const base = switchQueues.get(sessionId) ?? Promise.resolve();
  const ready = base.then(() => undefined);
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  switchQueues.set(
    sessionId,
    ready.then(() => gate),
  );

  let released = false;
  return {
    ready,
    release: () => {
      if (released) return;
      released = true;
      releaseGate();
    },
  };
}

export function beginAgentSwitchOperation(sessionId: string): () => void {
  const token = Symbol(sessionId);
  const tokens = pendingOperations.get(sessionId) ?? new Set<symbol>();
  tokens.add(token);
  pendingOperations.set(sessionId, tokens);
  emitPendingChange();

  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const current = pendingOperations.get(sessionId);
    if (!current?.delete(token)) return;
    if (current.size === 0) pendingOperations.delete(sessionId);
    emitPendingChange();
  };
}

export async function runRemoteModelSelection(
  sessionId: string,
  select: () => Promise<void | boolean>,
): Promise<void | boolean> {
  if (hasPendingAgentSendDispatch(sessionId)) return false;
  const finish = beginAgentSwitchOperation(sessionId);
  try {
    return await select();
  } finally {
    finish();
  }
}

export function hasPendingAgentSwitchOperation(sessionId: string): boolean {
  return (pendingOperations.get(sessionId)?.size ?? 0) > 0;
}

export function beginAgentSendDispatch(sessionId: string): () => void {
  const token = Symbol(sessionId);
  const tokens = pendingSendDispatches.get(sessionId) ?? new Set<symbol>();
  tokens.add(token);
  pendingSendDispatches.set(sessionId, tokens);
  emitPendingChange();

  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const current = pendingSendDispatches.get(sessionId);
    if (!current?.delete(token)) return;
    if (current.size === 0) pendingSendDispatches.delete(sessionId);
    emitPendingChange();
  };
}

export function tryBeginAgentSendDispatch(sessionId: string): (() => void) | null {
  if (hasPendingAgentSwitchOperation(sessionId)) return null;
  return beginAgentSendDispatch(sessionId);
}

export function hasPendingAgentSendDispatch(sessionId: string): boolean {
  return (pendingSendDispatches.get(sessionId)?.size ?? 0) > 0;
}

export function subscribeAgentSwitchPending(listener: () => void): () => void {
  pendingListeners.add(listener);
  return () => pendingListeners.delete(listener);
}

export function disposeAgentSwitchSession(sessionId: string): void {
  switchQueues.delete(sessionId);
  writeSeqs.delete(sessionId);
  const hadPendingSwitch = pendingOperations.delete(sessionId);
  const hadPendingSend = pendingSendDispatches.delete(sessionId);
  const pendingChanged = hadPendingSwitch || hadPendingSend;
  if (pendingChanged) emitPendingChange();
}

export function __resetAgentSwitchCoordinatorForTests(): void {
  switchQueues.clear();
  writeSeqs.clear();
  pendingOperations.clear();
  pendingSendDispatches.clear();
}
