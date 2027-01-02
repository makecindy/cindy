import { codexAccountState } from '../maker-host/codex-account-auth.desktop.js';
import { hasConnectedSubscriptionPool, readSubscriptionPoolCodexModels } from '../subscription-accounts/runtime.js';
import type { AgentKind, Provider } from '@cindy/model-providers';

import { readClaudeApiKey } from '../maker-host/auth-adapters.js';
import { hasChatgptOneshotReadiness } from '../maker-host/codex-oauth-readiness.js';
import { readCachedGenericOAuthAccessToken } from '../maker-host/generic-oauth.desktop.js';
import { hasGrokOAuthLogin } from '../maker-host/grok-oauth-login.desktop.js';
import { effectiveXdGatewayBaseUrl } from '../model-access/effectiveEndpoint.js';
import { readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { createOneshotProviderUsability } from './oneshotProviderUsabilityCore.js';

const createDesktopProbe = (retainUnreachable: boolean) => createOneshotProviderUsability({
  subscriptionPoolConnected: (providerId) =>
    readSubscriptionPoolCodexModels(providerId) !== null ? hasConnectedSubscriptionPool(providerId, { retainUnreachable }) : null,
  hasGrokOAuthLogin: (...args) => hasGrokOAuthLogin(...args),
  codexAccountAuthenticated: (providerId) => codexAccountState(providerId).authenticated,
  hasCindyAiGateway: () => Boolean(readClaudeApiKey()) && effectiveXdGatewayBaseUrl().trim().length > 0,
  hasChatgptOneshotReadiness: () => hasChatgptOneshotReadiness(),
  readCachedGenericOAuthAccessToken: (...args) => readCachedGenericOAuthAccessToken(...args),
  readCustomProviderKey: (...args) => readCustomProviderKey(...args),
});

const desktopProbe = createDesktopProbe(false);
const auxiliaryRoutingProbe = createDesktopProbe(true);

export function hasAuxiliaryRoutingCredential(provider: Provider, agentKind: AgentKind): boolean {
  return auxiliaryRoutingProbe.hasOneshotProviderCredential(provider, agentKind);
}

export function hasOneshotProviderCredential(provider: Provider, agentKind: AgentKind): boolean {
  return desktopProbe.hasOneshotProviderCredential(provider, agentKind);
}
