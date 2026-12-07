/** Shared identity for model-specific voice preferences. */
export function voiceModelKey(model: {
  providerId?: string;
  agent?: string;
  modelId?: string;
  id?: string;
}): string {
  return JSON.stringify([model.providerId ?? 'xd', model.agent ?? '', model.modelId ?? model.id]);
}

export type RemoteVoiceCallTurn = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: number;
  failed?: true;
};

export type RemoteVoiceCallHandoff = {
  id: string;
  inputId: string;
  text: string;
  state: 'sending' | 'accepted' | 'failed' | 'completed';
};

/** Structurally identical to `@cindy/maker-shared/voice-call-record`'s `VoiceCallRecord`. */
export type RemoteVoiceCallRecord = {
  callId: string;
  startedAt: number;
  endedAt?: number;
  turns: RemoteVoiceCallTurn[];
  handoffs: RemoteVoiceCallHandoff[];
};

/**
 * Remote companion realtime voice call control & audio uplink channel (controller → host).
 *
 * Same-account only: desktop dispatch rejects shared-task guests and provider-share
 * guests with CHANNEL_NOT_ALLOWED. All model credentials (Cindy AI Gateway / BYOK)
 * stay exclusively in Desktop Main; raw `voice-conversation:*` Electron IPC channels
 * are never exposed to device-link.
 */
export const DL_VOICE_CALL_CHANNEL = 'device-link:voice:call';

/**
 * Remote companion realtime voice call event & downlink audio push channel (host → controller).
 * Carries live transcript updates, call-record snapshots, reconnect status, and 24 kHz PCM16
 * audio chunks directly to the owning mobile controller.
 */
export const DL_VOICE_CALL_EVENT_CHANNEL = 'device-link:voice:call:event';

/** Maximum raw PCM16 bytes per uplink audio frame (1 second of 16 kHz mono PCM16). */
export const REMOTE_VOICE_CALL_AUDIO_MAX_BYTES = 32_000;
/** Maximum base64 length corresponding to REMOTE_VOICE_CALL_AUDIO_MAX_BYTES. */
export const REMOTE_VOICE_CALL_AUDIO_MAX_BASE64_CHARS = 44_000;
/** Keepalive interval sent by mobile while a remote call is open (including while muted). */
export const REMOTE_VOICE_CALL_PING_INTERVAL_MS = 15_000;
/** Host watchdog timeout when no uplink audio, control frame, or ping arrives from the controller. */
export const REMOTE_VOICE_CALL_IDLE_TIMEOUT_MS = 45_000;
/** Mobile invoke timeout budgets for remote voice call operations. */
export const REMOTE_REPLY_SEGMENT_TIMEOUT_MS = 45_000;
export const REMOTE_VOICE_CALL_START_TIMEOUT_MS = 30_000;
export const REMOTE_VOICE_CALL_AUDIO_TIMEOUT_MS = 8_000;

/** Dedicated Cindy AI Gateway hidden realtime aliases. */
export const REMOTE_CINDY_REALTIME_MODEL_ID = 'cindy/realtime';
export const REMOTE_CINDY_REALTIME_PRO_MODEL_ID = 'cindy/realtime-pro';

export type RemoteVoiceCallMode = 'realtime' | 'speech';
export type RemoteVoiceCallRealtimeTier = 'standard' | 'pro';
export type RemoteVoiceCallTierVoicePreference = {
  voice?: string;
  speed?: number;
};

export type RemoteVoiceCallProtocol =
  | 'openai-realtime'
  | 'qwen-audio-realtime'
  | 'glm-realtime'
  | 'gemini-live';

export type RemoteVoiceCallSpeechProtocol =
  | 'openai'
  | 'elevenlabs'
  | 'minimax'
  | 'qwen-tts'
  | 'dashscope-tts';

export type RemoteVoiceCallAgentKind = 'claude-code' | 'codex' | 'pi';

export type RemoteVoiceCallVoiceOption = {
  id: string;
  name: string;
};

export type RemoteVoiceCallPerMinuteEstimate = {
  currency: 'CNY' | 'USD';
  min: number;
  max: number;
  rangeLabel: string;
  source?: 'live' | 'fallback';
};

