export type ClaudeSessionBillingRoute = 'gateway' | 'subscription';

export interface ClaudeRequestRoute {
  sessionId: string;
  route: ClaudeSessionBillingRoute;
}

type RouteChangeListener = (sessionId: string, route: ClaudeSessionBillingRoute) => void;

const routes = new Map<string, ClaudeSessionBillingRoute>();
const listeners = new Set<RouteChangeListener>();
const requestRoutes = new Map<number, ClaudeRequestRoute>();
const latestRequestIds = new Map<string, number>();
const MAX_REQUEST_ROUTES = 256;

export function noteClaudeSessionRequest(sessionId: string, reqId: number): void {
  const previousReqId = latestRequestIds.get(sessionId);
  if (previousReqId === undefined || reqId > previousReqId) {
    latestRequestIds.set(sessionId, reqId);
  }
}

export function recordClaudeRequestRoute(
  reqId: number,
  sessionId: string,
  route: ClaudeSessionBillingRoute,
): void {
  noteClaudeSessionRequest(sessionId, reqId);
  requestRoutes.set(reqId, { sessionId, route });
  while (requestRoutes.size > MAX_REQUEST_ROUTES) {
    const oldestReqId = requestRoutes.keys().next().value as number | undefined;
    if (oldestReqId === undefined) break;
    requestRoutes.delete(oldestReqId);
  }
}

export function takeClaudeRequestRoute(reqId: number): ClaudeRequestRoute | null {
  const route = requestRoutes.get(reqId) ?? null;
  requestRoutes.delete(reqId);
  return route;
}

export function readLatestClaudeSessionRequestId(sessionId: string): number | null {
  return latestRequestIds.get(sessionId) ?? null;
}

export function recordClaudeSessionRoute(
  sessionId: string,
  route: ClaudeSessionBillingRoute,
): void {
  if (routes.get(sessionId) === route) return;
  routes.set(sessionId, route);
  for (const listener of listeners) {
    try {
      listener(sessionId, route);
    } catch {
    }
  }
}

export function readClaudeSessionRoute(sessionId: string): ClaudeSessionBillingRoute | null {
  return routes.get(sessionId) ?? null;
}

export function onClaudeSessionRouteChange(listener: RouteChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function forgetClaudeSessionRoute(sessionId: string): void {
  routes.delete(sessionId);
  latestRequestIds.delete(sessionId);
  for (const [reqId, route] of requestRoutes) {
    if (route.sessionId === sessionId) requestRoutes.delete(reqId);
  }
}

export function clearClaudeSessionRoutes(): void {
  routes.clear();
  requestRoutes.clear();
  latestRequestIds.clear();
}

export function resetClaudeSessionRouteRegistryForTest(): void {
  routes.clear();
  listeners.clear();
  requestRoutes.clear();
  latestRequestIds.clear();
}
