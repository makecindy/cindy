export interface GhostOwnerScope {
  capture(): unknown;
  isCurrent(scope: unknown): boolean;
  isStable(scope: unknown): boolean;
  onInvalidated?(ghostId: string): void;
}

export function durableOwnerScopeKey(scopeKey: string): string {
  const parsed = /^(local|cloud|signed-out):(.+):([0-9]+)$/.exec(scopeKey);
  return parsed ? parsed[1] + ':' + parsed[2] : scopeKey;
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