export type RemoteVoiceCallModelOption = {
  id: string;
  name: string;
  providerId: string;
  providerName: string;
  agent?: RemoteVoiceCallAgentKind;
  protocol?: RemoteVoiceCallProtocol;
  protocolLocked: boolean;
  pickerVisible?: boolean;
  /** Append-only server-recommended tier (`standard` / `pro`) for Cindy AI Gateway models. */
  recommendedTier?: RemoteVoiceCallRealtimeTier;
  systemVoices: RemoteVoiceCallVoiceOption[];
  /** On guide-aware hosts, null means the model uses the server's default settings. */
  realtimeVoice?: { defaultVoiceId: string; speed?: { min: number; max: number; default: number } } | null;
  /** Append-only optional live per-minute estimate computed by the Desktop host. */
  estimatedPerMinute?: RemoteVoiceCallPerMinuteEstimate;
};

export type RemoteVoiceCallSpeechModelOption = {
  id: string;
  name: string;
  providerId: string;
  providerName: string;
  agent?: RemoteVoiceCallAgentKind;
  protocol?: RemoteVoiceCallSpeechProtocol;
  protocolLocked: boolean;
  pickerVisible?: boolean;
  defaultVoice?: string;
  speedRange?: { min: number; max: number } | null;
  voices?: RemoteVoiceCallVoiceOption[];
};

export type RemoteVoiceCallSelection = {
  mode: 'realtime';
  providerId: string;
  agent?: RemoteVoiceCallAgentKind;
  modelId: string;
  voice: string;
  protocol: RemoteVoiceCallProtocol;
  /** Optional OpenAI Realtime native `audio.output.speed` (0.25–1.5). */
  speed?: number;
};

export type RemoteVoiceCallSpeechSelection = {
  mode?: 'speech';
  providerId?: string;
  agent?: RemoteVoiceCallAgentKind;
  modelId: string;
  protocol?: RemoteVoiceCallSpeechProtocol;
  voice: string;
  speed?: number;
};

export type RemoteVoiceCallCompanionOverride = {
  mode?: RemoteVoiceCallMode;
  realtimeVoice?: string;
  realtimeProtocol?: RemoteVoiceCallProtocol;
  realtimeModelKey?: string;
  speechVoice?: string;
  speechModelKey?: string;
  speechProtocol?: RemoteVoiceCallSpeechProtocol;
};

export type RemoteVoiceCallSettingsResult = {
  models: RemoteVoiceCallModelOption[];
  selection: RemoteVoiceCallSelection | null;
  previousSelection: RemoteVoiceCallSelection | null;
  resolvedDefault: RemoteVoiceCallSelection | null;
  /** Append-only v2 fields for unified global voice settings & speech mode. */
  speechModels?: RemoteVoiceCallSpeechModelOption[];
  globalMode?: RemoteVoiceCallMode;
  globalModeCustomized?: boolean;
  /** Append-only v3 fields for server-switchable 2-tier realtime defaults + custom mode. */
  globalRealtimeTier?: RemoteVoiceCallRealtimeTier;
  globalRealtimeTierCustomized?: boolean;
  globalRealtimeTierVoicePreferences?: Partial<
    Record<RemoteVoiceCallRealtimeTier, RemoteVoiceCallTierVoicePreference>
  >;
  globalRealtimeSelection?: RemoteVoiceCallSelection | null;
  globalSpeechSelection?: RemoteVoiceCallSpeechSelection | null;
  resolvedSpeechDefault?: RemoteVoiceCallSpeechSelection | null;
  sentencePlayback?: boolean;
  sentencePlaybackCustomized?: boolean;
  openingGreeting?: boolean;
  openingGreetingCustomized?: boolean;
  playInteractionSound?: boolean;
  companionOverride?: RemoteVoiceCallCompanionOverride | null;
  effectiveMode?: RemoteVoiceCallMode;
  voiceOverrideFallback?: boolean;
};

export type RemoteVoiceCallVoicesResult = {
  voices: RemoteVoiceCallVoiceOption[];
  source: 'provider' | 'reference' | 'mixed' | 'manual';
  truncated?: boolean;
  customVoicesUnavailable?: boolean;
};

export type RemoteVoiceCallPlaybackPosition = {
  itemId: string;
  playedMs: number;
};

