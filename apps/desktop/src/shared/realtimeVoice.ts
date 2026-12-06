import type { AgentKind } from '@cindy/model-providers';
import type { CindyRealtimePerMinuteEstimate } from '@cindy/maker-shared';
import { GLM_REALTIME_FLASH } from './glmRealtimeDiscovery.js';
import { alibabaSystemVoices } from './alibabaSpeechVoices.js';
import { normalizeSpeechVoiceId, type SpeechVoice } from './voiceConversation.js';

export const CINDY_REALTIME_MODEL_ID = 'cindy/realtime';
export const CINDY_REALTIME_PRO_MODEL_ID = 'cindy/realtime-pro';
export const CINDY_TRANSCRIPTION_MODEL_ID = 'cindy/transcription';

export const REALTIME_VOICE_TIERS = ['standard', 'pro'] as const;
export type RealtimeVoiceTier = (typeof REALTIME_VOICE_TIERS)[number];
export const DEFAULT_REALTIME_VOICE_TIER: RealtimeVoiceTier = 'standard';

export type RealtimeVoiceTierVoicePreference = {
  voice?: string;
  speed?: number;
};

export type RealtimeVoiceTierVoicePreferences = Partial<
  Record<RealtimeVoiceTier, RealtimeVoiceTierVoicePreference>
>;

export function isCindyRealtimeAlias(modelId: string): boolean {
  return modelId === CINDY_REALTIME_MODEL_ID || modelId === CINDY_REALTIME_PRO_MODEL_ID;
}

export function legacyCindyRealtimeAliasTier(
  selection: Pick<RealtimeVoiceSelection, 'providerId' | 'modelId'> | null | undefined,
): RealtimeVoiceTier | undefined {
  if (!selection || selection.providerId !== 'xd') return undefined;
  if (selection.modelId === CINDY_REALTIME_MODEL_ID) return 'standard';
  if (selection.modelId === CINDY_REALTIME_PRO_MODEL_ID) return 'pro';
  return undefined;
}

export function normalizeRealtimeVoiceTier(value: unknown): RealtimeVoiceTier | undefined {
  return value === 'standard' || value === 'pro' ? value : undefined;
}

export function normalizeRealtimeVoiceTierVoicePreference(
  value: unknown,
): RealtimeVoiceTierVoicePreference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== 'voice' && key !== 'speed') return undefined;
  }
  let voice: string | undefined;
  if (raw.voice !== undefined) {
    voice = normalizeSpeechVoiceId(raw.voice);
    if (!voice) return undefined;
  }
  let speed: number | undefined;
  if (raw.speed !== undefined) {
    if (
      typeof raw.speed !== 'number' ||
      !Number.isFinite(raw.speed) ||
      raw.speed < 0.01 ||
      raw.speed > 10
    ) {
      return undefined;
    }
    speed = raw.speed;
  }
  if (voice === undefined && speed === undefined) return undefined;
  return {
    ...(voice !== undefined ? { voice } : {}),
    ...(speed !== undefined ? { speed } : {}),
  };
}

export function normalizeRealtimeTierVoicePreferences(
  value: unknown,
): RealtimeVoiceTierVoicePreferences {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: RealtimeVoiceTierVoicePreferences = {};
  for (const tier of REALTIME_VOICE_TIERS) {
    const entry = normalizeRealtimeVoiceTierVoicePreference(
      (value as Record<string, unknown>)[tier],
    );
    if (entry) result[tier] = entry;
  }
  return result;
}
export const COMPATIBLE_REALTIME_PROTOCOLS = ['openai-realtime', 'qwen-audio-realtime'] as const;
const REALTIME_PROTOCOLS = [...COMPATIBLE_REALTIME_PROTOCOLS, 'glm-realtime', 'gemini-live'] as const;
export type RealtimeProtocol = (typeof REALTIME_PROTOCOLS)[number];
export type GeminiLiveThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';
/** OpenAI Realtime GA native `audio.output.speed` bounds (0.25–1.5). */
export const OPENAI_REALTIME_SPEED_RANGE = { min: 0.25, max: 1.5 } as const;
/** Slightly brisk default output speed for OpenAI Realtime conversational calls. */
export const DEFAULT_OPENAI_REALTIME_SPEED = 1.1;

