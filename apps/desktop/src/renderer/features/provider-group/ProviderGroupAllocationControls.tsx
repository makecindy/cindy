import { useTranslation } from 'react-i18next';
import { Select } from '@/components/ui/select';
import {
  CONCURRENCY_LIMIT_OPTIONS,
  CONCURRENCY_LIMIT_UNLIMITED,
  concurrencyLimitFromOption,
  concurrencyLimitOptionValue,
  PROVIDER_GROUP_MAX_WEIGHT,
} from '../../../shared/providerGroup';

const weights = [1, 2, 3, 5, 10, 20, 50, PROVIDER_GROUP_MAX_WEIGHT];

export function ProviderGroupLimitSelect({ name, member, disabled, onChange, compact = false }: {
  name: string;
  member: { limit: number; limitSet?: boolean };
  disabled: boolean;
  onChange: (limit: number | null) => void;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  return <Select label={t('providerGroup.member.limitAria', { name })} value={concurrencyLimitOptionValue(member)}
    disabled={disabled} size={compact ? 'compact' : 'default'} width="xs" options={CONCURRENCY_LIMIT_OPTIONS.map(value => ({
      value,
      label: value === CONCURRENCY_LIMIT_UNLIMITED ? t('providerGroup.member.limitUnlimited')
        : t('providerGroup.member.limitOption', { count: Number(value) }),
    }))} onValueChange={value => onChange(concurrencyLimitFromOption(value))} />;
}

export function ProviderGroupWeightSelect({ name, weight, disabled, onChange }: {
  name: string;
  weight: number;
  disabled: boolean;
  onChange: (weight: number) => void;
}) {
  const { t } = useTranslation();
  const options = weights.includes(weight) ? weights : [...weights, weight].sort((a, b) => a - b);
  return (
    <Select
      label={t('providerGroup.member.weightAria', { name })}
      value={String(weight)}
      options={options.map(value => ({ value: String(value), label: t('providerGroup.member.weightOption', { weight: value }) }))}
      onValueChange={value => onChange(Number(value))}
      disabled={disabled}
      width="xs"
    />
  );
}
