import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import {
  DEEPSEEK_TIME_OF_USE_SCHEDULE,
  resolveDeepSeekPricingPeriod,
} from '../../../shared/deepseekTimeOfUse';
import { providerReferencePriceQuote, subscriptionDirectPriceQuote } from '../../../shared/modelPriceQuote';

import type { ModelUsageDeltaEntry } from '../modelUsageDelta';
import { __resetActiveLedgerCurrencyForTesting, setActiveLedgerCurrency } from '../ledgerCurrency';
import {
  billingRouteForExplicitProvider,
  buildClaudeTurnUsageDetails,
  computePriceQuoteTurnMoney,
  computeGatewaySegmentedTurnCost,
  computeGatewayTurnCost,
  estimateClaudeSubscriptionTurnValue,
  isAnthropicModel,
  isOfficialAnthropicMessagesEndpoint,
  isOfficialAnthropicProviderConnection,
  normalizeModelIdForPricing,
  normalizeTurnUsageSegments,
  resolveClaudeTurnCostSinks,
  resolveOfficialAnthropicModelsForAgent,
  resolveTurnCost,
  type ResolvedModelCost,
  type TurnPricingContext,
} from '../turnCostCalculator';
import {
  type ModelPriceQuote,
  type ModelPricingCatalog,
  type RegionalMoney,
} from '../../../shared/regionalMoney';

const XD_GATEWAY: TurnPricingContext = {
  providerId: 'xd',
  billingRoute: 'xd-gateway',
  region: 'global',
};
const XD_GATEWAY_CN: TurnPricingContext = {
  providerId: 'xd',
  billingRoute: 'xd-gateway',
  region: 'cn',
};
const PROVIDER_API: TurnPricingContext = {
  providerId: 'anthropic',
  billingRoute: 'provider-api',
  region: 'global',
};
const SUBSCRIPTION: TurnPricingContext = {
  providerId: 'anthropic',
  billingRoute: 'subscription',
  region: 'global',
};

describe('Astra subscription reference estimates', () => {
  const astra = subscriptionDirectPriceQuote(
    'chatgpt/gpt-6-astra', BUNDLED_CATALOG.modelRegistry, 'codex', '2026-09-04',
  );
  const tokens = { inputTokens: 50_000, outputTokens: 100, cacheReadTokens: 200_000, cacheCreateTokens: 22_000 };

  it('uses the declared Fast tariff for native priority segments, including cache writes', () => {
    expect(astra?.source).toBe('subscription-reference');
    expect(computeGatewayTurnCost(tokens, astra)).toBeCloseTo(0.98);
    expect(computeGatewayTurnCost(tokens, astra, 'priority')).toBeCloseTo(1.96);
    expect(computeGatewayTurnCost(tokens, astra, 'fast')).toBeCloseTo(1.96);
    expect(computeGatewaySegmentedTurnCost([
      { ...tokens, priceVariant: 'standard' },
      { ...tokens, priceVariant: 'priority' },
    ], astra)).toBeCloseTo(2.94);
  });

  it('does not price Ultrafast usage using the Standard or Fast tariff', () => {
    const segments = normalizeTurnUsageSegments([{ ...tokens, priceVariant: 'ultrafast' }]);
    expect(segments?.[0]?.priceVariant).toBe('ultrafast');
    expect(computeGatewayTurnCost(tokens, astra, 'ultrafast')).toBeNull();
    expect(computeGatewaySegmentedTurnCost(segments, astra)).toBeNull();
  });

  it('keeps the subscription reference window bound for both tariffs', () => {
    const expanded = { ...tokens, inputTokens: tokens.inputTokens + 1 };
    expect(computeGatewayTurnCost(expanded, astra)).toBeNull();
    expect(computeGatewayTurnCost(expanded, astra, 'priority')).toBeNull();
  });

  it('does not borrow standard cache-write prices for an incomplete reference Fast tariff', () => {
    expect(astra?.priority).toBeDefined();
    const incomplete = { ...astra!, priority: { ...astra!.priority, cacheCreatePerMtok: undefined, inputTokenPriceBands: undefined } };
    expect(computeGatewayTurnCost(tokens, incomplete, 'priority')).toBeNull();
  });
});

function quote(
  modelId: string,
  inputPerMtok: number,
  outputPerMtok: number,
  overrides: Partial<ModelPriceQuote> = {},
): ModelPriceQuote {
  return {
    providerId: 'xd',
    modelId,
    currency: 'USD',
    source: 'gateway',
    approximate: false,
    inputPerMtok,
    outputPerMtok,
    ...overrides,
  };
}

function catalog(...quotes: ModelPriceQuote[]): ModelPricingCatalog {
  const result: ModelPricingCatalog = {};
  for (const item of quotes) {
    (result[item.providerId] ??= {})[item.modelId] = item;
  }
  return result;
}

function usdMoney(amount: number, kind: RegionalMoney['kind'] = 'actual-cost'): RegionalMoney {
  return {
    amount,
    currency: 'USD',
    approximate: kind === 'value-estimate',
    kind,
    ...(kind === 'value-estimate' ? { estimateReasons: ['subscription-value'] } : {}),
  };
}

function delta(model: string, values: Partial<ModelUsageDeltaEntry> = {}): ModelUsageDeltaEntry {
  return {
    model,
    costUsdDelta: 0,
    inputTokensDelta: 0,
    outputTokensDelta: 0,
    cacheReadTokensDelta: 0,
    cacheCreateTokensDelta: 0,
    ...values,
  };
}

function resolvedModel(
  model: string,
  deltas: Partial<ResolvedModelCost['deltas']> = {},
  money: RegionalMoney | null = null,
): ResolvedModelCost {
  return {
    model,
    money,
    source: 'subscription',
    deltas: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      ...deltas,
    },
  };
}

describe('model id and route helpers', () => {
  it('uses provider access semantics for explicit billing routes', () => {
    expect(billingRouteForExplicitProvider('openai', 'subscription')).toBe('subscription');
    expect(billingRouteForExplicitProvider('xai', 'subscription')).toBe('subscription');
    expect(billingRouteForExplicitProvider('anthropic', undefined)).toBe('subscription');
    expect(billingRouteForExplicitProvider('xd', 'managed')).toBe('xd-gateway');
    expect(billingRouteForExplicitProvider('custom-api', 'api')).toBe('provider-api');
    expect(billingRouteForExplicitProvider('custom-api', undefined)).toBe('provider-api');
    expect(billingRouteForExplicitProvider(null, null)).toBeNull();
  });

  it('normalizes model suffixes without dropping provider prefixes', () => {
    expect(normalizeModelIdForPricing('gpt-5.5[1m]')).toBe('gpt-5.5');
    expect(normalizeModelIdForPricing('codex/gpt-5.5[1m]')).toBe('codex/gpt-5.5');
    expect(normalizeModelIdForPricing('  claude-opus-4-8  ')).toBe('claude-opus-4-8');
    expect(normalizeModelIdForPricing('')).toBe('unknown');
    expect(normalizeModelIdForPricing(null)).toBe('unknown');
  });

  it('recognizes Anthropic families', () => {
    expect(isAnthropicModel('claude-sonnet-4-6')).toBe(true);
    expect(isAnthropicModel('sonnet')).toBe(true);
    expect(isAnthropicModel('gpt-5.5')).toBe(false);
  });

  it('keeps provider-reported cost-only segments', () => {
    expect(
      normalizeTurnUsageSegments([
        {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          costUsd: 0.25,
        },
      ]),
    ).toEqual([
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, costUsd: 0.25 },
    ]);
  });
});

