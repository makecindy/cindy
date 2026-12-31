import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { remoteAccessProviderId } from '../maker-host/mergedProviderPool.js';
import { readModelGroupSourceCatalog, readStoredModelGroupsConfig } from '../model-groups/store.js';
import { sanitizeModelGroupReservePercent } from '../../shared/modelGroups.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { createRemoteModelAccessStore } from './remoteModelAccessCore.js';
import {
  autoRouteIdForProviderReserve,
  resolveEffectiveHostShareReserve,
  resolveEffectiveHostedReservePercent,
} from './providerShareReserveCore.js';

const remoteModelAccessReader = createRemoteModelAccessStore({
  filePath: () => ownerScopedUserDataPath('remote-model-access.json'),
  scopeKey: () => activeOwnerScopeKey(),
});

export function readInheritedAutoReservePercent(providerId: string): number {
  try {
    const canonicalId = remoteAccessProviderId(providerId);
    const isPlugin = Boolean(pluginEngineKeyFromProviderId(canonicalId));
    const catalog = readModelGroupSourceCatalog();
    const provider = isPlugin
      ? undefined
      : catalog?.views.find(entry => entry.id === canonicalId);
    const pluginEngine = isPlugin
      ? catalog?.pluginEngines?.find(entry => entry.providerId === canonicalId)
      : undefined;
    const autoRouteId = autoRouteIdForProviderReserve(canonicalId, provider, pluginEngine);
    if (!autoRouteId) return 0;
    return sanitizeModelGroupReservePercent(readStoredModelGroupsConfig().autoReservePercent?.[autoRouteId]) ?? 0;
  } catch {
    return 0;
  }
}

export function readHostProviderShareReserve(providerId: string): number {
  const inherited = readInheritedAutoReservePercent(providerId);
  try {
    const rule = remoteModelAccessReader.read(providerId);
    if (rule.shareReservePercentUnreadable) return inherited;
    return resolveEffectiveHostShareReserve(rule.shareReservePercent, inherited);
  } catch {
    return inherited;
  }
}

export function resolveDesktopHostedReservePercent(input: {
  providerId: string;
  controllerReserve?: number;
  guest: boolean;
}): number | undefined {
  return resolveEffectiveHostedReservePercent({
    hostReserve: readHostProviderShareReserve(input.providerId),
    controllerReserve: input.controllerReserve,
    guest: input.guest,
  });
}
