import { additionalSettings } from '@/components/settings/AdditionalSettings.settings-search';
import { useSettingDefinition } from '@/components/settings/useSettingDefinition';
import { useBotTranslation } from './botPronounContext';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { useBotPendingTaskOpenTargetPreference } from './useBotPendingTaskOpenTargetPreference';
import { useBotReplyTargetPreference } from './useBotReplyTargetPreference';

export function BotsGlobalSettingsSection() {
  const { t } = useBotTranslation();
  const permissions = useSettingDefinition(additionalSettings.botPermissions, t);
  const replySetting = useSettingDefinition(additionalSettings.botReplyTarget, t);
  const replyTarget = useBotReplyTargetPreference();
  const openTargetSetting = useSettingDefinition(additionalSettings.botPendingTaskOpenTarget, t);
  const openTarget = useBotPendingTaskOpenTargetPreference();

  return (
    <SettingsSection title={t('bots.globalSettings.title')}>
      <SettingsCard>
        <SettingsRow
          {...replySetting.anchorProps}
          title={replySetting.title}
          hint={replySetting.description}
          trailing={
            <Switch {...replySetting.controlProps}
              aria-label={replySetting.title}
              className="shrink-0"
              checked={replyTarget.enabled}
              onCheckedChange={(value) => replyTarget.setEnabled(value === true)}
            />
          }
        />
        <SettingsRow
          {...openTargetSetting.anchorProps}
          className="cindy-segmented-row"
          title={openTargetSetting.title}
          hint={openTargetSetting.description}
          trailing={
            <div className="cindy-segmented-row-actions">
              <SegmentedControl
                {...openTargetSetting.controlProps}
                aria-label={openTargetSetting.title}
                value={openTarget.target}
                onValueChange={openTarget.setTarget}
                options={openTargetSetting.options}
              />
            </div>
          }
        />
        <SettingsRow
          {...permissions.anchorProps}
          title={permissions.title}
          hint={permissions.description}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
