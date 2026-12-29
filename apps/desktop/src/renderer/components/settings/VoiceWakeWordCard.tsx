import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Select } from '@/components/ui/select';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import {
  DEFAULT_WAKE_WORD_SENSITIVITY,
  WAKE_WORD_SENSITIVITIES,
  type WakeWordSensitivity,
} from '../../../shared/wakeWord';
import type { WakeWordStatus } from '../../../shared/wakeWordIpc';
import { voiceInputSettings } from './VoiceInputSection.settings-search';

interface VoiceWakeWordCardProps {
  enabled: boolean;
  continuousMode?: boolean;
  sensitivity?: WakeWordSensitivity;
  onEnabledChange: (enabled: boolean) => void;
  onContinuousModeChange: (enabled: boolean) => void;
  onSensitivityChange: (sensitivity: WakeWordSensitivity) => void;
}

export function VoiceWakeWordCard({
  enabled,
  continuousMode,
  sensitivity,
  onEnabledChange,
  onContinuousModeChange,
  onSensitivityChange,
}: VoiceWakeWordCardProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<WakeWordStatus | null>(null);

  useEffect(() => {
    let disposed = false;
    const api = window.electronAPI?.wakeWord;
    if (!api) return;
    void api.getStatus().then((next) => {
      if (!disposed) setStatus(next);
    });
    const unsubscribe = api.onStatus(setStatus);
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);

  const supported = status?.supported !== false;
  const error = status?.error ?? null;

  return (
    <SettingsSection
      headingLevel={3}
      title={t('settings.voiceInput.sections.wakeWord')}
      caption={t('settings.voiceInput.wakeWord.privacy')}
    >
      <SettingsCard>
        <SettingsRow
          title={<span id={voiceInputSettings.wakeWordLabel.targetId}>{t(voiceInputSettings.wakeWordLabel.titleKey)}</span>}
          hint={supported
            ? t(voiceInputSettings.wakeWordLabel.descriptionKey)
            : t('settings.voiceInput.wakeWord.unsupported')}
          trailing={
            <Switch
              data-setting-id={voiceInputSettings.wakeWordLabel.id}
              checked={enabled && supported}
              disabled={!supported}
              onCheckedChange={(next) => onEnabledChange(next)}
              aria-label={t('settings.voiceInput.wakeWord.ariaLabel')}
            />
          }
        />
        {enabled && supported ? (
          <SettingsRow
            title={
              <span id={voiceInputSettings.wakeWordContinuousMode.targetId}>
                {t(voiceInputSettings.wakeWordContinuousMode.titleKey)}
              </span>
            }
            hint={t(voiceInputSettings.wakeWordContinuousMode.descriptionKey)}
            trailing={
              <Switch
                data-setting-id={voiceInputSettings.wakeWordContinuousMode.id}
                checked={continuousMode === true}
                onCheckedChange={(next) => onContinuousModeChange(next)}
                aria-label={t('settings.voiceInput.wakeWord.continuous.ariaLabel')}
              />
            }
          />
        ) : null}
        {enabled && supported ? (
          <SettingsRow
            title={t('settings.voiceInput.wakeWord.sensitivity.label')}
            hint={t('settings.voiceInput.wakeWord.sensitivity.hint')}
            trailing={
              <Select
                id={voiceInputSettings.wakeWordSensitivity.targetId}
                data-setting-id={voiceInputSettings.wakeWordSensitivity.id}
                label={t('settings.voiceInput.wakeWord.sensitivity.label')}
                size="compact"
                width="xs"
                value={sensitivity ?? DEFAULT_WAKE_WORD_SENSITIVITY}
                options={WAKE_WORD_SENSITIVITIES.map((value) => ({
                  value,
                  label: t(`settings.voiceInput.wakeWord.sensitivity.${value}`),
                }))}
                onValueChange={(value) => onSensitivityChange(value as WakeWordSensitivity)}
              />
            }
          />
        ) : null}
        {enabled && supported ? (
          <SettingsRow
            title={t('settings.voiceInput.wakeWord.status.label')}
            hint={statusHint(status, t)}
            trailing={
              <span className="text-12 text-[var(--text-tertiary)]">
                {status?.listening
                  ? t('settings.voiceInput.wakeWord.status.listening')
                  : error
                    ? t('settings.voiceInput.wakeWord.status.error')
                    : t('settings.voiceInput.wakeWord.status.idle')}
              </span>
            }
          />
        ) : null}
        {enabled && supported && status?.phraseCount ? (
          <SettingsRow
            title={t('settings.voiceInput.wakeWord.phrases.label')}
            hint={t('settings.voiceInput.wakeWord.phrases.hint', { count: status.phraseCount })}
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function statusHint(
  status: WakeWordStatus | null,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (status?.downloading) return t('settings.voiceInput.wakeWord.status.downloading');
  switch (status?.error) {
    case 'unsupported':
      return t('settings.voiceInput.wakeWord.errors.unsupported');
    case 'model_missing':
      return t('settings.voiceInput.wakeWord.errors.modelMissing');
    case 'no_hotwords':
      return t('settings.voiceInput.wakeWord.errors.noHotwords');
    case 'microphone':
      return t('settings.voiceInput.wakeWord.errors.microphone');
    case 'engine':
      return t('settings.voiceInput.wakeWord.errors.engine');
    default:
      return t('settings.voiceInput.wakeWord.status.hint');
  }
}
