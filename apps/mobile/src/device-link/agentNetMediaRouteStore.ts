import { DirectMediaRouteState, stripTrailingSlashes } from '@cindy/agent-net-protocol';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getSelfHostedRelayRouteGeneration } from './selfHostedRelayRouting';

const MAX_SHARED_ROUTES = 32;
let lastOwnerKey: string | null = null;
const routes = new Map<string, DirectMediaRouteState>();

function currentOwnerKey(): string {
  const owner = getMobileAuthOwner();
  const relayGeneration = typeof getSelfHostedRelayRouteGeneration === 'function' ? getSelfHostedRelayRouteGeneration() : 0;
  return `${owner.accountKey}\0${owner.generation}\0${relayGeneration}`;
}

function pruneForOwner(ownerKey: string): void {
  if (lastOwnerKey !== null && lastOwnerKey !== ownerKey) {
    for (const route of routes.values()) route.reset();
    routes.clear();
  }
  lastOwnerKey = ownerKey;
}

export function mobileAgentNetMediaRoute(base: string, ownerKey = currentOwnerKey()): DirectMediaRouteState {
  pruneForOwner(ownerKey);
  const normalizedBase = stripTrailingSlashes(base.trim());
  const key = ownerKey + '\0' + normalizedBase;
  const existing = routes.get(key);
  if (existing) return existing;
  if (routes.size >= MAX_SHARED_ROUTES) {
    const oldest = routes.keys().next().value;
    if (oldest !== undefined) routes.delete(oldest);
  }
  const route = new DirectMediaRouteState();
  routes.set(key, route);
  return route;
}

export function resetMobileAgentNetMediaRoutes(): void {
  for (const route of routes.values()) route.reset();
}

export function clearMobileAgentNetMediaRoutes(): void {
  for (const route of routes.values()) route.reset();
  routes.clear();
  lastOwnerKey = null;
}
