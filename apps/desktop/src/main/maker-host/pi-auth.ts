import type { AuthAdapter, AuthAdapterOptions, AuthState } from '@cindy/maker-core';
import { storedCustomProviderId } from '@cindy/model-providers';
import { getActiveCatalog } from './active-catalog.js';
import { mergeByokNativeConfigs } from '../model-access/byokProvider.js';
import { createLogger } from '../logger.js';
const log = createLogger('pi-auth');
const PI_API_KEY_ENV = 'CINDY_PI_API_KEY';
const PI_PROVIDER_AUTH_PLACEHOLDER_KEY = 'cindy-pi-provider-auth-placeholder';
const PI_OAUTH_SUBSCRIPTION_PROVIDERS = new Set(['openai']);
export function createPiAuthAdapter(ports: {
subscriptionAccountKind: typeof import('./subscription-account-auth.js').subscriptionAccountKind;
subscriptionAccountState: typeof import('./subscription-account-auth.js').subscriptionAccountState;
isOpenAiSubscriptionProviderId: typeof import('./codex-account-auth.desktop.js').isOpenAiSubscriptionProviderId;
desktopCodexAuthAdapter: Pick<AuthAdapter, "getState">;
hasGrokOAuthLogin: typeof import('./grok-oauth-login.desktop.js').hasGrokOAuthLogin;
listCustomProvidersWithSecureHeaders: typeof import('./custom-provider-header-secrets.js').listCustomProvidersWithSecureHeaders;
readCustomProviderKey: typeof import('../secrets/providerSecretStore.js').readCustomProviderKey;
readCachedGenericOAuthAccessToken: typeof import('./generic-oauth.desktop.js').readCachedGenericOAuthAccessToken;
readClaudeApiKey: typeof import('./auth-adapters.js').readClaudeApiKey;
}): AuthAdapter {
const { subscriptionAccountKind, subscriptionAccountState, isOpenAiSubscriptionProviderId, desktopCodexAuthAdapter, hasGrokOAuthLogin, listCustomProvidersWithSecureHeaders, readCustomProviderKey, readCachedGenericOAuthAccessToken, readClaudeApiKey } = ports;
class DesktopPiAuthAdapter implements AuthAdapter {
  async getState(options?: AuthAdapterOptions): Promise<AuthState> {
    const providerId = options?.providerId?.trim() || null;
    if (options?.nativeSubscriptionAccount && providerId && isOpenAiSubscriptionProviderId(providerId))
      return options.nativeSubscriptionAccount.readState();
    if (providerId && subscriptionAccountKind(providerId)) return subscriptionAccountState(providerId);
    if (providerId === 'anthropic') {
      return { authenticated: false, errorReason: 'anthropic_oauth_unavailable' };
    }
    if (providerId && isOpenAiSubscriptionProviderId(providerId)) {
      const poolOnly = providerId !== 'openai' && getActiveCatalog().providers.some(
        (provider) => provider.id === providerId && provider.auth?.method === 'oauth' && provider.subscriptionPool === 'openai',
      );
      if (poolOnly) {
        return { authenticated: false, errorReason: 'openai_oauth_unavailable' };
      }
      return desktopCodexAuthAdapter.getState({ credentialMode: 'oauth-bearer', providerId });
    }
    if (providerId === 'xai') {
      return hasGrokOAuthLogin()
        ? { authenticated: true, identity: 'SuperGrok', authSource: 'oauth' }
        : { authenticated: false, errorReason: 'xai_oauth_unavailable' };
    }
    if (providerId) {
      const storageProviderId = storedCustomProviderId(providerId);
      try {
        const custom = mergeByokNativeConfigs(
          await listCustomProvidersWithSecureHeaders(),
          getActiveCatalog().providers,
        ).find(
          (provider) => provider.id === storageProviderId && provider.runtimes.pi,
        );
        if (custom) {
          if (custom.runtimes.pi?.headersState === 'unknown') {
            return { authenticated: false, errorReason: 'pi_native_headers_unreadable' };
          }
          const method = custom.auth?.method ?? 'apiKey';
          if (method === 'none') {
            return { authenticated: true, identity: custom.name, authSource: 'api-key' };
          }
          if (method === 'apiKey') {
            const hasHeaderCredential = Object.keys(custom.runtimes.pi?.headers ?? {}).length > 0;
            return readCustomProviderKey(storageProviderId, 'pi') || hasHeaderCredential
              ? { authenticated: true, identity: custom.name, authSource: 'api-key' }
              : { authenticated: false, errorReason: 'pi_native_api_key_unavailable' };
          }
          if (method === 'oauth' && custom.auth?.method === 'oauth' && custom.auth.oauth) {
            return readCachedGenericOAuthAccessToken(storageProviderId, custom.auth.oauth)
              ? { authenticated: true, identity: custom.name, authSource: 'oauth' }
              : { authenticated: false, errorReason: 'pi_native_oauth_unavailable' };
          }
          return { authenticated: false, errorReason: 'pi_native_oauth_unsupported' };
        }
      } catch (err) {
        log.warn('pi auth: custom provider lookup failed', {
          providerId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const key = readClaudeApiKey();
    if (!key) {
      return { authenticated: false, errorReason: 'cindy_gateway_key_unavailable' };
    }
    return { authenticated: true, identity: 'Cindy AI', authSource: 'api-key' };
  }

  async triggerLogin(): Promise<AuthState> {
    return this.getState();
  }

  async logout(): Promise<void> {
  }

  async getAuthEnv(options?: AuthAdapterOptions): Promise<Record<string, string>> {
    options?.nativeSubscriptionAccount?.assertCurrent();
    if (options?.providerId && (PI_OAUTH_SUBSCRIPTION_PROVIDERS.has(options.providerId)
      || isOpenAiSubscriptionProviderId(options.providerId))) {
      return { [PI_API_KEY_ENV]: PI_PROVIDER_AUTH_PLACEHOLDER_KEY };
    }
    const key = readClaudeApiKey();
    return { [PI_API_KEY_ENV]: key ?? PI_PROVIDER_AUTH_PLACEHOLDER_KEY };
  }
}

return new DesktopPiAuthAdapter();
}
