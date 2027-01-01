import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { createLogger } from '../../logger.js';
import { setDiscoveredProviderMediaModels } from '../active-catalog.js';
import {
  getGrokAccessToken,
  getGrokOAuthCredentialGeneration,
  hasGrokOAuthLogin,
} from '../grok-oauth-login.desktop.js';
import { outboundFetch } from '../outbound-fetch.desktop.js';
import { invalidateXaiBridgeAuth } from '../xai-auth-invalidation-host.js';
import { createXaiMediaDiscovery } from './xaiMediaDiscoveryCore.js';

export * from './xaiMediaDiscoveryCore.js';

const log = createLogger('model-discovery:xai-media');
const discovery = createXaiMediaDiscovery({
  hasOAuthLogin: () => hasGrokOAuthLogin(),
  getAccessToken: () => getGrokAccessToken('xai', { trigger: 'background' }),
  getCredentialGeneration: () => getGrokOAuthCredentialGeneration(),
  getOwnerScopeKey: () => activeOwnerScopeKey(),
  isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
  fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
  applySnapshot: (snapshot) => setDiscoveredProviderMediaModels('xai', snapshot),
  onAuthRejected: (failure) => invalidateXaiBridgeAuth(failure),
  log,
});

export const refreshXaiMediaModels = (): Promise<boolean> => discovery.refresh();
export const clearXaiMediaModels = (): void => discovery.clear();
