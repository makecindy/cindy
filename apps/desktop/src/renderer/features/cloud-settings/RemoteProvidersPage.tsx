import { useTranslation } from 'react-i18next';

import { LocalModelCatalogNotice } from '@/components/new-chat/LocalModelCatalogNotice';
import { ModelSettingsSourceContext } from '@/components/settings/modelSettingsSource';
import { ProvidersSection } from '@/components/settings/ProvidersSection';
import { ProvidersPageSourceProvider } from '@/components/settings/providersPageSource';
import { ProviderSetupSourceContext } from '@/components/settings/providerSetupSource';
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
  /** Passed to the previous page when the instance cannot answer this one. */
  management?: boolean;
};

/**
 * The instance's model providers on this computer's providers page. Mount it keyed by the device:
 * its source is fixed for the page's lifetime.
 */
export function RemoteProvidersPage({ management = true, ...props }: Props) {
  const catalog = useCloudProviderCatalog({
    deviceId: props.deviceId,
    online: props.online,
    active: props.active,
    refresh: props.refresh,
  });
  // As the previous page: a trial, an unknown device or an instance without the catalog channel.
  if (props.trial || !props.deviceId || catalog.status === 'unsupported')
    return (
      <div className="h-full overflow-y-auto pb-32">
        <CloudProviderAuthorization {...props} />
      </div>
    );
  // An older instance keeps the previous page, exactly as it shows today.
  if (catalog.status === 'ready' && !remoteProvidersPageReadable(catalog.supportedOps, catalog.shareActions))
    return <CloudProvidersSettings {...props} management={management} />;
  if (catalog.status === 'unavailable')
    return (
      <LocalModelCatalogNotice
        failure={{ reason: 'catalog-unavailable' }}
        onRetry={async () => {
          await catalog.load();
          return true;
        }}
      />
    );
  // While reading, the settings page's own notice says so.
  if (catalog.status !== 'ready') return null;
  return <RemoteProvidersContent {...props} catalog={catalog} />;
}

function RemoteProvidersContent({
  catalog,
  ...props
}: CloudAuthorizationProps & {
  deviceId: string;
  catalog: ReturnType<typeof useCloudProviderCatalog>;
}) {
  const { t } = useTranslation();
  // Sign-ins, keys and disconnecting run on the instance's management tickets, as before.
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
              {/* Offline, the last list stays faded and nothing on it can be changed (the page's
                  notice above says why), as the settings page's other groups. */}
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