export function realtimeSpeedRange(
  protocol: RealtimeProtocol,
): { readonly min: number; readonly max: number } | null {
  return protocol === 'openai-realtime' ? OPENAI_REALTIME_SPEED_RANGE : null;
}

export type RealtimeVoiceGuide = {
  voices: Array<SpeechVoice & { language?: string; gender?: string }>;
  defaultVoiceId: string;
  speed?: { min: number; max: number; default: number };
  tools: { supported: boolean };
  inputTranscription: { supported: boolean };
};

export function guidedRealtimeOutput(
  guide: RealtimeVoiceGuide | undefined,
  voice: string,
  speed?: number,
): { voice?: string; speed?: number } {
  if (!guide) return {};
  const range = guide.speed;
  const voiceSupported = guide.voices.some((option) => option.id === voice);
  const voiceCustomized = voice.trim().length > 0;
  return {
    voice: voiceSupported ? voice : guide.defaultVoiceId,
    // A non-empty but unsupported voice means the tier now points at a different
    // vendor's model, so the saved speed belongs to the old model and must not
    // follow. An empty voice means the user never customized it, and a
    // speed-only preference still applies.
    ...(range
      ? {
          speed: voiceCustomized && !voiceSupported
            ? range.default
            : Math.max(range.min, Math.min(range.max, speed ?? range.default)),
        }
      : {}),
  };
}

export type RealtimeVoiceSelection = {
  mode: 'realtime';
  providerId: string;
  agent?: AgentKind;
  modelId: string;
  voice: string;
  protocol: RealtimeProtocol;
  /** Optional OpenAI Realtime native `audio.output.speed` (0.25–1.5). */
  speed?: number;
};
export type RealtimeVoiceModel = {
  id: string;
  name: string;
  providerId: string;
  providerName: string;
  agent?: AgentKind;
  protocol?: RealtimeProtocol;
  protocolLocked: boolean;
  pickerVisible?: boolean;
  /** Server-recommended tier (`standard` / `pro`) when backed by Cindy AI Gateway. */
  recommendedTier?: RealtimeVoiceTier;
  systemVoices?: SpeechVoice[];
  realtimeVoice?: RealtimeVoiceGuide;
  hasCustomVoiceCatalog?: boolean;
  /** Live per-minute cost estimate derived from Gateway pricing when available. */
  estimatedPerMinute?: CindyRealtimePerMinuteEstimate;
};
export type RealtimePlaybackPosition = { itemId: string; playedMs: number };
export type RealtimeVoiceEvent =
  | { type: 'realtime-audio'; itemId: string }
  | { type: 'realtime-interrupt'; throughResponse: number }
  | { type: 'realtime-thinking' }
  | { type: 'realtime-request-rejected' }
  | { type: 'realtime-idle-ended' }
  | { type: 'realtime-input-start'; itemId: string }
  | { type: 'realtime-utterance'; itemId: string; text: string; question: boolean }
  | { type: 'realtime-reconnecting'; attempt: number; maxAttempts: number }
  | { type: 'realtime-reconnected' };

export function normalizeRealtimeVoiceSelection(
  value: unknown,
): RealtimeVoiceSelection | undefined {
  if (!value || typeof value !== 'object') return;
  const v = value as Partial<RealtimeVoiceSelection>;
  const bounded = (s: unknown): s is string =>
    typeof s === 'string' && !!s.trim() && s.length <= 256;
  const gateway = v.providerId === 'xd';
  const voice = gateway && v.voice === '' ? '' : normalizeSpeechVoiceId(v.voice);
  const speed = v.speed;
  const speedRange = REALTIME_PROTOCOLS.includes(v.protocol!)
    ? realtimeSpeedRange(v.protocol!)
    : null;
  if (
    speed !== undefined &&
    (!speedRange ||
      typeof speed !== 'number' ||
      !Number.isFinite(speed) ||
      speed < (gateway ? 0.01 : speedRange.min) ||
      speed > (gateway ? 10 : speedRange.max))
  )
    return;
  if (
    v.mode !== 'realtime' ||
    !bounded(v.providerId) ||
    !bounded(v.modelId) ||
    voice === undefined ||
    !REALTIME_PROTOCOLS.includes(v.protocol!) ||
    (gateway
      ? v.agent !== undefined || v.protocol !== 'openai-realtime'
      : !['codex', 'claude-code', 'pi'].includes(v.agent ?? ''))
  )
    return;
  return {
    mode: 'realtime',
    providerId: v.providerId,
    ...(v.agent ? { agent: v.agent } : {}),
    modelId: v.modelId.trim(),
    voice,
    protocol: v.protocol!,
    ...(speed !== undefined ? { speed: gateway ? speed : Math.round(speed * 100) / 100 } : {}),
  };
}

