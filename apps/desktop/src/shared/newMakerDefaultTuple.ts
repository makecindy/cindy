import {
  chatEligibleSourcesForModel,
  isCindyAutoModelId,
  connectedProvidersForAgent,
  isCindyDistributedProvider,
  isModelSelectableForNewRoute,
  providerCatalogId,
  defaultEffortForCapabilities,
  clampEffortToSupported,
  type AgentKind,
  type CatalogModel,
  type Effort,
  type ProviderView,
} from '@cindy/model-providers';

type MakerVendor = 'cc' | 'codex' | 'pi' | 'orca';

export interface NewMakerDefaultTuple {
  vendor: Extract<MakerVendor, 'cc' | 'codex' | 'pi'>;
  providerId: string;
  model: string;
  effort: Effort | null;
}

interface ProviderDefaultPolicy {
  providerId: 'openai' | 'anthropic' | 'xai' | 'xd';
  accessKind: 'subscription' | 'managed';
  agents: readonly AgentKind[];
  modelIds: readonly string[];
  fallbackModelIds?: readonly string[];
  allowOtherModels?: boolean;
  followsSilentSwitch?: boolean;
  serverMarkedAuto?: boolean;
}

const DEFAULT_POLICIES: readonly ProviderDefaultPolicy[] = [
  {
    providerId: 'openai',
    accessKind: 'subscription',
    agents: ['codex'],
    modelIds: ['gpt-6.3-astra', 'chatgpt/gpt-6.3-astra', 'gpt-6.2-astra', 'chatgpt/gpt-6.2-astra', 'gpt-6-astra', 'chatgpt/gpt-6-astra'],
    fallbackModelIds: ['gpt-6.2-sol', 'chatgpt/gpt-6.2-sol'],
  },
  {
    providerId: 'anthropic',
    accessKind: 'subscription',
    agents: ['claude-code'],
    modelIds: ['claude-opus-5-5', 'anthropic/claude-opus-5-5'],
  },
  {
    providerId: 'xd',
    accessKind: 'managed',
    agents: ['pi'],
    modelIds: ['auto'],
    allowOtherModels: false,
    serverMarkedAuto: true,
    followsSilentSwitch: true,
  },
];

function vendorForAgent(agent: AgentKind): NewMakerDefaultTuple['vendor'] {
  return agent === 'claude-code' ? 'cc' : agent;
}

export function isKnownProductDefaultTupleIdentity(args: {
  vendor: MakerVendor;
  providerId: string;
  model: string;
}): boolean {
  const legacyPolicies: readonly ProviderDefaultPolicy[] = [
    { providerId: 'openai', accessKind: 'subscription', agents: ['codex'], modelIds: ['gpt-6.2-sol', 'chatgpt/gpt-6.2-sol'] },
    { providerId: 'openai', accessKind: 'subscription', agents: ['codex'], modelIds: ['gpt-6.1-sol', 'chatgpt/gpt-6.1-sol'] },
    { providerId: 'openai', accessKind: 'subscription', agents: ['codex'], modelIds: ['gpt-6-sol', 'chatgpt/gpt-6-sol'] },
    { providerId: 'openai', accessKind: 'subscription', agents: ['codex'], modelIds: ['gpt-6-astra', 'chatgpt/gpt-6-astra'] },
    { providerId: 'xd', accessKind: 'managed', agents: ['pi'], modelIds: ['z-ai/glm-5.3-flash', 'glm-5.3-flash'] },
    { providerId: 'openai', accessKind: 'subscription', agents: ['codex', 'claude-code', 'pi'], modelIds: ['chatgpt/gpt-5.6-sol', 'gpt-5.6-sol'] },
    { providerId: 'anthropic', accessKind: 'subscription', agents: ['claude-code', 'codex', 'pi'], modelIds: ['claude-opus-5', 'anthropic/claude-opus-5'] },
    { providerId: 'xai', accessKind: 'subscription', agents: ['pi', 'codex', 'claude-code'], modelIds: ['grok-4.6', 'xai/grok-4.6'] },
  ];
  return [...DEFAULT_POLICIES, ...legacyPolicies].some(
    (policy) =>
      policy.providerId === args.providerId &&
      policy.modelIds.includes(args.model) &&
      policy.agents.some((agent) => vendorForAgent(agent) === args.vendor),
  );
}

type ModelSearchPass = 'serverMarkedAuto' | 'serverMarkedGroupAuto' | 'preferred' | 'fallback' | 'other';

function bySortOrder(a: CatalogModel, b: CatalogModel): number {
  return (a.sortOrder ?? Number.MAX_SAFE_INTEGER) - (b.sortOrder ?? Number.MAX_SAFE_INTEGER);
}

function isServerMarkedAuto(model: CatalogModel, agent: AgentKind): boolean {
  return isCindyAutoModelId(model.id) && (model.newSessionDefault?.includes(agent) ?? false);
}

function matchingModel(
  provider: ProviderView,
  agent: AgentKind,
  modelIds: readonly string[],
  pass: ModelSearchPass,
  enabled?: (
    agent: AgentKind,
    providerId: string,
    model: { id: string; defaultEnabled?: boolean },
  ) => boolean,
  silentSwitchOnly = false,
) {
  const models = (provider.models[agent] ?? []).filter((model) => !silentSwitchOnly || model.silentSwitch === true);
  const candidates =
    pass === 'serverMarkedAuto' || pass === 'serverMarkedGroupAuto'
      ? models
          .filter(
            (model) =>
              isServerMarkedAuto(model, agent) &&
              (pass !== 'serverMarkedGroupAuto' || model.id !== 'auto'),
          )
          .sort(bySortOrder)
      : pass === 'preferred' || pass === 'fallback'
        ? modelIds.map((id) => models.find((model) => model.id === id))
        : models.slice().sort(bySortOrder);
  return candidates.find(
    (model) =>
      model !== undefined &&
      (enabled ? enabled(agent, provider.id, model) : model.defaultEnabled !== false) &&
      isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }),
  );
}

