import { ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';
import { createOverrideSettingsFile } from './override-settings-file.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { remoteAccessProviderId } from './mergedProviderPool.js';
import { supportsRemoteProviderInvocation } from '../../shared/piGoogleAiUltra.js';

interface RemoteProviderAccessPrefs {
  allowedProviders: Record<string, true>;
  disabledProviders: Record<string, true>;
  defaultOpen: boolean;
  defaultOpenReverted: boolean;
}

const DEFAULTS: RemoteProviderAccessPrefs = {
  allowedProviders: {}, disabledProviders: {}, defaultOpen: false, defaultOpenReverted: false,
};
const MAX_ENTRIES = 4096;

function providerSet(source: unknown, filter?: (providerId: string) => boolean): Record<string, true> {
  const out: Record<string, true> = {};
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const [providerId, enabled] of Object.entries(source as Record<string, unknown>)) {
      if (enabled !== true || !providerId) continue;
      if (filter && !filter(providerId)) continue;
      if (Object.keys(out).length >= MAX_ENTRIES) break;
      out[providerId] = true;
    }
  }
  return out;
}

export function normalizeRemoteProviderAccessPrefs(raw: unknown): RemoteProviderAccessPrefs {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as { allowedProviders?: unknown; disabledProviders?: unknown; defaultOpen?: unknown; defaultOpenReverted?: unknown }
    : {};
  return {
    allowedProviders: providerSet(value.allowedProviders, (providerId) => supportsRemoteProviderInvocation(remoteAccessProviderId(providerId))),
    disabledProviders: providerSet(value.disabledProviders),
    defaultOpen: value.defaultOpen === true,
    defaultOpenReverted: value.defaultOpenReverted === true,
  };
}

export interface RemoteProviderAccessStorePorts {
  withAvailabilityPolicyMutation<T>(providerId: string, work: () => Promise<T>): Promise<T>;
}

export function createRemoteProviderAccessStore(ports: RemoteProviderAccessStorePorts) {
  let permissionGeneration = 0;
  const permissionEpochs = new Map<string, number>();
  const accessListeners = new Set<(providerId: string) => void>();
  const log = desktopMakerLogger.child('remote-provider-access-store');

  function bumpEpoch(providerId: string): void {
    if (!permissionEpochs.has(providerId) && permissionEpochs.size >= MAX_ENTRIES) {
      permissionGeneration++;
      permissionEpochs.clear();
    }
    permissionEpochs.set(providerId, (permissionEpochs.get(providerId) ?? 0) + 1);
  }

  const store = createOverrideSettingsFile<RemoteProviderAccessPrefs>({
    filePath: () => ownerScopedUserDataPath('remote-provider-access-prefs.json'),
    defaults: DEFAULTS,
    normalize: normalizeRemoteProviderAccessPrefs,
    log,
    label: 'remote-provider-access',
    maxBytes: 256 * 1024,
  });

  function onRemoteProviderAccessChanged(listener: (providerId: string) => void): () => void {
    accessListeners.add(listener);
    return () => { accessListeners.delete(listener); };
  }

  function remoteProviderAccessEpoch(providerId: string): string {
    return `${permissionGeneration}:${permissionEpochs.get(remoteAccessProviderId(providerId)) ?? 0}`;
  }

  function isRemoteProviderInvocationAllowed(providerId: string): boolean {
    if (!providerId) return false;
    const canonicalId = remoteAccessProviderId(providerId);
    if (!supportsRemoteProviderInvocation(canonicalId)) return false;
    store.invalidateIfChanged(60_000);
    return store.read().allowedProviders[canonicalId] === true;
  }

  async function setRemoteProviderInvocationEnabled(providerId: string, enabled: boolean): Promise<void> {
    return ports.withAvailabilityPolicyMutation(providerId, async () => {
      if (!providerId) return;
      if (enabled && !supportsRemoteProviderInvocation(remoteAccessProviderId(providerId))) {
        throw new Error('provider does not support remote access');
      }
      store.invalidateIfChanged();
      const prefs = store.read();
      const allowedProviders = { ...prefs.allowedProviders };
      const disabledProviders = { ...prefs.disabledProviders };
      if (enabled) {
        if (allowedProviders[providerId] === true && disabledProviders[providerId] !== true) return;
        if (Object.keys(allowedProviders).length >= MAX_ENTRIES) {
          throw new Error('remote provider access limit reached');
        }
        allowedProviders[providerId] = true;
        delete disabledProviders[providerId];
      } else {
        if (!(providerId in allowedProviders) && disabledProviders[providerId] === true) return;
        if (disabledProviders[providerId] !== true && Object.keys(disabledProviders).length >= MAX_ENTRIES) {
          throw new Error('remote provider access limit reached');
        }
        delete allowedProviders[providerId];
        disabledProviders[providerId] = true;
      }
      store.writePatch({ allowedProviders, disabledProviders });
      bumpEpoch(providerId);
      for (const listener of accessListeners) {
        try { listener(providerId); } catch { log.warn('remote provider access listener failed'); }
      }
      log.info('remote provider access updated', { providerId, enabled });
    });
  }

  return {
    onRemoteProviderAccessChanged,
    remoteProviderAccessEpoch,
    isRemoteProviderInvocationAllowed,
    setRemoteProviderInvocationEnabled,
    __testing: { normalize: normalizeRemoteProviderAccessPrefs },
  };
}
