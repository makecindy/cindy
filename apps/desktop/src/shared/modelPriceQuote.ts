import {
  findBaseModel,
  resolveBaseModelReferencePrice,
  resolveModelReferencePrice,
  type AgentKind,
  type CatalogModel,
  type ModelReferencePrice,
  type ModelRegistry,
} from '@cindy/model-providers';

import type { ModelAccessGatewayModel } from './modelAccess.js';
import {
  type ModelPriceQuote,
  type ModelPricingCatalog,
  type MoneyCurrency,
  type RegionalMoney,
} from './regionalMoney.js';
import {
  CHATGPT_MODEL_PREFIX,
  exclusiveXaiCatalogModelId,
  XAI_MODEL_PREFIX,
} from './subscriptionModels.js';

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function perMtok(value: unknown): number | undefined {
  return isNonNegativeFinite(value) ? value * 1_000_000 : undefined;
}

function normalizedCostDiscount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1
    ? value
    : undefined;
}

export function effectiveGatewayModelCost(model: Pick<ModelAccessGatewayModel,
  'inputCostPerToken' | 'outputCostPerToken' | 'cacheReadInputTokenCost' |
  'cacheCreationInputTokenCost' | 'costDiscount'>): CatalogModel['cost'] | undefined {
  const input = model.inputCostPerToken;
  const output = model.outputCostPerToken;
  if (
    typeof input !== 'number' ||
    !Number.isFinite(input) ||
    input < 0 ||
    typeof output !== 'number' ||
    !Number.isFinite(output) ||
    output < 0
  ) {
    return undefined;
  }
  const discount = normalizedCostDiscount(model.costDiscount) ?? 0;
  const multiplier = 1 - discount;
  const cacheRead = perMtok(model.cacheReadInputTokenCost);
  const cacheWrite = perMtok(model.cacheCreationInputTokenCost);
  return {
    input: input * 1_000_000 * multiplier,
    output: output * 1_000_000 * multiplier,
    ...(cacheRead !== undefined ? { cacheRead: cacheRead * multiplier } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite: cacheWrite * multiplier } : {}),
  };
}

function gatewayInputTokenPriceBands(
  model: ModelAccessGatewayModel,
  includeThresholdBaseline = false,
): ModelPriceQuote['inputTokenPriceBands'] {
  const explicit = model.tieredPricing
    ?.map((tier) => {
      const inputPerMtok = perMtok(tier.inputCostPerToken);
      const outputPerMtok = perMtok(tier.outputCostPerToken);
      const cacheReadPerMtok = perMtok(tier.cacheReadInputTokenCost);
      const cacheCreatePerMtok = perMtok(tier.cacheCreationInputTokenCost);
      if (
        inputPerMtok === undefined &&
        outputPerMtok === undefined &&
        cacheReadPerMtok === undefined &&
        cacheCreatePerMtok === undefined
      ) {
        return null;
      }
      return {
        minInputTokens: tier.range[0],
        maxInputTokens: tier.range[1],
        ...(inputPerMtok !== undefined ? { inputPerMtok } : {}),
        ...(outputPerMtok !== undefined ? { outputPerMtok } : {}),
        ...(cacheReadPerMtok !== undefined ? { cacheReadPerMtok } : {}),
        ...(cacheCreatePerMtok !== undefined ? { cacheCreatePerMtok } : {}),
      };
    })
    .filter((tier): tier is NonNullable<typeof tier> => tier !== null);
  if (explicit?.length) return explicit;

  const thresholdBands = [
    {
      minInputTokens: 200_001,
      inputPerMtok: perMtok(model.inputCostPerTokenAbove200kTokens),
      outputPerMtok: perMtok(model.outputCostPerTokenAbove200kTokens),
      cacheReadPerMtok: perMtok(model.cacheReadInputTokenCostAbove200kTokens),
    },
    {
      minInputTokens: 272_001,
      inputPerMtok: perMtok(model.inputCostPerTokenAbove272kTokens),
      outputPerMtok: perMtok(model.outputCostPerTokenAbove272kTokens),
      cacheReadPerMtok: perMtok(model.cacheReadInputTokenCostAbove272kTokens),
    },
  ].filter(
    (tier) =>
      tier.inputPerMtok !== undefined ||
      tier.outputPerMtok !== undefined ||
      tier.cacheReadPerMtok !== undefined,
  );
  if (thresholdBands.length === 0) return undefined;
  return includeThresholdBaseline ? [{
    minInputTokens: 0,
    maxInputTokens: thresholdBands[0].minInputTokens,
    inputPerMtok: perMtok(model.inputCostPerToken),
    outputPerMtok: perMtok(model.outputCostPerToken),
    cacheReadPerMtok: perMtok(model.cacheReadInputTokenCost),
    cacheCreatePerMtok: perMtok(model.cacheCreationInputTokenCost),
  }, ...thresholdBands] : thresholdBands;
}