export type RemoteVoiceCallRequest =
  | {
      op: 'probe';
      botId?: string;
      sessionId: string;
    }
  | {
      op: 'get-settings';
      botId?: string;
    }
  | {
      op: 'get-voices';
      providerId?: string;
      agent?: RemoteVoiceCallAgentKind;
      modelId: string;
      protocol?: RemoteVoiceCallSpeechProtocol;
    }
  | {
      op: 'set-settings';
      botId: string;
      selection: RemoteVoiceCallSelection | null;
    }
  | {
      op: 'set-settings';
      botId: string;
      override: RemoteVoiceCallCompanionOverride | null;
    }
  | {
      op: 'set-settings';
      scope: 'global';
      mode?: RemoteVoiceCallMode | null;
      realtimeTier?: RemoteVoiceCallRealtimeTier | null;
      realtimeTierVoice?: RemoteVoiceCallTierVoicePreference | null;
      realtimeSelection?: RemoteVoiceCallSelection | null;
      speechSelection?: RemoteVoiceCallSpeechSelection | null;
      sentencePlayback?: boolean | null;
      openingGreeting?: boolean | null;
      playInteractionSound?: boolean;
    }
  | { op: 'open-reply'; callId: string; sessionId: string; botId?: string; messageId: string }
  | { op: 'read-segment'; callId: string; index: number }
  | {
      op: 'start';
      callId: string;
      botId?: string;
      sessionId: string;
      locale?: string;
    }
  | {
      op: 'play-opening-greeting';
      callId: string;
    }
  | {
      op: 'audio';
      callId: string;
      inputGeneration: number;
      pcmBase64: string;
    }
  | {
      op: 'finish-utterance';
      callId: string;
    }
  | {
      op: 'set-muted';
      callId: string;
      muted: boolean;
    }
  | {
      op: 'interrupt';
      callId: string;
      position?: RemoteVoiceCallPlaybackPosition;
      throughResponse?: number;
    }
  | {
      op: 'set-question';
      callId: string;
      pending: boolean;
    }
  | {
      op: 'ping';
      callId: string;
    }
  | {
      op: 'end';
      callId: string;
    };

export type RemoteVoiceCallUnavailableReason =
  | 'busy'
  | 'model_unavailable'
  | 'invalid_companion'
  | 'invalid_session'
  | 'changing_account';

export type RemoteVoiceCallProbeResult = {
  readAloud?: boolean;
  available: boolean;
  reason?: RemoteVoiceCallUnavailableReason;
  mode?: RemoteVoiceCallMode;
  modelName?: string;
  voice?: string;
  protocol?: string;
};

export type RemoteVoiceCallStartResult = {
  callId: string;
  inputGeneration: number;
  mode?: RemoteVoiceCallMode;
  protocol: string;
  modelName: string;
  voice: string;
  /** Append-only host preferences for entry sound cues & spoken opening greeting. */
  playInteractionSound?: boolean;
  openingGreeting?: boolean;
};

export type RemoteVoiceCallOpeningGreetingResult = {
  played: boolean;
  text?: string;
};

export type RemoteVoiceCallSetMutedResult = {
  inputGeneration: number;
};

export type RemoteVoiceCallWireEvent =
  | { type: 'call-record'; record: RemoteVoiceCallRecord }
  | { type: 'draft'; text: string }
  | { type: 'utterance'; id: string; text: string }
  | { type: 'realtime-input-start'; itemId: string }
  | { type: 'realtime-utterance'; itemId: string; text: string; question: boolean }
  | { type: 'realtime-thinking' }
  | { type: 'realtime-interrupt'; throughResponse: number }
  | {
      type: 'realtime-audio-chunk';
      itemId: string;
      seq: number;
      pcmBase64: string;
      sampleRate: number;
      done: boolean;
    }
  | { type: 'realtime-reconnecting'; attempt: number; maxAttempts: number }
  | { type: 'realtime-reconnected' }
  | { type: 'speaker-filtered' }
  | { type: 'error'; text: string }
  | { type: 'ended' };

export type RemoteVoiceCallPushPayload = {
  callId: string;
  inputGeneration?: number;
  event: RemoteVoiceCallWireEvent;
};

