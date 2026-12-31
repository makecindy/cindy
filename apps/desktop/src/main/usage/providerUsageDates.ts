import type { ProviderShareUsageRange } from '../../shared/providerShare.js';

export function providerUsageLocalDay(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function providerShareUsageWindowStart(days: number, now = Date.now()): string {
  const date = new Date(now);
  return providerUsageLocalDay(
    new Date(date.getFullYear(), date.getMonth(), date.getDate() - (days - 1)).getTime(),
  );
}

export function providerShareUsageRangeStart(
  range: ProviderShareUsageRange,
  now = Date.now(),
): string | null {
  if (range === 'all') return null;
  const date = new Date(now);
  if (range === 'month')
    return providerUsageLocalDay(new Date(date.getFullYear(), date.getMonth(), 1).getTime());
  return providerShareUsageWindowStart(7, now);
}
