import type { AgentKind, Catalog, Provider } from '@cindy/model-providers';

import {
  getModelPriceQuote,
  modelPricingKey,
  registryPricingCatalog,
  providerReferencePriceQuote as registryQuoteForModel,
  subscriptionDirectPriceQuote,
} from '../../shared/modelPriceQuote.js';
import type { ModelPriceQuote, ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { resolveSubscriptionPlanPreset } from '../../shared/subscriptionPlanRoute.js';
import { getByokPricing } from '../model-access/byokPricing.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import {
  accountModelCostQuote,
  accountReferencePriceQuote as providerReferencePriceQuote,
  blocksStaticModelCostFallback,
  matchesTariffEndpoint,
  providerRegistryTariffEndedAt,
  providerSnapshotReferencePriceQuote,
} from './accountReferencePrice.js';
import {
  applyModelPriceOverrides,
  mergeStoredModelPriceOverride,
  type ModelPriceOverridesSnapshot,
} from './modelPriceOverrideStore.js';

export type { ModelPriceOverridesSnapshot } from './modelPriceOverrideStore.js';
export { readModelPriceOverridesSnapshot } from './modelPriceOverrideStore.js';

export const REFERENCE_MODEL_PRICING_CHANGED_CHANNEL = 'usage:reference-model-pricing-changed';

function historicalAccountPrices(
  provider: Provider, catalog: Catalog, publicPrices: Record<string, ModelPriceQuote> | undefined,
  at: string | Date | undefined,
): Record<string, ModelPriceQuote> {
  const prices: Record<string, ModelPriceQuote> = Object.create(null);
  if (!publicPrices) return prices;
  const preset = catalog.presets?.find(candidate => candidate.id === provider.id);
  if (!preset) return prices;
  const engines = Object.entries(provider.routing);
  const official = engines.flatMap(([engine, routing]) => {
    const agent = engine as AgentKind;
    const runtime = preset.runtimes[agent];
    if (!runtime || routing.disabled) return [];
    const defaultWire = agent === 'pi' ? 'openai-chat' : agent === 'codex' ? 'openai-responses' : 'anthropic-messages';
    const matches = (url: string, wire: typeof runtime.wireProtocol, path: string | undefined) =>
      matchesTariffEndpoint(
        { baseUrl: routing.upstream, wireProtocol: routing.wireProtocol ?? defaultWire, requestPath: routing.requestPath },
        { baseUrl: url, wireProtocol: wire ?? defaultWire, requestPath: path },
      );
    const defaultRoute = matches(runtime.baseUrl, runtime.wireProtocol, runtime.requestPath);
    const nativeModels = defaultRoute ? undefined : new Set(runtime.models
      .filter(model => model.route && matches(model.route.baseUrl, model.route.wireProtocol ?? runtime.wireProtocol, model.route.requestPath))
      .map(model => model.id));
    if (nativeModels?.size === 0) return [];
    return [{ agent, nativeModels, current: new Set(provider.models[agent]?.map(model => model.id)) }];
  });
  if (!official.length) return prices;
  for (const [modelId, publicQuote] of Object.entries(publicPrices)) {
    let quoted = 0;
    for (const { agent, nativeModels, current } of official) {
      if (current.has(modelId) || (nativeModels && !nativeModels.has(modelId))) continue;
      const quote = registryQuoteForModel(provider.id, modelId, catalog.modelRegistry, { agent, at });
      if (quote) {
        prices[modelPricingKey(modelId, agent)] = quote;
        quoted++;
      }
    }
    if (quoted === engines.length) prices[modelId] = publicQuote;
  }
  return prices;
}

