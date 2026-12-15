import {
  connectedProvidersForAgent,
  effectiveSourceIdForModel,
  getModel,
  isAgentSelectableModel,
  exclusiveXaiCatalogModelId,
  isExclusiveXaiModelId,
  isModelSelectableForNewRoute,
  nativeDefaultSourceId,
  providerOffersModel,
  sourcesForModel,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';

export type ModelRouteVerdict =
  | { kind: 'pass' }
  | {
      kind: 'reroute';
      providerId: string;
      reason?: 'payment-required' | 'stale-explicit-provider';
    }
  | {
      kind: 'reject';
      reason:
        | 'model-disabled'
        | 'explicit-source-disabled'
        | 'explicit-source-unavailable'
        | 'capability-model'
        | 'model-retired'
        | 'payment-required'
        | 'upstream-application-required'
        | 'exclusive-source-unavailable';
    };

export type ModelRouteRejectReason = Extract<ModelRouteVerdict, { kind: 'reject' }>['reason'];

export function describeModelRouteRejection(
  reason: ModelRouteRejectReason,
  model: string,
  providerId: string | null | undefined,
): string {
  switch (reason) {
    case 'model-disabled':
      return `model "${model}" is disabled in settings`;
    case 'explicit-source-disabled':
      return `provider "${providerId ?? ''}" is disabled for model "${model}" in settings`;
    case 'explicit-source-unavailable':
      return `provider "${providerId ?? ''}" is unavailable; select an available provider before sending`;
    case 'capability-model':
      return `model "${model}" is not an agent chat model`;
    case 'model-retired':
      return `model "${model}" has been retired from the catalog`;
    case 'payment-required':
      return `model "${model}" requires paid access`;
    case 'upstream-application-required':
      return `model "${model}" requires you to apply for access with provider "${providerId ?? ''}" first`;
    case 'exclusive-source-unavailable':
      return `model "${model}" requires SuperGrok (xAI) or an explicitly selected custom source; the default gateway cannot serve it`;
  }
  const unreachable: never = reason;
  return `model "${model}" is unavailable (${String(unreachable)})`;
}

export type ExclusiveProviderRoute =
  | { kind: 'keep' }
  | { kind: 'pin'; providerId: string }
  | { kind: 'reject' };

export function materializeExclusiveProviderRoute(
  views: readonly ProviderView[],
  agent: AgentKind,
  modelId: string,
  providerId: string | null,
): ExclusiveProviderRoute {
  if (!isExclusiveXaiModelId(modelId)) return { kind: 'keep' };
  const xai = views.find(
    (provider) =>
      provider.id === 'xai'
      && provider.connected
      && provider.suspended !== true
      && provider.agents.includes(agent),
  );
  if (!xai) {
    return providerId && !shouldApplyExclusiveProviderReroute(providerId, views) && providerId !== 'xai'
      ? { kind: 'keep' }
      : { kind: 'reject' };
  }
  const catalogId = exclusiveXaiCatalogModelId(modelId);
  const copy =
    (catalogId ? getModel(xai, catalogId, agent) : undefined)
    ?? getModel(xai, modelId.replace(/\[1m\]$/i, ''), agent);
  if (copy && !isModelSelectableForNewRoute(copy, { userProvider: false })) {
    return { kind: 'reject' };
  }
  if (providerId === 'xai') return { kind: 'keep' };
  if (providerId && !shouldApplyExclusiveProviderReroute(providerId, views)) return { kind: 'keep' };
  return { kind: 'pin', providerId: 'xai' };
}

export function resolveSetModelGuardProviderId(
  requestedProviderId: string | null | undefined,
  currentProviderId: string | null,
): string | null {
  return requestedProviderId !== undefined ? requestedProviderId : currentProviderId;
}

export function resolveCurrentSetModelProviderId(
  memoryHydrated: boolean,
  memoryProviderId: string | null,
  persistedProviderId: string | null,
): string | null {
  return memoryHydrated ? memoryProviderId : persistedProviderId;
}

export function resolveExclusiveSetModelReroute(
  requestedProviderId: string | null | undefined,
  currentProviderId: string | null,
  rerouteProviderId: string | undefined,
  currentKnown = true,
  views?: readonly Pick<ProviderView, 'id' | 'source'>[],
): string | null | undefined {
  if (!rerouteProviderId) return requestedProviderId;
  if (!currentKnown) return requestedProviderId;
  if (requestedProviderId === null) return rerouteProviderId;
  if (
    typeof requestedProviderId === 'string'
    && shouldApplyExclusiveProviderReroute(requestedProviderId, views)
  ) {
    return rerouteProviderId;
  }
  if (
    requestedProviderId === undefined
    && shouldApplyExclusiveProviderReroute(currentProviderId, views)
  ) {
    return rerouteProviderId;
  }
  return requestedProviderId;
}

export function shouldApplyExclusiveProviderReroute(
  providerId: string | null | undefined,
  views?: readonly Pick<ProviderView, 'id' | 'source'>[],
): boolean {
  if (!providerId) return true;
  if (providerId === 'xai') return false;
  if (!views) return true;
  const source = views.find((provider) => provider.id === providerId)?.source;
  if (source === 'user' || source === 'organization') return false;
  if (source) return true;
  return false;
}

export interface ModelRouteGuardOptions {
  isRetiredTombstone?: (providerId: string | null, modelId: string, agent: AgentKind) => boolean;
  isPaymentRequiredTombstone?: (
    providerId: string | null,
    modelId: string,
    agent: AgentKind,
  ) => boolean;
}

function copyDisabled(p: ProviderView, modelId: string, agent: AgentKind): boolean {
  return p.suspended === true || getModel(p, modelId, agent)?.disabled === true;
}

function copyChatEligible(p: ProviderView, modelId: string, agent: AgentKind): boolean {
  const copy = getModel(p, modelId, agent);
  return !!copy && isAgentSelectableModel(copy, { userProvider: p.source === 'user' });
}

function copySelectableForNewRoute(p: ProviderView, modelId: string, agent: AgentKind): boolean {
  const copy = getModel(p, modelId, agent);
  return !!copy && isModelSelectableForNewRoute(copy, { userProvider: p.source === 'user' });
}

function copyRetired(p: ProviderView, modelId: string, agent: AgentKind): boolean {
  return getModel(p, modelId, agent)?.status === 'retired';
}

function copyPaymentRequired(p: ProviderView, modelId: string, agent: AgentKind): boolean {
  return getModel(p, modelId, agent)?.availability === 'requires_payment';
}

function lockedCopyReason(
  p: ProviderView,
  modelId: string,
  agent: AgentKind,
): 'payment-required' | 'upstream-application-required' {
  return getModel(p, modelId, agent)?.upstreamAccess
    ? 'upstream-application-required'
    : 'payment-required';
}

function applyExclusiveRoute(
  views: readonly ProviderView[],
  agent: AgentKind,
  modelId: string,
  providerId: string | null,
  disableVerdict: ModelRouteVerdict,
): ModelRouteVerdict {
  if (disableVerdict.kind === 'reject') return disableVerdict;
  const providerAfter =
    disableVerdict.kind === 'reroute' ? disableVerdict.providerId : providerId;
  const exclusive = materializeExclusiveProviderRoute(views, agent, modelId, providerAfter);
  if (exclusive.kind === 'reject') {
    return { kind: 'reject', reason: 'exclusive-source-unavailable' };
  }
  if (exclusive.kind === 'pin') {
    return { kind: 'reroute', providerId: exclusive.providerId };
  }
  return disableVerdict;
}

function checkDisableAxisRoute(
  views: readonly ProviderView[],
  agent: AgentKind,
  modelId: string,
  providerId: string | null,
  options: ModelRouteGuardOptions = {},
): ModelRouteVerdict {
  const offering = views.filter(
    (p) => p.agents.includes(agent) && providerOffersModel(p, modelId, agent),
  );
  const explicit = providerId ? offering.find((p) => p.id === providerId) : undefined;
  if (providerId && !explicit && options.isRetiredTombstone?.(providerId, modelId, agent)) {
    return { kind: 'reject', reason: 'model-retired' };
  }
  if (
    providerId &&
    !explicit &&
    options.isPaymentRequiredTombstone?.(providerId, modelId, agent)
  ) {
    return { kind: 'reject', reason: 'payment-required' };
  }
  if (providerId && !views.some((provider) => provider.id === providerId)) {
    return { kind: 'reject', reason: 'explicit-source-unavailable' };
  }
  if (offering.length === 0) {
    if (options.isPaymentRequiredTombstone?.(null, modelId, agent)) {
      return { kind: 'reject', reason: 'payment-required' };
    }
    return options.isRetiredTombstone?.(null, modelId, agent)
      ? { kind: 'reject', reason: 'model-retired' }
      : { kind: 'pass' };
  }

  if (providerId) {
    if (explicit) {
      if (copyPaymentRequired(explicit, modelId, agent)) {
        return { kind: 'reject', reason: lockedCopyReason(explicit, modelId, agent) };
      }
      if (copyRetired(explicit, modelId, agent)) {
        return { kind: 'reject', reason: 'model-retired' };
      }
      if (!copyChatEligible(explicit, modelId, agent)) {
        return { kind: 'reject', reason: 'capability-model' };
      }
      if (copyDisabled(explicit, modelId, agent)) {
        return { kind: 'reject', reason: 'explicit-source-disabled' };
      }
      return { kind: 'pass' };
    }
    const alternative = effectiveSourceIdForModel([...views], null, modelId, agent);
    const alternativeProvider = alternative ? views.find((p) => p.id === alternative) : undefined;
    const oldProvider = views.find((p) => p.id === providerId);
    if (
      alternative &&
      oldProvider?.source === 'builtin' &&
      alternativeProvider?.source === 'builtin'
    ) {
      return { kind: 'reroute', providerId: alternative, reason: 'stale-explicit-provider' };
    }
    if (alternative) {
      return { kind: 'reject', reason: 'explicit-source-unavailable' };
    }
    if (oldProvider?.source !== 'builtin') {
      return { kind: 'reject', reason: 'explicit-source-unavailable' };
    }
  }

  const preDisableRail = [...sourcesForModel([...views], modelId, agent, { includeDisabled: true })];
  const wouldRouteId = nativeDefaultSourceId(preDisableRail, agent);
  if (!wouldRouteId) return { kind: 'pass' };
  const wouldRoute = preDisableRail.find((p) => p.id === wouldRouteId);
  if (!wouldRoute) return { kind: 'pass' };
  if (copyPaymentRequired(wouldRoute, modelId, agent)) {
    const alternative = effectiveSourceIdForModel([...views], null, modelId, agent);
    const alternativeProvider = alternative ? views.find((p) => p.id === alternative) : undefined;
    return alternative && alternativeProvider && !copyPaymentRequired(alternativeProvider, modelId, agent)
      ? { kind: 'reroute', providerId: alternative, reason: 'payment-required' }
      : { kind: 'reject', reason: lockedCopyReason(wouldRoute, modelId, agent) };
  }
  if (copyRetired(wouldRoute, modelId, agent)) {
    const alternative = effectiveSourceIdForModel([...views], null, modelId, agent);
    const alternativeProvider = alternative
      ? views.find((p) => p.id === alternative)
      : undefined;
    return alternative &&
      alternativeProvider &&
      copySelectableForNewRoute(alternativeProvider, modelId, agent)
      ? { kind: 'reroute', providerId: alternative }
      : { kind: 'reject', reason: 'model-retired' };
  }
  if (!copyChatEligible(wouldRoute, modelId, agent)) {
    const chatAlternative = effectiveSourceIdForModel([...views], null, modelId, agent);
    const chatAlternativeProvider = chatAlternative
      ? views.find((p) => p.id === chatAlternative)
      : undefined;
    return chatAlternative &&
      chatAlternativeProvider &&
      copySelectableForNewRoute(chatAlternativeProvider, modelId, agent) &&
      !copyDisabled(chatAlternativeProvider, modelId, agent)
      ? { kind: 'reroute', providerId: chatAlternative }
      : { kind: 'reject', reason: 'capability-model' };
  }
  if (!copyDisabled(wouldRoute, modelId, agent)) return { kind: 'pass' };

  const alternative = effectiveSourceIdForModel([...views], null, modelId, agent);
  const alternativeProvider = alternative ? views.find((p) => p.id === alternative) : undefined;
  return alternative && alternativeProvider && copySelectableForNewRoute(alternativeProvider, modelId, agent)
    ? { kind: 'reroute', providerId: alternative }
    : { kind: 'reject', reason: 'model-disabled' };
}

export function checkModelRoute(
  views: readonly ProviderView[],
  agent: AgentKind,
  modelId: string,
  providerId: string | null,
  options: ModelRouteGuardOptions = {},
): ModelRouteVerdict {
  return applyExclusiveRoute(
    views,
    agent,
    modelId,
    providerId,
    checkDisableAxisRoute(views, agent, modelId, providerId, options),
  );
}

export function pickEnabledFallbackModel(
  views: readonly ProviderView[],
  agent: AgentKind,
): { model: string; providerId: string } | null {
  const rail = connectedProvidersForAgent([...views], agent);
  const defaultId = nativeDefaultSourceId(rail, agent);
  const ordered = defaultId
    ? [...rail.filter((p) => p.id === defaultId), ...rail.filter((p) => p.id !== defaultId)]
    : rail;
  for (const p of ordered) {
    const m = (p.models[agent] ?? []).find((candidate) =>
      isModelSelectableForNewRoute(candidate, { userProvider: p.source === 'user' }),
    );
    if (m) return { model: m.id, providerId: p.id };
  }
  return null;
}

export function resolveLenientRoute(
  views: readonly ProviderView[],
  agent: AgentKind,
  model: string | undefined,
  providerId: string | null,
  opts: ModelRouteGuardOptions & { fallbackModel?: string; desiredEffort?: string } = {},
): { model?: string; providerId: string | null; degraded: boolean; effort?: string } {
  if (!model) return { model, providerId, degraded: false };
  const withEffort = (
    resolvedModel: string,
    resolvedProviderId: string | null,
    degraded: boolean,
  ): { model: string; providerId: string | null; degraded: boolean; effort?: string } => {
    const provider = resolvedProviderId
      ? views.find((p) => p.id === resolvedProviderId)
      : sourcesForModel([...views], resolvedModel, agent)[0];
    const copy = provider ? getModel(provider, resolvedModel, agent) : undefined;
    let effort: string | undefined;
    if (copy && copy.efforts.length > 0) {
      effort =
        opts.desiredEffort && copy.efforts.includes(opts.desiredEffort as never)
          ? opts.desiredEffort
          : copy.defaultEffort && copy.efforts.includes(copy.defaultEffort)
            ? copy.defaultEffort
            : copy.efforts[copy.efforts.length - 1];
    }
    return { model: resolvedModel, providerId: resolvedProviderId, degraded, effort };
  };
  let verdict = checkModelRoute(views, agent, model, providerId, opts);
  if (verdict.kind === 'pass') return { model, providerId, degraded: false };
  if (verdict.kind === 'reroute') return withEffort(model, verdict.providerId, false);
  if (verdict.reason === 'explicit-source-unavailable') {
    return { model: undefined, providerId, degraded: true };
  }
  if (providerId) {
    verdict = checkModelRoute(views, agent, model, null, opts);
    if (verdict.kind === 'pass') return withEffort(model, null, true);
    if (verdict.kind === 'reroute') return withEffort(model, verdict.providerId, true);
  }
  if (opts.fallbackModel && opts.fallbackModel !== model) {
    const fallback = resolveLenientRoute(views, agent, opts.fallbackModel, null, opts);
    if (fallback.model) {
      return withEffort(fallback.model, fallback.providerId, true);
    }
  }
  const pick = pickEnabledFallbackModel(views, agent);
  return pick
    ? withEffort(pick.model, pick.providerId, true)
    : { model: undefined, providerId: null, degraded: true };
}
