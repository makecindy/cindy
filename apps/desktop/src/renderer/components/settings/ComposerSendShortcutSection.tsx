import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { useComposerFollowUpPreference } from '@/hooks/useComposerFollowUpPreference';
import {
  getComposerModifierShortcutLabel,
  getComposerSendShortcutLabel,
  useComposerSendShortcutPreference,
} from '@/hooks/useComposerSendShortcutPreference';
import { toast } from '@/lib/toast';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useSettingDefinition } from './useSettingDefinition';

// The follow-up row has no restore control: Queue is the default, so choosing it
// removes the override (see useComposerFollowUpPreference).
function ComposerFollowUpRow() {
  const { t } = useTranslation();
  const { preference: sendShortcut } = useComposerSendShortcutPreference();
  const { preference, setPreference } = useComposerFollowUpPreference();
  const setting = useSettingDefinition(personalizationDetailsSettings.composerFollowUpBehaviorLabel);
  const send = getComposerSendShortcutLabel(sendShortcut, window.electronAPI?.platform);

  return (
    <SettingsRow
      {...setting.anchorProps}
      className="cindy-segmented-row"
      title={setting.title}
      hint={t(`settings.composer.followUp.hint${preference === 'steer' ? 'Steer' : 'Queue'}`, { send })}
      trailing={
        <div className="cindy-segmented-row-actions">
          <SegmentedControl
            {...setting.controlProps}
            aria-label={t('settings.composer.followUp.ariaLabel')}
            value={preference}
            onValueChange={setPreference}
            options={setting.options}
          />
        </div>
      }
    />
  );
}

export function ComposerSendShortcutSection() {
  const { t } = useTranslation();
  const { preference, setPreference } = useComposerSendShortcutPreference();
  const shortcut = getComposerModifierShortcutLabel(window.electronAPI?.platform);
  const sendShortcutSetting = personalizationDetailsSettings.composerSendShortcutLabel;
  const sendShortcutOptions = (sendShortcutSetting.options ?? []).map(({ value, labelKey }) => ({
    value,
    label: t(labelKey, { shortcut }),
  }));
  const hintKey =
    preference === 'modifier-enter'
      ? 'settings.composer.sendShortcut.hintModifierEnter'
      : preference === 'smart'
        ? 'settings.composer.sendShortcut.hintSmart'
        : sendShortcutSetting.descriptionKey;

  return (
    <SettingsSection title={t('settings.composer.title')}>
      <SettingsCard>
        <SettingsRow
          className="cindy-segmented-row"
          title={t(sendShortcutSetting.titleKey, { shortcut })}
          hint={t(hintKey, { shortcut })}
          trailing={
            <div className="cindy-segmented-row-actions">
              <SegmentedControl
                data-setting-id={sendShortcutSetting.id}
                aria-label={t('settings.composer.sendShortcut.ariaLabel', { shortcut })}
                value={preference}
                onValueChange={(next) => {
                  const result = setPreference(next);
                  if (!result.ok && result.conflict === 'composer-voice-input') {
                    toast.error(t('settings.shortcuts.errors.composerVoiceConflict'));
                  }
                }}
                options={sendShortcutOptions}
              />
            </div>
          }
        />
        <ComposerFollowUpRow />
      </SettingsCard>
    </SettingsSection>
  );
}