export function getReferenceModelPricing(
  options: {
    at?: string | Date;
    overrides?: ModelPriceOverridesSnapshot;
    providers?: Catalog['providers'];
  } = {},
): ModelPricingCatalog {
  const { at } = options;
  const catalog = getActiveCatalog();
  const registry = catalog.modelRegistry;
  const pricing = registryPricingCatalog(registry, at);
  for (const provider of options.providers ?? catalog.providers) {
    if (provider.id === 'xd') continue;
    if (provider.source === 'user') {
      if (provider.auth.method === 'apiKey') {
        const publicPrices = Object.hasOwn(pricing, provider.id) ? pricing[provider.id] : undefined;
        pricing[provider.id] = historicalAccountPrices(provider, catalog, publicPrices, at);
      }
      const nativeOAuth = provider.auth?.method === 'oauth' && Boolean(provider.auth.native);
      for (const [agent, models] of Object.entries(provider.models)) {
        const agentKind = agent as AgentKind;
        for (const model of models ?? []) {
          const subscriptionPlan = resolveSubscriptionPlanPreset(provider, agentKind, model, catalog);
          const registryQuote = providerSnapshotReferencePriceQuote(
            provider,
            model.id,
            registry,
            {
              agent: agentKind,
              at,
              model,
              subscriptionPlan,
              hasSubscriptionPlan: true,
              ...(nativeOAuth ? { officialOnly: true } : {}),
            },
          );
          if (registryQuote) {
            (pricing[provider.id] ??= {})[modelPricingKey(model.id, agentKind)] = registryQuote;
            continue;
          }
          if (
            !registryQuote &&
            (blocksStaticModelCostFallback(
              provider,
              model,
              registry,
              agentKind,
              at,
              subscriptionPlan !== undefined,
            ) ||
              providerRegistryTariffEndedAt(provider, provider.id, model.id, registry, at, agentKind))
          ) {
            continue;
          }
          const localQuote = accountModelCostQuote(provider, model, agentKind);
          if (localQuote) {
            (pricing[provider.id] ??= {})[modelPricingKey(model.id, agentKind)] = localQuote;
          }
        }
      }
      continue;
    }
    if (provider.auth?.method !== 'oauth' || !provider.auth.native) continue;
    for (const [agent, models] of Object.entries(provider.models)) {
      const agentKind = agent as AgentKind;
      for (const model of models ?? []) {
        const quote = providerSnapshotReferencePriceQuote(provider, model.id, registry, {
          agent: agentKind,
          at,
          officialOnly: true,
          model,
        });
        if (quote) (pricing[provider.id] ??= {})[modelPricingKey(model.id, agentKind)] = quote;
      }
    }
  }
  return {
    ...applyModelPriceOverrides(pricing, registry, { at, entries: options.overrides, providers: options.providers }),
    ...getByokPricing(),
  };
}

export function getCodexProviderSubscriptionValuePrice(
  providerId: string,
  modelId: string,
  pricing: ModelPricingCatalog | null | undefined,
  at?: string | Date,
  overrides?: ModelPriceOverridesSnapshot,
  agent: AgentKind = 'codex',
): ModelPriceQuote | undefined {
  if (providerId === 'xd') return undefined;
  const effective = getModelPriceQuote(pricing, providerId, modelId, agent);
  if (effective?.source === 'user-override') {
    return (
      mergeStoredModelPriceOverride(
        { providerId, agent, modelId: effective.modelId },
        providerReferencePriceQuote(
          providerId,
          effective.modelId,
          getActiveCatalog().modelRegistry,
          { agent, at, officialOnly: true },
        ),
        overrides,
      ) ?? effective
    );
  }
  const reference = providerReferencePriceQuote(
    providerId,
    modelId,
    getActiveCatalog().modelRegistry,
    { agent, at, officialOnly: true },
  );
  return reference ?? ((getActiveCatalog().modelRegistry?.schemaVersion ?? 0) < 5 && at === undefined ? effective : undefined);
}

export function getCodexSubscriptionValuePrice(
  modelId: string,
  pricing: ModelPricingCatalog | null | undefined,
  at?: string | Date,
  overrides?: ModelPriceOverridesSnapshot,
): ModelPriceQuote | undefined {
  return getCodexProviderSubscriptionValuePrice('openai', modelId, pricing, at, overrides);
}

export function getClaudeSubscriptionValuePrice(
  modelId: string,
  pricing: ModelPricingCatalog | null | undefined,
  at?: string | Date,
  overrides?: ModelPriceOverridesSnapshot,
): ModelPriceQuote | undefined {
  return getCodexProviderSubscriptionValuePrice(
    'anthropic', modelId, pricing, at, overrides, 'claude-code',
  );
}

export function getSubscriptionDirectValuePrice(
  modelId: string,
  agent?: AgentKind,
  pricing?: ModelPricingCatalog | null,
  at?: string | Date,
  overrides?: ModelPriceOverridesSnapshot,
): ModelPriceQuote | undefined {
  const registry = getActiveCatalog().modelRegistry;
  const fallback = subscriptionDirectPriceQuote(modelId, registry, agent, at);
  const routingQuote = fallback ?? subscriptionDirectPriceQuote(modelId, registry, agent);
  if (!routingQuote || routingQuote.providerId === 'xd') return undefined;
  const effective = getModelPriceQuote(pricing, routingQuote.providerId, modelId, agent);
  const quote =
    effective?.source === 'user-override'
      ? agent === undefined
        ? effective
        : (mergeStoredModelPriceOverride(
            { providerId: effective.providerId, agent, modelId: effective.modelId },
            providerReferencePriceQuote(effective.providerId, effective.modelId, registry, {
              agent,
              at,
              officialOnly: true,
            }),
            overrides,
          ) ?? effective)
      : fallback;
  if (!quote) return undefined;
  return {
    ...quote,
    modelId,
    source: quote.source === 'provider-reference' ? 'subscription-reference' : quote.source,
  };
}
