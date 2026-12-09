export interface GoalInterruption {
  databaseId: string;
  sessionId: string;
  lifecycleId: string;
  interruptedAt: number;
}

export interface GoalAttempt extends GoalInterruption {
  version: 1;
  operationId: string;
  turnStartedAt: number;
  phase: 'attempting' | 'accepted';
}

export type GoalRecovery = 'ordinary' | 'manual' | 'settle-accepted' | 'obsolete';

export function recoverGoalAttempt(current: GoalInterruption, record: unknown): GoalRecovery {
  if (record === null) return 'ordinary';
  if (!record || typeof record !== 'object') return 'manual';
  const r = record as Partial<GoalAttempt>;
  if (r.version !== 1 || typeof r.operationId !== 'string' || !r.operationId
      || typeof r.databaseId !== 'string' || !r.databaseId
      || typeof r.sessionId !== 'string' || !r.sessionId
      || typeof r.lifecycleId !== 'string' || !r.lifecycleId
      || !Number.isSafeInteger(r.interruptedAt) || !Number.isSafeInteger(r.turnStartedAt)
      || (r.phase !== 'attempting' && r.phase !== 'accepted')) return 'manual';
  if (r.databaseId !== current.databaseId || r.sessionId !== current.sessionId
      || r.lifecycleId !== current.lifecycleId) return 'obsolete';
  // beginHostTurn may already have replaced the interrupted turn's marker.
  if (current.interruptedAt !== r.interruptedAt && current.interruptedAt !== r.turnStartedAt) return 'obsolete';
  return r.phase === 'accepted' ? 'settle-accepted' : 'manual';
}

export interface GoalAttemptPorts {
  claim(record: GoalAttempt): Promise<void>;
  assertCurrent(): void;
  send(turnStartedAt: number): Promise<'accepted' | 'rejected'>;
  markAccepted(operationId: string): Promise<void>;
  activate(operationId: string): Promise<void>;
  remove(operationId: string): Promise<void>;
}

// The owner serializes claim and send with ordinary startup dispatch. Storage
// mutations compare operationId, including removal after a confirmed refusal.
export async function dispatchGoalAttempt(
  attempt: Omit<GoalAttempt, 'phase' | 'version'>, ports: GoalAttemptPorts,
) {
  ports.assertCurrent();
  await ports.claim({ ...attempt, version: 1, phase: 'attempting' });
  try {
    ports.assertCurrent();
  } catch (error) {
    await ports.remove(attempt.operationId);
    throw error;
  }
  const reply = await ports.send(attempt.turnStartedAt);
  if (reply === 'accepted') {
    await ports.markAccepted(attempt.operationId);
    await ports.activate(attempt.operationId);
  }
  await ports.remove(attempt.operationId);
  return reply;
}

type ReceiptState = 'restored-head' | 'in-flight' | 'settled' | 'unavailable';

export interface RestoredGoalQueue {
  state(clientId: string): ReceiptState;
  head(): { clientId: string; originalSyntheticTrigger?: string } | undefined;
  canRelease(): boolean;
  release(clientId: string, canSend: (dispatchClientId: string) => boolean): boolean;
  isIdle(): boolean;
  onChange(listener: () => void): () => void;
}

// Shared by the two callers for one specific owner, queue, interruption and
// receipt. release runs in the queue command; the deferred resume runs outside.
export function createRestoredGoalHandoff(
  clientId: string, queue: RestoredGoalQueue, isCurrent: () => boolean,
) {
  let released = false;
  let cancelled = false;
  let completed = false;
  let scheduled = false;
  let unsubscribe: (() => void) | undefined;
  let resume: (() => void) | undefined;
  const valid = () => !cancelled && isCurrent();
  function changed() {
    if (!valid() || queue.state(clientId) === 'unavailable') {
      cancel();
    } else if (resume && !scheduled && queue.state(clientId) === 'settled' && queue.isIdle()) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (!valid()) { cancel(); return; }
        if (!resume || queue.state(clientId) !== 'settled' || !queue.isIdle()) return;
        const next = resume;
        completed = true;
        detach();
        next();
      });
    }
  }
  function detach() {
    unsubscribe?.();
    unsubscribe = undefined;
    resume = undefined;
  }
  function cancel() {
    cancelled = true;
    detach();
  }
  return {
    take(afterIdle?: () => void): boolean {
      if (!valid()) return false;
      if (completed) return true;
      if (afterIdle) resume ??= afterIdle;
      if (!unsubscribe) {
        const off = queue.onChange(changed);
        if (!valid() || completed) { off(); return valid(); }
        unsubscribe = off;
      }
      const state = queue.state(clientId);
      const head = queue.head();
      if (state === 'restored-head' && !released && head?.clientId === clientId
          && head.originalSyntheticTrigger === 'continue' && queue.canRelease()) {
        released = true;
        try {
          released = queue.release(clientId, dispatchId => dispatchId === clientId && valid());
        } catch (error) {
          released = queue.state(clientId) !== 'restored-head';
          if (!released) detach();
          throw error;
        }
      }
      if (state === 'unavailable' || (state === 'restored-head' && !released)) {
        detach();
        return false;
      }
      changed();
      return valid();
    },
    cancel,
  };
}

export async function stopReservedGoalTurn(
  ownsRunningTurn: () => boolean, stillOwnsProjection: () => boolean,
  abortReserved: () => Promise<void>, publish: (outcome: 'stopped' | 'failed') => void,
) {
  if (!ownsRunningTurn()) return;
  try {
    await abortReserved();
  } catch (error) {
    if (stillOwnsProjection()) publish('failed');
    throw error;
  }
  if (stillOwnsProjection()) publish('stopped');
}
