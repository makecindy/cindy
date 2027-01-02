import { describe, expect, it } from 'vitest';
import { claudeCompanyTokens } from '../companyTokenFacts';
import { projectUsage } from '../companyTokenQueue';

import {
  __resetActiveLedgerCurrencyForTesting,
  setActiveLedgerCurrency,
} from '../ledgerCurrency';
import type { ModelUsageDeltaEntry } from '../modelUsageDelta';
import {
  buildClaudeTurnUsageDetails,
  claudeModelBilling,
  estimateClaudeSubscriptionTurnValue,
  hasNonStandardObservedSegment,
  resolveClaudeTurnCostSinks,
} from '../turnCostCalculator';
import type {
  ModelPriceQuote,
  ModelPricingCatalog,
} from '../../../shared/regionalMoney';

function delta(values: Partial<ModelUsageDeltaEntry> & { model: string }): ModelUsageDeltaEntry {
  return {
    costUsdDelta: 0,
    inputTokensDelta: 0,
    outputTokensDelta: 0,
    cacheReadTokensDelta: 0,
    cacheCreateTokensDelta: 0,
    ...values,
  };
}

function quote(modelId: string, inputPerMtok: number, outputPerMtok: number): ModelPriceQuote {
  return {
    providerId: 'xd',
    modelId,
    currency: 'USD',
    source: 'gateway',
    approximate: false,
    inputPerMtok,
    outputPerMtok,
  };
}

function pricing(...values: ModelPriceQuote[]): ModelPricingCatalog {
  return {
    xd: Object.fromEntries(values.map((value) => [value.modelId, value])),
  };
}

