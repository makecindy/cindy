import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import { buildSub2apiUsageCard } from '../usageCardModel';

const translate = ((key: string, options?: Record<string, unknown>) => {
  if (key === 'providerAccountUsage.copilot.remaining') return `remaining ${options?.value} ${options?.unit}`;
  if (key === 'providerAccountUsage.copilot.used') return `used ${options?.value} ${options?.unit}`;
  return key;
}) as unknown as TFunction;

describe('buildSub2apiUsageCard', () => {
  it('shows the plan, remaining balance, key limit, and used amount', () => {
    const account = buildSub2apiUsageCard({
      kind: 'sub2api-usage',
      mode: 'quota_limited',
      planName: 'Team',
      remaining: 63,
      unit: 'USD',
      quota: { limit: 100, used: 37, remaining: 63 },
      fetchedAt: 42,
    }, translate, 'en');

    expect(account).toMatchObject({
      title: 'Sub2API',
      planLabel: 'Team',
      details: ['remaining 63 / 100 USD', 'used 37 USD'],
      updatedAt: 42,
    });
  });
});