function gatewayPriorityInputTokenPriceBands(
  model: ModelAccessGatewayModel,
  includeThresholdBaseline = false,
): ModelPriceQuote['inputTokenPriceBands'] {
  const thresholdBands = [
    {
      minInputTokens: 200_001,
      inputPerMtok: perMtok(model.inputCostPerTokenAbove200kTokensPriority),
      outputPerMtok: perMtok(model.outputCostPerTokenAbove200kTokensPriority),
      cacheReadPerMtok: perMtok(model.cacheReadInputTokenCostAbove200kTokensPriority),
    },
    {
      minInputTokens: 272_001,
      inputPerMtok: perMtok(model.inputCostPerTokenAbove272kTokensPriority),
      outputPerMtok: perMtok(model.outputCostPerTokenAbove272kTokensPriority),
      cacheReadPerMtok: perMtok(model.cacheReadInputTokenCostAbove272kTokensPriority),
    },
  ].filter(
    (tier) =>
      tier.inputPerMtok !== undefined ||
      tier.outputPerMtok !== undefined ||
      tier.cacheReadPerMtok !== undefined,
  );
  if (thresholdBands.length === 0) return undefined;
  return includeThresholdBaseline ? [{
    minInputTokens: 0,
    maxInputTokens: thresholdBands[0].minInputTokens,
    inputPerMtok: perMtok(model.inputCostPerTokenPriority),
    outputPerMtok: perMtok(model.outputCostPerTokenPriority),
    cacheReadPerMtok: perMtok(model.cacheReadInputTokenCostPriority),
  }, ...thresholdBands] : thresholdBands;
}

export function isPricedGatewayModel(model: ModelAccessGatewayModel): boolean {
  return gatewayModelPriceQuote(model, 'USD') !== undefined;
}

export function gatewayModelPriceQuote(
  model: ModelAccessGatewayModel,
  fallbackCurrency: MoneyCurrency,
  fallbackIsInferred = false,
  options: { allowFreeModel?: boolean; includeThresholdBaseline?: boolean } = {},
): ModelPriceQuote | undefined {
  const modelId = model.id.trim();
  const inputPerMtok = perMtok(model.inputCostPerToken);
  const outputPerMtok = perMtok(model.outputCostPerToken);
  if (!modelId || inputPerMtok === undefined || outputPerMtok === undefined) {
    return undefined;
  }
  const cacheReadPerMtok = perMtok(model.cacheReadInputTokenCost);
  const cacheCreatePerMtok = perMtok(model.cacheCreationInputTokenCost);
  const priorityInputPerMtok = perMtok(model.inputCostPerTokenPriority);
  const priorityOutputPerMtok = perMtok(model.outputCostPerTokenPriority);
  const priorityCacheReadPerMtok = perMtok(model.cacheReadInputTokenCostPriority);
  const priorityInputTokenPriceBands = gatewayPriorityInputTokenPriceBands(model, options.includeThresholdBaseline);
  if (
    !options.allowFreeModel &&
    inputPerMtok === 0 &&
    outputPerMtok === 0 &&
    (cacheReadPerMtok === undefined || cacheReadPerMtok === 0) &&
    (cacheCreatePerMtok === undefined || cacheCreatePerMtok === 0)
  ) {
    return undefined;
  }
  const costDiscount = normalizedCostDiscount(model.costDiscount);
  const inputTokenPriceBands = gatewayInputTokenPriceBands(model, options.includeThresholdBaseline);
  const declaredCurrency = model.currency;
  return {
    providerId: 'xd',
    modelId,
    currency: declaredCurrency ?? fallbackCurrency,
    source: 'gateway',
    approximate: false,
    inputPerMtok,
    outputPerMtok,
    ...(cacheReadPerMtok !== undefined ? { cacheReadPerMtok } : {}),
    ...(cacheCreatePerMtok !== undefined ? { cacheCreatePerMtok } : {}),
    ...(priorityInputPerMtok !== undefined ||
    priorityOutputPerMtok !== undefined ||
    priorityCacheReadPerMtok !== undefined ||
    priorityInputTokenPriceBands
      ? {
          priority: {
            ...(priorityInputPerMtok !== undefined ? { inputPerMtok: priorityInputPerMtok } : {}),
            ...(priorityOutputPerMtok !== undefined
              ? { outputPerMtok: priorityOutputPerMtok }
              : {}),
            ...(priorityCacheReadPerMtok !== undefined
              ? { cacheReadPerMtok: priorityCacheReadPerMtok }
              : {}),
            ...(priorityInputTokenPriceBands
              ? { inputTokenPriceBands: priorityInputTokenPriceBands }
              : {}),
          },
        }
      : {}),
    ...(inputTokenPriceBands ? { inputTokenPriceBands } : {}),
    ...(costDiscount !== undefined ? { costDiscount } : {}),
    ...(!declaredCurrency && fallbackIsInferred ? { currencyInferred: true } : {}),
  };
}

