import { isWorkdirMissingProjectionError } from '@cindy/maker-shared/agent-input-projection';
import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';

export function resolveWorkdirBlockedQueueHeadClientId(input: {
  inputRecovery: { kind: string; clientId?: string } | null | undefined;
  queueHeadClientId: string | undefined;
  error: string | null | undefined;
  recoverableError?: string | null;
}): string | null {
  if (
    input.inputRecovery?.kind !== 'queue-head' ||
    !input.queueHeadClientId ||
    input.inputRecovery.clientId !== input.queueHeadClientId ||
    input.recoverableError ||
    !isWorkdirMissingProjectionError(input.error)
  ) {
    return null;
  }
  return input.queueHeadClientId;
}

export function hasUnpausedQueuedInput(input: {
  queuedCount: number;
  queuePaused: boolean;
  queueInteractionLocks?: readonly string[];
  queueHeadBlocked?: boolean;
}): boolean {
  return input.queuedCount > 0 && !input.queueHeadBlocked && !isQueueEffectivelyPaused(input);
}

type ComposerRuntimeInput = {
  pendingPlanReview: boolean;
  isRunning: boolean;
  reconnecting: boolean;
  waitingRemoteStart: boolean;
  backgroundTasksActive: boolean;
  hasRunningWorkflow: boolean;
  hasQueuedInput: boolean;
};

export function resolveComposerRuntimeStatus(input: ComposerRuntimeInput) {
  const runtimeActive = input.isRunning
    || input.reconnecting
    || input.waitingRemoteStart
    || input.backgroundTasksActive
    || input.hasRunningWorkflow;
  const queuedWaiting = !runtimeActive && !input.pendingPlanReview && input.hasQueuedInput;
  return {
    queuedWaiting,
    visible: !input.pendingPlanReview && (runtimeActive || queuedWaiting),
  };
}

type ComposerBackgroundWorkInput = {
  hasSession: boolean;
  foregroundRunning: boolean;
  modelActive: boolean;
  bashTaskCount: number;
  pluginEngine: boolean;
  agentOnAnotherComputer: boolean;
  commandWorkActive: boolean;
};

export function resolveComposerBackgroundWork(input: ComposerBackgroundWorkInput) {
  const executorWork = input.agentOnAnotherComputer && input.commandWorkActive;
  const active = input.hasSession
    && !input.foregroundRunning
    && (input.modelActive || input.bashTaskCount > 0 || executorWork);
  const pluginEngineWork = active && input.modelActive && input.pluginEngine;
  return {
    active,
    pluginEngineWork,
    executorWork: active && executorWork,
    continuingWork: pluginEngineWork || (active && executorWork),
  };
}
