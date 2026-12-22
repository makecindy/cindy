import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, tapWindowBroadcast } from '../../../desktop/src/main/device-link/broadcast-tap.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { createProviderGroupHostInputs, type ProviderGroupOwnerServices } from '../agent/wave4/providerGroup/hostInputsCore.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { readDefaultSubscriptionPoolUsage, readDefaultSubscriptionPoolView } from '../device-link-usage-plugins.js';
import { readHostDeviceName } from '../platform/machine-status.js';
import type { HostProviderGroupCommandSources } from './provider-group-command.js';
import type { SharedWiringServices } from './wiring/services.js';

export type ProviderGroupInputServices = Pick<SharedWiringServices,
  'eventHub' | 'agentGraph' | 'account' | 'ownerConfirmations' | 'captureOwnerCredentials' | 'listProviders' | 'currentGateway' | 'runtime'> & {
  readonly inputQueue: SharedWiringServices['inputQueue'];
  readonly layout: { readonly version: string };
  readonly currentDeviceId: string | null;
  readonly providerConfig: ProviderGroupOwnerServices['providerConfig'];
};

export interface ProviderGroupOwnerHostServices {
  hostUsageService(): ProviderGroupOwnerServices['usage'];
  codexRuntime(): ProviderGroupOwnerServices['codexRuntime'];
}

export function hostProviderGroupInputs(
  services: ProviderGroupInputServices,
  hosts: ProviderGroupOwnerHostServices,
  bindings: Pick<HostProviderGroupCommandSources['storage']['bindings'], 'readProviderGroupBinding'>,
) {
  return createProviderGroupHostInputs({
    owner: () => ({
      usage: hosts.hostUsageService(),
      providerConfig: services.providerConfig,
      codexRuntime: hosts.codexRuntime(),
      confirmations: services.ownerConfirmations ?? null,
      agentGraph: services.agentGraph,
    }),
    runtime: {
      listLocalProviders: async () => (await services.listProviders({ gateway: services.currentGateway(), ownerId: services.runtime.owner })).providers,
      pluginGroups: null,
      localDeviceName: readHostDeviceName,
      localAppVersion: () => services.layout.version,
      deviceLinkEndpoint: () => readAuthEndpoints(services.account.realm === 'cn' ? 'cn' : 'global').deviceLinkApiBaseUrl,
      readSubscriptionPoolUsage: readDefaultSubscriptionPoolUsage,
    },
    readProviderGroupBinding: sessionId => bindings.readProviderGroupBinding(sessionId),
    readSessionRow: sessionId => readProviderGroupSessionRow(getDbClient().drizzle, sessionId, true),
    readPoolView: providerId => readDefaultSubscriptionPoolView(providerId, { localView: true }),
    ownerKey: activeOwnerScopeKey,
    currentDeviceId: () => services.currentDeviceId,
    credentials: authorize => services.captureOwnerCredentials?.('codec', authorize) ?? null,
    isQueuedTurnRunning: sessionId => services.inputQueue.isTurnRunning(sessionId) || services.inputQueue.isTurnRecovering(sessionId),
    captureBroadcastScope() {
      const scope = captureDataOwnerBroadcastScope();
      return () => isDataOwnerBroadcastScopeCurrent(scope);
    },
    publish: event => services.eventHub.publish(event),
    tapBroadcast: tapWindowBroadcast,
  });
}
