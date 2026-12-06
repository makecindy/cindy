/**
 * The synchronous one-shot credential probe (oneshotProviderUsability.ts), shared with the Node
 * Host. The credential reads arrive as ports and are read when called.
 */
import { isOpenAiSubscriptionProvider, storedCustomProviderId, type AgentKind, type Provider } from '@cindy/model-providers';

export interface OneshotProviderUsabilityPorts {
  /** A subscription pool's connection state; null when the provider is not a pool with Codex models. */
  subscriptionPoolConnected(providerId: string): boolean | null;
  hasGrokOAuthLogin(providerId?: string): boolean;
  codexAccountAuthenticated(providerId: string): boolean;
  /** A Cindy AI key and gateway endpoint are both present. */
  hasCindyAiGateway(): boolean;
  hasChatgptOneshotReadiness(): boolean;
  readCachedGenericOAuthAccessToken(providerId: string, oauth: Provider['auth']['oauth']): string | null | undefined;
  readCustomProviderKey(providerId: string, agentKind: AgentKind): string | null | undefined;
}

export function createOneshotProviderUsability(ports: OneshotProviderUsabilityPorts) {
  /**
   * 该 (供应商, agent) 组合此刻是否有可用凭证。与执行侧(requestBuiltinProviderText /
   * 自定义供应商分支)的凭证判读逐一对应;内置只认执行侧可执行的四家。
   */
  function hasOneshotProviderCredential(provider: Provider, agentKind: AgentKind): boolean {
    if (isOpenAiSubscriptionProvider(provider)) {
      const pool = ports.subscriptionPoolConnected(provider.id);
      if (pool !== null) return pool;
    }
    // Claude 订阅只供内置 Claude Code CLI 用它自己的登录;快问快答等 Cindy 直连调用不可用。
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
    if (!routing) return false;
    if (routing.authStrategy === 'none') return true;
    if (routing.authStrategy === 'oauth-token') {
      return ports.readCachedGenericOAuthAccessToken(storedCustomProviderId(provider.id), provider.auth?.oauth) != null;
    }
    if (routing.authStrategy === 'api-key-header') {
      if (ports.readCustomProviderKey(provider.id, agentKind)) return true;
      // 旧版 header-only 配置(凭证直接写在 headerOverride;执行侧同样认)。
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
