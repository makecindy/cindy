import { randomUUID } from 'node:crypto';
import { isProviderSharePeer, isSharedTaskPeer } from '@cindy/device-link';
import { isModelSelectableForNewRoute } from '@cindy/model-providers';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { readDeviceLinkSettings } from '../../device-link/settings-store.desktop.js';
import {
  deviceAccessGeneration, isControllerAccessAllowed, onRemoteControlAccessChanged, remoteControlAccessGeneration,
} from '../../device-link/remoteControlAccess.js';
import { setRemoteUtilityTextHandler } from '../../device-link/dispatch.desktop.js';
import { getActiveCatalog, isXdGatewayPaymentRequiredRoute } from '../../maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../maker-host/model-disable-store.js';
import { isProviderModelRouteDisabled } from '../../maker-host/model-route-availability.js';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../../maker-host/provider-route.js';
import {
  isRemoteProviderInvocationAllowed, onRemoteProviderAccessChanged, remoteProviderAccessEpoch,
} from '../../maker-host/remote-provider-access-store.js';
import { readProviderGroup } from '../../provider-group/store.js';
import { hasOneshotProviderCredential } from '../oneshotProviderUsability.js';
import { buildTextOneshotPinOptions } from '../textOneshotPinOptions.js';
import { createRemoteUtilityHost, type RemoteUtilityHostDeps } from './host.js';
import { createRemoteUtilityTextClient } from './client.js';
import { setRemoteUtilityTextClient } from './registry.js';
import { remoteBackgroundInvoke, remoteInvoke, getRemoteLinkCloseEpoch } from '../../device-link/index.js';

let dispose: (() => void) | undefined;

export function installRemoteUtilityTextHost(execute: RemoteUtilityHostDeps['execute']): void {
  disposeRemoteUtilityTextHost();
  const owner = activeOwnerScopeKey();
  const hostEpoch = randomUUID();

  const current: RemoteUtilityHostDeps['current'] = (caller, route) => {
    const settings = readDeviceLinkSettings();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner
      || isProviderSharePeer(caller) || isSharedTaskPeer(caller)
      || !settings.remoteControlEnabled || !isControllerAccessAllowed(caller)) return null;
    let routeState: unknown = null;
    if (route) {
      const provider = getActiveCatalog().providers.find((item) => item.id === route.providerId);
      const model = provider?.models[route.agentKind]?.find((item) => item.id === route.model);
      if (!provider || !model || !provider.agents.includes(route.agentKind)
        || !isRemoteProviderInvocationAllowed(provider.id) || readProviderGroup(provider.id)
        || isProviderRouteMutationInProgress(provider.id)
        || isProviderModelRouteDisabled(provider.id, route.model)
        || !isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
        || (provider.id === 'xd' && isXdGatewayPaymentRequiredRoute(route.model, route.agentKind))) return null;
      routeState = [
        remoteProviderAccessEpoch(provider.id), getProviderRouteCredentialRevision(provider.id),
        provider.routing[route.agentKind], provider.auth, model.route, model.api, model.piApi,
      ];
    }
    return {
      owner, hostEpoch,
      authorizationEpoch: JSON.stringify([remoteControlAccessGeneration(), deviceAccessGeneration(caller), routeState]),
    };
  };

  const host = createRemoteUtilityHost({
    current,
    allowedRoutes: async (caller) => {
      if (!current(caller)) return [];
      const catalog = getActiveCatalog();
      return buildTextOneshotPinOptions({
        version: catalog.version,
        providers: catalog.providers.filter((provider) =>
          isRemoteProviderInvocationAllowed(provider.id) && !readProviderGroup(provider.id)),
      }, readModelDisableOverrides(), undefined, hasOneshotProviderCredential, 'auxiliary')
        .map(({ providerId, agentKind, modelId }) => ({ providerId, agentKind, model: modelId }));
    },
    execute,
  });
  setRemoteUtilityTextHandler(host);
  setRemoteUtilityTextClient(createRemoteUtilityTextClient({
    backgroundInvoke: (deviceId, channel, args, options) => remoteBackgroundInvoke(deviceId, channel, args, options),
    invokeOnExistingLink: (deviceId, channel, args, options) => remoteInvoke(deviceId, channel, args, options),
    linkCloseEpoch: getRemoteLinkCloseEpoch,
  }));

  const stopAccess = onRemoteControlAccessChanged((scope) => {
    if (activeOwnerScopeKey() !== owner) return;
    if (scope === 'all') host.abortAll({ owner, hostEpoch });
    else host.abortController(scope.deviceId, { owner, hostEpoch });
  });
  const stopProvider = onRemoteProviderAccessChanged(() => { void host.revalidateModelAccess(); });
  dispose = () => {
    stopAccess();
    stopProvider();
    host.abortAll();
    setRemoteUtilityTextHandler(null);
    setRemoteUtilityTextClient(null);
  };
}

export function disposeRemoteUtilityTextHost(): void {
  dispose?.();
  dispose = undefined;
}
