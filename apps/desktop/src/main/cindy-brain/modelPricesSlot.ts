import { modelPriceQuoteCandidates, providerReferencePriceQuote } from '../../shared/modelPriceQuote.js';
import type { ModelPriceQuote } from '../../shared/regionalMoney.js';
import type { ModelRegistry, Provider } from '@cindy/model-providers';
import { pluginComposerProviderId } from '../../shared/pluginComposerState.js';
import { mergeStoredModelPriceOverride, modelPriceOverrideReference, type ModelPriceOverridesSnapshot } from '../usage/modelPriceOverrideStore.js';
import {
  GHOST_MODEL_PRICES_MAX_LOOKUPS,
  GHOST_MODEL_PRICES_SOURCE,
  normalizeGhostModelPriceModels,
  type GhostModelPriceEntry,
  type GhostModelPriceQuote,
  type GhostModelPricesSnapshot,
} from '@cindy/plugin-protocol';

export const MODEL_PRICES_SERVER = 'model-prices';
export type PluginModelPriceQuote = GhostModelPriceQuote;
export type PluginModelPriceEntry = GhostModelPriceEntry;
export type PluginModelPricesSnapshot = GhostModelPricesSnapshot;

export interface PluginModelPriceOverrideSource {
  read(): ModelPriceOverridesSnapshot;
  displayProvider(providerId: string): Provider | undefined;
}

const ENGINE_AGENTS = ['claude-code', 'codex'] as const;
type EngineAgent = (typeof ENGINE_AGENTS)[number];
const PI_AGENT = 'pi';

function priceSignatureOfProjection(quote: PluginModelPriceQuote): string {
  return [
    quote.currency,
    quote.inputPerMtok ?? '',
    quote.outputPerMtok ?? '',
    quote.cacheReadPerMtok ?? '',
    quote.cacheCreatePerMtok ?? '',
    quote.cacheCreate1hPerMtok ?? '',
    quote.approximate ? 'approx' : 'exact',
    JSON.stringify(quote.inputTokenPriceBands),
    JSON.stringify(quote.priority),
  ].join('|');
}

function projectQuote(
  providerId: string,
  modelId: string,
  agents: string[],
  quote: ModelPriceQuote,
): PluginModelPriceQuote {
  const numberOrNull = (value: number | undefined | null) =>
    typeof value === 'number' ? value : null;
  const bandsOrNull = (
    bands: ModelPriceQuote['inputTokenPriceBands'],
  ): PluginModelPriceQuote['inputTokenPriceBands'] => {
    if (!Array.isArray(bands) || bands.length === 0) return null;
    return bands.map((band) => ({
      minInputTokens: band.minInputTokens,
      maxInputTokens: numberOrNull(band.maxInputTokens),
      inputPerMtok: numberOrNull(band.inputPerMtok),
      outputPerMtok: numberOrNull(band.outputPerMtok),
      cacheReadPerMtok: numberOrNull(band.cacheReadPerMtok),
      cacheCreatePerMtok: numberOrNull(band.cacheCreatePerMtok),
      cacheCreate1hPerMtok: numberOrNull(band.cacheCreate1hPerMtok),
    }));
  };
  const priority = quote.priority
    ? {
        inputPerMtok: numberOrNull(quote.priority.inputPerMtok),
        outputPerMtok: numberOrNull(quote.priority.outputPerMtok),
        cacheReadPerMtok: numberOrNull(quote.priority.cacheReadPerMtok),
        cacheCreatePerMtok: numberOrNull(quote.priority.cacheCreatePerMtok),
        cacheCreate1hPerMtok: numberOrNull(quote.priority.cacheCreate1hPerMtok),
        inputTokenPriceBands: bandsOrNull(quote.priority.inputTokenPriceBands),
      }
    : null;
  return {
    providerId,
    modelId,
    agents,
    currency: quote.currency,
    source: quote.source === 'user-override' ? 'user-override' : 'provider-reference',
    approximate: quote.approximate !== false,
    inputPerMtok: numberOrNull(quote.inputPerMtok),
    outputPerMtok: numberOrNull(quote.outputPerMtok),
    cacheReadPerMtok: numberOrNull(quote.cacheReadPerMtok),
    cacheCreatePerMtok: numberOrNull(quote.cacheCreatePerMtok),
    cacheCreate1hPerMtok: numberOrNull(quote.cacheCreate1hPerMtok),
    inputTokenPriceBands: bandsOrNull(quote.inputTokenPriceBands),
    priority,
  };
}

