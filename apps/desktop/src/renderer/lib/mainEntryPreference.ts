export const DEFAULT_MAIN_ENTRY_ROUTE = '/cc-agent/new' as const;

/**
 * Cold starts always land on the new-conversation route instead of restoring
 * `/bots` (which falls back to teammate creation when there are no local bots).
 */
export function readMainEntryRoute(_ownerId: string | null): typeof DEFAULT_MAIN_ENTRY_ROUTE {
  return DEFAULT_MAIN_ENTRY_ROUTE;
}

export function mainEntryRouteForPath(pathname: string): '/bots' | '/cc-agent' | null {
  return pathname === '/bots' || pathname.startsWith('/bots/')
    ? '/bots'
    : pathname === '/cc-agent' || pathname.startsWith('/cc-agent/')
      ? '/cc-agent'
      : null;
}

export function rememberMainEntry(_ownerId: string | null, _pathname: string): void {
  // Intentionally a no-op: cold starts always open the new-conversation screen.
}
