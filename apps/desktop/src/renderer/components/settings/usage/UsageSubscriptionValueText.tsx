import { useTranslation } from 'react-i18next';
import { formatTurnCostMoney } from '@/lib/usageFormat';
import type { UsageSubscriptionValue } from './usageHistoryStats';

export function UsageSubscriptionValueText({ value }: { value: UsageSubscriptionValue }) {
  const { t } = useTranslation();
  if (value.amounts.USD === undefined && value.amounts.CNY === undefined) {
    return <span className="text-12 text-[var(--text-secondary)]">{t('usageHistory.estimateUnavailable')}</span>;
  }

  return (
    <span className="inline-flex flex-wrap items-baseline justify-end gap-x-2">
      {(['USD', 'CNY'] as const).map((currency) => {
        const amount = value.amounts[currency];
        return amount === undefined ? null : (
          <span key={currency} className="whitespace-nowrap tabular-nums">
            {formatTurnCostMoney({ amount, currency, kind: 'value-estimate', approximate: true })}
          </span>
        );
      })}
      {value.missing && <span className="text-12 text-[var(--text-secondary)]">{t('usageHistory.partialEstimate')}</span>}
    </span>
  );
}
