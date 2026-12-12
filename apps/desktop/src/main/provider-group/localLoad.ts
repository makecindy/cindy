import type { AgentKind } from '@cindy/maker-core';

export interface ProviderLocalLoadRoute {
  id: string;
  agentKind: AgentKind;
  model: string | null;
  providerId: string | null;
  agentDeviceId: string | null;
  remoteHostId: string | null;
}

export interface ProviderLocalLoadDeps {
  listTurnRunningSessions(): readonly string[];
  readSessionRoutes(sessionIds: readonly string[]): Promise<readonly ProviderLocalLoadRoute[]>;
  resolveImplicitProvider(agentKind: AgentKind, model: string): Promise<string | null>;
  hostRunningProviders(): readonly string[];
  applicationRunningProviders?(): readonly string[];
}

export async function countProviderRunningTurns(deps: ProviderLocalLoadDeps): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const add = (providerId: string) => counts.set(providerId, (counts.get(providerId) ?? 0) + 1);
  for (const providerId of deps.hostRunningProviders()) add(providerId);
  for (const providerId of deps.applicationRunningProviders?.() ?? []) add(providerId);
  const running = deps.listTurnRunningSessions();
  if (running.length === 0) return counts;
  const implicit = new Map<string, Promise<string | null>>();
  for (const route of await deps.readSessionRoutes(running)) {
    if (route.agentDeviceId || route.remoteHostId) continue;
    let providerId = route.providerId;
    if (!providerId && route.model) {
      const key = `${route.agentKind}\u0000${route.model}`;
      if (!implicit.has(key)) implicit.set(key, deps.resolveImplicitProvider(route.agentKind, route.model).catch(() => null));
      providerId = await implicit.get(key)!;
    }
    if (providerId) add(providerId);
  }
  return counts;
}
