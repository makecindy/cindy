import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';

import { cloudProviderSettingsRequestSchema } from '../../../shared/cloudProviderSettings';
import { DEEPSEEK_TIME_OF_USE_SCHEDULE } from '../../../shared/deepseekTimeOfUse';
import { providerReferencePriceQuote } from '../../../shared/modelPriceQuote';
import type { ModelPriceQuote } from '../../../shared/regionalMoney';
import { SETTINGS_READ_COLLECTION_CATALOG } from '../../../shared/settingsReadCatalog';
import { isOfficialDeepSeekDirectTarget } from '../accountReferencePrice';
import {
  __testing,
  applyModelPriceOverrides,
  inspectModelPriceOverrides,
  ModelPriceTimeOfUseUnsupportedError,
  readModelPriceOverrideView,
  setModelPriceOverride,
  type ModelPriceOverridesSnapshot,
} from '../modelPriceOverrideStore';
import { computeGatewayTurnCost } from '../turnCostCalculator';

describe('standard overrides preserve independent Fast reference prices', () => {
  const target = { providerId: 'openai', agent: 'pi' as const, modelId: 'gpt-6-astra' };
  const reference = providerReferencePriceQuote(
    'openai',
    target.modelId,
    BUNDLED_CATALOG.modelRegistry,
    {
      at: '2026-09-04',
    },
  )!;
  const savedBase = {
    currency: reference.currency,
    inputPerMtok: reference.inputPerMtok,
    outputPerMtok: reference.outputPerMtok,
    cacheReadPerMtok: reference.cacheReadPerMtok ?? null,
    cacheCreatePerMtok: reference.cacheCreatePerMtok ?? null,
    inputTokenPriceBands: reference.inputTokenPriceBands,
  };
  const tokens = {
    inputTokens: 200_000,
    outputTokens: 1_000,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
  };

  it('keeps Astra Fast prices and window bounds separate from saved standard edits', () => {
    const merged = __testing.mergedQuote(
      target,
      reference,
      {
        inputPerMtok: 3,
        outputPerMtok: 7,
        cacheReadPerMtok: null,
        cacheCreatePerMtok: null,
      },
      savedBase,
    );
    expect(merged).toMatchObject({ source: 'user-override', inputPerMtok: 3, outputPerMtok: 7 });
    expect(merged?.priority).toEqual(reference.priority);
    expect(computeGatewayTurnCost(tokens, merged, 'fast')).toBeCloseTo(4.1);
    expect(computeGatewayTurnCost(tokens, merged)).toBeCloseTo(0.607);
    expect(computeGatewayTurnCost({ ...tokens, inputTokens: 272_001 }, merged, 'fast')).toBeNull();
    expect(__testing.mergedQuote(target, reference, undefined)).toBe(reference);
  });

  it.each([true, false])(
    'follows live Fast updates while standard reference bands exist: %s',
    (keepBands) => {
      const updated: ModelPriceQuote = {
        ...reference,
        outputPerMtok: 60,
        inputTokenPriceBands: keepBands ? reference.inputTokenPriceBands : undefined,
        priority: { inputPerMtok: 30, outputPerMtok: 120 },
      };
      const merged = __testing.mergedQuote(target, updated, { inputPerMtok: 3 }, savedBase);
      expect(merged?.outputPerMtok).toBe(60);
      expect(merged?.priority).toEqual(updated.priority);
      expect(computeGatewayTurnCost(tokens, merged, 'fast')).toBeCloseTo(6.12);
      expect(
        computeGatewayTurnCost({ ...tokens, cacheCreateTokens: 1 }, merged, 'fast'),
      ).toBeNull();
    },
  );

  it('does not relabel USD Fast prices when the user enters CNY prices', () => {
    const values = __testing.sparseValues(
      { currency: 'CNY', inputPerMtok: 3, outputPerMtok: 7 },
      savedBase,
    );
    const merged = __testing.mergedQuote(target, reference, values, savedBase);
    expect(merged?.currency).toBe('CNY');
    expect(merged?.priority).toBeUndefined();
    expect(computeGatewayTurnCost(tokens, merged, 'fast')).toBeNull();
  });

  it.each(['currency-change', 'missing-reference', 'missing-fast'] as const)(
    'does not invent Fast prices after %s',
    (scenario) => {
      const live =
        scenario === 'missing-reference'
          ? undefined
          : {
              ...reference,
              ...(scenario === 'currency-change'
                ? { currency: 'CNY' as const }
                : { priority: undefined }),
            };
      const merged = __testing.mergedQuote(target, live, { inputPerMtok: 3 }, savedBase);
      expect(merged?.currency).toBe('USD');
      expect(merged?.inputPerMtok).toBe(3);
      expect(merged?.priority).toBeUndefined();
      expect(computeGatewayTurnCost(tokens, merged, 'fast')).toBeNull();
    },
  );
});

