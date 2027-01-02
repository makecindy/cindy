import { createHash } from 'node:crypto';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';

export function subscriptionUsageFingerprint(
  provider: SubscriptionProvider,
  account: { accountKey?: string; identity?: string },
): string | undefined {
  if (provider === 'openai') return account.accountKey;
  return account.identity ? createHash('sha256').update(`claude-usage:${account.identity}`).digest('hex').slice(0, 16) : undefined;
}