function boundedNonEmptyString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return trimmed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const VALID_VOICE_PROTOCOLS = new Set<string>([
  'openai-realtime',
  'qwen-audio-realtime',
  'glm-realtime',
  'gemini-live',
]);
const VALID_SPEECH_PROTOCOLS = new Set<string>([
  'openai',
  'elevenlabs',
  'minimax',
  'qwen-tts',
  'dashscope-tts',
]);
const VALID_VOICE_MODES = new Set<string>(['realtime', 'speech']);
const VALID_REALTIME_TIERS = new Set<string>(['standard', 'pro']);
const VALID_VOICE_AGENTS = new Set<string>(['claude-code', 'codex', 'pi']);

function parseRemoteTierVoicePreference(raw: unknown): RemoteVoiceCallTierVoicePreference | null {
  if (!isPlainRecord(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (key !== 'voice' && key !== 'speed') return null;
  }
  let voice: string | undefined;
  if (raw.voice !== undefined) {
    const parsed = parseRemoteVoiceId(raw.voice);
    if (!parsed) return null;
    voice = parsed;
  }
  let speed: number | undefined;
  if (raw.speed !== undefined) {
    if (
      typeof raw.speed !== 'number' ||
      !Number.isFinite(raw.speed) ||
      raw.speed < 0.01 ||
      raw.speed > 10
    ) {
      return null;
    }
    speed = raw.speed;
  }
  if (voice === undefined && speed === undefined) return null;
  return {
    ...(voice !== undefined ? { voice } : {}),
    ...(speed !== undefined ? { speed } : {}),
  };
}

function parseRemoteVoiceId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 128) return null;
  const voice = value.trim();
  if (!voice) return null;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127 || char === '/' || char === '\\') return null;
  }
  return voice;
}

function parseRemoteSpeechSelection(raw: unknown): RemoteVoiceCallSpeechSelection | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.mode !== undefined && raw.mode !== 'speech') return null;
  const modelId = boundedNonEmptyString(raw.modelId, 256);
  const voice = parseRemoteVoiceId(raw.voice);
  if (!modelId || !voice) return null;
  let providerId: string | undefined;
  if (raw.providerId !== undefined) {
    const parsed = boundedNonEmptyString(raw.providerId, 256);
    if (!parsed) return null;
    providerId = parsed;
  }
  let protocol: RemoteVoiceCallSpeechProtocol | undefined;
  if (raw.protocol !== undefined) {
    if (typeof raw.protocol !== 'string' || !VALID_SPEECH_PROTOCOLS.has(raw.protocol)) return null;
    protocol = raw.protocol as RemoteVoiceCallSpeechProtocol;
  }
  if ((providerId === undefined || providerId === 'xd') && protocol !== undefined && protocol !== 'openai') {
    return null;
  }
  let agent: RemoteVoiceCallAgentKind | undefined;
  if (raw.agent !== undefined) {
    if (typeof raw.agent !== 'string' || !VALID_VOICE_AGENTS.has(raw.agent)) return null;
    agent = raw.agent as RemoteVoiceCallAgentKind;
  }
  if (providerId !== undefined && providerId !== 'xd' && !agent) return null;
  if ((providerId === undefined || providerId === 'xd') && agent !== undefined) return null;
  let speed: number | undefined;
  if (raw.speed !== undefined) {
    if (typeof raw.speed !== 'number' || !Number.isFinite(raw.speed) || raw.speed < 0.25 || raw.speed > 4) {
      return null;
    }
    speed = Math.round(raw.speed * 100) / 100;
  }
  return {
    ...(raw.mode === 'speech' ? { mode: 'speech' as const } : {}),
    ...(providerId ? { providerId } : {}),
    ...(agent ? { agent } : {}),
    modelId,
    ...(protocol ? { protocol } : {}),
    voice,
    ...(speed !== undefined ? { speed } : {}),
  };
}

