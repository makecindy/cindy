import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, type ModelRegistry } from '@cindy/model-providers';

import type { ModelAccessGatewayModel } from '../modelAccess.js';
import {
  catalogReferenceModelKey,
  gatewayPricingCatalog,
  getModelPriceQuote,
  providerReferencePriceQuote,
  registryPricingCatalog,
  resolveCatalogModelReferencePrice,
} from '../modelPriceQuote.js';

function model(
  id: string,
  overrides: Partial<ModelAccessGatewayModel> = {},
): ModelAccessGatewayModel {
  return {
    id,
    inputCostPerToken: 0.000002,
    outputCostPerToken: 0.000008,
    ...overrides,
  };
}

describe('gatewayPricingCatalog', () => {
  it('rejects the whole catalog when the Gateway declares mixed currencies', () => {
    expect(
      gatewayPricingCatalog(
        [model('a', { currency: 'CNY' }), model('b', { currency: 'USD' }), model('c')],
        'CNY',
      ),
    ).toEqual({});
  });

  it('lets a single declared currency cover the models that omit it', () => {
    const catalog = gatewayPricingCatalog(
      [model('a', { currency: 'USD' }), model('b')],
      'CNY',
    );
    expect(Object.keys(catalog.xd ?? {})).toEqual(['a', 'b']);
    expect(Object.values(catalog.xd ?? {}).map((quote) => quote.currency)).toEqual([
      'USD',
      'USD',
    ]);
    expect(
      Object.values(catalog.xd ?? {}).every((quote) => quote.currencyInferred === undefined),
    ).toBe(true);
  });

  it('falls back to the ledger currency and marks it inferred when no model declares one', () => {
    const catalog = gatewayPricingCatalog([model('a'), model('b')], 'USD');
    expect(Object.values(catalog.xd ?? {}).map((quote) => quote.currency)).toEqual([
      'USD',
      'USD',
    ]);
    expect(
      Object.values(catalog.xd ?? {}).every((quote) => quote.currencyInferred === true),
    ).toBe(true);
  });

  it('never guesses the currency by build region', () => {
    const catalog = gatewayPricingCatalog([model('a')], 'USD');
    expect(catalog.xd?.a?.currency).toBe('USD');
  });

  it('carries Gateway costDiscount uniformly for ordinary and codex models', () => {
    const catalog = gatewayPricingCatalog(
      [model('a', { costDiscount: 0.4 }), model('codex/gpt-5.5', { costDiscount: 0.4 })],
      'CNY',
    );
    expect(catalog.xd.a).toMatchObject({
      inputPerMtok: 2,
      outputPerMtok: 8,
      costDiscount: 0.4,
    });
    expect(catalog.xd['codex/gpt-5.5']).toMatchObject({
      inputPerMtok: 2,
      outputPerMtok: 8,
      costDiscount: 0.4,
    });
  });

  it('preserves Fast/Priority baseline and long-context prices', () => {
    const catalog = gatewayPricingCatalog(
      [
        model('fast-model', {
          inputCostPerTokenPriority: 0.00001,
          outputCostPerTokenPriority: 0.00006,
          cacheReadInputTokenCostPriority: 0.000001,
          inputCostPerTokenAbove272kTokensPriority: 0.00002,
          outputCostPerTokenAbove272kTokensPriority: 0.00009,
          cacheReadInputTokenCostAbove272kTokensPriority: 0.000002,
        }),
      ],
      'USD',
    );

    expect(catalog.xd['fast-model']?.priority).toMatchObject({
      inputPerMtok: 10,
      outputPerMtok: 60,
      cacheReadPerMtok: 1,
      inputTokenPriceBands: [
        { minInputTokens: 272_001, inputPerMtok: 20, outputPerMtok: 90, cacheReadPerMtok: 2 },
      ],
    });
  });
});

