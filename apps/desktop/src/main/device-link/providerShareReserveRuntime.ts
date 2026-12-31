import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { remoteAccessProviderId } from '../maker-host/mergedProviderPool.js';
import { readModelGroupSourceCatalog, readStoredModelGroupsConfig, requireStoredAutoReserves } from '../model-groups/store.js';
import { sanitizeModelGroupReservePercent } from '../../shared/modelGroups.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { createRemoteModelAccessStore } from './remoteModelAccessCore.js';
import {
  autoRouteIdForProviderReserve,
  requireHostShareReserve,
  resolveEffectiveHostShareReserve,
  resolveEffectiveHostedReservePercent,
} from './providerShareReserveCore.js';

const remoteModelAccessReader = createRemoteModelAccessStore({
  filePath: () => ownerScopedUserDataPath('remote-model-access.json'),
  scopeKey: () => activeOwnerScopeKey(),
});

function autoRouteFor(providerId: string): { autoRouteId: string | null; catalogLoaded: boolean } {
  const canonicalId = remoteAccessProviderId(providerId);
  const isPlugin = Boolean(pluginEngineKeyFromProviderId(canonicalId));
  const catalog = readModelGroupSourceCatalog();
  const provider = isPlugin
    ? undefined
    : catalog?.views.find(entry => entry.id === canonicalId);
  const pluginEngine = isPlugin
    ? catalog?.pluginEngines?.find(entry => entry.providerId === canonicalId)
    : undefined;
  return { autoRouteId: autoRouteIdForProviderReserve(canonicalId, provider, pluginEngine), catalogLoaded: catalog !== null };
}

export function readInheritedAutoReservePercent(providerId: string): number {
  try {
    const { autoRouteId } = autoRouteFor(providerId);
    if (!autoRouteId) return 0;
    return sanitizeModelGroupReservePercent(readStoredModelGroupsConfig().autoReservePercent?.[autoRouteId]) ?? 0;
  } catch {
    return 0;
  }
}

export function requireInheritedAutoReservePercent(providerId: string): number {
  const reserves = requireStoredAutoReserves();
  if (Object.keys(reserves).length === 0) return 0;
  const { autoRouteId, catalogLoaded } = autoRouteFor(providerId);
  if (autoRouteId) {
    const saved = reserves[autoRouteId] ?? 0;
    const reserve = saved === 0 ? 0 : sanitizeModelGroupReservePercent(saved);
    if (reserve === undefined) throw new Error('[RESERVE_SETTING_UNREADABLE] Saved smart routing reserve is unreadable');
    return reserve;
  }
  if (!catalogLoaded) throw new Error('[MODEL_CATALOG_NOT_LOADED] Model catalog is not loaded');
  return 0;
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

export function requireDesktopHostedReservePercent(input: {
  providerId: string;
  controllerReserve?: number;
  guest: boolean;
}): number | undefined {
  return resolveEffectiveHostedReservePercent({
    hostReserve: requireHostShareReserve(
      remoteModelAccessReader.read(input.providerId), () => requireInheritedAutoReservePercent(input.providerId),
    ),
    controllerReserve: input.controllerReserve,
    guest: input.guest,
  });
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
