import { isQueueEffectivelyPaused } from '@cindy/maker-shared/queue';

export function hasUnpausedQueuedInput(input: {
  queueHeadFailed?: boolean;
  queuedCount: number;
  queuePaused: boolean;
  queueInteractionLocks?: readonly string[];
}): boolean {
  return !input.queueHeadFailed && input.queuedCount > 0 && !isQueueEffectivelyPaused(input);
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
