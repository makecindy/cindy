import { managedDeltaRoute, type ManagedDeltaContext, type OutboundDeltaContext } from '@cindy/anthropic-compat-proxy';
import { isByokProviderId, isOrganizationManagedProvider, type AgentKind } from '@cindy/model-providers';
import { isInstalledByokProvider, readByokCredential, readByokInferenceBase } from '../model-access/byokCredentials.js';
import { getActiveCatalog } from './active-catalog.js';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from './provider-route.js';

export function readManagedByokDeltaCredential(providerId: string, agent: AgentKind) {
  if (!isByokProviderId(providerId) || !isInstalledByokProvider(providerId)
    || isProviderRouteMutationInProgress(providerId)) return null;
  const provider = getActiveCatalog().providers.find(candidate => candidate.id === providerId);
  if (!provider || !isOrganizationManagedProvider(provider) || !provider.agents.includes(agent)) return null;
  const gateway = readByokInferenceBase(providerId);
  const credential = readByokCredential(providerId, agent);
  return gateway && credential ? { gateway, credential } : null;
}

export function matchManagedByokDeltaEndpoint(upstream: string, headers: Readonly<Record<string, string>>,
  managed: NonNullable<ReturnType<typeof readManagedByokDeltaCredential>>): string | undefined {
  return [managed.gateway, `${managed.gateway}/v1`].find(candidate => managedDeltaRoute(upstream, candidate, headers, managed.credential));
}

export function resolveByokRequestDelta(
  ctx: OutboundDeltaContext,
  providerId: string,
  agent: AgentKind,
  identity: readonly string[],
): ManagedDeltaContext | null {
  if (!ctx.route?.upstreamOverride) return null;
  const managed = readManagedByokDeltaCredential(providerId, agent);
  if (!managed) return null;
  const endpoint = matchManagedByokDeltaEndpoint(ctx.upstreamBase, ctx.headers, managed);
  return endpoint
    ? { ...managed, providerId, endpoint, identity: JSON.stringify([...identity, providerId, getProviderRouteCredentialRevision(providerId)]) }
    : null;
}
