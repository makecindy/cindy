import { heldCredentialError } from './held-credentials.js';
import { createHeldLoginCache } from './heldLoginCacheCore.js';
import type { GuardedOAuthStorage } from '../../../desktop/src/main/maker-host/generic-oauth.js';
import { createGrokOAuthService, type GrokAccessTokenOptions } from '../../../desktop/src/main/maker-host/grok-oauth-login.js';
import { isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';

type GrokService = ReturnType<typeof createGrokOAuthService>;

export const GROK_REFRESH_MARGIN_SEC = 120;

export function createHeldGrokLogins(ports: {
  storage: GuardedOAuthStorage;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  outboundFetch: typeof fetch;
  openExternal(url: string): Promise<unknown>;
}): GrokService {
  const held = () => ports.isProfileHeld();
  const cache = createHeldLoginCache({ ...ports, forget: id => service.resetGrokOAuthMemoryCache(id) });
  const { storage } = cache;
  const service = createGrokOAuthService({
    outboundFetch: ports.outboundFetch,
    openExternal: ports.openExternal,
    genericOAuthSecretIo: storage,
    getProviderSecretStore: () => ({
      get: id => storage.read(id),
      set: (id, value) => storage.write(id, value),
      remove: id => ({ success: storage.remove(id) }),
    }),
    confirmStoredLogin: id => cache.confirm(id) && (id !== 'xai' || isNativeProviderAuthBound('xai', { repair: false })),
  });
  const rejected = new Map<string, string>();
  const settled = <R>(read: (providerId: string) => R) => (providerId = 'xai'): R => {
    cache.settle(providerId);
    return read(providerId);
  };
  async function accessToken(providerId: string, attempts: number, options?: GrokAccessTokenOptions): Promise<string> {
    if (!cache.settle(providerId)) throw new Error('The stored xAI sign-in cannot be read');
    if (held()) {
      const token = service.peekGrokAccessToken(providerId);
      if (token && rejected.get(providerId) === token) throw heldCredentialError('xAI rejected this SuperGrok sign-in, and it is not renewed or signed out');
      if (token) rejected.delete(providerId);
      const exp = cache.current(providerId)?.expires_at;
      if (token && typeof exp === 'number' && Date.now() >= exp - GROK_REFRESH_MARGIN_SEC * 1000)
        throw heldCredentialError('the SuperGrok sign-in has expired, and it is not renewed');
    } else rejected.clear();
    const generation = service.getGrokOAuthCredentialGeneration(providerId);
    const token = await service.getGrokAccessToken(providerId, options);
    cache.settle(providerId);
    if (service.getGrokOAuthCredentialGeneration(providerId) === generation) return token;
    if (attempts <= 1) throw new Error('The xAI sign-in changed while its token was being read');
    return accessToken(providerId, attempts - 1, options);
  }
  return {
    ...service,
    hasGrokOAuthLogin: settled(service.hasGrokOAuthLogin),
    hasGrokOAuthLoginReadOnly: settled(service.hasGrokOAuthLoginReadOnly),
    hasGrokOAuthLoginUnbound: settled(() => service.hasGrokOAuthLoginUnbound()),
    getGrokOAuthCredentialGeneration: settled(service.getGrokOAuthCredentialGeneration),
    peekGrokAccessToken: settled(service.peekGrokAccessToken),
    grokAccountIdentity: settled(service.grokAccountIdentity),
    isGrokRenewalPending(providerId, accessToken) {
      cache.settle(providerId);
      return service.isGrokRenewalPending(providerId, accessToken);
    },
    resetGrokOAuthMemoryCache(providerId) {
      if (providerId) cache.drop(providerId);
      else cache.clear();
      service.resetGrokOAuthMemoryCache(providerId);
    },
    logoutGrok(providerId = 'xai', assertCurrent) {
      if (held()) throw heldCredentialError('the SuperGrok sign-in is not signed out');
      service.logoutGrok(providerId, assertCurrent);
    },
    async runGrokOAuthLogin(opts, providerId = 'xai') {
      const assertCurrent = () => {
        if (held()) throw heldCredentialError('the SuperGrok sign-in is not replaced');
        opts?.assertCurrent?.();
      };
      assertCurrent();
      cache.settleOrForget(providerId);
      return service.runGrokOAuthLogin({ ...opts, assertCurrent }, providerId);
    },
    getGrokAccessToken: (providerId = 'xai', options) => accessToken(providerId, 2, options),
    async recoverGrokAuthAfterRejection(rejectedAccessToken: string, providerId = 'xai') {
      if (!cache.settle(providerId)) return 'unchanged';
      if (!held()) { rejected.clear(); return service.recoverGrokAuthAfterRejection(rejectedAccessToken, providerId); }
      if (service.peekGrokAccessToken(providerId) !== rejectedAccessToken) return 'superseded';
      rejected.set(providerId, rejectedAccessToken);
      return 'unchanged';
    },
  };
}
