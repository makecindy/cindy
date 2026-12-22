export const DEFAULT_MAIN_ENTRY_ROUTE = '/cc-agent/new' as const;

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
}
