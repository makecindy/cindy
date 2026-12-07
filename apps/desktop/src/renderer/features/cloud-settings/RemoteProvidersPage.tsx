import { useTranslation } from 'react-i18next';

import type { ReactNode } from 'react';

import { LocalModelCatalogNotice } from '@/components/new-chat/LocalModelCatalogNotice';
import { ModelSettingsSourceContext } from '@/components/settings/modelSettingsSource';
import { ProvidersSection } from '@/components/settings/ProvidersSection';
import { ProvidersPageSourceProvider } from '@/components/settings/providersPageSource';
import { ProviderSetupSourceContext } from '@/components/settings/providerSetupSource';
import { SettingsPageHeader } from '@/components/ui/settings-rows';
import { ProviderShareSourceContext } from '@/features/provider-share/providerShareSource';
import { CloudProviderAuthorization } from './CloudProviderAuthorization';
import { CloudProvidersSettings } from './CloudProvidersSettings';
import { useCloudProviderCatalog } from './cloudProviderCatalog';
import { useCloudProviderSetup } from './cloudProviderSetup';
import {
  RemoteProvidersDataProvider,
  remoteProvidersPageReadable,
  useRemoteProvidersPageSource,
} from './remoteProvidersPageSource';
import { useCloudAuthorization, type CloudAuthorizationProps } from './useCloudAuthorization';

type Props = CloudAuthorizationProps & {
  deviceId: string;
  management?: boolean;
};

export function RemoteProvidersPage({ management = true, ...props }: Props) {
  const catalog = useCloudProviderCatalog({
    deviceId: props.deviceId,
    online: props.online,
    active: props.active,
    refresh: props.refresh,
  });
  if (props.trial || !props.deviceId || catalog.status === 'unsupported')
    return (
      <div className="h-full overflow-y-auto pb-32">
        <CloudProviderAuthorization {...props} />
      </div>
    );
  if (catalog.status === 'ready' && !remoteProvidersPageReadable(catalog.supportedOps, catalog.shareActions))
    return <CloudProvidersSettings {...props} management={management} />;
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
  return <RemoteProvidersContent {...props} catalog={catalog} />;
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
  const { source, data, modelSettings, shareSource } = useRemoteProvidersPageSource({
    deviceId: props.deviceId,
    deviceName: props.name,
    online: props.online,
    active: props.active,
    catalog,
    auth,
    setup,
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
                <ProvidersSection />
              </section>
            </ProvidersPageSourceProvider>
          </ProviderSetupSourceContext.Provider>
        </ProviderShareSourceContext.Provider>
      </ModelSettingsSourceContext.Provider>
    </RemoteProvidersDataProvider>
  );
}
