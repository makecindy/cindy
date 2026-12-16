import {
  BUNDLED_CATALOG,
  isLoopbackProviderUrl,
  resolveModelNativeApi,
  type AgentKind,
  type Catalog,
  type ProviderMediaModel,
} from '@cindy/model-providers';
import {
  formatCustomTranscriptionOptionKey,
  type VoiceInputCustomTranscriptionAgent,
  type VoiceInputCustomTranscriptionModelOption,
  type VoiceInputCustomTranscriptionRef,
} from '../../shared/voiceInputCustomAsr.js';
import { withProviderAppAttribution } from '../maker-host/provider-app-attribution.js';

export type CustomTranscriptionCatalogDeps = {
  catalog: Catalog;
  disabled(providerId: string, modelId: string): boolean;
  readKey(providerId: string, agent: AgentKind): string | null;
};

export type CustomTranscriptionConnection = {
  providerId: string;
  agent: VoiceInputCustomTranscriptionAgent;
  modelId: string;
  baseUrl: string;
  endpointPath: '/audio/transcriptions';
  headers: Record<string, string>;
  apiKey?: string;
  allowNoAuth: boolean;
};

type Binding = {
  option: VoiceInputCustomTranscriptionModelOption;
  connection: CustomTranscriptionConnection;
};

const DISALLOWED_FORWARD_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'xi-api-key',
  'api-key',
  'cookie',
  'host',
  'content-type',
  'content-length',
  'connection',
  'chatgpt-account-id',
  'openai-account-id',
  'openai-beta',
  'originator',
  'session_id',
]);

function apiBase(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url;
  } catch {
    return null;
  }
}

function declaredNativeApi(catalog: Catalog, providerId: string, model: ProviderMediaModel) {
  const declared =
    model.nativeApi !== undefined
      ? model.nativeApi
      : resolveModelNativeApi(catalog.modelRegistry, providerId, model.id, model.mode);
  return declared !== undefined
    ? declared
    : resolveModelNativeApi(BUNDLED_CATALOG.modelRegistry, providerId, model.id, model.mode);
}

function isSupportedAgent(agent: AgentKind | undefined): agent is VoiceInputCustomTranscriptionAgent {
  return agent === 'claude-code' || agent === 'codex' || agent === 'pi';
}

function resolveBindings(
  deps: CustomTranscriptionCatalogDeps,
  selection?: VoiceInputCustomTranscriptionRef,
): Binding[] {
  const result: Binding[] = [];
  for (const provider of deps.catalog.providers) {
    if (selection && provider.id !== selection.providerId) continue;
    if (
      provider.source !== 'user' ||
      provider.auth.native ||
      (provider.auth.method !== 'apiKey' && provider.auth.method !== 'none')
    ) {
      continue;
    }
    for (const media of provider.audioModels ?? []) {
      if (selection && media.id !== selection.modelId) continue;
      if (
        media.mode !== 'audio_transcription' ||
        media.disabled ||
        deps.disabled(provider.id, media.id) ||
        (media.availability !== undefined && media.availability !== 'available')
      ) {
        continue;
      }
      const declared = declaredNativeApi(deps.catalog, provider.id, media);
      if (declared !== undefined && declared !== null && declared !== 'openai-audio-transcriptions') {
        continue;
      }
      const agent = selection?.agent ?? media.sourceAgent;
      if (!isSupportedAgent(agent)) continue;
      const route = provider.routing[agent];
      const model = provider.models[agent]?.find((entry) => entry.id === media.id);
      if (!route || route.disabled || route.headerOverrideState === 'unknown' || !model) continue;

      const base = apiBase(model.route?.baseUrl ?? route.upstream);
      const ownerBase = apiBase(route.upstream);
      if (!base || !ownerBase || base.origin !== ownerBase.origin) continue;
      if (!base.pathname || base.pathname === '/') {
        base.pathname = '/v1';
      }

      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(
        withProviderAppAttribution(base.toString(), route.headerOverride, {}, route.headerDelete),
      )) {
        const lower = name.toLowerCase();
        if (DISALLOWED_FORWARD_HEADERS.has(lower)) continue;
        headers[lower] = value;
      }
      for (const name of route.headerDelete ?? []) {
        delete headers[name.toLowerCase()];
      }

      let apiKey: string | undefined;
      let allowNoAuth = false;
      if (provider.auth.method === 'none') {
        if (route.authStrategy !== 'none' || !isLoopbackProviderUrl(base.toString())) continue;
        allowNoAuth = true;
      } else {
        if (route.authStrategy !== 'api-key-header') continue;
        const key = deps.readKey(provider.id, agent)?.trim();
        if (!key) continue;
        apiKey = key;
      }

      const baseUrl = base.toString().replace(/\/+$/, '');
      const ref: VoiceInputCustomTranscriptionRef = {
        providerId: provider.id,
        agent,
        modelId: media.id,
      };
      result.push({
        option: {
          ...ref,
          key: formatCustomTranscriptionOptionKey(ref),
          providerName: provider.name,
          modelName: media.name || media.id,
          authMethod: provider.auth.method,
        },
        connection: {
          ...ref,
          baseUrl,
          endpointPath: '/audio/transcriptions',
          headers,
          ...(apiKey ? { apiKey } : {}),
          allowNoAuth,
        },
      });
    }
  }
  return result;
}

export function customTranscriptionModels(
  deps: CustomTranscriptionCatalogDeps,
): VoiceInputCustomTranscriptionModelOption[] {
  return resolveBindings(deps).map((binding) => binding.option);
}

export function resolveCustomTranscriptionConnection(
  deps: CustomTranscriptionCatalogDeps,
  selection: VoiceInputCustomTranscriptionRef,
): CustomTranscriptionConnection | null {
  return resolveBindings(deps, selection)[0]?.connection ?? null;
}
