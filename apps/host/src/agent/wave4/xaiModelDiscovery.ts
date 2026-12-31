import { discardXaiModelsDiskCache, loadXaiModelsFromDiskCache, refreshXaiModelsFromHttp, type XaiModelDiscoveryDeps } from '../../../../desktop/src/main/maker-host/model-discovery/xaiDiscoveryCore.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { getNativeProviderAuthSource } from '../../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { setXaiDiscoveredModels, type XaiDiscoveredModel } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { subscriptionAccountKind } from '../../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { createXaiAuthInvalidationHost } from '../../../../desktop/src/main/maker-host/xaiAuthInvalidationCore.js';
import type { CredentialsRotationScope } from '../../../../desktop/src/main/model-access/credentialsSync.js';

type XaiAuthPorts = Parameters<typeof createXaiAuthInvalidationHost>[0];

export interface HostXaiModelDiscoveryPorts {
  grok: XaiAuthPorts & {
    hasGrokOAuthLogin(providerId?: string): boolean;
    getGrokAccessToken(providerId?: string): Promise<string>;
  };
  fetchImpl: typeof fetch;
  accountIds(): readonly string[];
  isCurrent(): boolean;
  apply?(models: readonly XaiDiscoveredModel[], providerId: string): void;
  clear?(providerId: string): void;
  overrides?: Partial<XaiModelDiscoveryDeps>;
}

const log = createLogger('host-xai-model-discovery');

export function createHostXaiModelDiscovery(ports: HostXaiModelDiscoveryPorts) {
  const invalidation = createXaiAuthInvalidationHost(ports.grok);
  const apply = ports.apply ?? ((models, providerId) => setXaiDiscoveredModels(models, providerId));
  const clear = ports.clear ?? ((providerId: string) => setXaiDiscoveredModels(null, providerId));
  const touched = new Set<string>();
  let closed = false;
  let started = false;

  const guardsByAccount = new Map<string, Set<() => void>>();
  const assertSomeCallerCurrent = (providerId: string) => {
    let failure: unknown;
    for (const guard of guardsByAccount.get(providerId) ?? []) {
      try { guard(); return; } catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  };
  const guarded = async <T>(providerId: string, guard: (() => void) | undefined, work: () => Promise<T>): Promise<T> => {
    const caller = guard ?? (() => {});
    caller();
    const guards = guardsByAccount.get(providerId) ?? new Set<() => void>();
    guardsByAccount.set(providerId, guards);
    guards.add(caller);
    try {
      const result = await work();
      caller();
      return result;
    } finally {
      guards.delete(caller);
      if (guards.size === 0) guardsByAccount.delete(providerId);
    }
  };

  const deps = (providerId: string, refresh = true): XaiModelDiscoveryDeps => ({
    fetchImpl: ports.fetchImpl,
    getAccessToken: () => ports.grok.getGrokAccessToken(providerId),
    peekAccessToken: () => ports.grok.peekGrokAccessToken(providerId),
    hasLogin: () => ports.isCurrent() && ports.grok.hasGrokOAuthLogin(providerId)
      && (providerId === 'xai' || subscriptionAccountKind(providerId) === 'xai'),
    cacheFilePath: () => ownerScopedUserDataPath('model-discovery', `${providerId}-models.json`),
    applySnapshot: models => {
      if (refresh) assertSomeCallerCurrent(providerId);
      if (!closed && ports.isCurrent()) { touched.add(providerId); apply(models, providerId); }
    },
    invalidateAuth: failure => invalidation.invalidateXaiBridgeAuth(failure, providerId),
    getConnectionSource: () => providerId !== 'xai' || getNativeProviderAuthSource('xai') === 'explicit-provider-oauth'
      ? 'explicit-provider-oauth' as const : null,
    getScopeKey: () => providerId === 'xai' ? activeOwnerScopeKey() : `${activeOwnerScopeKey()}:${providerId}`,
    log,
    ...ports.overrides,
  });

  const ids = () => ['xai', ...ports.accountIds().filter(id => id !== 'xai')];

  return {
    refreshAccount: async (providerId: string, assertCurrent?: () => void) => {
      started = true;
      return await guarded(providerId, assertCurrent, () => refreshXaiModelsFromHttp(deps(providerId))) && !closed;
    },
    async hydrateFromCache() {
      started = true;
      for (const id of ids()) await loadXaiModelsFromDiskCache(deps(id, false)).catch(() => false);
    },
    async discoverScoped(scope: CredentialsRotationScope): Promise<() => boolean> {
      started = true;
      const applied = await guarded('xai', () => scope.assertBeforeCommit(), () => refreshXaiModelsFromHttp(deps('xai')));
      return () => applied && !closed;
    },
    accountChanged(options: { clear: boolean }) {
      if (closed || !started) return;
      const dropped = options.clear
        ? (clear('xai'), discardXaiModelsDiskCache(deps('xai', false)).catch(() => undefined))
        : Promise.resolve();
      void dropped.then(() => guarded('xai', undefined, () => refreshXaiModelsFromHttp(deps('xai')))).catch(() => false);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const id of new Set(['xai', ...touched, ...ports.accountIds()])) clear(id);
    },
  };
}

export type HostXaiModelDiscovery = ReturnType<typeof createHostXaiModelDiscovery>;
