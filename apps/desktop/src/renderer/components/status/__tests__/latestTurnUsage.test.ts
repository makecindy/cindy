import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';
import { buildTurnUsageTooltipLines } from '@/lib/turnUsageTooltip';
import { usdMoney } from '../../../../shared/regionalMoney';
import { buildTurnUsageDetails } from '../../../../shared/turnUsageDetails';
import { findLatestTurnUsageSummary, toQuotaHoverCardTurnUsage } from '../latestTurnUsage';

const t = ((key: string, values: Record<string, unknown> = {}) =>
  [key, ...Object.values(values)].join(' ')) as TFunction;
const base = 'claude-opus-4-6';
const windowed = base + '[1m]';

function turn(second: string, priced = true) {
  const summary = findLatestTurnUsageSummary([
    { role: 'user', clientId: 'u', content: 'start' },
    ...[base, second].map((model, index) => ({
      role: 'assistant' as const,
      clientId: String(index),
      content: model,
      userTurnMoney: priced ? usdMoney(index ? 3 : 1, 'value-estimate') : undefined,
      turnUsageDetails: buildTurnUsageDetails({
        model, inputTokens: 9, outputTokens: 3, providerId: 'anthropic', billingSource: 'subscription',
        perModelCost: priced ? [{ model, money: usdMoney(index + 1, 'value-estimate') }] : undefined,
      })!,
    })),
  ])!;
  return {
    quota: toQuotaHoverCardTurnUsage(summary, t)!,
    tooltip: buildTurnUsageTooltipLines({ ...summary, t }),
    details: summary.details,
  };
}

describe('latest user turn across assistant segments', () => {
  it.each([base, windowed])('shows one model and the full estimate for %s', second => {
    const { quota, tooltip, details } = turn(second);
    expect(quota).toMatchObject({
      model: base, totalTokensText: '24', costText: '$3.00', costIsEstimate: true,
      perModelCost: [{ model: 'Opus 4.6', costText: '$3.00' }],
    });
    expect(tooltip).toContain('usageDetails.modelLine ' + base);
    expect(tooltip).toContain('usageDetails.valueLine $3.00');
    expect(tooltip).not.toContain('usageDetails.costBreakdownHeader');
    expect(details.perModelCost?.map(row => row.money.amount)).toEqual(second === base ? [3] : [1, 2]);
  });

  it('keeps separate models itemized and does not infer a price from tokens', () => {
    expect(turn('claude-sonnet-4-6').quota).toMatchObject({
      model: 'usageDetails.multipleModels 2', totalTokensText: '24', costText: '$3.00',
      perModelCost: [{ model: 'Opus 4.6', costText: '$1.00' }, { model: 'Sonnet 4.6', costText: '$2.00' }],
    });
    const { quota, tooltip } = turn(windowed, false);
    expect(quota).toMatchObject({ model: base, totalTokensText: '24', costText: null });
    expect(tooltip).toContain('usageDetails.modelLine ' + base);
    expect(tooltip).toContain('usageDetails.noBilledCost');
  });

  it.each([
    { providerId: 'other' }, { providerName: 'other' }, { billingSource: 'provider' },
    { money: { ...usdMoney(2), currency: 'CNY' } }, { money: { ...usdMoney(2), approximate: true } },
    { money: usdMoney(2, 'value-estimate') },
  ] as const)('keeps incompatible charges separate for %j', patch => {
    const details = buildTurnUsageDetails({
      perModelCost: [{ model: base, money: usdMoney(1) }, { model: windowed, money: usdMoney(2), ...patch }],
    })!;
    const quota = toQuotaHoverCardTurnUsage({ details, isUserTurnTotal: true }, t)!;
    expect(quota.perModelCost?.map(row => row.costText)).toEqual([
      '$1.00', patch.money?.currency === 'CNY' ? '¥2.00' : '$2.00',
    ]);
  });
});