describe('model price override sparse persistence', () => {
  it('keys overrides by provider instance, runtime, and exact model id', () => {
    expect(
      __testing.overrideKey({
        providerId: 'custom-a',
        agent: 'codex',
        modelId: 'same-model',
      }),
    ).not.toBe(
      __testing.overrideKey({
        providerId: 'custom-b',
        agent: 'codex',
        modelId: 'same-model',
      }),
    );
    expect(
      __testing.overrideKey({
        providerId: 'custom-a',
        agent: 'codex',
        modelId: 'same-model',
      }),
    ).not.toBe(
      __testing.overrideKey({
        providerId: 'custom-a',
        agent: 'claude-code',
        modelId: 'same-model',
      }),
    );
  });

  it('stores only fields changed from the current remote reference', () => {
    expect(
      __testing.sparseValues(
        {
          currency: 'USD',
          inputPerMtok: 2,
          outputPerMtok: 8,
          cacheReadPerMtok: null,
          cacheCreatePerMtok: 2.5,
        },
        {
          currency: 'USD',
          inputPerMtok: 2,
          outputPerMtok: 6,
          cacheReadPerMtok: 0.2,
          cacheCreatePerMtok: 2.5,
        },
      ),
    ).toEqual({
      outputPerMtok: 8,
      cacheReadPerMtok: null,
    });
  });

  it('detects a later remote-price change against the saved base snapshot', () => {
    const original = {
      currency: 'USD' as const,
      inputPerMtok: 2,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.2,
      cacheCreatePerMtok: null,
    };
    expect(__testing.sameComparable(original, { ...original })).toBe(true);
    expect(
      __testing.sameComparable(original, {
        ...original,
        outputPerMtok: 7,
      }),
    ).toBe(false);
    expect(
      __testing.sameComparable(original, {
        ...original,
        inputTokenPriceBands: [
          {
            minInputTokens: 200_001,
            inputPerMtok: 4,
            outputPerMtok: 12,
          },
        ],
      }),
    ).toBe(false);
  });

  it('projects the 1h cache-write price with cache-write edits and keeps it out of conflicts', () => {
    const target = { providerId: 'anthropic', agent: 'claude-code' as const, modelId: 'claude-opus-5-5' };
    const reference = providerReferencePriceQuote(
      'anthropic', 'claude-opus-5-5', BUNDLED_CATALOG.modelRegistry,
      { agent: 'claude-code', at: '2026-11-05' },
    )!;
    expect(reference.cacheCreate1hPerMtok).toBe(8);
    expect(__testing.mergedQuote(target, reference, { inputPerMtok: 3 })?.cacheCreate1hPerMtok).toBe(8);
    expect(__testing.mergedQuote(target, reference, { cacheCreatePerMtok: 10 })?.cacheCreate1hPerMtok).toBe(16);
    expect(__testing.mergedQuote(target, reference, { cacheCreatePerMtok: null })?.cacheCreate1hPerMtok)
      .toBeUndefined();

    const savedBeforeThisField = __testing.comparable({
      ...reference,
      inputTokenPriceBands: reference.inputTokenPriceBands?.map((band) => {
        const { cacheCreate1hPerMtok, ...rest } = band;
        void cacheCreate1hPerMtok;
        return rest;
      }),
    });
    expect(__testing.sameComparable(savedBeforeThisField, __testing.comparable(reference))).toBe(true);
  });

  it('keeps the long-context multiplier on the 1h cache-write price of a band', () => {
    const merged = __testing.mergedQuote(
      { providerId: 'custom', agent: 'claude-code', modelId: 'model' },
      {
        providerId: 'custom', modelId: 'model', currency: 'USD', source: 'provider-reference',
        approximate: true, inputPerMtok: 5, outputPerMtok: 25,
        cacheCreatePerMtok: 6.25, cacheCreate1hPerMtok: 10,
        inputTokenPriceBands: [{
          minInputTokens: 200_000, inputPerMtok: 10, outputPerMtok: 50,
          cacheCreatePerMtok: 12.5, cacheCreate1hPerMtok: 20,
        }],
      },
      { cacheCreatePerMtok: 10 },
    );
    expect(merged?.cacheCreate1hPerMtok).toBe(16);
    expect(merged?.inputTokenPriceBands?.[0]).toMatchObject({
      cacheCreatePerMtok: 20, cacheCreate1hPerMtok: 32,
    });
  });

  it('preserves remote long-context multipliers when applying a sparse local override', () => {
    const inputTokenPriceBands = [
      {
        minInputTokens: 200_001,
        inputPerMtok: 4,
        outputPerMtok: 12,
      },
    ];
    expect(
      __testing.mergedQuote(
        { providerId: 'custom', agent: 'codex', modelId: 'model' },
        {
          providerId: 'custom',
          modelId: 'model',
          currency: 'USD',
          source: 'provider-reference',
          approximate: true,
          inputPerMtok: 2,
          outputPerMtok: 6,
          inputTokenPriceBands,
        },
        { outputPerMtok: 8 },
      ),
    ).toMatchObject({
      source: 'user-override',
      outputPerMtok: 8,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 4,
          outputPerMtok: 16,
        },
      ],
    });
  });

  it('rewrites every inherited price when the user changes quote currency', () => {
    const reference = {
      currency: 'USD' as const,
      inputPerMtok: 2,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.2,
      cacheCreatePerMtok: null,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 4,
          outputPerMtok: 12,
          cacheReadPerMtok: 0.4,
        },
      ],
    };
    const values = __testing.sparseValues(
      {
        currency: 'CNY',
        inputPerMtok: 3,
        outputPerMtok: 9,
        cacheReadPerMtok: 0.3,
        cacheCreatePerMtok: null,
      },
      reference,
    );
    expect(values).toEqual({
      currency: 'CNY',
      inputPerMtok: 3,
      outputPerMtok: 9,
      cacheReadPerMtok: 0.3,
      cacheCreatePerMtok: null,
    });
    expect(
      __testing.mergedQuote(
        { providerId: 'custom', agent: 'codex', modelId: 'model' },
        {
          providerId: 'custom',
          modelId: 'model',
          source: 'provider-reference',
          approximate: true,
          currency: reference.currency,
          inputPerMtok: reference.inputPerMtok,
          outputPerMtok: reference.outputPerMtok,
          cacheReadPerMtok: reference.cacheReadPerMtok,
          inputTokenPriceBands: reference.inputTokenPriceBands,
        },
        values,
      ),
    ).toMatchObject({
      currency: 'CNY',
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 6,
          outputPerMtok: 18,
          cacheReadPerMtok: 0.6,
        },
      ],
    });
  });

  it('keeps sparse numeric overrides in their saved base currency after a remote currency change', () => {
    const savedBase = {
      currency: 'USD' as const,
      inputPerMtok: 2,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.2,
      cacheCreatePerMtok: null,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 4,
          outputPerMtok: 12,
        },
      ],
    };
    expect(
      __testing.mergedQuote(
        { providerId: 'custom', agent: 'codex', modelId: 'model' },
        {
          providerId: 'custom',
          modelId: 'model',
          source: 'provider-reference',
          approximate: true,
          currency: 'CNY',
          inputPerMtok: 1,
          outputPerMtok: 3,
        },
        { inputPerMtok: 4 },
        savedBase,
      ),
    ).toMatchObject({
      currency: 'USD',
      inputPerMtok: 4,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.2,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 8,
          outputPerMtok: 12,
        },
      ],
    });
  });

  it('re-anchors saved long-context bands when a same-currency remote update drops them', () => {
    const savedBase = {
      currency: 'USD' as const,
      inputPerMtok: 2,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.2,
      cacheCreatePerMtok: null,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 4,
          outputPerMtok: 12,
        },
      ],
    };
    const merged = __testing.mergedQuote(
      { providerId: 'custom', agent: 'codex', modelId: 'model' },
      {
        providerId: 'custom',
        modelId: 'model',
        source: 'provider-reference',
        approximate: true,
        currency: 'USD',
        inputPerMtok: 3,
        outputPerMtok: 9,
        cacheReadPerMtok: 0.3,
      },
      { inputPerMtok: 4 },
      savedBase,
    );
    expect(merged).toMatchObject({
      source: 'user-override',
      currency: 'USD',
      inputPerMtok: 4,
      outputPerMtok: 9,
      cacheReadPerMtok: 0.3,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 8,
          outputPerMtok: 18,
        },
      ],
    });
  });

  it('follows a same-currency remote update that keeps its long-context bands', () => {
    const savedBase = {
      currency: 'USD' as const,
      inputPerMtok: 2,
      outputPerMtok: 6,
      cacheReadPerMtok: null,
      cacheCreatePerMtok: null,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 4,
          outputPerMtok: 12,
        },
      ],
    };
    expect(
      __testing.mergedQuote(
        { providerId: 'custom', agent: 'codex', modelId: 'model' },
        {
          providerId: 'custom',
          modelId: 'model',
          source: 'provider-reference',
          approximate: true,
          currency: 'USD',
          inputPerMtok: 3,
          outputPerMtok: 9,
          inputTokenPriceBands: [
            {
              minInputTokens: 200_001,
              inputPerMtok: 6,
              outputPerMtok: 18,
            },
          ],
        },
        { inputPerMtok: 4 },
        savedBase,
      ),
    ).toMatchObject({
      source: 'user-override',
      currency: 'USD',
      inputPerMtok: 4,
      outputPerMtok: 9,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 8,
          outputPerMtok: 18,
        },
      ],
    });
  });

  it('keeps sparse overrides when the remote reference price disappears', () => {
    const savedBase = {
      currency: 'USD' as const,
      inputPerMtok: 2,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.2,
      cacheCreatePerMtok: null,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 4,
          outputPerMtok: 12,
        },
      ],
    };
    expect(
      __testing.mergedQuote(
        { providerId: 'custom', agent: 'codex', modelId: 'model' },
        undefined,
        { inputPerMtok: 4 },
        savedBase,
      ),
    ).toMatchObject({
      source: 'user-override',
      currency: 'USD',
      inputPerMtok: 4,
      outputPerMtok: 6,
      cacheReadPerMtok: 0.2,
      inputTokenPriceBands: [
        {
          minInputTokens: 200_001,
          inputPerMtok: 8,
          outputPerMtok: 12,
        },
      ],
    });
  });

  it('preserves a provider CNY quote when applying model price overrides', () => {
    const quote: ModelPriceQuote = { providerId: 'vendor', modelId: 'model', currency: 'CNY',
      source: 'provider-reference', approximate: true, inputPerMtok: 1, outputPerMtok: 3 };
    const result = applyModelPriceOverrides({ vendor: { model: quote } }, null, { entries: {} });
    expect(result.vendor.model.currency).toBe('CNY');
  });

  it('drops malformed records instead of accepting poisoned local state', () => {
    expect(
      __testing.normalize({
        entries: {
          bad: {
            providerId: 'custom',
            agent: 'codex',
            modelId: 'm',
            values: { inputPerMtok: -1 },
            baseReference: null,
            updatedAt: '2026-07-31T00:00:00.000Z',
          },
        },
      }),
    ).toEqual({ version: 1, entries: {} });
  });

  it('reloads a persisted Pi override instead of discarding it after restart', () => {
    const target = { providerId: 'custom-pi', agent: 'pi' as const, modelId: 'grok-4' };
    const key = __testing.overrideKey(target);
    expect(
      __testing.normalize({
        version: 1,
        entries: {
          [key]: {
            ...target,
            values: { inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.3 },
            baseReference: null,
            updatedAt: '2026-08-02T00:00:00.000Z',
          },
        },
      }),
    ).toEqual({
      version: 1,
      entries: {
        [key]: {
          ...target,
          values: { inputPerMtok: 3, outputPerMtok: 15, cacheReadPerMtok: 0.3 },
          baseReference: null,
          updatedAt: '2026-08-02T00:00:00.000Z',
        },
      },
    });
  });
});

