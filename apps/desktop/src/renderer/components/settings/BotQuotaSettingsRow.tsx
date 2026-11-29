import { Switch } from '@/components/ui/switch';
import { SettingsRow } from '@/components/ui/settings-rows';
import { useChipMetricPreferences } from '@/hooks/useChipMetricPreferences';
import { additionalSettings } from './AdditionalSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

export function BotQuotaSettingsRow() {
  const setting = useSettingDefinition(additionalSettings.botQuota);
  const { botQuotaEnabled, setBotQuotaEnabled } = useChipMetricPreferences();
  return <SettingsRow {...setting.anchorProps} title={setting.title} hint={setting.description}
    trailing={<Switch {...setting.controlProps} checked={botQuotaEnabled}
      onCheckedChange={setBotQuotaEnabled} aria-label={setting.title} />} />;
}
