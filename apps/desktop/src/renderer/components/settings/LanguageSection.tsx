import { useTranslation } from 'react-i18next';
import type { ClassicalReplyStyleId } from '@cindy/maker-shared/classical-reply';
import { classicalStyleOptions, languageSettings } from './LanguageSection.settings-search';
import { Select } from '@/components/ui/select';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import '@/components/ui/segmented-control.css';

import { toast } from '@/lib/toast';
import { useLocale } from '@/hooks/useLocale';
import type { LocalePreference } from '@/i18n';
import { isClassicalLocale, type ClassicalLocale } from '../../../shared/locale';

const CLASSICAL_OPTION = 'classical';
type LanguageOption = LocalePreference | typeof CLASSICAL_OPTION;

export function LanguageSection() {
  const { locale, effectiveLocale, setLocale, classicalStyle, setClassicalStyle } = useLocale();
  return (
    <LanguageSectionView
      locale={locale}
      effectiveLocale={effectiveLocale}
      onChange={setLocale}
      classicalStyle={classicalStyle}
      onClassicalStyleChange={setClassicalStyle}
    />
  );
}

export function LanguageSectionView({
  locale,
  effectiveLocale,
  onChange: setLocale,
  classicalStyle,
  onClassicalStyleChange: setClassicalStyle,
  disabled = false,
  locales,
  headingStatus,
}: {
  locale: LocalePreference;
  effectiveLocale?: string;
  onChange(next: LocalePreference): boolean | void | Promise<boolean | void>;
  classicalStyle?: ClassicalReplyStyleId;
  onClassicalStyleChange?(next: ClassicalReplyStyleId): void;
  disabled?: boolean;
  locales?: readonly LocalePreference[];
  headingStatus?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const classical = isClassicalLocale(locale) ? locale : null;
  const options = languageSettings.language.options.filter(({ value }) =>
    !locales || (value === CLASSICAL_OPTION ? locales.some(isClassicalLocale) : locales.includes(value)),
  );

  const saveLanguage = async (preference: LocalePreference) => {
    if (await setLocale(preference) === false) toast.error(t('regionScreenshot.translation.saveFailed'));
  };

  const chooseLanguage = (option: LanguageOption) => {
    if (option !== CLASSICAL_OPTION) {
      void saveLanguage(option);
      return;
    }
    if (classical) return;
    void saveLanguage(effectiveLocale === 'zh-TW' ? 'zh-Hant-x-lzh' : 'zh-Hans-x-lzh');
  };

  return (
    <SettingsSection title={t(languageSettings.language.sectionKey)} action={headingStatus}>
      <SettingsCard>
        <SettingsRow
          id={languageSettings.language.targetId}
          className="cindy-segmented-row"
          title={t(languageSettings.language.titleKey)}
          hint={t(languageSettings.language.descriptionKey)}
          trailing={
            <Select
              data-setting-id={languageSettings.language.id}
              value={classical ? CLASSICAL_OPTION : locale}
              options={options.map((option) => ({
                value: option.value,
                label: t(option.labelKey),
              }))}
              onValueChange={(next) => chooseLanguage(next as LanguageOption)}
              label={t('settings.language.ariaLabel')}
              width="md"
              className="shrink-0"
              disabled={disabled}
            />
          }
        />

        {classical ? (
          <SettingsRow
            id={languageSettings.classical.targetId}
            className="cindy-segmented-row"
            title={t(languageSettings.classical.titleKey)}
            hint={t(languageSettings.classical.descriptionKey)}
            trailing={
              <div className="flex w-[320px] max-w-full shrink-0 flex-row gap-2">
                <Select
                  data-setting-id={languageSettings.classical.id}
                  value={classical}
                  options={languageSettings.classical.options.map((script) => ({
                    value: script.value,
                    label: t(script.labelKey),
                  }))}
                  onValueChange={(next) => { void saveLanguage(next as ClassicalLocale); }}
                  label={t('settings.language.classical.scriptAriaLabel')}
                  width="xs"
                  className="shrink-0"
                  disabled={disabled}
                />
                {classicalStyle && setClassicalStyle ? (
                  <Select
                    data-setting-id={languageSettings.classical.id}
                    value={classicalStyle}
                    options={classicalStyleOptions.map((style) => ({
                      value: style.value,
                      label: t(style.labelKey),
                    }))}
                    onValueChange={(next) => setClassicalStyle(next as ClassicalReplyStyleId)}
                    label={t('settings.language.classical.styleAriaLabel')}
                    className="flex-1"
                    disabled={disabled}
                  />
                ) : null}
              </div>
            }
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
