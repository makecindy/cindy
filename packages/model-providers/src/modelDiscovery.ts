import { categorize, isChatEligible } from './classification.js';
import { isGeminiModel } from './modelIdentityRules.js';
import { parseCopilotAccountUrl } from './copilotAccountUrl.js';
import { discoveredMagpieSource } from './modelSource.js';
import { MODEL_ACCESS_EFFORTS, type ModelEffort } from './modelAccessBean.js';
import {
  pickModelMetadata,
  type DiscoveredModel,
  type ModelMetadata,
} from "./modelMetadataLayers.js";

export function openAiSpecializedModelDefaults(id: string, baseUrl: string | undefined): ModelMetadata | undefined {
  if (!baseUrl || !id.startsWith('gpt-')) return undefined;
  try {
    const url = new URL(baseUrl);
    if (url.origin !== 'https://api.openai.com' || url.pathname.replace(/\/+$/, '') !== '/v1'
        || url.username || url.password || url.search || url.hash) return undefined;
  } catch {
    return undefined;
  }
  switch (id) {
    case 'gpt-5-search-api':
      return { mode: 'web_search', nativeApi: 'openai-completions' };
    case 'gpt-transcribe':
      return { mode: 'audio_transcription', nativeApi: 'openai-audio-transcriptions' };
    case 'gpt-live-transcribe':
      return { mode: 'realtime', nativeApi: null, modalities: { input: ['audio'], output: ['text'] } };
    case 'gpt-realtime-translate':
      return { mode: 'realtime', nativeApi: null, modalities: { input: ['audio'], output: ['audio', 'text'] } };
    default:
      return undefined;
  }
}

export function copilotModelsUrl(value: string): URL | undefined {
  const url = parseCopilotAccountUrl(value);
  if (!url || !/^\/(?:v1\/?|(?:v1\/)?models\/?)?$/.test(url.pathname)) return undefined;
  url.pathname = '/models';
  return url;
}

function copilotEndpointApi(endpoints: unknown) {
  if (!Array.isArray(endpoints)) return undefined;
  if (endpoints.includes('/responses')) return 'openai-responses';
  if (endpoints.length === 1) {
    if (endpoints[0] === '/chat/completions') return 'openai-completions';
    if (endpoints[0] === '/v1/messages') return 'anthropic-messages';
  }
  return null;
}

export function isOpenRouterModelsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === 'https://openrouter.ai' && url.pathname.replace(/\/+$/, '') === '/api/v1/models';
  } catch { return false; }
}

export function isOpenRouterApiBaseUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === 'https://openrouter.ai' && /^\/api(?:\/v1)?\/?$/.test(url.pathname) &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function isOpenRouterChatImageModel(baseUrl: string | undefined, metadata: Pick<ModelMetadata, 'mode' | 'modalities'> | undefined): boolean {
  return metadata?.mode === 'image_generation' && metadata.modalities?.output.includes('text') === true
    && metadata.modalities.output.includes('image') && baseUrl !== undefined && isOpenRouterApiBaseUrl(baseUrl);
}

export function openRouterDiscoveryCatalogUrl(baseUrl: string, modelsUrl?: string | null): string | undefined {
  if (!isOpenRouterApiBaseUrl(baseUrl)) return undefined;
  if (!modelsUrl) return 'https://openrouter.ai/api/v1/models';
  return isOpenRouterModelsUrl(modelsUrl) ? modelsUrl : undefined;
}

function isNousModelsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === 'https://inference-api.nousresearch.com'
      && url.pathname.replace(/\/+$/, '') === '/v1/models'
      && !url.username && !url.password;
  } catch { return false; }
}

function parseNonNegativeCost(raw: unknown, scale = 1): number | undefined {
  if ((typeof raw !== 'string' || raw.trim() === '') && typeof raw !== 'number') return undefined;
  const amount = Number(raw) * scale;
  return Number.isFinite(amount) && amount >= 0 ? (amount === 0 ? 0 : amount) : undefined;
}