describe('computeGatewayTurnCost', () => {
  it('returns null without a quote or a price for every used token bucket', () => {
    const tokens = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheCreateTokens: 1_000_000,
    };
    expect(computeGatewayTurnCost(tokens, undefined)).toBeNull();
    expect(computeGatewayTurnCost(tokens, quote('m', 2, 8))).toBeNull();
  });

  it('uses explicit cache read/write prices when present', () => {
    expect(
      computeGatewayTurnCost(
        {
          inputTokens: 1_000_000,
          outputTokens: 1_000_000,
          cacheReadTokens: 1_000_000,
          cacheCreateTokens: 1_000_000,
        },
        quote('m', 2, 8, { cacheReadPerMtok: 0.2, cacheCreatePerMtok: 2.5 }),
      ),
    ).toBeCloseTo(12.7);
  });

  it('uses the matching context-length band for all token classes', () => {
    expect(
      computeGatewayTurnCost(
        {
          inputTokens: 210_000,
          outputTokens: 10_000,
          cacheReadTokens: 20_000,
          cacheCreateTokens: 10_000,
        },
        quote('m', 2, 8, {
          cacheReadPerMtok: 0.2,
          cacheCreatePerMtok: 2.5,
          inputTokenPriceBands: [
            {
              minInputTokens: 200_001,
              inputPerMtok: 4,
              outputPerMtok: 12,
              cacheReadPerMtok: 0.4,
              cacheCreatePerMtok: 5,
            },
          ],
        }),
      ),
    ).toBeCloseTo(1.018);
  });

  it('does not extend a bounded provider reference beyond its published interval', () => {
    const boundedReference = quote('grok-code-fast', 0.2, 1.5, {
      providerId: 'xai',
      source: 'provider-reference',
      approximate: true,
      inputTokenPriceBands: [
        { minInputTokens: 0, maxInputTokens: 200_000, inputPerMtok: 0.2, outputPerMtok: 1.5 },
      ],
    });

    expect(
      computeGatewayTurnCost(
        { inputTokens: 199_999, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0 },
        boundedReference,
      ),
    ).not.toBeNull();
    expect(
      computeGatewayTurnCost(
        { inputTokens: 200_000, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0 },
        boundedReference,
      ),
    ).toBeNull();
  });

  it('selects long-context bands per request instead of from the turn aggregate', () => {
    const price = quote('m', 5, 30, {
      cacheReadPerMtok: 0.5,
      inputTokenPriceBands: [
        { minInputTokens: 272_001, inputPerMtok: 10, outputPerMtok: 45, cacheReadPerMtok: 1 },
      ],
    });
    const tenRequests = Array.from({ length: 10 }, (_, index) => ({
      id: `request-${index}`,
      inputTokens: 50_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
    }));
    expect(computeGatewaySegmentedTurnCost(tenRequests, price)).toBe(2.5);
    expect(
      computeGatewaySegmentedTurnCost(
        [{ inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }],
        price,
      ),
    ).toBe(5);
  });

  it('leaves a cumulative gap unpriced for request-size tariffs', () => {
    const baseline = quote('m', 5, 30);
    const banded = {
      ...baseline,
      inputTokenPriceBands: [{ minInputTokens: 272_001, inputPerMtok: 10, outputPerMtok: 45 }],
    };
    const gap = { inputTokens: 300_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
    const last = { ...gap, inputTokens: 150_000 };
    const totals = { ...gap, inputTokens: 450_000 };
    const segments = normalizeTurnUsageSegments([{ ...gap, requestBoundaryUnknown: true }, last]);

    expect(computePriceQuoteTurnMoney(totals, banded, segments)).toBeNull();
    expect(computePriceQuoteTurnMoney(totals, baseline, segments)?.amount).toBe(2.25);
    expect(computePriceQuoteTurnMoney(last, banded, [last])?.amount).toBe(0.75);
  });

  it('replays the audited Codex turn as 92 baseline requests for $1.3124601', () => {
    const price = quote('codex/gpt-5.6-sol', 5, 30, {
      cacheReadPerMtok: 0.5,
      costDiscount: 0.85,
      inputTokenPriceBands: [
        { minInputTokens: 272_001, inputPerMtok: 10, outputPerMtok: 45, cacheReadPerMtok: 1 },
      ],
    });
    const segments = Array.from({ length: 92 }, (_, index) => ({
      inputTokens: 7_987 + (index < 68 ? 1 : 0),
      cacheReadTokens: 86_234 + (index < 40 ? 1 : 0),
      outputTokens: 401 + (index < 61 ? 1 : 0),
      cacheCreateTokens: 0,
    }));
    const money = computePriceQuoteTurnMoney(
      {
        inputTokens: 734_872,
        cacheReadTokens: 7_933_568,
        outputTokens: 36_953,
        cacheCreateTokens: 0,
      },
      price,
      segments,
    );
    expect(money?.amount).toBeCloseTo(1.3124601, 9);
  });

  it('uses priority prices for Fast requests and refuses unsupported batch pricing', () => {
    const price = quote('m', 5, 30, {
      cacheReadPerMtok: 0.5,
      cacheCreatePerMtok: 6.25,
      priority: { inputPerMtok: 10, outputPerMtok: 60, cacheReadPerMtok: 1 },
    });
    const tokens = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheCreateTokens: 1_000_000,
    };
    expect(computeGatewayTurnCost(tokens, price, 'priority')).toBe(77.25);
    expect(computeGatewayTurnCost(tokens, price, 'fast')).toBe(77.25);
    expect(computeGatewayTurnCost(tokens, price, 'batch')).toBeNull();
  });
});

describe('computePriceQuoteTurnMoney', () => {
  const tokens = {
    inputTokens: 1_000_000,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
  };

  it('prices 1h cache writes at the declared 1h tariff and falls back to 5m when none is quoted', () => {
    const segments = normalizeTurnUsageSegments([{
      id: 'claude:1:__main__', model: 'claude-opus-5-5', priceVariant: 'standard', complete: true,
      inputTokens: 1_400, outputTokens: 501, cacheReadTokens: 0,
      cacheCreateTokens: 106_846, cacheCreate1hTokens: 106_846,
    }]);
    const totals = { inputTokens: 1_400, outputTokens: 501, cacheReadTokens: 0, cacheCreateTokens: 106_846 };
    const reference = providerReferencePriceQuote(
      'anthropic', 'claude-opus-5-5', BUNDLED_CATALOG.modelRegistry,
      { agent: 'claude-code', at: '2026-11-05' },
    );
    expect(computePriceQuoteTurnMoney(totals, reference, segments)?.amount).toBeCloseTo(0.870388, 6);
    const without1h = quote('claude-opus-5-5', 4, 20, { cacheCreatePerMtok: 5 });
    expect(computePriceQuoteTurnMoney(totals, without1h, segments)?.amount).toBeCloseTo(0.54985, 6);
  });

  it('only marks subscription estimates with the subscription-value reason', () => {
    expect(
      computePriceQuoteTurnMoney(
        tokens,
        quote('subscription-model', 2, 10, { source: 'subscription-reference', approximate: true }),
      )?.estimateReasons,
    ).toEqual(['subscription-value', 'reference-price']);
    for (const source of ['provider-reference', 'user-override'] as const) {
      expect(
        computePriceQuoteTurnMoney(
          tokens,
          quote('reference-model', 2, 10, { source, approximate: true }),
        )?.estimateReasons,
      ).toEqual(['reference-price']);
    }
  });

  it('estimates SuperGrok token value from xAI reference prices including cache reads', () => {
    const money = computePriceQuoteTurnMoney(
      {
        inputTokens: 179_300,
        outputTokens: 9_300,
        cacheReadTokens: 1_600_000,
        cacheCreateTokens: 0,
      },
      quote('grok-4.6', 2, 6, {
        providerId: 'xai',
        source: 'subscription-reference',
        approximate: true,
        cacheReadPerMtok: 0.5,
      }),
    );
    expect(money).toMatchObject({
      amount: 1.2144,
      currency: 'USD',
      approximate: true,
      kind: 'value-estimate',
    });
    expect(money?.estimateReasons).toEqual(['subscription-value', 'reference-price']);
  });
});

