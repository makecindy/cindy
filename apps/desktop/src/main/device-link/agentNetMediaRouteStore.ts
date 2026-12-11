import { DirectMediaRouteState, stripTrailingSlashes } from '@cindy/agent-net-protocol';
import { activeOwnerScopeKey } from '../appSessionState.js';

const MAX_SHARED_ROUTES = 32;
let lastOwnerScope: string | null = null;
const routes = new Map<string, DirectMediaRouteState>();

function pruneForOwner(ownerScope: string): void {
  if (lastOwnerScope !== null && lastOwnerScope !== ownerScope) {
    for (const route of routes.values()) route.reset();
    routes.clear();
  }
  lastOwnerScope = ownerScope;
}

export function desktopAgentNetMediaRoute(base: string, ownerScope = activeOwnerScopeKey()): DirectMediaRouteState {
  pruneForOwner(ownerScope);
  const normalizedBase = stripTrailingSlashes(base.trim());
  const key = ownerScope + '\0' + normalizedBase;
  const existing = routes.get(key);
  if (existing) return existing;
  if (routes.size >= MAX_SHARED_ROUTES) {
    const oldest = routes.keys().next().value;
    if (oldest !== undefined) routes.delete(oldest);
  }
  const route = new DirectMediaRouteState(() => Date.now());
  routes.set(key, route);
  return route;
}

export function resetDesktopAgentNetMediaRoutes(): void {
  for (const route of routes.values()) route.reset();
}

export function clearDesktopAgentNetMediaRoutes(): void {
  for (const route of routes.values()) route.reset();
  routes.clear();
  lastOwnerScope = null;
}
