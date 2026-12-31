import { HostServiceRestartButton } from '@/components/HostServiceRestartButton';
import { SettingsRow } from '@/components/ui/settings-rows';

import { additionalSettings } from './AdditionalSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

export function HostServiceRestartCell() {
  const setting = useSettingDefinition(additionalSettings.hostServiceRestart);
  return (
    <SettingsRow
      {...setting.anchorProps}
      title={setting.title}
      hint={setting.description}
      trailing={
        <HostServiceRestartButton
          {...setting.controlProps}
          size="sm"
          labelKey="settings.hostServiceRestart.restartNow"
          aria-label={setting.title}
        />
      }
    />
  );
}