describe('resolveTurnCost', () => {
  it('XD route uses provider-scoped gateway pricing for every model family', () => {
    const pricing = catalog(quote('gpt-5.5', 2, 8), quote('claude-opus-4-8', 5, 25));
    const gpt = resolveTurnCost({
      rawModel: 'gpt-5.5[1m]',
      tokens: {
        inputTokens: 1_099_022,
        outputTokens: 2_319,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      },
      sdkCostDelta: 5.553085,
      pricing,
      context: XD_GATEWAY,
    });
    const claude = resolveTurnCost({
      rawModel: 'claude-opus-4-8[1m]',
      tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 99,
      pricing,
      context: XD_GATEWAY,
    });

    expect(gpt.source).toBe('gateway');
    expect(gpt.money?.amount).toBeCloseTo(2.216596, 5);
    expect(claude.source).toBe('gateway');
    expect(claude.money?.amount).toBe(5);
  });

  it('does not fall back from a missing codex budget SKU to the bare model price', () => {
    const result = resolveTurnCost({
      rawModel: 'codex/gpt-5.6-sol',
      tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      pricing: catalog(quote('gpt-5.6-sol', 5, 30, { costDiscount: 0.4 })),
      context: XD_GATEWAY,
    });
    expect(result.source).toBe('sdk-fallback');
    expect(result.money).toBeNull();
  });

  it('does not present an unquoted Gateway SDK estimate as actual spend', () => {
    __resetActiveLedgerCurrencyForTesting();
    const result = resolveTurnCost({
      rawModel: 'unknown-model',
      tokens: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 1.23,
      pricing: {},
      context: XD_GATEWAY,
    });
    expect(result.source).toBe('sdk-fallback');
    expect(result.money).toBeNull();
  });

  it('does not present SDK cost from an unknown route as local actual spend', () => {
    const result = resolveTurnCost({
      rawModel: 'unknown-model',
      tokens: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 1.23,
      pricing: null,
      context: { providerId: null, billingRoute: 'unknown', region: 'global' },
    });
    expect(result).toMatchObject({ source: 'sdk-fallback', money: null });
  });

  it('keeps an unquoted Gateway model unavailable even on a USD ledger', () => {
    const result = resolveTurnCost({
      rawModel: 'unquoted-model',
      tokens: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 1.23,
      pricing: catalog(quote('some-other-model', 3, 15)),
      context: XD_GATEWAY_CN,
    });
    expect(result.source).toBe('sdk-fallback');
    expect(result.money).toBeNull();
  });

  it('keeps SDK dollars on both USD and CNY ledgers', () => {
    const providerApiOnUsdLedger = resolveTurnCost({
      rawModel: 'gpt-4o',
      tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 2,
      pricing: catalog(quote('some-other-model', 3, 15)),
      context: { providerId: 'openai', billingRoute: 'provider-api', region: 'cn' },
    });
    expect(providerApiOnUsdLedger.money).toMatchObject({ amount: 2, currency: 'USD' });

    const providerApiOnCnyLedger = resolveTurnCost({
      rawModel: 'gpt-4o',
      tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 2,
      pricing: catalog(quote('some-other-model', 3, 15, { currency: 'CNY' })),
      context: { providerId: 'openai', billingRoute: 'provider-api', region: 'cn' },
    });
    expect(providerApiOnCnyLedger.money).toMatchObject({ currency: 'USD', amount: 2 });
  });

  it('omits the SDK USD fallback for a CNY-settled account (wrong currency, no discount)', () => {
    const result = resolveTurnCost({
      rawModel: 'unquoted-model',
      tokens: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 1.23,
      pricing: catalog(quote('some-other-model', 3, 15, { currency: 'CNY' })),
      context: XD_GATEWAY_CN,
    });
    expect(result.source).toBe('sdk-fallback');
    expect(result.money).toBeNull();
  });

  it('does not use the active ledger currency to legitimize a missing Gateway quote', () => {
    try {
      setActiveLedgerCurrency('USD');
      const result = resolveTurnCost({
        rawModel: 'unquoted-model',
        tokens: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 },
        sdkCostDelta: 1.23,
        pricing: {},
        context: XD_GATEWAY_CN,
      });
      expect(result.money).toBeNull();
    } finally {
      __resetActiveLedgerCurrencyForTesting();
    }
  });

  it('applies an ordinary Gateway model costDiscount exactly once', () => {
    const result = resolveTurnCost({
      rawModel: 'discounted-model',
      tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 99,
      pricing: catalog(quote('discounted-model', 2, 8, { currency: 'CNY', costDiscount: 0.75 })),
      context: XD_GATEWAY_CN,
    });
    expect(result.money).toMatchObject({ amount: 0.5, currency: 'CNY', approximate: false });
  });

  it('keeps a USD Gateway quote unconverted on a CN build (XD enterprise settles in USD)', () => {
    const result = resolveTurnCost({
      rawModel: 'gpt-5.5',
      tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      pricing: catalog(quote('gpt-5.5', 3, 15)),
      context: XD_GATEWAY_CN,
    });
    expect(result.source).toBe('gateway');
    expect(result.money).toMatchObject({
      amount: 3,
      currency: 'USD',
      approximate: false,
      kind: 'actual-cost',
    });
  });

  it('XD missing price with no SDK cost still resolves to null money', () => {
    const result = resolveTurnCost({
      rawModel: 'unknown-model',
      tokens: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, cacheCreateTokens: 0 },
      pricing: {},
      context: XD_GATEWAY,
    });
    expect(result.source).toBe('sdk-fallback');
    expect(result.money).toBeNull();
  });

  it('provider API route keeps the SDK USD fact exact — no regional conversion', () => {
    const result = resolveTurnCost({
      rawModel: 'claude-opus-4-8',
      tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 3,
      pricing: catalog(quote('claude-opus-4-8', 99, 99)),
      context: PROVIDER_API,
    });
    expect(result.source).toBe('sdk');
    expect(result.money).toEqual({
      amount: 3,
      currency: 'USD',
      approximate: false,
      kind: 'actual-cost',
    });
  });

  it('recomputes DeepSeek BYOK cost from cache-aware official pricing instead of SDK estimates', () => {
    const result = resolveTurnCost({
      rawModel: 'deepseek-v4-pro[1m]',
      tokens: {
        inputTokens: 2_000,
        outputTokens: 500,
        cacheReadTokens: 118_000,
        cacheCreateTokens: 0,
      },
      sdkCostDelta: 0.052635,
      pricing: catalog(
        quote('deepseek-v4-pro', 0.435, 0.87, {
          providerId: 'deepseek',
          cacheReadPerMtok: 0.003625,
          source: 'provider-reference',
          approximate: true,
        }),
      ),
      context: { providerId: 'deepseek', billingRoute: 'provider-api', region: 'global' },
    });

    expect(result).toMatchObject({
      model: 'deepseek-v4-pro',
      source: 'reference',
      money: { currency: 'USD', approximate: true, kind: 'value-estimate' },
    });
    expect(result.money?.amount).toBeCloseTo(0.00173275, 10);
  });

  it('keeps the DeepSeek SDK cost when token deltas are unavailable', () => {
    const result = resolveTurnCost({
      rawModel: 'deepseek-v4-pro',
      tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 0.052635,
      pricing: catalog(
        quote('deepseek-v4-pro', 0.435, 0.87, {
          providerId: 'deepseek',
          cacheReadPerMtok: 0.003625,
          source: 'provider-reference',
          approximate: true,
        }),
      ),
      context: { providerId: 'deepseek', billingRoute: 'provider-api', region: 'global' },
    });

    expect(result).toEqual({
      model: 'deepseek-v4-pro',
      source: 'sdk',
      money: { amount: 0.052635, currency: 'USD', approximate: false, kind: 'actual-cost' },
    });
  });

  it('does not fall back to the DeepSeek SDK estimate when request segments are incomplete', () => {
    const result = resolveTurnCost({
      rawModel: 'deepseek-v4-pro',
      tokens: {
        inputTokens: 2_000,
        outputTokens: 500,
        cacheReadTokens: 118_000,
        cacheCreateTokens: 0,
      },
      sdkCostDelta: 0.052635,
      pricing: catalog(
        quote('deepseek-v4-pro', 0.435, 0.87, {
          providerId: 'deepseek',
          cacheReadPerMtok: 0.003625,
          source: 'provider-reference',
          approximate: true,
        }),
      ),
      context: { providerId: 'deepseek', billingRoute: 'provider-api', region: 'global' },
      segments: [],
    });
    expect(result).toEqual({ model: 'deepseek-v4-pro', source: 'reference', money: null });
  });

  it.each([
    {
      providerId: 'custom-magpie',
      quoteSource: 'provider-reference' as const,
      expectedSource: 'reference' as const,
      expectedKind: 'value-estimate' as const,
      expectedAmount: 1.5,
    },
    {
      providerId: 'custom-proxy',
      quoteSource: 'user-override' as const,
      expectedSource: 'reference' as const,
      expectedKind: 'value-estimate' as const,
      expectedAmount: 1.5,
    },
    {
      providerId: 'anthropic',
      quoteSource: 'provider-reference' as const,
      expectedSource: 'sdk' as const,
      expectedKind: 'actual-cost' as const,
      expectedAmount: 9.99,
    },
    {
      providerId: 'anthropic',
      quoteSource: 'user-override' as const,
      expectedSource: 'reference' as const,
      expectedKind: 'value-estimate' as const,
      expectedAmount: 1.5,
    },
  ])(
    'applies quote precedence over sdkCostDelta for $providerId ($quoteSource)',
    ({ providerId, quoteSource, expectedSource, expectedKind, expectedAmount }) => {
      const result = resolveTurnCost({
        rawModel: 'claude-sonnet-4-6',
        tokens: {
          inputTokens: 100_000,
          outputTokens: 100_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
        },
        sdkCostDelta: 9.99,
        pricing: catalog(
          quote('claude-sonnet-4-6', 3, 12, {
            providerId,
            source: quoteSource,
            approximate: true,
          }),
        ),
        context: { providerId, billingRoute: 'provider-api', region: 'global' },
      });
      expect(result.source).toBe(expectedSource);
      expect(result.money).toMatchObject({
        amount: expectedAmount,
        currency: 'USD',
        kind: expectedKind,
      });
    },
  );

  it.each([
    {
      name: 'unpriced via opaqueModelId flag with tokens',
      tokens: { inputTokens: 10_000, outputTokens: 1_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
      opaqueModelId: true,
      opaqueModelIds: undefined,
      hasQuote: false,
      expectedAmount: null,
      expectedKind: undefined,
    },
    {
      name: 'unpriced via opaqueModelIds list without tokens',
      tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      opaqueModelId: undefined,
      opaqueModelIds: ['mix-group'],
      hasQuote: false,
      expectedAmount: null,
      expectedKind: undefined,
    },
    {
      name: 'priced opaqueModelId uses provider quote',
      tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      opaqueModelId: true,
      opaqueModelIds: undefined,
      hasQuote: true,
      expectedAmount: 2,
      expectedKind: 'value-estimate' as const,
    },
  ])('handles opaqueModelId billing guard ($name)', ({
    tokens,
    opaqueModelId,
    opaqueModelIds,
    hasQuote,
    expectedAmount,
    expectedKind,
  }) => {
    const result = resolveTurnCost({
      rawModel: 'mix-group[1m]',
      tokens,
      sdkCostDelta: 9.99,
      pricing: hasQuote
        ? catalog(
            quote('mix-group', 2, 10, {
              providerId: 'custom-magpie',
              source: 'provider-reference',
              approximate: true,
            }),
          )
        : null,
      context: {
        providerId: 'custom-magpie',
        billingRoute: 'provider-api',
        region: 'global',
        opaqueModelId,
        opaqueModelIds,
      },
    });
    expect(result).toMatchObject({ model: 'mix-group', source: 'reference' });
    if (expectedAmount === null) {
      expect(result.money).toBeNull();
    } else {
      expect(result.money).toMatchObject({ amount: expectedAmount, kind: expectedKind });
    }
  });

  it.each([
    {
      name: 'unpriced selected opaque route ignores distinct returned backend model and blocks SDK fallback',
      rawModel: 'claude-sonnet-4-6',
      selectedModel: 'magpie-mix',
      pricingCatalog: catalog(
        quote('claude-sonnet-4-6', 3, 15, {
          providerId: 'custom-magpie',
          source: 'provider-reference',
          approximate: true,
        }),
      ),
      expectedSource: 'reference' as const,
      expectedAmount: null,
      expectedKind: undefined,
    },
    {
      name: 'priced selected opaque route resolves quote by selectedModel despite distinct returned backend model',
      rawModel: 'claude-sonnet-4-6',
      selectedModel: 'magpie-mix',
      pricingCatalog: catalog(
        quote('magpie-mix', 2, 10, {
          providerId: 'custom-magpie',
          source: 'provider-reference',
          approximate: true,
        }),
      ),
      expectedSource: 'reference' as const,
      expectedAmount: 2,
      expectedKind: 'value-estimate' as const,
    },
    {
      name: 'non-opaque selected model on same provider retains SDK fallback when unpriced',
      rawModel: 'deepseek-chat',
      selectedModel: 'deepseek-chat',
      pricingCatalog: null,
      expectedSource: 'sdk' as const,
      expectedAmount: 9.99,
      expectedKind: 'actual-cost' as const,
    },
  ])(
    'evaluates opaque routing against selectedModel ($name)',
    ({ rawModel, selectedModel, pricingCatalog, expectedSource, expectedAmount, expectedKind }) => {
      const result = resolveTurnCost({
        rawModel,
        tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
        sdkCostDelta: 9.99,
        pricing: pricingCatalog,
        context: {
          providerId: 'custom-magpie',
          billingRoute: 'provider-api',
          region: 'global',
          selectedModel,
          opaqueModelIds: ['magpie-mix'],
        },
      });
      expect(result.model).toBe(rawModel);
      expect(result.source).toBe(expectedSource);
      if (expectedAmount === null) {
        expect(result.money).toBeNull();
      } else {
        expect(result.money).toMatchObject({ amount: expectedAmount, kind: expectedKind });
      }
    },
  );

  it('uses a provider reference or user override estimate when the SDK reports no cost', () => {
    const result = resolveTurnCost({
      rawModel: 'custom-model',
      tokens: {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      },
      sdkCostDelta: 0,
      pricing: catalog(
        quote('custom-model', 2, 10, {
          providerId: 'anthropic',
          source: 'user-override',
          approximate: true,
        }),
      ),
      context: PROVIDER_API,
    });
    expect(result.source).toBe('reference');
    expect(result.money).toMatchObject({
      amount: 3,
      currency: 'USD',
      approximate: true,
      kind: 'value-estimate',
    });
  });

  it('does not apply a Gateway discount to provider SDK cost facts', () => {
    try {
      setActiveLedgerCurrency('USD');
      const result = resolveTurnCost({
        rawModel: 'codex/gpt-5.5',
        tokens: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
        sdkCostDelta: 10,
        pricing: null,
        context: PROVIDER_API,
      });
      expect(result.money?.amount).toBe(10);
    } finally {
      __resetActiveLedgerCurrencyForTesting();
    }
  });

  it('subscription routes and inferred subscription model prefixes never become actual cost', () => {
    const byRoute = resolveTurnCost({
      rawModel: 'claude-opus-4-8',
      tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 5,
      pricing: null,
      context: SUBSCRIPTION,
    });
    const byPrefix = resolveTurnCost({
      rawModel: 'chatgpt/gpt-5.5',
      tokens: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
      sdkCostDelta: 5,
      pricing: null,
      context: { providerId: null, billingRoute: 'unknown', region: 'global' },
    });
    expect(byRoute).toMatchObject({ source: 'subscription', money: null });
    expect(byPrefix).toMatchObject({ source: 'subscription', money: null });
  });

  it('keeps explicit built-in OpenAI and xAI subscription sources out of actual spend', () => {
    for (const [providerId, rawModel] of [
      ['openai', 'chatgpt/gpt-5.5'],
      ['xai', 'xai/grok-4.5'],
    ] as const) {
      const result = resolveTurnCost({
        rawModel,
        tokens: {
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
        },
        sdkCostDelta: 5,
        pricing: null,
        context: {
          providerId,
          billingRoute: billingRouteForExplicitProvider(providerId, 'subscription')!,
          region: 'global',
        },
      });
      expect(result).toMatchObject({ source: 'subscription', money: null });
    }
  });

  it('lets an explicit provider API route price a custom xAI-prefixed model', () => {
    const result = resolveTurnCost({
      rawModel: 'xai/grok-4.5',
      tokens: {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      },
      sdkCostDelta: 0,
      pricing: catalog(
        quote('xai/grok-4.5', 2, 10, {
          providerId: 'vercel-ai-gateway',
          source: 'user-override',
          approximate: true,
        }),
      ),
      context: { providerId: 'vercel-ai-gateway', billingRoute: 'provider-api', region: 'global' },
    });

    expect(result.source).toBe('reference');
    expect(result.money).toMatchObject({
      amount: 3,
      currency: 'USD',
      approximate: true,
      kind: 'value-estimate',
    });
  });
});

