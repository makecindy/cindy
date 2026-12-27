export interface ClaudeUsageWindow {
  utilization: number;
  utilizationSource?: 'oauth-endpoint' | 'unified-headers';
  resetsAt?: number | null;
  severity?: string | null;
  updatedAt?: number | null;
}

export interface ClaudeScopedUsageWindow extends ClaudeUsageWindow {
  modelDisplayName: string;
  modelId?: string | null;
}

export interface ClaudeExtraUsageSnapshot {
  isEnabled: boolean;
  utilization?: number | null;
  usedCredits?: number | null;
  monthlyLimit?: number | null;
}

export interface ClaudeSubscriptionUsageSnapshot {
  fiveHour?: ClaudeUsageWindow | null;
  sevenDay?: ClaudeUsageWindow | null;
  scoped?: ClaudeScopedUsageWindow[];
  subscriptionType?: string | null;
  planTier?: string | null;
  planDisplayName?: string | null;
  rateLimitStatus?: string | null;
  representativeClaim?: string | null;
  usingOverage?: boolean | null;
  extraUsage?: ClaudeExtraUsageSnapshot | null;
  source?: 'oauth-endpoint' | 'unified-headers' | string | null;
  updatedAt?: number | null;
  accountFingerprint?: string | null;
}

function stripTrailingBracketSuffix(value: string): string {
  const close = value.trimEnd().length - 1;
  if (close < 0 || value[close] !== ']') return value;
  const open = value.indexOf('[', value.lastIndexOf(']', close - 1) + 1);
  return open >= 0 && open < close ? value.slice(0, open) : value;
}

export function claudeModelFamily(modelId: string | null | undefined): string | null {
  const normalized = stripTrailingBracketSuffix((modelId ?? '').trim().toLowerCase());
  if (!normalized) return null;
  for (const family of ['fable', 'mythos', 'opus', 'sonnet', 'haiku']) {
    if (normalized.includes(family)) return family;
  }
  return null;
}

export function scopedWindowBelongsToFamily(
  window: ClaudeScopedUsageWindow,
  family: string,
): boolean {
  const fromId = claudeModelFamily(window.modelId);
  if (fromId) return fromId === family;
  return window.modelDisplayName.trim().toLowerCase().includes(family);
}

export function matchScopedWindowForModel(
  scoped: ClaudeScopedUsageWindow[] | null | undefined,
  modelId: string | null | undefined,
): ClaudeScopedUsageWindow | null {
  if (!scoped || scoped.length === 0) return null;
  const family = claudeModelFamily(modelId);
  if (!family) return null;
  return scoped.find((w) => scopedWindowBelongsToFamily(w, family)) ?? null;
}

export interface XaiProductUsage {
  product: string;
  usagePercent: number;
}

export interface XaiSubscriptionUsageSnapshot {
  planLabel?: string | null;
  creditUsagePercent?: number | null;
  resetsAt?: number | null;
  productUsage?: XaiProductUsage[];
  prepaidBalance?: number | null;
  source?: 'cli-billing' | string | null;
  updatedAt?: number | null;
  accountFingerprint?: string | null;
}

export const XAI_USAGE_STALE_MS = 30 * 60 * 1000;

export function isXaiWeeklyUsageCurrent(
  snapshot: XaiSubscriptionUsageSnapshot | null | undefined,
  nowMs: number,
): boolean {
  if (!snapshot) return false;
  if (
    typeof snapshot.creditUsagePercent !== 'number'
    || !Number.isFinite(snapshot.creditUsagePercent)
  ) {
    return false;
  }
  if (typeof snapshot.updatedAt !== 'number' || !Number.isFinite(snapshot.updatedAt) || snapshot.updatedAt <= 0) {
    return false;
  }
  if (nowMs - snapshot.updatedAt > XAI_USAGE_STALE_MS) return false;
  if (typeof snapshot.resetsAt === 'number' && Number.isFinite(snapshot.resetsAt) && snapshot.resetsAt > 0) {
    if (nowMs >= snapshot.resetsAt * 1000) return false;
  }
  return true;
}
export { formatClaudeSubscriptionPlanLabel, formatCodexPlanLabel } from './subscriptionPlanLabel.js';
