import { isInputHandoffAwaitingOwner } from '@/features/input-handoff/inputHandoffModel';
import type { PendingAskUser, PendingPluginSetup, SessionChatLightState } from '@/lib/makerChatStore';

type ComposerPlanPromptState = Pick<SessionChatLightState,
  | 'pendingAskUser'
  | 'pendingPermission'
  | 'pendingPlanReview'
  | 'pendingIssueConfirm'
  | 'pendingRenameSessionsConfirm'
  | 'pendingGhostGrantConfirm'
  | 'pendingRemoteDesktopConfirmation'
>;

type TurnInteractionState = ComposerPlanPromptState & Pick<SessionChatLightState,
  | 'pendingAskUserQueue'
  | 'pendingPluginSetup'
  | 'pendingPluginSetupQueue'
  | 'pendingInputHandoff'
>;

type PlanTurnState = TurnInteractionState & Pick<SessionChatLightState,
  'agentStatus' | 'isStreaming' | 'turnStoppedByUser'
>;

function isBlockingQuestion(question: PendingAskUser | null): boolean {
  return question !== null && question.delivery !== 'async' && question.isBlocking !== false;
}

export function hasPendingPluginSetupInteraction(
  current: PendingPluginSetup | null,
  queue: readonly PendingPluginSetup[],
): boolean {
  return (current !== null && current.terminal !== true) || queue.some((setup) => setup.terminal !== true);
}

export function hasComposerPlanObscuringPrompt(state: ComposerPlanPromptState): boolean {
  return Boolean(
    isBlockingQuestion(state.pendingAskUser) ||
    state.pendingPermission ||
    state.pendingPlanReview ||
    state.pendingIssueConfirm ||
    state.pendingRenameSessionsConfirm ||
    state.pendingGhostGrantConfirm ||
    state.pendingRemoteDesktopConfirmation
  );
}

export function isPlanTurnWorking(state: PlanTurnState): boolean {
  return state.isStreaming &&
    !state.turnStoppedByUser &&
    !state.agentStatus.sideTaskRunning &&
    !hasBlockingTurnInteraction(state);
}

export function hasBlockingTurnInteraction(state: TurnInteractionState): boolean {
  return hasComposerPlanObscuringPrompt(state) ||
    state.pendingAskUserQueue?.some(isBlockingQuestion) === true ||
    hasPendingPluginSetupInteraction(state.pendingPluginSetup, state.pendingPluginSetupQueue) ||
    isInputHandoffAwaitingOwner(state.pendingInputHandoff);
}