describe('resolveClaudeTurnCostSinks', () => {
  it('sums structured per-model money using one billing route', () => {
    const pricing = catalog(quote('claude-opus-4-8', 5, 25), quote('gpt-5.5', 2, 8));
    const result = resolveClaudeTurnCostSinks(
      [
        delta('claude-opus-4-8[1m]', { inputTokensDelta: 1_000_000 }),
        delta('gpt-5.5[1m]', { inputTokensDelta: 1_000_000 }),
      ],
      pricing,
      XD_GATEWAY,
    );
    expect(result.turnMoney?.amount).toBe(7);
    expect(result.estimatedTurnMoney).toBeNull();
    expect(result.perModel.map((item) => item.money?.amount)).toEqual([5, 2]);
    expect(result.perModel.map((item) => item.source)).toEqual(['gateway', 'gateway']);
  });

  it('keeps quoted CN Gateway segments and omits unquoted SDK USD amounts', () => {
    const pricing = catalog(quote('claude-opus-4-8', 5, 25, { currency: 'CNY' }));
    const result = resolveClaudeTurnCostSinks(
      [
        delta('claude-opus-4-8', { inputTokensDelta: 1_000_000 }),
        delta('unquoted-model', { costUsdDelta: 2 }),
      ],
      pricing,
      XD_GATEWAY_CN,
    );
    expect(result.turnMoney).toMatchObject({ amount: 5, currency: 'CNY', kind: 'actual-cost' });
    expect(result.perModel.map((item) => item.money)).toEqual([
      expect.objectContaining({ currency: 'CNY', amount: 5 }),
      null,
    ]);
    expect(result.perModel.map((item) => item.source)).toEqual(['gateway', 'sdk-fallback']);
  });

  it('does not price a Claude turn whose request segment payload is incomplete', () => {
    const pricing = catalog(
      quote('gpt-5.5', 5, 30, {
        cacheReadPerMtok: 0.5,
        inputTokenPriceBands: [{ minInputTokens: 272_001, inputPerMtok: 10 }],
      }),
    );
    const result = resolveClaudeTurnCostSinks(
      [delta('gpt-5.5', { inputTokensDelta: 500_000 })],
      pricing,
      XD_GATEWAY,
      [],
      false,
    );
    expect(result.turnMoney).toBeNull();
    expect(result.perModel[0]?.segments).toEqual([]);
  });

  it('keeps observed Claude tokens when the first cumulative snapshot is unpriceable', () => {
    const result = resolveClaudeTurnCostSinks(
      [],
      catalog(quote('gpt-5.5', 5, 30, { cacheReadPerMtok: 0.5 })),
      XD_GATEWAY,
      [
        {
          model: 'gpt-5.5',
          inputTokens: 100,
          outputTokens: 25,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
        },
      ],
      false,
    );
    expect(result.turnMoney).toBeNull();
    expect(result.perModel).toMatchObject([
      {
        model: 'gpt-5.5',
        money: null,
        deltas: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheCreateTokens: 0 },
        segments: [],
      },
    ]);
  });

  it('prices completed Claude request segments while leaving only the residual unpriced', () => {
    const pricing = catalog(
      quote('gpt-5.5', 5, 30, {
        cacheReadPerMtok: 0.5,
        inputTokenPriceBands: [{ minInputTokens: 272_001, inputPerMtok: 10 }],
      }),
    );
    const result = resolveClaudeTurnCostSinks(
      [
        delta('gpt-5.5', {
          inputTokensDelta: 600_000,
          outputTokensDelta: 20_000,
        }),
      ],
      pricing,
      XD_GATEWAY,
      [
        {
          id: 'completed-request',
          model: 'gpt-5.5',
          inputTokens: 100_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
        {
          id: 'unfinished-request',
          model: 'gpt-5.5',
          inputTokens: 500_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: false,
        },
      ],
      false,
    );

    expect(result.turnMoney).toMatchObject({ amount: 0.8, kind: 'actual-cost' });
    expect(result.perModel).toHaveLength(2);
    expect(result.perModel[0]).toMatchObject({
      money: { amount: 0.8, kind: 'actual-cost' },
      deltas: { inputTokens: 100_000, outputTokens: 10_000 },
      segments: [{ id: 'completed-request', complete: true }],
    });
    expect(result.perModel[1]).toMatchObject({
      money: null,
      deltas: { inputTokens: 500_000, outputTokens: 10_000 },
      segments: [],
    });
  });

  it('keeps one provider request when a proxied response repeats its usage across cycles', () => {
    const pricing = catalog(quote('gpt-5.5', 5, 30, { cacheReadPerMtok: 0.5 }));
    const result = resolveClaudeTurnCostSinks(
      [delta('gpt-5.5', { inputTokensDelta: 1000, outputTokensDelta: 1, cacheReadTokensDelta: 50_000 })],
      pricing,
      XD_GATEWAY,
      [
        {
          model: 'gpt-5.5',
          inputTokens: 1000,
          outputTokens: 120,
          cacheReadTokens: 50_000,
          cacheCreateTokens: 0,
          complete: true,
        },
      ],
      false,
    );

    expect(result.perModel).toHaveLength(1);
    expect(result.perModel[0]?.deltas).toEqual({
      inputTokens: 1000,
      outputTokens: 120,
      cacheReadTokens: 50_000,
      cacheCreateTokens: 0,
    });
    expect(result.turnMoney?.amount).toBeCloseTo(0.0336);
  });

  it('returns null total when the route is subscription-only', () => {
    const result = resolveClaudeTurnCostSinks(
      [delta('claude-opus-4-8', { costUsdDelta: 4 })],
      null,
      SUBSCRIPTION,
    );
    expect(result.turnMoney).toBeNull();
    expect(result.estimatedTurnMoney).toBeNull();
    expect(result.perModel[0]).toMatchObject({ source: 'subscription', money: null });
  });

  it('keeps provider reference estimates out of actual spend', () => {
    const reference = quote('claude-opus-4-8', 5, 25, {
      providerId: 'anthropic',
      source: 'provider-reference',
      approximate: true,
    });
    const result = resolveClaudeTurnCostSinks(
      [delta('claude-opus-4-8', { inputTokensDelta: 1_000_000 })],
      catalog(reference),
      PROVIDER_API,
    );
    expect(result.turnMoney).toBeNull();
    expect(result.estimatedTurnMoney).toMatchObject({ amount: 5, kind: 'value-estimate' });
  });

  it('does not mix a reference estimate into an actual SDK cost total', () => {
    const pricing = catalog(
      quote('claude-opus-4-8', 5, 25, {
        providerId: 'anthropic',
        source: 'provider-reference',
        approximate: true,
      }),
    );
    const result = resolveClaudeTurnCostSinks(
      [
        delta('claude-opus-4-8', { inputTokensDelta: 1_000_000 }),
        delta('other-model', { costUsdDelta: 2 }),
      ],
      pricing,
      PROVIDER_API,
    );
    expect(result.turnMoney).toMatchObject({ amount: 2, kind: 'actual-cost' });
    expect(result.estimatedTurnMoney).toMatchObject({ amount: 5, kind: 'value-estimate' });
  });
});

