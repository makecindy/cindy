import {
  findBaseModel,
  findModelRegistryRoute,
  isFreeModelOnOfficialEndpoint,
  providerCatalogId,
  providerEndpointBindings,
  providerWireProtocolForApi,
  type Catalog,
  type CatalogModel,
  type AgentKind,
  type ModelRegistry,
  type Provider,
  type ProviderPresetRuntime,
  type ProviderWireProtocol,
} from '@cindy/model-providers';
import { baseModelReferencePriceQuote, modelCostQuote, providerReferencePriceQuote } from '../../shared/modelPriceQuote.js';
import type { ModelPriceQuote } from '../../shared/regionalMoney.js';
import {
  resolveSubscriptionPlanPreset,
  type ResolvedSubscriptionPlanPreset,
} from '../../shared/subscriptionPlanRoute.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { currentLedgerCurrency } from './ledgerCurrency.js';

const DIRECT_API_PRESET_REGISTRY_IDS: ReadonlyMap<string, string> = new Map([
  ['openai-api', 'openai'],
  ['anthropic-api', 'anthropic'],
  ['xai-api', 'xai'],
]);

function calendarDate(value: string | Date | undefined): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

function candidateRegistryModelIds(catalogId: string, modelId: string): string[] {
  if (catalogId === 'xai' && !modelId.startsWith('xai/')) {
    return [modelId, `xai/${modelId}`];
  }
  return [modelId];
}

type TariffEndpoint = { baseUrl: string; wireProtocol: ProviderWireProtocol; requestPath?: string };

const defaultRequestPaths: Partial<Record<ProviderWireProtocol, string>> = {
  'openai-chat': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/v1/messages',
};

function tariffBaseUrl({ baseUrl, wireProtocol }: TariffEndpoint): string {
  if ((wireProtocol === 'openai-chat' || wireProtocol === 'openai-responses') &&
      baseUrl.replace(/\/+$/, '') === 'https://api.deepseek.com/v1') return 'https://api.deepseek.com';
  return baseUrl;
}

export function matchesTariffEndpoint(actual: TariffEndpoint, declared: TariffEndpoint): boolean {
  if (actual.wireProtocol !== declared.wireProtocol) return false;
  const defaultPath = defaultRequestPaths[actual.wireProtocol];
  return (actual.requestPath || defaultPath) === (declared.requestPath || defaultPath) &&
    providerEndpointBindings(tariffBaseUrl(declared), tariffBaseUrl(actual)) !== null;
}

const presetIndexes = new WeakMap<Catalog, WeakMap<Provider, Map<string, string | null>>>();

function verifiedPresets(provider: Provider) {
  const catalog = getActiveCatalog();
  let providers = presetIndexes.get(catalog);
  if (!providers) {
    providers = new WeakMap();
    presetIndexes.set(catalog, providers);
  }
  let index = providers.get(provider);
  if (index) return index;
  index = new Map();
  const presetsById = new Map((catalog.presets ?? []).map(preset => [preset.id, preset]));
  const declaredModelsByRuntime = new Map<
    ProviderPresetRuntime,
    Map<string, ProviderPresetRuntime['models'][number]>
  >();
  for (const [engine, models] of Object.entries(provider.models)) {
    const agent = engine as AgentKind;
    const routing = provider.routing[agent];
    if (!routing) continue;
    const defaultWire = agent === 'pi' ? 'openai-chat' : agent === 'codex' ? 'openai-responses' : 'anthropic-messages';
    for (const model of models) {
      const presetId = model.catalogPresetId ?? provider.id;
      const runtime = presetsById.get(presetId)?.runtimes[agent];
      let declaredById = runtime ? declaredModelsByRuntime.get(runtime) : undefined;
      if (runtime && !declaredById) {
        declaredById = new Map();
        for (const candidate of runtime.models) {
          if (!declaredById.has(candidate.id)) declaredById.set(candidate.id, candidate);
        }
        declaredModelsByRuntime.set(runtime, declaredById);
      }
      const declared = declaredById?.get(model.id);
      const actualUrl = model.route?.baseUrl ?? routing.upstream;
      const actualWire = model.route?.wireProtocol ?? providerWireProtocolForApi(model.api ?? model.piApi) ?? routing.wireProtocol ?? defaultWire;
      const actualPath = model.route ? model.route.requestPath : routing.requestPath;
      const expected = model.selectedInterface?.providerId === presetId ? model.selectedInterface.route : declared?.route;
      const matches = runtime && !model.interfaceUnavailable && matchesTariffEndpoint(
        { baseUrl: actualUrl, wireProtocol: actualWire, requestPath: actualPath },
        {
          baseUrl: expected?.baseUrl ?? runtime.baseUrl,
          wireProtocol: expected?.wireProtocol ?? providerWireProtocolForApi(declared?.api ?? declared?.piApi) ?? runtime.wireProtocol ?? defaultWire,
          requestPath: expected ? expected.requestPath : runtime.requestPath,
        },
      );
      const id = matches ? presetId : null;
      index.set(agent + '\0' + model.id, id);
      if (!index.has(model.id)) index.set(model.id, id);
      else if (index.get(model.id) !== id) index.set(model.id, null);
    }
  }
  providers.set(provider, index);
  return index;
}

