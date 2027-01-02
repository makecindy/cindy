import { useMemo, useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { LocalModelCatalogNotice } from '@/components/new-chat/LocalModelCatalogNotice';
import { ModelSettingsSourceContext } from '@/components/settings/modelSettingsSource';
import { ProvidersSection } from '@/components/settings/ProvidersSection';
import { ProvidersPageSourceProvider } from '@/components/settings/providersPageSource';
import { ProviderSetupSourceContext } from '@/components/settings/providerSetupSource';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { SettingsBlock, SettingsCard, SettingsPageHeader, SettingsSection } from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { ModelGroupsTargetContext } from '@/features/model-groups/modelGroupsTarget';
import { ProviderShareSourceContext } from '@/features/provider-share/providerShareSource';
import { CloudProviderAuthorization } from './CloudProviderAuthorization';
import { useCloudProviderCatalog } from './cloudProviderCatalog';
import { useCloudProviderSetup } from './cloudProviderSetup';
import { remoteModelGroupsTarget, useRemoteModelGroupsStore } from './remoteModelGroupsTarget';
import {
  RemoteProvidersDataProvider,
  remoteProvidersPageReadable,
  useRemoteProvidersPageSource,
} from './remoteProvidersPageSource';
import { useCloudAuthorization, type CloudAuthorizationProps } from './useCloudAuthorization';

type Props = CloudAuthorizationProps & {
  deviceId: string;
};

export function RemoteProvidersPage(props: Props) {
  const catalog = useCloudProviderCatalog({
    deviceId: props.deviceId,
    online: props.online,
    active: props.active,
    refresh: props.refresh,
  });
  if (
    props.trial ||
    !props.deviceId ||
    catalog.status === 'unsupported' ||
    (catalog.status === 'ready' && !remoteProvidersPageReadable(catalog.supportedOps, catalog.shareActions))
  )
    return (
      <div className="h-full overflow-y-auto pb-32">
        <CloudProviderAuthorization {...props} />
      </div>
    );
  if (catalog.status === 'unavailable')
    return (
      <RemoteProvidersFrame>
        <LocalModelCatalogNotice
          failure={{ reason: 'catalog-unavailable' }}
          onRetry={async () => {
            await catalog.load();
            return true;
          }}
        />
      </RemoteProvidersFrame>
    );
  if (catalog.status !== 'ready') return <RemoteProvidersFrame />;
  return <RemoteProvidersContent key={props.deviceId} {...props} catalog={catalog} />;
}

function RemoteProvidersFrame({ children }: { children?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <section className="flex h-full min-h-0 flex-col pb-[18px]" aria-label={t('settings.providers.title')}>
      <div className="flex h-full min-h-0 flex-col gap-6">
        <div className="shrink-0">
          <SettingsPageHeader title={t('settings.providers.title')} description={t('settings.providers.subtitle')} />
        </div>
        {children}
      </div>
    </section>
  );
}

function RemoteProvidersContent({
  catalog,
  ...props
}: CloudAuthorizationProps & {
  deviceId: string;
  catalog: ReturnType<typeof useCloudProviderCatalog>;
}) {
  const { t } = useTranslation();
  const auth = useCloudAuthorization(props, 'providers', { all: true });
  const setup = useCloudProviderSetup({
    supported: catalog.supportedOps.includes('setup-stage'),
    send: catalog.send,
    auth,
  });
  const [routing, setRouting] = useState(false);
  const { store: modelGroups, supported: smartRouting, status: routingStatus } = useRemoteModelGroupsStore({
    deviceId: props.deviceId,
    online: props.online,
    active: props.active,
    refresh: props.refresh,
  });
  const modelGroupsTarget = useMemo(() => remoteModelGroupsTarget(props.deviceId, modelGroups), [props.deviceId, modelGroups]);
  const routingFallback = routingStatus === 'ready' || routingStatus === 'unsupported' ? undefined : (
    <SettingsSection variant="page" title={t('modelGroups.title')} description={t('modelGroups.description')} testId="model-groups-settings">
      {routingStatus === 'loading' ? (
        <SettingsCard>
          <SettingsBlock role="status" className="flex items-center justify-center gap-2 py-8 text-13 text-[var(--text-secondary)]">
            <Spinner size={14} />
            <span>{t('ccAgent.common.loading')}</span>
          </SettingsBlock>
        </SettingsCard>
      ) : (
        <ErrorNotice
          role="alert"
          message={t('bots.remoteSettings.loadFailed')}
          actions={
            <Button size="sm" compact type="button" onClick={() => void modelGroups.load()}>
              <RefreshCw size={12} />
              {t('commonUi.retry')}
            </Button>
          }
        />
      )}
    </SettingsSection>
  );
  const { source, data, modelSettings, shareSource } = useRemoteProvidersPageSource({
    deviceId: props.deviceId,
    deviceName: props.name,
    online: props.online,
    active: props.active,
    catalog,
    auth,
    setup,
    modelGroups,
    smartRouting,
  });
  return (
    <RemoteProvidersDataProvider data={data}>
      <ModelSettingsSourceContext.Provider value={modelSettings}>
        <ProviderShareSourceContext.Provider value={shareSource}>
          <ProviderSetupSourceContext.Provider value={setup.source}>
            <ProvidersPageSourceProvider source={source}>
              <section
                className="flex h-full min-h-0 flex-col pb-[18px]"
                aria-label={t('settings.providers.title')}
                aria-disabled={!props.online || undefined}
                inert={!props.online || undefined}
                style={props.online ? undefined : { opacity: 0.5 }}
              >
                <ModelGroupsTargetContext.Provider value={modelGroupsTarget}>
                  <ProvidersSection routing={routing && smartRouting} onRoutingChange={setRouting} routingFallback={routingFallback} />
                </ModelGroupsTargetContext.Provider>
              </section>
            </ProvidersPageSourceProvider>
          </ProviderSetupSourceContext.Provider>
        </ProviderShareSourceContext.Provider>
      </ModelSettingsSourceContext.Provider>
    </RemoteProvidersDataProvider>
  );
}
