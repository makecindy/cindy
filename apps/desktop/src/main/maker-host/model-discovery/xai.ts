import { parseXaiAccountModels } from './xai-models.js';
export { parseXaiAccountModels } from './xai-models.js';

import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../appSessionState.js';
import { createLogger } from '../../logger.js';
import { setXaiDiscoveredModels } from '../active-catalog.js';
import { getGrokAccessToken, hasGrokOAuthLogin, peekGrokAccessToken } from '../grok-oauth-login.desktop.js';
import { outboundFetch } from '../outbound-fetch.desktop.js';
import { invalidateXaiBridgeAuth } from '../xai-auth-invalidation-host.js';
import { getNativeProviderAuthSource } from '../nativeProviderAuthBinding.js';
import {
  XAI_ACCOUNT_USER_URL,
  XAI_ACCOUNT_MODELS_URL,
  XAI_GROK_CLIENT_VERSION,
  buildXaiCliProxyHeaders,
} from './xaiHeaders.js';
import * as core from './xaiDiscoveryCore.js';
import type { XaiModelDiscoveryDeps } from './xaiDiscoveryCore.js';

export type { XaiModelDiscoveryDeps } from './xaiDiscoveryCore.js';
export { waitForXaiDiscoveryIdleForTest, resetXaiDiscoveryForTest } from './xaiDiscoveryCore.js';

export {
  XAI_ACCOUNT_USER_URL,
  XAI_ACCOUNT_MODELS_URL,
  XAI_GROK_CLIENT_VERSION,
  buildXaiCliProxyHeaders,
};

const DEFAULT_DEPS: XaiModelDiscoveryDeps = {
  fetchImpl: outboundFetch,
  getAccessToken: () => getGrokAccessToken('xai', { trigger: 'background' }),
  peekAccessToken: peekGrokAccessToken,
  hasLogin: hasGrokOAuthLogin,
  getConnectionSource: () =>
    getNativeProviderAuthSource('xai') === 'explicit-provider-oauth'
      ? 'explicit-provider-oauth'
      : null,
  getScopeKey: activeOwnerScopeKey,
  cacheFilePath: () => ownerScopedUserDataPath('model-discovery', 'xai-models.json'),
  applySnapshot: setXaiDiscoveredModels,
  invalidateAuth: invalidateXaiBridgeAuth,
  log: createLogger('model-discovery:xai'),
};

export const loadXaiModelsFromDiskCache = (injected: Partial<XaiModelDiscoveryDeps> = {}): Promise<boolean> =>
  core.loadXaiModelsFromDiskCache({ ...DEFAULT_DEPS, ...injected });

export const refreshXaiModelsFromHttp = (injected: Partial<XaiModelDiscoveryDeps> = {}): Promise<boolean> =>
  core.refreshXaiModelsFromHttp({ ...DEFAULT_DEPS, ...injected });

export const discardXaiModelsDiskCache = (injected: Partial<XaiModelDiscoveryDeps> = {}): Promise<void> =>
  core.discardXaiModelsDiskCache({ ...DEFAULT_DEPS, ...injected });

export function clearXaiDiscoveredModels(): void {
  setXaiDiscoveredModels(null);
}
