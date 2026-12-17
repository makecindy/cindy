export type CompressionBudgetState = 'ok' | 'violated' | 'unknown';

export type CindyCompressionAction = 'rebuild' | 'none';

export function decideCindyCompression(input: {
  local: boolean;
  bytes: CompressionBudgetState;
  tokens: CompressionBudgetState;
}): CindyCompressionAction {
  if (!input.local) return 'none';
  if (input.bytes === 'violated') return 'rebuild';
  if (input.tokens === 'violated') return 'rebuild';
  return 'none';
}
