import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { useComposerBurstInterval, useComposerFollowUpPreference } from '@/hooks/useComposerFollowUpPreference';
import { COMPOSER_BURST_INTERVAL } from '../../../shared/composerBurstFollowUp';
import { Slider } from '@/components/ui/slider';
import { TrackbarRow } from '@/components/ui/trackbar-row';
import {
  getComposerModifierShortcutLabel,
  getComposerSendShortcutLabel,
  useComposerSendShortcutPreference,
} from '@/hooks/useComposerSendShortcutPreference';
import { toast } from '@/lib/toast';
import { SettingsBlock, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useSettingDefinition } from './useSettingDefinition';

function ComposerFollowUpRow() {
  const { t } = useTranslation();
  const { preference: sendShortcut } = useComposerSendShortcutPreference();
  const { preference, setPreference } = useComposerFollowUpPreference();
  const [seconds, setSeconds] = useComposerBurstInterval();
  const setting = useSettingDefinition(personalizationDetailsSettings.composerFollowUpBehaviorLabel);
  const intervalSetting = useSettingDefinition(personalizationDetailsSettings.composerBurstInterval);
  const send = getComposerSendShortcutLabel(sendShortcut, window.electronAPI?.platform);
  const hint = preference === 'burst' ? 'hintBurst' : preference === 'steer' ? 'hintSteer' : 'hintQueue';
  const intervalValue = t('settings.composer.followUp.burstSeconds', { count: seconds });

  return (
    <>
      <SettingsRow
        {...setting.anchorProps}
        className="cindy-segmented-row"
        title={setting.title}
        hint={t(`settings.composer.followUp.${hint}`, { send })}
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
      {preference === 'burst' && (
        <SettingsBlock {...intervalSetting.anchorProps} className="py-2.5">
          <TrackbarRow label={intervalSetting.title} value={intervalValue}>
            <Slider
              {...intervalSetting.controlProps}
              aria-label={intervalSetting.title}
              aria-valuetext={intervalValue}
              min={COMPOSER_BURST_INTERVAL.min}
              max={COMPOSER_BURST_INTERVAL.max}
              step={COMPOSER_BURST_INTERVAL.step}
              value={[seconds]}
              onValueChange={([value]) => setSeconds(value)}
            />
          </TrackbarRow>
        </SettingsBlock>
      )}
    </>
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