interface QuoteIndex {
  byModel: Map<string, PluginModelPriceQuote[]>;
  routeModelIds: Map<string, string[]>;
  knownProviders: Set<string>;
  unpricedModelIds: Map<string, Set<string>>;
}

function collectQuotes(
  registry: ModelRegistry | null | undefined,
  at: string,
): QuoteIndex {
  const index: QuoteIndex = { byModel: new Map(), routeModelIds: new Map(), knownProviders: new Set(), unpricedModelIds: new Map() };
  if (!registry) return index;
  for (const entry of registry.models ?? []) {
    for (const route of entry.routes ?? []) {
      const providerId = route.providerId;
      const modelId = route.modelId;
      if (!providerId || !modelId) continue;
      index.knownProviders.add(providerId);
      if (providerId === 'xd') {
        const unpriced = index.unpricedModelIds.get(providerId) ?? new Set<string>();
        unpriced.add(modelId.toLowerCase());
        index.unpricedModelIds.set(providerId, unpriced);
        continue;
      }
      const engineAgents: EngineAgent[] = [];
      for (const agent of route.agents ?? []) {
        if ((ENGINE_AGENTS as readonly string[]).includes(agent)) {
          engineAgents.push(agent as EngineAgent);
        }
      }
      const resolutions: Array<{ agent: EngineAgent | undefined; label: string }> = [
        ...engineAgents.map((agent) => ({ agent, label: agent as string })),
        { agent: undefined, label: PI_AGENT },
      ];
      const grouped = new Map<string, { quote: PluginModelPriceQuote; agents: Set<string> }>();
      for (const resolution of resolutions) {
        const quote = providerReferencePriceQuote(providerId, modelId, registry, {
          at,
          ...(resolution.agent ? { agent: resolution.agent } : {}),
        });
        if (!quote) {
          const unpriced = index.unpricedModelIds.get(providerId) ?? new Set<string>();
          unpriced.add(modelId.toLowerCase());
          index.unpricedModelIds.set(providerId, unpriced);
          continue;
        }
        const projected = projectQuote(providerId, modelId, [], quote);
        const key = priceSignatureOfProjection(projected);
        const hit = grouped.get(key);
        if (hit) hit.agents.add(resolution.label);
        else grouped.set(key, { quote: projected, agents: new Set([resolution.label]) });
      }
      const declared = index.routeModelIds.get(providerId) ?? [];
      if (!declared.includes(modelId)) declared.push(modelId);
      index.routeModelIds.set(providerId, declared);
      const bucketKey = modelId.toLowerCase();
      const bucket = index.byModel.get(bucketKey) ?? [];
      for (const { quote, agents } of grouped.values()) {
        const existing = bucket.find(
          (candidate) =>
            candidate.providerId === providerId &&
            priceSignatureOfProjection(candidate) === priceSignatureOfProjection(quote),
        );
        if (existing) {
          const merged = new Set([...existing.agents, ...agents]);
          existing.agents = [...merged].sort();
        } else {
          bucket.push({ ...quote, agents: [...agents].sort() });
        }
      }
      index.byModel.set(bucketKey, bucket);
    }
  }
  return index;
}

function sortQuotes(quotes: PluginModelPriceQuote[]): PluginModelPriceQuote[] {
  return [...quotes].sort(
    (a, b) => a.providerId.localeCompare(b.providerId) || a.agents.join(',').localeCompare(b.agents.join(',')),
  );
}

