import { codexAccountState } from '../maker-host/codex-account-auth.desktop.js';
import { hasConnectedSubscriptionPool, readSubscriptionPoolCodexModels } from '../subscription-accounts/runtime.js';
/**
 * oneshotProviderUsability.ts — 快问快答钉档的「已配置凭证」同步探测。
 *
 * 钉档清单只应列出**当下真能跑**的 (供应商 × agent):用户没配 key / 没登录的
 * 供应商,钉上只会在执行期 fail-closed(NO_CANDIDATE)——给一个选了就没用的
 * 选项是清单的失职。这里全部走同步缓存态(读 handler 是 sendSync,
 * 不能 async);它是展示层过滤,不是安全边界——执行侧仍逐候选现查现验。
 * The probe lives in oneshotProviderUsabilityCore.ts (shared with the Node Host).
 */
import type { AgentKind, Provider } from '@cindy/model-providers';

import { readClaudeApiKey } from '../maker-host/auth-adapters.js';
import { hasChatgptOneshotReadiness } from '../maker-host/codex-oauth-readiness.js';
import { readCachedGenericOAuthAccessToken } from '../maker-host/generic-oauth.desktop.js';
import { hasGrokOAuthLogin } from '../maker-host/grok-oauth-login.desktop.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { createOneshotProviderUsability } from './oneshotProviderUsabilityCore.js';

const desktopProbe = createOneshotProviderUsability({
  subscriptionPoolConnected: (providerId) =>
    readSubscriptionPoolCodexModels(providerId) !== null ? hasConnectedSubscriptionPool(providerId) : null,
  hasGrokOAuthLogin: (...args) => hasGrokOAuthLogin(...args),
  codexAccountAuthenticated: (providerId) => codexAccountState(providerId).authenticated,
  hasCindyAiGateway: () => Boolean(readClaudeApiKey()) && effectiveXdGatewayBaseUrl().trim().length > 0,
  hasChatgptOneshotReadiness: () => hasChatgptOneshotReadiness(),
  readCachedGenericOAuthAccessToken: (...args) => readCachedGenericOAuthAccessToken(...args),
  readCustomProviderKey: (...args) => readCustomProviderKey(...args),
});

/**
 * 该 (供应商, agent) 组合此刻是否有可用凭证。与执行侧(requestBuiltinProviderText /
 * 自定义供应商分支)的凭证判读逐一对应;内置只认执行侧可执行的四家。
 */
export function hasOneshotProviderCredential(provider: Provider, agentKind: AgentKind): boolean {
  return desktopProbe.hasOneshotProviderCredential(provider, agentKind);
}
