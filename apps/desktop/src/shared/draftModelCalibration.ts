import {
  connectedProvidersForAgent,
  getModel,
  isCindyAutoModelId,
  effectiveSourceIdForModel,
  isCindyDistributedProvider,
  isCustomRoutedProvider,
  isModelSelectableForNewRoute,
  nativeDefaultSourceId,
  providerCatalogId,
  type AgentKind,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';
import {
  hasAvailableServerMarkedGroupAuto,
  resolveNewMakerDefaultTuple,
} from './newMakerDefaultTuple.js';

type ModelEnabledPredicate = Parameters<typeof resolveNewMakerDefaultTuple>[0]['isModelEnabled'];

function factoryModelForAgent(
  providers: readonly ProviderView[],
  agent: AgentKind,
  isModelEnabled?: ModelEnabledPredicate,
): PickedConnectedModel | null {
  const tuple = resolveNewMakerDefaultTuple({
    providers, providersLoading: false, availableAgentsLoaded: true, isModelEnabled,
    availableAgents: new Set([agent === 'claude-code' ? 'cc' : agent]),
  });
  return tuple ? { model: tuple.model, providerId: tuple.providerId } : null;
}

export function isFallbackOnlyDefaultProvider(provider: ProviderView | null | undefined): boolean {
  if (!provider) return false;
  return provider.auth ? providerCatalogId(provider) === 'xai' : provider.id === 'xai';
}

function isPreferredSubscriptionProvider(provider: ProviderView): boolean {
  return provider.access?.kind === 'subscription' && !isFallbackOnlyDefaultProvider(provider);
}

function providersByPreference(
  providers: readonly ProviderView[],
  agent: AgentKind,
): ProviderView[] {
  const connected = connectedProvidersForAgent([...providers], agent);
  const preferredSubscription = connected.filter(isPreferredSubscriptionProvider);
  const regular = connected.filter(
    (p) => !isPreferredSubscriptionProvider(p) && !isFallbackOnlyDefaultProvider(p),
  );
  const fallbackOnly = connected.filter(isFallbackOnlyDefaultProvider);
  return [...preferredSubscription, ...regular, ...fallbackOnly];
}

function isCandidateModelEnabled(
  provider: ProviderView,
  agent: AgentKind,
  model: CatalogModel,
  isModelEnabled?: ModelEnabledPredicate,
): boolean {
  return isModelEnabled ? isModelEnabled(agent, provider.id, model) : model.defaultEnabled !== false;
}

function firstModelByOrder(
  provider: ProviderView,
  agent: AgentKind,
  isModelEnabled?: ModelEnabledPredicate,
  visibleOnly = false,
): CatalogModel | undefined {
  const userProvider = provider.source === 'user';
  const chatModels = (provider.models[agent] ?? []).filter((m) =>
    isModelSelectableForNewRoute(m, { userProvider }),
  );
  if (chatModels.length === 0) return undefined;
  const visible = chatModels.filter((m) => isCandidateModelEnabled(provider, agent, m, isModelEnabled));
  if (visibleOnly && visible.length === 0) return undefined;
  const pool = visible.length > 0 ? visible : chatModels;
  return pool
    .slice()
    .sort(
      (a, b) => (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER),
    )[0];
}

export interface PickedConnectedModel {
  model: string;
  providerId: string;
}

export function pickFirstConnectedModelForAgent(
  providers: readonly ProviderView[],
  agent: AgentKind,
  isModelEnabled?: ModelEnabledPredicate,
): PickedConnectedModel | null {
  const ranked = providersByPreference(providers, agent);
  for (const provider of ranked) {
    const visibleFirst = firstModelByOrder(provider, agent, isModelEnabled, true);
    if (visibleFirst) return { model: visibleFirst.id, providerId: provider.id };
  }
  for (const provider of ranked) {
    const first = firstModelByOrder(provider, agent, isModelEnabled, false);
    if (first) return { model: first.id, providerId: provider.id };
  }
  return null;
}

function markedDefaultModelIdForAgent(
  providers: readonly ProviderView[],
  agent: AgentKind,
  isModelEnabled?: ModelEnabledPredicate,
): string | null {
  for (const provider of providersByPreference(providers, agent)) {
    const userProvider = provider.source === 'user';
    const flagged = (provider.models[agent] ?? [])
      .filter(
        (model) =>
          isCandidateModelEnabled(provider, agent, model, isModelEnabled) &&
          (model.newSessionDefault?.includes(agent) ?? false) &&
          isModelSelectableForNewRoute(model, { userProvider }),
      )
      .slice()
      .sort(
        (a, b) =>
          (a.sortOrder ?? Number.POSITIVE_INFINITY) - (b.sortOrder ?? Number.POSITIVE_INFINITY),
      )[0];
    if (flagged) return flagged.id;
  }
  return null;
}

export function pickDraftProviderForModel(
  sources: readonly ProviderView[],
  preferredProviderId?: string | null,
): string | null {
  if (sources.length === 0) return null;
  if (preferredProviderId && sources.some((provider) => provider.id === preferredProviderId)) {
    return preferredProviderId;
  }
  return (sources.find(isPreferredSubscriptionProvider) ??
    sources.find((provider) => !isFallbackOnlyDefaultProvider(provider)) ?? sources[0])?.id ?? null;
}

export function resolveDraftProviderForModel(
  providerId: string | null | undefined,
  model: string | null | undefined,
  providers: readonly ProviderView[],
  agent: AgentKind,
): string | null {
  if (!providerId || !model) return null;
  const source = providers.find((provider) => provider.id === providerId);
  if (!source) return providerId;
  const entry = getModel(source, model, agent);
  if (!entry || entry.disabled === true) return null;
  return providerId;
}

export function filterHealthyDraftProviders(
  providers: readonly ProviderView[],
  pinnedProviderId?: string | null,
): ProviderView[] {
  const kept = providers.filter(
    (provider) => !provider.modelDiscoveryFailure || provider.id === pinnedProviderId,
  );
  return kept.length > 0 ? [...kept] : [...providers];
}

export function resolveDraftFastProviderId(
  seedProviderId: string | null | undefined,
  model: string | null | undefined,
  providers: readonly ProviderView[],
  agent: AgentKind,
  fallbackProviderId: string | null | undefined,
): string | null {
  return (
    resolveDraftProviderForModel(seedProviderId, model, providers, agent) ??
    fallbackProviderId ??
    null
  );
}

export function pickConnectedModelForAgent(
  providers: readonly ProviderView[],
  agent: AgentKind,
  preferredModelId: string,
  isModelEnabled?: ModelEnabledPredicate,
): PickedConnectedModel | null {
  const connected = providersByPreference(providers, agent);
  const ranked = connected.filter(
    (provider) => !isFallbackOnlyDefaultProvider(provider),
  );
  const factory = factoryModelForAgent(ranked, agent, isModelEnabled);
  if (factory) return factory;
  const flaggedModelId = markedDefaultModelIdForAgent(ranked, agent, isModelEnabled);
  if (flaggedModelId !== null) {
    for (const provider of ranked) {
      const matching = (provider.models[agent] ?? []).find(
        (m) =>
          m.id === flaggedModelId &&
          isCandidateModelEnabled(provider, agent, m, isModelEnabled) &&
          isModelSelectableForNewRoute(m, { userProvider: provider.source === 'user' }),
      );
      if (matching) return { model: flaggedModelId, providerId: provider.id };
    }
  }
  for (const provider of ranked) {
    const preferred = (provider.models[agent] ?? []).find((m) => m.id === preferredModelId);
    if (
      preferred &&
      isCandidateModelEnabled(provider, agent, preferred, isModelEnabled) &&
      isModelSelectableForNewRoute(preferred, { userProvider: provider.source === 'user' })
    ) {
      return { model: preferredModelId, providerId: provider.id };
    }
  }
  for (const provider of connected) {
    const visibleFirst = firstModelByOrder(provider, agent, isModelEnabled, true);
    if (visibleFirst) return { model: visibleFirst.id, providerId: provider.id };
  }
  for (const provider of ranked) {
    const preferred = (provider.models[agent] ?? []).find((m) => m.id === preferredModelId);
    if (
      preferred &&
      preferred.defaultEnabled !== false &&
      isModelSelectableForNewRoute(preferred, { userProvider: provider.source === 'user' })
    ) {
      return { model: preferredModelId, providerId: provider.id };
    }
  }
  return pickFirstConnectedModelForAgent(connected, agent, isModelEnabled);
}

export interface DraftModelCalibrationInput {
  providers: readonly ProviderView[];
  agent: AgentKind;
  model: string;
  chosenByUser: boolean;
  preferredProviderId?: string | null;
  providersLoading: boolean;
  isModelEnabled?: ModelEnabledPredicate;
}

export interface DraftModelCalibrationResult {
  model: string;
  providerId: string | null;
}

export function resolveCalibratedDraftProviderPreference(
  providers: readonly ProviderView[],
  preferredProviderId: string | null | undefined,
  calibratedProviderId: string | null,
): string | null {
  if (!preferredProviderId) return null;
  if (calibratedProviderId && calibratedProviderId !== preferredProviderId &&
    isFallbackOnlyDefaultProvider(providers.find((provider) => provider.id === preferredProviderId))) {
    return null;
  }
  return preferredProviderId;
}

export function calibrateDraftModel({
  providers,
  agent,
  model,
  chosenByUser,
  preferredProviderId,
  providersLoading,
  isModelEnabled,
}: DraftModelCalibrationInput): DraftModelCalibrationResult {
  if (chosenByUser || providersLoading) return { model, providerId: null };
  const preferred = preferredProviderId
    ? connectedProvidersForAgent([...providers], agent).find(
        (provider) => provider.id === preferredProviderId,
      )
    : undefined;
  const connectedPreferred = isFallbackOnlyDefaultProvider(preferred) ? undefined : preferred;
  if (connectedPreferred) {
    const followsGroupDefault =
      isCindyDistributedProvider(connectedPreferred) &&
      ((model !== 'auto' && isCindyAutoModelId(model)) ||
        hasAvailableServerMarkedGroupAuto(providers, agent, isModelEnabled));
    const factoryScope = followsGroupDefault
      ? connectedProvidersForAgent([...providers], agent).filter(isCindyDistributedProvider)
      : [connectedPreferred];
    const factory = factoryModelForAgent(factoryScope, agent, isModelEnabled);
    if (factory) return factory;
    const markedModelId = markedDefaultModelIdForAgent(providers, agent, isModelEnabled);
    const matchingMarkedModel = markedModelId
      ? (connectedPreferred.models[agent] ?? []).find(
          (candidate) =>
            candidate.id === markedModelId &&
            isCandidateModelEnabled(connectedPreferred, agent, candidate, isModelEnabled) &&
            isModelSelectableForNewRoute(candidate, {
              userProvider: connectedPreferred.source === 'user',
            }),
        )
      : undefined;
    if (matchingMarkedModel) {
      return { model: matchingMarkedModel.id, providerId: connectedPreferred.id };
    }
  }
  const candidates = connectedPreferred ? [connectedPreferred] : providers;
  const picked = pickConnectedModelForAgent(candidates, agent, model, isModelEnabled);
  return picked ?? { model, providerId: null };
}

export interface NewTaskDraftSelection {
  model?: string;
  providerId?: string | null;
  chosenByUser?: boolean;
}

export function resolveNewTaskDefaultRoute(args: {
  providers: readonly ProviderView[];
  agent: AgentKind;
  draft?: NewTaskDraftSelection | null;
  requiredProviderId?: string | null;
}): PickedConnectedModel | null {
  const { agent, draft } = args;
  const required = args.requiredProviderId?.trim() || null;
  const connected = connectedProvidersForAgent([...args.providers], agent);
  const scoped = required ? connected.filter((provider) => provider.id === required) : connected;
  if (scoped.length === 0) return null;
  const draftModel = draft?.model?.trim() ?? '';
  if (draftModel && draft?.chosenByUser) {
    const providerId = effectiveSourceIdForModel(
      scoped,
      required ?? draft.providerId ?? null,
      draftModel,
      agent,
    );
    if (providerId) return { model: draftModel, providerId };
  }
  const healthy =
    required || draft?.providerId || draft?.chosenByUser
      ? scoped
      : scoped.filter((provider) => !provider.modelDiscoveryFailure);
  const candidates = healthy.length > 0 ? healthy : scoped;
  const calibrate = (preferredProviderId: string | null) =>
    calibrateDraftModel({
      providers: candidates,
      agent,
      model: draftModel,
      chosenByUser: false,
      preferredProviderId,
      providersLoading: false,
    });
  let calibrated = calibrate(required ?? draft?.providerId ?? null);
  if (!calibrated.providerId && !required && draft?.providerId) calibrated = calibrate(null);
  return calibrated.providerId
    ? { model: calibrated.model, providerId: calibrated.providerId }
    : null;
}

export interface DraftSessionProviderResolutionInput {
  providers: readonly ProviderView[];
  agent: AgentKind;
  model: string;
  explicitProviderId: string | null | undefined;
  effectiveProviderId: string | null;
}

export function resolveDraftSessionProviderId({
  providers,
  agent,
  model,
  explicitProviderId,
  effectiveProviderId,
}: DraftSessionProviderResolutionInput): string | null {
  if (explicitProviderId) {
    const explicitProvider = providers.find((provider) => provider.id === explicitProviderId);
    const effectiveProvider = providers.find((provider) => provider.id === effectiveProviderId);
    return effectiveProvider &&
      effectiveProvider.id !== explicitProviderId &&
      isCindyDistributedProvider(explicitProvider) &&
      isCindyDistributedProvider(effectiveProvider)
      ? effectiveProvider.id
      : explicitProviderId;
  }
  if (!effectiveProviderId) return null;
  const effectiveProvider = providers.find((provider) => provider.id === effectiveProviderId);
  if (isCustomRoutedProvider(effectiveProvider)) return effectiveProviderId;
  const modelDefaultProviderId = effectiveSourceIdForModel([...providers], null, model, agent);
  const agentDefaultProviderId = nativeDefaultSourceId(
    connectedProvidersForAgent([...providers], agent, { includeSuspended: true }),
    agent,
  );
  return modelDefaultProviderId === effectiveProviderId &&
    agentDefaultProviderId === effectiveProviderId
    ? null
    : effectiveProviderId;
}

export function resolveDraftEffectiveProviderId(args: {
  providers: readonly ProviderView[];
  agent: AgentKind;
  model: string;
  providerId: string | null | undefined;
  chosenByUser: boolean;
  isModelEnabled?: ModelEnabledPredicate;
}): string | null {
  const { providers, agent, model, chosenByUser } = args;
  const providerId = args.providerId ?? null;
  const healthy =
    chosenByUser || providerId ? providers : providers.filter((p) => !p.modelDiscoveryFailure);
  const candidates = healthy.length > 0 ? healthy : providers;
  const calibration = calibrateDraftModel({
    providers: candidates,
    agent,
    model,
    chosenByUser,
    preferredProviderId: providerId,
    providersLoading: false,
    isModelEnabled: args.isModelEnabled,
  });
  return effectiveSourceIdForModel(
    [...candidates],
    resolveCalibratedDraftProviderPreference(candidates, providerId, calibration.providerId) ?? calibration.providerId,
    calibration.model,
    agent,
  );
}