it('merges sparse overrides against the reference tariff effective on the requested day', () => {
  const registry = BUNDLED_CATALOG.modelRegistry!;
  const route = registry.models.find((model) => model.id === 'openai/gpt-5.6-luna')!.routes[0];
  const original = route.referencePrices;
  const source = { kind: 'provider-official' as const, url: 'https://example.com', verifiedAt: '2026-01-01' };
  const target = { providerId: 'openai', agent: 'codex' as const, modelId: 'gpt-5.6-luna' };
  const entries = {
    [__testing.overrideKey(target)]: { ...target, values: { outputPerMtok: 50 }, baseReference: null, updatedAt: '2026-01-01' },
  } as unknown as ModelPriceOverridesSnapshot;
  try {
    route.referencePrices = [
      { currency: 'USD', variant: 'standard', inputPerMtok: 111, outputPerMtok: 1,
        effectiveFrom: '2026-01-01', effectiveUntil: '2026-06-01', source },
      { currency: 'USD', variant: 'standard', inputPerMtok: 222, outputPerMtok: 1,
        effectiveFrom: '2026-06-01', effectiveUntil: '2026-08-01', source },
    ];
    const quote = (at: string) =>
      applyModelPriceOverrides({}, registry, { at, entries }).openai?.['gpt-5.6-luna\u0000codex'];
    expect(quote('2026-03-01')).toMatchObject({ inputPerMtok: 111, outputPerMtok: 50 });
    expect(quote('2026-07-01')).toMatchObject({ inputPerMtok: 222, outputPerMtok: 50 });
  } finally {
    if (original === undefined) delete route.referencePrices;
    else route.referencePrices = original;
  }
});