export function gatewayPricingCatalog(
  models: readonly ModelAccessGatewayModel[],
  ledgerCurrency: MoneyCurrency,
): ModelPricingCatalog {
  const declared = new Set(
    models
      .map((model) => model.currency)
      .filter((currency): currency is MoneyCurrency => currency === 'CNY' || currency === 'USD'),
  );
  if (declared.size > 1) return {};
  const declaredCurrency = declared.values().next().value;
  const fallbackCurrency = declaredCurrency ?? ledgerCurrency;
  const xd: Record<string, ModelPriceQuote> = {};
  for (const model of models) {
    const quote = gatewayModelPriceQuote(model, fallbackCurrency, declaredCurrency === undefined);
    if (quote) xd[quote.modelId] = quote;
  }
  return Object.keys(xd).length > 0 ? { xd } : {};
}

function referenceQuote(
  providerId: string,
  modelId: string,
  price: {
    currency: MoneyCurrency;
    inputPerMtok: number;
    outputPerMtok: number;
    cacheReadPerMtok?: number;
    cacheCreatePerMtok?: number;
    cacheCreate1hPerMtok?: number;
    inputTokenPriceBands?: ModelPriceQuote['inputTokenPriceBands'];
  },
): ModelPriceQuote {
  return {
    providerId,
    modelId,
    source: 'provider-reference',
    approximate: true,
    ...price,
  };
}

function referencePriceCalendarDate(value: string | Date | undefined): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
    return value.slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

interface ReferencePriceOptions {
  officialOnly?: boolean;
  agent?: AgentKind;
  inputTokens?: number;
  at?: string | Date;
  variant?: 'standard' | 'priority' | 'batch' | 'fast';
}

function isExplicitFreeModelId(modelId: string): boolean {
  return /(?:^|\/)free$/i.test(modelId) || /[:\-]free$/i.test(modelId);
}

function isZeroModelCost(cost: NonNullable<CatalogModel['cost']>): boolean {
  return (
    cost.input === 0 &&
    cost.output === 0 &&
    (cost.cacheRead === undefined || cost.cacheRead === 0) &&
    (cost.cacheWrite === undefined || cost.cacheWrite === 0) &&
    (cost.tiers === undefined ||
      cost.tiers.every(
        tier =>
          (tier.input === undefined || tier.input === 0) &&
          (tier.output === undefined || tier.output === 0) &&
          (tier.cacheRead === undefined || tier.cacheRead === 0) &&
          (tier.cacheWrite === undefined || tier.cacheWrite === 0),
      ))
  );
}

