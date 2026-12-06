import { parseCopilotAccountUrl } from './copilotAccountUrl.js';
import { discoveredMagpieSource } from './modelSource.js';
import {
  pickModelMetadata,
  type DiscoveredModel,
  type ModelMetadata,
} from "./modelMetadataLayers.js";

/** Public OpenAI's ID-only catalog omits the endpoint required by these models. */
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
      // The translation session has its own endpoint and cannot run a voice-agent session.
      return { mode: 'realtime', nativeApi: null, modalities: { input: ['audio'], output: ['audio', 'text'] } };
    default:
      return undefined;
  }
}

/** The official Copilot account endpoints share one models discovery contract. */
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

/** OpenRouter exposes one unpaginated catalog; Anthropic headers select a rewritten CLI view. */
export function isOpenRouterModelsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === 'https://openrouter.ai' && url.pathname.replace(/\/+$/, '') === '/api/v1/models';
  } catch { return false; }
}

/** Nous Research Inference publishes OpenRouter-compatible USD/token pricing on its official models endpoint. */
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

/** OpenCode Zen/Go publish text token rates directly in USD per 1M tokens under `cost.text`. */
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

/** Only the official, unfiltered OpenHubs endpoint is a complete account inventory. */
export function isOpenHubsModelsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === 'https://openhubs.zhidemai.com'
      && url.pathname.replace(/\/+$/, '') === '/v1/models'
      && !url.search && !url.hash && !url.username && !url.password;
  } catch { return false; }
}

/** AI/ML API lists every endpoint type (images, video, Responses, Messages) in one catalog. */
export function isAimlapiModelsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.origin === 'https://api.aimlapi.com'
      && url.pathname.replace(/\/+$/, '') === '/v1/models'
      && !url.hash && !url.username && !url.password;
  } catch { return false; }
}

/** OpenCode Zen and Go document MIME entries as accepted types, unlike generic relays
 * which can list formats even when image input is disabled (#11446).
 */
function openCodeModelsChannel(value: string | undefined): "zen" | "go" | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.origin !== 'https://opencode.ai' || url.username || url.password) return;
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '/zen/go/v1/models' || path === '/inference/go/v1/models') return 'go';
    if (path === '/zen/v1/models' || path === '/inference/v1/models') return 'zen';
  } catch { return undefined; }
}

/** Keep internal coarse modalities; document MIME types do not imply vision. */
function openCodeModalities(value: unknown, declaredImageInput: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const normalize = (list: unknown) => {
    if (!Array.isArray(list) || list.length > 16 || !list.every(item => typeof item === 'string')) return list;
    return [...new Set(list.flatMap((item: string) => {
      const mime = /^(image|audio|video)\/[a-z0-9.+-]+$/.exec(item);
      if (mime) return [mime[1]];
      // Non-media MIME (e.g. application/pdf) has no internal modality.
      return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(item) ? [] : [item];
    }))];
  };
  const record = value as Record<string, unknown>;
  const input = normalize(record.input);
  return {
    ...record,
    // Keep every consumer consistent with the winning explicit capability flag.
    input: declaredImageInput === false && Array.isArray(input)
      ? input.filter(modality => modality !== 'image') : input,
    output: normalize(record.output),
  };
}

/** Token strings are decimal counts, not abbreviations, units or JS numeric expressions. */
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

/** Codex manifests use { effort, description }; Sub2API's Grok list uses { value, label }.
 * Missing/malformed lists remain unknown; an explicit empty or none-only list stays empty.
 */
function declaredReasoningEfforts(value: unknown, key: "effort" | "value") {
  if (!Array.isArray(value)) return undefined;
  const levels = value.map((level: unknown) =>
    typeof level === "string" ? level
      : level && typeof level === "object" ? (level as Record<string, unknown>)[key]
        : undefined,
  );
  return pickModelMetadata({ efforts: [...new Set(levels.filter(level => level !== "none"))] }).efforts;
}

/**
 * 解析 OpenAI / Anthropic「列模型」响应的三种形状（`{data:[{id}]}` / `{models:[{id|slug}]}` /
 * 字符串数组）为去重后的 `{id, name, contextWindow?}[]`；无法识别返回 null。显示名优先取
 * 条目的 `display_name`（Anthropic 形状）/ `name` 字段，缺省回退 id。
 * contextWindow 尽力从常见字段读取（OpenRouter `context_length` / 通用 `context_window` /
 * Moonshot 等 `max_context_length` / Anthropic 兼容端点 `max_input_tokens`，以及十进制整数字符串；与
 * model-discovery/anthropic.ts 认的字段对齐），无或非法时缺省——缺省的模型仍会
 * 回落保守默认(#386)。
 * 纯函数——OAuth 自动发现（本模块）与 API key 表单「获取模型列表」（provider-model-fetch）共用。
 */