export function resolvePluginModelPrices(
  models: unknown,
  registry: ModelRegistry | null | undefined,
  at: string,
  overrideSource?: PluginModelPriceOverrideSource,
): { ok: true; snapshot: PluginModelPricesSnapshot } | { ok: false; error: string } {
  if (models === undefined || models === null) models = [];
  if (!Array.isArray(models)) return { ok: false, error: 'models_must_be_array' };
  if (!registry) return { ok: false, error: 'pricing_directory_unavailable' };
  const names = normalizeGhostModelPriceModels(models);
  const index = collectQuotes(registry, at);
  const overrides = overrideSource?.read();
  const overrideRecords = Object.values(overrides ?? {}).filter(
    record => record.providerId !== 'xd' && pluginComposerProviderId(record.providerId) !== undefined,
  );
  const overrideProviders = new Set(overrideRecords.map(record => record.providerId.toLowerCase()));
  const projectedOverrides = new Map<(typeof overrideRecords)[number], PluginModelPriceQuote | undefined>();
  const entries = names.map<PluginModelPriceEntry>((name) => {
    const separator = name.indexOf('/');
    const providerHint = separator > 0 ? name.slice(0, separator) : '';
    const bare = separator > 0 ? name.slice(separator + 1) : '';
    const keys = bare ? [name, bare] : [name];
    const hint = providerHint.toLowerCase();
    const hintedProviders = [...index.knownProviders].filter(
      (providerId) => providerId.toLowerCase() === hint,
    );
    const providers =
      hintedProviders.length > 0 ? hintedProviders : [...index.routeModelIds.keys()];
    const restrict = hintedProviders.length > 0;
    let hits: PluginModelPriceQuote[] = [];
    const seen = new Set<string>();
    const dedupe = (quotes: PluginModelPriceQuote[]) =>
      quotes.filter((quote) => {
        const signature =
          quote.providerId.toLowerCase() + '\u0000' + priceSignatureOfProjection(quote);
        if (seen.has(signature)) return false;
        seen.add(signature);
        return true;
      });
    const exactMatched = new Set<string>();
    for (const key of keys) {
      for (const providerId of providers) {
        if (key !== keys[0] && exactMatched.has(providerId)) continue;
        const candidates = modelPriceQuoteCandidates(providerId, key, index.routeModelIds.get(providerId));
        for (const candidate of candidates) {
          const found = (index.byModel.get(candidate.toLowerCase()) ?? [])
            .filter((quote) => quote.providerId === providerId);
          const fresh = dedupe(found);
          if (
            key === keys[0] &&
            (index.unpricedModelIds.get(providerId)?.has(candidate.toLowerCase()) ?? false)
          ) {
            exactMatched.add(providerId);
          }
          if (fresh.length === 0) continue;
          if (key === keys[0]) exactMatched.add(providerId);
          hits = restrict ? fresh : [...hits, ...fresh];
          break;
        }
      }
      if (hits.length > 0 && restrict) break;
    }
    const quotes = sortQuotes(hits);
    if (!overrideRecords.length) return { model: name, quotes };
    const overrideHint = restrict || overrideProviders.has(hint) ? hint : undefined;
    const aliases = new Set(hits.map(quote => JSON.stringify([quote.providerId.toLowerCase(), quote.modelId.toLowerCase()])));
    const matches = new Map<string, { rank: number; record: (typeof overrideRecords)[number] }>();
    for (const record of overrideRecords) {
      const provider = record.providerId.toLowerCase();
      if (overrideHint && provider !== overrideHint) continue;
      const model = record.modelId.toLowerCase();
      const rank = model === name ? 0 : provider === hint && model === bare ? 1
        : aliases.has(JSON.stringify([provider, model])) ? 2 : undefined;
      if (rank === undefined) continue;
      const key = JSON.stringify([provider, record.agent]);
      if (rank < (matches.get(key)?.rank ?? Infinity)) matches.set(key, { rank, record });
    }
    const localQuotes: PluginModelPriceQuote[] = [];
    for (const { record } of matches.values()) {
      if (!projectedOverrides.has(record)) {
        const reference = modelPriceOverrideReference(record, registry, overrideSource?.displayProvider(record.providerId), at);
        const quote = mergeStoredModelPriceOverride(record, reference, overrides);
        projectedOverrides.set(record, quote && projectQuote(record.providerId, record.modelId, [record.agent], quote));
      }
      const quote = projectedOverrides.get(record);
      if (quote) localQuotes.push(quote);
    }
    return { model: name, quotes: [...quotes, ...sortQuotes(localQuotes)] };
  });
  return { ok: true, snapshot: { ok: true, at, source: GHOST_MODEL_PRICES_SOURCE, quotes: entries,
    ...(overrides && { capabilities: { userOverrides: true } }),
  } };
}