function parseRemoteCompanionOverride(raw: unknown): RemoteVoiceCallCompanionOverride | null {
  if (!isPlainRecord(raw)) return null;
  let mode: RemoteVoiceCallMode | undefined;
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !VALID_VOICE_MODES.has(raw.mode)) return null;
    mode = raw.mode as RemoteVoiceCallMode;
  }
  let realtimeVoice: string | undefined;
  if (raw.realtimeVoice !== undefined) {
    const parsed = parseRemoteVoiceId(raw.realtimeVoice);
    if (!parsed) return null;
    realtimeVoice = parsed;
  }
  let realtimeProtocol: RemoteVoiceCallProtocol | undefined;
  if (raw.realtimeProtocol !== undefined) {
    if (typeof raw.realtimeProtocol !== 'string' || !VALID_VOICE_PROTOCOLS.has(raw.realtimeProtocol)) {
      return null;
    }
    if (realtimeVoice) realtimeProtocol = raw.realtimeProtocol as RemoteVoiceCallProtocol;
  }
  let realtimeModelKey: string | undefined;
  if (raw.realtimeModelKey !== undefined) {
    const parsed = boundedNonEmptyString(raw.realtimeModelKey, 512);
    if (!parsed) return null;
    if (realtimeVoice) realtimeModelKey = parsed;
  }
  let speechVoice: string | undefined;
  if (raw.speechVoice !== undefined) {
    const parsed = parseRemoteVoiceId(raw.speechVoice);
    if (!parsed) return null;
    speechVoice = parsed;
  }
  let speechModelKey: string | undefined;
  if (raw.speechModelKey !== undefined) {
    const parsed = boundedNonEmptyString(raw.speechModelKey, 512);
    if (!parsed) return null;
    if (speechVoice) speechModelKey = parsed;
  }
  let speechProtocol: RemoteVoiceCallSpeechProtocol | undefined;
  if (raw.speechProtocol !== undefined) {
    if (typeof raw.speechProtocol !== 'string' || !VALID_SPEECH_PROTOCOLS.has(raw.speechProtocol)) {
      return null;
    }
    if (speechVoice) speechProtocol = raw.speechProtocol as RemoteVoiceCallSpeechProtocol;
  }
  return {
    ...(mode ? { mode } : {}),
    ...(realtimeVoice ? { realtimeVoice } : {}),
    ...(realtimeProtocol ? { realtimeProtocol } : {}),
    ...(realtimeModelKey ? { realtimeModelKey } : {}),
    ...(speechVoice ? { speechVoice } : {}),
    ...(speechModelKey ? { speechModelKey } : {}),
    ...(speechProtocol ? { speechProtocol } : {}),
  };
}

function parseRemoteVoiceCallSelection(raw: unknown): RemoteVoiceCallSelection | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.mode !== 'realtime') return null;
  const providerId = boundedNonEmptyString(raw.providerId, 256);
  const modelId = boundedNonEmptyString(raw.modelId, 256);
  const voice = providerId === 'xd' && raw.voice === '' ? '' : boundedNonEmptyString(raw.voice, 256);
  const protocol = typeof raw.protocol === 'string' && VALID_VOICE_PROTOCOLS.has(raw.protocol)
    ? (raw.protocol as RemoteVoiceCallProtocol)
    : null;
  if (!providerId || !modelId || voice === null || !protocol) return null;
  if (/[\r\n\0]/.test(voice)) return null;
  const rawSpeed = raw.speed;
  let speed: number | undefined;
  if (rawSpeed !== undefined) {
    if (
      protocol !== 'openai-realtime' ||
      typeof rawSpeed !== 'number' ||
      !Number.isFinite(rawSpeed) ||
      rawSpeed < (providerId === 'xd' ? 0.01 : 0.25) ||
      rawSpeed > (providerId === 'xd' ? 10 : 1.5)
    ) {
      return null;
    }
    speed = providerId === 'xd' ? rawSpeed : Math.round(rawSpeed * 100) / 100;
  }
  if (providerId === 'xd') {
    if (raw.agent !== undefined || protocol !== 'openai-realtime') return null;
    return {
      mode: 'realtime',
      providerId,
      modelId,
      voice,
      protocol,
      ...(speed !== undefined ? { speed } : {}),
    };
  }
  const agent =
    typeof raw.agent === 'string' && VALID_VOICE_AGENTS.has(raw.agent)
      ? (raw.agent as RemoteVoiceCallAgentKind)
      : null;
  if (!agent) return null;
  return {
    mode: 'realtime',
    providerId,
    agent,
    modelId,
    voice,
    protocol,
    ...(speed !== undefined ? { speed } : {}),
  };
}

