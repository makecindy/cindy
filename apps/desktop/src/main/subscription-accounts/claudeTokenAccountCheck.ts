import type { ClaudeSubscriptionUsageSnapshot } from '../../shared/claudeSubscriptionUsage.js';

export interface ClaudeQuotaWindowResets {
  fiveHour?: number | null;
  sevenDay?: number | null;
}

const SAME_WINDOW_TOLERANCE_SECONDS = 120;

export function claudeQuotaWindowResets(
  usage: Pick<ClaudeSubscriptionUsageSnapshot, 'fiveHour' | 'sevenDay'> | null | undefined,
): ClaudeQuotaWindowResets | undefined {
  const fiveHour = usage?.fiveHour?.resetsAt ?? null;
  const sevenDay = usage?.sevenDay?.resetsAt ?? null;
  return fiveHour === null && sevenDay === null ? undefined : { fiveHour, sevenDay };
}

export function compareClaudeQuotaWindows(
  token: ClaudeQuotaWindowResets | undefined,
  storedLogin: ClaudeQuotaWindowResets | undefined,
  nowMs: number,
): 'same' | 'different' | 'unknown' {
  if (!token || !storedLogin) return 'unknown';
  const nowSeconds = nowMs / 1000;
  let compared = 0;
  for (const window of ['fiveHour', 'sevenDay'] as const) {
    const a = token[window];
    const b = storedLogin[window];
    if (typeof a !== 'number' || typeof b !== 'number' || a <= nowSeconds || b <= nowSeconds) continue;
    if (Math.abs(a - b) > SAME_WINDOW_TOLERANCE_SECONDS) return 'different';
    compared += 1;
  }
  return compared > 0 ? 'same' : 'unknown';
}