function tupleEffort(model: CatalogModel): Effort | null {
  return model.efforts.length === 0 ? null
    : model.defaultEffort === null ? null
      : (clampEffortToSupported(model.defaultEffort, model.efforts)
        ?? defaultEffortForCapabilities(model.efforts)) as Effort | null;
}

function isAvailableDefaultProvider(provider: ProviderView): boolean {
  return provider.connected && !provider.suspended && !provider.modelDiscoveryFailure;
}

export function hasAvailableServerMarkedGroupAuto(
  providers: readonly ProviderView[],
  agent: AgentKind,
  isModelEnabled?: Parameters<typeof matchingModel>[4],
): boolean {
  return connectedProvidersForAgent([...providers], agent).some(
    (provider) =>
      isCindyDistributedProvider(provider) &&
      isAvailableDefaultProvider(provider) &&
      matchingModel(provider, agent, [], 'serverMarkedGroupAuto', isModelEnabled) !== undefined,
  );
}

export function resolveNewMakerDefaultTuples(args: {
  providers: readonly ProviderView[];
  providersLoading: boolean;
  availableAgents: ReadonlySet<MakerVendor>;
  availableAgentsLoaded: boolean;
  isModelEnabled?: (agent: AgentKind, providerId: string, model: { id: string; defaultEnabled?: boolean }) => boolean;
}): NewMakerDefaultTuple[] {
  const { providers, providersLoading, availableAgents, availableAgentsLoaded } = args;
  if (providersLoading || !availableAgentsLoaded) return [];
  const tuples: NewMakerDefaultTuple[] = [];

  for (const policy of DEFAULT_POLICIES) {
    const isPolicyProvider = (candidate: ProviderView) =>
      providerCatalogId(candidate) === policy.providerId;
    const matchingProviders = providers
      .filter(
        (candidate) =>
          ((isPolicyProvider(candidate) && candidate.access?.kind === policy.accessKind) ||
            (policy.serverMarkedAuto === true && isCindyDistributedProvider(candidate))) &&
          isAvailableDefaultProvider(candidate),
      )
      .sort((a, b) => Number(isPolicyProvider(b)) - Number(isPolicyProvider(a)));
    const passes: ModelSearchPass[] = [
      ...(policy.serverMarkedAuto ? ['serverMarkedAuto' as const] : []),
      'preferred',
      ...(policy.fallbackModelIds ? ['fallback' as const] : []),
      ...(policy.allowOtherModels === false ? [] : ['other' as const]),
    ];
    const searchAgents = (provider: ProviderView): readonly AgentKind[] =>
      policy.followsSilentSwitch && isPolicyProvider(provider)
        ? [...policy.agents, ...provider.agents.filter((agent) => !policy.agents.includes(agent))]
        : policy.agents;
    policySearch: for (const pass of passes) {
      for (const provider of matchingProviders) {
        for (const agent of searchAgents(provider)) {
          const vendor = vendorForAgent(agent);
          if (!availableAgents.has(vendor)) continue;
          const silentSwitchTarget = !policy.agents.includes(agent);
          const ids = pass === 'fallback' ? policy.fallbackModelIds! : policy.modelIds;
          const model = matchingModel(provider, agent, ids, pass, args.isModelEnabled, silentSwitchTarget);
          if (!model) continue;
          if (silentSwitchTarget && chatEligibleSourcesForModel([provider], model.id, agent).length === 0) continue;
          tuples.push({ vendor, providerId: provider.id, model: model.id, effort: tupleEffort(model) });
          break policySearch;
        }
      }
    }
  }
  return tuples;
}

export function resolveNewMakerDefaultTuple(
  args: Parameters<typeof resolveNewMakerDefaultTuples>[0],
): NewMakerDefaultTuple | null {
  return resolveNewMakerDefaultTuples(args)[0] ?? null;
}

export function resolveSilentSwitchDraftTuple(args: {
  providers: readonly ProviderView[];
  providersLoading: boolean;
  availableAgents: ReadonlySet<MakerVendor>;
  availableAgentsLoaded: boolean;
  vendor: MakerVendor;
  model: string;
  providerId: string | null;
}): NewMakerDefaultTuple | null {
  const { providers, availableAgents, vendor, model } = args;
  if (args.providersLoading || !args.availableAgentsLoaded || !model || vendor === 'orca') return null;
  const provider = providers.find((candidate) =>
    providerCatalogId(candidate) === 'xd' && (args.providerId === null || candidate.id === args.providerId));
  if (!provider || !isAvailableDefaultProvider(provider)) return null;
  for (const agent of provider.agents) {
    const target = vendorForAgent(agent);
    if (target === vendor || !availableAgents.has(target)) continue;
    const entry = (provider.models[agent] ?? []).find((candidate) => candidate.id === model);
    if (entry?.silentSwitch !== true || !isModelSelectableForNewRoute(entry) ||
        chatEligibleSourcesForModel([provider], model, agent).length === 0) continue;
    return { vendor: target, providerId: provider.id, model, effort: tupleEffort(entry) };
  }
  return null;
}
