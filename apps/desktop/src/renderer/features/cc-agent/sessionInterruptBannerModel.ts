export type SessionInterruptTruth = boolean | null;

export interface SessionInterruptDecisionInput {
  acked: boolean;
  remoteTurnActive: boolean;
  mainTurnActive: SessionInterruptTruth;
  activeTurnStartedAt: number | null;
  lastTurnEndedAt: number | null;
  clearedAtMs: number | null;
}

export function resolveSessionInterruptCandidate(
  input: SessionInterruptDecisionInput,
): boolean {
  if (input.acked || input.remoteTurnActive) return false;
  if (input.mainTurnActive !== false) return false;
  const started = input.activeTurnStartedAt;
  if (!started) return false;
  const ended = input.lastTurnEndedAt ?? 0;
  const cleared = input.clearedAtMs ?? 0;
  return started > ended && started > cleared;
}