describe('turn cost routing regression', () => {
  it('XD route ignores the SDK model-family guess and prices every model from its gateway quote', () => {
    const result = resolveClaudeTurnCostSinks(
      [
        delta({
          model: 'gpt-5.5[1m]',
          costUsdDelta: 5.553085,
          inputTokensDelta: 1_099_022,
          outputTokensDelta: 2_319,
        }),
        delta({
          model: 'claude-opus-4-8[1m]',
          costUsdDelta: 99,
          inputTokensDelta: 1_000_000,
        }),
      ],
      pricing(
        quote('gpt-5.5', 2, 8),
        quote('claude-opus-4-8', 5, 25),
      ),
      {
        providerId: 'xd',
        billingRoute: 'xd-gateway',
        region: 'global',
      },
    );

    expect(result.perModel[0]).toMatchObject({
      model: 'gpt-5.5',
      source: 'gateway',
    });
    expect(result.perModel[0].money?.amount).toBeCloseTo(2.216596, 5);
    expect(result.perModel[1]).toMatchObject({
      model: 'claude-opus-4-8',
      source: 'gateway',
    });
    expect(result.perModel[1].money?.amount).toBe(5);
    expect(result.turnMoney?.amount).toBeCloseTo(7.216596, 5);
  });

  it('keeps one spend subtotal per currency within a multi-model turn', () => {
    const result = resolveClaudeTurnCostSinks(
      ['model-a', 'model-b'].map(model => delta({ model, inputTokensDelta: 1_000_000 })),
      pricing(quote('model-a', 2, 5), {...quote('model-b', 7, 9), currency: 'CNY'}),
      {providerId: 'xd', billingRoute: 'xd-gateway', region: 'cn'},
    );
    expect(result.actualByCurrency).toMatchObject([{currency: 'USD',amount: 2},{currency: 'CNY',amount: 7}]);
  });

  it('preserves the provider API USD amount on a CNY ledger', () => {
    try {
      setActiveLedgerCurrency('CNY');
      const result = resolveClaudeTurnCostSinks(
        [
          delta({ model: 'claude-opus-4-8', costUsdDelta: 1.5 }),
          delta({ model: 'mystery-model', costUsdDelta: 2 }),
        ],
        null,
        {
          providerId: 'anthropic',
          billingRoute: 'provider-api',
          region: 'cn',
        },
      );

      expect(result.turnMoney).toMatchObject({
        currency: 'USD',
        approximate: false,
      });
      expect(result.turnMoney?.amount).toBe(3.5);
      expect(result.perModel.map((item) => item.source)).toEqual(['sdk', 'sdk']);
    } finally {
      __resetActiveLedgerCurrencyForTesting();
    }
  });
  it('deduplicates a complete auto request when SDK and proxy use different model keys', () => {
    const result = resolveClaudeTurnCostSinks(
      [delta({
        model: 'auto/deepseek-v4.1-flash',
        inputTokensDelta: 367_849,
        outputTokensDelta: 5_303,
        cacheReadTokensDelta: 611_840,
      })],
      null,
      {
        providerId: 'xd',
        billingRoute: 'xd-gateway',
        region: 'global',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 367_849,
        outputTokens: 5_303,
        cacheReadTokens: 611_840,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.perModel).toHaveLength(1);
    expect(result.perModel[0]).toMatchObject({
      model: 'auto/deepseek-v4.1-flash',
      deltas: {
        inputTokens: 367_849,
        outputTokens: 5_303,
        cacheReadTokens: 611_840,
        cacheCreateTokens: 0,
      },
    });
  });



  it('reports the observed company model once while keeping Auto display attribution', () => {
    const { perModel } = resolveClaudeTurnCostSinks(
      [delta({ model: 'auto', inputTokensDelta: 100, outputTokensDelta: 20 })], null,
      { providerId: 'custom-provider', billingRoute: 'provider-api', accessKind: 'api', region: 'global', selectedModel: 'auto' },
      [{
        id: 'claude:1:__main__', model: 'gpt-5', inputTokens: 100, outputTokens: 20,
        cacheReadTokens: 0, cacheCreateTokens: 0, complete: true,
      }], true,
    );
    expect(perModel.map(row => row.model)).toEqual(['auto']);
    const samples = claudeCompanyTokens(perModel);
    const day = '2026-12-23';
    expect(samples.map(row => projectUsage(new Set(['gpt-5']), day, row.model, row))).toEqual([
      { model: 'gpt-5', day, input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
    ]);
    expect(projectUsage(new Set(), day, samples[0]!.model, samples[0]!)).toBeNull();
    expect(claudeCompanyTokens([{ ...perModel[0]!, source: 'gateway' }])).toEqual([]);
  });

  it('keeps observed concrete-model pricing when aliasing auto usage', () => {
    const result = resolveClaudeTurnCostSinks(
      [delta({
        model: 'auto/deepseek-v4.1-flash',
        inputTokensDelta: 1_000_000,
      })],
      pricing(quote('group/auto-deepseek-v4-1-flash', 2, 5)),
      {
        providerId: 'xd',
        billingRoute: 'xd-gateway',
        region: 'global',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.perModel).toHaveLength(1);
    expect(result.perModel[0]).toMatchObject({
      model: 'auto/deepseek-v4.1-flash',
      source: 'gateway',
      money: { amount: 2, kind: 'actual-cost' },
    });
  });

  it('keeps observed SDK cost when auto and concrete model deltas overlap', () => {
    const result = resolveClaudeTurnCostSinks(
      [
        delta({ model: 'auto/deepseek-v4.1-flash', inputTokensDelta: 1_000_000 }),
        delta({ model: 'group/auto-deepseek-v4-1-flash', inputTokensDelta: 1_000_000, costUsdDelta: 3 }),
      ],
      null,
      {
        providerId: 'custom-provider',
        billingRoute: 'provider-api',
        region: 'global',
        accessKind: 'api',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.perModel).toHaveLength(1);
    expect(result.perModel[0]).toMatchObject({
      model: 'auto/deepseek-v4.1-flash',
      source: 'sdk',
      money: { amount: 3, kind: 'actual-cost' },
    });
    expect(result.turnMoney).toMatchObject({ amount: 3, currency: 'USD' });
  });
  it('keeps the observed model for gateway discount restoration', () => {
    const result = resolveClaudeTurnCostSinks(
      [delta({
        model: 'auto/deepseek-v4.1-flash',
        inputTokensDelta: 1_000_000,
      })],
      pricing({
        ...quote('group/auto-deepseek-v4-1-flash', 2, 5),
        costDiscount: 0.2,
      }),
      {
        providerId: 'xd',
        billingRoute: 'xd-gateway',
        region: 'global',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );
    const details = buildClaudeTurnUsageDetails(
      undefined,
      [delta({ model: 'auto/deepseek-v4.1-flash', inputTokensDelta: 1_000_000 })],
      'fallback',
      result.perModel,
    );

    expect(result.perModel[0]?.money?.amount).toBeCloseTo(1.6, 8);
    expect(details?.perModelCost).toMatchObject([
      { model: 'group/auto-deepseek-v4-1-flash', money: { amount: 1.6 } },
    ]);
    expect(details?.perModelTokens).toMatchObject([
      { model: 'group/auto-deepseek-v4-1-flash', inputTokens: 1_000_000 },
    ]);
  });

  it('matches non-standard segments through the observed pricing model after auto aliasing', () => {
    expect(hasNonStandardObservedSegment(
      [{
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 1,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        priceVariant: 'priority',
      }],
      ['auto/deepseek-v4.1-flash', 'group/auto-deepseek-v4-1-flash'],
    )).toBe(true);
  });
it('keeps opaque observed auto aliases out of SDK cost fallback', () => {
    const result = resolveClaudeTurnCostSinks(
      [
        delta({ model: 'auto/deepseek-v4.1-flash', inputTokensDelta: 1_000_000 }),
        delta({ model: 'group/auto-deepseek-v4-1-flash', inputTokensDelta: 1_000_000, costUsdDelta: 3 }),
      ],
      null,
      {
        providerId: 'custom-provider',
        billingRoute: 'provider-api',
        region: 'global',
        accessKind: 'api',
        selectedModel: 'auto/deepseek-v4.1-flash',
        opaqueModelIds: ['group/auto-deepseek-v4-1-flash'],
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.perModel[0]).toMatchObject({
      model: 'auto/deepseek-v4.1-flash',
      source: 'reference',
      money: null,
    });
    expect(result.turnMoney).toBeNull();
  });
  it('adds independent Auto and concrete-model SDK costs when observed segments cover both requests', () => {
    const result = resolveClaudeTurnCostSinks(
      [
        delta({ model: 'auto/deepseek-v4.1-flash', inputTokensDelta: 1_000_000, costUsdDelta: 1 }),
        delta({ model: 'group/auto-deepseek-v4-1-flash', inputTokensDelta: 2_000_000, costUsdDelta: 2 }),
      ],
      null,
      {
        providerId: 'custom-provider',
        billingRoute: 'provider-api',
        region: 'global',
        accessKind: 'api',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 3_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.perModel).toHaveLength(1);
    expect(result.perModel[0]).toMatchObject({
      model: 'auto/deepseek-v4.1-flash',
      deltas: { inputTokens: 3_000_000 },
      money: { amount: 3, kind: 'actual-cost' },
      source: 'sdk',
    });
  });
  it.each([
    { autoCost: 1, concreteCost: 2, outputTokensDelta: 0, unpriced: false },
    { autoCost: 1, concreteCost: 2, outputTokensDelta: 100_000, unpriced: false },
    { autoCost: 0, concreteCost: 2, outputTokensDelta: 100_000, unpriced: true },
    { autoCost: 1, concreteCost: 0, outputTokensDelta: 100_000, unpriced: true },
    { autoCost: 0, concreteCost: 2, outputTokensDelta: 0, unpriced: true },
  ])('tracks SDK coverage for Auto and concrete backfills %#', ({ autoCost, concreteCost, outputTokensDelta, unpriced }) => {
    const result = resolveClaudeTurnCostSinks(
      [
        delta({ model: 'auto/deepseek-v4.1-flash', inputTokensDelta: 1_000_000, costUsdDelta: autoCost }),
        delta({ model: 'group/auto-deepseek-v4-1-flash', outputTokensDelta, costUsdDelta: concreteCost }),
      ],
      null,
      {
        providerId: 'custom-provider',
        billingRoute: 'provider-api',
        region: 'global',
        accessKind: 'api',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.perModel).toHaveLength(outputTokensDelta ? 2 : 1);
    if (outputTokensDelta) {
      expect(result.perModel[1]).toMatchObject({ deltas: { inputTokens: 0, outputTokens: outputTokensDelta } });
    }
    expect(result.perModel[0]).toMatchObject({
      model: 'auto/deepseek-v4.1-flash',
      deltas: { inputTokens: 1_000_000, outputTokens: 0 },
      money: { amount: autoCost + concreteCost, kind: 'actual-cost' },
      source: 'sdk',
    });
    expect(result.perModel.some(item => item.unpriced)).toBe(unpriced);
    const details = buildClaudeTurnUsageDetails(
      { input_tokens: 1_000_000, output_tokens: outputTokensDelta }, undefined, 'auto', result.perModel,
    );
    expect(details?.totalTokens).toBe(1_000_000 + outputTokensDelta);
    expect(Boolean(details?.hasUnpricedUsage)).toBe(unpriced);
  });

  it.each([
    { request: 'auto', settlement: 'gpt-5.5', opaqueModelIds: [], outputTokensDelta: 100_000 },
    { request: 'auto', settlement: 'gpt-5.5', opaqueModelIds: ['gpt-5.5'], outputTokensDelta: 100_000 },
    { request: 'auto', settlement: 'gpt-5.5', opaqueModelIds: [] },
    { request: 'gpt-5.5', settlement: 'auto', opaqueModelIds: [] },
    { request: 'auto', settlement: 'gpt-5.5', opaqueModelIds: ['gpt-5.5'] },
    { request: 'gpt-5.5', settlement: 'auto', opaqueModelIds: ['auto'] },
  ])('keeps an independent $settlement settlement separate from the $request token quote %#', ({ request, settlement, opaqueModelIds, outputTokensDelta = 0 }) => {
    const result = resolveClaudeTurnCostSinks(
      [
        delta({ model: request, inputTokensDelta: 1_000_000, costUsdDelta: 1 }),
        delta({ model: settlement, costUsdDelta: 2, outputTokensDelta }),
      ],
      {
        anthropic: {
          auto: { ...quote('auto', 1, 5), providerId: 'anthropic', source: 'user-override' },
        },
      },
      {
        providerId: 'anthropic',
        billingRoute: 'provider-api',
        accessKind: 'api',
        region: 'global',
        selectedModel: 'auto',
        opaqueModelIds,
      },
      [{
        id: 'claude:1:__main__',
        model: 'gpt-5.5',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.estimatedTurnMoney).toMatchObject({ amount: 1, kind: 'value-estimate' });
    if (opaqueModelIds.length > 0) {
      expect(result.turnMoney).toBeNull();
      expect(result.perModel).toHaveLength(outputTokensDelta ? 2 : 1);
      if (outputTokensDelta) expect(result.perModel[1]).toMatchObject({ unpriced: true, deltas: { outputTokens: outputTokensDelta } });
      return;
    }
    expect(result.turnMoney).toMatchObject({ amount: 2, currency: 'USD', kind: 'actual-cost' });
    expect(result.perModel).toMatchObject([
      { source: 'reference', deltas: { inputTokens: 1_000_000 }, money: { amount: 1 } },
      { source: 'sdk', deltas: { inputTokens: 0, outputTokens: outputTokensDelta }, money: { amount: 2 } },
    ]);
    expect(result.perModel.some(item => item.unpriced)).toBe(false);
  });

  it('does not mark a residual unpriced when SDK cost covers the cumulative target', () => {
    const result = resolveClaudeTurnCostSinks(
      [
        delta({ model: 'auto/deepseek-v4.1-flash', inputTokensDelta: 1_500_000, costUsdDelta: 3 }),
        delta({ model: 'group/auto-deepseek-v4-1-flash', inputTokensDelta: 1_500_000, costUsdDelta: 3 }),
      ],
      null,
      {
        providerId: 'custom-provider',
        billingRoute: 'provider-api',
        region: 'global',
        accessKind: 'api',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.perModel.some(item => item.unpriced === true)).toBe(false);
    expect(result.turnMoney).toMatchObject({ amount: 3, currency: 'USD' });
  });
  it('keeps a gateway-priced residual unpriced when SDK cost is not the monetary source', () => {
    const result = resolveClaudeTurnCostSinks(
      [
        delta({ model: 'auto/deepseek-v4.1-flash', inputTokensDelta: 1_500_000, costUsdDelta: 3 }),
        delta({ model: 'group/auto-deepseek-v4-1-flash', inputTokensDelta: 1_500_000, costUsdDelta: 3 }),
      ],
      pricing(quote('auto/deepseek-v4.1-flash', 2, 0)),
      {
        providerId: 'xd',
        billingRoute: 'xd-gateway',
        region: 'global',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.perModel.some(item => item.unpriced === true)).toBe(true);
  });
  it.each([
    { inputTokens: 1_000_000, source: 'reference', unpriced: true },
    { inputTokens: 0, source: 'sdk', unpriced: false },
  ] as const)('uses the settled $source row for Auto coverage with $inputTokens observed input tokens', ({ inputTokens, source, unpriced }) => {
    const providerQuote: ModelPriceQuote = {
      ...quote('gpt-5.5', 2, 0),
      providerId: 'custom-provider',
      source: 'provider-reference',
      ...(inputTokens ? { inputTokenPriceBands: [{ minInputTokens: 0, maxInputTokens: 1_000_001 }] } : {}),
    };
    const result = resolveClaudeTurnCostSinks(
      [
        delta({ model: 'auto', inputTokensDelta: 1_500_000, costUsdDelta: 3 }),
        delta({ model: 'gpt-5.5', inputTokensDelta: 1_500_000, costUsdDelta: 3 }),
      ],
      { 'custom-provider': { 'gpt-5.5': providerQuote } },
      {
        providerId: 'custom-provider',
        billingRoute: 'provider-api',
        region: 'global',
        selectedModel: 'auto',
      },
      [{
        id: 'claude:1:__main__',
        model: 'gpt-5.5',
        inputTokens,
        ...(inputTokens === 0 ? { costUsd: 3 } : {}),
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(result.perModel[0]).toMatchObject({ source, deltas: { inputTokens } });
    if (source === 'sdk') expect(result.turnMoney).toMatchObject({ amount: 3, currency: 'USD' });
    expect(result.perModel.some(item => item.unpriced === true)).toBe(unpriced);
  });
  it('marks a positive residual as unpriced after duplicate Auto snapshots are merged', () => {
    const result = resolveClaudeTurnCostSinks(
      [
        delta({ model: 'auto/deepseek-v4.1-flash', inputTokensDelta: 1_500_000 }),
        delta({ model: 'group/auto-deepseek-v4-1-flash', inputTokensDelta: 1_500_000 }),
      ],
      null,
      {
        providerId: 'xd',
        billingRoute: 'xd-gateway',
        region: 'global',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [{
        id: 'claude:1:__main__',
        model: 'group/auto-deepseek-v4-1-flash',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );
    const details = buildClaudeTurnUsageDetails(
      undefined,
      [delta({ model: 'auto/deepseek-v4.1-flash', inputTokensDelta: 1_500_000 })],
      'fallback',
      result.perModel,
      undefined,
      undefined,
      undefined,
      undefined,
      result.perModel.some(item => item.unpriced === true),
    );

    expect(result.perModel.some(item => item.unpriced === true)).toBe(true);
    expect(details?.hasUnpricedUsage).toBe(true);
  });
  it('deduplicates aggregate auto usage across independent main requests', () => {
    const result = resolveClaudeTurnCostSinks(
      [delta({
        model: 'auto/deepseek-v4.1-flash',
        inputTokensDelta: 200,
        outputTokensDelta: 20,
      })],
      null,
      {
        providerId: 'xd',
        billingRoute: 'xd-gateway',
        region: 'global',
        selectedModel: 'auto/deepseek-v4.1-flash',
      },
      [
        {
          id: 'claude:1:__main__',
          model: 'group/auto-deepseek-v4-1-flash',
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
        {
          id: 'claude:2:__main__',
          model: 'group/auto-deepseek-v4-1-flash',
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          complete: true,
        },
      ],
      true,
    );

    expect(result.perModel).toHaveLength(1);
    expect(result.perModel[0]?.deltas).toEqual({
      inputTokens: 200,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
    });
  });
  it('uses retained pricingModel for subscription value estimates and direct subscription routing', () => {
    const result = resolveClaudeTurnCostSinks(
      [delta({ model: 'auto', inputTokensDelta: 100_000 })],
      null,
      {
        providerId: 'anthropic',
        billingRoute: 'subscription',
        region: 'global',
        selectedModel: 'auto',
      },
      [{
        id: 'claude:1:__main__',
        model: 'claude-opus-5-5',
        inputTokens: 100_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );
    const estimate = estimateClaudeSubscriptionTurnValue(result.perModel, {
      anthropic: {
        'claude-opus-5-5': {
          ...quote('claude-opus-5-5', 4, 20),
          providerId: 'anthropic',
          source: 'subscription-reference',
          approximate: true,
        },
      },
    });
    const override: ModelPriceQuote = {
      ...quote('auto', 1, 5), providerId: 'anthropic', source: 'user-override',
    };
    expect(estimateClaudeSubscriptionTurnValue(result.perModel, {
      anthropic: { auto: override },
    })).toMatchObject({ amount: 0.1, kind: 'value-estimate' });
    expect(estimateClaudeSubscriptionTurnValue(result.perModel, {
      anthropic: {
        auto: override,
        'claude-opus-5-5': { ...override, modelId: 'claude-opus-5-5', inputPerMtok: 3 },
      },
    })).toMatchObject({ amount: 0.3, kind: 'value-estimate' });
    const directBridgeResult = resolveClaudeTurnCostSinks(
      [delta({ model: 'auto', inputTokensDelta: 100_000 })],
      null,
      {
        providerId: 'xd',
        billingRoute: 'xd-gateway',
        region: 'global',
        selectedModel: 'auto',
      },
      [{
        id: 'claude:1:__main__',
        model: 'chatgpt/gpt-5',
        inputTokens: 100_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
        complete: true,
      }],
      true,
    );

    expect(estimate).toMatchObject({ amount: 0.4, currency: 'USD', kind: 'value-estimate' });
    expect(directBridgeResult.perModel[0]).toMatchObject({
      model: 'auto',
      pricingModel: 'chatgpt/gpt-5',
      source: 'subscription',
    });
    expect(claudeModelBilling(directBridgeResult.perModel[0]!)).toEqual({
      providerId: 'openai',
      billingSource: 'subscription',
    });
  });

  it('tries the selected Auto user-override quote before accepting SDK fallback', () => {
    const autoOverride: ModelPriceQuote = {
      ...quote('auto', 4, 20),
      providerId: 'anthropic',
      source: 'user-override',
      approximate: true,
    };
    const fastSegment = {
      id: 'claude:1:__main__',
      model: 'gpt-5.5',
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreateTokens: 0,
      priceVariant: 'fast' as const,
      complete: true,
    };
    const unpricedFast = resolveClaudeTurnCostSinks(
      [delta({ model: 'auto', inputTokensDelta: 1_000_000, costUsdDelta: 3 })],
      { anthropic: { auto: autoOverride } },
      {
        providerId: 'anthropic',
        billingRoute: 'provider-api',
        accessKind: 'api',
        region: 'global',
        selectedModel: 'auto',
      },
      [fastSegment],
      true,
    );
    const pricedStandard = resolveClaudeTurnCostSinks(
      [delta({ model: 'auto', inputTokensDelta: 1_000_000, costUsdDelta: 3 })],
      {
        anthropic: {
          auto: autoOverride,
          'gpt-5.5': {
            ...quote('gpt-5.5', 2, 10),
            providerId: 'anthropic',
            source: 'provider-reference',
            approximate: true,
          },
        },
      },
      {
        providerId: 'anthropic',
        billingRoute: 'provider-api',
        accessKind: 'api',
        region: 'global',
        selectedModel: 'auto',
      },
      [{ ...fastSegment, priceVariant: 'standard' as const }],
      true,
    );

    expect(unpricedFast.turnMoney).toBeNull();
    expect(unpricedFast.perModel[0]).toMatchObject({
      model: 'auto',
      pricingModel: 'gpt-5.5',
      money: null,
      source: 'reference',
    });
    expect(pricedStandard.turnMoney).toBeNull();
    expect(pricedStandard.perModel[0]).toMatchObject({
      model: 'auto',
      pricingModel: 'gpt-5.5',
      money: { amount: 4, currency: 'USD', kind: 'value-estimate' },
      source: 'reference',
    });
  });
});
