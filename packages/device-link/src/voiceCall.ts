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
export const REMOTE_VOICE_CALL_START_TIMEOUT_MS = 30_000;
export const REMOTE_VOICE_CALL_AUDIO_TIMEOUT_MS = 8_000;

/** Dedicated Cindy AI Gateway hidden realtime aliases. */
export const REMOTE_CINDY_REALTIME_MODEL_ID = 'cindy/realtime';
export const REMOTE_CINDY_REALTIME_PRO_MODEL_ID = 'cindy/realtime-pro';

export type RemoteVoiceCallProtocol =
  | 'openai-realtime'
  | 'qwen-audio-realtime'
  | 'glm-realtime';

export type RemoteVoiceCallAgentKind = 'claude-code' | 'codex' | 'pi';

export type RemoteVoiceCallVoiceOption = {
  id: string;
  name: string;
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
  systemVoices: RemoteVoiceCallVoiceOption[];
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

export type RemoteVoiceCallSettingsResult = {
  models: RemoteVoiceCallModelOption[];
  selection: RemoteVoiceCallSelection | null;
  previousSelection: RemoteVoiceCallSelection | null;
  resolvedDefault: RemoteVoiceCallSelection | null;
};

export type RemoteVoiceCallPlaybackPosition = {
  itemId: string;
  playedMs: number;
};

export type RemoteVoiceCallRequest =
  | {
      op: 'probe';
      botId: string;
      sessionId: string;
    }
  | {
      op: 'get-settings';
      botId: string;
    }
  | {
      op: 'set-settings';
      botId: string;
      selection: RemoteVoiceCallSelection | null;
    }
  | {
      op: 'start';
      callId: string;
      botId: string;
      sessionId: string;
      locale?: string;
    }
  | {
      op: 'audio';
      callId: string;
      inputGeneration: number;
      pcmBase64: string;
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
  | 'changing_account';

export type RemoteVoiceCallProbeResult = {
  available: boolean;
  reason?: RemoteVoiceCallUnavailableReason;
  modelName?: string;
  voice?: string;
  protocol?: string;
};

export type RemoteVoiceCallStartResult = {
  callId: string;
  inputGeneration: number;
  protocol: string;
  modelName: string;
  voice: string;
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
]);
const VALID_VOICE_AGENTS = new Set<string>(['claude-code', 'codex', 'pi']);

function parseRemoteVoiceCallSelection(raw: unknown): RemoteVoiceCallSelection | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.mode !== 'realtime') return null;
  const providerId = boundedNonEmptyString(raw.providerId, 256);
  const modelId = boundedNonEmptyString(raw.modelId, 256);
  const voice = boundedNonEmptyString(raw.voice, 256);
  const protocol = typeof raw.protocol === 'string' && VALID_VOICE_PROTOCOLS.has(raw.protocol)
    ? (raw.protocol as RemoteVoiceCallProtocol)
    : null;
  if (!providerId || !modelId || !voice || !protocol) return null;
  if (/[\r\n\0]/.test(voice)) return null;
  const rawSpeed = raw.speed;
  let speed: number | undefined;
  if (rawSpeed !== undefined) {
    if (
      protocol !== 'openai-realtime' ||
      typeof rawSpeed !== 'number' ||
      !Number.isFinite(rawSpeed) ||
      rawSpeed < 0.25 ||
      rawSpeed > 1.5
    ) {
      return null;
    }
    speed = Math.round(rawSpeed * 100) / 100;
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
      const botId = boundedNonEmptyString(raw.botId, 256);
      const sessionId = boundedNonEmptyString(raw.sessionId, 256);
      if (!botId || !sessionId) return null;
      return { op: 'probe', botId, sessionId };
    }
    case 'get-settings': {
      const botId = boundedNonEmptyString(raw.botId, 256);
      if (!botId) return null;
      return { op: 'get-settings', botId };
    }
    case 'set-settings': {
      const botId = boundedNonEmptyString(raw.botId, 256);
      if (!botId) return null;
      if (raw.selection === null) {
        return { op: 'set-settings', botId, selection: null };
      }
      const selection = parseRemoteVoiceCallSelection(raw.selection);
      if (!selection) return null;
      return { op: 'set-settings', botId, selection };
    }
    case 'start': {
      const callId = boundedNonEmptyString(raw.callId, 64);
      const botId = boundedNonEmptyString(raw.botId, 256);
      const sessionId = boundedNonEmptyString(raw.sessionId, 256);
      if (!callId || !botId || !sessionId) return null;
      const locale =
        raw.locale === undefined ? undefined : boundedNonEmptyString(raw.locale, 32) ?? undefined;
      return { op: 'start', callId, botId, sessionId, ...(locale ? { locale } : {}) };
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