export function isOfficialDeepSeekDirectTarget(
  provider: Provider | undefined,
  agent: AgentKind,
  modelId: string,
): boolean {
  if (!provider || provider.id === 'xd' || provider.source !== 'user' || provider.auth.method !== 'apiKey') {
    return false;
  }
  return verifiedPresets(provider).get(agent + '\0' + modelId) === 'deepseek';
}

const tariffProviders = new WeakMap<ModelRegistry, Set<string>>();

function candidateCatalogIds(
  provider: Provider | undefined,
  providerId: string,
  modelId: string,
  registry: ModelRegistry | null | undefined,
  agent?: AgentKind,
): string[] {
  if (!registry || providerId === 'xd' || provider?.id === 'xd') return [];
  let channels = tariffProviders.get(registry);
  if (!channels) {
    channels = new Set(registry.models.flatMap(entry => entry.routes.map(route => route.providerId)));
    tariffProviders.set(registry, channels);
  }
  const ids: string[] = [];
  const add = (id: string | undefined): void => {
    if (!id || id === 'xd' || !channels.has(id) || ids.includes(id)) return;
    ids.push(id);
  };
  const baseCatalogId = provider ? providerCatalogId(provider) : providerId;
  if (provider?.source === 'user' && provider.auth.method === 'apiKey') {
    const presetId = verifiedPresets(provider).get(agent ? agent + '\0' + modelId : modelId);
    if (presetId) {
      add(presetId);
      add(DIRECT_API_PRESET_REGISTRY_IDS.get(presetId));
    }
    return ids;
  }
  add(baseCatalogId);
  add(DIRECT_API_PRESET_REGISTRY_IDS.get(baseCatalogId));
  return ids;
}

export function providerRegistryTariffEndedAt(
  provider: Provider | undefined,
  providerId: string,
  modelId: string,
  registry: ModelRegistry | null | undefined,
  at?: string | Date,
  agent?: AgentKind,
): boolean {
  if (!registry) return false;
  const day = calendarDate(at);
  const registryAgent = agent === 'pi' ? undefined : agent;
  for (const catalogId of candidateCatalogIds(provider, providerId, modelId, registry, agent)) {
    for (const candidateModelId of candidateRegistryModelIds(catalogId, modelId)) {
      const matched = findModelRegistryRoute(registry, catalogId, candidateModelId, registryAgent);
      if (!matched) continue;
      const prices = matched.route.referencePrices
        ?? (matched.route.referencePriceGroup && matched.entry.modelRef
          ? findBaseModel(registry, matched.entry.modelRef)?.referencePriceGroups?.find(
            group => group.id === matched.route.referencePriceGroup,
          )?.prices
          : undefined);
      if (prices?.some(
        price => price.variant === 'standard' && price.effectiveUntil !== undefined && day >= price.effectiveUntil,
      )) {
        return true;
      }
    }
  }
  return false;
}

