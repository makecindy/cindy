import type { QianfanPersonalUsageSnapshot } from '../../shared/qianfanPersonalUsage.js';

function object(value: unknown): Record<string, unknown> | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readAmount(value: unknown): number | undefined {
  const amount = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? amount : undefined;
}

function readConsoleTime(value: unknown): number {
  if (typeof value !== 'string') return NaN;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) {
    return Date.parse(`${value.replace(' ', 'T')}+08:00`);
  }
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
}

/** Only expose known display fields. Console records may also carry an inference key. */
export function parseQianfanPersonalQuota(value: unknown, now: number): QianfanPersonalUsageSnapshot | null {
  const raw = object(value);
  const items = object(raw?.result)?.items;
  if (raw?.success !== true || !Array.isArray(items)) return null;

  const active = items.map(object).filter(item => item?.resourceStatus === 'Running');
  const current = active.filter(item => {
    const expiresAt = readConsoleTime(item?.expiresAt);
    const effectiveAt = item?.effectiveAt === undefined ? -Infinity : readConsoleTime(item.effectiveAt);
    return expiresAt > now && effectiveAt <= now;
  });
  // A provider connection does not yet identify an individual subscription.
  if (current.length !== 1) return null;
  const item = current[0];
  const unit = item?.billingMode === 'credit' ? 'credits' : item?.billingMode === 'token' ? 'tokens' : undefined;
  if (!item || !unit) return null;
  const total = readAmount(unit === 'credits' ? item.totalCredits : item.totalTokens);
  const used = readAmount(unit === 'credits' ? item.usedCredits : item.usedTokens);
  if (total === undefined || total === 0 || used === undefined || used > total) return null;
  return { kind: 'qianfan-personal-quota', unit, total, used, expiresAt: readConsoleTime(item.expiresAt), fetchedAt: now };
}
