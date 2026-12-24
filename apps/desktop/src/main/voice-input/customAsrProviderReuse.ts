import type { AgentKind, Catalog, Provider } from '@cindy/model-providers';

import {
  isLoopbackCustomAsrUrl,
  resolveVoiceInputCustomAsrTranscriptionUrl,
  validateVoiceInputCustomAsrHttpUrl,
  type VoiceInputCustomAsrConfig,
} from '../../shared/voiceInputCustomAsr.js';

const OPENAI_COMPATIBLE_WIRE_PROTOCOLS = new Set(['openai-chat', 'openai-responses']);
const RUNTIME_PREFERENCE: readonly AgentKind[] = ['codex', 'pi', 'claude-code'];

export type CustomAsrReusableProviderSummary = {
  id: string;
  name: string;
  baseUrl: string;
  authMethod: 'apiKey' | 'none';
  credentialConfigured: boolean;
  supported: boolean;
  unsupportedReason?: 'missing-credential' | 'invalid-url' | 'disabled';
};

export type ResolvedCustomAsrHttpConnection =
  | {
      ok: true;
      source: 'standalone' | 'provider';
      providerId?: string;
      endpointUrl: string;
      apiKey: string | null;
      allowUnauthenticated: boolean;
    }
  | {
      ok: false;
      failureReason:
        | 'custom-asr-config-missing'
        | 'custom-asr-key-missing'
        | 'custom-asr-provider-unavailable';
      error: string;
    };

export type ReadCustomProviderKeyFn = (providerId: string, agent: AgentKind) => string | null;

function isEligibleUserProvider(provider: Provider): boolean {
  if (provider.id === 'xd') return false;
  if (provider.source !== 'user') return false;
  if (provider.auth.native) return false;
  return provider.auth.method === 'apiKey' || provider.auth.method === 'none';
}

function selectOpenAiCompatibleRoute(
  provider: Provider,
): { agent: AgentKind; baseUrl: string; authStrategy: string; disabled: boolean } | null {
  let fallback: { agent: AgentKind; baseUrl: string; authStrategy: string; disabled: boolean } | null = null;
  for (const agent of RUNTIME_PREFERENCE) {
    const route = provider.routing[agent];
    if (!route || !route.wireProtocol || !OPENAI_COMPATIBLE_WIRE_PROTOCOLS.has(route.wireProtocol)) {
      continue;
    }
    const candidate = {
      agent,
      baseUrl: route.upstream.trim().replace(/\/+$/, ''),
      authStrategy: route.authStrategy,
      disabled: Boolean(route.disabled),
    };
    if (!candidate.disabled && validateVoiceInputCustomAsrHttpUrl(candidate.baseUrl) === null) {
      return candidate;
    }
    if (!fallback) fallback = candidate;
  }
  return fallback;
}

export function listReusableCustomAsrProviders(
  catalog: Catalog,
  readKey: ReadCustomProviderKeyFn,
): CustomAsrReusableProviderSummary[] {
  const results: CustomAsrReusableProviderSummary[] = [];
  for (const provider of catalog.providers) {
    if (!isEligibleUserProvider(provider)) continue;
    const route = selectOpenAiCompatibleRoute(provider);
    if (!route) continue;
    const authMethod = provider.auth.method as 'apiKey' | 'none';
    const urlError = validateVoiceInputCustomAsrHttpUrl(route.baseUrl);
    if (route.disabled) {
      results.push({
        id: provider.id,
        name: provider.name,
        baseUrl: route.baseUrl,
        authMethod,
        credentialConfigured: false,
        supported: false,
        unsupportedReason: 'disabled',
      });
      continue;
    }
    if (urlError) {
      results.push({
        id: provider.id,
        name: provider.name,
        baseUrl: route.baseUrl,
        authMethod,
        credentialConfigured: false,
        supported: false,
        unsupportedReason: 'invalid-url',
      });
      continue;
    }
    if (authMethod === 'none') {
      const allowed = route.authStrategy === 'none' && isLoopbackCustomAsrUrl(route.baseUrl);
      results.push({
        id: provider.id,
        name: provider.name,
        baseUrl: route.baseUrl,
        authMethod,
        credentialConfigured: allowed,
        supported: allowed,
        ...(allowed ? {} : { unsupportedReason: 'invalid-url' as const }),
      });
      continue;
    }
    const credentialConfigured = route.authStrategy === 'api-key-header'
      && Boolean(readKey(provider.id, route.agent)?.trim());
    results.push({
      id: provider.id,
      name: provider.name,
      baseUrl: route.baseUrl,
      authMethod,
      credentialConfigured,
      supported: true,
      ...(credentialConfigured ? {} : { unsupportedReason: 'missing-credential' as const }),
    });
  }
  return results;
}

