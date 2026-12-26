import { defaultWireProtocol, type AgentKind, type Catalog, type Provider } from '@cindy/model-providers';

import {
  isLoopbackCustomAsrUrl,
  resolveVoiceInputCustomAsrTranscriptionUrl,
  validateVoiceInputCustomAsrHttpUrl,
  type VoiceInputCustomAsrConfig,
} from '../../shared/voiceInputCustomAsr.js';

export const STANDALONE_ASR_GATEWAY_ERROR =
  'Custom HTTP batch ASR cannot use the built-in gateway. Configure a separate transcription endpoint.';

export function isStandaloneAsrGatewayEndpoint(endpointUrl: string, gatewayUrl: string): boolean {
  const gateway = URL.parse(gatewayUrl.trim());
  if (!gateway) return false;
  const endpoint = new URL(endpointUrl);
  return endpoint.protocol === gateway.protocol
    && endpoint.hostname.replace(/\.$/, '') === gateway.hostname.replace(/\.$/, '')
    && endpoint.port === gateway.port;
}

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
      gatewayConflict?: true;
    };

export type ReadCustomProviderKeyFn = (providerId: string, agent: AgentKind) => string | null;

function isEligibleUserProvider(provider: Provider): boolean {
  if (provider.id === 'xd') return false;
  if (provider.source !== 'user') return false;
  if (provider.auth.native) return false;
  return provider.auth.method === 'apiKey' || provider.auth.method === 'none';
}

type ReusableRoute = {
  baseUrl: string;
} & (
  | { status: 'ready'; apiKey: string | null }
  | { status: 'disabled' | 'invalid-url' | 'unsupported-auth' | 'missing-credential' }
);

function selectOpenAiCompatibleRoute(
  provider: Provider,
  readKey: ReadCustomProviderKeyFn,
): ReusableRoute | null {
  let unavailable: ReusableRoute | null = null;
  let missingCredential: ReusableRoute | null = null;
  for (const agent of RUNTIME_PREFERENCE) {
    const route = provider.routing[agent];
    if (!route || !OPENAI_COMPATIBLE_WIRE_PROTOCOLS.has(route.wireProtocol ?? defaultWireProtocol(agent))) {
      continue;
    }
    const baseUrl = route.upstream.trim().replace(/\/+$/, '');
    if (route.disabled) {
      unavailable ??= { baseUrl, status: 'disabled' };
      continue;
    }
    if (validateVoiceInputCustomAsrHttpUrl(baseUrl)
      || (provider.auth.method === 'none' && !isLoopbackCustomAsrUrl(baseUrl))) {
      unavailable ??= { baseUrl, status: 'invalid-url' };
      continue;
    }
    if (provider.auth.method === 'none' && route.authStrategy === 'none') {
      return { baseUrl, status: 'ready', apiKey: null };
    }
    if (provider.auth.method !== 'apiKey' || route.authStrategy !== 'api-key-header') {
      unavailable ??= { baseUrl, status: 'unsupported-auth' };
      continue;
    }
    const apiKey = readKey(provider.id, agent)?.trim();
    if (apiKey) return { baseUrl, status: 'ready', apiKey };
    missingCredential ??= { baseUrl, status: 'missing-credential' };
  }
  return missingCredential ?? unavailable;
}

export function listReusableCustomAsrProviders(
  catalog: Catalog,
  readKey: ReadCustomProviderKeyFn,
): CustomAsrReusableProviderSummary[] {
  const results: CustomAsrReusableProviderSummary[] = [];
  for (const provider of catalog.providers) {
    if (!isEligibleUserProvider(provider)) continue;
    const route = selectOpenAiCompatibleRoute(provider, readKey);
    if (!route) continue;
    results.push({
      id: provider.id,
      name: provider.name,
      baseUrl: route.baseUrl,
      authMethod: provider.auth.method as 'apiKey' | 'none',
      credentialConfigured: route.status === 'ready',
      supported: route.status === 'ready' || route.status === 'missing-credential',
      ...(route.status !== 'ready' && route.status !== 'unsupported-auth'
        ? { unsupportedReason: route.status }
        : {}),
    });
  }
  return results;
}

export function resolveCustomAsrHttpConnection(
  config: VoiceInputCustomAsrConfig | undefined,
  catalog: Catalog,
  readKey: ReadCustomProviderKeyFn,
  readStandaloneKey: () => string | null,
  gatewayUrl = '',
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
    const route = selectOpenAiCompatibleRoute(provider, readKey);
    if (!route || route.status === 'disabled') {
      return {
        ok: false,
        failureReason: 'custom-asr-provider-unavailable',
        error: 'The selected model provider does not support OpenAI-compatible HTTP batch transcription.',
      };
    }
    if (route.status === 'missing-credential') {
      return {
        ok: false,
        failureReason: 'custom-asr-key-missing',
        error: 'API key is required for the selected model provider.',
      };
    }
    if (route.status !== 'ready') {
      return {
        ok: false,
        failureReason: 'custom-asr-provider-unavailable',
        error: route.status === 'invalid-url'
          ? 'The selected model provider endpoint is not valid for HTTP batch transcription.'
          : 'The selected model provider uses an unsupported authentication mode for HTTP batch transcription.',
      };
    }
    return {
      ok: true,
      source: 'provider',
      providerId: provider.id,
      endpointUrl: resolveVoiceInputCustomAsrTranscriptionUrl(route.baseUrl),
      apiKey: route.apiKey,
      allowUnauthenticated: route.apiKey === null,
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
  const endpointUrl = resolveVoiceInputCustomAsrTranscriptionUrl(config.websocketUrl);
  if (isStandaloneAsrGatewayEndpoint(endpointUrl, gatewayUrl)) {
    return {
      ok: false,
      failureReason: 'custom-asr-config-missing',
      error: STANDALONE_ASR_GATEWAY_ERROR,
      gatewayConflict: true,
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
    endpointUrl,
    apiKey,
    allowUnauthenticated: false,
  };
}
