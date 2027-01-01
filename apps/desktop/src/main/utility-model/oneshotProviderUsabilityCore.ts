import { isOpenAiSubscriptionProvider, storedCustomProviderId, type AgentKind, type Provider } from '@cindy/model-providers';

export interface OneshotProviderUsabilityPorts {
  subscriptionPoolConnected(providerId: string): boolean | null;
  hasGrokOAuthLogin(providerId?: string): boolean;
  codexAccountAuthenticated(providerId: string): boolean;
  hasCindyAiGateway(): boolean;
  hasChatgptOneshotReadiness(): boolean;
  readCachedGenericOAuthAccessToken(providerId: string, oauth: Provider['auth']['oauth']): string | null | undefined;
  readCustomProviderKey(providerId: string, agentKind: AgentKind): string | null | undefined;
}

export function createOneshotProviderUsability(ports: OneshotProviderUsabilityPorts) {
  function hasOneshotProviderCredential(provider: Provider, agentKind: AgentKind): boolean {
    if (isOpenAiSubscriptionProvider(provider)) {
      const pool = ports.subscriptionPoolConnected(provider.id);
      if (pool !== null) return pool;
    }
    if (provider.source !== 'builtin') {
      if (provider.auth.native === 'claude') return false;
      if (provider.auth.native === 'xai') return ports.hasGrokOAuthLogin(provider.id);
      if (provider.auth.native === 'codex') return ports.codexAccountAuthenticated(provider.id);
    }
    if (provider.source === 'builtin') {
      switch (provider.id) {
        case 'xd':
          return ports.hasCindyAiGateway();
        case 'anthropic':
          return false;
        case 'openai':
          return ports.hasChatgptOneshotReadiness();
        case 'xai':
          return ports.hasGrokOAuthLogin();
        default:
          return false;
      }
    }
    const routing = provider.routing[agentKind];
    if (!routing || routing.headerOverrideState === 'unknown') return false;
    if (routing.authStrategy === 'none') return true;
    if (routing.authStrategy === 'oauth-token') {
      return ports.readCachedGenericOAuthAccessToken(storedCustomProviderId(provider.id), provider.auth?.oauth) != null;
    }
    if (routing.authStrategy === 'api-key-header') {
      if (ports.readCustomProviderKey(provider.id, agentKind)) return true;
      return Object.entries(routing.headerOverride ?? {}).some(([key, value]) => {
        const normalized = key.toLowerCase();
        return (
          (normalized === 'authorization' || normalized === 'x-api-key')
          && value.trim().length > 0
        );
      });
    }
    return false;
  }
  return { hasOneshotProviderCredential };
}
