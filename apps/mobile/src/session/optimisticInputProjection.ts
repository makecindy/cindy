import { EXECUTION_PAUSE_LOCK_ID, isExecutionPausedLocks } from '@cindy/maker-shared/queue';
import type { InputProjection } from '@/session/types';

export interface OptimisticProjectionChange {
  optimistic(current: InputProjection): InputProjection;
  rollback(current: InputProjection): InputProjection;
}

export function resumedQueue(before: InputProjection): OptimisticProjectionChange {
  const executionPaused = isExecutionPausedLocks(before.queueInteractionLocks);
  const withoutPause = (locks: readonly string[]) => locks.filter((lock) => lock !== EXECUTION_PAUSE_LOCK_ID);
  return {
    optimistic: (current) => ({
      ...current, queuePaused: false, queueInteractionLocks: withoutPause(current.queueInteractionLocks),
    }),
    rollback: (current) => ({
      ...current,
      queuePaused: before.queuePaused,
      queueInteractionLocks: executionPaused
        ? [...withoutPause(current.queueInteractionLocks), EXECUTION_PAUSE_LOCK_ID]
        : current.queueInteractionLocks,
    }),
  };
}

function moveRow(current: InputProjection, clientId: string, targetIndex: number): InputProjection {
  const from = current.pendingQueue.findIndex((item) => item.clientId === clientId);
  const row = current.pendingQueue[from];
  if (!row) return current;
  const pendingQueue = current.pendingQueue.filter((_, index) => index !== from);
  pendingQueue.splice(from < targetIndex ? targetIndex - 1 : targetIndex, 0, row);
  return { ...current, pendingQueue };
}

export function movedQueueRow(
  before: InputProjection, clientId: string, targetIndex: number,
): OptimisticProjectionChange {
  const from = before.pendingQueue.findIndex((item) => item.clientId === clientId);
  const followingId = before.pendingQueue[from + 1]?.clientId;
  return {
    optimistic: (current) => moveRow(current, clientId, targetIndex),
    rollback: (current) => {
      const following = current.pendingQueue.findIndex((item) => item.clientId === followingId);
      return moveRow(current, clientId, following < 0 ? current.pendingQueue.length : following);
    },
  };
}

export function steeringQueueRow(clientId: string): OptimisticProjectionChange {
  const without = (current: InputProjection) => current.steeringQueueClientIds.filter((id) => id !== clientId);
  return {
    optimistic: (current) => ({ ...current, steeringQueueClientIds: [...without(current), clientId] }),
    rollback: (current) => ({ ...current, steeringQueueClientIds: without(current) }),
  };
}

export function clearedFailure(before: InputProjection): OptimisticProjectionChange {
  const {
    error, errorReason, actionRequired, errorInstanceId, errorPersistId, reconnectHandoff, toolLoop, outputLimit,
    errorRetryText, errorCanContinue, tailRecovery, usageLimitWait, networkRecoveryWait,
  } = before;
  return {
    optimistic: (current) => current.error !== error ? current : {
      ...current,
      error: null,
      errorReason: null,
      actionRequired: undefined,
      errorInstanceId: null,
      errorPersistId: null,
      reconnectHandoff: undefined,
      toolLoop: null,
      outputLimit: null,
      errorRetryText: null,
      errorCanContinue: false,
      tailRecovery: null,
      usageLimitWait: null,
      networkRecoveryWait: null,
    },
    rollback: (current) => current.error !== null ? current : {
      ...current, error, errorReason, actionRequired, errorInstanceId, errorPersistId, reconnectHandoff, toolLoop,
      outputLimit, errorRetryText, errorCanContinue, tailRecovery, usageLimitWait, networkRecoveryWait,
    },
  };
}