export function modelCostQuote(
  providerId: string,
  model: Pick<CatalogModel, 'id' | 'cost'>,
  options: { allowFreeModel?: boolean } = {},
): ModelPriceQuote | undefined {
  const cost = model.cost;
  if (cost?.input === undefined || cost.output === undefined) return undefined;
  if (![cost.input, cost.output].every(value => Number.isFinite(value) && value >= 0)) return undefined;
  if (!options.allowFreeModel && isZeroModelCost(cost) && !isExplicitFreeModelId(model.id)) {
    return undefined;
  }
  const tiers = (cost.tiers ?? [])
    .filter(tier => Number.isFinite(tier.inputTokensAbove) && tier.inputTokensAbove >= 0)
    .sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
  const inputTokenPriceBands = tiers.length > 0
    ? [
        {
          minInputTokens: 0,
          maxInputTokens: tiers[0]!.inputTokensAbove + 1,
          inputPerMtok: cost.input,
          outputPerMtok: cost.output,
          ...(cost.cacheRead !== undefined ? { cacheReadPerMtok: cost.cacheRead } : {}),
          ...(cost.cacheWrite !== undefined ? { cacheCreatePerMtok: cost.cacheWrite } : {}),
        },
        ...tiers.map((tier, index) => ({
          minInputTokens: tier.inputTokensAbove + 1,
          ...(tiers[index + 1] ? { maxInputTokens: tiers[index + 1]!.inputTokensAbove + 1 } : {}),
          inputPerMtok: tier.input ?? cost.input,
          outputPerMtok: tier.output ?? cost.output,
          ...(tier.cacheRead !== undefined || cost.cacheRead !== undefined
            ? { cacheReadPerMtok: tier.cacheRead ?? cost.cacheRead }
            : {}),
          ...(tier.cacheWrite !== undefined || cost.cacheWrite !== undefined
            ? { cacheCreatePerMtok: tier.cacheWrite ?? cost.cacheWrite }
            : {}),
        })),
      ]
    : undefined;
  return {
    providerId,
    modelId: model.id,
    currency: 'USD',
    source: 'provider-reference',
    approximate: true,
    inputPerMtok: cost.input,
    outputPerMtok: cost.output,
    ...(cost.cacheRead !== undefined ? { cacheReadPerMtok: cost.cacheRead } : {}),
    ...(cost.cacheWrite !== undefined ? { cacheCreatePerMtok: cost.cacheWrite } : {}),
    ...(inputTokenPriceBands ? { inputTokenPriceBands } : {}),
  };
}

function quoteFromResolvedReferencePrice(
  providerId: string,
  modelId: string,
  resolved: { price: ModelReferencePrice; prices: readonly ModelReferencePrice[] },
  options: { at?: string | Date; variant?: 'standard' | 'priority' | 'batch' | 'fast' } = {},
): ModelPriceQuote {
  const day = referencePriceCalendarDate(options.at);
  const variant = options.variant ?? 'standard';
  const inputTokenPriceBands = resolved.prices
    .filter(
      (price) =>
        price.variant === variant &&
        price.currency === resolved.price.currency &&
        day >= price.effectiveFrom &&
        (price.effectiveUntil === undefined || day < price.effectiveUntil),
    )
    .map((price) => ({
      minInputTokens: price.minInputTokens ?? 0,
      ...(price.maxInputTokens !== undefined
        ? { maxInputTokens: price.maxInputTokens }
        : {}),
      inputPerMtok: price.inputPerMtok,
      outputPerMtok: price.outputPerMtok,
      ...(price.cacheReadPerMtok !== undefined
        ? { cacheReadPerMtok: price.cacheReadPerMtok }
        : {}),
      ...(price.cacheWritePerMtok !== undefined
        ? { cacheCreatePerMtok: price.cacheWritePerMtok }
        : {}),
      ...(price.cacheWrite1hPerMtok !== undefined
        ? { cacheCreate1hPerMtok: price.cacheWrite1hPerMtok }
        : {}),
    }))
    .sort((a, b) => a.minInputTokens - b.minInputTokens);
  return referenceQuote(providerId, modelId, {
    currency: resolved.price.currency,
    inputPerMtok: resolved.price.inputPerMtok,
    outputPerMtok: resolved.price.outputPerMtok,
    ...(resolved.price.cacheReadPerMtok !== undefined
      ? { cacheReadPerMtok: resolved.price.cacheReadPerMtok }
      : {}),
    ...(resolved.price.cacheWritePerMtok !== undefined
      ? { cacheCreatePerMtok: resolved.price.cacheWritePerMtok }
      : {}),
    ...(resolved.price.cacheWrite1hPerMtok !== undefined
      ? { cacheCreate1hPerMtok: resolved.price.cacheWrite1hPerMtok }
      : {}),
    ...(inputTokenPriceBands.length > 0
      ? { inputTokenPriceBands }
      : {}),
  });
}

