import { GENERIC_BUCKET_KEYS, matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import type { SubscriptionAccountView, SubscriptionPoolView } from '../../../shared/subscriptionAccounts';

type Bucket = NonNullable<NonNullable<SubscriptionAccountView['usage']>['codex']>['buckets'][string];
type Window = NonNullable<Bucket['primary']>;

function windowKey(accountKey: string, bucket: string, slot: string, value: Window): string {
  return JSON.stringify([accountKey, GENERIC_BUCKET_KEYS.has(bucket) ? 'codex' : bucket, slot, value.windowMinutes, value.resetsAt]);
}

/** Resolve repeated owner-verified windows before applying the ordinary per-model bucket rules. */
export function verifiedCodexQuota(pools: Iterable<SubscriptionPoolView>) {
  const readings = new Map<string, { at: number; window: Window }>();
  for (const pool of pools) {
    for (const account of pool.accounts) {
      if (!account.accountKey || account.paused) continue;
      for (const [key, bucket] of Object.entries(account.usage?.codex?.buckets ?? {})) {
        for (const slot of ['primary', 'secondary'] as const) {
          const window = bucket[slot];
          if (!window || window.usedPercent == null) continue;
          const id = windowKey(account.accountKey, key, slot, window);
          const known = readings.get(id);
          const at = bucket.updatedAt ?? 0;
          if (!known || at > known.at) readings.set(id, { at, window });
        }
      }
    }
  }
  return (account: SubscriptionAccountView): SubscriptionAccountView => {
    const codex = account.usage?.codex;
    if (!account.accountKey || !codex || account.paused) return account;
    const buckets = { ...codex.buckets };
    for (const [key, bucket] of Object.entries(buckets)) {
      for (const slot of ['primary', 'secondary'] as const) {
        const window = bucket[slot];
        if (!window) continue;
        const latest = readings.get(windowKey(account.accountKey, key, slot, window));
        if (latest && latest.window !== window) buckets[key] = { ...buckets[key]!, [slot]: latest.window };
      }
    }
    return { ...account, usage: { ...account.usage, codex: { ...codex, buckets } } };
  };
}

/** An account contributes its tightest applicable windows as one route member. */
export function verifiedQuotaMember(account: SubscriptionAccountView, model: string | null | undefined, now: number): string | undefined {
  const buckets = account.usage?.codex?.buckets;
  if (!account.accountKey || !buckets) return;
  const bucket = matchCodexBucketForModel(buckets, model?.replace(/^chatgpt\//, ''), now);
  if (!bucket) return;
  const key = Object.keys(buckets).find((key) => buckets[key] === bucket)!;
  const windows = (['primary', 'secondary'] as const).flatMap((slot) => {
    const window = bucket[slot];
    return window && window.usedPercent != null && (window.resetsAt == null || window.resetsAt * 1000 > now)
      ? [windowKey(account.accountKey!, key, slot, window)] : [];
  });
  return windows.length ? JSON.stringify(windows) : undefined;
}
