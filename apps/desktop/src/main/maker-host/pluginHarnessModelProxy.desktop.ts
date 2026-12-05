/**
 * Desktop assembly for single-session host-routed plugin harness model proxies.
 *
 * Binds `pluginHarnessModelProxy.ts` to Desktop's live xAI OAuth account pool,
 * custom provider credential store, outbound fetch (proxy-aware), and owner scope guard.
 */

import { openDesktopEnterpriseModelRelay } from './enterpriseModelRelay.desktop.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses.js';
import { readCustomProviderHeaders, readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { getCustomProvider } from './custom-provider-store.js';
import { readGenericOAuthAccessToken } from './generic-oauth.desktop.js';
import { getGrokAccessToken, hasGrokOAuthLogin, recoverGrokAuthAfterRejection } from './grok-oauth-login.desktop.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import {
  createPluginHarnessModelProxyOpener,
  type PluginHarnessModelProxyHandle,
} from './pluginHarnessModelProxy.js';
import { isXaiSubscriptionProviderId } from './subscription-account-auth.js';
import { detectXaiBridgeAuthInvalidationReason } from './xai-bridge-auth-invalidation.js';

const log = desktopMakerLogger.child('plugin-harness-model-proxy');

const openDesktopProxy = createPluginHarnessModelProxyOpener({
  getHarness: (harnessKey) => getPluginHarnessRegistry().list().find((item) => item.key === harnessKey),
  getOwnerScope: activeOwnerScopeKey,
  isBoundaryPending: isAppSessionBoundaryPending,
  routeDeps: {
    isXaiSubscriptionProviderId,
    hasGrokOAuthLogin,
    getGrokAccessToken,
    invalidateXaiAuth: async ({ status, body, requestHeaders }, providerId) => {
      const reason = detectXaiBridgeAuthInvalidationReason(status, body);
      if (!reason) return;
      const auth = requestHeaders.authorization;
      const failedAccessToken = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined;
      if (!failedAccessToken) return;
      await recoverGrokAuthAfterRejection(failedAccessToken, providerId);
    },
    getCustomProvider,
    readCustomProviderKey: (providerId, agent) => readCustomProviderKey(providerId, agent) ?? undefined,
    readCustomProviderHeaders: (providerId, agent) => readCustomProviderHeaders(providerId, agent) ?? undefined,
    readGenericOAuthToken: async (providerId) => {
      const provider = await getCustomProvider(providerId);
      if (!provider || provider.auth?.method !== 'oauth' || !provider.auth.oauth) return undefined;
      return (await readGenericOAuthAccessToken(providerId, provider.auth.oauth)) ?? undefined;
    },
  },
  outboundFetch: (...args) => outboundFetch(...args),
  log,
});

export function openDesktopPluginHarnessModelProxy(
  harnessKey: string,
  route: { providerId: string; model?: string },
  sessionId?: string,
): Promise<PluginHarnessModelProxyHandle> {
  if (route.providerId.startsWith('byok-')) return openDesktopEnterpriseModelRelay(harnessKey, route, sessionId);
  return openDesktopProxy(harnessKey, route);
}
