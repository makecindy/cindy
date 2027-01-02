import { bindHostProviderInfo } from '../agent/pluginProviderInfoCore.js';
import type { createHostProviderConfig } from '../agent/provider-config.js';
import type { HostUsageService } from '../agent/usage-service.js';
import type { SharedWiringServices } from './wiring/services.js';

export interface PluginProviderInfoServices extends Pick<SharedWiringServices, 'currentGateway'> {
  readonly currentDeviceId: string | null;
  readonly hostUsageService: Pick<HostUsageService, 'peekEnterpriseQuota'> | null;
  readonly providerConfig: Pick<ReturnType<typeof createHostProviderConfig>, 'publicViewsReadOnly'> | null;
}

export function wirePluginProviderInfo(services: PluginProviderInfoServices): void {
  bindHostProviderInfo(() => {
    const config = services.providerConfig;
    return config && {
      deviceId: () => services.currentDeviceId,
      listProviders: () => config.publicViewsReadOnly(Boolean(services.currentGateway())),
      organizationQuota: () => services.hostUsageService?.peekEnterpriseQuota() ?? null,
    };
  });
}