describe('registryPricingCatalog', () => {
  it('projects the audited public tariffs without backfilling Gateway sale prices', () => {
    const registry = BUNDLED_CATALOG.modelRegistry!;
    const luna = providerReferencePriceQuote('openai', 'gpt-5.6-luna', registry, { at: '2026-09-11' });
    expect(luna).toMatchObject({ inputPerMtok: 0.2, cacheCreatePerMtok: 0.25,
      priority: { inputPerMtok: 0.4, cacheCreatePerMtok: 0.5,
        inputTokenPriceBands: expect.arrayContaining([
          expect.objectContaining({ minInputTokens: 272001, inputPerMtok: 0.8, cacheCreatePerMtok: 1 }),
        ]),
      },
    });
    expect(providerReferencePriceQuote('openai', 'gpt-5.4-pro', registry, { at: '2026-09-11', inputTokens: 272001 }))
      .toMatchObject({ inputPerMtok: 60, outputPerMtok: 270 });
    expect(providerReferencePriceQuote('anthropic', 'claude-fable-5-1', registry, { at: '2026-09-11' }))
      .toMatchObject({ inputPerMtok: 10, cacheReadPerMtok: 0.25, cacheCreatePerMtok: 12.5 });
    expect(providerReferencePriceQuote('minimax-cn', 'MiniMax-M2.7', registry, { at: '2026-09-11' }))
      .toMatchObject({ currency: 'CNY', inputPerMtok: 2.1, cacheCreatePerMtok: 2.625 });
    expect(providerReferencePriceQuote('minimax-global', 'MiniMax-M2.7', registry, { at: '2026-09-11' }))
      .toMatchObject({ currency: 'USD', inputPerMtok: 0.3, cacheCreatePerMtok: 0.375 });
    expect(registryPricingCatalog(registry).xd).toBeUndefined();
    const gateway = gatewayPricingCatalog([model('openai/gpt-5.6-luna', {
      currency: 'USD', inputCostPerToken: 0.0000002, outputCostPerToken: 0.0000012,
      cacheReadInputTokenCost: 0.00000002,
    })], 'USD');
    expect(gateway.xd['openai/gpt-5.6-luna'].cacheCreatePerMtok).toBeUndefined();
  });

  it('prices Fable 5.2 turns from its launch day, including the Fast tariff', () => {
    const quote = (at: string) => providerReferencePriceQuote(
      'anthropic', 'claude-fable-5-2', BUNDLED_CATALOG.modelRegistry!, { agent: 'claude-code', at, officialOnly: true },
    );
    expect(quote('2026-11-09')).toMatchObject({
      currency: 'USD', inputPerMtok: 8, outputPerMtok: 40,
      cacheReadPerMtok: 0.2, cacheCreatePerMtok: 10, cacheCreate1hPerMtok: 16,
      priority: { inputPerMtok: 16, outputPerMtok: 80, cacheReadPerMtok: 0.4, cacheCreatePerMtok: 20 },
    });
    expect(quote('2026-11-08')).toBeUndefined();
  });

  it('prices Opus 5.6 and Sonnet 5.6 turns from their launch day', () => {
    const registry = BUNDLED_CATALOG.modelRegistry!;
    const opus = (at: string, variant?: 'standard' | 'batch') => providerReferencePriceQuote(
      'anthropic', 'claude-opus-5-6', registry, { agent: 'claude-code', at, officialOnly: true, variant },
    );
    expect(opus('2026-12-21')).toMatchObject({
      currency: 'USD', inputPerMtok: 4, outputPerMtok: 20,
      cacheReadPerMtok: 0.2, cacheCreatePerMtok: 5, cacheCreate1hPerMtok: 8,
      priority: { inputPerMtok: 8, outputPerMtok: 40, cacheReadPerMtok: 0.4, cacheCreatePerMtok: 10 },
    });
    expect(opus('2026-12-21', 'batch')).toMatchObject({
      currency: 'USD', inputPerMtok: 2, outputPerMtok: 10,
    });
    expect(opus('2026-12-20')).toBeUndefined();

    const sonnet = (at: string, variant?: 'standard' | 'batch') => providerReferencePriceQuote(
      'anthropic', 'claude-sonnet-5-6', registry, { agent: 'claude-code', at, officialOnly: true, variant },
    );
    expect(sonnet('2026-12-21')).toMatchObject({
      currency: 'USD', inputPerMtok: 2, outputPerMtok: 10,
      cacheReadPerMtok: 0.1, cacheCreatePerMtok: 2.5, cacheCreate1hPerMtok: 4,
    });
    expect(sonnet('2026-12-21')?.priority).toBeUndefined();
    expect(sonnet('2026-12-21', 'batch')).toMatchObject({
      currency: 'USD', inputPerMtok: 1, outputPerMtok: 5,
    });
    expect(sonnet('2026-12-20')).toBeUndefined();
  });

  it.each(['fast', 'priority'] as const)('projects declared %s prices without inventing unavailable tariffs', (variant) => {
    const entry = structuredClone(BUNDLED_CATALOG.modelRegistry!.models.find((model) => model.id === 'openai/gpt-6-astra')!);
    const prices = structuredClone(BUNDLED_CATALOG.modelRegistry!.baseModels!.find(model => model.id === entry.modelRef)!.referencePriceGroups![0].prices);
    entry.routes[0]!.referencePrices = prices;
    prices.find((price) => price.variant === 'fast')!.variant = variant;
    const registry: ModelRegistry = { schemaVersion: 1, updatedAt: '2026-09-04T00:00:00Z', models: [entry] };
    const getQuote = (at = '2026-09-04') => providerReferencePriceQuote('openai', 'gpt-6-astra', registry, { at });
    expect(getQuote()).toMatchObject({ inputPerMtok: 10, priority: { inputPerMtok: 20, cacheCreatePerMtok: 25 } });

    const fast = prices.find((price) => price.variant === variant)!;
    fast.effectiveFrom = '2026-09-05';
    expect(getQuote()?.priority).toBeUndefined();
    expect(getQuote('2026-09-05')?.priority).toBeDefined();
    fast.currency = 'CNY';
    expect(getQuote('2026-09-05')?.priority).toBeUndefined();
    entry.routes[0]!.referencePrices = prices.filter((price) => price.variant === 'standard');
    expect(getQuote()?.priority).toBeUndefined();
  });

  it('preserves the bounds of a single reference-price interval', () => {
    const registry: ModelRegistry = {
      schemaVersion: 1,
      updatedAt: '2026-07-31T00:00:00.000Z',
      models: [
        {
          id: 'xai/grok-code-fast',
          name: 'Grok Code Fast',
          routes: [
            {
              providerId: 'xai',
              modelId: 'grok-code-fast',
              agents: ['codex'],
              referencePrices: [
                {
                  currency: 'USD',
                  variant: 'standard',
                  maxInputTokens: 200_000,
                  inputPerMtok: 0.2,
                  outputPerMtok: 1.5,
                  effectiveFrom: '2026-01-01',
                  source: {
                    kind: 'provider-official',
                    url: 'https://example.test/pricing',
                    verifiedAt: '2026-07-31',
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    expect(providerReferencePriceQuote('xai', 'grok-code-fast', registry)).toMatchObject({
      inputTokenPriceBands: [
        {
          minInputTokens: 0,
          maxInputTokens: 200_000,
          inputPerMtok: 0.2,
          outputPerMtok: 1.5,
        },
      ],
    });
  });

  it('never treats a public XD reference as the Cindy Gateway sale price', () => {
    const registry: ModelRegistry = {
      schemaVersion: 1,
      updatedAt: '2026-07-31T00:00:00.000Z',
      models: [
        {
          id: 'test/model',
          name: 'Test Model',
          routes: [
            {
              providerId: 'xd',
              modelId: 'test-model',
              agents: ['claude-code'],
              referencePrices: [
                {
                  currency: 'USD',
                  variant: 'standard',
                  inputPerMtok: 1,
                  outputPerMtok: 2,
                  effectiveFrom: '2026-01-01',
                  source: {
                    kind: 'provider-official',
                    url: 'https://example.test/pricing',
                    verifiedAt: '2026-07-31',
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    expect(registryPricingCatalog(registry)).toEqual({});
  });

  it('preserves the currency declared by a provider reference price', () => {
    const registry: ModelRegistry = {
      schemaVersion: 1,
      updatedAt: '2026-07-31T00:00:00.000Z',
      models: [
        {
          id: 'test/cny-model',
          name: 'CNY Model',
          routes: [
            {
              providerId: 'custom-cn',
              modelId: 'cny-model',
              agents: ['codex'],
              referencePrices: [
                {
                  currency: 'CNY',
                  variant: 'standard',
                  inputPerMtok: 7,
                  outputPerMtok: 21,
                  effectiveFrom: '2026-01-01',
                  source: {
                    kind: 'provider-official',
                    url: 'https://example.test/pricing',
                    verifiedAt: '2026-07-31',
                  },
                },
              ],
            },
          ],
        },
      ],
    };

    expect(registryPricingCatalog(registry)['custom-cn']?.['cny-model']).toMatchObject({
      currency: 'CNY',
      inputPerMtok: 7,
      outputPerMtok: 21,
    });
  });
});

it('quotes explicit Anthropic Batch caches and preserves the standard tariff', () => {
  const registry = BUNDLED_CATALOG.modelRegistry!;
  const batch = providerReferencePriceQuote('anthropic', 'claude-opus-5-5', registry, {
    at: '2026-11-06', variant: 'batch',
  });
  expect(batch).toMatchObject({ currency: 'USD', inputPerMtok: 2, outputPerMtok: 10,
    cacheReadPerMtok: 0.1, cacheCreatePerMtok: 2.5, cacheCreate1hPerMtok: 4 });
  expect(batch?.priority).toBeUndefined();
  const legacy = providerReferencePriceQuote('anthropic', 'claude-sonnet-4-5', registry, {
    at: '2026-11-06', variant: 'batch', inputTokens: 200000,
  });
  expect(legacy).toMatchObject({ currency: 'USD', inputPerMtok: 1.5, outputPerMtok: 7.5 });
  expect(legacy?.cacheReadPerMtok).toBeUndefined();
  expect(legacy?.cacheCreatePerMtok).toBeUndefined();
  expect(legacy?.cacheCreate1hPerMtok).toBeUndefined();
  expect(providerReferencePriceQuote('anthropic', 'claude-opus-5-5', registry, { at: '2026-11-06' }))
    .toMatchObject({ inputPerMtok: 4, outputPerMtok: 20, cacheReadPerMtok: 0.2,
      priority: { inputPerMtok: 8, outputPerMtok: 40 } });
  expect(providerReferencePriceQuote('anthropic', 'claude-opus-5-5', registry, { at: '2026-10-21', variant: 'batch' }))
    .toBeUndefined();
  expect(providerReferencePriceQuote('anthropic', 'claude-opus-5-5', registry, { at: '2026-10-22', variant: 'batch' }))
    .toMatchObject({ currency: 'USD', inputPerMtok: 2, outputPerMtok: 10 });
});

describe('vendor prefix resolution for gateway quotes and catalog reference prices', () => {
  it('keeps xd gateway SKU lookups exact without aliasing codex budget or x-ai tiers', () => {
    const pricing = gatewayPricingCatalog(
      [
        model('openai/gpt-6.2-sol', { currency: 'CNY', inputCostPerToken: 0.000014, outputCostPerToken: 0.00007, costDiscount: 0.4 }),
        model('x-ai-grok/grok-4.7', { currency: 'CNY', inputCostPerToken: 0.000014, outputCostPerToken: 0.000042, costDiscount: 0.9 }),
      ],
      'CNY',
    );
    expect(getModelPriceQuote(pricing, 'xd', 'openai/gpt-6.2-sol')?.modelId).toBe('openai/gpt-6.2-sol');
    expect(getModelPriceQuote(pricing, 'xd', 'openai-codex/gpt-6.2-sol')).toBeUndefined();
    expect(getModelPriceQuote(pricing, 'xd', 'x-ai-grok/grok-4.7')?.costDiscount).toBe(0.9);
    expect(getModelPriceQuote(pricing, 'xd', 'x-ai/grok-4.7')).toBeUndefined();
  });

  it('normalizes vendor prefixes for catalog reference lookup and leaves banded input above the base tier unpriced', () => {
    const registry = BUNDLED_CATALOG.modelRegistry!;
    const at = new Date('2026-12-10T00:00:00Z');
    expect(catalogReferenceModelKey('openai-codex/gpt-6.2-sol', registry)).toBe('openai/gpt-6.2-sol');
    expect(catalogReferenceModelKey('byok-openai-codex/gpt-6.2-sol', registry)).toBe('openai/gpt-6.2-sol');
    expect(catalogReferenceModelKey('x-ai-grok/grok-4.7', registry)).toBe('xai/grok-4.7');
    expect(catalogReferenceModelKey('x-ai/grok-4.7', registry)).toBe('xai/grok-4.7');
    expect(catalogReferenceModelKey('anthropic-claude/claude-opus-5-5', registry)).toBe('anthropic/claude-opus-5-5');
    expect(catalogReferenceModelKey('anthropic-claude/claude-opus-5-6', registry)).toBe('anthropic/claude-opus-5-6');
    expect(catalogReferenceModelKey('anthropic-claude/claude-sonnet-5-6', registry)).toBe('anthropic/claude-sonnet-5-6');

    expect(resolveCatalogModelReferencePrice('openai-codex/gpt-6.2-sol', registry, {
      at, aggregateInputTokens: 100_000,
    })).toMatchObject({ currency: 'USD', inputPerMtok: 2, outputPerMtok: 10 });
    expect(resolveCatalogModelReferencePrice('openai-codex/gpt-6.2-sol', registry, {
      at, aggregateInputTokens: 300_000,
    })).toBeUndefined();
    expect(catalogReferenceModelKey('deepseek-ai/gpt-6.2-sol', registry)).toBe('deepseek-ai/gpt-6.2-sol');
    expect(resolveCatalogModelReferencePrice('gemini-3.1-pro-preview', registry, {
      at, aggregateInputTokens: 250_000,
    })).toBeUndefined();
  });
});
