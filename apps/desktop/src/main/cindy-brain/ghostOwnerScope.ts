export interface GhostOwnerScope {
  capture(): unknown;
  isCurrent(scope: unknown): boolean;
  isStable(scope: unknown): boolean;
  onInvalidated?(ghostId: string): void;
}

export function isGhostOwnerScopeUsable(
  scope: GhostOwnerScope | undefined,
  captured: unknown,
): boolean {
  if (!scope) return true;
  try {
    return scope.isCurrent(captured) && scope.isStable(captured);
  } catch {
    return false;
  }
}