export const accountReferencePriceQuote: typeof providerReferencePriceQuote = (
  providerId, modelId, registry, options,
) => {
  const provider = getActiveCatalog().providers.find(candidate => candidate.id === providerId);
  for (const catalogId of candidateCatalogIds(provider, providerId, modelId, registry, options?.agent)) {
    for (const candidateModelId of candidateRegistryModelIds(catalogId, modelId)) {
      const quote = providerReferencePriceQuote(catalogId, candidateModelId, registry, options);
      if (quote) {
        return catalogId !== providerId || candidateModelId !== modelId
          ? { ...quote, providerId, modelId }
          : quote;
      }
    }
  }
  return undefined;
};

function findCaseInsensitiveBaseModel(registry: ModelRegistry, identity: string) {
  const exact = findBaseModel(registry, identity);
  if (exact) return exact;
  const lowered = identity.toLowerCase();
  const matches =
    registry.baseModels?.filter(
      (item) =>
        item.id.toLowerCase() === lowered ||
        item.aliases.some((alias) => alias.toLowerCase() === lowered),
    ) ?? [];
  return matches.length === 1 ? matches[0] : undefined;
}

function subscriptionPlanBaseModelPriceQuote(
  provider: Provider,
  modelId: string,
  registry: ModelRegistry | null | undefined,
  agent: AgentKind,
  at?: string | Date,
  resolvedPlan?: ResolvedSubscriptionPlanPreset | null,
): ModelPriceQuote | undefined {
  if (!registry) return undefined;
  let plan: ResolvedSubscriptionPlanPreset | null | undefined = resolvedPlan;
  if (plan === undefined) {
    const model = provider.models[agent]?.find((item) => item.id === modelId);
    if (!model) return undefined;
    plan = resolveSubscriptionPlanPreset(provider, agent, model, getActiveCatalog());
    if (plan === undefined) return undefined;
  }
  const stripped = modelId.replace(/\[1m\]$/, '');
  let baseModelId: string | undefined;
  const matched = plan?.preset
    ? findModelRegistryRoute(registry, plan.preset.id, modelId, undefined)
    : undefined;
  if (matched) {
    baseModelId = matched.entry.modelRef;
  } else {
    baseModelId = findCaseInsensitiveBaseModel(registry, stripped)?.id;
  }
  if (!baseModelId) {
    const apiId = plan?.preset.id === 'zhipu-coding-plan-cn'
      ? 'zhipu-glm-cn'
      : plan?.preset.id === 'zai-coding-plan-global' ? 'zhipu-glm-global' : undefined;
    if (!apiId) return undefined;
    const quote = providerReferencePriceQuote(apiId, stripped, registry, { agent, at });
    return quote ? { ...quote, providerId: provider.id, modelId, source: 'subscription-reference' } : undefined;
  }
  const baseModel = findBaseModel(registry, baseModelId);
  const hasGroup = (groupId: string) =>
    baseModel?.referencePriceGroups?.some((group) => group.id === groupId) ?? false;
  const regionHint = plan?.preset.regionHint;
  const priceGroup =
    regionHint === 'cn'
      ? hasGroup('cn') ? 'cn' : undefined
      : regionHint === 'global'
        ? hasGroup('global') ? 'global' : undefined
        : (() => {
            const preferred = currentLedgerCurrency() === 'CNY' ? 'cn' : 'global';
            if (hasGroup(preferred)) return preferred;
            if (hasGroup('global')) return 'global';
            return undefined;
          })();
  const quote = baseModelReferencePriceQuote(provider.id, modelId, baseModelId, registry, {
    ...(priceGroup ? { priceGroup } : {}),
    at,
  });
  return quote ? { ...quote, source: 'subscription-reference' } : undefined;
}

