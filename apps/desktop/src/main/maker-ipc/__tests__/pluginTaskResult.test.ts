import { describe, expect, it } from 'vitest';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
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
    ], 80, { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7 });
    expect(subSummary.tokens).toBe(1336816);
    expect(resolvePluginSessionCostUsage(
      { totalCostCurrency: null, totalCostAmount: 0, totalCostIsApproximate: false },
      subSummary,
      7,
    )).toEqual({
      costUSD: 1.055544,
      approximate: true,
      costBasis: 'reference',
      reason: null,
    });

    const acpSummary = summarizePluginSessionMessages([
      {
        sessionId: 's2',
        role: 'assistant',
        createdAt: 200,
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
    ], null, { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7 });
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
    ], null, { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7 });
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
    ], null, { registry: BUNDLED_CATALOG.modelRegistry, usdToCny: 7 });
    expect(resolvePluginSessionCostUsage(null, partialUnpriced, 7)).toEqual({
      costUSD: null,
      approximate: false,
      costBasis: 'unknown',
      reason: 'Session contains unpriced model usage',
    });
  });
});
