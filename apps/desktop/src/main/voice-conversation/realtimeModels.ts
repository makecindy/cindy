import { GLM_API_BASE, GLM_REALTIME_FLASH, hasGlmFlashDiscovery, isGlmPresetRoute } from '../../shared/glmRealtimeDiscovery.js';
import { realtimeSocketUrl, realtimeHeaders } from './realtimeProtocol.js';
import {
  estimateRealtimePerMinuteFromModelPricing,
} from '@cindy/maker-shared';
import {
  BUNDLED_CATALOG,
  isLoopbackProviderUrl,
  isModelVisible,
  isRealtimeGatewayPath,
} from '@cindy/model-providers';
import {
  CINDY_REALTIME_MODEL_ID,
  CINDY_REALTIME_PRO_MODEL_ID,
  isGeminiConversationalLiveModel,
  officialRealtimeProtocol,
  realtimeSystemVoices,
  type RealtimeVoiceModel,
  type RealtimeVoiceSelection,
  type RealtimeVoiceTier,
  type RealtimeProtocol,
} from '../../shared/realtimeVoice.js';
import { voiceModelKey } from '../../shared/voiceConversation.js';
import type { SpeechCatalogDeps } from './models.js';

export type RealtimeConnection = {
  url: string;
  headers: Record<string, string>;
  protocol: RealtimeProtocol;
  /** DashScope wire negotiated by the Gateway catalog; not a saved preference. */
  gatewayNative?: true;
  diagnostics?: {
    provider: 'xd' | 'openai' | 'dashscope' | 'zhipu' | 'google' | 'custom';
    requestedModel: string;
    credentialSource: 'gateway' | 'byok';
  };
};

const OFFICIAL_REALTIME_PROVIDERS = {
  'openai-realtime': 'openai',
  'qwen-audio-realtime': 'dashscope',
  'glm-realtime': 'zhipu',
  'gemini-live': 'google',
} as const satisfies Record<RealtimeProtocol, NonNullable<RealtimeConnection['diagnostics']>['provider']>;

// Only checked-in IDs can reach the log, including GLM Flash which is verified
// through the provider discovery flow rather than the bundled model registry.
const PUBLIC_REALTIME_MODEL_IDS = new Set([
  GLM_REALTIME_FLASH,
  ...(BUNDLED_CATALOG.modelRegistry?.baseModels ?? [])
    .filter((model) => model.defaults.mode === 'realtime')
    .flatMap((model) => [model.id, ...model.aliases]),
]);

function publicRealtimeModelId(id: string): string {
  return PUBLIC_REALTIME_MODEL_IDS.has(id) ? id : 'custom';
}

function apiBase(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return;
    if (url.protocol === 'http:' && !isLoopbackProviderUrl(raw)) return;
    return url;
  } catch {
    return;
  }
}

type RealtimeRoute = Pick<RealtimeVoiceSelection, 'agent' | 'providerId' | 'modelId' | 'protocol'>;