function hasRegistryTariffStartingAfter(
  provider: Provider,
  modelId: string,
  registry: ModelRegistry | null | undefined,
  at: string | Date | undefined,
  agent: AgentKind,
): boolean {
  if (!registry || at === undefined) return false;
  const day = calendarDate(at);
  const registryAgent = agent === 'pi' ? undefined : agent;
  for (const catalogId of candidateCatalogIds(provider, provider.id, modelId, registry, agent)) {
    for (const candidateModelId of candidateRegistryModelIds(catalogId, modelId)) {
      const matched = findModelRegistryRoute(registry, catalogId, candidateModelId, registryAgent);
      if (!matched) continue;
      const prices = matched.route.referencePrices
        ?? (matched.route.referencePriceGroup && matched.entry.modelRef
          ? findBaseModel(registry, matched.entry.modelRef)?.referencePriceGroups?.find(
            group => group.id === matched.route.referencePriceGroup,
          )?.prices
          : undefined);
      if (prices?.some(price => price.variant === 'standard' && day < price.effectiveFrom)) {
        return true;
      }
    }
  }
  return false;
}

export function accountModelCostQuote(provider: Provider, model: CatalogModel, agent: AgentKind) {
  const routing = provider.routing?.[agent];
  const discovered = model.userModelConfig?.discoveredCost;
  const upstream = model.route?.baseUrl ?? routing?.upstream;
  const modelList = routing?.modelsUrl;
  const allowFreeModel = Boolean(
    discovered?.input === 0 && discovered.output === 0 &&
    !model.userModelConfig?.missingUpstream && upstream &&
    isFreeModelOnOfficialEndpoint(model.id, upstream) &&
    (!modelList || (new URL(upstream).origin === URL.parse(modelList)?.origin &&
      isFreeModelOnOfficialEndpoint(model.id, modelList))),
  );
  return modelCostQuote(provider.id, model, { allowFreeModel });
}

export function blocksStaticModelCostFallback(
  provider: Provider,
  model: CatalogModel,
  registry: ModelRegistry | null | undefined,
  agent: AgentKind,
  at?: string | Date,
  isSubscriptionPlan?: boolean,
): boolean {
  if (provider.access?.kind === 'subscription') return true;
  if (
    isSubscriptionPlan ??
    resolveSubscriptionPlanPreset(provider, agent, model, getActiveCatalog()) !== undefined
  ) {
    return true;
  }
  if (model.userModelConfig?.discoveredCost) return false;
  if (candidateCatalogIds(provider, provider.id, model.id, registry, agent).length === 0) {
    return false;
  }
  return !hasRegistryTariffStartingAfter(provider, model.id, registry, at, agent);
}

export function providerSnapshotReferencePriceQuote(
  provider: Provider,
  modelId: string,
  registry: ModelRegistry | null | undefined,
  options?: Parameters<typeof providerReferencePriceQuote>[3] & {
    model?: CatalogModel;
    subscriptionPlan?: ResolvedSubscriptionPlanPreset | null;
    hasSubscriptionPlan?: boolean;
  },
) {
  const {
    model: providedModel,
    subscriptionPlan: providedSubscriptionPlan,
    hasSubscriptionPlan,
    ...quoteOptions
  } = options ?? {};
  const agent = quoteOptions.agent;
  const model = providedModel ?? (agent ? provider.models[agent]?.find((item) => item.id === modelId) : undefined);
  const subscriptionPlan = hasSubscriptionPlan
    ? providedSubscriptionPlan
    : model !== undefined && agent !== undefined
      ? resolveSubscriptionPlanPreset(provider, agent, model, getActiveCatalog())
      : undefined;
  const isSubscriptionPlan = subscriptionPlan !== undefined;
  for (const catalogId of candidateCatalogIds(provider, provider.id, modelId, registry, agent)) {
    for (const candidateModelId of candidateRegistryModelIds(catalogId, modelId)) {
      const quote = providerReferencePriceQuote(catalogId, candidateModelId, registry, quoteOptions);
      if (quote) {
        const attributed =
          catalogId !== provider.id || candidateModelId !== modelId
            ? { ...quote, providerId: provider.id, modelId }
            : quote;
        return isSubscriptionPlan && attributed.source === 'provider-reference'
          ? { ...attributed, source: 'subscription-reference' as const }
          : attributed;
      }
    }
  }
  if (isSubscriptionPlan && agent) {
    return subscriptionPlanBaseModelPriceQuote(provider, modelId, registry, agent, quoteOptions.at, subscriptionPlan);
  }
  return undefined;
}