export function resolveCustomAsrHttpConnection(
  config: VoiceInputCustomAsrConfig | undefined,
  catalog: Catalog,
  readKey: ReadCustomProviderKeyFn,
  readStandaloneKey: () => string | null,
): ResolvedCustomAsrHttpConnection {
  if (!config || config.protocol !== 'openai-http-batch') {
    return {
      ok: false,
      failureReason: 'custom-asr-config-missing',
      error: 'Complete and save the custom HTTP batch ASR settings before starting voice input.',
    };
  }

  if (config.providerId) {
    const provider = catalog.providers.find((entry) => entry.id === config.providerId);
    if (!provider) {
      return {
        ok: false,
        failureReason: 'custom-asr-provider-unavailable',
        error: 'The selected model provider is no longer configured.',
      };
    }
    if (!isEligibleUserProvider(provider)) {
      return {
        ok: false,
        failureReason: 'custom-asr-provider-unavailable',
        error: 'The selected model provider cannot be reused for custom HTTP batch transcription.',
      };
    }
    const route = selectOpenAiCompatibleRoute(provider);
    if (!route || route.disabled) {
      return {
        ok: false,
        failureReason: 'custom-asr-provider-unavailable',
        error: 'The selected model provider does not support OpenAI-compatible HTTP batch transcription.',
      };
    }
    const urlError = validateVoiceInputCustomAsrHttpUrl(route.baseUrl);
    if (urlError) {
      return {
        ok: false,
        failureReason: 'custom-asr-provider-unavailable',
        error: 'The selected model provider endpoint is not valid for HTTP batch transcription.',
      };
    }
    const endpointUrl = resolveVoiceInputCustomAsrTranscriptionUrl(route.baseUrl);
    if (provider.auth.method === 'none') {
      if (route.authStrategy !== 'none' || !isLoopbackCustomAsrUrl(route.baseUrl)) {
        return {
          ok: false,
          failureReason: 'custom-asr-provider-unavailable',
          error: 'Unauthenticated model provider reuse is only allowed for local loopback endpoints.',
        };
      }
      return {
        ok: true,
        source: 'provider',
        providerId: provider.id,
        endpointUrl,
        apiKey: null,
        allowUnauthenticated: true,
      };
    }
    if (route.authStrategy !== 'api-key-header') {
      return {
        ok: false,
        failureReason: 'custom-asr-provider-unavailable',
        error: 'The selected model provider uses an unsupported authentication mode for HTTP batch transcription.',
      };
    }
    const apiKey = readKey(provider.id, route.agent)?.trim() || null;
    if (!apiKey) {
      return {
        ok: false,
        failureReason: 'custom-asr-key-missing',
        error: 'API key is required for the selected model provider.',
      };
    }
    return {
      ok: true,
      source: 'provider',
      providerId: provider.id,
      endpointUrl,
      apiKey,
      allowUnauthenticated: false,
    };
  }

  const urlError = validateVoiceInputCustomAsrHttpUrl(config.websocketUrl);
  if (urlError) {
    return {
      ok: false,
      failureReason: 'custom-asr-config-missing',
      error: urlError,
    };
  }
  const apiKey = readStandaloneKey()?.trim() || null;
  if (!apiKey) {
    return {
      ok: false,
      failureReason: 'custom-asr-key-missing',
      error: 'API key is required for custom HTTP batch ASR.',
    };
  }
  return {
    ok: true,
    source: 'standalone',
    endpointUrl: resolveVoiceInputCustomAsrTranscriptionUrl(config.websocketUrl),
    apiKey,
    allowUnauthenticated: false,
  };
}
