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
  const registry = catalog.modelRegistry ?? BUNDLED_CATALOG.modelRegistry;
  const candidates = presets.flatMap((preset) => {
    const miniMax = isMiniMaxSubscription && (preset.id === 'minimax-cn' || preset.id === 'minimax-global');
    if (!miniMax && !SUBSCRIPTION_PLAN_PRESETS.has(preset.id) && !isMimoTokenPlanPreset(preset)) return [];
    const runtime = (miniMax ? providerPresetOAuthRuntimes(preset) : preset.runtimes)[agent];
    if (!runtime) return [];
    const presetEndpoint = endpointKey(runtime.baseUrl);
    const presetModelRoute = runtime.models.find((item) => item.id === model.id)?.route;
    const seededRoute =
      configuredRoute &&
      presetModelRoute &&
      endpointKey(configuredRoute.baseUrl) === endpointKey(presetModelRoute.baseUrl) &&
      configuredRoute.wireProtocol === presetModelRoute.wireProtocol &&
      configuredRoute.requestPath === presetModelRoute.requestPath;
    const followsPreset =
      configuredPreset === preset.id &&
      presetEndpoint === endpointKey(routing.upstream) &&
      (configuredRoute === undefined || seededRoute);
    const declaredInterface =
      configuredPreset === preset.id &&
      availableModelInterfaces(registry, preset.id, model.id, endpoint, agent).some(
        ({ route }) =>
          endpointKey(route.baseUrl) === endpoint &&
          route.wireProtocol === (modelRoute?.wireProtocol ?? routing.wireProtocol) &&
          route.requestPath === (modelRoute ? modelRoute.requestPath : routing.requestPath),
      );
    if (
      presetEndpoint !== endpoint &&
      !followsPreset &&
      !declaredInterface &&
      !(preset.id === 'moonshot-kimi-code' && KIMI_CODE_ENDPOINTS.has(endpoint))
    ) {
      return [];
    }
    if (
      !miniMax &&
      configuredPreset !== preset.id &&
      presets.some(
        (other) =>
          other.id !== preset.id &&
          !SUBSCRIPTION_PLAN_PRESETS.has(other.id) &&
          !isMimoTokenPlanPreset(other) &&
          endpointKey(other.runtimes[agent]?.baseUrl ?? '') === endpoint,
      )
    ) {
      return [];
    }
    return [{ preset, runtime, miniMax }];
  });
  if (!candidates.length) return undefined;
  return candidates.find(({ preset }) => preset.id === configuredPreset) ?? (candidates.length === 1 ? candidates[0] : null);
}
