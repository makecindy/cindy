import {
  isByokProviderId,
  providerWireProtocolForApi,
  resolvePiModelRoute,
  type AgentKind,
  type CatalogModel,
  type ProviderWireProtocol,
  type RoutingDescriptor,
} from '@cindy/model-providers';
import { CLAUDE_SUBAGENT_PROMPT_ESTIMATE, type ClaudeSubagentPromptEstimate } from '@cindy/maker-core/tool-lifecycle';
import type { CindyRegion } from '@cindy/maker-shared/brand-identity';
import type { UsageBillingSource } from '@cindy/maker-shared/usage-cost-details';

import { getModelPriceQuote } from '../../shared/modelPriceQuote.js';
import {
  DEEPSEEK_TIME_OF_USE_SCHEDULE,
  resolveDeepSeekPricingPeriod,
} from '../../shared/deepseekTimeOfUse.js';
import {
  sumMoneyByCurrency,
  usdMoney,
  type ModelPriceQuote,
  type ModelPricingCatalog,
  type MoneyEstimateReason,
  type PriceVariant,
  type RegionalMoney,
} from '../../shared/regionalMoney.js';
import { buildTurnUsageDetails, type TurnUsageDetails } from '../../shared/turnUsageDetails.js';
import { isSubscriptionDirectRoute, isExclusiveXaiModelId } from '../../shared/subscriptionModels.js';
import { modelUsageTokenCount, type ModelUsageDeltaEntry } from './modelUsageDelta.js';

export interface TurnTokenDeltas {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  cacheCreate1hTokens?: number;
}

export interface TurnUsageSegment extends TurnTokenDeltas {
  [CLAUDE_SUBAGENT_PROMPT_ESTIMATE]?: ClaudeSubagentPromptEstimate;
  id?: string;
  model?: string;
  requestModel?: string;
  modelConfirmed?: boolean;
  priceVariant?: PriceVariant;
  ambiguousPriceVariant?: true;
  costUsd?: number;
  requestedAt?: number;
  requestBoundaryUnknown?: true;
  complete?: boolean;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function normalizeTurnUsageSegments(value: unknown): TurnUsageSegment[] {
  if (!Array.isArray(value)) return [];
  const segments: TurnUsageSegment[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    const segment: TurnUsageSegment = {
      inputTokens: finiteNonNegative(raw.inputTokens),
      outputTokens: finiteNonNegative(raw.outputTokens),
      cacheReadTokens: finiteNonNegative(raw.cacheReadTokens),
      cacheCreateTokens: finiteNonNegative(raw.cacheCreateTokens),
    };
    const costUsd = finiteNonNegative(raw.costUsd);
    if (
      segment.inputTokens === 0 &&
      segment.outputTokens === 0 &&
      segment.cacheReadTokens === 0 &&
      segment.cacheCreateTokens === 0 &&
      costUsd === 0
    )
      continue;
    if (typeof raw.id === 'string' && raw.id) segment.id = raw.id;
    if (typeof raw.model === 'string' && raw.model.trim()) segment.model = raw.model.trim();
    if (typeof raw.requestModel === 'string') {
      const requestModel = raw.requestModel.trim();
      if (requestModel && requestModel.length <= 512) segment.requestModel = requestModel;
    }
    if (raw.ambiguousPriceVariant === true) segment.ambiguousPriceVariant = true;
    if (typeof raw.modelConfirmed === 'boolean') segment.modelConfirmed = raw.modelConfirmed;
    if (
      raw.priceVariant === 'standard' ||
      raw.priceVariant === 'priority' ||
      raw.priceVariant === 'fast' ||
      raw.priceVariant === 'batch' || raw.priceVariant === 'ultrafast'
    ) {
      segment.priceVariant = raw.priceVariant;
    }
    const cacheCreate1hTokens = Math.min(
      finiteNonNegative(raw.cacheCreate1hTokens),
      segment.cacheCreateTokens,
    );
    if (cacheCreate1hTokens > 0) segment.cacheCreate1hTokens = cacheCreate1hTokens;
    const estimate = (item as TurnUsageSegment)[CLAUDE_SUBAGENT_PROMPT_ESTIMATE];
    if (estimate) segment[CLAUDE_SUBAGENT_PROMPT_ESTIMATE] = estimate;
    if (costUsd > 0) segment.costUsd = costUsd;
    if (typeof raw.requestedAt === 'number' && Number.isFinite(raw.requestedAt) && raw.requestedAt > 0) {
      segment.requestedAt = raw.requestedAt;
    }
    if (raw.requestBoundaryUnknown === true) segment.requestBoundaryUnknown = true;
    if (raw.complete === true || raw.complete === false) segment.complete = raw.complete;
    segments.push(segment);
  }
  return segments;
}

export function sumTurnUsageSegments(segments: readonly TurnUsageSegment[]): TurnTokenDeltas {
  return segments.reduce(
    (sum, segment) => ({
      inputTokens: sum.inputTokens + segment.inputTokens,
      outputTokens: sum.outputTokens + segment.outputTokens,
      cacheReadTokens: sum.cacheReadTokens + segment.cacheReadTokens,
      cacheCreateTokens: sum.cacheCreateTokens + segment.cacheCreateTokens,
    }),
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
  );
}

export type BillingRoute = 'xd-gateway' | 'provider-api' | 'subscription' | 'unknown';

export function billingRouteForExplicitProvider(
  providerId: string | null,
  accessKind: 'subscription' | 'api' | 'managed' | null | undefined,
): BillingRoute | null {
  if (!providerId) return null;
  if (providerId === 'xd') return 'xd-gateway';
  if (providerId === 'anthropic' || accessKind === 'subscription') return 'subscription';
  return 'provider-api';
}

export interface TurnPricingContext {
  providerId: string | null;
  billingRoute: BillingRoute;
  region: CindyRegion;
  accessKind?: 'subscription' | 'api' | 'managed' | null;
  selectedModel?: string;
  opaqueModelId?: boolean;
  opaqueModelIds?: readonly string[];
  officialAnthropicApi?: boolean;
  officialAnthropicModels?: Readonly<Record<string, boolean>>;
}

const CLAUDE_MAIN_USAGE_PARENT = '__main__';

function isClaudeMainSegmentId(segmentId: string | undefined): boolean {
  return typeof segmentId === 'string' && segmentId.endsWith(`:${CLAUDE_MAIN_USAGE_PARENT}`);
}

function isClaudeSubagentSegmentId(segmentId: string | undefined): boolean {
  return (
    typeof segmentId === 'string' &&
    segmentId.startsWith('claude:') &&
    !segmentId.endsWith(`:${CLAUDE_MAIN_USAGE_PARENT}`)
  );
}

type AutoUsageModelAlias = {
  from: string;
  to: string;
  delta: ModelUsageDeltaEntry;
  sdkComplete: boolean;
  independentSettlement?: ModelUsageDeltaEntry;
};

function usageDeltaTokens(delta: ModelUsageDeltaEntry): TurnTokenDeltas {
  return {
    inputTokens: delta.inputTokensDelta,
    outputTokens: delta.outputTokensDelta,
    cacheReadTokens: delta.cacheReadTokensDelta,
    cacheCreateTokens: delta.cacheCreateTokensDelta,
  };
}

function addUsageTokenDeltas(left: TurnTokenDeltas, right: TurnTokenDeltas): TurnTokenDeltas {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheCreateTokens: left.cacheCreateTokens + right.cacheCreateTokens,
  };
}

