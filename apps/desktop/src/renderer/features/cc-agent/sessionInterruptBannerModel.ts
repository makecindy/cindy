import { pendingSessionInterruptionKind, type SessionInterruptionState } from '@cindy/maker-shared/session-activity';

export type SessionInterruptTruth = boolean | null;

export interface SessionInterruptDecisionInput {
  acked: boolean;
  remoteTurnActive: boolean;
  mainTurnActive: SessionInterruptTruth;
  session: SessionInterruptionState | null;
}

export function resolveSessionInterruptCandidate(
  input: SessionInterruptDecisionInput,
): boolean {
  if (input.acked || input.remoteTurnActive) return false;
  if (input.mainTurnActive !== false) return false;
  return pendingSessionInterruptionKind(input.session ?? undefined) === 'interrupted';
}
