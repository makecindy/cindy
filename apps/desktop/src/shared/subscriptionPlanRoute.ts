import {
  BUNDLED_CATALOG,
  availableModelInterfaces,
  isMimoTokenPlanPreset,
  providerOAuthContract,
  providerPresetOAuthRuntimes,
  type AgentKind,
  type Catalog,
  type CatalogModel,
  type ProviderPreset,
  type ProviderPresetRuntime,
  type ProviderView,
} from '@cindy/model-providers';

export const SUBSCRIPTION_PLAN_PRESETS: ReadonlySet<string> = new Set([
  'moonshot-kimi-code',
  'aliyun-bailian-coding',
  'aliyun-bailian-token-plan-cn',
  'aliyun-bailian-token-plan-team-cn',
  'qwen-token-plan',
  'qwen-token-plan-individual',
  'zhipu-coding-plan-cn',
  'zai-coding-plan-global',
  'volcengine-agent-plan',
  'volcengine-coding-plan',
  'tencentcloud-coding-plan',
  'opencode-go',
  'stepfun-plan-cn',
]);

const KIMI_CODE_ENDPOINTS: ReadonlySet<string> = new Set([
  'https://api.kimi.com/coding',
  'https://api.kimi.com/coding/v1',
  'https://api.kimi.ai/coding',
  'https://api.kimi.ai/coding/v1',
]);

const endpointKey = (url: string) => url.replace(/\/+$/, '');

export interface ResolvedSubscriptionPlanPreset {
  preset: ProviderPreset;
  runtime: ProviderPresetRuntime;
  miniMax: boolean;
}

interface IndexedPlanPreset extends ResolvedSubscriptionPlanPreset {
  order: number;
  presetEndpoint: string;
  modelRoutes: Map<string, ProviderPresetRuntime['models'][number]['route']>;
}

interface AgentPresetRouteIndex {
  byEndpoint: Map<string, IndexedPlanPreset[]>;
  byId: Map<string, IndexedPlanPreset[]>;
  miniMaxByEndpoint: Map<string, IndexedPlanPreset[]>;
  miniMaxById: Map<string, IndexedPlanPreset[]>;
  nonSubscriptionEndpoints: Set<string>;
}

interface PresetClassification {
  subscription: Array<{ preset: ProviderPreset; order: number }>;
  miniMax: Array<{ preset: ProviderPreset; order: number }>;
  nonSubscription: ProviderPreset[];
  byAgent: Map<AgentKind, AgentPresetRouteIndex>;
}

const presetRouteIndexes = new WeakMap<readonly ProviderPreset[], PresetClassification>();

function pushIndexed(map: Map<string, IndexedPlanPreset[]>, key: string, entry: IndexedPlanPreset): void {
  const existing = map.get(key);
  if (existing) existing.push(entry);
  else map.set(key, [entry]);
}

function indexPlanPreset(
  preset: ProviderPreset,
  runtime: ProviderPresetRuntime,
  miniMax: boolean,
  order: number,
): IndexedPlanPreset {
  const modelRoutes = new Map<string, ProviderPresetRuntime['models'][number]['route']>();
  for (const item of runtime.models) {
    if (!modelRoutes.has(item.id)) modelRoutes.set(item.id, item.route);
  }
  return {
    preset,
    runtime,
    miniMax,
    order,
    presetEndpoint: endpointKey(runtime.baseUrl),
    modelRoutes,
  };
}

function getAgentPresetRouteIndex(
  presets: readonly ProviderPreset[],
  agent: AgentKind,
): AgentPresetRouteIndex {
  let classification = presetRouteIndexes.get(presets);
  if (!classification) {
    const subscription: Array<{ preset: ProviderPreset; order: number }> = [];
    const miniMax: Array<{ preset: ProviderPreset; order: number }> = [];
    const nonSubscription: ProviderPreset[] = [];
    for (let order = 0; order < presets.length; order += 1) {
      const preset = presets[order];
      if (SUBSCRIPTION_PLAN_PRESETS.has(preset.id) || isMimoTokenPlanPreset(preset)) {
        subscription.push({ preset, order });
      } else {
        nonSubscription.push(preset);
        if (preset.id === 'minimax-cn' || preset.id === 'minimax-global') {
          miniMax.push({ preset, order });
        }
      }
    }
    classification = { subscription, miniMax, nonSubscription, byAgent: new Map() };
    presetRouteIndexes.set(presets, classification);
  }
  const cached = classification.byAgent.get(agent);
  if (cached) return cached;

  const byEndpoint = new Map<string, IndexedPlanPreset[]>();
  const byId = new Map<string, IndexedPlanPreset[]>();
  const miniMaxByEndpoint = new Map<string, IndexedPlanPreset[]>();
  const miniMaxById = new Map<string, IndexedPlanPreset[]>();
  const nonSubscriptionEndpoints = new Set<string>();

  for (const { preset, order } of classification.subscription) {
    const runtime = preset.runtimes[agent];
    if (!runtime) continue;
    const entry = indexPlanPreset(preset, runtime, false, order);
    pushIndexed(byId, preset.id, entry);
    pushIndexed(byEndpoint, entry.presetEndpoint, entry);
    if (preset.id === 'moonshot-kimi-code') {
      for (const kimiEndpoint of KIMI_CODE_ENDPOINTS) {
        const normalized = endpointKey(kimiEndpoint);
        if (normalized !== entry.presetEndpoint) pushIndexed(byEndpoint, normalized, entry);
      }
    }
  }

  for (const { preset, order } of classification.miniMax) {
    const runtime = providerPresetOAuthRuntimes(preset)[agent];
    if (!runtime) continue;
    const entry = indexPlanPreset(preset, runtime, true, order);
    pushIndexed(miniMaxById, preset.id, entry);
    pushIndexed(miniMaxByEndpoint, entry.presetEndpoint, entry);
  }

  for (const preset of classification.nonSubscription) {
    nonSubscriptionEndpoints.add(endpointKey(preset.runtimes[agent]?.baseUrl ?? ''));
  }

  const index: AgentPresetRouteIndex = {
    byEndpoint,
    byId,
    miniMaxByEndpoint,
    miniMaxById,
    nonSubscriptionEndpoints,
  };
  classification.byAgent.set(agent, index);
  return index;
}