function usageTokenDeltasEqual(left: TurnTokenDeltas, right: TurnTokenDeltas): boolean {
  return left.inputTokens === right.inputTokens &&
    left.outputTokens === right.outputTokens &&
    left.cacheReadTokens === right.cacheReadTokens &&
    left.cacheCreateTokens === right.cacheCreateTokens;
}

function usageTokenDeltasAtLeast(left: TurnTokenDeltas, right: TurnTokenDeltas): boolean {
  return left.inputTokens >= right.inputTokens &&
    left.outputTokens >= right.outputTokens &&
    left.cacheReadTokens >= right.cacheReadTokens &&
    left.cacheCreateTokens >= right.cacheCreateTokens;
}

function autoUsageModelAlias(
  modelDeltas: readonly ModelUsageDeltaEntry[],
  usageSegments: readonly TurnUsageSegment[],
  selectedModel: string | undefined,
  usageSegmentsComplete: boolean,
): AutoUsageModelAlias | undefined {
  if (
    !usageSegmentsComplete ||
    !selectedModel ||
    (selectedModel !== 'auto' && !selectedModel.startsWith('auto/'))
  ) return undefined;
  const observedModels = new Set(usageSegments.map(segment => normalizeModelIdForPricing(segment.model)));
  if (observedModels.size !== 1 || observedModels.has(selectedModel) || observedModels.has('unknown')) return undefined;
  if (usageSegments.some(segment => isClaudeSubagentSegmentId(segment.id))) return undefined;
  const observedModel = [...observedModels][0]!;
  const selectedDelta = modelDeltas.find(
    delta => normalizeModelIdForPricing(delta.model) === selectedModel,
  );
  const observedDelta = modelDeltas.find(
    delta => normalizeModelIdForPricing(delta.model) === observedModel,
  );
  if (!selectedDelta) return undefined;
  const observedTokens = sumTurnUsageSegments(usageSegments);
  const selectedTokens = usageDeltaTokens(selectedDelta);
  const alias = { from: observedModel, to: selectedModel };
  const matchesSelected = usageTokenDeltasEqual(observedTokens, selectedTokens);
  if (!observedDelta) {
    return matchesSelected ? { ...alias, delta: selectedDelta, sdkComplete: selectedDelta.costUsdDelta > 0 } : undefined;
  }
  const concreteTokens = usageDeltaTokens(observedDelta);
  const total = addUsageTokenDeltas(selectedTokens, concreteTokens);
  const matchesTotal = usageTokenDeltasEqual(observedTokens, total);
  const duplicate = !matchesTotal && usageTokenDeltasEqual(selectedTokens, concreteTokens) &&
    usageTokenDeltasAtLeast(selectedTokens, observedTokens);
  if (!matchesTotal && !duplicate && !matchesSelected) return undefined;
  const tokens = duplicate ? selectedTokens : total;
  const costUsdDelta = duplicate
    ? Math.max(selectedDelta.costUsdDelta, observedDelta.costUsdDelta)
    : selectedDelta.costUsdDelta + observedDelta.costUsdDelta;
  return {
    ...alias,
    independentSettlement: duplicate ? undefined : [selectedDelta, observedDelta].find(
      delta => delta.costUsdDelta > 0 && (modelUsageTokenCount(delta) === 0 ||
        (delta === observedDelta && matchesSelected)),
    ),
    sdkComplete: duplicate ? costUsdDelta > 0 : [selectedDelta, observedDelta].every(
      delta => modelUsageTokenCount(delta) === 0 || delta.costUsdDelta > 0,
    ),
    delta: {
      ...selectedDelta,
      costUsdDelta,
      inputTokensDelta: tokens.inputTokens,
      outputTokensDelta: tokens.outputTokens,
      cacheReadTokensDelta: tokens.cacheReadTokens,
      cacheCreateTokensDelta: tokens.cacheCreateTokens,
    },
  };
}
function defaultWireProtocolForAgent(agent: AgentKind): ProviderWireProtocol {
  if (agent === 'claude-code') return 'anthropic-messages';
  if (agent === 'pi') return 'openai-chat';
  return 'openai-responses';
}

export function isOfficialAnthropicMessagesEndpoint(endpoint: {
  baseUrl: string | undefined;
  wireProtocol?: ProviderWireProtocol;
  requestPath?: string;
}): boolean {
  if (!endpoint.baseUrl) return false;
  if (endpoint.wireProtocol && endpoint.wireProtocol !== 'anthropic-messages') return false;
  if (endpoint.requestPath && endpoint.requestPath.trim() !== '/v1/messages') return false;
  try {
    const url = new URL(endpoint.baseUrl);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash
    ) {
      return false;
    }
    if (url.hostname.toLowerCase() !== 'api.anthropic.com') return false;
    const pathname = url.pathname.replace(/\/+$/, '');
    return pathname === '' || pathname === '/v1';
  } catch {
    return false;
  }
}

export interface OfficialAnthropicRouteProvider {
  id: string;
  routing?: Partial<
    Record<AgentKind, Pick<RoutingDescriptor, 'upstream' | 'wireProtocol' | 'requestPath' | 'disabled'>>
  >;
  models?: Partial<
    Record<AgentKind, readonly Pick<CatalogModel, 'id' | 'api' | 'piApi' | 'route'>[]>
  >;
}