describe('DeepSeek official direct time-of-use overrides', () => {
  const directDeepSeek = buildUserProvider({
    id: 'deepseek-second',
    name: 'DeepSeek Direct',
    runtimes: {
      pi: {
        baseUrl: 'https://api.deepseek.com/v1',
        wireProtocol: 'openai-chat',
        catalogPresetId: 'deepseek',
        models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
      },
      'claude-code': {
        baseUrl: 'https://api.deepseek.com/anthropic',
        catalogPresetId: 'deepseek',
        models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
      },
    },
  });
  const relayDeepSeek = buildUserProvider({
    id: 'deepseek-relay',
    name: 'DeepSeek Relay',
    runtimes: {
      pi: {
        baseUrl: 'https://relay.example/v1',
        wireProtocol: 'openai-chat',
        catalogPresetId: 'deepseek',
        models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }],
      },
    },
  });
  const otherVendor = buildUserProvider({
    id: 'openai-direct',
    name: 'OpenAI',
    runtimes: {
      pi: {
        baseUrl: 'https://api.openai.com/v1',
        wireProtocol: 'openai-responses',
        catalogPresetId: 'openai-api',
        models: [{ id: 'gpt-6-astra', name: 'GPT-6' }],
      },
    },
  });

  it('restricts time-of-use eligibility to verified official DeepSeek API key connections', () => {
    expect(isOfficialDeepSeekDirectTarget(directDeepSeek, 'pi', 'deepseek-v4-pro')).toBe(true);
    expect(isOfficialDeepSeekDirectTarget(directDeepSeek, 'claude-code', 'deepseek-v4-pro')).toBe(true);
    expect(isOfficialDeepSeekDirectTarget(relayDeepSeek, 'pi', 'deepseek-v4-pro')).toBe(false);
    expect(isOfficialDeepSeekDirectTarget(otherVendor, 'pi', 'gpt-6-astra')).toBe(false);
  });

  it('projects time-of-use rates only when the active provider remains official DeepSeek direct', () => {
    const target = { providerId: directDeepSeek.id, agent: 'pi' as const, modelId: 'deepseek-v4-pro' };
    const entries = {
      [__testing.overrideKey(target)]: {
        ...target,
        values: {
          currency: 'CNY',
          inputPerMtok: 3,
          outputPerMtok: 9,
          cacheReadPerMtok: 0.3,
          cacheCreatePerMtok: null,
          timeOfUse: {
            schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
            offPeak: {
              inputPerMtok: 1.2,
              outputPerMtok: 4.5,
              cacheReadPerMtok: 0.1,
              cacheCreatePerMtok: null,
            },
          },
        },
        baseReference: null,
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
    } as unknown as ModelPriceOverridesSnapshot;

    const directPricing = applyModelPriceOverrides({}, BUNDLED_CATALOG.modelRegistry, {
      entries,
      providers: [directDeepSeek],
    });
    expect(directPricing[directDeepSeek.id]?.['deepseek-v4-pro\u0000pi']).toMatchObject({
      source: 'user-override',
      currency: 'CNY',
      inputPerMtok: 3,
      outputPerMtok: 9,
      cacheReadPerMtok: 0.3,
      timeOfUse: {
        schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
        offPeak: {
          inputPerMtok: 1.2,
          outputPerMtok: 4.5,
          cacheReadPerMtok: 0.1,
        },
      },
    });

    const switchedToRelay = {
      ...relayDeepSeek,
      id: directDeepSeek.id,
    };
    const relayPricing = applyModelPriceOverrides({}, BUNDLED_CATALOG.modelRegistry, {
      entries,
      providers: [switchedToRelay],
    });
    expect(relayPricing[directDeepSeek.id]?.['deepseek-v4-pro\u0000pi']).toMatchObject({
      source: 'user-override',
      currency: 'CNY',
      inputPerMtok: 3,
      outputPerMtok: 9,
    });
    expect(relayPricing[directDeepSeek.id]?.['deepseek-v4-pro\u0000pi']?.timeOfUse).toBeUndefined();
  });

  it('rejects saving time-of-use overrides for relay or non-DeepSeek providers', () => {
    expect(() =>
      setModelPriceOverride(
        { providerId: relayDeepSeek.id, agent: 'pi', modelId: 'deepseek-v4-pro' },
        {
          currency: 'USD',
          inputPerMtok: 3,
          outputPerMtok: 9,
          timeOfUse: {
            schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
            offPeak: { inputPerMtok: 1.2, outputPerMtok: 4.5 },
          },
        },
        BUNDLED_CATALOG.modelRegistry,
        relayDeepSeek,
      ),
    ).toThrow(ModelPriceTimeOfUseUnsupportedError);

    expect(
      readModelPriceOverrideView(
        { providerId: directDeepSeek.id, agent: 'pi', modelId: 'deepseek-v4-pro' },
        BUNDLED_CATALOG.modelRegistry,
        directDeepSeek,
      ).timeOfUseSchedule,
    ).toBe(DEEPSEEK_TIME_OF_USE_SCHEDULE);
    expect(
      readModelPriceOverrideView(
        { providerId: relayDeepSeek.id, agent: 'pi', modelId: 'deepseek-v4-pro' },
        BUNDLED_CATALOG.modelRegistry,
        relayDeepSeek,
      ).timeOfUseSchedule,
    ).toBeUndefined();
  });

  it('normalizes valid time-of-use overrides and drops malformed schedules', () => {
    const target = { providerId: 'deepseek', agent: 'pi' as const, modelId: 'deepseek-v4-pro' };
    const key = __testing.overrideKey(target);
    const normalized = __testing.normalize({
      version: 1,
      entries: {
        [key]: {
          ...target,
          values: {
            currency: 'USD',
            inputPerMtok: 3,
            outputPerMtok: 9,
            timeOfUse: {
              schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
              offPeak: { inputPerMtok: 1.2, outputPerMtok: 4.5, cacheReadPerMtok: 0.1 },
            },
          },
          baseReference: null,
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
      },
    });
    expect(normalized.entries[key]?.values.timeOfUse).toEqual({
      schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
      offPeak: { inputPerMtok: 1.2, outputPerMtok: 4.5, cacheReadPerMtok: 0.1 },
    });

    const malformed = __testing.normalize({
      version: 1,
      entries: {
        [key]: {
          ...target,
          values: {
            inputPerMtok: 3,
            outputPerMtok: 9,
            timeOfUse: {
              schedule: 'unknown-schedule',
              offPeak: { inputPerMtok: -1, outputPerMtok: 4.5 },
            },
          },
          baseReference: null,
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
      },
    });
    expect(malformed.entries[key]?.values.timeOfUse).toBeUndefined();
  });

  it('inspectModelPriceOverrides accepts valid timeOfUse and flags malformed timeOfUse', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-tou-inspect-'));
    try {
      const target = { providerId: 'deepseek', agent: 'pi' as const, modelId: 'deepseek-v4-pro' };
      const key = __testing.overrideKey(target);
      fs.writeFileSync(
        path.join(tmpDir, 'model-price-overrides.json'),
        JSON.stringify({
          version: 1,
          entries: {
            [key]: {
              ...target,
              values: {
                currency: 'CNY',
                inputPerMtok: 3,
                outputPerMtok: 9,
                timeOfUse: {
                  schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
                  offPeak: { inputPerMtok: 1.2, outputPerMtok: 4.5, cacheReadPerMtok: 0.1 },
                },
              },
              baseReference: null,
              updatedAt: '2026-12-22T00:00:00.000Z',
            },
          },
        }),
      );
      const valid = inspectModelPriceOverrides(tmpDir);
      expect(valid.status).toBe('ready');
      if (valid.status === 'ready') {
        expect(valid.value.entries[key]?.values.timeOfUse?.offPeak.inputPerMtok).toBe(1.2);
      }

      fs.writeFileSync(
        path.join(tmpDir, 'model-price-overrides.json'),
        JSON.stringify({
          version: 1,
          entries: {
            [key]: {
              ...target,
              values: {
                currency: 'CNY',
                inputPerMtok: 3,
                outputPerMtok: 9,
                timeOfUse: {
                  schedule: 'bad-schedule',
                  offPeak: { inputPerMtok: 1.2, outputPerMtok: 4.5 },
                },
              },
              baseReference: null,
              updatedAt: '2026-12-22T00:00:00.000Z',
            },
          },
        }),
      );
      const invalid = inspectModelPriceOverrides(tmpDir);
      expect(invalid.status).toBe('unreadable');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('accepts timeOfUse and null clearing in cloudProviderSettings and settingsReadCatalog schemas', () => {
    const basePayload = {
      op: 'model-call' as const,
      ownerGeneration: 1,
      call: 'price-set' as const,
      target: { providerId: 'deepseek', agent: 'pi' as const, modelId: 'deepseek-chat' },
    };
    expect(
      cloudProviderSettingsRequestSchema.safeParse({
        ...basePayload,
        value: {
          currency: 'CNY',
          inputPerMtok: 3,
          outputPerMtok: 9,
          cacheReadPerMtok: 0.3,
          cacheCreatePerMtok: null,
          timeOfUse: {
            schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
            offPeak: {
              inputPerMtok: 1.2,
              outputPerMtok: 4.5,
              cacheReadPerMtok: 0.1,
              cacheCreatePerMtok: null,
            },
          },
        },
      }).success,
    ).toBe(true);
    expect(
      cloudProviderSettingsRequestSchema.safeParse({
        ...basePayload,
        value: {
          currency: 'CNY',
          inputPerMtok: 3,
          outputPerMtok: 9,
          timeOfUse: null,
        },
      }).success,
    ).toBe(true);
    expect(
      SETTINGS_READ_COLLECTION_CATALOG.modelPrices.entrySchema.safeParse({
        ordinal: 1,
        source: 'override',
        currency: 'CNY',
        inputPerMtok: 3,
        outputPerMtok: 9,
        timeOfUse: {
          schedule: DEEPSEEK_TIME_OF_USE_SCHEDULE,
          offPeak: { inputPerMtok: 1.2, outputPerMtok: 4.5, cacheReadPerMtok: 0.1 },
        },
      }).success,
    ).toBe(true);
  });
});
