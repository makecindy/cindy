import { heldCredentialError, holdCredentialFetch } from './held-credentials.js';
import { createHeldLoginCache } from './heldLoginCacheCore.js';
import { createGenericOAuthService, type GenericOAuthRefreshes, type GuardedOAuthStorage } from '../../../desktop/src/main/maker-host/generic-oauth.js';

type GenericOAuth = ReturnType<typeof createGenericOAuthService>;

export function createHeldGenericOAuth(ports: {
  storage: GuardedOAuthStorage;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  outboundFetch: typeof fetch;
  openExternal(url: string): Promise<void>;
}): GenericOAuth & {
  sharedRefreshes: GenericOAuthRefreshes;
  syncRefreshedGenericOAuthToken(providerId: string, value: string, previous: string | null): void;
} {
  const cache = createHeldLoginCache({ ...ports, forget: id => service.resetGenericOAuthMemoryCache(id) });
  const sharedRefreshes: GenericOAuthRefreshes = new Map();
  const service = createGenericOAuthService({
    sharedRefreshes,
    canRetryRefresh: cache.confirm,
    fetchImpl: holdCredentialFetch(ports.outboundFetch, () => ports.isProfileHeld(), 'this provider sign-in is not renewed'),
  });
  service.configureGenericOAuth({ storage: cache.storage, openExternal: ports.openExternal });
  const settled = <A extends unknown[], R>(call: (providerId: string, ...rest: A) => R) => (providerId: string, ...rest: A): R => {
    cache.settle(providerId);
    return call(providerId, ...rest);
  };
  return {
    ...service,
    sharedRefreshes,
    hasGenericOAuthLogin: settled(service.hasGenericOAuthLogin),
    getGenericOAuthLoginGeneration: settled(service.getGenericOAuthLoginGeneration),
    readCachedGenericOAuthAccessToken: settled(service.readCachedGenericOAuthAccessToken),
    readCopilotUsageCredential: settled(service.readCopilotUsageCredential),
    async readGenericOAuthAccessToken(providerId, oauth) {
      if (!cache.settle(providerId)) throw new Error('The stored provider sign-in cannot be read');
      const generation = service.getGenericOAuthLoginGeneration(providerId);
      const token = await service.readGenericOAuthAccessToken(providerId, oauth);
      cache.settle(providerId);
      if (service.getGenericOAuthLoginGeneration(providerId) !== generation) throw new Error('provider_oauth_login_changed');
      return token;
    },
    async refreshGenericOAuthIfNeeded(providerId, oauth) {
      if (cache.settle(providerId)) await service.refreshGenericOAuthIfNeeded(providerId, oauth);
    },
    discoverGenericOAuthModels: async (providerId, ...rest) =>
      cache.settle(providerId) ? service.discoverGenericOAuthModels(providerId, ...rest) : null,
    async runGenericOAuthLogin(provider, oauth, options) {
      const window = options?.window;
      const assertCurrent = () => {
        if (ports.isProfileHeld()) throw heldCredentialError('this provider sign-in is not replaced');
        options?.assertCurrent?.();
      };
      assertCurrent();
      window?.check();
      cache.settleOrForget(provider.id);
      return service.runGenericOAuthLogin(provider, oauth, { ...options, assertCurrent,
        ...window ? { window: { ...window, check() { assertCurrent(); window.check(); } } } : {} });
    },
    removeGenericOAuthCredentialsReversibly: settled(service.removeGenericOAuthCredentialsReversibly),
    syncGenericOAuthMemoryCache(providerId) {
      cache.drop(providerId);
      service.resetGenericOAuthMemoryCache(providerId);
      return false;
    },
    syncRefreshedGenericOAuthToken(providerId, value, previous) {
      if (cache.syncWritten(providerId, previous, value) !== 'matched') return;
      if (!service.syncGenericOAuthMemoryCache(providerId, value)) {
        cache.drop(providerId);
        service.resetGenericOAuthMemoryCache(providerId);
      }
    },
    resetGenericOAuthMemoryCache(providerId) {
      if (providerId) cache.drop(providerId);
      else cache.clear();
      service.resetGenericOAuthMemoryCache(providerId);
    },
    stopGenericOAuth() {
      cache.clear();
      service.stopGenericOAuth();
    },
  };
}