export function isOfficialAnthropicProviderAgentRoute(
  provider: OfficialAnthropicRouteProvider,
  agent: AgentKind,
  modelId?: string,
): boolean {
  if (provider.id === 'anthropic') return true;
  const routing = provider.routing?.[agent];
  if (!routing || routing.disabled) return false;
  const defaultWire = defaultWireProtocolForAgent(agent);
  const normalizedTarget = modelId ? normalizeModelIdForPricing(modelId) : undefined;
  const modelEntry = normalizedTarget
    ? (provider.models?.[agent]?.find((candidate) => candidate.id === modelId) ??
      provider.models?.[agent]?.find(
        (candidate) => normalizeModelIdForPricing(candidate.id) === normalizedTarget,
      ))
    : undefined;
  if (agent === 'pi' && modelEntry) {
    const piRoute = resolvePiModelRoute(modelEntry, {
      baseUrl: routing.upstream,
      wireProtocol: routing.wireProtocol ?? defaultWire,
    });
    if (!piRoute) return false;
    return isOfficialAnthropicMessagesEndpoint({
      baseUrl: piRoute.baseUrl,
      wireProtocol: piRoute.wireProtocol,
      requestPath: piRoute.requestPath ?? (modelEntry.route ? undefined : routing.requestPath),
    });
  }
  return isOfficialAnthropicMessagesEndpoint({
    baseUrl: modelEntry?.route?.baseUrl ?? routing.upstream,
    wireProtocol:
      modelEntry?.route?.wireProtocol ??
      providerWireProtocolForApi(modelEntry?.api ?? modelEntry?.piApi) ??
      routing.wireProtocol ??
      defaultWire,
    requestPath: modelEntry?.route ? modelEntry.route.requestPath : routing.requestPath,
  });
}

export function isOfficialAnthropicProviderConnection(
  providerId: string | null | undefined,
  provider: OfficialAnthropicRouteProvider | undefined,
  agent?: AgentKind,
  modelId?: string,
): boolean {
  if (providerId === 'anthropic' || provider?.id === 'anthropic') return true;
  if (!provider) return false;
  if (agent) return isOfficialAnthropicProviderAgentRoute(provider, agent, modelId);
  const agents = (Object.keys(provider.routing ?? {}) as AgentKind[]).filter(
    (candidate) => provider.routing?.[candidate] && !provider.routing[candidate]!.disabled,
  );
  if (agents.length === 0) return false;
  const normalizedTarget = modelId ? normalizeModelIdForPricing(modelId) : undefined;
  const matchingAgents = normalizedTarget
    ? agents.filter((candidate) =>
        provider.models?.[candidate]?.some(
          (entry) => normalizeModelIdForPricing(entry.id) === normalizedTarget,
        ),
      )
    : [];
  const scope = matchingAgents.length > 0 ? matchingAgents : agents;
  return scope.every((candidate) => isOfficialAnthropicProviderAgentRoute(provider, candidate, modelId));
}

export function resolveOfficialAnthropicModelsForAgent(
  provider: OfficialAnthropicRouteProvider | undefined,
  providerId: string | null | undefined,
  agent?: AgentKind,
): {
  officialAnthropicApi: boolean;
  officialAnthropicModels?: Readonly<Record<string, boolean>>;
} {
  if (providerId === 'anthropic' || provider?.id === 'anthropic') {
    return { officialAnthropicApi: true };
  }
  if (!provider) {
    return { officialAnthropicApi: false };
  }
  if (!agent) {
    return { officialAnthropicApi: isOfficialAnthropicProviderConnection(providerId, provider) };
  }
  const defaultOfficial = isOfficialAnthropicProviderAgentRoute(provider, agent);
  const models = provider.models?.[agent];
  if (!models?.length) {
    return { officialAnthropicApi: defaultOfficial };
  }
  const overrides: Record<string, boolean> = {};
  const ambiguous = new Set<string>();
  for (const model of models) {
    const normalizedId = normalizeModelIdForPricing(model.id);
    if (!normalizedId || normalizedId === 'unknown') continue;
    const modelOfficial = isOfficialAnthropicProviderAgentRoute(provider, agent, model.id);
    if (modelOfficial === defaultOfficial) {
      if (normalizedId in overrides) {
        delete overrides[normalizedId];
        ambiguous.add(normalizedId);
      }
      continue;
    }
    if (!ambiguous.has(normalizedId)) {
      overrides[normalizedId] = modelOfficial;
    }
  }
  return {
    officialAnthropicApi: defaultOfficial,
    ...(Object.keys(overrides).length > 0 ? { officialAnthropicModels: overrides } : {}),
  };
}

export type TurnCostSource = 'sdk' | 'gateway' | 'reference' | 'sdk-fallback' | 'subscription';

export interface TurnCostResolution {
  model: string;
  money: RegionalMoney | null;
  source: TurnCostSource;
}

export function hasNonStandardObservedSegment(
  segments: readonly TurnUsageSegment[] | undefined,
  models: readonly (string | undefined)[],
): boolean {
  const normalizedModels = new Set(
    models
      .filter((model): model is string => Boolean(model))
      .map(normalizeModelIdForPricing),
  );
  return segments?.some(segment =>
    normalizedModels.has(normalizeModelIdForPricing(segment.model)) &&
    (segment.ambiguousPriceVariant ||
      (segment.priceVariant && segment.priceVariant !== 'standard') ||
      Boolean(segment.cacheCreate1hTokens)),
  ) === true;
}

export function normalizeModelIdForPricing(model: string | null | undefined): string {
  const trimmed = (model ?? '').trim();
  if (!trimmed) return 'unknown';
  const stripped = trimmed.replace(/\[[^\]]*\]\s*$/, '').trim();
  return stripped || 'unknown';
}

export function isAnthropicModel(normalizedModel: string): boolean {
  return (
    normalizedModel.startsWith('claude-') ||
    normalizedModel === 'sonnet' ||
    normalizedModel === 'haiku' ||
    normalizedModel === 'opus'
  );
}

