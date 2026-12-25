export function islandEntryRouteState(islandEntryId: string): { islandEntryId: string } {
  return { islandEntryId };
}

export function readIslandEntryRouteState(state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const value = (state as { islandEntryId?: unknown }).islandEntryId;
  return typeof value === 'string' && value ? value : null;
}

export function requestIslandEntryAlertDisposal(sessionId: string, islandEntryId: string): void {
  void window.electronAPI.agentIsland?.consumeEntryAlert?.(sessionId, islandEntryId).catch(() => undefined);
}
