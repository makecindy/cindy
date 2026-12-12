import {
  actualSourceIdForModel,
  effectiveSourceIdForModel,
  isAgentSelectableModel,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';

export type BoundSessionGenerationMeta = {
  agentKind: AgentKind;
  model: string;
};

export type ScheduleGenerationRoute = {
  providerId: string;
  agentKind: AgentKind;
  model: string;
};

export function shouldResolveBoundSessionGenerationRoute(input: {
  targetSessionId: string | undefined;
  resolveBoundSessionRoute?: boolean;
}): boolean {
  return Boolean(input.targetSessionId && input.resolveBoundSessionRoute);
}

export function resolveBoundSessionGenerationRoute(input: {
  session: BoundSessionGenerationMeta | null | undefined;
  sessionProviderId: string | null | undefined;
  requestedProviderId?: string | null;
  requestedModel?: string | null;
  providers: ProviderView[];
}): ScheduleGenerationRoute | null {
  const model = input.requestedModel?.trim() || input.session?.model.trim() || '';
  const agentKind = input.session?.agentKind;
  if (!agentKind || !model) return null;

  const explicitProviderId = input.requestedProviderId?.trim()
    || input.sessionProviderId?.trim()
    || null;
  const explicitProvider = explicitProviderId
    ? input.providers.find((provider) =>
      provider.id === explicitProviderId
      && provider.agents.includes(agentKind)
      && (provider.models[agentKind] ?? []).some(
        (candidate) =>
          candidate.id === model
          && isAgentSelectableModel(candidate, { userProvider: provider.source === 'user' }),
      ),
    )
    : undefined;
  const providerId = explicitProviderId
    ? explicitProvider?.id ?? null
    : input.requestedModel?.trim()
      ? effectiveSourceIdForModel(input.providers, null, model, agentKind)
      : actualSourceIdForModel(input.providers, null, model, agentKind);
  if (!providerId) return null;
  return { providerId, agentKind, model };
}