export function computeGatewayTurnCost(
  tokens: TurnTokenDeltas & Pick<TurnUsageSegment, 'requestBoundaryUnknown'>,
  price: ModelPriceQuote | undefined,
  variant: PriceVariant = 'standard',
): number | null {
  if (!price) return null;
  if (variant === 'batch' || variant === 'ultrafast') return null;
  const priority = variant === 'priority' || variant === 'fast';
  const tariff = priority ? price.priority : price;
  if (!tariff) return null;
  if (tokens.requestBoundaryUnknown && tariff.inputTokenPriceBands?.length) return null;
  const totalInputTokens = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheCreateTokens;
  const band = tariff.inputTokenPriceBands
    ?.filter(
      (candidate) =>
        totalInputTokens >= candidate.minInputTokens &&
        (candidate.maxInputTokens === undefined || totalInputTokens < candidate.maxInputTokens),
    )
    .sort((a, b) => b.minInputTokens - a.minInputTokens)[0];
  if (tariff.inputTokenPriceBands?.length && !band && price.source !== 'gateway') {
    return null;
  }
  const inputPrice = band?.inputPerMtok ?? tariff.inputPerMtok;
  const outputPrice = band?.outputPerMtok ?? tariff.outputPerMtok;
  const cacheReadPrice = band?.cacheReadPerMtok ?? tariff.cacheReadPerMtok;
  const cacheCreatePrice =
    band?.cacheCreatePerMtok ??
    tariff.cacheCreatePerMtok ??
    (priority && price.source === 'gateway' ? price.cacheCreatePerMtok : undefined);
  const cacheCreate1hPrice =
    band?.cacheCreate1hPerMtok ?? tariff.cacheCreate1hPerMtok ?? cacheCreatePrice;
  const cacheCreate1hTokens = Math.min(tokens.cacheCreate1hTokens ?? 0, tokens.cacheCreateTokens);
  const cacheCreate5mTokens = tokens.cacheCreateTokens - cacheCreate1hTokens;
  if (
    (tokens.inputTokens > 0 && inputPrice === undefined) ||
    (tokens.outputTokens > 0 && outputPrice === undefined) ||
    (tokens.cacheReadTokens > 0 && cacheReadPrice === undefined) ||
    (tokens.cacheCreateTokens > 0 && cacheCreatePrice === undefined)
  ) {
    return null;
  }
  return (
    (tokens.inputTokens * (inputPrice ?? 0) +
      tokens.outputTokens * (outputPrice ?? 0) +
      tokens.cacheReadTokens * (cacheReadPrice ?? 0) +
      cacheCreate5mTokens * (cacheCreatePrice ?? 0) +
      cacheCreate1hTokens * (cacheCreate1hPrice ?? 0)) /
    1_000_000
  );
}

function resolveEffectiveSegmentPrice(
  price: ModelPriceQuote,
  segment: Pick<TurnUsageSegment, 'requestedAt' | 'requestBoundaryUnknown'>,
): ModelPriceQuote {
  const timeOfUse = price.timeOfUse;
  if (!timeOfUse || segment.requestBoundaryUnknown || segment.requestedAt === undefined) {
    return price;
  }
  if (
    timeOfUse.schedule === DEEPSEEK_TIME_OF_USE_SCHEDULE &&
    resolveDeepSeekPricingPeriod(segment.requestedAt) === 'off-peak'
  ) {
    const offPeak = timeOfUse.offPeak;
    return {
      providerId: price.providerId,
      modelId: price.modelId,
      currency: price.currency,
      source: price.source,
      approximate: price.approximate,
      inputPerMtok: offPeak.inputPerMtok,
      outputPerMtok: offPeak.outputPerMtok,
      ...(offPeak.cacheReadPerMtok !== undefined ? { cacheReadPerMtok: offPeak.cacheReadPerMtok } : {}),
      ...(offPeak.cacheCreatePerMtok !== undefined ? { cacheCreatePerMtok: offPeak.cacheCreatePerMtok } : {}),
      ...(offPeak.cacheCreate1hPerMtok !== undefined
        ? { cacheCreate1hPerMtok: offPeak.cacheCreate1hPerMtok }
        : {}),
      ...(price.costDiscount !== undefined ? { costDiscount: price.costDiscount } : {}),
      ...(price.currencyInferred !== undefined ? { currencyInferred: price.currencyInferred } : {}),
    };
  }
  return price;
}

export function computeGatewaySegmentedTurnCost(
  segments: readonly TurnUsageSegment[],
  price: ModelPriceQuote | undefined,
): number | null {
  if (!price || segments.length === 0) return null;
  let total = 0;
  for (const segment of segments) {
    const segmentPrice = resolveEffectiveSegmentPrice(price, segment);
    const amount = computeGatewayTurnCost(segment, segmentPrice, segment.priceVariant ?? 'standard');
    if (amount == null) return null;
    total += amount;
  }
  return total;
}

export function computePriceQuoteTurnMoney(
  tokens: TurnTokenDeltas & Pick<TurnUsageSegment, 'requestBoundaryUnknown'>,
  price: ModelPriceQuote | undefined,
  segments?: readonly TurnUsageSegment[],
): RegionalMoney | null {
  if (!price) return null;
  const standardAmount =
    segments !== undefined
      ? computeGatewaySegmentedTurnCost(segments, price)
      : computeGatewayTurnCost(tokens, price);
  if (standardAmount == null) return null;
  const discount =
    (price.source === 'gateway' ||
      (price.source === 'provider-reference' && isByokProviderId(price.providerId))) &&
    typeof price.costDiscount === 'number' &&
    Number.isFinite(price.costDiscount) &&
    price.costDiscount > 0 &&
    price.costDiscount <= 1
      ? price.costDiscount
      : 0;
  const amount = standardAmount * (1 - discount);
  const valueEstimate =
    price.source === 'subscription-reference' ||
    price.source === 'provider-reference' ||
    price.source === 'user-override';
  const currencyInferred = price.currencyInferred === true;
  const baseReasons =
    price.source === 'subscription-reference'
      ? (['subscription-value', 'reference-price'] as const)
      : valueEstimate || price.approximate
        ? (['reference-price'] as const)
        : undefined;
  const estimateReasons: MoneyEstimateReason[] = [
    ...(baseReasons ?? []),
    ...(currencyInferred ? (['inferred-currency'] as const) : []),
  ];
  return {
    amount: Math.max(0, amount),
    currency: price.currency,
    approximate: price.approximate || valueEstimate || currencyInferred,
    kind: valueEstimate ? 'value-estimate' : 'actual-cost',
    ...(estimateReasons.length > 0 ? { estimateReasons } : {}),
  };
}