/** Validate a controller → host remote voice call invoke request. */
export function parseRemoteVoiceCallRequest(raw: unknown): RemoteVoiceCallRequest | null {
  if (!isPlainRecord(raw) || typeof raw.op !== 'string') return null;
  switch (raw.op) {
    case 'probe': {
      const sessionId = boundedNonEmptyString(raw.sessionId, 256);
      if (!sessionId) return null;
      if (raw.botId !== undefined) {
        const botId = boundedNonEmptyString(raw.botId, 256);
        if (!botId) return null;
        return { op: 'probe', botId, sessionId };
      }
      return { op: 'probe', sessionId };
    }
    case 'get-settings': {
      if (raw.botId !== undefined) {
        const botId = boundedNonEmptyString(raw.botId, 256);
        if (!botId) return null;
        return { op: 'get-settings', botId };
      }
      return { op: 'get-settings' };
    }
    case 'get-voices': {
      const modelId = boundedNonEmptyString(raw.modelId, 256);
      if (!modelId) return null;
      let providerId: string | undefined;
      if (raw.providerId !== undefined) {
        const parsed = boundedNonEmptyString(raw.providerId, 256);
        if (!parsed) return null;
        providerId = parsed;
      }
      let agent: RemoteVoiceCallAgentKind | undefined;
      if (raw.agent !== undefined) {
        if (typeof raw.agent !== 'string' || !VALID_VOICE_AGENTS.has(raw.agent)) return null;
        agent = raw.agent as RemoteVoiceCallAgentKind;
      }
      if (providerId !== undefined && providerId !== 'xd' && !agent) return null;
      if ((providerId === undefined || providerId === 'xd') && agent !== undefined) return null;
      let protocol: RemoteVoiceCallSpeechProtocol | undefined;
      if (raw.protocol !== undefined) {
        if (typeof raw.protocol !== 'string' || !VALID_SPEECH_PROTOCOLS.has(raw.protocol)) return null;
        protocol = raw.protocol as RemoteVoiceCallSpeechProtocol;
      }
      return {
        op: 'get-voices',
        modelId,
        ...(providerId ? { providerId } : {}),
        ...(agent ? { agent } : {}),
        ...(protocol ? { protocol } : {}),
      };
    }
    case 'set-settings': {
      if (raw.scope === 'global') {
        const result: Extract<RemoteVoiceCallRequest, { op: 'set-settings'; scope: 'global' }> = {
          op: 'set-settings',
          scope: 'global',
        };
        let hasField = false;
        if ('mode' in raw && raw.mode !== undefined) {
          if (raw.mode === null) {
            result.mode = null;
          } else if (typeof raw.mode === 'string' && VALID_VOICE_MODES.has(raw.mode)) {
            result.mode = raw.mode as RemoteVoiceCallMode;
          } else {
            return null;
          }
          hasField = true;
        }
        if ('realtimeTier' in raw && raw.realtimeTier !== undefined) {
          if (raw.realtimeTier === null) {
            result.realtimeTier = null;
          } else if (
            typeof raw.realtimeTier === 'string' &&
            VALID_REALTIME_TIERS.has(raw.realtimeTier)
          ) {
            result.realtimeTier = raw.realtimeTier as RemoteVoiceCallRealtimeTier;
          } else {
            return null;
          }
          hasField = true;
        }
        if ('realtimeTierVoice' in raw && raw.realtimeTierVoice !== undefined) {
          if (raw.realtimeTierVoice === null) {
            result.realtimeTierVoice = null;
          } else {
            const parsed = parseRemoteTierVoicePreference(raw.realtimeTierVoice);
            if (!parsed) return null;
            result.realtimeTierVoice = parsed;
          }
          hasField = true;
        }
        if ('realtimeSelection' in raw && raw.realtimeSelection !== undefined) {
          if (raw.realtimeSelection === null) {
            result.realtimeSelection = null;
          } else {
            const parsed = parseRemoteVoiceCallSelection(raw.realtimeSelection);
            if (!parsed) return null;
            result.realtimeSelection = parsed;
          }
          hasField = true;
        }
        if ('speechSelection' in raw && raw.speechSelection !== undefined) {
          if (raw.speechSelection === null) {
            result.speechSelection = null;
          } else {
            const parsed = parseRemoteSpeechSelection(raw.speechSelection);
            if (!parsed) return null;
            result.speechSelection = parsed;
          }
          hasField = true;
        }
        if ('sentencePlayback' in raw && raw.sentencePlayback !== undefined) {
          if (raw.sentencePlayback !== null && typeof raw.sentencePlayback !== 'boolean') {
            return null;
          }
          result.sentencePlayback = raw.sentencePlayback;
          hasField = true;
        }
        if ('openingGreeting' in raw && raw.openingGreeting !== undefined) {
          if (raw.openingGreeting !== null && typeof raw.openingGreeting !== 'boolean') {
            return null;
          }
          result.openingGreeting = raw.openingGreeting;
          hasField = true;
        }
        if ('playInteractionSound' in raw && raw.playInteractionSound !== undefined) {
          if (typeof raw.playInteractionSound !== 'boolean') {
            return null;
          }
          result.playInteractionSound = raw.playInteractionSound;
          hasField = true;
        }
        return hasField ? result : null;
      }
      const botId = boundedNonEmptyString(raw.botId, 256);
      if (!botId) return null;
      if ('override' in raw) {
        if (raw.override === null) {
          return { op: 'set-settings', botId, override: null };
        }
        const override = parseRemoteCompanionOverride(raw.override);
        if (!override) return null;
        return { op: 'set-settings', botId, override };
      }
      if (raw.selection === null) {
        return { op: 'set-settings', botId, selection: null };
      }
      const selection = parseRemoteVoiceCallSelection(raw.selection);
      if (!selection) return null;
      return { op: 'set-settings', botId, selection };
    }
    case 'read-segment': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      const index = raw.index;
      if (!callId || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return null;
      return { op: 'read-segment', callId, index };
    }
    case 'open-reply':
    case 'start': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      const sessionId = boundedNonEmptyString(raw.sessionId, 256);
      if (!callId || !sessionId) return null;
      let botId: string | undefined;
      if (raw.botId !== undefined) {
        const parsed = boundedNonEmptyString(raw.botId, 256);
        if (!parsed) return null;
        botId = parsed;
      }
      if (raw.op === 'open-reply') {
        const messageId = boundedNonEmptyString(raw.messageId, 256);
        return messageId ? { op: 'open-reply', callId, sessionId, botId, messageId } : null;
      }
      const locale =
        raw.locale === undefined ? undefined : boundedNonEmptyString(raw.locale, 32) ?? undefined;
      return {
        op: 'start',
        callId,
        ...(botId ? { botId } : {}),
        sessionId,
        ...(locale ? { locale } : {}),
      };
    }
    case 'finish-utterance': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      if (!callId) return null;
      return { op: 'finish-utterance', callId };
    }
    case 'play-opening-greeting': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      if (!callId) return null;
      return { op: 'play-opening-greeting', callId };
    }
    case 'audio': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      if (!callId) return null;
      const inputGeneration = raw.inputGeneration;
      if (
        typeof inputGeneration !== 'number' ||
        !Number.isSafeInteger(inputGeneration) ||
        inputGeneration < 0
      )
        return null;
      if (
        typeof raw.pcmBase64 !== 'string' ||
        !raw.pcmBase64.length ||
        raw.pcmBase64.length > REMOTE_VOICE_CALL_AUDIO_MAX_BASE64_CHARS
      )
        return null;
      return { op: 'audio', callId, inputGeneration, pcmBase64: raw.pcmBase64 };
    }
    case 'set-muted': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      if (!callId || typeof raw.muted !== 'boolean') return null;
      return { op: 'set-muted', callId, muted: raw.muted };
    }
    case 'interrupt': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      if (!callId) return null;
      let position: RemoteVoiceCallPlaybackPosition | undefined;
      if (raw.position !== undefined) {
        if (!isPlainRecord(raw.position)) return null;
        const itemId = boundedNonEmptyString(raw.position.itemId, 128);
        const playedMs = raw.position.playedMs;
        if (
          !itemId ||
          typeof playedMs !== 'number' ||
          !Number.isFinite(playedMs) ||
          playedMs < 0 ||
          playedMs > 3_600_000
        )
          return null;
        position = { itemId, playedMs };
      }
      let throughResponse: number | undefined;
      if (raw.throughResponse !== undefined) {
        if (
          typeof raw.throughResponse !== 'number' ||
          !Number.isSafeInteger(raw.throughResponse) ||
          raw.throughResponse < 0 ||
          raw.throughResponse > 2_000
        )
          return null;
        throughResponse = raw.throughResponse;
      }
      return {
        op: 'interrupt',
        callId,
        ...(position ? { position } : {}),
        ...(throughResponse !== undefined ? { throughResponse } : {}),
      };
    }
    case 'set-question': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      if (!callId || typeof raw.pending !== 'boolean') return null;
      return { op: 'set-question', callId, pending: raw.pending };
    }
    case 'ping': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      if (!callId) return null;
      return { op: 'ping', callId };
    }
    case 'end': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      if (!callId) return null;
      return { op: 'end', callId };
    }
    default:
      return null;
  }
}

