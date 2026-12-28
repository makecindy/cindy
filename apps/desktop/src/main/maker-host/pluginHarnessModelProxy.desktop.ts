import { openDesktopByokModelRelay } from './byokModelRelay.desktop.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { reportCindyGatewayKeyRejected } from '../model-access/gatewayKeyRejection.js';
import { readClaudeApiKey } from './auth-adapters.js';
import { getPluginHarnessRegistry } from '../cindy-brain/pluginHarnesses.js';
import { ensurePluginEngineAccountDir, pluginEngineManagedModelProfileDir } from '../plugin-engine-accounts/paths.js';
import { readCustomProviderHeaders, readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { getCustomProvider } from './custom-provider-store.js';
import { readGenericOAuthAccessToken } from './generic-oauth.desktop.js';
import { getGrokAccessToken, hasGrokOAuthLogin, recoverGrokAuthAfterRejection } from './grok-oauth-login.desktop.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import { prepareManagedModelRequest } from './runtime-model-request-policy.js';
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
    canUseCindyGateway: () => getAppCapabilities().canUseCindyGateway,
    getCindyGatewayEndpoint: () => effectiveXdGatewayBaseUrl(),
    readCindyGatewayKey: () => readClaudeApiKey(),
    reportCindyGatewayKeyRejected: (key) => reportCindyGatewayKeyRejected(key),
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
  prepareModelRequest: (...args) => prepareManagedModelRequest(...args),
  log,
});

export async function openDesktopPluginHarnessModelProxy(
  harnessKey: string,
  route: NonNullable<import('@cindy/maker-core').AcpEndpointConnectOptions['hostModelRoute']>,
  sessionId?: string,
): Promise<PluginHarnessModelProxyHandle> {
  if (route.providerId.startsWith('byok-')) return openDesktopByokModelRelay(harnessKey, route, sessionId);
  const ownerScope = activeOwnerScopeKey();
  const proxy = await openDesktopProxy(harnessKey, route, sessionId);
  if (proxy.protocol !== 'google-generative-ai') return proxy;
  try {
    const assertCurrentOwner = () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) {
        throw new Error('Cindy account boundary changed');
      }
    };
    assertCurrentOwner();
    const harness = getPluginHarnessRegistry().list().find(item => item.key === harnessKey);
    if (!harness) throw new Error('Task engine is no longer available');
    const profileDir = pluginEngineManagedModelProfileDir(harness.ghostId, harness.harnessId);
    await ensurePluginEngineAccountDir(profileDir);
    assertCurrentOwner();
    return { ...proxy, profileDir };
  } catch (error) {
    await proxy.close();
    throw error;
  }
}
