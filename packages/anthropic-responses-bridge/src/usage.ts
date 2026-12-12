export interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function mapUsage(responsesUsage: unknown): AnthropicUsage {
  const u = (responsesUsage ?? {}) as Record<string, unknown>;
  const inputTotal = num(u.input_tokens);
  const inputDetails = (u.input_tokens_details ?? {}) as Record<string, unknown>;
  const cached = num(inputDetails.cached_tokens);
  const cacheWrite = num(inputDetails.cache_write_tokens);
  const output = num(u.output_tokens);
  return {
    input_tokens: Math.max(0, inputTotal - cached - cacheWrite),
    output_tokens: output,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: cacheWrite,
  };
}
