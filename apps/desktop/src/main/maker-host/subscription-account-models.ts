import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { subscriptionAccountKind } from './subscription-account-auth.js';
import {
  getGrokAccessToken,
  getGrokOAuthCredentialGeneration,
  hasGrokOAuthLogin,
  peekGrokAccessToken,
} from './grok-oauth-login.desktop.js';
import {
  loadXaiModelsFromDiskCache,
  refreshXaiModelsFromHttp,
  type XaiModelDiscoveryDeps,
} from './model-discovery/xai.js';
import { getActiveCatalog, hasXaiAccountModels, setXaiDiscoveredModels } from './active-catalog.js';
import { invalidateXaiBridgeAuth } from './xai-auth-invalidation-host.js';

function xaiAccountDiscovery(providerId: string) {
  return {
    getAccessToken: () => getGrokAccessToken(providerId, { trigger: 'background' }),
    peekAccessToken: () => peekGrokAccessToken(providerId),
    hasLogin: () => subscriptionAccountKind(providerId) === 'xai' && hasGrokOAuthLogin(providerId),
    getConnectionSource: () => 'explicit-provider-oauth',
    getScopeKey: () => `${activeOwnerScopeKey()}:${providerId}`,
    cacheFilePath: () => ownerScopedUserDataPath('model-discovery', `${providerId}-models.json`),
    applySnapshot: (models) => setXaiDiscoveredModels(models, providerId),
    invalidateAuth: (failure) => invalidateXaiBridgeAuth(failure, providerId),
  } satisfies Partial<XaiModelDiscoveryDeps>;
}

export async function loadAccountXaiModelsFromDiskCache(mayWrite: () => boolean): Promise<boolean> {
  const accounts = getActiveCatalog().providers.filter(
    p => p.source === 'user' && p.id !== 'xai' && p.auth.method === 'oauth' && p.auth.native === 'xai',
  );
  const loaded = await Promise.all([
    loadXaiModelsFromDiskCache(),
    ...accounts.map(({ id }) => {
      const deps = xaiAccountDiscovery(id);
      return loadXaiModelsFromDiskCache({
        ...deps,
        getScopeKey: () => `${deps.getScopeKey()}:${getGrokOAuthCredentialGeneration(id)}`,
        hasLogin: () => mayWrite() && !hasXaiAccountModels(id) && deps.hasLogin(),
      });
    }),
  ]);
  return loaded.some(Boolean);
}

export async function refreshSubscriptionAccountModels(providerId: string): Promise<boolean> {
  if (subscriptionAccountKind(providerId) !== 'xai') return false;
  return refreshXaiModelsFromHttp(xaiAccountDiscovery(providerId));
}
