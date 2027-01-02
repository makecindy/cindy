import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core';
import type { CompanyModelTokens } from './companyTokenFacts.js';

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function readUsageDelta(raw: unknown, allowMissingCacheTokens: boolean) {
  if (!raw || typeof raw !== 'object') return;
  const data = raw as { usage?: Record<string, unknown>; usageModel?: unknown; usagePrice?: unknown };
  if (!data.usage) return;
  const { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = data.usage;
  if (!allowMissingCacheTokens && (cacheReadTokens === undefined || cacheCreationTokens === undefined)) return;
  if (!isTokenCount(inputTokens) || !isTokenCount(outputTokens) ||
      (cacheReadTokens !== undefined && !isTokenCount(cacheReadTokens)) ||
      (cacheCreationTokens !== undefined && !isTokenCount(cacheCreationTokens))) return;
  const cacheUsageUnavailable = data.usage.cacheUsageUnavailable === true ||
    cacheReadTokens === undefined || cacheCreationTokens === undefined;
  const model = typeof data.usageModel === 'string' ? data.usageModel.trim() : '';
  return {
    model: model || 'unknown',
    explicitPrice: data.usagePrice,
    inputTokensDelta: inputTokens,
    outputTokensDelta: outputTokens,
    ...(cacheUsageUnavailable ? { cacheUsageUnavailable: true as const } : {}),
    cacheReadTokensDelta: cacheReadTokens ?? 0,
    cacheCreateTokensDelta: cacheCreationTokens ?? 0,
  };
}

export function parseAcpTurnUsage(event: AgentEvent, { allowMissingCacheTokens = false } = {}) {
  if (event.runtimeRecovery) return;
  const data = event.data as { type?: string; usageParts?: unknown } | undefined;
  const isCompactReceipt = event.type === 'account_usage' && data?.type === 'acp/compact_usage';
  const isPromptEnd =
    (event.type === 'done' || isTerminalAgentErrorEvent(event)) &&
    event.turnScope !== 'background' &&
    data?.type === 'acp/prompt_end';
  if ((!isCompactReceipt && !isPromptEnd) || !data) return;
  const total = readUsageDelta(data, allowMissingCacheTokens);
  if (!total) return;
  let usageDeltas = [total];
  if (Array.isArray(data.usageParts) && data.usageParts.length > 0) {
    const parsed = Array.from(data.usageParts, part => readUsageDelta(part, allowMissingCacheTokens));
    if (
      parsed.every((part): part is NonNullable<typeof part> => Boolean(part)) &&
      parsed.some(part => part.cacheUsageUnavailable) === Boolean(total.cacheUsageUnavailable) &&
      (['inputTokensDelta', 'outputTokensDelta', 'cacheReadTokensDelta', 'cacheCreateTokensDelta'] as const).every(
        key => parsed.reduce((sum, part) => sum + part[key], 0) === total[key],
      )
    ) {
      usageDeltas = parsed;
    } else if (total.explicitPrice === undefined) {
      usageDeltas = [{ ...total, model: 'unknown' }];
    }
  }
  return { isPromptEnd, total, usageDeltas };
}

export function acpCompanyTokens(deltas: readonly NonNullable<ReturnType<typeof readUsageDelta>>[]): CompanyModelTokens[] {
  return deltas.filter(delta => delta.model && delta.model !== 'unknown').map(delta => ({
    model: delta.model,
    input: delta.inputTokensDelta,
    output: delta.outputTokensDelta,
    cacheRead: delta.cacheReadTokensDelta,
    cacheWrite: delta.cacheCreateTokensDelta,
  }));
}
