export type SessionRouteLock = <T>(
  sessionId: string, task: () => Promise<T>, getStage?: () => string | undefined, signal?: AbortSignal,
) => Promise<T>;

const passthroughLock: SessionRouteLock = async (_sessionId, task) => task();
let routeLock: SessionRouteLock = passthroughLock;

export function setSessionRouteLockImplementation(lock: SessionRouteLock | null): void {
  routeLock = lock ?? passthroughLock;
}

export function withSessionRouteLock<T>(
  sessionId: string,
  task: () => Promise<T>,
  signal?: AbortSignal,
  getStage?: () => string | undefined,
): Promise<T> {
  if (!signal) {
    return getStage ? routeLock(sessionId, task, getStage) : routeLock(sessionId, task);
  }
  signal.throwIfAborted();
  return routeLock(sessionId, task, getStage, signal);
}

export function withSessionRouteLocks<T>(
  sessionIds: readonly string[],
  task: () => Promise<T>,
  getStage?: () => string | undefined,
): Promise<T> {
  const ordered = [...new Set(sessionIds)].sort();
  const acquire = (index: number): Promise<T> => {
    const sessionId = ordered[index];
    if (sessionId === undefined) return task();
    return getStage ? routeLock(sessionId, () => acquire(index + 1), getStage) : routeLock(sessionId, () => acquire(index + 1));
  };
  return acquire(0);
}