function attachPriorityQuote(
  quote: ModelPriceQuote | undefined,
  resolveVariant: (variant: 'fast' | 'priority') => ModelPriceQuote | undefined,
): ModelPriceQuote | undefined {
  if (!quote) return undefined;
  const fast = resolveVariant('fast') ?? resolveVariant('priority');
  if (!fast || fast.currency !== quote.currency) return quote;
  const {
    inputPerMtok, outputPerMtok, cacheReadPerMtok, cacheCreatePerMtok, cacheCreate1hPerMtok,
    inputTokenPriceBands,
  } = fast;
  return {
    ...quote,
    priority: {
      inputPerMtok, outputPerMtok, cacheReadPerMtok, cacheCreatePerMtok, cacheCreate1hPerMtok,
      inputTokenPriceBands,
    },
  };
}

export function baseModelReferencePriceQuote(
  providerId: string,
  modelId: string,
  baseModelId: string,
  registry: ModelRegistry | null | undefined,
  options: { priceGroup?: string; currency?: MoneyCurrency; at?: string | Date; variant?: 'standard' | 'priority' | 'batch' | 'fast' } = {},
): ModelPriceQuote | undefined {
  const resolveVariant = (variant: 'standard' | 'priority' | 'batch' | 'fast') => {
    const resolved = resolveBaseModelReferencePrice(registry, baseModelId, { ...options, variant });
    return resolved
      ? quoteFromResolvedReferencePrice(providerId, modelId, resolved, { at: options.at, variant })
      : undefined;
  };
  const variant = options.variant ?? 'standard';
  const quote = resolveVariant(variant);
  if (!quote || variant !== 'standard') return quote;
  return attachPriorityQuote(quote, resolveVariant);
}

export function providerReferencePriceQuote(
  providerId: string,
  modelId: string,
  registry: ModelRegistry | null | undefined,
  options: ReferencePriceOptions = {},
): ModelPriceQuote | undefined {
  const quote = referencePriceQuoteForVariant(providerId, modelId, registry, options);
  if (!quote || (options.variant ?? 'standard') !== 'standard') return quote;
  return attachPriorityQuote(quote, (variant) =>
    referencePriceQuoteForVariant(providerId, modelId, registry, { ...options, variant }),
  );
}

function referencePriceQuoteForVariant(
  providerId: string,
  modelId: string,
  registry: ModelRegistry | null | undefined,
  options: ReferencePriceOptions = {},
): ModelPriceQuote | undefined {
  const resolved = resolveModelReferencePrice(registry, providerId, modelId, {
    ...options,
    agent: options.agent === 'pi' ? undefined : options.agent,
  });
  if (!resolved) return undefined;
  return quoteFromResolvedReferencePrice(providerId, modelId, resolved, options);
}

export function registryPricingCatalog(
  registry: ModelRegistry | null | undefined,
  at?: string | Date,
): ModelPricingCatalog {
  const catalog: ModelPricingCatalog = {};
  if (!registry) return catalog;
  for (const entry of registry.models) {
    for (const route of entry.routes) {
      if (route.providerId === 'xd') continue;
      const quote = providerReferencePriceQuote(route.providerId, route.modelId, registry, { at });
      if (!quote) continue;
      (catalog[route.providerId] ??= {})[route.modelId] = quote;
    }
  }
  return catalog;
}

export function modelPricingKey(modelId: string, agent?: AgentKind): string {
  return agent ? `${modelId}\u0000${agent}` : modelId;
}

export function modelPriceQuoteCandidates(
  providerId: string,
  modelId: string,
  routeModelIds?: readonly string[],
): string[] {
  const normalizedProvider = providerId.trim();
  const normalizedModel = modelId.trim();
  if (!normalizedProvider || !normalizedModel) return [];
  const candidates: string[] = [normalizedModel];
  if (normalizedProvider === 'openai' && normalizedModel.startsWith(CHATGPT_MODEL_PREFIX)) {
    candidates.push(normalizedModel.slice(CHATGPT_MODEL_PREFIX.length));
    return candidates;
  }
  if (normalizedProvider !== 'anthropic') return candidates;
  const undatedModel = normalizedModel.replace(/-\d{8}$/, '');
  if (undatedModel !== normalizedModel) candidates.push(undatedModel);
  if (normalizedModel === 'opus' || normalizedModel === 'sonnet' || normalizedModel === 'haiku') {
    const familyPrefix = `claude-${normalizedModel}-`;
    const seen = new Set(candidates);
    for (const routeModelId of routeModelIds ?? []) {
      const routeModel = routeModelId.split('\u0000', 1)[0]!;
      if (!routeModel.startsWith(familyPrefix) || seen.has(routeModel)) continue;
      seen.add(routeModel);
      candidates.push(routeModel);
    }
  }
  return candidates;
}

