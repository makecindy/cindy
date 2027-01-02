import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { gatewayPricingCatalog } from '../../../shared/modelPriceQuote.js';
import { buildClaudeTurnUsageDetails, resolveClaudeTurnCostSinks } from '../../usage/turnCostCalculator.js';
import { assertPluginTaskResult } from '../pluginTaskService.js';
import {
  resolvePluginSessionCostUsage,
  resolvePluginSessionTokenUsage,
  summarizePluginSessionMessages,
} from '../pluginTaskCore.js';
import { handlePluginTaskRequest } from '../../cindy-brain/taskSlot.js';
import type { InstalledGhost } from '../../../shared/ghost.js';

describe('collaboration results across the plugin task pipe', () => {
  it.each(['startTeam', 'releaseWorker'] as const)(
    '%s rejects service failures without leaking diagnostics',
    async (kind) => {
      for (const code of ['PERMISSION_DENIED', 'CONFIRMATION_TIMEOUT', 'WORKER_BUSY', 'INTERNAL']) {
        const result = await handlePluginTaskRequest(
          'plugin',
          kind === 'startTeam'
            ? { type: 'tasks-request', kind, taskId: 'task' }
            : { type: 'tasks-request', kind, taskId: 'task', workerId: 'worker', completedAt: 100 },
          {
            getGhost: () =>
              ({
                enabled: true,
                taskCapabilityApproved: true,
                approval: { state: 'approved', revision: 'r' },
                manifest: { agent: { tasks: true } },
              }) as InstalledGhost,
            isCurrent: () => true,
            handler: async () => {
              const serviceResult = {
                ok: false,
                errorCode: code,
                message: '/private/internal-diagnostic',
              };
              assertPluginTaskResult(serviceResult, 'Collaboration operation failed');
              return serviceResult;
            },
          },
        );
        expect(result).toEqual({
          ok: false,
          error: { code, message: 'Collaboration operation failed', retryable: false },
        });
      }
    },
  );
  it('keeps successful result payloads unchanged and supplies a fallback failure code', () => {
    expect(() => assertPluginTaskResult({ ok: true }, 'unused')).not.toThrow();
    expect(() => assertPluginTaskResult({ ok: false }, 'Unavailable')).toThrow('Unavailable');
    try {
      assertPluginTaskResult({ ok: false }, 'Unavailable');
    } catch (e) {
      expect(e).toMatchObject({ name: 'PluginTaskError', code: 'HOST_NOT_READY' });
    }
  });
  it('resolves session token usage from daily_session_usage and message turnUsageDetails without double counting', () => {
    expect(resolvePluginSessionTokenUsage(0, 4444382)).toBe(4444382);
    expect(resolvePluginSessionTokenUsage(null, 1382528)).toBe(1382528);
    expect(resolvePluginSessionTokenUsage(0, 0, 2550000)).toBe(2550000);
    expect(resolvePluginSessionTokenUsage(1663556, 1663556, 1663556)).toBe(1663556);
    expect(resolvePluginSessionTokenUsage(2000000, 1500000, 1800000)).toBe(2000000);
    expect(resolvePluginSessionTokenUsage(0, 0, 0)).toBe(0);
    expect(resolvePluginSessionTokenUsage(null, undefined, undefined)).toBeNull();
  });

  it('resolves subscription, ACP catalog fallback, CNY conversion, cleared sessions, and unpriced models truthfully', () => {
    const subSummary = summarizePluginSessionMessages([
      {
        sessionId: 's1',
        role: 'assistant',
        createdAt: 100,
        agentMeta: JSON.stringify({
          turnCost: { amount: 1.0555438, currency: 'USD', approximate: true, kind: 'value-estimate' },
          turnUsageDetails: { inputTokens: 25, outputTokens: 26965, cacheReadTokens: 1277239, cacheCreateTokens: 32587, totalTokens: 1336816, model: 'claude-opus-5-5' },
        }),
      },
      {
        sessionId: 's1',
        role: 'assistant',
        createdAt: 50,
        agentMeta: JSON.stringify({
          turnCost: { amount: 9.99, currency: 'USD', approximate: true, kind: 'value-estimate' },
          turnUsageDetails: { totalTokens: 500000, model: 'claude-opus-5-5' },
        }),
      },
    ], { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7 });
    expect(subSummary.tokens).toBe(1836816);
    expect(resolvePluginSessionCostUsage(
      { totalCostCurrency: null, totalCostAmount: 0, totalCostIsApproximate: false },
      subSummary,
      7,
    )).toEqual({
      costUSD: 11.045544,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const acpSummary = summarizePluginSessionMessages([
      {
        sessionId: 's2',
        role: 'assistant',
        createdAt: Date.parse('2026-11-21T00:00:00Z'),
        agentMeta: JSON.stringify({
          turnUsageDetails: {
            inputTokens: 360556,
            outputTokens: 223200,
            cacheReadTokens: 12723570,
            cacheCreateTokens: 0,
            totalTokens: 13307326,
            model: 'gemini-4-neon',
          },
        }),
      },
    ], { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7 });
    expect(acpSummary.tokens).toBe(13307326);
    expect(resolvePluginSessionCostUsage(null, acpSummary, 7)).toEqual({
      costUSD: 6.338204,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const cnySummary = summarizePluginSessionMessages([
      {
        sessionId: 's3',
        role: 'assistant',
        createdAt: 300,
        agentMeta: JSON.stringify({
          turnCost: { amount: 14, currency: 'CNY', approximate: false, kind: 'actual-cost' },
          turnUsageDetails: { totalTokens: 100000, model: 'deepseek-v4-pro' },
        }),
      },
    ], { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7 });
    expect(resolvePluginSessionCostUsage(null, cnySummary, 7)).toEqual({
      costUSD: 2,
      approximate: true,
      costBasis: 'actual',
      reason: null,
    });

    expect(resolvePluginSessionCostUsage(
      { totalCostCurrency: 'CNY', totalCostAmount: 7, totalCostIsApproximate: false },
      null,
      7,
    )).toEqual({
      costUSD: 1,
      approximate: true,
      costBasis: 'actual',
      reason: null,
    });

    expect(resolvePluginSessionCostUsage(
      { totalCostCurrency: 'USD', totalCostAmount: 3.5, totalCostIsApproximate: false },
      null,
      7,
    )).toEqual({
      costUSD: 3.5,
      approximate: false,
      costBasis: 'actual',
      reason: null,
    });

    const partialUnpriced = summarizePluginSessionMessages([
      {
        sessionId: 's4',
        role: 'assistant',
        createdAt: 100,
        agentMeta: JSON.stringify({
          turnCost: { amount: 0.5, currency: 'USD', approximate: false, kind: 'actual-cost' },
          turnUsageDetails: { totalTokens: 1000, model: 'gpt-6-luna' },
        }),
      },
      {
        sessionId: 's4',
        role: 'assistant',
        createdAt: 200,
        agentMeta: JSON.stringify({
          turnUsageDetails: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheCreateTokens: 0, totalTokens: 1200, model: 'private-custom-model' },
        }),
      },
    ], { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7 });
    expect(resolvePluginSessionCostUsage(null, partialUnpriced, 7)).toEqual({
      costUSD: null,
      approximate: false,
      costBasis: 'unknown',
      reason: 'Session contains unpriced model usage',
    });
  });

  it.each([
    ['gemini-4-argon', '2026-11-30', 1_000_000, 0, 2],
    ['gemini-4-argon', '2026-12-01', 1_000_000, 0, 4],
    ['gemini-3.1-pro-preview', '2026-11-30', 199_999, 0, 0.399998],
    ['gemini-3.1-pro-preview', '2026-11-30', 199_999, 2, null],
  ])('prices %s at the receipt date %s only when the input bound supports it', (model, day, inputTokens, cacheReadTokens, costUSD) => {
    const summary = summarizePluginSessionMessages([{
      sessionId: 'history', role: 'assistant', createdAt: Date.parse(day),
      agentMeta: JSON.stringify({ turnUsageDetails: { model, inputTokens, cacheReadTokens } }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, summary).costUSD).toBe(costUSD);
  });

  it('does not expose a stored partial receipt as complete session cost', () => {
    const summary = summarizePluginSessionMessages([{
      sessionId: 'partial', role: 'assistant', createdAt: Date.parse('2026-11-30'),
      agentMeta: JSON.stringify({
        turnCost: { amount: 0.02, currency: 'USD', kind: 'value-estimate' },
        turnUsageDetails: { inputTokens: 4000, hasUnpricedUsage: true },
      }),
    }]);
    expect(summary.tokens).toBe(4000);
    expect(resolvePluginSessionCostUsage(null, summary).costUSD).toBeNull();
  });

  it('does not independently price historical rows for aliases of the same banded model', () => {
    const summary = summarizePluginSessionMessages([{
      sessionId: 'history', role: 'assistant', createdAt: Date.parse('2026-11-30'),
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          inputTokens: 200_000,
          cacheReadTokens: 20_000,
          perModelTokens: ['gemini-3.1-pro-preview', 'google/gemini-3.1-pro-preview'].map(model => ({
            model, inputTokens: 100_000, cacheReadTokens: 10_000,
          })),
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(summary.tokens).toBe(220_000);
    expect(resolvePluginSessionCostUsage(null, summary).costUSD).toBeNull();
  });

  it('restores discounted gateway rows to undiscounted USD and keeps tiered or fast gateway multipliers', () => {
    const at = Date.parse('2026-12-10T00:00:00Z');
    const gatewayPricing = gatewayPricingCatalog([
      {
        id: 'anthropic/claude-opus-5-5',
        currency: 'CNY',
        inputCostPerToken: 0.000028,
        outputCostPerToken: 0.00014,
        cacheReadInputTokenCost: 0.0000014,
        cacheCreationInputTokenCost: 0.000035,
        costDiscount: 0.2,
      },
      {
        id: 'x-ai-grok/grok-4.7',
        currency: 'CNY',
        inputCostPerToken: 0.000014,
        outputCostPerToken: 0.000042,
        cacheReadInputTokenCost: 0.0000035,
        inputCostPerTokenAbove200kTokens: 0.000028,
        outputCostPerTokenAbove200kTokens: 0.000084,
        costDiscount: 0.9,
      },
    ], 'CNY');

    const flatGateway = summarizePluginSessionMessages([{
      sessionId: 'gw-flat',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 22.4, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        turnUsageDetails: {
          providerId: 'xd',
          billingSource: 'cindy-ai',
          model: 'anthropic/claude-opus-5-5',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_000_000,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7, gatewayPricing });
    expect(resolvePluginSessionCostUsage(null, flatGateway, 7)).toEqual({
      costUSD: 4,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const fastGateway = summarizePluginSessionMessages([{
      sessionId: 'gw-fast',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 44.8, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        turnUsageDetails: {
          providerId: 'xd',
          billingSource: 'cindy-ai',
          model: 'anthropic/claude-opus-5-5',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_000_000,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7, gatewayPricing });
    expect(resolvePluginSessionCostUsage(null, fastGateway, 7)).toEqual({
      costUSD: 8,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const multiStepDiscountedGrok = summarizePluginSessionMessages([{
      sessionId: 'gw-grok',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 0.7, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        turnUsageDetails: {
          providerId: 'xd',
          billingSource: 'cindy-ai',
          model: 'x-ai-grok/grok-4.7',
          inputTokens: 300_000,
          outputTokens: 50_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 350_000,
          perModelCost: [{
            model: 'x-ai-grok/grok-4.7',
            providerId: 'xd',
            billingSource: 'cindy-ai',
            money: { amount: 0.7, currency: 'CNY', approximate: false, kind: 'actual-cost' },
          }],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7, gatewayPricing });
    expect(resolvePluginSessionCostUsage(null, multiStepDiscountedGrok, 7)).toEqual({
      costUSD: 1,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });
  });

  it('leaves a mixed-model gateway turn unpriced when part of its charge has no model', () => {
    const at = Date.parse('2026-12-10T00:00:00Z');
    const gatewayPricing = gatewayPricingCatalog([
      {
        id: 'anthropic/claude-opus-5-5',
        currency: 'CNY',
        inputCostPerToken: 0.000028,
        outputCostPerToken: 0.00014,
        costDiscount: 0.2,
      },
    ], 'CNY');
    const mixed = summarizePluginSessionMessages([{
      sessionId: 'gw-mixed',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 30, currency: 'CNY', approximate: false, kind: 'actual-cost' },
        turnUsageDetails: {
          providerId: 'xd',
          billingSource: 'cindy-ai',
          model: 'anthropic/claude-opus-5-5',
          inputTokens: 1_100_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_100_000,
          perModelTokens: [
            { model: 'anthropic/claude-opus-5-5', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
            { model: 'vendor/subagent', inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
          ],
          perModelCost: [
            { model: 'anthropic/claude-opus-5-5', providerId: 'xd', billingSource: 'cindy-ai', money: { amount: 22.4, currency: 'CNY', approximate: false, kind: 'actual-cost' } },
          ],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7, gatewayPricing });
    expect(resolvePluginSessionCostUsage(null, mixed, 7).costUSD).toBeNull();
  });

  it('supplements an unobserved flat-rate subagent alongside a main SDK charge', () => {
    const model = 'claude-opus-5-5';
    const cache = { cacheReadTokensDelta: 0, cacheCreateTokensDelta: 0 };
    const deltas = [
      { model, ...cache, inputTokensDelta: 1_000_000, outputTokensDelta: 0, costUsdDelta: 4 },
      { model: 'claude-haiku-5-5', ...cache, inputTokensDelta: 10_000, outputTokensDelta: 20_000, costUsdDelta: 0 },
    ];
    const { perModel, turnMoney } = resolveClaudeTurnCostSinks(deltas, null, {
      providerId: 'custom-provider', billingRoute: 'provider-api', region: 'global', accessKind: 'api', selectedModel: model,
    }, [{
      id: 'claude:1:__main__', model, inputTokens: 1_000_000, outputTokens: 0,
      cacheReadTokens: 0, cacheCreateTokens: 0, complete: true,
    }], true);
    const turnUsageDetails = buildClaudeTurnUsageDetails(
      undefined, deltas, model, perModel, undefined, undefined, undefined, undefined,
      perModel.some(item => item.unpriced && !item.money),
    );
    const summary = summarizePluginSessionMessages([{
      sessionId: 'unobserved-subagent',
      role: 'assistant',
      createdAt: Date.parse('2026-12-10T00:00:00Z'),
      agentMeta: JSON.stringify({ turnCost: turnMoney, turnUsageDetails }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, summary)).toMatchObject({ costUSD: 4.011, costBasis: 'mixed' });
  });

  it.each([
    { model: 'auto', models: undefined },
    { model: undefined, models: ['auto', 'claude-haiku-5-5'] },
    { model: undefined, models: ['claude-haiku-5-5', 'auto/gpt-6.2-sol'] },
  ])('keeps explicitly unpriced Auto tokens unknown for $model / $models', ({ model, models }) => {
    const perModelTokens = [{ model: 'gpt-6.2-sol', inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 }];
    if (models) perModelTokens.push({ model: 'claude-haiku-5-5', inputTokens: 10_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 });
    const totalTokens = models ? 110_000 : 100_000;
    const summary = summarizePluginSessionMessages([{
      sessionId: 'auto-fast',
      role: 'assistant',
      createdAt: Date.parse('2026-12-10T00:00:00Z'),
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          model,
          models,
          providerId: 'xd',
          hasUnpricedUsage: true,
          totalTokens,
          inputTokens: totalTokens,
          perModelTokens,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(summary.tokens).toBe(totalTokens);
    expect(resolvePluginSessionCostUsage(null, summary).costUSD).toBeNull();
  });

  it('prices prefixed historical turns and leaves banded or uncovered subagent usage unpriced', () => {
    const at = Date.parse('2026-12-10T00:00:00Z');
    const prefixedCodex = summarizePluginSessionMessages([{
      sessionId: 'codex-prefixed',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          model: 'openai-codex/gpt-6.2-sol',
          inputTokens: 100_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 110_000,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, prefixedCodex)).toEqual({
      costUSD: 0.3,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const unprovenSingleRequestHighTier = summarizePluginSessionMessages([{
      sessionId: 'codex-single',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          model: 'openai-codex/gpt-6.2-sol',
          inputTokens: 300_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 310_000,
          steps: 1,
          trace: { requests: 1 },
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, unprovenSingleRequestHighTier).costUSD).toBeNull();

    const aliasedBanded = summarizePluginSessionMessages([{
      sessionId: 'codex-alias-band',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          inputTokens: 300_000,
          perModelTokens: ['openai-codex/gpt-6.2-sol', 'openai/gpt-6.2-sol'].map(model => ({
            model, inputTokens: 150_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
          })),
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, aliasedBanded).costUSD).toBeNull();

    const multiStepBoundedCodex = summarizePluginSessionMessages([{
      sessionId: 'codex-bounded',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          model: 'openai-codex/gpt-6.2-sol',
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_100_000,
          maxRequestInputTokens: 120_000,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, multiStepBoundedCodex)).toEqual({
      costUSD: 3,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const multiStepOverBandCodex = summarizePluginSessionMessages([{
      sessionId: 'codex-over-band',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          model: 'openai-codex/gpt-6.2-sol',
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_100_000,
          maxRequestInputTokens: 280_000,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, multiStepOverBandCodex).costUSD).toBeNull();

    const uncoveredSubagentModel = summarizePluginSessionMessages([{
      sessionId: 'claude-subagent',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 4, currency: 'USD', approximate: true, kind: 'value-estimate' },
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          inputTokens: 1_010_000,
          outputTokens: 20_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_030_000,
          perModelTokens: [
            { model: 'claude-opus-5-5', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
            { model: 'claude-haiku-5-5', inputTokens: 10_000, outputTokens: 20_000, cacheReadTokens: 0, cacheCreateTokens: 0 },
          ],
          perModelCost: [
            { model: 'claude-opus-5-5', money: { amount: 4, currency: 'USD', approximate: true, kind: 'value-estimate' } },
          ],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, uncoveredSubagentModel)).toMatchObject({
      costUSD: 4.011,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const uncoveredHaikuOverBand = summarizePluginSessionMessages([{
      sessionId: 'claude-subagent-over-band',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 22.3482, currency: 'USD', approximate: true, kind: 'value-estimate' },
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          inputTokens: 1_117_425,
          outputTokens: 22,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_117_447,
          perModelTokens: [
            { model: 'claude-fable-5-2', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
            { model: 'claude-haiku-5-5', inputTokens: 117_425, outputTokens: 22, cacheReadTokens: 0, cacheCreateTokens: 0 },
          ],
          perModelCost: [
            { model: 'claude-fable-5-2', money: { amount: 22.3482, currency: 'USD', approximate: true, kind: 'value-estimate' } },
          ],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, uncoveredHaikuOverBand).costUSD).toBeNull();

    const uncoveredHaikuWithCacheCreate = summarizePluginSessionMessages([{
      sessionId: 'claude-subagent-cache-create',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 4, currency: 'USD', approximate: true, kind: 'value-estimate' },
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          inputTokens: 1_001_000,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheCreateTokens: 500,
          totalTokens: 1_001_700,
          perModelTokens: [
            { model: 'claude-opus-5-5', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
            { model: 'claude-haiku-5-5', inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheCreateTokens: 500 },
          ],
          perModelCost: [
            { model: 'claude-opus-5-5', money: { amount: 4, currency: 'USD', approximate: true, kind: 'value-estimate' } },
          ],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, uncoveredHaikuWithCacheCreate).costUSD).toBeNull();

    const uncoveredModelWithFastVariant = summarizePluginSessionMessages([{
      sessionId: 'claude-subagent-fast-variant',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 0.01, currency: 'USD', approximate: true, kind: 'value-estimate' },
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          inputTokens: 2_000,
          outputTokens: 500,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 2_500,
          perModelTokens: [
            { model: 'claude-haiku-5-5', inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheCreateTokens: 0 },
            { model: 'claude-opus-5-5', inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 0, cacheCreateTokens: 0 },
          ],
          perModelCost: [
            { model: 'claude-haiku-5-5', money: { amount: 0.01, currency: 'USD', approximate: true, kind: 'value-estimate' } },
          ],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, uncoveredModelWithFastVariant).costUSD).toBeNull();

    const uncoveredMarkedUnpriced = summarizePluginSessionMessages([{
      sessionId: 'claude-subagent-explicit-unpriced',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 4, currency: 'USD', approximate: true, kind: 'value-estimate' },
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          hasUnpricedUsage: true,
          inputTokens: 1_001_000,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_001_200,
          perModelTokens: [
            { model: 'claude-opus-5-5', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
            { model: 'claude-haiku-5-5', inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheCreateTokens: 0 },
          ],
          perModelCost: [
            { model: 'claude-opus-5-5', money: { amount: 4, currency: 'USD', approximate: true, kind: 'value-estimate' } },
          ],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, uncoveredMarkedUnpriced).costUSD).toBeNull();

    const uncoveredIncompleteTotals = summarizePluginSessionMessages([{
      sessionId: 'claude-subagent-incomplete-totals',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 4, currency: 'USD', approximate: true, kind: 'value-estimate' },
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          inputTokens: 1_500_000,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_500_200,
          perModelTokens: [
            { model: 'claude-opus-5-5', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
            { model: 'claude-haiku-5-5', inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheCreateTokens: 0 },
          ],
          perModelCost: [
            { model: 'claude-opus-5-5', money: { amount: 4, currency: 'USD', approximate: true, kind: 'value-estimate' } },
          ],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, uncoveredIncompleteTotals).costUSD).toBeNull();

    const uncoveredGatewayModel = summarizePluginSessionMessages([{
      sessionId: 'gateway-subagent',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnCost: { amount: 4, currency: 'USD', approximate: false, kind: 'actual-cost' },
        turnUsageDetails: {
          providerId: 'xd',
          billingSource: 'cindy-ai',
          inputTokens: 1_001_000,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 1_001_200,
          perModelTokens: [
            { model: 'claude-opus-5-5', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 },
            { model: 'claude-haiku-5-5', inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 0, cacheCreateTokens: 0 },
          ],
          perModelCost: [
            { model: 'claude-opus-5-5', billingSource: 'cindy-ai', money: { amount: 4, currency: 'USD', approximate: false, kind: 'actual-cost' } },
          ],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, uncoveredGatewayModel).costUSD).toBeNull();
  });

  it('prices single-turn banded sessions using verified runtime contextWindow and ties the bound to the recorded turn', () => {
    const at = Date.parse('2026-12-12T13:20:00Z');
    const astraSession = {
      contextWindow: 258_400,
      contextWindowRuntime: 258_400,
      contextTokens: 38_926,
      clearedAt: null,
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      agentKind: 'codex',
      parentSessionId: null,
      forkedAtMessageId: null,
      pendingModelChoice: null,
      hasCustomContextWindowBudget: false,
    };
    const astraTurn = {
      sessionId: 'astra-272k',
      role: 'assistant',
      createdAt: at,
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        nativeForkAnchor: { agentKind: 'codex' },
        turnUsageDetails: {
          providerId: 'openai',
          billingSource: 'unknown',
          model: 'gpt-6.3-astra',
          inputTokens: 35_332,
          outputTokens: 6_016,
          cacheReadTokens: 396_160,
          cacheCreateTokens: 0,
          totalTokens: 437_508,
          perModelTokens: [{
            model: 'gpt-6.3-astra',
            providerId: 'openai',
            billingSource: 'unknown',
            inputTokens: 35_332,
            outputTokens: 6_016,
            cacheReadTokens: 396_160,
            cacheCreateTokens: 0,
          }],
          firstUserRound: true,
        },
      }),
    };

    const bounded = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, bounded)).toEqual({
      costUSD: 0.68176,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const withSingleUserPromptAndCommentary = summarizePluginSessionMessages([
      {
        sessionId: 'astra-272k',
        role: 'user',
        createdAt: at - 2000,
        agentKind: 'codex',
        agentMeta: JSON.stringify({
          executionModel: { agentKind: 'codex', model: 'gpt-6.3-astra', providerId: 'openai' },
        }),
      },
      {
        sessionId: 'astra-272k',
        role: 'assistant',
        createdAt: at - 1000,
        agentKind: 'codex',
        agentMeta: JSON.stringify({ assistantPhase: 'commentary' }),
      },
      astraTurn,
    ], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, withSingleUserPromptAndCommentary).costUSD).toBe(0.68176);

    const switchedToSmallerModel = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: {
        ...astraSession,
        model: 'claude-sonnet-4-6',
        contextWindow: 200_000,
        contextWindowRuntime: 200_000,
        contextTokens: 38_926,
      },
    });
    expect(resolvePluginSessionCostUsage(null, switchedToSmallerModel).costUSD).toBeNull();

    const variantTurn = {
      sessionId: 'astra-1m-switched',
      role: 'assistant',
      createdAt: at,
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'openai',
          billingSource: 'unknown',
          model: 'gpt-6.3-astra[1m]',
          inputTokens: 300_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 301_000,
          firstUserRound: true,
        },
      }),
    };
    const matchingVariant = summarizePluginSessionMessages([variantTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: {
        ...astraSession,
        model: 'gpt-6.3-astra[1m]',
        contextWindow: 258_400,
        contextWindowRuntime: 258_400,
        contextTokens: 50_000,
      },
    });
    expect(resolvePluginSessionCostUsage(null, matchingVariant).costUSD).toBe(2.44);

    const switchedFrom1mVariant = summarizePluginSessionMessages([variantTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: {
        ...astraSession,
        model: 'gpt-6.3-astra',
        contextWindow: 258_400,
        contextWindowRuntime: 258_400,
        contextTokens: 50_000,
      },
    });
    expect(resolvePluginSessionCostUsage(null, switchedFrom1mVariant).costUSD).toBeNull();

    const switchedProvider = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: { ...astraSession, providerId: 'xd' },
    });
    expect(resolvePluginSessionCostUsage(null, switchedProvider).costUSD).toBeNull();

    const switchedToDefaultProvider = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: { ...astraSession, providerId: null },
    });
    expect(resolvePluginSessionCostUsage(null, switchedToDefaultProvider).costUSD).toBeNull();

    const missingTurnProvider = summarizePluginSessionMessages([{
      ...astraTurn,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          model: 'gpt-6.3-astra',
          inputTokens: 35_332,
          outputTokens: 6_016,
          cacheReadTokens: 396_160,
          cacheCreateTokens: 0,
          totalTokens: 437_508,
          firstUserRound: true,
        },
      }),
    }], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, missingTurnProvider).costUSD).toBeNull();

    const switchedAgentKind = summarizePluginSessionMessages([{
      ...astraTurn,
      agentKind: 'pi',
      agentMeta: JSON.stringify({
        nativeForkAnchor: { agentKind: 'pi' },
        turnUsageDetails: {
          providerId: 'openai',
          model: 'gpt-6.3-astra',
          inputTokens: 35_332,
          outputTokens: 6_016,
          cacheReadTokens: 396_160,
          cacheCreateTokens: 0,
          totalTokens: 437_508,
          firstUserRound: true,
        },
      }),
    }], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, switchedAgentKind).costUSD).toBeNull();

    const missingTurnAgentKind = summarizePluginSessionMessages([{
      sessionId: 'astra-272k',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'openai',
          model: 'gpt-6.3-astra',
          inputTokens: 35_332,
          outputTokens: 6_016,
          cacheReadTokens: 396_160,
          cacheCreateTokens: 0,
          totalTokens: 437_508,
          firstUserRound: true,
        },
      }),
    }], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, missingTurnAgentKind).costUSD).toBeNull();

    const mismatchedUserExecutionModel = summarizePluginSessionMessages([
      {
        sessionId: 'astra-272k',
        role: 'user',
        createdAt: at - 1000,
        agentKind: 'codex',
        agentMeta: JSON.stringify({
          executionModel: { agentKind: 'codex', model: 'gpt-6.2-astra', providerId: 'openai' },
        }),
      },
      astraTurn,
    ], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, mismatchedUserExecutionModel).costUSD).toBeNull();

    const unverifiedRuntime = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: { ...astraSession, contextWindowRuntime: null },
    });
    expect(resolvePluginSessionCostUsage(null, unverifiedRuntime).costUSD).toBeNull();

    const mismatchedRuntime = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: { ...astraSession, contextWindowRuntime: 1_050_000 },
    });
    expect(resolvePluginSessionCostUsage(null, mismatchedRuntime).costUSD).toBeNull();

    const overflowedContext = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: { ...astraSession, contextTokens: 280_000 },
    });
    expect(resolvePluginSessionCostUsage(null, overflowedContext).costUSD).toBeNull();

    const clearedSession = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: { ...astraSession, clearedAt: at - 1000 },
    });
    expect(resolvePluginSessionCostUsage(null, clearedSession).costUSD).toBeNull();

    const forkedSession = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: { ...astraSession, parentSessionId: 'parent-session' },
    });
    expect(resolvePluginSessionCostUsage(null, forkedSession).costUSD).toBeNull();

    const pendingChoiceSession = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: { ...astraSession, pendingModelChoice: '{"model":"gpt-6.3-astra"}' },
    });
    expect(resolvePluginSessionCostUsage(null, pendingChoiceSession).costUSD).toBeNull();

    const customBudgetSession = summarizePluginSessionMessages([astraTurn], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: { ...astraSession, hasCustomContextWindowBudget: true },
    });
    expect(resolvePluginSessionCostUsage(null, customBudgetSession).costUSD).toBeNull();

    const rebuiltSession = summarizePluginSessionMessages([
      {
        sessionId: 'astra-272k',
        role: 'context_rebuild',
        createdAt: at - 500,
        agentMeta: null,
        rewindAt: at - 500,
      },
      astraTurn,
    ], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, rebuiltSession).costUSD).toBeNull();

    const agentSwitchedSession = summarizePluginSessionMessages([
      {
        sessionId: 'astra-272k',
        role: 'agent_switch',
        createdAt: at + 500,
        agentMeta: null,
        rewindAt: null,
      },
      astraTurn,
    ], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, agentSwitchedSession).costUSD).toBeNull();

    const modelChangeMarkerSession = summarizePluginSessionMessages([
      {
        sessionId: 'astra-272k',
        role: 'assistant',
        createdAt: at - 500,
        agentKind: 'codex',
        agentMeta: JSON.stringify({ modelChange: { from: { model: 'gpt-6.2-astra' }, to: { model: 'gpt-6.3-astra' } } }),
      },
      astraTurn,
    ], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, modelChangeMarkerSession).costUSD).toBeNull();

    const rewoundHistorySession = summarizePluginSessionMessages([
      {
        sessionId: 'astra-272k',
        role: 'assistant',
        createdAt: at - 5000,
        agentKind: 'codex',
        rewindAt: at - 4000,
        agentMeta: JSON.stringify({
          turnCost: { amount: 5, currency: 'USD', approximate: false, kind: 'actual-cost' },
          turnUsageDetails: {
            providerId: 'openai',
            model: 'gpt-6.3-astra',
            inputTokens: 500_000,
            outputTokens: 1_000,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
            totalTokens: 501_000,
          },
        }),
      },
      astraTurn,
    ], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(rewoundHistorySession.tokens).toBe(437_508);
    expect(resolvePluginSessionCostUsage(null, rewoundHistorySession).costUSD).toBeNull();

    const multiTurnSession = summarizePluginSessionMessages([
      astraTurn,
      {
        sessionId: 'astra-272k',
        role: 'assistant',
        createdAt: at + 1000,
        agentKind: 'codex',
        agentMeta: JSON.stringify({
          turnUsageDetails: {
            providerId: 'openai',
            model: 'gpt-6.3-astra',
            inputTokens: 10_000,
            outputTokens: 1_000,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
            totalTokens: 11_000,
          },
        }),
      },
    ], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, multiTurnSession).costUSD).toBeNull();

    const explicitOverBand = summarizePluginSessionMessages([{
      sessionId: 'astra-explicit-over',
      role: 'assistant',
      createdAt: at,
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'openai',
          model: 'gpt-6.3-astra',
          inputTokens: 300_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 301_000,
          maxRequestInputTokens: 280_000,
          firstUserRound: true,
        },
      }),
    }], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, explicitOverBand).costUSD).toBeNull();

    const multipleUserRounds = summarizePluginSessionMessages([
      { sessionId: 'astra-272k', role: 'user', createdAt: at - 2000, agentKind: 'codex', agentMeta: null },
      astraTurn,
      { sessionId: 'astra-272k', role: 'user', createdAt: at + 1000, agentKind: 'codex', agentMeta: null },
    ], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, multipleUserRounds).costUSD).toBeNull();

    const multiModelSingleTurn = summarizePluginSessionMessages([{
      sessionId: 'astra-multi-model',
      role: 'assistant',
      createdAt: at,
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'openai',
          inputTokens: 310_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 311_000,
          firstUserRound: true,
          perModelTokens: [
            { model: 'gpt-6.3-astra', providerId: 'openai', inputTokens: 300_000, outputTokens: 500, cacheReadTokens: 0, cacheCreateTokens: 0 },
            { model: 'gpt-6.2-sol', providerId: 'openai', inputTokens: 10_000, outputTokens: 500, cacheReadTokens: 0, cacheCreateTokens: 0 },
          ],
        },
      }),
    }], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: astraSession,
    });
    expect(resolvePluginSessionCostUsage(null, multiModelSingleTurn).costUSD).toBeNull();
  });

  it('retries catalog reference pricing when a historical zero-receipt turn was marked hasUnpricedUsage', () => {
    const at = Date.parse('2026-12-10T00:00:00Z');
    const recovered = summarizePluginSessionMessages([{
      sessionId: 'muse-backfill',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'xd',
          model: 'muse-ember-1.1',
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 5_000_000,
          cacheCreateTokens: 0,
          totalTokens: 6_100_000,
          hasUnpricedUsage: true,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, recovered)).toEqual({
      costUSD: 0.115,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const stillUnknown = summarizePluginSessionMessages([{
      sessionId: 'still-unknown',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          model: 'private-unlisted-model',
          inputTokens: 100_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 110_000,
          hasUnpricedUsage: true,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, stillUnknown).costUSD).toBeNull();
  });

  it('fails closed on zero-receipt hasUnpricedUsage turns when pricing is non-standard or ambiguous', () => {
    const at = Date.parse('2026-12-10T00:00:00Z');
    const claudeNonStandard = summarizePluginSessionMessages([{
      sessionId: 'cc-unpriced-1h-cache',
      role: 'assistant',
      createdAt: at,
      agentKind: 'claude-code',
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          model: 'claude-opus-4-6',
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 50_000,
          totalTokens: 61_000,
          hasUnpricedUsage: true,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, claudeNonStandard)).toEqual({
      costUSD: null,
      approximate: false,
      costBasis: 'unknown',
      reason: 'Session contains unpriced model usage',
    });

    const claudeStdOnlyModelAmbiguous = summarizePluginSessionMessages([{
      sessionId: 'cc-unpriced-std-model',
      role: 'assistant',
      createdAt: at,
      agentKind: 'claude-code',
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          model: 'claude-sonnet-5-5',
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 11_000,
          hasUnpricedUsage: true,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, claudeStdOnlyModelAmbiguous).costUSD).toBeNull();

    const modelWithFastVariant = summarizePluginSessionMessages([{
      sessionId: 'unpriced-fast-variant',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          model: 'claude-opus-5-5',
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 11_000,
          hasUnpricedUsage: true,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, modelWithFastVariant).costUSD).toBeNull();

    const modelWithBatchVariant = summarizePluginSessionMessages([{
      sessionId: 'unpriced-batch-variant',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'anthropic',
          billingSource: 'subscription',
          model: 'claude-sonnet-4-6',
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 11_000,
          hasUnpricedUsage: true,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, modelWithBatchVariant).costUSD).toBeNull();

    const singleTurnBandedUnpriced = summarizePluginSessionMessages([{
      sessionId: 'astra-unpriced',
      role: 'assistant',
      createdAt: at,
      agentKind: 'codex',
      agentMeta: JSON.stringify({
        nativeForkAnchor: { agentKind: 'codex' },
        turnUsageDetails: {
          providerId: 'openai',
          billingSource: 'unknown',
          model: 'gpt-6.3-astra',
          inputTokens: 35_332,
          outputTokens: 6_016,
          cacheReadTokens: 396_160,
          cacheCreateTokens: 0,
          totalTokens: 437_508,
          firstUserRound: true,
          hasUnpricedUsage: true,
        },
      }),
    }], {
      registry: BUNDLED_CATALOG.modelRegistry,
      sessionContext: {
        contextWindow: 258_400,
        contextWindowRuntime: 258_400,
        contextTokens: 38_926,
        clearedAt: null,
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        agentKind: 'codex',
        parentSessionId: null,
        forkedAtMessageId: null,
        pendingModelChoice: null,
        hasCustomContextWindowBudget: false,
      },
    });
    expect(resolvePluginSessionCostUsage(null, singleTurnBandedUnpriced).costUSD).toBeNull();

    const modelWith1hCacheDiffNoAgentKind = summarizePluginSessionMessages([{
      sessionId: 'unpriced-1h-cache-no-kind',
      role: 'assistant',
      createdAt: at,
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          model: 'claude-sonnet-5-5',
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 50_000,
          totalTokens: 61_000,
          hasUnpricedUsage: true,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, modelWith1hCacheDiffNoAgentKind).costUSD).toBeNull();
  });

  it.each([
    ['gemini-helium', 0, 0.0225],
    ['claude-opus-5-6', 0, 0.06],
    ['gpt-6.3-astra', 0, 0.12],
    ['claude-sonnet-5-5', 5_000, 0.0425],
    ['muse-ember-1.1', 0, 0.00105],
  ])('backfills zero-receipt ACP hasUnpricedUsage turns for %s using standard reference pricing', (model, cacheCreateTokens, costUSD) => {
    const at = Date.parse('2026-12-22T00:00:00Z');
    const summary = summarizePluginSessionMessages([{
      sessionId: `acp-backfill-${model}`,
      role: 'assistant',
      createdAt: at,
      agentKind: 'acp',
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'acp-plugin',
          billingSource: 'subscription',
          hasUnpricedUsage: true,
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens,
          totalTokens: 11_000 + cacheCreateTokens,
          model,
          models: [model],
          perModelTokens: [{
            model,
            inputTokens: 10_000,
            outputTokens: 1_000,
            cacheReadTokens: 0,
            cacheCreateTokens,
          }],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, summary)).toEqual({
      costUSD,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });
  });

  it('keeps failing closed for unpriceable or zero-token ACP hasUnpricedUsage turns', () => {
    const at = Date.parse('2026-12-22T00:00:00Z');
    const unknownAcp = summarizePluginSessionMessages([{
      sessionId: 'acp-still-unknown',
      role: 'assistant',
      createdAt: at,
      agentKind: 'acp',
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'acp-plugin',
          billingSource: 'subscription',
          hasUnpricedUsage: true,
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 11_000,
          model: 'private-unlisted-model',
          models: ['private-unlisted-model'],
          perModelTokens: [{
            model: 'private-unlisted-model',
            inputTokens: 10_000,
            outputTokens: 1_000,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
          }],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, unknownAcp)).toEqual({
      costUSD: null,
      approximate: false,
      costBasis: 'unknown',
      reason: 'Session contains unpriced model usage',
    });

    const zeroTokenFlagged = summarizePluginSessionMessages([{
      sessionId: 'acp-zero-token-flagged',
      role: 'assistant',
      createdAt: at,
      agentKind: 'acp',
      agentMeta: JSON.stringify({
        turnUsageDetails: {
          providerId: 'acp-plugin',
          billingSource: 'subscription',
          hasUnpricedUsage: true,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 0,
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, zeroTokenFlagged)).toEqual({
      costUSD: null,
      approximate: false,
      costBasis: 'unknown',
      reason: 'Session contains unpriced model usage',
    });

    const partialAcp = summarizePluginSessionMessages([{
      sessionId: 'acp-partial-flagged',
      role: 'assistant',
      createdAt: at,
      agentKind: 'acp',
      agentMeta: JSON.stringify({
        turnCost: { amount: 0.02, currency: 'USD', kind: 'value-estimate' },
        turnUsageDetails: {
          providerId: 'acp-plugin',
          billingSource: 'subscription',
          hasUnpricedUsage: true,
          inputTokens: 10_000,
          outputTokens: 1_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 11_000,
          model: 'gemini-helium',
          models: ['gemini-helium'],
          perModelTokens: [{
            model: 'gemini-helium',
            inputTokens: 10_000,
            outputTokens: 1_000,
            cacheReadTokens: 0,
            cacheCreateTokens: 0,
          }],
        },
      }),
    }], { registry: BUNDLED_CATALOG.modelRegistry });
    expect(resolvePluginSessionCostUsage(null, partialAcp).costUSD).toBeNull();
  });
});
