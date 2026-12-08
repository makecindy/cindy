import type { SessionChatLightState } from '@/lib/makerChatStore';

type PlanTurnState = Pick<SessionChatLightState,
  | 'agentStatus'
  | 'isStreaming'
  | 'turnStoppedByUser'
  | 'pendingAskUser'
  | 'pendingPermission'
  | 'pendingPlanReview'
  | 'pendingPluginSetup'
  | 'pendingIssueConfirm'
  | 'pendingRenameSessionsConfirm'
  | 'pendingGhostGrantConfirm'
  | 'pendingRemoteDesktopConfirmation'
  | 'pendingInputHandoff'
>;

export function isPlanTurnWorking(state: PlanTurnState): boolean {
  if (!state.isStreaming || state.turnStoppedByUser || state.agentStatus.sideTaskRunning) {
    return false;
  }

  const question = state.pendingAskUser;
  return !(
    (question && question.delivery !== 'async' && question.isBlocking !== false) ||
    state.pendingPermission ||
    state.pendingPlanReview ||
    state.pendingPluginSetup ||
    state.pendingIssueConfirm ||
    state.pendingRenameSessionsConfirm ||
    state.pendingGhostGrantConfirm ||
    state.pendingRemoteDesktopConfirmation ||
    state.pendingInputHandoff
  );
}