export function getModelPriceQuote(
  pricing: ModelPricingCatalog | null | undefined,
  providerId: string | null | undefined,
  modelId: string,
  agent?: AgentKind,
): ModelPriceQuote | undefined {
  const normalizedProvider = providerId?.trim();
  const normalizedModel = modelId.trim();
  if (!normalizedProvider || !normalizedModel) return undefined;
  const providerPricing = pricing?.[normalizedProvider];
  if (!providerPricing) return undefined;
  const exactQuote = (candidate: string): ModelPriceQuote | undefined =>
    (agent ? providerPricing[modelPricingKey(candidate, agent)] : undefined) ??
    providerPricing[candidate];
  const candidates = modelPriceQuoteCandidates(normalizedProvider, normalizedModel, Object.keys(providerPricing));
  for (const candidate of candidates) {
    const quote = exactQuote(candidate);
    if (quote) return quote;
  }
  return undefined;
}

export function gatewayLedgerCurrency(
  pricing: ModelPricingCatalog | null | undefined,
): MoneyCurrency | null {
  const currencies = new Set(Object.values(pricing?.xd ?? {}).map((quote) => quote.currency));
  return currencies.size === 1 ? (currencies.values().next().value ?? null) : null;
}

function normalizeCatalogReferenceModelId(modelId: string): string {
  return modelId.trim().replace(/\[[^\]]*\]\s*$/, '').trim();
}

const CATALOG_REFERENCE_VENDOR_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['openai-codex/', 'openai/'],
  ['codex/', 'openai/'],
  ['chatgpt/', 'openai/'],
  ['x-ai-grok/', 'xai/'],
  ['x-ai/', 'xai/'],
  ['anthropic-claude/', 'anthropic/'],
  ['deepseek-ai/', 'deepseek/'],
  ['meta-llama/', 'meta/'],
  ['zhipu/', 'z-ai/'],
  ['zai-org/', 'z-ai/'],
];

function catalogReferenceModelCandidates(modelId: string): string[] {
  const normalized = normalizeCatalogReferenceModelId(modelId);
  if (!normalized) return [];
  const candidates: string[] = [];
  const add = (value: string) => {
    const trimmed = value.trim();
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed);
  };
  const expand = (value: string) => {
    add(value);
    for (const [prefix, canonical] of CATALOG_REFERENCE_VENDOR_ALIASES) {
      if (value.startsWith(prefix)) {
        add(`${canonical}${value.slice(prefix.length)}`);
      }
    }
  };
  expand(normalized);
  if (/^byok-[^/]+\//.test(normalized)) {
    expand(normalized.slice('byok-'.length));
  }
  for (const candidate of [...candidates]) {
    const undated = candidate.replace(/-\d{8}$/, '');
    if (undated !== candidate) add(undated);
  }
  return candidates;
}

function findCatalogReferenceBaseModel(
  registry: ModelRegistry | null | undefined,
  modelId: string,
) {
  if (!registry) return undefined;
  for (const candidate of catalogReferenceModelCandidates(modelId)) {
    const matched = findBaseModel(registry, candidate);
    if (matched) return matched;
  }
  return undefined;
}

export function catalogReferenceModelKey(modelId: string, registry: ModelRegistry | null | undefined): string {
  const normalized = normalizeCatalogReferenceModelId(modelId);
  return findCatalogReferenceBaseModel(registry, normalized)?.id ?? normalized;
}