export function normalizeRealtimeVoicePreferences(
  value: unknown,
): Record<string, RealtimeVoiceSelection> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([id, raw]) => {
      const selection = normalizeRealtimeVoiceSelection(raw);
      return id.trim() && id.length <= 256 && selection ? [[id, selection]] : [];
    }),
  );
}

/** Find the Cindy AI model currently designated for a recommended tier (`standard` / `pro`). */
export function findRecommendedRealtimeTierModel(
  models: readonly RealtimeVoiceModel[],
  tier: RealtimeVoiceTier,
): RealtimeVoiceModel | undefined {
  const tagged =
    models.find(
      (m) =>
        m.providerId === 'xd' &&
        m.recommendedTier === tier &&
        m.pickerVisible !== false &&
        m.protocol !== undefined,
    ) ??
    models.find(
      (m) => m.providerId === 'xd' && m.recommendedTier === tier && m.protocol !== undefined,
    );
  if (tagged) return tagged;
  const legacyAliasId = tier === 'pro' ? CINDY_REALTIME_PRO_MODEL_ID : CINDY_REALTIME_MODEL_ID;
  return models.find(
    (m) => m.providerId === 'xd' && m.id === legacyAliasId && m.protocol !== undefined,
  );
}

/**
 * Resolve the effective default realtime model for a recommended tier, falling back
 * gracefully if Pro is temporarily absent or if only BYOK models are configured.
 */
export function resolveDefaultRealtimeModel(
  models: readonly RealtimeVoiceModel[],
  tier: RealtimeVoiceTier = DEFAULT_REALTIME_VOICE_TIER,
): RealtimeVoiceModel | undefined {
  const direct = findRecommendedRealtimeTierModel(models, tier);
  if (direct) return direct;
  if (tier === 'pro') {
    const standard = findRecommendedRealtimeTierModel(models, 'standard');
    if (standard) return standard;
  }
  return (
    models.find((m) => m.providerId === 'xd' && m.pickerVisible !== false && m.protocol !== undefined) ??
    models.find((m) => m.pickerVisible !== false && m.protocol !== undefined)
  );
}

/** Public presets only. Both 3.1 realtime models accept the union of 3.1 Plus
 * and Flash TTS voices (the Flash catalog includes the four Plus voices).
 * https://help.aliyun.com/zh/model-studio/qwen-audio-realtime-user-guides
 */
export function realtimeSystemVoices(protocol: RealtimeProtocol, modelId: string, baseUrl?: string): SpeechVoice[] {
  if (protocol === 'openai-realtime') {
    return ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse']
      .map(id => ({ id, name: id }));
  }
  if (protocol === 'glm-realtime')
    return ['tongtong', 'female-tianmei', 'male-qn-daxuesheng', 'male-qn-jingying', 'lovely_girl', 'female-shaonv']
      .map(id => ({ id, name: id }));
  if (protocol === 'gemini-live')
    return ['Puck', 'Aoede', 'Kore', 'Zephyr', 'Charon', 'Fenrir', 'Leda', 'Orus', 'Sulafat', 'Achernar']
      .map(id => ({ id, name: id }));
  if (!isQwenRealtimeModel(modelId)) return [];
  if (modelId.startsWith('qwen-audio-3.1-')) {
    return [
      { id: 'longanqian_v3.1', name: 'longanqian_v3.1' },
      ...alibabaSystemVoices('qwen-audio-3.1-tts-flash', 'dashscope-tts', baseUrl),
    ];
  }
  return ['longanqian', 'longanlingxin', 'longanlingxi', 'longanxiaoxin', 'longanlufeng']
    .map(id => ({ id, name: id }));
}

