/**
 * Desktop assembly for single-session host-routed plugin harness model proxies.
 *
 * Binds `pluginHarnessModelProxy.ts` to Desktop's live xAI OAuth account pool,
 * custom provider credential store, outbound fetch (proxy-aware), and owner scope guard.
 */

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses.js';
import { readCustomProviderHeaders, readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { getCustomProvider } from './custom-provider-store.js';
import { readGenericOAuthAccessToken } from './generic-oauth.desktop.js';
import { getGrokAccessToken, hasGrokOAuthLogin, recoverGrokAuthAfterRejection } from './grok-oauth-login.desktop.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import {
  openPluginHarnessModelProxy,
  resolveHostModelProxyRoute,
  type PluginHarnessModelProxyHandle,
} from './pluginHarnessModelProxy.js';
import { isXaiSubscriptionProviderId } from './subscription-account-auth.js';
import { detectXaiBridgeAuthInvalidationReason } from './xai-bridge-auth-invalidation.js';

const log = desktopMakerLogger.child('plugin-harness-model-proxy');

export async function openDesktopPluginHarnessModelProxy(
  harnessKey: string,
  route: { providerId: string; model?: string },
): Promise<PluginHarnessModelProxyHandle> {
  const harness = getPluginHarnessRegistry().list().find((item) => item.key === harnessKey);
  if (!harness?.hostModelRouting?.protocols.length) {
    throw new Error(`Task engine ${harness?.name ?? harnessKey} does not declare hostModelRouting`);
  }
  if (
    harness.hostModelRouting.providers?.length
    && !harness.hostModelRouting.providers.some((slug) =>
      route.providerId === slug || (slug === 'xai' && isXaiSubscriptionProviderId(route.providerId)))
  ) {
    throw new Error(`Task engine ${harness.name} does not support host provider ${route.providerId}`);
  }

  const ownerScope = activeOwnerScopeKey();
  const assertOwnerBoundary = (): void => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) {
      throw new Error('Cindy account boundary changed');
    }
  };
  assertOwnerBoundary();

  const resolved = await resolveHostModelProxyRoute(
    {
      hostProviderId: route.providerId,
      modelId: route.model ?? '',
      supportedProtocols: harness.hostModelRouting.protocols,
    },
    {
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
      assertOwnerBoundary,
    },
  );

  return openPluginHarnessModelProxy(resolved, {
    outboundFetch: (...args) => outboundFetch(...args),
    log,
  });
}
