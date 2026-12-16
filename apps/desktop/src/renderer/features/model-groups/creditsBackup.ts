import type { TFunction } from 'i18next';
import type { ProviderView } from '@cindy/model-providers';
import type { SubscriptionAccountView, SubscriptionPoolView } from '../../../shared/subscriptionAccounts';

export interface CreditsBackup {
  unlimited: boolean;
  balance: number;
}

export function creditsBackupOf(account: Pick<SubscriptionAccountView, 'paused' | 'apiKey' | 'usage'> | null | undefined): CreditsBackup | null {
  const credits = account && !account.paused && !account.apiKey ? account.usage?.codex?.credits : null;
  if (!credits) return null;
  if (credits.unlimited) return { unlimited: true, balance: 0 };
  const balance = Number(credits.balance?.trim().replace(/,/g, '') || Number.NaN);
  return credits.hasCredits && Number.isFinite(balance) && balance > 0 ? { unlimited: false, balance } : null;
}

export function singleRemoteCreditsAccount(
  provider: Pick<ProviderView, 'subscriptionAccountKeys'> | undefined,
  pool: SubscriptionPoolView | undefined,
): SubscriptionAccountView | undefined {
  return (provider?.subscriptionAccountKeys?.length ?? 0) < 2 && pool?.accounts.length === 1
    ? pool.accounts[0] : undefined;
}

export function sourceCreditsAmountText(
  backup: CreditsBackup, t: TFunction, locale: string | undefined, disabled: boolean,
): string {
  if (backup.unlimited && !disabled) return t('modelGroups.overview.balance.creditsAmountUnlimited');
  const credits = backup.unlimited ? '∞'
    : new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(backup.balance);
  return t(disabled ? 'modelGroups.overview.balance.creditsAmountDisabled' : 'modelGroups.overview.balance.creditsAmount', { credits });
}

export function mergeCreditsBackups(items: Iterable<CreditsBackup>): CreditsBackup | null {
  let merged: CreditsBackup | null = null;
  for (const item of items) {
    merged = merged
      ? { unlimited: merged.unlimited || item.unlimited, balance: merged.balance + item.balance }
      : { ...item };
  }
  return merged;
}

export function creditsBackupText(backup: CreditsBackup, left: number, t: TFunction, locale: string | undefined, disabled = false): string {
  if (backup.unlimited && !disabled) return t('modelGroups.overview.balance.creditsUnlimited', { left });
  const credits = backup.unlimited ? '∞'
    : new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(backup.balance);
  return t(disabled ? 'modelGroups.overview.balance.creditsDisabled' : 'modelGroups.overview.balance.creditsLeft', { left, credits });
}
