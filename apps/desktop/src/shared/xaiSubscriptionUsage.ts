import {
  isXaiWeeklyUsageCurrent,
  type XaiProductUsage,
  type XaiSubscriptionUsageSnapshot,
} from '@cindy/maker-shared/subscription-usage';

export type { XaiProductUsage, XaiSubscriptionUsageSnapshot } from '@cindy/maker-shared/subscription-usage';
export { isXaiWeeklyUsageCurrent, XAI_USAGE_STALE_MS } from '@cindy/maker-shared/subscription-usage';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function toFiniteNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function clampPercent(v: number): number {
  return Math.min(100, Math.max(0, v));
}

function toOptionalString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export function toXaiUsageEpochSeconds(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v);
  if (typeof v === 'string' && v.length > 0) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return null;
}

function unwrapVal(v: unknown): unknown {
  if (isPlainObject(v) && 'val' in v) return v.val;
  return v;
}

function prepaidBalanceUsd(raw: unknown): number | null {
  const cents = toFiniteNumber(unwrapVal(raw));
  if (cents === null) return null;
  return cents / 100;
}

export function parseXaiSettingsPlanLabel(data: unknown): string | null {
  if (!isPlainObject(data)) return null;
  return toOptionalString(data.subscription_tier_display);
}

function parseProductUsage(raw: unknown): XaiProductUsage[] {
  if (!Array.isArray(raw)) return [];
  const out: XaiProductUsage[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const product = toOptionalString(entry.product);
    const usagePercent = toFiniteNumber(entry.usagePercent);
    if (!product || usagePercent === null) continue;
    out.push({ product, usagePercent: clampPercent(usagePercent) });
  }
  return out;
}

const XAI_WEEKLY_PERIOD_TYPE = 'USAGE_PERIOD_TYPE_WEEKLY';

export function isXaiWeeklyUsagePeriod(period: unknown): period is Record<string, unknown> {
  if (!isPlainObject(period)) return false;
  const type = toOptionalString(period.type);
  return type === XAI_WEEKLY_PERIOD_TYPE;
}

export function inferXaiWeeklyUsagePercent(
  creditUsagePercent: number | null,
  weeklyResetsAt: number | null,
  nowMs: number,
  fieldOmitted = false,
): number | null {
  if (creditUsagePercent !== null) return clampPercent(creditUsagePercent);
  if (!fieldOmitted) return null;
  if (
    typeof weeklyResetsAt === 'number'
    && Number.isFinite(weeklyResetsAt)
    && weeklyResetsAt > 0
    && nowMs < weeklyResetsAt * 1000
  ) {
    return 0;
  }
  return null;
}

export function parseXaiBillingCreditsConfig(
  data: unknown,
  nowMs: number = Date.now(),
): {
  creditUsagePercent: number | null;
  resetsAt: number | null;
  productUsage: XaiProductUsage[];
  prepaidBalance: number | null;
} | null {
  if (!isPlainObject(data)) return null;
  const config = isPlainObject(data.config) ? data.config : data;
  const percentOmitted = !Object.prototype.hasOwnProperty.call(config, 'creditUsagePercent');
  const creditUsagePercent = toFiniteNumber(config.creditUsagePercent);
  const period = isPlainObject(config.currentPeriod) ? config.currentPeriod : null;
  const weeklyResetsAt = isXaiWeeklyUsagePeriod(period)
    ? toXaiUsageEpochSeconds(period.end)
    : null;
  const resetsAt =
    weeklyResetsAt
    ?? toXaiUsageEpochSeconds(period?.end)
    ?? toXaiUsageEpochSeconds(config.billingPeriodEnd);
  const prepaidBalance = prepaidBalanceUsd(config.prepaidBalance);
  if (creditUsagePercent === null && resetsAt === null) return null;
  return {
    creditUsagePercent: inferXaiWeeklyUsagePercent(
      creditUsagePercent,
      weeklyResetsAt,
      nowMs,
      percentOmitted,
    ),
    resetsAt,
    productUsage: parseProductUsage(config.productUsage),
    prepaidBalance,
  };
}

export function buildXaiSubscriptionUsageSnapshot(input: {
  planLabel?: string | null;
  credits?: ReturnType<typeof parseXaiBillingCreditsConfig>;
  accountFingerprint?: string | null;
  now: number;
}): XaiSubscriptionUsageSnapshot | null {
  const planLabel = toOptionalString(input.planLabel);
  const credits = input.credits;
  if (!planLabel && !credits) return null;
  return {
    planLabel,
    creditUsagePercent: credits?.creditUsagePercent ?? null,
    resetsAt: credits?.resetsAt ?? null,
    productUsage: credits?.productUsage ?? [],
    prepaidBalance: credits?.prepaidBalance ?? null,
    source: 'cli-billing',
    updatedAt: input.now,
    accountFingerprint: toOptionalString(input.accountFingerprint),
  };
}

export function formatXaiProductLabel(product: string): string {
  const trimmed = product.trim();
  if (!trimmed) return trimmed;
  if (/\s/.test(trimmed)) return trimmed;
  return trimmed.replace(/([a-z])([A-Z])/g, '$1 $2');
}

const WINDOW_ALERT_UTILIZATION_PERCENT = 90;

export function isXaiSubscriptionAlerting(
  snapshot: XaiSubscriptionUsageSnapshot | null,
  nowMs: number = Date.now(),
): boolean {
  if (!isXaiWeeklyUsageCurrent(snapshot, nowMs)) return false;
  const used = snapshot?.creditUsagePercent;
  return typeof used === 'number' && Number.isFinite(used) && clampPercent(used) >= WINDOW_ALERT_UTILIZATION_PERCENT;
}
