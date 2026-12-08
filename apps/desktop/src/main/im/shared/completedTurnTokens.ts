import type { AgentEvent } from '@cindy/maker-core';

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function totalTokens(input: unknown, output: unknown, read: unknown, written: unknown): number | undefined {
  if (!isTokenCount(input) || !isTokenCount(output) || !isTokenCount(read) || !isTokenCount(written)) return;
  const total = input + output + read + written;
  if (total > 0 && Number.isSafeInteger(total)) return total;
}

export function completedImTurnTokens(event: AgentEvent): number | undefined {
  if (event.type !== 'done' || event.runtimeRecovery || event.hostProjection) return;
  const data = event.data as { type?: unknown; status?: unknown; cancelled?: unknown; is_error?: unknown;
    raw?: { status?: unknown }; usage?: Record<string, unknown> } | null;
  const usage = data?.usage;
  if (!usage) return;
  if (event.source === 'claude-code' && data.type === 'result' && data.is_error === false) {
    return totalTokens(usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
  }
  if (event.source === 'codex' && data.type === 'codex/event/task_complete' &&
      data.raw?.status === 'completed' && data.cancelled !== true) {
    return totalTokens(usage.promptTokens, usage.completionTokens, usage.cachedTokens, usage.cacheCreationTokens);
  }
  if (data.status === 'completed' && (data.type === 'acp/prompt_end' ||
      (event.source === 'pi' && data.type === 'pi/agent_settled' && usage.segmentsComplete !== false))) {
    return totalTokens(usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheCreationTokens);
  }
}
