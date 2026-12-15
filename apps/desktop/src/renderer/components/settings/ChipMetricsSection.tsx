import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useChipMetricPreferences, CHIP_METRIC_KEYS } from '@/hooks/useChipMetricPreferences';

export function ChipMetricsSection() {
  const { t } = useTranslation();
  const { isSelected, toggle } = useChipMetricPreferences();

  return (
    <SettingsSection title={t('settings.chipMetrics.title')} description={t('settings.chipMetrics.description')}>
      <SettingsCard>
        {CHIP_METRIC_KEYS.map((key) => (
          <SettingsRow
            key={key}
            title={t(`settings.chipMetrics.metrics.${key}.label`)}
            hint={t(`settings.chipMetrics.metrics.${key}.hint`)}
            trailing={
              <Switch
                checked={isSelected(key)}
                onCheckedChange={() => toggle(key)}
                aria-label={t('settings.chipMetrics.toggleAria', { metric: key })}
              />
            }
          />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}
