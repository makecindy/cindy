import { heldCredentialError, holdCredentialFetch } from './held-credentials.js';
import { createHeldLoginCache } from './heldLoginCacheCore.js';
import { createGenericOAuthService, type GuardedOAuthStorage } from '../../../desktop/src/main/maker-host/generic-oauth.js';

type GenericOAuth = ReturnType<typeof createGenericOAuthService>;

export function createHeldGenericOAuth(ports: {
  storage: GuardedOAuthStorage;
  captureRefreshGuard?: () => () => void;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  outboundFetch: typeof fetch;
  openExternal(url: string): Promise<void>;
}): GenericOAuth {
  const cache = createHeldLoginCache({ ...ports, forget: id => service.resetGenericOAuthMemoryCache(id) });
  const service = createGenericOAuthService({
    captureRefreshGuard: ports.captureRefreshGuard,
    fetchImpl: holdCredentialFetch(ports.outboundFetch, () => ports.isProfileHeld(), 'this provider sign-in is not renewed'),
  });
  service.configureGenericOAuth({ storage: cache.storage, openExternal: ports.openExternal });
  const settled = <A extends unknown[], R>(call: (providerId: string, ...rest: A) => R) => (providerId: string, ...rest: A): R => {
    cache.settle(providerId);
    return call(providerId, ...rest);
  };
  return {
    ...service,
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