export function resolveTurnCost(args: {
  rawModel: string;
  agent?: AgentKind;
  tokens: TurnTokenDeltas;
  sdkCostDelta?: number;
  pricing: ModelPricingCatalog | null | undefined;
  context: TurnPricingContext;
  pricingModel?: string;
  segments?: readonly TurnUsageSegment[];
}): TurnCostResolution {
  const { rawModel, agent = 'claude-code', tokens, sdkCostDelta, pricing, context, segments, pricingModel: rawPricingModel } = args;
  const model = normalizeModelIdForPricing(rawModel);
  const pricingModel = normalizeModelIdForPricing(rawPricingModel ?? rawModel);

  if (
    context.billingRoute === 'subscription' ||
    (context.billingRoute !== 'provider-api' &&
      (isSubscriptionDirectRoute(model) || isSubscriptionDirectRoute(pricingModel)))
  ) {
    return { model, money: null, source: 'subscription' };
  }

  if (context.billingRoute === 'xd-gateway') {
    const quote = getModelPriceQuote(pricing, 'xd', pricingModel);
    if (!quote) {
      return { model, money: null, source: 'sdk-fallback' };
    }
    return {
      model,
      money: computePriceQuoteTurnMoney(tokens, quote, segments),
      source: 'gateway',
    };
  }

  const rawSelectedModel = context.selectedModel
    ? normalizeModelIdForPricing(context.selectedModel)
    : undefined;
  const selectedModel =
    rawSelectedModel && rawSelectedModel !== 'unknown' ? rawSelectedModel : undefined;
  const isOpaqueId = (candidate: string | undefined): boolean =>
    candidate !== undefined &&
    context.opaqueModelIds?.some((id) => normalizeModelIdForPricing(id) === candidate) === true;
  const isSelectedOpaque = context.opaqueModelId === true || isOpaqueId(selectedModel);
  const isOpaqueModel = isSelectedOpaque || isOpaqueId(model) || isOpaqueId(pricingModel);
  const primaryProviderQuoteModel = isSelectedOpaque && selectedModel ? selectedModel : pricingModel;
  const primaryProviderQuote =
    context.billingRoute === 'provider-api'
      ? getModelPriceQuote(pricing, context.providerId, primaryProviderQuoteModel, agent)
      : undefined;
  const fallbackProviderQuote =
    !(isSelectedOpaque && selectedModel) &&
    context.billingRoute === 'provider-api' &&
    pricingModel !== model &&
    primaryProviderQuote?.source !== 'user-override'
      ? getModelPriceQuote(pricing, context.providerId, model, agent)
      : undefined;
  const useFallbackProviderQuote =
    fallbackProviderQuote !== undefined &&
    (!primaryProviderQuote || fallbackProviderQuote.source === 'user-override');
  const providerQuoteModel = useFallbackProviderQuote ? model : primaryProviderQuoteModel;
  const providerQuote = useFallbackProviderQuote ? fallbackProviderQuote : primaryProviderQuote;
  const undatedRouteModel = providerQuoteModel.replace(/-\d{8}$/, '');
  const officialOverride =
    context.officialAnthropicModels?.[providerQuoteModel] ??
    context.officialAnthropicModels?.[undatedRouteModel] ??
    (providerQuoteModel !== pricingModel
      ? context.officialAnthropicModels?.[pricingModel] ??
        context.officialAnthropicModels?.[pricingModel.replace(/-\d{8}$/, '')]
      : undefined) ??
    context.officialAnthropicModels?.[rawModel.trim()];
  const isOfficialAnthropic =
    officialOverride !== undefined
      ? officialOverride
      : (context.officialAnthropicApi ?? context.providerId === 'anthropic');
  if (context.accessKind === 'managed') {
    return {
      model,
      money: providerQuote ? computePriceQuoteTurnMoney(tokens, providerQuote, segments) : null,
      source: 'reference',
    };
  }
  const hasTokenDeltas =
    tokens.inputTokens > 0 ||
    tokens.outputTokens > 0 ||
    tokens.cacheReadTokens > 0 ||
    tokens.cacheCreateTokens > 0;
  if (
    providerQuote &&
    hasTokenDeltas &&
    (!isOfficialAnthropic || providerQuote.source === 'user-override')
  ) {
    const referenceMoney = computePriceQuoteTurnMoney(
      tokens,
      providerQuote,
      segments,
    );
    if (referenceMoney) {
      return { model, money: referenceMoney, source: 'reference' };
    }
    if (segments !== undefined) {
      return { model, money: null, source: 'reference' };
    }
  }

  const sdkAmount = Math.max(0, sdkCostDelta ?? 0);
  if (context.billingRoute === 'provider-api' && sdkAmount > 0 && !isOpaqueModel) {
    return { model, money: usdMoney(sdkAmount), source: 'sdk' };
  }
  return {
    model,
    money: providerQuote
      ? computePriceQuoteTurnMoney(tokens, providerQuote, segments)
      : null,
    source: context.billingRoute === 'provider-api' ? 'reference' : 'sdk-fallback',
  };
}

export interface ResolvedModelCost {
  model: string;
  pricingModel?: string;
  unpriced?: boolean;
  money: RegionalMoney | null;
  source: TurnCostSource;
  deltas: TurnTokenDeltas;
  segments?: TurnUsageSegment[];
}

export interface ClaudeTurnCostResolution {
  turnMoney: RegionalMoney | null;
  actualByCurrency: RegionalMoney[];
  estimatedTurnMoney: RegionalMoney | null;
  perModel: ResolvedModelCost[];
}

