export interface BotCanonicalReplacementOptions {
  allowPendingQueuedInput?: boolean;
}

type BotCanonicalReplacementOperation<T> = () => Promise<T>;
type BotCanonicalReplacementCoordinator = <T>(
  sessionId: string,
  operation: BotCanonicalReplacementOperation<T>,
  options?: BotCanonicalReplacementOptions,
) => Promise<T>;

let coordinator: BotCanonicalReplacementCoordinator = async (_sessionId, operation) =>
  operation();

export function createBotCanonicalReplacementCoordinator(deps: {
  ensureQueueRestored(sessionId: string): Promise<boolean>;
  withSessionLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
  isActiveBusy(sessionId: string): boolean;
  isQueueBusy(sessionId: string): boolean;
  onBusy(): never;
}): BotCanonicalReplacementCoordinator {
  return async (sessionId, operation, options) => {
    const checkPendingQueue = options?.allowPendingQueuedInput !== true;
    if (checkPendingQueue && !(await deps.ensureQueueRestored(sessionId))) {
      deps.onBusy();
    }
    return deps.withSessionLock(sessionId, async () => {
      const activeBusy = deps.isActiveBusy(sessionId);
      const queueBusy = checkPendingQueue && deps.isQueueBusy(sessionId);
      if (activeBusy || queueBusy) {
        deps.onBusy();
      }
      return operation();
    });
  };
}

export function configureBotCanonicalReplacementCoordinator(
  next: BotCanonicalReplacementCoordinator,
): void {
  coordinator = next;
}

export function coordinateBotCanonicalReplacement<T>(
  sessionId: string,
  operation: BotCanonicalReplacementOperation<T>,
  options?: BotCanonicalReplacementOptions,
): Promise<T> {
  return coordinator(sessionId, operation, options);
}
