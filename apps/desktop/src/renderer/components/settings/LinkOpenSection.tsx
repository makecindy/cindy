import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';

import { toast } from '@/lib/toast';
import {
  LINK_OPEN_DEFAULTS,
  useLinkOpenPreference,
  type LinkOpenKind,
} from '@/hooks/useLinkOpenPreference';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { WebSearchEngineRow } from './WebSearchEngineRow';

function LinkOpenPreferenceRow({ kind }: { kind: LinkOpenKind }) {
  const { t } = useTranslation();
  const { preference, isCustomized, setPreference } = useLinkOpenPreference(kind);
  const setting = useSettingDefinition(
    kind === 'web'
      ? personalizationDetailsSettings.linkOpenWebLabel
      : personalizationDetailsSettings.linkOpenLocalLabel,
  );

  const onReset = useCallback(() => {
    setPreference(LINK_OPEN_DEFAULTS[kind]);
    toast.success(t('settings.defaults.restored'));
  }, [kind, setPreference, t]);

  return (
    <SettingsRow
      {...setting.anchorProps}
      className="cindy-segmented-row"
      title={setting.title}
      hint={setting.description}
      trailing={
        <div className="cindy-segmented-row-actions">
          <DefaultOverrideControls isCustomized={isCustomized} onReset={onReset} />
          <SegmentedControl
            {...setting.controlProps}
            aria-label={t(`settings.linkOpen.${kind}.ariaLabel`)}
            value={preference}
            onValueChange={setPreference}
            options={setting.options}
          />
        </div>
      }
    />
  );
}

export function LinkOpenSection() {
  const { t } = useTranslation();

  return (
    <SettingsSection title={t('settings.linkOpen.title')} description={t('settings.linkOpen.description')}>
      <SettingsCard>
        <LinkOpenPreferenceRow kind="web" />
        <LinkOpenPreferenceRow kind="local" />
        <WebSearchEngineRow />
      </SettingsCard>
    </SettingsSection>
  );
}