/** Validate a host → controller remote voice call push payload. */
export function parseRemoteVoiceCallPushPayload(raw: unknown): RemoteVoiceCallPushPayload | null {
  if (!isPlainRecord(raw)) return null;
  const callId = boundedNonEmptyString(raw.callId, 64);
  if (!callId || !isPlainRecord(raw.event) || typeof raw.event.type !== 'string') return null;
  const inputGeneration =
    typeof raw.inputGeneration === 'number' &&
    Number.isSafeInteger(raw.inputGeneration) &&
    raw.inputGeneration >= 0
      ? raw.inputGeneration
      : undefined;
  const ev = raw.event;
  switch (ev.type) {
    case 'call-record':
      if (!isPlainRecord(ev.record) || typeof ev.record.callId !== 'string') return null;
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: { type: 'call-record', record: ev.record as unknown as RemoteVoiceCallRecord },
      };
    case 'draft':
      if (typeof ev.text !== 'string') return null;
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: { type: 'draft', text: ev.text },
      };
    case 'utterance':
      if (typeof ev.id !== 'string' || typeof ev.text !== 'string') return null;
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: { type: 'utterance', id: ev.id, text: ev.text },
      };
    case 'realtime-input-start':
      if (typeof ev.itemId !== 'string') return null;
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: { type: 'realtime-input-start', itemId: ev.itemId },
      };
    case 'realtime-utterance':
      if (
        typeof ev.itemId !== 'string' ||
        typeof ev.text !== 'string' ||
        typeof ev.question !== 'boolean'
      )
        return null;
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: {
          type: 'realtime-utterance',
          itemId: ev.itemId,
          text: ev.text,
          question: ev.question,
        },
      };
    case 'realtime-thinking':
    case 'realtime-reconnected':
    case 'speaker-filtered':
    case 'ended':
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: { type: ev.type },
      };
    case 'realtime-interrupt':
      if (typeof ev.throughResponse !== 'number' || !Number.isSafeInteger(ev.throughResponse))
        return null;
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: { type: 'realtime-interrupt', throughResponse: ev.throughResponse },
      };
    case 'realtime-audio-chunk':
      if (
        typeof ev.itemId !== 'string' ||
        typeof ev.seq !== 'number' ||
        !Number.isSafeInteger(ev.seq) ||
        ev.seq < 0 ||
        typeof ev.pcmBase64 !== 'string' ||
        typeof ev.sampleRate !== 'number' ||
        !Number.isFinite(ev.sampleRate) ||
        ev.sampleRate <= 0 ||
        typeof ev.done !== 'boolean'
      )
        return null;
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: {
          type: 'realtime-audio-chunk',
          itemId: ev.itemId,
          seq: ev.seq,
          pcmBase64: ev.pcmBase64,
          sampleRate: ev.sampleRate,
          done: ev.done,
        },
      };
    case 'realtime-reconnecting':
      if (
        typeof ev.attempt !== 'number' ||
        !Number.isSafeInteger(ev.attempt) ||
        typeof ev.maxAttempts !== 'number' ||
        !Number.isSafeInteger(ev.maxAttempts)
      )
        return null;
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: {
          type: 'realtime-reconnecting',
          attempt: ev.attempt,
          maxAttempts: ev.maxAttempts,
        },
      };
    case 'error':
      if (typeof ev.text !== 'string') return null;
      return {
        callId,
        ...(inputGeneration !== undefined ? { inputGeneration } : {}),
        event: { type: 'error', text: ev.text },
      };
    default:
      return null;
  }
}
