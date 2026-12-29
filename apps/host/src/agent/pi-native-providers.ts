import path from 'node:path';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../desktop/src/shared/localModelRuntime.js';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../desktop/src/shared/llamaCpp.js';
import {
  createPiNativeProviderResolver,
  createPiSubscriptionConnectionReader,
  readPiBundledModels,
  type PiNativeProviderPorts,
} from '../../../desktop/src/main/maker-host/piNativeProvidersCore.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { shouldSuppressLocalCodexAuth } from '../../../desktop/src/main/maker-host/codex-auth-invalidation.js';
import { hasCodexOAuthLoginUnbound } from './codex-system-login.js';
import { createLogger } from '../../../desktop/src/main/logger.js';

const log = createLogger('host-pi-native-providers');

export type HostManagedModelPreflight = ((input: {
  providerId: string; remoteHostId: string | null; signal?: AbortSignal;
}) => Promise<void>) & { ollama?: HostManagedModelPreflight };

export async function hostManagedLocalModelNotReady(input: Parameters<HostManagedModelPreflight>[0],
  llamaCpp?: HostManagedModelPreflight): Promise<void> {
  if (input.remoteHostId) return;
  if (input.providerId === MANAGED_LLAMACPP_PROVIDER_ID) {
    if (llamaCpp) return llamaCpp(input);
    throw new Error('[LOCAL_LLAMACPP_NOT_READY] Reconnect llama.cpp in Settings → Model Providers.');
  }
  if (input.providerId !== MANAGED_OLLAMA_PROVIDER_ID) return;
  if (llamaCpp?.ollama) return llamaCpp.ollama(input);
  throw new Error(
    '[LOCAL_OLLAMA_NOT_READY] Local model service is not ready (absent). Open Settings → Model Providers → Ollama.',
  );
}

export function createHostPiNativeProviders(options: {
  userDataDir: string;
  piBinaryPath: string | null;
  getCatalog: PiNativeProviderPorts['getCatalog'];
  endpoint: () => string;
  isRequestDeltaEnabled: () => boolean;
  claudeProxy: { isReady(): boolean; ready?(): Promise<void> } | null | undefined;
  providerConfig: {
    list: PiNativeProviderPorts['listCustomProvidersWithSecureHeaders'];
    readKey: PiNativeProviderPorts['readCustomProviderKey'];
    grok: { hasGrokOAuthLogin(providerId?: string): boolean };
    codexAccounts: {
      isOpenAiSubscriptionProviderId(providerId?: string | null): boolean;
      codexAccountState(providerId: string): { authenticated: boolean };
    };
  };
  llamaCppPreflight?: HostManagedModelPreflight;
  ensureSharedGlobalSkills?: () => Promise<void>;
}) {
  const config = options.providerConfig;
  const resolver = createPiNativeProviderResolver({
    getCatalog: () => options.getCatalog(),
    getClaudeEndpoint: () => options.endpoint(),
    isRequestDeltaEnabled: () => options.isRequestDeltaEnabled(),
    isAnthropicCompatProxyHandleReady: () => options.claudeProxy?.isReady() ?? false,
    ensureAnthropicCompatProxyReady: () => options.claudeProxy?.ready?.() ?? Promise.resolve(),
    resolvePiBinaryPath: () => options.piBinaryPath,
    isOpenAiSubscriptionProviderId: id => config.codexAccounts.isOpenAiSubscriptionProviderId(id),
    hasGrokOAuthLogin: id => config.grok.hasGrokOAuthLogin(id),
    listCustomProvidersWithSecureHeaders: () => config.list(),
    readCustomProviderKey: (...args) => config.readKey(...args),
    ensureSharedGlobalSkills: () => options.ensureSharedGlobalSkills?.() ?? Promise.resolve(),
    ensureManagedOllamaReadyForSession: input => hostManagedLocalModelNotReady(input, options.llamaCppPreflight),
    readPiBundledModels: (...args) => readPiBundledModels(...args),
    getUserDataDir: () => options.userDataDir,
  });
  const subscriptionSourceConnected = createPiSubscriptionConnectionReader({
    getActiveCatalog: () => getActiveCatalog(),
    hasGrokOAuthLogin: id => config.grok.hasGrokOAuthLogin(id),
    codexAccountState: id => config.codexAccounts.codexAccountState(id),
    hasCodexOAuthLoginReadOnly: () => hasHostCodexHomeLogin(path.join(options.userDataDir, 'codex-home')),
    onReadFailure: (providerId, error) => log.warn(
      'pi: subscription connection read failed; keeping the source listed',
      { providerId, message: error instanceof Error ? error.message : String(error) },
    ),
  });
  return { ...resolver, subscriptionSourceConnected };
}

function hasHostCodexHomeLogin(codexHome: string): boolean {
  if (!isNativeProviderAuthBound('openai')) return false;
  if (shouldSuppressLocalCodexAuth(codexHome, path.join(codexHome, 'auth.json'))) return false;
  return hasCodexOAuthLoginUnbound(codexHome);
}
