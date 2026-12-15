import { resolveAgentCredentialMode } from '@cindy/maker-core';
import {
  matchesHostModelProviderAllowlist,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
} from '../../shared/pluginEngines.js';
import { isAnthropicWireModel } from './claude-gateway-config.js';

export function claudeModelRequestBodyReachable(
  route: { providerId: string | null; model: string },
  deps: { readClaudeApiKey(): string | null | undefined; hasClaudeNativeLogin(): boolean },
): boolean {
  const mode = resolveAgentCredentialMode({ agentKind: 'claude-code', providerId: route.providerId, model: route.model });
  if (mode === 'oauth-bearer') return false;
  return Boolean(mode || route.providerId || deps.readClaudeApiKey() || !deps.hasClaudeNativeLogin()
    || (route.model && !isAnthropicWireModel(route.model)));
}

export function managedModelRequestBodyReachable(
  providerId: string | null,
  deps: {
    readHostModelRouting(harnessKey: string): { protocols: readonly string[]; providers?: readonly string[] } | undefined;
    isXaiSubscriptionProviderId(providerId: string): boolean;
  },
): boolean {
  const provider = pluginEngineHostProviderIdFromProviderId(providerId);
  const key = pluginEngineKeyFromProviderId(providerId);
  if (!provider || !key || provider.startsWith('byok-')) return false;
  const routing = deps.readHostModelRouting(key);
  return !!routing?.protocols.length && matchesHostModelProviderAllowlist(
    routing.providers, provider, { xai: () => deps.isXaiSubscriptionProviderId(provider) },
  );
}