export function isQwenRealtimeModel(id: string): boolean {
  return /^qwen-audio-3\.[01]-realtime-(plus|flash)$/.test(id);
}

// The dedicated translation and transcription services use different sessions.
const OPENAI_CONVERSATIONAL_REALTIME_RE =
  /^gpt-realtime(?:-(?:mini|\d+(?:\.\d+)*(?:-mini)?))?(?:-\d{4}-\d{2}-\d{2})?$|^gpt-4o(?:-mini)?-realtime-preview(?:-\d{4}-\d{2}-\d{2})?$/;

export function isOpenAiConversationalRealtimeModel(
  modelId: string,
  allowNamespace = false,
): boolean {
  const id = allowNamespace && modelId.startsWith('openai/') ? modelId.slice('openai/'.length) : modelId;
  return OPENAI_CONVERSATIONAL_REALTIME_RE.test(id);
}

const GEMINI_CONVERSATIONAL_LIVE_RE =
  /^gemini-[a-z0-9.-]*(?:-live(?:-[a-z0-9.-]+)?|-native-audio(?:-[a-z0-9.-]+)?)$/i;

export function isGeminiConversationalLiveModel(
  modelId: string,
  allowNamespace = false,
): boolean {
  let id = modelId.trim();
  if (id.startsWith('models/')) id = id.slice('models/'.length);
  if (allowNamespace && id.startsWith('google/')) id = id.slice('google/'.length);
  return (
    GEMINI_CONVERSATIONAL_LIVE_RE.test(id) &&
    !/(?:^|-)(?:translate|transcribe|whisper|asr)(?:$|-)/i.test(id)
  );
}

/**
 * Default thinking level for Gemini Live models.
 * `gemini-4-live` and `gemini-3.1-flash-live-preview` support `MINIMAL` (best latency/cost
 * balance while retaining full tool-orchestration accuracy), whereas `gemini-3.8-live`
 * rejects `thinkingLevel` (`1007: Thinking level is not supported for this model.`).
 */
export function defaultGeminiLiveThinkingLevel(
  modelId: string,
): GeminiLiveThinkingLevel | undefined {
  const id = modelId.trim().replace(/^models\//, '').toLowerCase();
  if (/^gemini-3\.8-live(?:$|(?!-extended-thinking))/.test(id)) return undefined;
  if (/^gemini-2\./.test(id)) return undefined;
  return 'MINIMAL';
}

/** An official route fixes the protocol. The Token Plan scope is independent. */
export function officialRealtimeProtocol(base: URL, modelId: string): RealtimeProtocol | undefined {
  if (base.protocol !== 'https:' || base.port) return;
  if (base.hostname === 'api.openai.com') {
    return isOpenAiConversationalRealtimeModel(modelId) ? 'openai-realtime' : undefined;
  }
  if (
    base.hostname === 'generativelanguage.googleapis.com' &&
    /^\/(?:v1(?:beta|alpha)(?:\/openai)?)?\/?$/.test(base.pathname)
  ) {
    return isGeminiConversationalLiveModel(modelId) ? 'gemini-live' : undefined;
  }
  if (base.hostname === 'open.bigmodel.cn' && /^\/api\/paas\/v4\/?$/.test(base.pathname))
    return modelId === GLM_REALTIME_FLASH ? 'glm-realtime' : undefined;
  if (!isQwenRealtimeModel(modelId)) return;
  if (base.hostname === 'token-plan.cn-beijing.maas.aliyuncs.com')
    return modelId === 'qwen-audio-3.0-realtime-plus' ? 'qwen-audio-realtime' : undefined;
  if (
    ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'].includes(base.hostname) ||
    /^(?!token-plan\.)[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(
      base.hostname,
    )
  )
    return 'qwen-audio-realtime';
}