function parseOpenCodeTextCost(record: Record<string, unknown>): Record<string, number> {
  if (record.type !== undefined && record.type !== 'chat' && record.type !== 'decision') return {};
  const cost = record.cost && typeof record.cost === 'object' && !Array.isArray(record.cost)
    ? (record.cost as Record<string, unknown>) : undefined;
  const text = cost?.text && typeof cost.text === 'object' && !Array.isArray(cost.text)
    ? (cost.text as Record<string, unknown>) : undefined;
  if (!text) return {};
  const inputObj = text.input && typeof text.input === 'object' && !Array.isArray(text.input)
    ? (text.input as Record<string, unknown>) : undefined;
  const outputObj = text.output && typeof text.output === 'object' && !Array.isArray(text.output)
    ? (text.output as Record<string, unknown>) : undefined;
  const out: Record<string, number> = {};
  if (inputObj && (inputObj.unit === undefined || inputObj.unit === 'mtok')) {
    const input = parseNonNegativeCost(inputObj.price);
    if (input !== undefined) out.input = input;
    const cache = inputObj.cache && typeof inputObj.cache === 'object' && !Array.isArray(inputObj.cache)
      ? (inputObj.cache as Record<string, unknown>) : undefined;
    if (cache) {
      const cacheRead = parseNonNegativeCost(cache.read);
      if (cacheRead !== undefined) out.cacheRead = cacheRead;
      const cacheWrite = parseNonNegativeCost(cache.write);
      if (cacheWrite !== undefined) out.cacheWrite = cacheWrite;
    }
  }
  if (outputObj && (outputObj.unit === undefined || outputObj.unit === 'mtok')) {
    const output = parseNonNegativeCost(outputObj.price);
    if (output !== undefined) out.output = output;
  }
  return out;
}

export function isOpenHubsModelsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === 'https://openhubs.zhidemai.com'
      && url.pathname.replace(/\/+$/, '') === '/v1/models'
      && !url.search && !url.hash && !url.username && !url.password;
  } catch { return false; }
}

const quickSilverSpecializedModes: ReadonlyMap<string, NonNullable<ModelMetadata['mode']>> = new Map([
  ['images.generations', 'image_generation'],
  ['audio.speech', 'audio_speech'],
  ['audio.transcriptions', 'audio_transcription'],
  ['videos', 'video_generation'],
  ['systemone', 'evaluation'],
]);

function quickSilverModelMode(apis: unknown, outputs: unknown): ModelMetadata['mode'] {
  if (!Array.isArray(apis)) return undefined;
  const specialized = apis.length === 1 ? quickSilverSpecializedModes.get(apis[0]) : undefined;
  if (specialized) return specialized;
  if (!apis.includes('chat.completions') && !apis.includes('responses')) return undefined;
  if (!Array.isArray(outputs) || outputs.includes('text')) return 'chat';
  if (outputs.length === 1 && outputs[0] === 'image') return 'image_generation';
  return undefined;
}

function isQuickSilverModelsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === 'https://api.quicksilverpro.io'
      && url.pathname.replace(/\/+$/, '') === '/v1/models'
      && !url.search && !url.hash && !url.username && !url.password;
  } catch { return false; }
}

const openCodeModelGroups = new Map([
  ['decision', 'decision'],
  ['embedding', 'embedding'],
  ['image', 'image'],
  ['realtime', 'realtime'],
  ['speech', 'tts'],
  ['transcription', 'stt'],
  ['video', 'video'],
]);

function openCodeModelsChannel(value: string | undefined): "zen" | "go" | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.origin !== 'https://opencode.ai' || url.username || url.password) return;
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '/zen/go/v1/models' || path === '/inference/go/v1/models' || path === '/inference/go/openai/v1/models') return 'go';
    if (path === '/zen/v1/models' || path === '/inference/v1/models' || path === '/inference/openai/v1/models') return 'zen';
  } catch { return undefined; }
}

