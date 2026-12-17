import { describe, expect, it } from 'vitest';

import { resolveCreditTotals } from '../lib/creditPoolTotals';
import type { ModelAccessCreditUsage } from '../../shared/modelAccess';

type Pool = { remaining: string; used: string | null; total: string | null };

function usage(pools: Partial<Record<'plan' | 'purchased' | 'promotional', Pool>>): ModelAccessCreditUsage {
  const empty: Pool = { remaining: '0', used: null, total: null };
  return {
    available: '0',
    plan: pools.plan ?? empty,
    purchased: pools.purchased ?? empty,
    promotional: pools.promotional ?? empty,
    promotionalGrants: [],
    promotionalGrantsComplete: true,
    promotionalGrantConsistency: 'OBSERVED',
    ledgerUpdatedAt: null,
    scale: 9,
    observedAt: '2026-07-30T00:00:00Z',
  };
}

describe('resolveCreditTotals', () => {
  it('sums used and total across the three pools', () => {
    expect(
      resolveCreditTotals(
        usage({
          plan: { remaining: '38.20', used: '11.80', total: '50.00' },
          purchased: { remaining: '10.00', used: '2.00', total: '12.00' },
          promotional: { remaining: '0.00', used: '5.00', total: '5.00' },
        }),
      ),
    ).toEqual({ used: 18.8, total: 67 });
  });

  it('keeps nine-decimal ledger precision without float drift', () => {
    expect(
      resolveCreditTotals(
        usage({
          plan: { remaining: '0.900000000', used: '0.100000000', total: '1' },
          purchased: { remaining: '0.800000000', used: '0.200000000', total: '1' },
          promotional: { remaining: '0', used: '0', total: '0' },
        }),
      ),
    ).toEqual({ used: 0.3, total: 2 });
  });

  it('backfills a pool with unknown history from its remaining balance', () => {
    const totals = resolveCreditTotals(
      usage({
        plan: { remaining: '1000.00', used: null, total: null },
        purchased: { remaining: '583.00', used: '0.00', total: '583.00' },
        promotional: { remaining: '11.68', used: '9.32', total: '21.00' },
      }),
    );
    expect(totals).toEqual({ used: 9.32, total: 1604 });
    expect(totals!.total - totals!.used).toBeCloseTo(1000 + 583 + 11.68, 9);
  });

  it('keeps total − used equal to available when every pool history is known', () => {
    const totals = resolveCreditTotals(
      usage({
        plan: { remaining: '38.20', used: '11.80', total: '50.00' },
        purchased: { remaining: '10.00', used: '2.00', total: '12.00' },
        promotional: { remaining: '0.00', used: '5.00', total: '5.00' },
      }),
    );
    expect(totals!.total - totals!.used).toBeCloseTo(38.2 + 10 + 0, 9);
  });

  it('reports used / total for a top-up-only account whose plan pool is empty', () => {
    expect(
      resolveCreditTotals(
        usage({
          plan: { remaining: '0', used: null, total: null },
          purchased: { remaining: '583.00', used: '17.00', total: '600.00' },
          promotional: { remaining: '0', used: '21.00', total: '21.00' },
        }),
      ),
    ).toEqual({ used: 38, total: 621 });
  });

  it('never reports used above total, whichever branch each pool takes', () => {
    const cases: Partial<Record<'plan' | 'purchased' | 'promotional', Pool>>[] = [
      {
        plan: { remaining: '90.68', used: '909.32', total: '1000.00' },
        purchased: { remaining: '583.00', used: '0.00', total: '583.00' },
        promotional: { remaining: '11.68', used: '9.32', total: '21.00' },
      },
      {
        plan: { remaining: '1000.00', used: null, total: null },
        purchased: { remaining: '583.00', used: '0.00', total: '583.00' },
        promotional: { remaining: '11.68', used: '9.32', total: '21.00' },
      },
      {
        plan: { remaining: '1500.00', used: null, total: null },
        purchased: { remaining: '0.00', used: '600.00', total: '600.00' },
        promotional: { remaining: '0', used: null, total: null },
      },
    ];
    for (const pools of cases) {
      const totals = resolveCreditTotals(usage(pools));
      expect(totals).not.toBeNull();
      expect(totals!.used).toBeLessThanOrEqual(totals!.total);
    }
  });

  it('returns null when the account has no credits at all', () => {
    expect(resolveCreditTotals(usage({}))).toBeNull();
  });

  it('returns null when totals are zero even though every pool is known', () => {
    expect(
      resolveCreditTotals(usage({ plan: { remaining: '0', used: '0', total: '0' } })),
    ).toBeNull();
  });

  it('returns null on a malformed pool amount rather than partially summing', () => {
    expect(
      resolveCreditTotals(
        usage({
          plan: { remaining: '38.20', used: '11.80', total: '50.00' },
          purchased: { remaining: '1', used: 'not-a-number', total: '12.00' },
        }),
      ),
    ).toBeNull();
  });

  it('returns null on a malformed remaining amount of an unknown-history pool', () => {
    expect(
      resolveCreditTotals(usage({ plan: { remaining: 'N/A', used: null, total: null } })),
    ).toBeNull();
  });

  it('returns null for a negative ledger amount', () => {
    expect(
      resolveCreditTotals(usage({ plan: { remaining: '0', used: '-1.00', total: '50.00' } })),
    ).toBeNull();
  });

  it('returns null instead of silently losing precision beyond the safe integer range', () => {
    expect(
      resolveCreditTotals(
        usage({
          plan: { remaining: '0', used: '9999999999', total: '9999999999' },
        }),
      ),
    ).toBeNull();
  });

  it('returns null when there is no usage snapshot', () => {
    expect(resolveCreditTotals(null)).toBeNull();
  });
});
