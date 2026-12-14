const SEEDANCE_MAX_OUTPUT_TOKENS = 12_288;
const SEEDANCE_MODEL_PATTERN = /seedance/i;

export function discoveredVideoModelMaxOutput(id: string): number | undefined {
  if (!id || !SEEDANCE_MODEL_PATTERN.test(id)) return undefined;
  return SEEDANCE_MAX_OUTPUT_TOKENS;
}