export function isFreeModelOnOfficialEndpoint(modelId: string, endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    if (url.username || url.password || url.search || url.hash) return false;
    const path = url.pathname.replace(/\/+$/, '');
    switch (url.origin) {
      case 'https://openrouter.ai':
        return /^\/api(?:\/v1)?(?:\/models)?$/.test(path) &&
          (modelId === 'openrouter/free' || modelId.endsWith(':free'));
      case 'https://opencode.ai':
        return /^\/(?:zen(?:\/v1)?|inference(?:\/v1|\/openai(?:\/v1)?)?)(?:\/models)?$/.test(path) &&
          (modelId === 'big-pickle' || modelId.endsWith('-free'));
      case 'https://ai-gateway.vercel.sh':
        return /^(?:\/v1(?:\/models)?)?$/.test(path) &&
          (modelId.endsWith('-free') || modelId === 'recursive/flint-v1.1' ||
            modelId === 'reflection/beam-contributor' || modelId === 'stealth/glyph-cluster');
      case 'https://inference-api.nousresearch.com':
        return /^\/v1(?:\/models)?$/.test(path) && modelId.endsWith(':free');
      default:
        return false;
    }
  } catch { return false; }
}

const MAX_OPENCODE_RAW_MODALITIES = 128;

function openCodeModalities(
  value: unknown,
  declaredImageInput: unknown,
  declaredAudioInput?: unknown,
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const normalize = (list: unknown) => {
    if (
      !Array.isArray(list) ||
      list.length > MAX_OPENCODE_RAW_MODALITIES ||
      !list.every(item => typeof item === 'string')
    ) {
      return undefined;
    }
    const folded = [...new Set(list.flatMap((item: string) => {
      const mime = /^(image|audio|video)\/[a-z0-9.+-]+$/.exec(item);
      if (mime) return [mime[1]];
      return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(item) ? [] : [item];
    }))];
    return folded.length <= 16 ? folded : undefined;
  };
  const record = value as Record<string, unknown>;
  const normalizedInput = normalize(record.input);
  const input = Array.isArray(normalizedInput)
    ? normalizedInput.filter(modality =>
      !(declaredImageInput === false && modality === 'image')
      && !(declaredAudioInput === false && modality === 'audio'))
    : normalizedInput;
  return {
    ...record,
    input,
    output: normalize(record.output),
  };
}

function contextTokens(value: unknown, truncate = false): number | undefined {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d+$/.test(text)) return undefined;
    value = Number(text);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const tokens = truncate ? Math.floor(value) : value;
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

const knownEfforts: ReadonlySet<string> = new Set(MODEL_ACCESS_EFFORTS);

function declaredReasoningEfforts(value: unknown, key: "effort" | "value") {
  if (!Array.isArray(value)) return undefined;
  const levels = value.map((level: unknown) =>
    typeof level === "string" ? level
      : level && typeof level === "object" ? (level as Record<string, unknown>)[key]
        : undefined,
  );
  if (!levels.every((level): level is string => typeof level === "string")) return undefined;
  const supported = levels.filter((level): level is ModelEffort => knownEfforts.has(level));
  if (levels.length && !supported.length && !levels.includes("none")) return undefined;
  return [...new Set(supported)];
}

function declaredStringEfforts(value: unknown) {
  if (!Array.isArray(value) || !value.every((level): level is string => typeof level === "string")) return undefined;
  const supported = value.filter((level): level is ModelEffort => knownEfforts.has(level));
  if (value.length && !supported.length && !value.includes("none")) return undefined;
  return [...new Set(supported)];
}

function ollamaCloudModelDetails(payload: unknown, sourceUrl: string | undefined) {
  const details = new Map<string, { contextWindow?: number; contextWindowMax?: number; supportsChatApi?: boolean }>();
  if (sourceUrl !== 'https://ollama.com/v1/models' || !payload || typeof payload !== 'object') return details;
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models)) return details;
  const seen = new Set<string>();
  for (const row of models) {
    if (typeof row?.slug !== 'string' || !row.slug) continue;
    if (seen.has(row.slug)) {
      details.delete(row.slug);
      continue;
    }
    seen.add(row.slug);
    const contextWindow = contextTokens(row.context_window);
    const contextWindowMax = contextTokens(row.max_context_window);
    details.set(row.slug, {
      contextWindow,
      ...(contextWindow !== undefined && contextWindowMax !== undefined && contextWindowMax >= contextWindow
        ? { contextWindowMax } : {}),
      supportsChatApi: row.supported_in_api === false ? false : undefined,
    });
  }
  return details;
}

