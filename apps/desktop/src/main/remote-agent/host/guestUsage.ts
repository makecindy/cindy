import type { AgentEvent } from '@cindy/maker-core';

import { computeModelUsageDeltas, type ModelUsageCumulative } from '../../usage/modelUsageDelta';

export interface GuestUsageSample {
  model: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  sdkCostUsd: number;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function empty(model: string): GuestUsageSample {
  return { model, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 };
}

export function createGuestUsageMeter(kind: string) {
  let receiptEpoch: string | null = null;
  let receipts = new Map<string, GuestUsageSample>();
  let claudeBaseline: Map<string, ModelUsageCumulative> | undefined;
  const claudePending = new Map<string, GuestUsageSample>();

  return {
    observe(event: AgentEvent, currentModel: string): GuestUsageSample[] {
      if (event.type !== 'done' && event.type !== 'status') return [];
      const data = record(event.data);
      const fallbackModel = currentModel || 'unknown';
      const cumulative = record(data?.requestUsage);
      const liveSamples: GuestUsageSample[] = [];
      if (typeof cumulative?.epoch === 'string' && Array.isArray(cumulative.models)) {
        if (cumulative.epoch !== receiptEpoch) {
          receiptEpoch = cumulative.epoch;
          receipts = new Map();
          claudeBaseline = undefined;
          claudePending.clear();
        }
        const samples: GuestUsageSample[] = [];
        for (const raw of cumulative.models.slice(0, 4096)) {
          const row = record(raw);
          if (!row) continue;
          const model = typeof row.model === 'string' && row.model ? row.model : 'unknown';
          const previous = receipts.get(model) ?? empty(model);
          const next = { ...empty(model), inputTokens: count(row.inputTokens), outputTokens: count(row.outputTokens),
            cacheReadTokens: count(row.cacheReadTokens), cacheCreateTokens: count(row.cacheCreateTokens) };
          const delta = { ...empty(model) };
          for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const) {
            delta[key] = Math.max(0, next[key] - previous[key]);
            next[key] = Math.max(next[key], previous[key]);
          }
          receipts.set(model, next);
          if (delta.inputTokens || delta.outputTokens || delta.cacheReadTokens || delta.cacheCreateTokens) {
            samples.push(delta);
            if (kind === 'claude-code') {
              const pending = claudePending.get(model) ?? empty(model);
              for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const) pending[key] += delta[key];
              claudePending.set(model, pending);
            }
          }
        }
        if (kind !== 'claude-code' || event.type !== 'done') {
          if (event.type === 'done') samples.push({ ...empty(fallbackModel), turns: 1 });
          return samples;
        }
        liveSamples.push(...samples);
      }
      if (event.type !== 'done') return [];
      if ((kind === 'codex' || kind === 'pi') && receiptEpoch) return [{ ...empty(fallbackModel), turns: 1 }];
      if (kind === 'claude-code') {
        const modelUsage = record(data?.modelUsage);
        if (!modelUsage) return [...liveSamples, { ...empty(fallbackModel), turns: 1 }];
        const settlement = computeModelUsageDeltas(claudeBaseline, modelUsage, undefined, {
          cumulativeStartsAtZero: true,
        }).deltas;
        const { next, deltas } = computeModelUsageDeltas(claudeBaseline, modelUsage, undefined, {
          cumulativeStartsAtZero: data?.modelUsageCumulativeStartsAtZero === true,
        });
        claudeBaseline = next;
        const samples = deltas.map((delta) => ({
          model: delta.model,
          turns: 0,
          inputTokens: delta.inputTokensDelta,
          outputTokens: delta.outputTokensDelta,
          cacheReadTokens: delta.cacheReadTokensDelta,
          cacheCreateTokens: delta.cacheCreateTokensDelta,
          sdkCostUsd: delta.costUsdDelta,
        }));
        const settledModels = new Set(settlement.map(row => row.model));
        for (const settled of settlement) {
          const alternate = settled.model.endsWith('[1m]')
            ? settled.model.slice(0, -4) : settled.model + '[1m]';
          const keys = settledModels.has(alternate) ? [settled.model] : [settled.model, alternate];
          const sample = samples.find(item => item.model === settled.model);
          const coverage = { inputTokens: settled.inputTokensDelta, outputTokens: settled.outputTokensDelta,
            cacheReadTokens: settled.cacheReadTokensDelta, cacheCreateTokens: settled.cacheCreateTokensDelta };
          for (const model of keys) {
            const pending = claudePending.get(model);
            if (!pending) continue;
            for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens'] as const) {
              const covered = Math.min(coverage[key], pending[key]);
              if (sample) sample[key] = Math.max(0, sample[key] - covered);
              coverage[key] -= covered;
              pending[key] -= covered;
            }
            if (!(pending.inputTokens || pending.outputTokens || pending.cacheReadTokens || pending.cacheCreateTokens)) claudePending.delete(model);
          }
        }
        const primary = samples.reduce<GuestUsageSample | null>(
          (best, sample) => (!best || sample.outputTokens > best.outputTokens ? sample : best),
          null,
        );
        if (primary) primary.turns = 1;
        else samples.push({ ...empty(fallbackModel), turns: 1 });
        return [...liveSamples, ...samples];
      }
      const usage = record(data?.usage);
      const sample = { ...empty(fallbackModel), turns: 1 };
      if (usage) {
        sample.inputTokens = count(usage.promptTokens) || count(usage.inputTokens);
        sample.outputTokens = count(usage.completionTokens) || count(usage.outputTokens);
        sample.cacheReadTokens = count(usage.cachedTokens) || count(usage.cacheReadTokens);
        sample.cacheCreateTokens = count(usage.cacheCreationTokens);
      }
      return [sample];
    },
  };
}
