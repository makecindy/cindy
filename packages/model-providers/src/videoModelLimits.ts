/**
 * Server-declared output caps for video model families whose discovered rows
 * carry no authoritative metadata (#14575). Without a cap, Pi's compatibility
 * fallback (65536) exceeds Volcano Ark's seedance limit and every request 400s.
 * Only fill when no explicit limit exists; a lower-than-actual cap is safe,
 * an over-limit value is a hard rejection.
 */

const SEEDANCE_MAX_OUTPUT_TOKENS = 12_288;

export function discoveredVideoModelMaxOutput(id: string): number | undefined {
  return /seedance/i.test(id) ? SEEDANCE_MAX_OUTPUT_TOKENS : undefined;
}