export function parseModelsListResponse(
  json: unknown,
  sourceUrl?: string,
  onCatalogId?: (id: string) => void,
  discoverOpenRouterImages = true,
): DiscoveredModel[] | null {
  if (sourceUrl && isOpenHubsModelsUrl(sourceUrl)) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    const response = json as { data?: unknown; error?: unknown; error_code?: unknown };
    if (!Array.isArray(response.data) || response.error != null
      || (response.error_code !== undefined && response.error_code !== 0)) return null;
    if (response.data.some(model => !model || typeof model !== 'object'
      || typeof model.id !== 'string' || !model.id.trim())) return null;
  }
  const list = (() => {
    if (Array.isArray(json)) return json;
    if (!json || typeof json !== "object") return null;
    const o = json as { data?: unknown; models?: unknown; publisherModels?: unknown; error?: unknown };
    if (Array.isArray(o.data)) return o.data;
    if (Array.isArray(o.models)) return o.models;
    if (Array.isArray(o.publisherModels) && o.error == null) {
      return o.publisherModels.flatMap(model => {
        if (typeof model?.name !== 'string') return [];
        const id = /^publishers\/google\/models\/([a-zA-Z0-9._@-]+)$/.exec(model.name)?.[1];
        if (!id || !isGeminiModel({ id }) || !isChatEligible({ id })) return [];
        return [{ id, display_name: model.displayName }];
      });
    }
    return null;
  })();
  if (!list) return null;
  const glmModels = /^https:\/\/open\.bigmodel\.cn\/api\/paas\/v4\/models\/?(?:\?[^#]*)?$/.test(sourceUrl ?? '');
  const anthropicModels = /^https:\/\/api\.anthropic\.com\/v1\/models\/?(?:\?[^#]*)?$/.test(sourceUrl ?? '');
  const tokenHub = /^https:\/\/tokenhub\.tencentmaas\.(?:com|cn)\/v1\/models\/?(?:\?[^#]*)?$/.test(sourceUrl ?? '');
  const isOpenRouter = sourceUrl !== undefined && isOpenRouterModelsUrl(sourceUrl);
  const imageCatalog = isOpenRouter && new URL(sourceUrl).searchParams.get('output_modalities') === 'image';
  const copilot = sourceUrl && copilotModelsUrl(sourceUrl);
  const magpieCatalog = list.some(item => !!item && typeof item === "object" && !!discoveredMagpieSource(item as Record<string, unknown>));
  const openCode = openCodeModelsChannel(sourceUrl);
  const quickSilver = sourceUrl !== undefined && isQuickSilverModelsUrl(sourceUrl);
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
  const ollamaModels = ollamaCloudModelDetails(json, sourceUrl);
  for (const item of list) {
    const generationMethods = item && typeof item === 'object'
      ? (item as { supportedGenerationMethods?: unknown }).supportedGenerationMethods
      : undefined;
    const isGoogleResource = item && typeof item === 'object'
      && typeof (item as { name?: unknown }).name === 'string'
      && (item as { name: string }).name.startsWith('models/')
      && Array.isArray(generationMethods);
    const googleModelId = isGoogleResource ? (item as { name: string }).name.slice('models/'.length) : '';
    const googleGenerate = isGoogleResource && generationMethods.includes('generateContent');
    const googleLive = isGoogleResource
      && !googleGenerate
      && generationMethods.includes('bidiGenerateContent')
      && /^gemini-[a-z0-9.-]*(?:-live(?:$|-)|-native-audio(?:$|-))/i.test(googleModelId)
      && !/(?:^|-)(?:translate|transcribe|whisper|asr)(?:$|-)/i.test(googleModelId);
    const google = (googleGenerate || googleLive)
      ? item as { name: string; displayName?: string; inputTokenLimit?: number; outputTokenLimit?: number }
      : undefined;
    const id =
      typeof item === "string"
        ? item
        : item && typeof item === "object"
          ? typeof (item as { id?: unknown }).id === "string"
            ? (item as { id: string }).id
            : typeof (item as { slug?: unknown }).slug === "string"
              ? (item as { slug: string }).slug
              : typeof (item as { key?: unknown }).key === 'string'
                ? (item as { key: string }).key
                : typeof (item as { model_name?: unknown }).model_name === 'string'
                  ? (item as { model_name: string }).model_name
                  : typeof (item as { model_id?: unknown }).model_id === 'string'
                    ? (item as { model_id: string }).model_id
                    : google ? google.name.slice('models/'.length) : null
          : null;
    if (!id || seen.has(id)) continue;
    const ollamaModel = ollamaModels.get(id);
    if (ollamaModel?.supportsChatApi === false) continue;
    if (tokenHub) {
      const row = item as { status?: unknown; max_output_tokens?: unknown };
      if ((row.status !== undefined && row.status !== 'online') || typeof row.max_output_tokens !== 'number' ||
          !Number.isFinite(row.max_output_tokens) || row.max_output_tokens <= 0) continue;
    }
    onCatalogId?.(id);
    if (isOpenRouter && item && typeof item === 'object') {
      const endpoints = (item as { endpoints?: unknown }).endpoints;
      if (Array.isArray(endpoints) && endpoints.length > 0 &&
        endpoints.every(endpoint => endpoint === '/api/v1/batches')) continue;
    }
    seen.add(id);
    const rec =
      item && typeof item === "object"
        ? (item as {
            display_name?: unknown;
            name?: unknown;
            context_length?: unknown;
            context_window?: unknown;
            max_context_length?: unknown;
            max_input_tokens?: unknown;
            max_context_window?: unknown;
            limit?: { context?: unknown; output?: unknown };
          })
        : null;
    const name = google && typeof google.displayName === 'string' ? google.displayName :
      rec && typeof rec.display_name === "string" && rec.display_name.length > 0
        ? rec.display_name
        : rec && typeof rec.name === "string" && rec.name.length > 0
          ? rec.name
          : id;
    const nestedLimits = pickModelMetadata({
      contextWindow: contextTokens(rec?.limit?.context),
      maxOutputTokens: rec?.limit?.output,
    });
    const rawWindow = rec
      ? [
          rec.context_length,
          rec.context_window,
          rec.max_context_length,
          rec.max_input_tokens,
          google?.inputTokenLimit,
        ].map(value => contextTokens(value, true)).find(value => value !== undefined)
      : undefined;
    const record =
      item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const info = record.model_info && typeof record.model_info === 'object'
      ? record.model_info as Record<string, unknown> : {};
    const capabilities = record.capabilities && typeof record.capabilities === 'object'
      ? record.capabilities as Record<string, unknown> : {};
    const toolsSupported = openCode
      ? (capabilities.tools as { supported?: unknown } | undefined)?.supported
      : undefined;
    const anthropicImageInput = anthropicModels
      ? (capabilities.image_input as { supported?: unknown } | undefined)?.supported
      : undefined;
    const goReasoning = openCode === "go"
      ? capabilities.reasoning as { supported?: unknown; effort?: unknown } | undefined
      : undefined;
    const goEfforts = goReasoning?.supported === false ? []
      : goReasoning?.supported === true && Array.isArray(goReasoning.effort) &&
        goReasoning.effort.every((level: unknown) => typeof level === "string")
        ? declaredReasoningEfforts(goReasoning.effort, "effort") : undefined;
    const architecture = record.architecture as
      { input_modalities?: unknown; output_modalities?: unknown } | undefined;
    const reasoning = record.reasoning as
      | {
          supportedEfforts?: unknown;
          defaultEffort?: unknown;
          supported_efforts?: unknown;
          default_effort?: unknown;
          required?: unknown;
          mandatory?: unknown;
        }
      | undefined;
    const rawDefault =
      reasoning?.defaultEffort !== undefined
        ? reasoning.defaultEffort
        : reasoning?.default_effort !== undefined
          ? reasoning.default_effort
          : record.default_effort !== undefined
            ? record.default_effort
            : record.default_reasoning_level !== undefined
              ? record.default_reasoning_level
              : record.reasoningEffort;
    const rawModalities = record.modalities ??
      (Array.isArray(architecture?.input_modalities) && Array.isArray(architecture?.output_modalities)
        ? { input: architecture.input_modalities, output: architecture.output_modalities } : undefined);
    const declaredImageInput = record.supports_image_input ?? info.supports_vision ?? capabilities.vision ??
      (typeof anthropicImageInput === 'boolean' ? anthropicImageInput : undefined);
    const declaredAudioInput = record.supports_audio_input ?? info.supports_audio_input;
    const modalities = openCode
      ? openCodeModalities(rawModalities, declaredImageInput, declaredAudioInput)
      : rawModalities;
    const hasRawModalitiesInput = Boolean(
      rawModalities &&
      typeof rawModalities === 'object' &&
      !Array.isArray(rawModalities) &&
      (rawModalities as { input?: unknown }).input !== undefined,
    );
    const inputModalities = hasRawModalitiesInput
      ? (modalities as { input?: unknown }).input
      : record.input_modalities;
    const contextWindowMax = contextTokens(record.max_context_window ?? record.contextWindowMax) ??
      (openCode ? nestedLimits.contextWindow : anthropicModels ? contextTokens(rec?.max_input_tokens) : undefined);
    const serviceTiers = Array.isArray(record.service_tiers) && record.service_tiers.every(tier =>
      tier && typeof tier === 'object' && typeof tier.id === 'string') ? record.service_tiers : undefined;
    const additionalSpeedTiers = Array.isArray(record.additional_speed_tiers) &&
      record.additional_speed_tiers.every(tier => typeof tier === 'string') ? record.additional_speed_tiers : undefined;
    const declaredSpeedTiers = [
      ...(serviceTiers?.map(tier => tier.id) ?? []),
      ...(additionalSpeedTiers ?? []),
    ];
    const isVercel = sourceUrl !== undefined && (() => {
      try { const url = new URL(sourceUrl); return url.origin === 'https://ai-gateway.vercel.sh'
        && url.pathname.replace(/\/+$/, '') === '/v1/models'; } catch { return false; }
    })();
    if (isVercel && record.type !== undefined && record.type !== 'language') continue;
    const elevenLabsMode = record.model_id === id && typeof record.can_do_text_to_speech === 'boolean'
      ? record.can_do_text_to_speech ? 'audio_speech' : 'other'
      : undefined;
    const outputs = isOpenRouter && Array.isArray(architecture?.output_modalities) ? architecture.output_modalities : [];
    const openRouterSpeech = outputs.includes('speech');
    const openRouterImage = discoverOpenRouterImages && outputs.includes('image');
    const openRouterMode = openRouterSpeech ? 'audio_speech' : openRouterImage ? 'image_generation' : undefined;
    const quickSilverMode = quickSilver
      ? quickSilverModelMode(record.supported_apis, architecture?.output_modalities) : undefined;
    const nativeApi = record.nativeApi !== undefined ? record.nativeApi
      : record.native_api !== undefined ? record.native_api
      : copilot ? copilotEndpointApi(record.supported_endpoints) : undefined;
    const inferCopilotChat = copilot && nativeApi === undefined && record.supported_endpoints === undefined
      && record.vendor === 'Azure OpenAI' && capabilities.type === 'chat';
    const glmRealtime = glmModels && id === 'glm-realtime-flash';
    const liveRealtime = glmRealtime || googleLive;
    const openCodeGroup = openCode && typeof record.type === 'string'
      ? record.type === 'chat' ? categorize(id) : openCodeModelGroups.get(record.type)
      : undefined;
    let declaredEfforts: ModelEffort[] | undefined;
    let hasOnlyOffEffort = false;
    if (goEfforts !== undefined) {
      declaredEfforts = goEfforts;
    } else if (reasoning?.supportedEfforts !== undefined && reasoning.supportedEfforts !== null) {
      declaredEfforts = declaredStringEfforts(reasoning.supportedEfforts);
    } else if (Array.isArray(reasoning?.supported_efforts)) {
      declaredEfforts = declaredStringEfforts(reasoning.supported_efforts);
    } else if (record.supported_efforts !== undefined && record.supported_efforts !== null) {
      declaredEfforts = declaredStringEfforts(record.supported_efforts);
    } else {
      const reasoningLevels = record.supported_reasoning_levels;
      const levelEfforts = declaredReasoningEfforts(reasoningLevels, "effort");
      hasOnlyOffEffort = record.reasoning !== false && info.supports_reasoning !== false &&
        record.supportsReasoningEffort !== false && levelEfforts?.length === 0 &&
        Array.isArray(reasoningLevels) && reasoningLevels.some(level =>
          level === "none" || level?.effort === "none");
      declaredEfforts = levelEfforts
        ?? (record.supportsReasoningEffort === false
          ? [] : declaredReasoningEfforts(record.reasoningEfforts, "value"));
      let hasVercelEffortValues = false;
      if (declaredEfforts === undefined && isVercel && Array.isArray(record.reasoning_options)) {
        const effortOption = record.reasoning_options.find((option: unknown) =>
          option && typeof option === 'object' && (option as { type?: unknown }).type === 'effort');
        const values = (effortOption as { values?: unknown } | undefined)?.values;
        if (values !== undefined && values !== null) {
          hasVercelEffortValues = true;
          declaredEfforts = declaredStringEfforts(values);
        } else if (record.reasoning === false || info.supports_reasoning === false) {
          declaredEfforts = [];
        }
      } else if (declaredEfforts === undefined && (record.reasoning === false || info.supports_reasoning === false)) {
        declaredEfforts = [];
      }
      if (declaredEfforts === undefined && !hasVercelEffortValues &&
        (goReasoning?.supported !== true || goReasoning.effort === undefined || goReasoning.effort === null) &&
        (reasoningLevels === undefined || reasoningLevels === null) &&
        (record.reasoningEfforts === undefined || record.reasoningEfforts === null) &&
        record.efforts === undefined && record.supportsReasoning !== false) {
        const fallbackEfforts = declaredStringEfforts(record.reasoning_levels);
        declaredEfforts = fallbackEfforts?.length === 0 &&
          Array.isArray(record.reasoning_levels) && record.reasoning_levels.includes("none")
          ? undefined : fallbackEfforts;
      }
    }
    const discoveredMetadata = { ...nestedLimits, ...pickModelMetadata(record), ...pickModelMetadata({
      nativeApi: inferCopilotChat ? 'openai-completions' : nativeApi,
      ...([rec?.display_name, rec?.name, google?.displayName].some(
        (value) => typeof value === "string" && value.trim().length > 0,
      )
        ? { name }
        : {}),
      mode: record.mode ?? info.mode ?? (liveRealtime ? 'realtime' : undefined) ?? elevenLabsMode ?? openRouterMode ?? quickSilverMode ??
        (isVercel && record.type === 'language' ? 'chat' : isVercel ? record.type : undefined),
      modalities: modalities ?? (liveRealtime && (record.mode ?? info.mode ?? 'realtime') === 'realtime'
        ? { input: ['audio', 'text'], output: ['audio', 'text'] } : undefined),
      officialDocs: record.officialDocs,
      description: record.description,
      group: record.group ?? openCodeGroup,
      contextWindow:
        rawWindow ?? contextTokens(info.max_input_tokens) ?? contextTokens(record.contextWindow),
      contextWindowMax,
      maxOutputTokens:
        record.max_output_tokens ?? info.max_output_tokens ?? google?.outputTokenLimit ??
        record.maxOutputTokens ??
        (isVercel || anthropicModels ? record.max_tokens : undefined) ??
        (record.top_provider as Record<string, unknown> | undefined)
          ?.max_completion_tokens,
      supportsReasoning: goReasoning?.supported,
      reasoningOffEffort: hasOnlyOffEffort || (goReasoning?.supported === true &&
        goEfforts !== undefined && Array.isArray(goReasoning.effort) &&
        goReasoning.effort.includes("none")) ? "none" : undefined,
      efforts: declaredEfforts,
      supportsToolCalls: Array.isArray(record.supported_parameters)
        ? record.supported_parameters.includes("tools")
        : info.supports_function_calling ?? capabilities.trained_for_tool_use ??
          (typeof toolsSupported === 'boolean' ? toolsSupported : undefined) ?? (googleLive ? true : undefined),
      reasoningRequired: reasoning?.required ?? reasoning?.mandatory,
      defaultEffort: rawDefault === "none" ? null : rawDefault,
      supportsFastMode: record.supports_fast_mode ?? record.supportsServiceTier ??
        (serviceTiers
          ? declaredSpeedTiers.some(tier => tier === 'priority' || tier === 'fast')
          : additionalSpeedTiers
            ? additionalSpeedTiers.includes('fast') : undefined),
      supportsImageInput:
        declaredImageInput ??
        (Array.isArray(inputModalities) && inputModalities.every(value => typeof value === 'string')
          ? inputModalities.includes("image")
          : undefined),
      supportsAudioInput:
        declaredAudioInput ??
        (Array.isArray(inputModalities) && inputModalities.every(value => typeof value === 'string')
          ? inputModalities.includes("audio")
          : undefined),
    }) };
    if (discoveredMetadata.contextWindow === undefined) {
      const maxModelLen = contextTokens(record.max_model_len);
      if (maxModelLen !== undefined) discoveredMetadata.contextWindow = maxModelLen;
    }
    if (ollamaModel?.contextWindow !== undefined && discoveredMetadata.contextWindow === undefined) {
      discoveredMetadata.contextWindow = ollamaModel.contextWindow;
      discoveredMetadata.contextWindowMax ??= ollamaModel.contextWindowMax;
    }
    if (discoveredMetadata.contextWindowMax !== undefined &&
        discoveredMetadata.contextWindow !== undefined &&
      discoveredMetadata.contextWindowMax < discoveredMetadata.contextWindow) {
      delete discoveredMetadata.contextWindowMax;
    }
    const isNous = sourceUrl !== undefined && isNousModelsUrl(sourceUrl);
    const speechPricing =
      openRouterSpeech ||
      (isNous &&
        Array.isArray(architecture?.output_modalities) &&
        architecture.output_modalities.includes('speech'));
    const rawPricing =
      record.pricing && typeof record.pricing === "object" && !Array.isArray(record.pricing)
        ? (record.pricing as Record<string, unknown>)
        : undefined;
    const prices =
      !speechPricing && !(imageCatalog && openRouterImage && !outputs.includes('text')) &&
      (magpieCatalog ||
        isOpenRouter ||
        isNous ||
        (isVercel && record.type === 'language'))
        ? rawPricing
        : undefined;
    const discoveredCost = openCode
      ? parseOpenCodeTextCost(record)
      : Object.fromEntries(
          (isVercel ? [
            ['input', 'input'], ['output', 'output'],
            ['input_cache_read', 'cacheRead'], ['input_cache_write', 'cacheWrite'],
          ] : [
            ["prompt", "input"],
            ["completion", "output"],
            ["input_cache_read", "cacheRead"],
            ["input_cache_write", "cacheWrite"],
          ]).flatMap(([source, target]) => {
            const amount = parseNonNegativeCost(prices?.[source!], 1_000_000);
            return amount !== undefined ? [[target, amount]] : [];
          }),
        );
    if (discoveredCost.input === 0 && discoveredCost.output === 0 &&
        prices && ['request', 'image', 'audio', 'web_search', 'internal_reasoning'].some(key => {
          const fee = parseNonNegativeCost(prices[key]);
          return fee !== undefined && fee > 0;
        })) {
      delete discoveredCost.input;
      delete discoveredCost.output;
    }
    const discoveredSource = discoveredMagpieSource(record);
    out.push({
      id,
      ...(inferCopilotChat ? { nativeApiInferred: true as const } : {}),
      ...(discoverOpenRouterImages && isOpenRouter && !discoveredMetadata.mode && outputs.length === 1 && outputs[0] === 'text'
        ? { openRouterTextOnly: true as const } : {}),
      ...(discoveredSource ? { discoveredSource } : {}),
      ...(magpieCatalog ? { opaqueModelId: true as const } : {}),
      ...(serviceTiers || additionalSpeedTiers
        ? { supportsUltrafastMode: declaredSpeedTiers.includes('ultrafast') } : {}),
      discoveredMetadata,
      ...(Object.keys(discoveredCost).length ? { discoveredCost } : {}),
      name,
      ...(discoveredMetadata.contextWindow !== undefined
        ? { contextWindow: discoveredMetadata.contextWindow }
        : {}),
    });
  }
  return out;
}
