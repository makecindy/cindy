import { QUOTA_TEXT_COLOR_CLASSES } from '@/components/status/QuotaBar';
import { remainingQuotaLevel } from '@/lib/quotaHeadline';
import type { CreditsBackup } from './creditsBackup';

export function sourceQuotaTone(left: number | null, credits: CreditsBackup | null | undefined): string {
  const level = credits ? 'warn' : left === null ? null : remainingQuotaLevel(left);
  return (level && QUOTA_TEXT_COLOR_CLASSES[level]) || 'text-[var(--text-tertiary)]';
}
