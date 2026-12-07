const explicitlyStoppedSessions = new Set<string>();
const cancelledRevisions = new Map<string, { revision: number; ownerScope: string }>();

export function notePromptPredictionSessionStopped(sessionId: string): void {
  if (sessionId) explicitlyStoppedSessions.add(sessionId);
}

export function clearPromptPredictionSessionStopped(sessionId: string): void {
  explicitlyStoppedSessions.delete(sessionId);
}

export function wasPromptPredictionSessionStopped(sessionId: string): boolean {
  return explicitlyStoppedSessions.has(sessionId);
}

export function notePromptPredictionSessionCancelled(
  sessionId: string, revision: number, ownerScope: string,
): void {
  const previous = cancelledRevisions.get(sessionId);
  if (previous?.ownerScope === ownerScope && previous.revision > revision) return;
  cancelledRevisions.set(sessionId, { revision, ownerScope });
}

export function wasPromptPredictionSessionCancelled(
  sessionId: string, revision: number, ownerScope: string,
): boolean {
  const cancelled = cancelledRevisions.get(sessionId);
  return cancelled?.ownerScope === ownerScope && revision <= cancelled.revision;
}

export function resetPromptPredictionStopLedgerForTests(): void {
  explicitlyStoppedSessions.clear();
  cancelledRevisions.clear();
}
