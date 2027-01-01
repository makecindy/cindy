import type { ProviderOAuthTokenReadOptions } from './provider-route.js';

export function createXaiProviderTokenReader(ports: Pick<typeof import('./grok-oauth-login.desktop.js'), 'getGrokAccessToken' | 'recoverGrokAuthAfterRejection'>) {
const { getGrokAccessToken, recoverGrokAuthAfterRejection } = ports;
return async function readXaiProviderOAuthToken(
  options?: ProviderOAuthTokenReadOptions,
  providerId = 'xai',
): Promise<string | null> {
  if (!options?.forceRefresh) {
    return getGrokAccessToken(providerId, options?.userInitiated ? { trigger: 'user' } : undefined);
  }

  const staleToken = options.staleToken;
  if (!staleToken) return null;

  const outcome = await recoverGrokAuthAfterRejection(staleToken, providerId);
  if (outcome !== 'refreshed' && outcome !== 'superseded') return null;

  const token = await getGrokAccessToken(providerId);
  return token !== staleToken ? token : null;
};
}