export function catalogModelReferencePriceQuote(
  providerId: string,
  modelId: string,
  registry: ModelRegistry | null | undefined,
  options: { at?: string | Date } = {},
): ModelPriceQuote | undefined {
  const normalized = normalizeCatalogReferenceModelId(modelId);
  if (!normalized || normalized === 'unknown') return undefined;
  const resolvedModelId = findCatalogReferenceBaseModel(registry, normalized)?.id ?? normalized;
  const match =
    resolveBaseModelReferencePrice(registry, resolvedModelId, { at: options.at, priceGroup: 'global' }) ??
    resolveBaseModelReferencePrice(registry, resolvedModelId, { at: options.at, currency: 'USD' }) ??
    resolveBaseModelReferencePrice(registry, resolvedModelId, { at: options.at });
  if (!match) return undefined;
  return quoteFromResolvedReferencePrice(providerId, normalized, match, options);
}

export function resolveCatalogModelReferencePrice(
  modelId: string,
  registry: ModelRegistry | null | undefined,
  options: {
    at: Date;
    aggregateInputTokens: number;
    requireNoInteractiveVariants?: boolean;
    requireStandardOnly?: boolean;
  },
): ModelReferencePrice | undefined {
  const normalized = normalizeCatalogReferenceModelId(modelId);
  if (!normalized || normalized === 'unknown') return undefined;
  const { at, aggregateInputTokens, requireNoInteractiveVariants, requireStandardOnly } = options;
  if (!Number.isFinite(at.getTime())) return undefined;
  const resolvedModelId = findCatalogReferenceBaseModel(registry, normalized)?.id ?? normalized;
  const match =
    resolveBaseModelReferencePrice(registry, resolvedModelId, { at, priceGroup: 'global' }) ??
    resolveBaseModelReferencePrice(registry, resolvedModelId, { at, currency: 'USD' }) ??
    resolveBaseModelReferencePrice(registry, resolvedModelId, { at });
  const price = match?.price;
  if (!price || (price.maxInputTokens !== undefined && aggregateInputTokens >= price.maxInputTokens)) {
    return undefined;
  }
  if (requireNoInteractiveVariants || requireStandardOnly) {
    const day = referencePriceCalendarDate(at);
    const hasDisallowedVariant = match.model.referencePriceGroups?.some((group) =>
      group.prices.some((candidate) =>
        (requireStandardOnly
          ? candidate.variant !== 'standard'
          : candidate.variant === 'fast' || candidate.variant === 'priority') &&
        day >= candidate.effectiveFrom &&
        (candidate.effectiveUntil === undefined || day < candidate.effectiveUntil),
      ),
    );
    if (hasDisallowedVariant) return undefined;
  }
  return price;
}

export function computeReferencePriceTokensMoney(
  raw: unknown,
  tokens: readonly [number, number, number, number],
): RegionalMoney | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const price = raw as Record<string, unknown>;
  if (price.currency !== 'USD' && price.currency !== 'CNY') return undefined;
  const rates = [
    price.inputPerMtok,
    price.outputPerMtok,
    price.cacheReadPerMtok,
    price.cacheWritePerMtok,
  ];
  let amount = 0;
  for (const [index, count] of tokens.entries()) {
    if (!isNonNegativeFinite(count)) return undefined;
    if (count === 0) continue;
    const rate = rates[index];
    if (!isNonNegativeFinite(rate)) return undefined;
    amount += (count / 1_000_000) * rate;
  }
  if (!Number.isFinite(amount)) return undefined;
  return {
    amount,
    currency: price.currency,
    approximate: true,
    kind: 'value-estimate',
    estimateReasons: ['reference-price'],
  };
}

export function subscriptionDirectPriceQuote(
  modelId: string,
  registry: ModelRegistry | null | undefined,
  agent?: AgentKind,
  at?: string | Date,
): ModelPriceQuote | undefined {
  const routedId = exclusiveXaiCatalogModelId(modelId) ?? modelId;
  let quote: ModelPriceQuote | undefined;
  if (routedId.startsWith(CHATGPT_MODEL_PREFIX)) {
    quote = providerReferencePriceQuote('openai', routedId, registry, { agent, at, officialOnly: true });
  } else if (routedId.startsWith(XAI_MODEL_PREFIX)) {
    quote = providerReferencePriceQuote('xai', routedId, registry, { agent, at, officialOnly: true });
  }
  return quote
    ? {
        ...quote,
        modelId,
        source:
          quote.source === 'provider-reference' ? 'subscription-reference' : quote.source,
      }
    : undefined;
}