describe('subscription value and usage details', () => {
  it('estimates Anthropic subscription value from USD reference pricing', () => {
    const pricing = catalog(
      quote('claude-opus-4-8', 5, 25, {
        providerId: 'anthropic',
        source: 'provider-reference',
        approximate: true,
        cacheReadPerMtok: 0.5,
        cacheCreatePerMtok: 6.25,
      }),
    );
    const value = estimateClaudeSubscriptionTurnValue(
      [resolvedModel('claude-opus-4-8', { inputTokens: 1_000_000, outputTokens: 200_000 })],
      pricing,
    );
    expect(value).toMatchObject({
      amount: 10,
      currency: 'USD',
      approximate: true,
      kind: 'value-estimate',
    });
  });

  it('keeps estimates for Claude family aliases and dated wire ids', () => {
    const pricing = catalog(
      quote('claude-opus-4-8', 5, 25, {
        providerId: 'anthropic',
        source: 'provider-reference',
        approximate: true,
      }),
      quote('claude-sonnet-4-6', 3, 15, {
        providerId: 'anthropic',
        source: 'provider-reference',
        approximate: true,
      }),
    );
    expect(
      estimateClaudeSubscriptionTurnValue(
        [resolvedModel('opus', { inputTokens: 1_000_000 })],
        pricing,
      ),
    ).toMatchObject({ amount: 5, kind: 'value-estimate' });
    expect(
      estimateClaudeSubscriptionTurnValue(
        [resolvedModel('claude-sonnet-4-6-20260701', { inputTokens: 1_000_000 })],
        pricing,
      ),
    ).toMatchObject({ amount: 3, kind: 'value-estimate' });
  });

  it('prefers an agent-specific user override for a bare Claude family alias', () => {
    const canonical = 'claude-sonnet-4-6';
    const reference = quote(canonical, 3, 15, {
      providerId: 'anthropic',
      source: 'provider-reference',
      approximate: true,
    });
    const override = quote(canonical, 9, 45, {
      providerId: 'anthropic',
      source: 'user-override',
      approximate: true,
    });
    const pricing = {
      anthropic: { [canonical]: reference, [`${canonical}\u0000claude-code`]: override },
    };

    expect(
      estimateClaudeSubscriptionTurnValue(
        [resolvedModel('sonnet', { inputTokens: 1_000_000 })],
        pricing,
      ),
    ).toMatchObject({ amount: 9, kind: 'value-estimate' });
  });

  it('does not estimate non-Anthropic, already-costed, unknown, or zero-token entries', () => {
    expect(
      estimateClaudeSubscriptionTurnValue(
        [
          resolvedModel('gpt-5.5', { inputTokens: 1_000_000 }),
          resolvedModel('claude-opus-4-8', { inputTokens: 1_000_000 }, usdMoney(1)),
          resolvedModel('claude-unknown-9', { inputTokens: 1_000_000 }),
        ],
        {},
      ),
    ).toBeNull();
    expect(
      estimateClaudeSubscriptionTurnValue([resolvedModel('claude-opus-4-8')], {}),
    ).toBeNull();
  });

  it('uses per-request segments for 1h cache writes and fast pricing in subscription estimates and falls back on empty segments', () => {
    const pricing: ModelPricingCatalog = {
      anthropic: {
        'claude-opus-5-5': {
          providerId: 'anthropic',
          modelId: 'claude-opus-5-5',
          currency: 'USD',
          source: 'provider-reference',
          approximate: true,
          inputPerMtok: 4,
          outputPerMtok: 20,
          cacheReadPerMtok: 0.2,
          cacheCreatePerMtok: 5,
          cacheCreate1hPerMtok: 8,
          priority: {
            inputPerMtok: 8,
            outputPerMtok: 40,
            cacheReadPerMtok: 0.4,
            cacheCreatePerMtok: 10,
            cacheCreate1hPerMtok: 16,
          },
        },
      },
    };
    const with1hSegment: ResolvedModelCost = {
      ...resolvedModel('claude-opus-5-5', {
        inputTokens: 1_000_000,
        cacheCreateTokens: 1_000_000,
      }),
      segments: [{
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 1_000_000,
        cacheCreate1hTokens: 1_000_000,
      }],
    };
    expect(estimateClaudeSubscriptionTurnValue([with1hSegment], pricing)).toMatchObject({
      amount: 12,
      currency: 'USD',
      kind: 'value-estimate',
    });

    const withFastSegment: ResolvedModelCost = {
      ...resolvedModel('claude-opus-5-5', { inputTokens: 1_000_000 }),
      segments: [{
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        priceVariant: 'fast',
      }],
    };
    expect(estimateClaudeSubscriptionTurnValue([withFastSegment], pricing)).toMatchObject({
      amount: 8,
      currency: 'USD',
      kind: 'value-estimate',
    });

    const withEmptySegments: ResolvedModelCost = {
      ...resolvedModel('claude-opus-5-5', { inputTokens: 1_000_000 }),
      segments: [],
    };
    expect(estimateClaudeSubscriptionTurnValue([withEmptySegments], pricing)).toMatchObject({
      amount: 4,
      currency: 'USD',
      kind: 'value-estimate',
    });
    const [fast] = withFastSegment.segments!;
    const partial = { ...fast!, inputTokens: 200_000 };
    expect(estimateClaudeSubscriptionTurnValue([{ ...withFastSegment, segments: [{ ...partial, priceVariant: 'standard' }] }], pricing))
      .toMatchObject({ amount: 4, kind: 'value-estimate' });
    expect(estimateClaudeSubscriptionTurnValue([{ ...withFastSegment, segments: [partial] }], pricing)).toBeNull();
  });

  it('builds token totals and structured per-model costs from model deltas', () => {
    const deltas = [
      delta('claude-opus-4-8', {
        inputTokensDelta: 100,
        outputTokensDelta: 800,
        cacheReadTokensDelta: 1_000,
      }),
      delta('claude-haiku-4-5', {
        inputTokensDelta: 33,
        outputTokensDelta: 9_099,
        cacheCreateTokensDelta: 250,
      }),
    ];
    const details = buildClaudeTurnUsageDetails(
      { input_tokens: 1, output_tokens: 2 },
      deltas,
      'fallback',
      [
        resolvedModel('claude-opus-4-8', { inputTokens: 100, outputTokens: 800, cacheReadTokens: 1_000 }, usdMoney(0.94)),
        resolvedModel('claude-haiku-4-5', { inputTokens: 33, outputTokens: 9_099, cacheCreateTokens: 250 }),
      ],
    );
    expect(details).toMatchObject({
      inputTokens: 133,
      outputTokens: 9_899,
      cacheReadTokens: 1_000,
      cacheCreateTokens: 250,
      models: ['claude-opus-4-8', 'claude-haiku-4-5'],
    });
    expect(details?.perModelCost).toEqual([
      { model: 'claude-opus-4-8', money: usdMoney(0.94), billingSource: 'subscription' },
    ]);
    expect(details?.perModelTokens).toEqual([
      expect.objectContaining({ model: 'claude-opus-4-8', outputTokens: 800, cacheReadTokens: 1000 }),
      expect.objectContaining({ model: 'claude-haiku-4-5', outputTokens: 9099, cacheCreateTokens: 250 }),
    ]);
  });

  it('keeps generation and full-turn durations separate', () => {
    const details = buildClaudeTurnUsageDetails(
      { input_tokens: 10, output_tokens: 25 },
      undefined,
      'claude-opus-4-8',
      undefined,
      1_250,
      8_500,
    );
    expect(details).toMatchObject({ durationMs: 1_250, turnDurationMs: 8_500 });
  });
});
describe('enterprise BYOK reported SDK costs', () => {
  it('keeps a captured managed turn out of actual spend after logout clears the catalog', () => {
    expect(
      resolveTurnCost({
        rawModel: 'deepseek-flash',
        tokens: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0 },
        sdkCostDelta: 0.23,
        pricing: {},
        context: {
          providerId: 'byok-removed-provider',
          billingRoute: 'provider-api',
          region: 'global',
          accessKind: 'managed',
        },
      }),
    ).toEqual({ model: 'deepseek-flash', money: null, source: 'reference' });
  });
});

