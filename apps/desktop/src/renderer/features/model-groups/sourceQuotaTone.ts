import { QUOTA_TEXT_COLOR_CLASSES } from '@/components/status/QuotaBar';
import { remainingQuotaLevel } from '@/lib/quotaHeadline';

export function sourceQuotaTone(left: number): string {
  return QUOTA_TEXT_COLOR_CLASSES[remainingQuotaLevel(left)] ?? 'text-[var(--text-secondary)]';
}
