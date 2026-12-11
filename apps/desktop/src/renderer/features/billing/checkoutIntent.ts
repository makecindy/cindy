const LEGACY_STORAGE_KEYS = [
  'cindy.billing.checkout-intent.v1',
] as const;

const LEGACY_STORAGE_KEY_PREFIXES = [
  'cindy.billing.checkout-intent.v2',
  'cindy.billing.plan-change-intent.v1',
] as const;

export function clearLegacyBillingIntentStorage(accountId: string | null): void {
  try {
    for (const key of LEGACY_STORAGE_KEYS) localStorage.removeItem(key);
    if (accountId) {
      for (const prefix of LEGACY_STORAGE_KEY_PREFIXES) {
        localStorage.removeItem(`${prefix}:${encodeURIComponent(accountId)}`);
      }
    }
  } catch {
  }
}

export function newBillingIdempotencyKey(
  kind: 'topup' | 'gift-card' | 'subscription' | 'retry' | 'plan-change',
): string {
  return `desktop:${kind}:${crypto.randomUUID()}`;
}
