import { ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';
import { createOverrideSettingsFile } from './override-settings-file.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { remoteAccessProviderId } from './mergedProviderPool.js';

interface RemoteProviderAccessPrefs {
  allowedProviders: Record<string, true>;
  disabledProviders: Record<string, true>;
  defaultOpen: boolean;
  defaultOpenReverted: boolean;
  pendingShareRevocations: Record<string, true>;
}

const DEFAULTS: RemoteProviderAccessPrefs = {
  allowedProviders: {}, disabledProviders: {}, defaultOpen: false, defaultOpenReverted: false,
  pendingShareRevocations: {},
};
const MAX_ENTRIES = 4096;

function providerSet(source: unknown): Record<string, true> {
  const out: Record<string, true> = {};
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const [providerId, enabled] of Object.entries(source as Record<string, unknown>)) {
      if (enabled !== true || !providerId) continue;
      if (Object.keys(out).length >= MAX_ENTRIES) break;
      out[providerId] = true;
    }
  }
  return out;
}

export function normalizeRemoteProviderAccessPrefs(raw: unknown): RemoteProviderAccessPrefs {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as { [K in keyof RemoteProviderAccessPrefs]?: unknown }
    : {};
  return {
    allowedProviders: providerSet(value.allowedProviders),
    disabledProviders: providerSet(value.disabledProviders),
    defaultOpen: value.defaultOpen === true,
    defaultOpenReverted: value.defaultOpenReverted === true,
    pendingShareRevocations: providerSet(value.pendingShareRevocations),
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

  function accessChanged(providerId: string): void {
    bumpEpoch(providerId);
    for (const listener of accessListeners) {
      try { listener(providerId); } catch { log.warn('remote provider access listener failed'); }
    }
  }

  function onRemoteProviderAccessChanged(listener: (providerId: string) => void): () => void {
    accessListeners.add(listener);
    return () => { accessListeners.delete(listener); };
  }

  function remoteProviderAccessEpoch(providerId: string): string {
    return `${permissionGeneration}:${permissionEpochs.get(remoteAccessProviderId(providerId)) ?? 0}`;
  }

  function isRemoteProviderInvocationAllowed(providerId: string): boolean {
    if (!providerId) return false;
    store.invalidateIfChanged(60_000);
    return store.read().allowedProviders[remoteAccessProviderId(providerId)] === true;
  }

  async function setRemoteProviderInvocationEnabled(providerId: string, enabled: boolean): Promise<void> {
    return ports.withAvailabilityPolicyMutation(providerId, async () => {
      if (!providerId) return;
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
      accessChanged(providerId);
      log.info('remote provider access updated', { providerId, enabled });
    });
  }

  function isProviderShareInvocationAllowed(providerId: string): boolean {
    return isRemoteProviderInvocationAllowed(providerId) && !isProviderShareRevocationPending(providerId);
  }

  function isProviderShareRevocationPending(providerId: string): boolean {
    store.invalidateIfChanged(60_000);
    const pending = store.read().pendingShareRevocations;
    return pending[providerId] === true || pending[remoteAccessProviderId(providerId)] === true;
  }

  function pendingProviderShareRevocations(): string[] {
    store.invalidateIfChanged();
    return Object.keys(store.read().pendingShareRevocations);
  }

  function stageRemoteProviderAccessClear(providerId: string): () => boolean {
    if (!providerId) return () => true;
    store.invalidateIfChanged();
    const before = store.read();
    const wasAllowed = before.allowedProviders[providerId] === true;
    const wasDisabled = before.disabledProviders[providerId] === true;
    const wasPending = before.pendingShareRevocations[providerId] === true;
    const { [providerId]: _allowed, ...allowedProviders } = before.allowedProviders;
    const { [providerId]: _disabled, ...disabledProviders } = before.disabledProviders;
    store.writePatch({
      allowedProviders, disabledProviders,
      pendingShareRevocations: { [providerId]: true, ...before.pendingShareRevocations },
    });
    accessChanged(providerId);
    return () => {
      try {
        store.invalidateIfChanged();
        const current = store.read();
        const { [providerId]: _pending, ...pendingShareRevocations } = current.pendingShareRevocations;
        store.writePatch({
          ...(wasAllowed ? { allowedProviders: { ...current.allowedProviders, [providerId]: true as const } } : {}),
          ...(wasDisabled ? { disabledProviders: { ...current.disabledProviders, [providerId]: true as const } } : {}),
          ...(wasPending ? {} : { pendingShareRevocations }),
        });
        accessChanged(providerId);
        return true;
      } catch (error) {
        log.warn('restore remote provider access failed', {
          providerId, error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    };
  }

  async function finishProviderShareRevocation(providerId: string): Promise<void> {
    return ports.withAvailabilityPolicyMutation(providerId, async () => {
      store.invalidateIfChanged();
      const { [providerId]: pending, ...pendingShareRevocations } = store.read().pendingShareRevocations;
      if (!pending) return;
      store.writePatch({ pendingShareRevocations });
      accessChanged(providerId);
    });
  }

  function syncRemoteProviderAccess(): void {
    const before = store.read();
    store.invalidateIfChanged();
    const after = store.read();
    const changed = new Set<string>();
    for (const key of ['allowedProviders', 'pendingShareRevocations'] as const) {
      for (const providerId of [...Object.keys(before[key]), ...Object.keys(after[key])]) {
        if (before[key][providerId] !== after[key][providerId]) changed.add(providerId);
      }
    }
    for (const providerId of changed) accessChanged(providerId);
  }

  return {
    onRemoteProviderAccessChanged,
    stageRemoteProviderAccessClear,
    isProviderShareInvocationAllowed,
    isProviderShareRevocationPending,
    pendingProviderShareRevocations,
    finishProviderShareRevocation,
    syncRemoteProviderAccess,
    remoteProviderAccessEpoch,
    isRemoteProviderInvocationAllowed,
    setRemoteProviderInvocationEnabled,
    __testing: { normalize: normalizeRemoteProviderAccessPrefs },
  };
}
