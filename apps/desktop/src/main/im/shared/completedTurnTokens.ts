import type { AgentEvent } from '@cindy/maker-core';

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function totalTokens(input: unknown, output: unknown, read: unknown, written: unknown): number | undefined {
  if (!isTokenCount(input) || !isTokenCount(output) || !isTokenCount(read) || !isTokenCount(written)) return;
  const total = input + output + read + written;
  if (Number.isSafeInteger(total)) return total;
}

export function completedImTurnTokens(event: AgentEvent): number | undefined {
  if (event.type !== 'done' || event.runtimeRecovery || event.hostProjection) return;
  const data = event.data as { type?: unknown; status?: unknown; cancelled?: unknown; is_error?: unknown;
    raw?: { status?: unknown }; usage?: Record<string, unknown>; usageComplete?: unknown; usageSegmentsComplete?: unknown;
    usageSegments?: ReadonlyArray<{
      inputTokens: unknown; outputTokens: unknown; cacheReadTokens?: unknown; cacheCreateTokens?: unknown;
    }> } | null;
  if (!data) return;
  if (event.source === 'claude-code') {
    const { usageSegments, usageSegmentsComplete } = data;
    if (data.type !== 'result' || data.is_error !== false ||
        usageSegmentsComplete !== true || !Array.isArray(usageSegments)) return;
    let total = 0;
    for (const segment of usageSegments) {
      if (!segment) return;
      const { inputTokens, outputTokens, cacheReadTokens = 0, cacheCreateTokens = 0 } = segment;
      const tokens = totalTokens(inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens);
      if (tokens === undefined) return;
      total += tokens;
    }
    return total > 0 && Number.isSafeInteger(total) ? total : undefined;
  }
  const usage = data.usage;
  if (!usage) return;
  if (event.source === 'codex' && data.type === 'codex/event/task_complete' &&
      data.raw?.status === 'completed' && data.cancelled !== true) {
    return totalTokens(usage.promptTokens, usage.completionTokens, usage.cachedTokens, usage.cacheCreationTokens) || undefined;
  }
  if (data.status === 'completed' && ((data.type === 'acp/prompt_end' && data.usageComplete === true) ||
      (event.source === 'pi' && data.type === 'pi/agent_settled' && usage.segmentsComplete !== false))) {
    return totalTokens(usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheCreationTokens) || undefined;
  }
}
