export interface CollabEnabledBaseline {
  sessionId: string;
  collabEnabled: boolean;
}

export type CollabEnabledEdge = 'enabled' | 'disabled' | null;

export function nextCollabEnabledEdge(
  baseline: CollabEnabledBaseline | null,
  sessionId: string | null | undefined,
  collabEnabled: boolean | null,
): { baseline: CollabEnabledBaseline | null; edge: CollabEnabledEdge } {
  if (!sessionId) return { baseline: null, edge: null };
  const sameSession = baseline?.sessionId === sessionId;
  if (collabEnabled === null) {
    return { baseline: sameSession ? baseline : null, edge: null };
  }
  const next = { sessionId, collabEnabled };
  if (!baseline || !sameSession) return { baseline: next, edge: null };
  if (!baseline.collabEnabled && collabEnabled) return { baseline: next, edge: 'enabled' };
  if (baseline.collabEnabled && !collabEnabled) return { baseline: next, edge: 'disabled' };
  return { baseline: next, edge: null };
}