export function resolveSubscriptionPlanPreset(
  provider: Pick<ProviderView, 'auth' | 'routing'>,
  agent: AgentKind,
  model: CatalogModel,
  catalog: Pick<Catalog, 'presets' | 'modelRegistry'> = BUNDLED_CATALOG,
): ResolvedSubscriptionPlanPreset | null | undefined {
  const routing = provider.routing?.[agent];
  if (!routing?.upstream) return undefined;
  const configuredRoute = model.userModelConfig?.route;
  const modelRoute = configuredRoute ?? model.route;
  const endpoint = endpointKey(modelRoute?.baseUrl ?? routing.upstream);
  const configuredPreset = routing.usagePresetId ?? model.catalogPresetId;
  const oauth = provider.auth?.method === 'oauth' ? provider.auth.oauth : undefined;
  const isMiniMaxSubscription = oauth !== undefined && providerOAuthContract(oauth) === 'minimax';
  const presets = catalog.presets ?? BUNDLED_CATALOG.presets ?? [];
  const index = getAgentPresetRouteIndex(presets, agent);

  const potential: IndexedPlanPreset[] = [];
  const addAll = (entries: IndexedPlanPreset[] | undefined) => {
    if (!entries) return;
    for (const entry of entries) {
      if (!potential.includes(entry)) potential.push(entry);
    }
  };
  addAll(index.byEndpoint.get(endpoint));
  if (configuredPreset) addAll(index.byId.get(configuredPreset));
  if (isMiniMaxSubscription) {
    addAll(index.miniMaxByEndpoint.get(endpoint));
    if (configuredPreset) addAll(index.miniMaxById.get(configuredPreset));
  }
  if (!potential.length) return undefined;
  if (potential.length > 1) potential.sort((a, b) => a.order - b.order);

  const registry = catalog.modelRegistry ?? BUNDLED_CATALOG.modelRegistry;
  const upstreamEndpoint = endpointKey(routing.upstream);
  const candidates: ResolvedSubscriptionPlanPreset[] = [];

  for (const entry of potential) {
    const { preset, runtime, miniMax, presetEndpoint, modelRoutes } = entry;
    const directEndpointMatch =
      presetEndpoint === endpoint ||
      (preset.id === 'moonshot-kimi-code' && KIMI_CODE_ENDPOINTS.has(endpoint));
    if (!directEndpointMatch) {
      if (configuredPreset !== preset.id) continue;
      const presetModelRoute = modelRoutes.get(model.id);
      const seededRoute =
        configuredRoute &&
        presetModelRoute &&
        endpointKey(configuredRoute.baseUrl) === endpointKey(presetModelRoute.baseUrl) &&
        configuredRoute.wireProtocol === presetModelRoute.wireProtocol &&
        configuredRoute.requestPath === presetModelRoute.requestPath;
      const followsPreset =
        presetEndpoint === upstreamEndpoint && (configuredRoute === undefined || seededRoute);
      const declaredInterface =
        !followsPreset &&
        availableModelInterfaces(registry, preset.id, model.id, endpoint, agent).some(
          ({ route }) =>
            endpointKey(route.baseUrl) === endpoint &&
            route.wireProtocol === (modelRoute?.wireProtocol ?? routing.wireProtocol) &&
            route.requestPath === (modelRoute ? modelRoute.requestPath : routing.requestPath),
        );
      if (!followsPreset && !declaredInterface) continue;
    }
    if (
      !miniMax &&
      configuredPreset !== preset.id &&
      index.nonSubscriptionEndpoints.has(endpoint)
    ) {
      continue;
    }
    candidates.push({ preset, runtime, miniMax });
  }
  if (!candidates.length) return undefined;
  return candidates.find(({ preset }) => preset.id === configuredPreset) ?? (candidates.length === 1 ? candidates[0] : null);
}
