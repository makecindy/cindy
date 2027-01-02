import { createHash } from 'node:crypto';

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
  withdrawnShareSources: Record<string, string[]>;
}

const DEFAULTS: RemoteProviderAccessPrefs = {
  allowedProviders: {}, disabledProviders: {}, defaultOpen: false, defaultOpenReverted: false,
  withdrawnShareSources: {},
};
const MAX_ENTRIES = 4096;
const MAX_DELETED_ENTRIES = 1024;
const MAX_WITHDRAWN_SOURCES = 128;

function sourceDigest(source: string): string {
  return createHash('sha256').update(source).digest('base64url').slice(0, 16);
}

function withdrawnSources(source: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const [providerId, sources] of Object.entries(source as Record<string, unknown>).slice(0, MAX_DELETED_ENTRIES)) {
      if (!providerId) continue;
      out[providerId] = (Array.isArray(sources) ? sources : [])
        .filter((item): item is string => typeof item === 'string').slice(0, MAX_WITHDRAWN_SOURCES);
    }
  }
  return out;
}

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
    ? raw as { [K in keyof RemoteProviderAccessPrefs]?: unknown }
    : {};
  return {
    allowedProviders: providerSet(value.allowedProviders, (providerId) => supportsRemoteProviderInvocation(remoteAccessProviderId(providerId))),
    disabledProviders: providerSet(value.disabledProviders),
    defaultOpen: value.defaultOpen === true,
    defaultOpenReverted: value.defaultOpenReverted === true,
    withdrawnShareSources: withdrawnSources(value.withdrawnShareSources),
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
    notifyAccessListeners(providerId);
  }

  function notifyAccessListeners(providerId: string): void {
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

  function isRemoteProviderInvocationAllowed(providerId: string, options?: { fresh?: boolean }): boolean {
    if (!providerId) return false;
    const canonicalId = remoteAccessProviderId(providerId);
    if (!supportsRemoteProviderInvocation(canonicalId)) return false;
    if (options?.fresh) store.invalidateIfChanged();
    else store.invalidateIfChanged(60_000);
    return store.read().allowedProviders[canonicalId] === true;
  }

  async function setRemoteProviderInvocationEnabled(
    providerId: string,
    enabled: boolean,
    options?: { assertAllowed?: () => void; onlyIfAllowed?: boolean },
  ): Promise<void> {
    return ports.withAvailabilityPolicyMutation(providerId, async () => {
      if (!providerId) return;
      if (enabled && !supportsRemoteProviderInvocation(remoteAccessProviderId(providerId))) {
        throw new Error('provider does not support remote access');
      }
      store.invalidateIfChanged();
      const prefs = store.read();
      if (enabled) {
        options?.assertAllowed?.();
      } else if (options?.onlyIfAllowed && prefs.allowedProviders[providerId] !== true) {
        return;
      }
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

  function isProviderShareInvocationAllowed(providerId: string, source: () => string): boolean {
    return isRemoteProviderInvocationAllowed(providerId) && !isProviderShareSourceBlocked(providerId, source);
  }

  function isProviderShareSourceBlocked(providerId: string, source: () => string): boolean {
    store.invalidateIfChanged(60_000);
    const { withdrawnShareSources } = store.read();
    const deleted = [...new Set([providerId, remoteAccessProviderId(providerId)])]
      .flatMap(id => Object.hasOwn(withdrawnShareSources, id) ? [withdrawnShareSources[id]] : []);
    if (deleted.length === 0) return false;
    try {
      const digest = sourceDigest(source());
      return deleted.some(sources => !sources.includes(digest));
    } catch {
      return true;
    }
  }

  function blockedProviderShareSources(sources: () => readonly string[]): { providerId: string; source: string }[] {
    store.invalidateIfChanged();
    const deleted = Object.entries(store.read().withdrawnShareSources);
    if (deleted.length === 0) return [];
    const reachable = sources().map(source => ({ source, digest: sourceDigest(source) }));
    return deleted.flatMap(([providerId, withdrawn]) => reachable
      .filter(item => !withdrawn.includes(item.digest))
      .map(item => ({ providerId, source: item.source })));
  }

  function stageRemoteProviderAccessClear(providerId: string): () => boolean {
    if (!providerId) return () => true;
    store.invalidateIfChanged();
    const before = store.read();
    const wasAllowed = before.allowedProviders[providerId] === true;
    const wasDisabled = before.disabledProviders[providerId] === true;
    const { [providerId]: _allowed, ...allowedProviders } = before.allowedProviders;
    const { [providerId]: _disabled, ...disabledProviders } = before.disabledProviders;
    const { [providerId]: withdrawnBefore, ...otherDeleted } = before.withdrawnShareSources;
    store.writePatch({
      allowedProviders, disabledProviders,
      withdrawnShareSources: { [providerId]: [], ...otherDeleted },
    });
    accessChanged(providerId);
    return () => {
      try {
        store.invalidateIfChanged();
        const current = store.read();
        const { [providerId]: _staged, ...withdrawnShareSources } = current.withdrawnShareSources;
        store.writePatch({
          ...(wasAllowed ? { allowedProviders: { ...current.allowedProviders, [providerId]: true as const } } : {}),
          ...(wasDisabled ? { disabledProviders: { ...current.disabledProviders, [providerId]: true as const } } : {}),
          withdrawnShareSources: withdrawnBefore ? { [providerId]: withdrawnBefore, ...withdrawnShareSources } : withdrawnShareSources,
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

  async function confirmProviderShareSourcesWithdrawn(providerId: string, sources: readonly string[]): Promise<void> {
    return ports.withAvailabilityPolicyMutation(providerId, async () => {
      store.invalidateIfChanged();
      const { withdrawnShareSources } = store.read();
      const withdrawn = Object.hasOwn(withdrawnShareSources, providerId) ? withdrawnShareSources[providerId] : undefined;
      const added = sources.map(sourceDigest).filter(digest => !withdrawn?.includes(digest));
      if (!withdrawn || added.length === 0) return;
      store.writePatch({ withdrawnShareSources: {
        ...withdrawnShareSources, [providerId]: [...added, ...withdrawn].slice(0, MAX_WITHDRAWN_SOURCES),
      } });
      notifyAccessListeners(providerId);
    });
  }

  function syncRemoteProviderAccess(): void {
    const before = store.read();
    store.invalidateIfChanged();
    const after = store.read();
    const changed = new Set<string>();
    for (const key of ['allowedProviders', 'withdrawnShareSources'] as const) {
      for (const providerId of [...Object.keys(before[key]), ...Object.keys(after[key])]) {
        if (JSON.stringify(before[key][providerId]) !== JSON.stringify(after[key][providerId])) changed.add(providerId);
      }
    }
    for (const providerId of changed) accessChanged(providerId);
  }

  return {
    onRemoteProviderAccessChanged,
    stageRemoteProviderAccessClear,
    isProviderShareInvocationAllowed,
    isProviderShareSourceBlocked,
    blockedProviderShareSources,
    confirmProviderShareSourcesWithdrawn,
    syncRemoteProviderAccess,
    remoteProviderAccessEpoch,
    isRemoteProviderInvocationAllowed,
    setRemoteProviderInvocationEnabled,
    __testing: { normalize: normalizeRemoteProviderAccessPrefs },
  };
}
