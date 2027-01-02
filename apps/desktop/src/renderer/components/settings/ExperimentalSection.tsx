import { generalSettings } from './GeneralSettings.settings-search';
import { Button } from '@/components/ui/button';

import { type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import {
  EXPERIMENTAL_FEATURES,
  useExperimentalFlag,
  type ExperimentalFeatureMeta,
} from '@/hooks/useExperimentalFeatures';
import { SettingsBlock, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { LspBetaCell } from './LspBetaCell';
import { BetaChannelCell } from './BetaChannelCell';
import { HostSwitchCell } from './HostSwitchCell';
import { ProviderKeySyncCell } from './ProviderKeySyncPanel';
import { ProviderSyncSwitchCell } from './ProviderUsePanel';
import { additionalSettings } from './AdditionalSettings.settings-search';

export function ExperimentalSection() {
  const betaChannelSupported = additionalSettings.betaChannel.isVisible({
    platform: window.electronAPI?.platform ?? '',
    supportsBetaUpdateChannel: window.electronAPI?.supportsBetaUpdateChannel,
  });
  const rows: { key: string; node: ReactNode }[] = [
    { key: 'lsp', node: <LspBetaCell /> },
    ...(betaChannelSupported ? [{ key: 'beta-channel', node: <BetaChannelCell /> }] : []),
    ...(window.electronAPI?.hostSwitch ? [{ key: 'host-switch', node: <HostSwitchCell /> }] : []),
    { key: 'provider-sync', node: <><ProviderSyncSwitchCell /><ProviderKeySyncCell /></> },
    ...EXPERIMENTAL_FEATURES.map((feature) => ({
      key: feature.key,
      node: <ExperimentalFeatureRow feature={feature} />,
    })),
  ];

  return <ExperimentalSectionView rows={rows} />;
}

export function ExperimentalSectionView({
  rows,
  headingStatus,
}: {
  rows: { key: string; node: ReactNode }[];
  headingStatus?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <SettingsSection title={t('settings.experimental.title')} action={headingStatus}>
      <SettingsCard>
        {rows.map((row) => (
          <SettingsBlock key={row.key} className="p-0">
            {row.node}
          </SettingsBlock>
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

function ExperimentalFeatureRow({ feature }: { feature: ExperimentalFeatureMeta }) {
  const { enabled, setEnabled } = useExperimentalFlag(feature.key);
  const navigate = useNavigate();
  const { t } = useTranslation();
  const title = t(`settings.experimental.features.${feature.key}.title`, {
    defaultValue: feature.title,
  });
  const description = t(`settings.experimental.features.${feature.key}.description`, {
    defaultValue: feature.description,
  });

  return (
    <>
      <SettingsRow
        title={title}
        hint={description}
        trailing={
          <Switch data-setting-id={generalSettings.experimental.id}
            checked={enabled}
            onCheckedChange={setEnabled}
            aria-label={t('settings.experimental.toggleAria', { title })}
          />
        }
      />

      {enabled && feature.openAction && (
        <div className="flex items-center justify-end px-4 pb-4">
          <Button data-settings-search-action="Open the enabled experimental feature"
            variant="cta"
            size="md"
            compact
            type="button"
            onClick={() => navigate(feature.openAction!.routePath)}
          >
            {feature.openAction.label}
          </Button>
        </div>
      )}
    </>
  );
}