describe('PR #11464 Codex P2 regressions', () => {
  it.each([
    { baseUrl: 'https://api.anthropic.com', wireProtocol: undefined, requestPath: undefined, expected: true },
    { baseUrl: 'https://api.anthropic.com/v1/', wireProtocol: 'anthropic-messages' as const, requestPath: '/v1/messages', expected: true },
    { baseUrl: 'https://relay.example', wireProtocol: 'anthropic-messages' as const, requestPath: undefined, expected: false },
    { baseUrl: 'https://api.anthropic.com/proxy', wireProtocol: 'anthropic-messages' as const, requestPath: undefined, expected: false },
    { baseUrl: 'https://api.anthropic.com.evil.com', wireProtocol: 'anthropic-messages' as const, requestPath: undefined, expected: false },
    { baseUrl: 'http://api.anthropic.com', wireProtocol: 'anthropic-messages' as const, requestPath: undefined, expected: false },
    { baseUrl: 'https://api.anthropic.com:8443', wireProtocol: 'anthropic-messages' as const, requestPath: undefined, expected: false },
    { baseUrl: 'https://user@api.anthropic.com', wireProtocol: 'anthropic-messages' as const, requestPath: undefined, expected: false },
    { baseUrl: 'https://api.anthropic.com', wireProtocol: 'openai-chat' as const, requestPath: undefined, expected: false },
    { baseUrl: 'https://api.anthropic.com', wireProtocol: 'anthropic-messages' as const, requestPath: '/proxy/messages', expected: false },
  ])('verifies official Anthropic Messages endpoint %j', ({ baseUrl, wireProtocol, requestPath, expected }) => {
    expect(isOfficialAnthropicMessagesEndpoint({ baseUrl, wireProtocol, requestPath })).toBe(expected);
  });

  it('respects per-model route overrides alongside official Anthropic defaults', () => {
    const provider = {
      id: 'anthropic-work',
      routing: {
        'claude-code': { upstream: 'https://api.anthropic.com', wireProtocol: 'anthropic-messages' as const },
        codex: { upstream: 'https://api.anthropic.com', wireProtocol: 'anthropic-messages' as const },
      },
      models: {
        'claude-code': [
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', catalogPresetId: 'anthropic-api' },
          {
            id: 'relay-opus',
            name: 'Relay Opus',
            catalogPresetId: 'anthropic-api',
            route: { baseUrl: 'https://relay.example', wireProtocol: 'anthropic-messages' as const },
          },
        ],
      },
    };
    expect(isOfficialAnthropicProviderConnection('anthropic-work', provider, 'claude-code', 'claude-sonnet-4-6')).toBe(true);
    expect(isOfficialAnthropicProviderConnection('anthropic-work', provider, 'claude-code', 'relay-opus')).toBe(false);
    expect(resolveOfficialAnthropicModelsForAgent(provider, 'anthropic-work', 'claude-code')).toEqual({
      officialAnthropicApi: true,
      officialAnthropicModels: { 'relay-opus': false },
    });
  });

  it('treats official non-default Anthropic connections like anthropic for SDK vs reference pricing while keeping relays on quotes', () => {
    const tokens = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
    const pricing = catalog(
      quote('claude-sonnet-4-6', 3, 15, { providerId: 'anthropic-work', source: 'provider-reference', approximate: true }),
      quote('relay-opus', 4, 20, { providerId: 'anthropic-work', source: 'provider-reference', approximate: true }),
      quote('claude-sonnet-4-6', 3, 15, { providerId: 'anthropic-api', source: 'provider-reference', approximate: true }),
    );
    expect(
      resolveTurnCost({
        rawModel: 'claude-sonnet-4-6',
        tokens,
        sdkCostDelta: 2.75,
        pricing,
        context: {
          providerId: 'anthropic-work',
          billingRoute: 'provider-api',
          region: 'global',
          officialAnthropicApi: true,
          officialAnthropicModels: { 'relay-opus': false },
        },
      }),
    ).toEqual({
      model: 'claude-sonnet-4-6',
      money: { amount: 2.75, currency: 'USD', approximate: false, kind: 'actual-cost' },
      source: 'sdk',
    });
    expect(
      resolveTurnCost({
        rawModel: 'relay-opus',
        tokens,
        sdkCostDelta: 2.75,
        pricing,
        context: {
          providerId: 'anthropic-work',
          billingRoute: 'provider-api',
          region: 'global',
          officialAnthropicApi: true,
          officialAnthropicModels: { 'relay-opus': false },
        },
      }),
    ).toMatchObject({
      model: 'relay-opus',
      money: { amount: 4, kind: 'value-estimate' },
      source: 'reference',
    });
    expect(
      resolveTurnCost({
        rawModel: 'claude-sonnet-4-6',
        tokens,
        sdkCostDelta: 2.75,
        pricing,
        context: {
          providerId: 'anthropic-api',
          billingRoute: 'provider-api',
          region: 'global',
          officialAnthropicApi: false,
        },
      }),
    ).toMatchObject({
      model: 'claude-sonnet-4-6',
      money: { amount: 3, kind: 'value-estimate' },
      source: 'reference',
    });
  });

  it('scopes selectedModel and opaqueModelId to main-request segments without affecting subagent models', () => {
    const pricing = catalog(
      quote('magpie-mix', 2, 10, { providerId: 'custom-magpie', source: 'provider-reference', approximate: true }),
      quote('claude-haiku-4-5', 1, 5, { providerId: 'custom-magpie', source: 'provider-reference', approximate: true }),
    );
    const result = resolveClaudeTurnCostSinks(
      [
        delta('claude-sonnet-4-6', { inputTokensDelta: 1_000_000, costUsdDelta: 9.99 }),
        delta('claude-haiku-4-5', { inputTokensDelta: 500_000, costUsdDelta: 0.55 }),
      ],
      pricing,
      {
        providerId: 'custom-magpie',
        billingRoute: 'provider-api',
        region: 'global',
        selectedModel: 'magpie-mix',
        opaqueModelId: true,
        opaqueModelIds: ['magpie-mix'],
      },
      [
        {
          id: 'claude:1:__main__',
          model: 'claude-sonnet-4-6',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
        {
          id: 'claude:2:toolu_1',
          model: 'claude-haiku-4-5',
          inputTokens: 500_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
      ],
      true,
    );
    expect(result.turnMoney).toBeNull();
    expect(result.estimatedTurnMoney?.amount).toBeCloseTo(2.5, 8);
    expect(result.perModel).toMatchObject([
      { model: 'claude-sonnet-4-6', source: 'reference', money: { amount: 2, kind: 'value-estimate' } },
      { model: 'claude-haiku-4-5', source: 'reference', money: { amount: 0.5, kind: 'value-estimate' } },
    ]);
  });

  it('separates opaque main usage from an unquoted subagent model and same-model backend collisions', () => {
    const distinctResult = resolveClaudeTurnCostSinks(
      [
        delta('claude-sonnet-4-6', { inputTokensDelta: 1_000_000, costUsdDelta: 9.99 }),
        delta('claude-haiku-4-5', { inputTokensDelta: 500_000, costUsdDelta: 0.4 }),
      ],
      {},
      {
        providerId: 'custom-magpie',
        billingRoute: 'provider-api',
        region: 'global',
        selectedModel: 'magpie-mix',
        opaqueModelId: true,
        opaqueModelIds: ['magpie-mix'],
      },
      [
        {
          id: 'claude:1:__main__',
          model: 'claude-sonnet-4-6',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
        {
          id: 'claude:2:toolu_1',
          model: 'claude-haiku-4-5',
          inputTokens: 500_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
      ],
      true,
    );
    expect(distinctResult.perModel).toMatchObject([
      { model: 'claude-sonnet-4-6', money: null, source: 'reference' },
      { model: 'claude-haiku-4-5', money: { amount: 0.4, kind: 'actual-cost' }, source: 'sdk' },
    ]);

    const collisionPricing = catalog(
      quote('magpie-mix', 2, 10, { providerId: 'custom-magpie', source: 'provider-reference', approximate: true }),
      quote('claude-sonnet-4-6', 3, 15, { providerId: 'custom-magpie', source: 'provider-reference', approximate: true }),
    );
    const collisionResult = resolveClaudeTurnCostSinks(
      [delta('claude-sonnet-4-6', { inputTokensDelta: 2_000_000, costUsdDelta: 9.99 })],
      collisionPricing,
      {
        providerId: 'custom-magpie',
        billingRoute: 'provider-api',
        region: 'global',
        selectedModel: 'magpie-mix',
        opaqueModelId: true,
        opaqueModelIds: ['magpie-mix'],
      },
      [
        {
          id: 'claude:1:__main__',
          model: 'claude-sonnet-4-6',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
        {
          id: 'claude:2:toolu_1',
          model: 'claude-sonnet-4-6',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
      ],
      true,
    );
    expect(collisionResult.estimatedTurnMoney?.amount).toBeCloseTo(5, 8);
    expect(collisionResult.perModel.map((entry) => entry.money?.amount)).toEqual([2, 3]);
    expect(
      buildClaudeTurnUsageDetails(
        undefined,
        [delta('claude-sonnet-4-6', { inputTokensDelta: 2_000_000 })],
        'fallback',
        collisionResult.perModel,
      )?.model,
    ).toBe('claude-sonnet-4-6');
    expect(
      buildClaudeTurnUsageDetails(
        undefined,
        [delta('claude-sonnet-4-6', { inputTokensDelta: 2_000_000 })],
        'fallback',
        collisionResult.perModel,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      )?.hasUnpricedUsage,
    ).toBe(true);
  });
});

describe('properties from fix history', () => {
  const tokenArb = fc.nat(2_000_000);
  const tokensArb = fc.record({
    inputTokens: tokenArb,
    outputTokens: tokenArb,
    cacheReadTokens: tokenArb,
    cacheCreateTokens: tokenArb,
  }).chain((tokens) => fc.nat(tokens.cacheCreateTokens).map((oneHour) => ({ ...tokens, cacheCreate1hTokens: oneHour })));
  const priceArb = fc.integer({ min: 0, max: 10_000 }).map((cents) => cents / 100);
  const flatQuoteArb = fc.record({
    inputPerMtok: priceArb,
    outputPerMtok: priceArb,
    cacheReadPerMtok: priceArb,
    cacheCreatePerMtok: priceArb,
    cacheCreate1hPerMtok: fc.option(priceArb, { nil: undefined }),
  }).map((prices): ModelPriceQuote => ({
    providerId: 'byok-acme',
    modelId: 'm',
    currency: 'USD',
    source: 'gateway',
    approximate: false,
    ...prices,
  }));
  const close = (actual: number | null, expected: number) => {
    expect(actual).not.toBeNull();
    expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(1e-11 * Math.max(1, Math.abs(expected)));
  };

  it('1h cache writes cost exactly their own price difference over 5m writes (1a3c99cf91b)', () => {
    fc.assert(
      fc.property(tokensArb, flatQuoteArb, (tokens, quote) => {
        const allFiveMinute = computeGatewayTurnCost({ ...tokens, cacheCreate1hTokens: 0 }, quote);
        const split = computeGatewayTurnCost(tokens, quote);
        const oneHourPrice = quote.cacheCreate1hPerMtok ?? (quote.cacheCreatePerMtok as number);
        close(split, (allFiveMinute as number)
          + tokens.cacheCreate1hTokens * (oneHourPrice - (quote.cacheCreatePerMtok as number)) / 1_000_000);
        close(computeGatewayTurnCost({ ...tokens, cacheCreate1hTokens: tokens.cacheCreateTokens + 1_000 }, quote),
          computeGatewayTurnCost({ ...tokens, cacheCreate1hTokens: tokens.cacheCreateTokens }, quote) as number);
      }),
      { seed: 0x6a01, numRuns: 200 },
    );
  });

  it('band-free quotes are additive, monotone and segment-invariant (57ea397951d)', () => {
    fc.assert(
      fc.property(fc.array(tokensArb, { minLength: 1, maxLength: 4 }), flatQuoteArb, (segments, quote) => {
        const perSegment = segments.map((segment) => computeGatewayTurnCost(segment, quote) as number);
        for (const amount of perSegment) expect(amount).toBeGreaterThanOrEqual(0);
        const summed = segments.reduce((sum, segment) => ({
          inputTokens: sum.inputTokens + segment.inputTokens,
          outputTokens: sum.outputTokens + segment.outputTokens,
          cacheReadTokens: sum.cacheReadTokens + segment.cacheReadTokens,
          cacheCreateTokens: sum.cacheCreateTokens + segment.cacheCreateTokens,
          cacheCreate1hTokens: sum.cacheCreate1hTokens + segment.cacheCreate1hTokens,
        }));
        const total = perSegment.reduce((sum, amount) => sum + amount, 0);
        close(computeGatewayTurnCost(summed, quote), total);
        close(computeGatewaySegmentedTurnCost(segments, quote), total);
        for (const amount of perSegment) expect(total + 1e-12).toBeGreaterThanOrEqual(amount);
      }),
      { seed: 0x6a02, numRuns: 200 },
    );
  });

  it('cumulative usage with unknown request boundaries never guesses a price band (7c48fd129a2)', () => {
    fc.assert(
      fc.property(
        tokensArb,
        flatQuoteArb,
        fc.integer({ min: 1, max: 400_000 }),
        priceArb,
        (tokens, quote, threshold, bandPrice) => {
          const banded: ModelPriceQuote = {
            ...quote,
            inputTokenPriceBands: [{ minInputTokens: threshold, inputPerMtok: bandPrice, outputPerMtok: bandPrice }],
          };
          expect(computeGatewayTurnCost({ ...tokens, requestBoundaryUnknown: true }, banded)).toBeNull();
          close(computeGatewayTurnCost({ ...tokens, requestBoundaryUnknown: true }, quote),
            computeGatewayTurnCost(tokens, quote) as number);
        },
      ),
      { seed: 0x6a03, numRuns: 150 },
    );
  });

  it('gateway and BYOK reference discounts scale the bill by exactly (1 - discount) (ab06696ebdb)', () => {
    fc.assert(
      fc.property(
        tokensArb,
        flatQuoteArb,
        fc.constantFrom('gateway', 'provider-reference', 'subscription-reference', 'user-override'),
        fc.oneof(fc.stringMatching(/^byok-[a-z0-9]{1,6}$/), fc.constantFrom('openai', 'deepseek', 'xd')),
        fc.integer({ min: 1, max: 100 }).map((percent) => percent / 100),
        (tokens, quote, source, providerId, costDiscount) => {
          const listPrice = computePriceQuoteTurnMoney(tokens, { ...quote, source, providerId });
          const discounted = computePriceQuoteTurnMoney(tokens, { ...quote, source, providerId, costDiscount });
          expect(listPrice).not.toBeNull();
          const applies = source === 'gateway' || (source === 'provider-reference' && providerId.startsWith('byok-'));
          close(discounted?.amount ?? null, (listPrice as RegionalMoney).amount * (applies ? 1 - costDiscount : 1));
          expect(discounted?.amount).toBeGreaterThanOrEqual(0);
        },
      ),
      { seed: 0x6a04, numRuns: 200 },
    );
  });

  it('normalizing usage segments is idempotent and only keeps finite non-negative buckets (57ea397951d, 1a3c99cf91b)', () => {
    const rawNumber = fc.oneof(fc.nat(1_000_000), fc.double(), fc.constantFrom(-1, Number.NaN, Infinity), fc.string({ maxLength: 3 }));
    fc.assert(
      fc.property(
        fc.array(fc.oneof(
          fc.record({
            inputTokens: rawNumber,
            outputTokens: rawNumber,
            cacheReadTokens: rawNumber,
            cacheCreateTokens: rawNumber,
            cacheCreate1hTokens: rawNumber,
            costUsd: rawNumber,
          }, { requiredKeys: [] }),
          fc.constantFrom(null, 'segment', [1]),
        ), { maxLength: 6 }),
        (raw) => {
          const segments = normalizeTurnUsageSegments(raw);
          expect(normalizeTurnUsageSegments(segments)).toEqual(segments);
          for (const segment of segments) {
            const buckets = [segment.inputTokens, segment.outputTokens, segment.cacheReadTokens, segment.cacheCreateTokens];
            for (const value of buckets) expect(Number.isFinite(value) && value >= 0).toBe(true);
            expect(buckets.some((value) => value > 0) || (segment.costUsd ?? 0) > 0).toBe(true);
            expect(segment.cacheCreate1hTokens ?? 0).toBeLessThanOrEqual(segment.cacheCreateTokens);
          }
        },
      ),
      { seed: 0x6a05, numRuns: 200 },
    );
  });

  it('accepts a bounded request model and drops invalid pricing identities', () => {
    const tokens = { inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
    const rows = normalizeTurnUsageSegments([
      { ...tokens, model: 'served', requestModel: '  byok-company/model  ', extra: 'ignored' },
      { ...tokens, requestModel: 'x'.repeat(513) },
      { ...tokens, requestModel: 42 },
    ]);
    expect(rows[0]).toMatchObject({ model: 'served', requestModel: 'byok-company/model' });
    expect(rows[0]).not.toHaveProperty('extra');
    expect(rows[1]).not.toHaveProperty('requestModel');
    expect(rows[2]).not.toHaveProperty('requestModel');
  });

  it('preserves valid requestedAt and drops invalid timestamps in normalizeTurnUsageSegments', () => {
    const tokens = { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
    const validTs = Date.parse('2026-12-22T11:59:59+08:00');
    const rows = normalizeTurnUsageSegments([
      { ...tokens, requestedAt: validTs },
      { ...tokens, requestedAt: 0 },
      { ...tokens, requestedAt: -100 },
      { ...tokens, requestedAt: Number.NaN },
      { ...tokens, requestedAt: '2026-12-22T11:59:59+08:00' },
    ]);
    expect(rows[0].requestedAt).toBe(validTs);
    expect(rows[1]).not.toHaveProperty('requestedAt');
    expect(rows[2]).not.toHaveProperty('requestedAt');
    expect(rows[3]).not.toHaveProperty('requestedAt');
    expect(rows[4]).not.toHaveProperty('requestedAt');
  });
});

describe('DeepSeek custom time-of-use pricing', () => {
  it('classifies Beijing weekday peak windows, off-peak hours, weekends, and Chinese statutory holidays', () => {
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-22T08:59:59+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-22T09:00:00+08:00'))).toBe('peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-22T11:59:59+08:00'))).toBe('peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-22T12:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-22T13:59:59+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-22T14:00:00+08:00'))).toBe('peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-22T17:59:59+08:00'))).toBe('peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-22T18:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-26T10:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-12-27T15:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2026-10-01T10:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2027-02-05T10:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2027-02-08T10:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2027-02-14T10:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2027-06-09T10:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2027-06-10T10:00:00+08:00'))).toBe('peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2027-09-15T10:00:00+08:00'))).toBe('off-peak');
    expect(resolveDeepSeekPricingPeriod(Date.parse('2027-09-16T10:00:00+08:00'))).toBe('peak');
    expect(resolveDeepSeekPricingPeriod(Number.NaN)).toBeNull();
  });

  it('prices cross-boundary requests in one turn by each request dispatch timestamp', () => {
    const customQuote: ModelPriceQuote = {
      providerId: 'deepseek',
      modelId: 'deepseek-v4-pro',
      currency: 'CNY',
      source: 'user-override',
      approximate: true,
      inputPerMtok: 3,
      outputPerMtok: 9,
      cacheReadPerMtok: 0.3,
      cacheCreatePerMtok: 0.6,
      timeOfUse: {
        schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
        offPeak: {
          inputPerMtok: 1.2,
          outputPerMtok: 4.5,
          cacheReadPerMtok: 0.1,
          cacheCreatePerMtok: 0.2,
        },
      },
    };
    const peakSegment = {
      id: 'req-1',
      inputTokens: 100_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      requestedAt: Date.parse('2026-12-22T11:59:59+08:00'),
    };
    const offPeakSegment = {
      id: 'req-2',
      inputTokens: 100_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      requestedAt: Date.parse('2026-12-22T12:00:00+08:00'),
    };
    const peakOnly = computeGatewaySegmentedTurnCost([peakSegment], customQuote);
    const offPeakOnly = computeGatewaySegmentedTurnCost([offPeakSegment], customQuote);
    expect(peakOnly).toBeCloseTo(0.3, 10);
    expect(offPeakOnly).toBeCloseTo(0.12, 10);

    const turnResult = resolveTurnCost({
      rawModel: 'deepseek-v4-pro',
      agent: 'pi',
      tokens: {
        inputTokens: 200_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      },
      pricing: { deepseek: { 'deepseek-v4-pro\0pi': customQuote } },
      context: { providerId: 'deepseek', billingRoute: 'provider-api', region: 'cn' },
      segments: [peakSegment, offPeakSegment],
    });
    expect(turnResult.source).toBe('reference');
    expect(turnResult.money?.currency).toBe('CNY');
    expect(turnResult.money?.kind).toBe('value-estimate');
    expect(turnResult.money?.approximate).toBe(true);
    expect(turnResult.money?.amount).toBeCloseTo(0.42, 10);

    const withOutputAndCache = computeGatewaySegmentedTurnCost(
      [
        {
          inputTokens: 50_000,
          outputTokens: 20_000,
          cacheReadTokens: 100_000,
          cacheCreateTokens: 50_000,
          requestedAt: Date.parse('2026-12-22T11:59:59+08:00'),
        },
        {
          inputTokens: 50_000,
          outputTokens: 20_000,
          cacheReadTokens: 100_000,
          cacheCreateTokens: 50_000,
          requestedAt: Date.parse('2026-12-22T12:00:00+08:00'),
        },
      ],
      customQuote,
    );
    expect(withOutputAndCache).toBeCloseTo(
      (50_000 * 3 + 20_000 * 9 + 100_000 * 0.3 + 50_000 * 0.6) / 1_000_000 +
        (50_000 * 1.2 + 20_000 * 4.5 + 100_000 * 0.1 + 50_000 * 0.2) / 1_000_000,
      10,
    );
  });

  it('keeps standard pricing without splitting when per-request timestamps or boundaries are unavailable', () => {
    const customQuote: ModelPriceQuote = {
      providerId: 'deepseek',
      modelId: 'deepseek-v4-pro',
      currency: 'CNY',
      source: 'user-override',
      approximate: true,
      inputPerMtok: 3,
      outputPerMtok: 9,
      timeOfUse: {
        schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
        offPeak: {
          inputPerMtok: 1.2,
          outputPerMtok: 4.5,
        },
      },
    };
    const tokens = { inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
    expect(computePriceQuoteTurnMoney(tokens, customQuote)?.amount).toBeCloseTo(0.3, 10);
    expect(computeGatewaySegmentedTurnCost([tokens], customQuote)).toBeCloseTo(0.3, 10);
    expect(
      computeGatewaySegmentedTurnCost(
        [{ ...tokens, requestedAt: Date.parse('2026-12-22T12:00:00+08:00'), requestBoundaryUnknown: true }],
        customQuote,
      ),
    ).toBeCloseTo(0.3, 10);
  });
});