function bindings(deps: SpeechCatalogDeps, selection?: RealtimeRoute) {
  const result: { model: RealtimeVoiceModel; connection?: RealtimeConnection }[] = [];
  for (const provider of deps.catalog.providers) {
    if (selection && selection.providerId !== provider.id) continue;
    if (provider.id === 'xd') {
      if (!deps.gatewayAllowed) continue;
      const connection = deps.gatewayConnection();
      const base = apiBase(connection.baseUrl);
      const apiKey = connection.apiKey.trim();
      if (!apiKey || !base) continue;
      // Server credentials carry the deployment base shared by chat/media.
      // Version only Gateway Realtime; BYOK keeps its explicitly configured API prefix.
      const trimmedPath = base.pathname.replace(/\/+$/, '');
      base.pathname = trimmedPath.endsWith('/v1') ? trimmedPath : `${trimmedPath}/v1`;
      // V5 is the only source of Cindy AI voice routes. Use the catalog's
      // explicit audio capabilities instead of assuming what a model ID means.
      for (const entry of deps.gatewayModels ?? []) {
        const { id } = entry;
        const hasAudioModalities =
          Boolean(entry.modalities?.input.includes('audio')) &&
          Boolean(entry.modalities?.output.includes('audio'));
        // Pre-#1894 model-access servers emit cindy/realtime and cindy/realtime-pro
        // via realtime_aliases without a modalities field; admit only those two
        // dedicated conversational aliases when realtimeVoiceDefaults is absent so
        // clients never lose Realtime Voice during server rollout.
        const legacyRealtimeAliasWithoutModalities =
          !deps.realtimeVoiceDefaults &&
          !entry.modalities &&
          (id === CINDY_REALTIME_MODEL_ID || id === CINDY_REALTIME_PRO_MODEL_ID);
        if (
          entry.mode !== 'realtime' ||
          entry.availability !== 'available' ||
          (!hasAudioModalities && !legacyRealtimeAliasWithoutModalities) ||
          deps.disabled('xd', id) ||
          (selection && (selection.agent !== undefined || selection.modelId !== id))
        ) continue;
        if (entry.realtimePurpose === 'transcription') continue;
        const native = entry.realtimeEndpoints?.find((endpoint) =>
          endpoint.protocol === 'dashscope.realtime' &&
          endpoint.operation === 'realtime.session' && isRealtimeGatewayPath(endpoint.path),
        );
        if (entry.realtimeEndpoints && !native && !entry.realtimeEndpoints.some((endpoint) =>
          endpoint.protocol === 'openai.realtime' && endpoint.operation === 'realtime.session' &&
          endpoint.path === '/v1/realtime',
        )) continue;
        const nativeUrl = native ? new URL(base.origin) : undefined;
        if (nativeUrl && native) {
          nativeUrl.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
          nativeUrl.pathname = native.path;
          nativeUrl.searchParams.set('model', id);
        }
        const estimatedPerMinute = estimateRealtimePerMinuteFromModelPricing(
          entry,
        ) ?? undefined;
        const realtimeVoice = deps.realtimeGuide?.(id);
        const recommendedTier: RealtimeVoiceTier | undefined = deps.realtimeVoiceDefaults
          ? id === deps.realtimeVoiceDefaults.standard
            ? 'standard'
            : id === deps.realtimeVoiceDefaults.pro
              ? 'pro'
              : undefined
          : id === CINDY_REALTIME_MODEL_ID
            ? 'standard'
            : id === CINDY_REALTIME_PRO_MODEL_ID
              ? 'pro'
              : undefined;
        result.push({
          model: {
            id,
            name: entry.name ?? id,
            providerId: 'xd',
            providerName: provider.name,
            protocol: 'openai-realtime',
            protocolLocked: true,
            ...(recommendedTier ? { recommendedTier } : {}),
            ...(realtimeVoice ? { realtimeVoice, systemVoices: realtimeVoice.voices } : {}),
            pickerVisible: isModelVisible(undefined, entry.defaultEnabled),
            ...(estimatedPerMinute ? { estimatedPerMinute } : {}),
          },
          connection: {
            url: nativeUrl?.href ?? realtimeSocketUrl(base, id, 'openai-realtime'),
            headers: realtimeHeaders(apiKey),
            protocol: native ? 'qwen-audio-realtime' : 'openai-realtime',
            ...(native ? { gatewayNative: true } : {}),
            diagnostics: {
              provider: 'xd',
              requestedModel: publicRealtimeModelId(id),
              credentialSource: 'gateway',
            },
          },
        });
      }
      continue;
    }
    if (
      provider.source !== 'user' ||
      provider.auth.native ||
      provider.auth.method !== 'apiKey'
    )
      continue;
    for (const media of provider.audioModels ?? []) {
      if (
        media.mode !== 'realtime' ||
        media.disabled ||
        deps.disabled(provider.id, media.id) ||
        (media.availability !== undefined && media.availability !== 'available')
      )
        continue;
      if (
        media.modalities &&
        (!media.modalities.input.includes('audio') || !media.modalities.output.includes('audio'))
      )
        continue;
      const candidates =
        media.id === GLM_REALTIME_FLASH || isGeminiConversationalLiveModel(media.id)
          ? provider.agents
          : [media.sourceAgent];
      for (const agent of candidates) {
        if (!agent || (selection && (selection.agent !== agent || selection.modelId !== media.id)))
          continue;
        const route = provider.routing[agent];
        const configured = provider.models[agent]?.find((m) => m.id === media.id);
        if (
          !route ||
          route.disabled ||
          route.headerOverrideState === 'unknown' ||
          !configured ||
          route.authStrategy !== 'api-key-header'
        )
          continue;
        const owner = apiBase(route.upstream);
        const base = apiBase(configured.route?.baseUrl ?? route.upstream);
        if (!base || !owner || base.origin !== owner.origin) continue;
        const glmPreset = media.id === GLM_REALTIME_FLASH && isGlmPresetRoute(owner.href, configured.catalogPresetId)
          && isGlmPresetRoute(base.href, configured.catalogPresetId);
        const voiceBase = glmPreset ? new URL(GLM_API_BASE) : base;
        const fixed = officialRealtimeProtocol(voiceBase, media.id);
        if (agent !== media.sourceAgent && fixed !== 'glm-realtime' && fixed !== 'gemini-live') continue;
        if (fixed === 'glm-realtime' && (
          (!glmPreset && officialRealtimeProtocol(owner, media.id) !== fixed) ||
          (configured.catalogPresetId && configured.catalogPresetId !== 'zhipu-glm-cn') ||
          configured.mode !== 'realtime' || (configured.availability && configured.availability !== 'available') ||
          !hasGlmFlashDiscovery(configured.userModelConfig) || configured.userModelConfig?.missingUpstream
        )) continue;
        // Known official conversational models have documented audio I/O. Unknown
        // proxies must explicitly declare both modalities as well as their protocol.
        if (!fixed && !media.modalities) continue;
        // Official services cannot be reinterpreted as compatible proxies. In particular
        // Coding Plan, US/unsupported regions, Gemini Translate and Qwen Omni are not this adapter.
        const official =
          base.hostname === 'open.bigmodel.cn' ||
          base.hostname === 'api.openai.com' ||
          base.hostname === 'generativelanguage.googleapis.com' ||
          base.hostname.endsWith('.aliyuncs.com');
        if (official && !fixed) continue;
        const protocol = fixed ?? selection?.protocol;
        if ((protocol === 'glm-realtime' || protocol === 'gemini-live') && !fixed) continue;
        const key = deps.readKey(provider.id, agent)?.trim();
        if (!key) continue;
        const headers = realtimeHeaders(
          key,
          glmPreset ? undefined : route.headerOverride,
          route.headerDelete,
          protocol,
        );
        result.push({
          model: {
            id: media.id,
            name: media.name,
            providerId: provider.id,
            providerName: provider.name,
            agent,
            protocol: fixed,
            protocolLocked: !!fixed,
            ...(fixed === 'qwen-audio-realtime' ? {
              systemVoices: realtimeSystemVoices(fixed, media.id, base.href),
              hasCustomVoiceCatalog: !base.hostname.startsWith('token-plan.'),
            } : fixed === 'gemini-live' ? {
              systemVoices: realtimeSystemVoices(fixed, media.id),
            } : {}),
            pickerVisible: isModelVisible(
              deps.visibilityOverride?.(agent, provider.id, media.id),
              agent === media.sourceAgent ? media.defaultEnabled : configured.defaultEnabled,
            ),
          },
          connection: protocol ? {
            url: realtimeSocketUrl(voiceBase, media.id, fixed),
            headers,
            protocol,
            diagnostics: {
              provider: fixed ? OFFICIAL_REALTIME_PROVIDERS[fixed] : 'custom',
              requestedModel: publicRealtimeModelId(media.id),
              credentialSource: 'byok',
            },
          } : undefined,
        });
      }
    }
  }
  return result;
}
export function realtimeModels(deps: SpeechCatalogDeps): RealtimeVoiceModel[] {
  return bindings(deps).map((b) => b.model);
}
export function resolveRealtimeConnection(
  deps: SpeechCatalogDeps,
  selection: RealtimeRoute,
): RealtimeConnection {
  const binding = bindings(deps, selection).find(
    (b) => voiceModelKey(b.model) === voiceModelKey(selection),
  );
  if (!binding?.connection) throw new Error('realtime_model_unavailable');
  return binding.connection;
}

/** Never move a BYOK credential to another origin or query an arbitrary WS proxy. */
export function realtimeCustomVoiceConnection(deps: SpeechCatalogDeps, route: RealtimeRoute) {
  if (route.providerId === 'xd' || !route.agent) throw new Error('voice_catalog_unavailable');
  const connection = resolveRealtimeConnection(deps, route);
  const url = new URL(connection.url);
  if (url.protocol !== 'wss:') throw new Error('voice_catalog_unavailable');
  url.protocol = 'https:';
  if (officialRealtimeProtocol(url, route.modelId) !== 'qwen-audio-realtime' || url.hostname.startsWith('token-plan.'))
    throw new Error('voice_catalog_unavailable');
  return { baseUrl: url.origin + '/api/v1', protocol: 'qwen-audio-realtime' as const, headers: connection.headers };
}
