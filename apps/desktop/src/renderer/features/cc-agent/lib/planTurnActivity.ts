import { isInputHandoffAwaitingOwner } from '@/features/input-handoff/inputHandoffModel';
import { hasPendingPluginSetupInteraction, type SessionChatLightState } from '@/lib/makerChatStore';

type ComposerPlanPromptState = Pick<SessionChatLightState,
  | 'pendingAskUser'
  | 'pendingPermission'
  | 'pendingPlanReview'
  | 'pendingIssueConfirm'
  | 'pendingRenameSessionsConfirm'
  | 'pendingGhostGrantConfirm'
  | 'pendingRemoteDesktopConfirmation'
>;

type PlanTurnState = ComposerPlanPromptState & Pick<SessionChatLightState,
  | 'agentStatus'
  | 'isStreaming'
  | 'turnStoppedByUser'
  | 'pendingPluginSetup'
  | 'pendingPluginSetupQueue'
  | 'pendingInputHandoff'
>;

export function hasComposerPlanObscuringPrompt(state: ComposerPlanPromptState): boolean {
  const question = state.pendingAskUser;
  return Boolean(
    (question && question.delivery !== 'async' && question.isBlocking !== false) ||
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
    !hasComposerPlanObscuringPrompt(state) &&
    !hasPendingPluginSetupInteraction(state.pendingPluginSetup, state.pendingPluginSetupQueue) &&
    !isInputHandoffAwaitingOwner(state.pendingInputHandoff);
}