function reconcileClaudePromptEstimates(
  cumulative: ModelUsageDeltaEntry | undefined,
  segments: TurnUsageSegment[],
): ModelUsageDeltaEntry | undefined {
  if (!cumulative || !segments.some(segment => segment[CLAUDE_SUBAGENT_PROMPT_ESTIMATE]?.requestCoverageConfirmed)) return cumulative;
  if (segments.some(segment => !segment.complete || segment.requestBoundaryUnknown || segment.ambiguousPriceVariant)) return cumulative;
  const final = sumTurnUsageSegments(segments);
  if (cumulative.outputTokensDelta !== final.outputTokens) return cumulative;
  for (const key of ['inputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const) {
    const reported = cumulative[`${key}Delta`];
    if (reported === final[key]) continue;
    const estimated = segments.reduce((sum, segment) =>
      sum + Math.max(segment[key], segment[CLAUDE_SUBAGENT_PROMPT_ESTIMATE]?.[key] ?? 0), 0);
    if (reported !== estimated) return cumulative;
  }
  return {
    ...cumulative,
    inputTokensDelta: final.inputTokens,
    cacheReadTokensDelta: final.cacheReadTokens,
    cacheCreateTokensDelta: final.cacheCreateTokens,
  };
}

export function resolveClaudeTurnCostSinks(
  modelDeltas: ModelUsageDeltaEntry[],
  pricing: ModelPricingCatalog | null | undefined,
  context: TurnPricingContext,
  usageSegments?: readonly TurnUsageSegment[],
  usageSegmentsComplete = false,
): ClaudeTurnCostResolution {
  const normalizedSelectedModel = context.selectedModel
    ? normalizeModelIdForPricing(context.selectedModel)
    : undefined;
  const selectedModel =
    normalizedSelectedModel && normalizedSelectedModel !== 'unknown'
      ? normalizedSelectedModel
      : undefined;
  const hasSelectedOpaque =
    context.opaqueModelId === true ||
    (selectedModel !== undefined &&
      context.opaqueModelIds?.some((id) => normalizeModelIdForPricing(id) === selectedModel) === true);
  const subagentContext: TurnPricingContext = {
    providerId: context.providerId,
    billingRoute: context.billingRoute,
    region: context.region,
    ...(context.accessKind !== undefined ? { accessKind: context.accessKind } : {}),
    ...(context.opaqueModelIds !== undefined ? { opaqueModelIds: context.opaqueModelIds } : {}),
    ...(context.officialAnthropicApi !== undefined
      ? { officialAnthropicApi: context.officialAnthropicApi }
      : {}),
    ...(context.officialAnthropicModels !== undefined
      ? { officialAnthropicModels: context.officialAnthropicModels }
      : {}),
  };

  type ScopedDelta = ModelUsageDeltaEntry & {
    segments?: TurnUsageSegment[];
    isMainRequest: boolean;
    pricingModel?: string;
  };
  const autoModelAlias = usageSegments === undefined
    ? undefined
    : autoUsageModelAlias(modelDeltas, usageSegments, selectedModel, usageSegmentsComplete);
  const effectiveDeltas: ScopedDelta[] =
    usageSegments === undefined
      ? (() => {
          const hasSelectedModelDelta =
            selectedModel !== undefined &&
            modelDeltas.some((delta) => normalizeModelIdForPricing(delta.model) === selectedModel);
          return modelDeltas.map((delta) => ({
            ...delta,
            isMainRequest: hasSelectedModelDelta
              ? normalizeModelIdForPricing(delta.model) === selectedModel
              : modelDeltas.length <= 1,
          }));
        })()
      : (() => {
          type ScopeBucket = { all: TurnUsageSegment[]; priceable: TurnUsageSegment[] };
          const observedByModel = new Map<
            string,
            { main: ScopeBucket; subagent: ScopeBucket; unscoped: ScopeBucket }
          >();
          let hasExplicitClaudeMain = false;
          let hasExplicitClaudeSubagent = false;
          for (const segment of usageSegments) {
            const rawModel = normalizeModelIdForPricing(segment.model);
            const model = autoModelAlias?.from === rawModel ? autoModelAlias.to : rawModel;
            const group = observedByModel.get(model) ?? {
              main: { all: [], priceable: [] },
              subagent: { all: [], priceable: [] },
              unscoped: { all: [], priceable: [] },
            };
            const copy = { ...segment };
            const bucket = isClaudeMainSegmentId(segment.id)
              ? ((hasExplicitClaudeMain = true), group.main)
              : isClaudeSubagentSegmentId(segment.id)
                ? ((hasExplicitClaudeSubagent = true), group.subagent)
                : group.unscoped;
            bucket.all.push(copy);
            if (!segment.ambiguousPriceVariant && (usageSegmentsComplete || segment.complete === true)) {
              bucket.priceable.push(copy);
            }
            observedByModel.set(model, group);
          }
          const cumulativeByModel = new Map(
            modelDeltas.map(delta => [normalizeModelIdForPricing(delta.model), delta]),
          );
          if (autoModelAlias) {
            cumulativeByModel.delete(autoModelAlias.from);
            cumulativeByModel.set(autoModelAlias.to, autoModelAlias.delta);
          }
          const models = new Set([...observedByModel.keys(), ...cumulativeByModel.keys()]);
          const hasSelectedModelInTurn = selectedModel !== undefined && models.has(selectedModel);
          const values: ScopedDelta[] = [];
          const pushBucket = (
            model: string,
            target: TurnTokenDeltas,
            priceableSegments: TurnUsageSegment[],
            initialCost: number,
            isMainRequest: boolean,
            pricingModel?: string,
          ) => {
            const priceableTotals = sumTurnUsageSegments(priceableSegments);
            let remainingCost = initialCost;
            if (priceableSegments.length > 0) {
              values.push({
                model,
                costUsdDelta: remainingCost,
                inputTokensDelta: priceableTotals.inputTokens,
                outputTokensDelta: priceableTotals.outputTokens,
                cacheReadTokensDelta: priceableTotals.cacheReadTokens,
                cacheCreateTokensDelta: priceableTotals.cacheCreateTokens,
                segments: priceableSegments,
                isMainRequest,
                ...(pricingModel ? { pricingModel } : {}),
              });
              remainingCost = 0;
            }
            const residual = {
              inputTokensDelta: Math.max(0, target.inputTokens - priceableTotals.inputTokens),
              outputTokensDelta: Math.max(0, target.outputTokens - priceableTotals.outputTokens),
              cacheReadTokensDelta: Math.max(
                0,
                target.cacheReadTokens - priceableTotals.cacheReadTokens,
              ),
              cacheCreateTokensDelta: Math.max(
                0,
                target.cacheCreateTokens - priceableTotals.cacheCreateTokens,
              ),
            };
            if (
              remainingCost > 0 ||
              residual.inputTokensDelta > 0 ||
              residual.outputTokensDelta > 0 ||
              residual.cacheReadTokensDelta > 0 ||
              residual.cacheCreateTokensDelta > 0
            ) {
              values.push({
                model,
                costUsdDelta: remainingCost,
                ...residual,
                segments: [],
                isMainRequest,
                ...(pricingModel ? { pricingModel } : {}),
              });
            }
          };

          for (const model of models) {
            const observed = observedByModel.get(model);
            const allSegments = observed
              ? [...observed.main.all, ...observed.subagent.all, ...observed.unscoped.all]
              : [];
            const cumulative = reconcileClaudePromptEstimates(cumulativeByModel.get(model), allSegments);
            const explicitMainCount = observed?.main.all.length ?? 0;
            const subagentCount = observed?.subagent.all.length ?? 0;
            const unscopedCount = observed?.unscoped.all.length ?? 0;

            if (explicitMainCount > 0 && subagentCount > 0 && hasSelectedOpaque) {
              const mainAll = [...observed!.main.all, ...observed!.unscoped.all];
              const mainPriceable = [...observed!.main.priceable, ...observed!.unscoped.priceable];
              const mainTotals = sumTurnUsageSegments(mainAll);
              const subagentTotals = sumTurnUsageSegments(observed!.subagent.all);
              const combinedInput = mainTotals.inputTokens + subagentTotals.inputTokens;
              const combinedOutput = mainTotals.outputTokens + subagentTotals.outputTokens;
              const combinedCacheRead =
                mainTotals.cacheReadTokens + subagentTotals.cacheReadTokens;
              const combinedCacheCreate =
                mainTotals.cacheCreateTokens + subagentTotals.cacheCreateTokens;
              pushBucket(
                model,
                {
                  inputTokens:
                    mainTotals.inputTokens +
                    Math.max(0, (cumulative?.inputTokensDelta ?? 0) - combinedInput),
                  outputTokens:
                    mainTotals.outputTokens +
                    Math.max(0, (cumulative?.outputTokensDelta ?? 0) - combinedOutput),
                  cacheReadTokens:
                    mainTotals.cacheReadTokens +
                    Math.max(0, (cumulative?.cacheReadTokensDelta ?? 0) - combinedCacheRead),
                  cacheCreateTokens:
                    mainTotals.cacheCreateTokens +
                    Math.max(0, (cumulative?.cacheCreateTokensDelta ?? 0) - combinedCacheCreate),
                },
                mainPriceable,
                cumulative?.costUsdDelta ?? 0,
                true,
              );
              pushBucket(model, subagentTotals, observed!.subagent.priceable, 0, false);
              continue;
            }

            const priceableSegments = observed
              ? [
                  ...observed.main.priceable,
                  ...observed.subagent.priceable,
                  ...observed.unscoped.priceable,
                ]
              : [];
            const observedTotals = sumTurnUsageSegments(allSegments);
            const target: TurnTokenDeltas = {
              inputTokens: Math.max(observedTotals.inputTokens, cumulative?.inputTokensDelta ?? 0),
              outputTokens: Math.max(
                observedTotals.outputTokens,
                cumulative?.outputTokensDelta ?? 0,
              ),
              cacheReadTokens: Math.max(
                observedTotals.cacheReadTokens,
                cumulative?.cacheReadTokensDelta ?? 0,
              ),
              cacheCreateTokens: Math.max(
                observedTotals.cacheCreateTokens,
                cumulative?.cacheCreateTokensDelta ?? 0,
              ),
            };
            const isMainRequest =
              explicitMainCount > 0
                ? true
                : subagentCount > 0
                  ? false
                  : hasExplicitClaudeMain
                    ? false
                    : hasExplicitClaudeSubagent
                      ? hasSelectedModelInTurn
                        ? model === selectedModel
                        : unscopedCount > 0 || models.size - observedByModel.size <= 1
                      : hasSelectedModelInTurn
                        ? model === selectedModel
                        : models.size <= 1;
            const pricingModel = autoModelAlias?.to === model ? autoModelAlias.from : undefined;
            pushBucket(
              model,
              target,
              priceableSegments,
              cumulative?.costUsdDelta ?? 0,
              isMainRequest,
              pricingModel,
            );
          }
          return values;
        })();
  const perModel: ResolvedModelCost[] = [];
  const actualMoney: RegionalMoney[] = [];
  const estimatedMoney: RegionalMoney[] = [];
  for (const delta of effectiveDeltas) {
    const tokens: TurnTokenDeltas = {
      inputTokens: delta.inputTokensDelta,
      outputTokens: delta.outputTokensDelta,
      cacheReadTokens: delta.cacheReadTokensDelta,
      cacheCreateTokens: delta.cacheCreateTokensDelta,
    };
    const resolved = resolveTurnCost({
      rawModel: delta.model,
      tokens,
      sdkCostDelta: delta.costUsdDelta,
      pricingModel: delta.pricingModel,
      pricing,
      context: delta.isMainRequest ? context : subagentContext,
      segments: delta.segments,
    });
    perModel.push({
      model: resolved.model,
      ...(delta.pricingModel ? { pricingModel: delta.pricingModel } : {}),
      money: resolved.money,
      source: resolved.source,
      deltas: tokens,
      ...(delta.segments ? { segments: delta.segments } : {}),
    });
    if (resolved.money && resolved.money.amount > 0) {
      (resolved.money.kind === 'actual-cost' ? actualMoney : estimatedMoney).push(resolved.money);
    }
  }
  if (autoModelAlias) {
    const aliasRows = perModel.filter(item => item.pricingModel === autoModelAlias.from);
    const residual = aliasRows.find(item => item.segments?.length === 0);
    const sdkRow = aliasRows.find(item => item.source === 'sdk');
    if (sdkRow && !autoModelAlias.sdkComplete) (residual ?? sdkRow).unpriced = true;
    if (!sdkRow && autoModelAlias.independentSettlement) {
      const settlement = autoModelAlias.independentSettlement;
      const tokens = usageDeltaTokens(settlement);
      const resolved = resolveTurnCost({
        rawModel: autoModelAlias.to,
        pricingModel: autoModelAlias.from,
        tokens,
        sdkCostDelta: settlement.costUsdDelta,
        pricing: null,
        context,
      });
      if (resolved.source === 'sdk' && resolved.money) {
        if (residual && modelUsageTokenCount(settlement) > 0) {
          residual.source = resolved.source;
          residual.money = resolved.money;
          if (!usageTokenDeltasEqual(residual.deltas, tokens)) residual.unpriced = true;
        } else {
          perModel.push({ ...resolved, pricingModel: autoModelAlias.from, deltas: tokens, segments: [] });
        }
        actualMoney.push(resolved.money);
      }
    }
    if (!sdkRow && residual && residual.source !== 'sdk') residual.unpriced = true;
  }
  const actualByCurrency = sumMoneyByCurrency(actualMoney);
  return {
    actualByCurrency,
    turnMoney: actualByCurrency[0] ?? null,
    estimatedTurnMoney: sumMoneyByCurrency(estimatedMoney)[0] ?? null,
    perModel,
  };
}

export function resolveClaudeSubscriptionQuote(
  item: Pick<ResolvedModelCost, 'model' | 'pricingModel'>,
  lookup: (model: string) => ModelPriceQuote | undefined,
): ModelPriceQuote | undefined {
  const primary = lookup(item.pricingModel ?? item.model);
  if (!item.pricingModel || item.pricingModel === item.model || primary?.source === 'user-override') return primary;
  const selected = lookup(item.model);
  return selected?.source === 'user-override' ? selected : primary;
}

export function estimateClaudeSubscriptionTurnValue(
  perModel: ResolvedModelCost[],
  pricing: ModelPricingCatalog | null | undefined = undefined,
): RegionalMoney | null {
  const values: RegionalMoney[] = [];
  for (const item of perModel) {
    const pricingModel = item.pricingModel ?? item.model;
    if (!isAnthropicModel(pricingModel) || item.money?.amount) continue;
    const quote = resolveClaudeSubscriptionQuote(item, model =>
      getModelPriceQuote(pricing, 'anthropic', model, 'claude-code'),
    );
    if (!quote) continue;
    const segments = item.segments ?? [];
    const observed = sumTurnUsageSegments(segments);
    const complete = segments.length > 0 &&
      observed.inputTokens === item.deltas.inputTokens && observed.outputTokens === item.deltas.outputTokens &&
      observed.cacheReadTokens === item.deltas.cacheReadTokens && observed.cacheCreateTokens === item.deltas.cacheCreateTokens;
    const standardFallback = segments.every(segment =>
      (!segment.priceVariant || segment.priceVariant === 'standard') && !segment.ambiguousPriceVariant &&
      !segment.cacheCreate1hTokens,
    );
    const value = (complete && segments.every(segment => !segment.ambiguousPriceVariant)
      ? computePriceQuoteTurnMoney(item.deltas, quote, segments)
      : null) ?? (standardFallback
      ? computePriceQuoteTurnMoney({ ...item.deltas, requestBoundaryUnknown: true }, quote)
      : null);
    if (value && value.amount > 0) values.push(value);
  }
  return sumMoneyByCurrency(values)[0] ?? null;
}

export function claudeModelBilling(item: ResolvedModelCost, billing?: UsageBillingSource): UsageBillingSource {
  const billingSource = item.source === 'gateway' ? 'cindy-ai' : item.source === 'subscription'
    ? 'subscription' : billing?.billingSource;
  if (billingSource === 'subscription') {
    const effectiveModel = item.pricingModel ?? item.model;
    const bridge = effectiveModel.startsWith('chatgpt/') ? 'openai' : isExclusiveXaiModelId(effectiveModel) ? 'xai' : undefined;
    if (bridge && billing?.providerId !== bridge && item.source === 'subscription') {
      return { providerId: bridge, billingSource };
    }
    if (billing?.billingSource === 'subscription' && !billing.providerId) {
      return { providerId: bridge ?? 'anthropic', billingSource };
    }
  }
  return { ...(billingSource === billing?.billingSource ? billing : {}), billingSource };
}

export function buildClaudeTurnUsageDetails(
  usage:
    | {
        input_tokens?: number;
        output_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      }
    | undefined,
  deltas: ModelUsageDeltaEntry[] | undefined,
  fallbackModel: string,
  perModel?: ResolvedModelCost[],
  durationMs?: number,
  turnDurationMs?: number,
  billing?: UsageBillingSource,
  trace?: unknown,
  hasUnpricedUsage?: boolean,
): TurnUsageDetails | null {
  const hasModelUsageDeltas = Boolean(deltas && deltas.length > 0);
  const uniqueModels = hasModelUsageDeltas ? [...new Set(deltas!.map((delta) => delta.model))] : undefined;
  const perModelCost = perModel
    ?.filter(item => item.money && item.money.amount > 0)
    .map(item => ({ model: item.pricingModel ?? item.model, money: item.money!, ...claudeModelBilling(item, billing) }));
  return buildTurnUsageDetails({
    ...billing,
    inputTokens: hasModelUsageDeltas
      ? deltas?.reduce((sum, delta) => sum + delta.inputTokensDelta, 0)
      : usage?.input_tokens,
    outputTokens: hasModelUsageDeltas
      ? deltas?.reduce((sum, delta) => sum + delta.outputTokensDelta, 0)
      : usage?.output_tokens,
    cacheReadTokens: hasModelUsageDeltas
      ? deltas?.reduce((sum, delta) => sum + delta.cacheReadTokensDelta, 0)
      : usage?.cache_read_input_tokens,
    cacheCreateTokens: hasModelUsageDeltas
      ? deltas?.reduce((sum, delta) => sum + delta.cacheCreateTokensDelta, 0)
      : usage?.cache_creation_input_tokens,
    model: uniqueModels?.length === 1 ? uniqueModels[0] : hasModelUsageDeltas ? undefined : fallbackModel,
    models: uniqueModels,
    perModelTokens: perModel?.map(item => ({ model: item.pricingModel ?? item.model, ...item.deltas, ...claudeModelBilling(item, billing) })),
    perModelCost: perModelCost && perModelCost.length > 0 ? perModelCost : undefined,
    ...(hasUnpricedUsage || perModel?.some(item => item.unpriced && (!item.money || item.source === 'sdk'))
      ? { hasUnpricedUsage: true } : {}),
    durationMs,
    turnDurationMs,
    trace,
  });
}