export function parseModelsListResponse(
  json: unknown,
  sourceUrl?: string,
): DiscoveredModel[] | null {
  // OpenHubs can return HTTP 200 with a business error and an empty data array.
  // Such a failure must never clear the wizard's offline recommendations.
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
    const o = json as { data?: unknown; models?: unknown };
    if (Array.isArray(o.data)) return o.data;
    if (Array.isArray(o.models)) return o.models;
    return null;
  })();
  if (!list) return null;
  const glmModels = /^https:\/\/open\.bigmodel\.cn\/api\/paas\/v4\/models\/?(?:\?[^#]*)?$/.test(sourceUrl ?? '');
  const copilot = sourceUrl && copilotModelsUrl(sourceUrl);
  const magpieCatalog = list.some(item => !!item && typeof item === "object" && !!discoveredMagpieSource(item as Record<string, unknown>));
  const openCode = openCodeModelsChannel(sourceUrl);
  const aimlapi = sourceUrl !== undefined && isAimlapiModelsUrl(sourceUrl);
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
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
    // Conversational Gemini Live models expose `bidiGenerateContent` instead of `generateContent`.
    // Exclude dedicated translation streams (`*-translate*`) from conversational voice discovery.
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
    // The same id repeats once per endpoint type; only Chat Completions rows run through
    // the preset's openai-chat runtime. Filter before de-duplication so order does not matter.
    if (aimlapi && (item as { type?: unknown } | null)?.type !== 'openai/chat-completions') continue;
    if (!id || seen.has(id)) continue;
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
    const aimlapiName = aimlapi ? (item as { info?: { name?: unknown } }).info?.name : undefined;
    const name = google && typeof google.displayName === 'string' ? google.displayName :
      typeof aimlapiName === 'string' && aimlapiName.length > 0 ? aimlapiName :
      rec && typeof rec.display_name === "string" && rec.display_name.length > 0
        ? rec.display_name
        : rec && typeof rec.name === "string" && rec.name.length > 0
          ? rec.name
          : id;
    // OpenCode-compatible catalogs report token limits in a nested object (#8867).
    // Validate each field before using it as a fallback for existing flat formats.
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
          aimlapi ? (item as { info?: { contextLength?: unknown } }).info?.contextLength : undefined,
        ].map(value => contextTokens(value, true)).find(value => value !== undefined)
      : undefined;
    const record =
      item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const info = record.model_info && typeof record.model_info === 'object'
      ? record.model_info as Record<string, unknown> : {};
    const capabilities = record.capabilities && typeof record.capabilities === 'object'
      ? record.capabilities as Record<string, unknown> : {};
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
    const declaredImageInput = record.supports_image_input ?? info.supports_vision ?? capabilities.vision;
    const modalities = openCode ? openCodeModalities(rawModalities, declaredImageInput) : rawModalities;
    const inputModalities = (modalities as { input?: unknown } | undefined)?.input ?? record.input_modalities;
    const contextWindowMax = contextTokens(record.max_context_window ?? record.contextWindowMax);
    const serviceTiers = record.service_tiers;
    const additionalSpeedTiers = record.additional_speed_tiers;
    const declaredSpeedTiers = [
      ...(Array.isArray(serviceTiers) ? serviceTiers.map(tier => tier?.id) : []),
      ...(Array.isArray(additionalSpeedTiers) ? additionalSpeedTiers : []),
    ];
    const isVercel = sourceUrl !== undefined && (() => {
      try { const url = new URL(sourceUrl); return url.origin === 'https://ai-gateway.vercel.sh'
        && url.pathname.replace(/\/+$/, '') === '/v1/models'; } catch { return false; }
    })();
    // Vercel marks image/video/etc. as type, but Cindy chat import only executes language models.
    // Keep them out of the picker instead of saving a mode that later disappears from every list.
    if (isVercel && record.type !== undefined && record.type !== 'language') continue;
    // ElevenLabs /v1/models (and compatible relays) declares TTS with a boolean,
    // not mode. Match the response contract, never a model-name prefix or a transport API.
    // Explicit false must replace an earlier TTS snapshot without inventing a chat/STT capability.
    const elevenLabsMode = record.model_id === id && typeof record.can_do_text_to_speech === 'boolean'
      ? record.can_do_text_to_speech ? 'audio_speech' : 'other'
      : undefined;
    // OpenRouter separates TTS (`speech`) from audio-capable chat (`audio`).
    // This is its catalog contract, not a generic inference from model names.
    const openRouterSpeech = sourceUrl !== undefined && isOpenRouterModelsUrl(sourceUrl)
      && Array.isArray(architecture?.output_modalities)
      && architecture.output_modalities.includes('speech');
    const copilotApi = copilot ? copilotEndpointApi(record.supported_endpoints) : undefined;
    const glmRealtime = glmModels && id === 'glm-realtime-flash';
    const liveRealtime = glmRealtime || googleLive;
    const discoveredMetadata = { ...nestedLimits, ...pickModelMetadata(record), ...pickModelMetadata({
      nativeApi: record.nativeApi !== undefined ? record.nativeApi
        : record.native_api !== undefined ? record.native_api : copilotApi,
      ...([aimlapiName, rec?.display_name, rec?.name, google?.displayName].some(
        (value) => typeof value === "string" && value.trim().length > 0,
      )
        ? { name }
        : {}),
      mode: record.mode ?? info.mode ?? (liveRealtime ? 'realtime' : undefined) ?? elevenLabsMode ?? (openRouterSpeech ? 'audio_speech' : undefined) ??
        (isVercel && record.type === 'language' ? 'chat' : isVercel ? record.type : undefined),
      modalities: modalities ?? (liveRealtime && (record.mode ?? info.mode ?? 'realtime') === 'realtime'
        ? { input: ['audio', 'text'], output: ['audio', 'text'] } : undefined),
      officialDocs: record.officialDocs,
      description: record.description,
      group: record.group,
      contextWindow:
        rawWindow ?? contextTokens(info.max_input_tokens) ?? contextTokens(record.contextWindow),
      contextWindowMax,
      maxOutputTokens:
        record.max_output_tokens ?? info.max_output_tokens ?? google?.outputTokenLimit ??
        record.maxOutputTokens ??
        (isVercel ? record.max_tokens : undefined) ??
        (record.top_provider as Record<string, unknown> | undefined)
          ?.max_completion_tokens,
      supportsReasoning: goReasoning?.supported,
      reasoningOffEffort: goReasoning?.supported === true && goEfforts !== undefined &&
        Array.isArray(goReasoning.effort) && goReasoning.effort.includes("none") ? "none" : undefined,
      efforts:
        goEfforts ??
        reasoning?.supportedEfforts ??
        (Array.isArray(reasoning?.supported_efforts)
          ? reasoning.supported_efforts.filter((value) => value !== "none")
          : undefined) ??
        record.supported_efforts ??
        declaredReasoningEfforts(record.supported_reasoning_levels, "effort") ??
        (record.supportsReasoningEffort === false
          ? [] : declaredReasoningEfforts(record.reasoningEfforts, "value")) ??
        (isVercel && Array.isArray(record.reasoning_options)
          ? record.reasoning_options.find((option: unknown) =>
              option && typeof option === 'object' && (option as { type?: unknown }).type === 'effort')?.values
          : undefined) ??
        // Parameter inventories can be incomplete; absence is not a denial.
        (record.reasoning === false || info.supports_reasoning === false
          ? [] : undefined),
      supportsToolCalls: Array.isArray(record.supported_parameters)
        ? record.supported_parameters.includes("tools")
        : info.supports_function_calling ?? capabilities.trained_for_tool_use ?? (googleLive ? true : undefined),
      reasoningRequired: reasoning?.required ?? reasoning?.mandatory,
      defaultEffort: rawDefault === "none" ? null : rawDefault,
      supportsFastMode: record.supports_fast_mode ?? record.supportsServiceTier ??
        (Array.isArray(serviceTiers) && serviceTiers.every(tier =>
          tier && typeof tier === 'object' && typeof tier.id === 'string')
          ? declaredSpeedTiers.some(tier => tier === 'priority' || tier === 'fast')
          : Array.isArray(additionalSpeedTiers)
            ? additionalSpeedTiers.includes('fast') : undefined),
      supportsImageInput:
        declaredImageInput ??
        (Array.isArray(inputModalities) && inputModalities.every(value => typeof value === 'string')
          ? inputModalities.includes("image")
          : undefined),
    }) };
    // Check the normalized pair so every spelling (including model_info) obeys
    // the same capacity constraint, without discarding the valid working window.
    if (discoveredMetadata.contextWindowMax !== undefined &&
      discoveredMetadata.contextWindow !== undefined &&
      discoveredMetadata.contextWindowMax < discoveredMetadata.contextWindow) {
      delete discoveredMetadata.contextWindowMax;
    }
    // OpenRouter speech pricing is per character or generated second, not per token.
    // Do not project it into the chat cost fields. Other OpenRouter/Nous/Vercel/Magpie entries
    // document USD per token and OpenCode documents USD per 1M tokens under `cost.text`;
    // never apply those units to arbitrary proxies.
    const isOpenRouter = sourceUrl !== undefined && isOpenRouterModelsUrl(sourceUrl);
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
      !speechPricing &&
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
    const discoveredSource = discoveredMagpieSource(record);
    out.push({
      id,
      ...(discoveredSource ? { discoveredSource } : {}),
      ...(magpieCatalog ? { opaqueModelId: true as const } : {}),
      ...(Array.isArray(serviceTiers) || Array.isArray(additionalSpeedTiers)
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
