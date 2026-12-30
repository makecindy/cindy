import { loadXaiModelsFromDiskCache, refreshXaiModelsFromHttp, type XaiModelDiscoveryDeps } from '../../../../desktop/src/main/maker-host/model-discovery/xaiDiscoveryCore.js';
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

  const deps = (providerId: string, assertCurrent?: () => void): XaiModelDiscoveryDeps => ({
    fetchImpl: ports.fetchImpl,
    getAccessToken: () => ports.grok.getGrokAccessToken(providerId),
    peekAccessToken: () => ports.grok.peekGrokAccessToken(providerId),
    hasLogin: () => ports.isCurrent() && ports.grok.hasGrokOAuthLogin(providerId)
      && (providerId === 'xai' || subscriptionAccountKind(providerId) === 'xai'),
    cacheFilePath: () => ownerScopedUserDataPath('model-discovery', `${providerId}-models.json`),
    applySnapshot: models => {
      assertCurrent?.();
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
    refreshAccount: (providerId: string, assertCurrent?: () => void) => refreshXaiModelsFromHttp(deps(providerId, assertCurrent)),
    async hydrateFromCache() {
      for (const id of ids()) await loadXaiModelsFromDiskCache(deps(id)).catch(() => false);
    },
    async discoverScoped(scope: CredentialsRotationScope): Promise<() => boolean> {
      scope.assertBeforeCommit();
      const applied = await refreshXaiModelsFromHttp(deps('xai', scope.assertBeforeCommit));
      scope.assertBeforeCommit();
      return () => applied;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const id of new Set(['xai', ...touched, ...ports.accountIds()])) clear(id);
    },
  };
}

export type HostXaiModelDiscovery = ReturnType<typeof createHostXaiModelDiscovery>;
