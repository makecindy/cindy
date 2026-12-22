import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { OneshotModelPinPicker } from '@/cindy-brain/OneshotModelPinPicker';
import { MODEL_FIELD_MIN_WIDTH_CLASS } from '@/components/new-chat/modelFieldWidth';
import { Select } from '@/components/ui/select';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useAppSettingsRevision } from '@/hooks/useAppSettingsRevision';
import { useProviders } from '@/hooks/useProviders';
import { useTranslationRelaySettings } from '@/hooks/useTranslationRelaySettings';
import { createLogger } from '@/lib/logger';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { cn } from '@/lib/utils';
import { isModelEnabled, useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';
import type { AuxiliaryModelOption } from '../../../shared/auxiliaryModelSettings';
import {
  TRANSLATION_RELAY_TARGET_LOCALES,
  translationRelayNativeName,
  type TranslationRelayTargetLanguage,
} from '../../../shared/translationRelaySettings';
import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

const log = createLogger('TranslationRelaySection');

export function TranslationRelaySection() {
  const { t } = useTranslation();
  const sectionSetting = useSettingDefinition(personalizationDetailsSettings.translationRelayTitle, t);
  const enableSetting = useSettingDefinition(personalizationDetailsSettings.translationRelayEnableLabel, t);
  const targetLanguageSetting = useSettingDefinition(personalizationDetailsSettings.translationRelayTargetLanguageLabel, t);
  const baseModelSetting = useSettingDefinition(personalizationDetailsSettings.translationRelayBaseModelLabel, t);
  const { settings, pending, update } = useTranslationRelaySettings();
  const auxiliaryRevision = useAppSettingsRevision('auxiliary-models');
  const dataOwner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const { providers } = useProviders();
  const modelVisibilityVersion = useModelVisibilityVersion();
  const [rawOptions, setRawOptions] = useState<AuxiliaryModelOption[]>([]);

  useEffect(() => {
    const api = window.electronAPI?.maker;
    if (!api?.auxiliaryModelSettingsGet) return;
    let disposed = false;
    void api
      .auxiliaryModelSettingsGet()
      .then((state) => {
        if (!disposed) setRawOptions(state.options);
      })
      .catch((error) => {
        log.warn('auxiliaryModelSettingsGet failed for translation relay options', error);
      });
    return () => {
      disposed = true;
    };
  }, [auxiliaryRevision, dataOwner]);

  const cindyAiProvider = providers.find((provider) => provider.id === 'xd');
  const cindyAiName = cindyAiProvider ? providerDisplayName(cindyAiProvider, t) : null;

  const options = useMemo(() => {
    const providersById = new Map(providers.map((provider) => [provider.id, provider]));
    return rawOptions.map((option) => {
      const customIcon = providersById.get(option.providerId)?.customIcon;
      return {
        ...option,
        ...(customIcon ? { customIcon } : {}),
        ...(option.providerId === 'xd' && cindyAiName
          ? {
              group: cindyAiName,
              logoKind: cindyAiProvider?.logoKind,
              label: `${option.agentSuffix} · ${option.modelName} · ${cindyAiName}`,
            }
          : {}),
        available:
          option.available !== false &&
          isModelEnabled(option.agentKind, option.providerId, {
            id: option.modelId,
            defaultEnabled: option.defaultEnabled,
          }),
      };
    });
  }, [providers, cindyAiName, cindyAiProvider?.logoKind, modelVisibilityVersion, rawOptions]);

  const languageOptions = useMemo(
    () => [
      { value: 'auto', label: t('settings.translationRelay.languageAuto') },
      ...TRANSLATION_RELAY_TARGET_LOCALES.map((locale) => ({
        value: locale,
        label: translationRelayNativeName(locale),
      })),
    ],
    [t],
  );

  const modelModeOptions = baseModelSetting.options;

  if (!settings) return null;

  const useCustomModel = settings.model.length > 0;
  const firstAvailableModel = options.find((option) => option.available)?.id ?? options[0]?.id ?? '';

  return (
    <SettingsSection
      title={sectionSetting.title}
      description={sectionSetting.description}
    >
      <SettingsCard>
        <SettingsRow
          {...enableSetting.anchorProps}
          title={enableSetting.title}
          hint={enableSetting.description}
          trailing={
            <Switch
              {...enableSetting.controlProps}
              checked={settings.enabled}
              disabled={pending}
              onCheckedChange={(checked) => {
                void update({ enabled: checked });
              }}
              aria-label={enableSetting.title}
            />
          }
        />
        <SettingsRow
          {...targetLanguageSetting.anchorProps}
          title={targetLanguageSetting.title}
          hint={targetLanguageSetting.description}
          trailing={
            <div className={cn(MODEL_FIELD_MIN_WIDTH_CLASS, 'w-full sm:w-auto')}>
              <Select
                {...targetLanguageSetting.controlProps}
                label={targetLanguageSetting.title}
                value={settings.targetLanguage}
                onValueChange={(value) => {
                  void update({ targetLanguage: value as TranslationRelayTargetLanguage });
                }}
                options={languageOptions}
                disabled={pending}
              />
            </div>
          }
        />
        <SettingsRow
          {...baseModelSetting.anchorProps}
          title={baseModelSetting.title}
          hint={baseModelSetting.description}
          trailing={
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:items-end">
              <div className={cn(MODEL_FIELD_MIN_WIDTH_CLASS, 'w-full sm:w-auto')}>
                <Select
                  {...baseModelSetting.controlProps}
                  label={baseModelSetting.title}
                  value={useCustomModel ? 'custom' : 'auxiliary'}
                  onValueChange={(value) => {
                    if (value === 'auxiliary') {
                      void update({ model: '' });
                    } else if (firstAvailableModel) {
                      void update({ model: firstAvailableModel });
                    }
                  }}
                  options={modelModeOptions}
                  disabled={pending || (!useCustomModel && !firstAvailableModel)}
                />
              </div>
              {useCustomModel && (
                <div className={cn(MODEL_FIELD_MIN_WIDTH_CLASS, 'w-full sm:w-auto')}>
                  <OneshotModelPinPicker
                    {...baseModelSetting.controlProps}
                    ariaLabel={baseModelSetting.title}
                    defaultOptionLabel={t('settings.translationRelay.modelFollowAuxiliary')}
                    value={settings.model}
                    options={options}
                    disabled={pending}
                    onChange={(nextModel) => {
                      void update({ model: nextModel ?? '' });
                    }}
                  />
                </div>
              )}
            </div>
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}
