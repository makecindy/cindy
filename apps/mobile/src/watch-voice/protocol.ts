import type { RemoteVoiceCallProtocol } from '@cindy/device-link';

export const WATCH_VOICE_PROTOCOL_VERSION = 1;
export const WATCH_CONTROL_PROTOCOL_VERSION = 2;

export const WATCH_AUDIO_FRAME_HEADER_BYTES = 24;
export const WATCH_AUDIO_MAX_ITEM_ID_BYTES = 128;
export const WATCH_AUDIO_MAX_PAYLOAD_BYTES = 16_000;
export const WATCH_AUDIO_MAX_PACKET_BYTES = 16_384;
export const WATCH_VOICE_MAX_TRANSCRIPT_ITEMS = 8;
export const WATCH_VOICE_MAX_COMPANIONS = 24;
export const WATCH_VOICE_MAX_SESSIONS = 20;
export const WATCH_VOICE_MAX_APPROVALS = 12;
export const WATCH_VOICE_MAX_QUESTIONS = 8;
export const WATCH_VOICE_MAX_HOSTS = 16;
export const WATCH_VOICE_MAX_DETAIL_MESSAGES = 8;
export const WATCH_VOICE_MAX_SETTINGS_MODELS = 16;
export const WATCH_VOICE_MAX_SETTINGS_VOICES = 24;

export const WATCH_AUDIO_MAGIC_0 = 0x43;
export const WATCH_AUDIO_MAGIC_1 = 0x57;

export const WATCH_AUDIO_FLAG_SPEECH_ACTIVE = 0x01;
export const WATCH_AUDIO_FLAG_DONE = 0x02;
export const WATCH_AUDIO_FLAG_BARGE_IN = 0x04;
export const WATCH_AUDIO_FLAG_SILENCE_DTX = 0x08;

export type WatchAudioCodec = 'pcm16' | 'ima_adpcm';
export type WatchAudioDirection = 'uplink' | 'downlink';
export type WatchAudioMode = 'watch_audio' | 'phone_audio';
export type WatchAudioRoute = 'watch_speaker' | 'bluetooth_headphones' | 'phone_speaker';
export type WatchWristState = 'raised' | 'lowered' | 'always_on_dimmed';

export type WatchPhoneProximity =
  | 'not_paired'
  | 'app_not_installed'
  | 'nearby_reachable'
  | 'nearby_paired_unreachable'
  | 'away_standalone';

export type WatchTransportMode = 'phone_companion' | 'standalone_direct' | 'offline';

export type WatchSessionStatus = 'running' | 'waiting_approval' | 'idle' | 'error';

export type WatchApprovalDecision = 'allow_once' | 'always_allow' | 'deny';

export type WatchApprovalOutcome = 'resolved' | 'already_resolved' | 'failed';

export type WatchVoicePhase =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'preparing'
  | 'speaking'
  | 'reconnecting'
  | 'paused'
  | 'error';

export type WatchVoiceErrorCode =
  | 'phone_not_paired'
  | 'phone_unreachable'
  | 'phone_away'
  | 'phone_sign_in_required'
  | 'standalone_auth_expired'
  | 'standalone_network_unavailable'
  | 'host_offline'
  | 'unsupported_host'
  | 'unsupported_native'
  | 'model_unavailable'
  | 'mic_permission'
  | 'microphone'
  | 'busy'
  | 'invalid_companion'
  | 'connection';

export type WatchUnavailableReason =
  | 'ready'
  | 'signIn'
  | 'connecting'
  | 'noCompanions'
  | 'offline'
  | 'configureVoice'
  | 'upgradeHost'
  | 'unsupportedNative'
  | 'phoneAway'
  | 'standaloneReady'
  | 'standaloneAuthExpired'
  | 'connectionFailed';

export type WatchCompanionSummary = {
  id: string;
  name: string;
  monogram: string;
  hostName?: string;
  hostOnline: boolean;
  deviceId?: string;
  botId?: string;
  canonicalSessionId?: string;
};

export type WatchSessionSummary = {
  id: string;
  deviceId: string;
  hostName?: string;
  title: string;
  preview: string;
  status: WatchSessionStatus;
  updatedAtMs: number;
  pendingApprovalCount: number;
  pendingQuestionCount?: number;
  conclusion?: string;
  companionId?: string;
  unread?: boolean;
};

export type WatchHostSummary = {
  deviceId: string;
  name: string;
  online: boolean;
  canWake: boolean;
};

export type WatchQuestionItem = {
  requestId: string;
  sessionId: string;
  deviceId: string;
  sessionTitle: string;
  question: string;
  options: string[];
  requiresPhone: boolean;
};

export type WatchSessionMessagePreview = {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  time?: string;
};

export type WatchSessionDetail = {
  sessionId: string;
  deviceId: string;
  title: string;
  hostName?: string;
  status: WatchSessionStatus;
  companionId?: string;
  messages: WatchSessionMessagePreview[];
  pendingApprovals: WatchApprovalItem[];
};

export type WatchApprovalItem = {
  requestId: string;
  sessionId: string;
  deviceId: string;
  sessionTitle: string;
  hostName?: string;
  toolName: string;
  title: string;
  detail: string;
  riskSummary?: string;
  canAlwaysAllow: boolean;
  requiresPhone: boolean;
  createdAtMs: number;
};

export type WatchVoiceSettingVoiceOption = {
  id: string;
  name: string;
};

export type WatchVoiceProtocol = RemoteVoiceCallProtocol;

export type WatchVoiceSettingModelOption = {
  id: string;
  name: string;
  providerId: string;
  providerName: string;
  agent?: 'claude-code' | 'codex' | 'pi';
  protocol: WatchVoiceProtocol;
  voices: WatchVoiceSettingVoiceOption[];
};

export type WatchVoiceSelection = {
  providerId: string;
  agent?: 'claude-code' | 'codex' | 'pi';
  modelId: string;
  voice: string;
  protocol: WatchVoiceProtocol;
  speed?: number;
};

export type WatchVoiceSettingsSnapshot = {
  companionId: string;
  deviceId: string;
  models: WatchVoiceSettingModelOption[];
  selection: WatchVoiceSelection | null;
  resolvedDefault: WatchVoiceSelection | null;
  error?: 'unsupported_host' | 'offline' | 'failed';
};

export type WatchStandaloneKnownHost = {
  deviceId: string;
  name: string;
  online: boolean;
};

export type WatchStandaloneAuthBundle = {
  version: 1;
  accountId: string;
  realm: 'cn' | 'global' | 'dev';
  relayWsUrl: string;
  authScheme: 'Bearer';
  accessToken: string;
  issuedAtMs: number;
  expiresAtMs: number;
  primaryDeviceId?: string;
  knownHosts: WatchStandaloneKnownHost[];
  companions: WatchCompanionSummary[];
};

export type WatchStandaloneAuthStatus = {
  provisioned: boolean;
  valid: boolean;
  expiresAtMs?: number;
  realm?: 'cn' | 'global' | 'dev';
  reason?: 'ready' | 'expired' | 'not_provisioned' | 'self_hosted_relay_unsupported' | 'signed_out';
};

export type WatchTranscriptItem = {
  id: string;
  kind: 'user' | 'assistant' | 'task';
  text: string;
  handoffState?: 'sending' | 'accepted' | 'completed' | 'failed';
  failed?: boolean;
  time?: string;
};

export type WatchCallSnapshot = {
  callId: string | null;
  startRequestId?: string;
  phase: WatchVoicePhase;
  audioMode: WatchAudioMode;
  companionId: string;
  companionName: string;
  hostName?: string;
  muted: boolean;
  level: number;
  playbackGeneration: number;
  inputGeneration: number;
  reconnecting: { attempt: number; maxAttempts: number; source: 'phone_link' | 'realtime' } | null;
  exitCountdownSeconds: number | null;
  speakerFiltered: boolean;
  error: WatchVoiceErrorCode | null;
};

export type WatchCapabilities = {
  audioCodecs: WatchAudioCodec[];
  supportsWatchAudio: boolean;
  supportsHardwareAec: boolean;
  maxPacketBytes: number;
  supportsApprovals?: boolean;
  supportsSessions?: boolean;
  supportsStandaloneDirect?: boolean;
  supportsVoiceSettings?: boolean;
};

export type WatchToPhoneCommand =
  | {
      type: 'hello';
      protocolVersion: number;
      watchAppVersion: string;
      capabilities: WatchCapabilities;
      wristState: WatchWristState;
      route: WatchAudioRoute;
    }
  | {
      type: 'sync_roster';
    }
  | {
      type: 'select_companion';
      companionId: string;
    }
  | {
      type: 'start_call';
      startRequestId?: string;
      companionId?: string;
      sessionId?: string;
      deviceId?: string;
      audioMode: WatchAudioMode;
      preferredCodec: WatchAudioCodec;
      wristState: WatchWristState;
    }
  | {
      type: 'resume_call';
      startRequestId?: string;
      companionId?: string;
      audioMode: WatchAudioMode;
      preferredCodec: WatchAudioCodec;
      wristState: WatchWristState;
    }
  | { type: 'cancel_start'; startRequestId: string }
  | {
      type: 'set_muted';
      callId: string;
      muted: boolean;
    }
  | {
      type: 'interrupt';
      callId: string;
      reason: 'barge_in' | 'manual';
      playbackGeneration: number;
      position?: { itemId: string; playedMs: number };
    }
  | {
      type: 'end_call';
      callId: string;
      reason: 'user' | 'wrist_idle' | 'audio_error' | 'audio_interrupted';
    }
  | {
      type: 'wrist_state';
      state: WatchWristState;
      callId?: string;
    }
  | {
      type: 'playback_progress';
      callId: string;
      itemId: string;
      playbackGeneration: number;
      playedMs: number;
      level: number;
      finished: boolean;
    }
  | {
      type: 'audio_route_changed';
      callId?: string;
      route: WatchAudioRoute;
      interrupted: boolean;
    }
  | {
      type: 'ping';
      callId?: string;
      sentAtMs: number;
    }
  | { type: 'check_dispatch'; clientRequestId: string; deviceId: string }
  | {
      type: 'create_session';
      clientRequestId: string;
      deviceId?: string;
      title?: string;
      initialMessage?: string;
    }
  | {
      type: 'open_session';
      deviceId: string;
      sessionId: string;
      focusId?: string;
    }
  | { type: 'close_session'; focusId: string }
  | {
      type: 'send_session_message';
      deviceId: string;
      sessionId: string;
      text: string;
      clientId: string;
    }
  | {
      type: 'resolve_approval';
      deviceId: string;
      sessionId: string;
      requestId: string;
      decision: WatchApprovalDecision;
    }
  | {
      type: 'answer_question';
      deviceId: string;
      sessionId: string;
      requestId: string;
      option: string;
    }
  | { type: 'stop_session'; deviceId: string; sessionId: string; clientId: string }
  | { type: 'wake_host'; deviceId: string }
  | { type: 'open_on_phone'; deviceId: string; sessionId: string }
  | {
      type: 'get_voice_settings';
      companionId?: string;
    }
  | {
      type: 'set_voice_settings';
      companionId?: string;
      selection: WatchVoiceSelection | null;
    }
  | {
      type: 'request_standalone_auth_sync';
    };

export type PhoneToWatchEvent =
  | {
      type: 'snapshot';
      protocolVersion: number;
      revision: number;
      phoneAccountReady: boolean;
      reason: WatchUnavailableReason;
      companions: WatchCompanionSummary[];
      selectedCompanionId: string;
      accountId?: string;
      hosts?: WatchHostSummary[];
      questions?: WatchQuestionItem[];
      sessions?: WatchSessionSummary[];
      approvals?: WatchApprovalItem[];
      call: WatchCallSnapshot | null;
      standaloneStatus?: WatchStandaloneAuthStatus;
      capabilities: {
        watchAudioSupported: boolean;
        standaloneSupported: boolean;
        supportedCodecs: WatchAudioCodec[];
        approvalsSupported?: boolean;
        sessionsSupported?: boolean;
        voiceSettingsSupported?: boolean;
      };
    }
  | {
      type: 'call_state';
      call: WatchCallSnapshot;
    }
  | {
      type: 'transcript';
      callId: string;
      liveDraft: string;
      items: WatchTranscriptItem[];
    }
  | {
      type: 'stop_playback';
      callId: string;
      playbackGeneration: number;
      throughResponse?: number;
    }
  | {
      type: 'audio_cue';
      callId: string;
      kind: 'connected' | 'disconnect' | 'reconnected';
    }
  | {
      type: 'pong';
      callId?: string;
      sentAtMs: number;
      serverNowMs: number;
    }
  | {
      type: 'sessions_update';
      sessions: WatchSessionSummary[];
    }
  | {
      type: 'session_detail';
      detail: WatchSessionDetail;
      focusId?: string;
    }
  | {
      type: 'session_created';
      clientRequestId: string;
      ok: boolean;
      session?: WatchSessionSummary;
      error?: string;
    }
  | {
      type: 'session_message_result';
      clientId: string;
      sessionId: string;
      ok: boolean;
      error?: string;
    }
  | {
      type: 'approval_update';
      approvals: WatchApprovalItem[];
    }
  | {
      type: 'approval_result';
      requestId: string;
      sessionId: string;
      outcome: WatchApprovalOutcome;
      message?: string;
    }
  | { type: 'hosts_update'; hosts: WatchHostSummary[] }
  | { type: 'question_update'; questions: WatchQuestionItem[] }
  | {
      type: 'question_result';
      requestId: string;
      sessionId: string;
      outcome: WatchApprovalOutcome;
    }
  | { type: 'wake_result'; deviceId: string; ok: boolean }
  | { type: 'open_on_phone_result'; deviceId: string; sessionId: string; ok: boolean }
  | {
      type: 'voice_settings';
      settings: WatchVoiceSettingsSnapshot;
    }
  | {
      type: 'standalone_auth_sync';
      bundle: WatchStandaloneAuthBundle;
    }
  | {
      type: 'standalone_auth_revoke';
      reason: 'logout' | 'account_switch' | 'revoked' | 'self_hosted_relay';
      accountId?: string;
    };

export type WatchAudioFrame = {
  version: number;
  direction: WatchAudioDirection;
  codec: WatchAudioCodec;
  flags: number;
  sampleRate: number;
  seq: number;
  generation: number;
  timestampMs: number;
  itemId: string;
  payload: Uint8Array;
};

const VALID_CODECS = new Set<WatchAudioCodec>(['pcm16', 'ima_adpcm']);
const VALID_AUDIO_MODES = new Set<WatchAudioMode>(['watch_audio', 'phone_audio']);
const VALID_AUDIO_ROUTES = new Set<WatchAudioRoute>([
  'watch_speaker',
  'bluetooth_headphones',
  'phone_speaker',
]);
const VALID_WRIST_STATES = new Set<WatchWristState>(['raised', 'lowered', 'always_on_dimmed']);
const VALID_PHASES = new Set<WatchVoicePhase>([
  'idle',
  'connecting',
  'listening',
  'thinking',
  'preparing',
  'speaking',
  'reconnecting',
  'paused',
  'error',
]);
const VALID_REASONS = new Set<WatchUnavailableReason>([
  'ready',
  'signIn',
  'connecting',
  'noCompanions',
  'offline',
  'configureVoice',
  'upgradeHost',
  'unsupportedNative',
  'phoneAway',
  'standaloneReady',
  'standaloneAuthExpired',
  'connectionFailed',
]);
const VALID_ERROR_CODES = new Set<WatchVoiceErrorCode>([
  'phone_not_paired',
  'phone_unreachable',
  'phone_away',
  'phone_sign_in_required',
  'standalone_auth_expired',
  'standalone_network_unavailable',
  'host_offline',
  'unsupported_host',
  'unsupported_native',
  'model_unavailable',
  'mic_permission',
  'microphone',
  'busy',
  'invalid_companion',
  'connection',
]);
const VALID_SESSION_STATUSES = new Set<WatchSessionStatus>([
  'running',
  'waiting_approval',
  'idle',
  'error',
]);
const VALID_APPROVAL_DECISIONS = new Set<WatchApprovalDecision>([
  'allow_once',
  'always_allow',
  'deny',
]);
const VALID_APPROVAL_OUTCOMES = new Set<WatchApprovalOutcome>([
  'resolved',
  'already_resolved',
  'failed',
]);
const VOICE_PROTOCOL_SUPPORT: Record<WatchVoiceProtocol, true> = {
  'openai-realtime': true,
  'qwen-audio-realtime': true,
  'glm-realtime': true,
  'gemini-live': true,
};
const VALID_VOICE_PROTOCOLS = new Set<WatchVoiceProtocol>(Object.keys(VOICE_PROTOCOL_SUPPORT) as WatchVoiceProtocol[]);
const VALID_VOICE_AGENTS = new Set<'claude-code' | 'codex' | 'pi'>(['claude-code', 'codex', 'pi']);
const VALID_REALMS = new Set<'cn' | 'global' | 'dev'>(['cn', 'global', 'dev']);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function interactionId(value: unknown): string | null {
  return typeof value === 'string' && value === boundedString(value, 128) && !/[\u0000-\u001f\u007f]/.test(value)
    ? value : null;
}

function boundedString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

function optionalBoundedString(value: unknown, maxLen: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  return boundedString(value, maxLen) ?? undefined;
}

function nonNegativeSafeInt(value: unknown, max = 0xffffffff): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    return null;
  }
  return value;
}

function finiteBoundedNumber(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return null;
  }
  return value;
}

export function encodeWatchAudioFrame(frame: Omit<WatchAudioFrame, 'version'> & { version?: number }): Uint8Array {
  const version = frame.version ?? WATCH_VOICE_PROTOCOL_VERSION;
  if (version !== WATCH_VOICE_PROTOCOL_VERSION) {
    throw new RangeError(`Unsupported watch audio frame version: ${version}`);
  }
  if (!Number.isInteger(frame.sampleRate) || frame.sampleRate < 8_000 || frame.sampleRate > 48_000) {
    throw new RangeError(`Invalid watch audio sampleRate: ${frame.sampleRate}`);
  }
  const itemIdBytes = frame.itemId ? textEncoder.encode(frame.itemId) : new Uint8Array(0);
  if (itemIdBytes.byteLength > WATCH_AUDIO_MAX_ITEM_ID_BYTES) {
    throw new RangeError(`Watch audio itemId exceeds ${WATCH_AUDIO_MAX_ITEM_ID_BYTES} bytes`);
  }
  if (frame.payload.byteLength > WATCH_AUDIO_MAX_PAYLOAD_BYTES) {
    throw new RangeError(`Watch audio payload exceeds ${WATCH_AUDIO_MAX_PAYLOAD_BYTES} bytes`);
  }
  const isDtx = (frame.flags & WATCH_AUDIO_FLAG_SILENCE_DTX) !== 0;
  if (frame.codec === 'pcm16' && frame.payload.byteLength % 2 !== 0) {
    throw new RangeError('PCM16 audio payload must have even byte length');
  }
  if (frame.codec === 'ima_adpcm' && !isDtx && frame.payload.byteLength > 0 && frame.payload.byteLength < 4) {
    throw new RangeError('IMA-ADPCM audio payload must be empty or >= 4 bytes');
  }
  const totalBytes = WATCH_AUDIO_FRAME_HEADER_BYTES + itemIdBytes.byteLength + frame.payload.byteLength;
  if (totalBytes > WATCH_AUDIO_MAX_PACKET_BYTES) {
    throw new RangeError(`Watch audio frame exceeds ${WATCH_AUDIO_MAX_PACKET_BYTES} bytes`);
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = WATCH_AUDIO_MAGIC_0;
  out[1] = WATCH_AUDIO_MAGIC_1;
  out[2] = version;
  out[3] = frame.direction === 'downlink' ? 1 : 0;
  out[4] = frame.codec === 'ima_adpcm' ? 1 : 0;
  out[5] = frame.flags & 0xff;
  view.setUint16(6, frame.sampleRate, false);
  view.setUint32(8, frame.seq >>> 0, false);
  view.setUint32(12, frame.generation >>> 0, false);
  view.setUint32(16, frame.timestampMs >>> 0, false);
  view.setUint16(20, itemIdBytes.byteLength, false);
  view.setUint16(22, frame.payload.byteLength, false);
  if (itemIdBytes.byteLength > 0) {
    out.set(itemIdBytes, WATCH_AUDIO_FRAME_HEADER_BYTES);
  }
  if (frame.payload.byteLength > 0) {
    out.set(frame.payload, WATCH_AUDIO_FRAME_HEADER_BYTES + itemIdBytes.byteLength);
  }
  return out;
}

export function decodeWatchAudioFrame(bytes: Uint8Array): WatchAudioFrame | null {
  if (
    bytes.byteLength < WATCH_AUDIO_FRAME_HEADER_BYTES ||
    bytes.byteLength > WATCH_AUDIO_MAX_PACKET_BYTES
  ) {
    return null;
  }
  if (bytes[0] !== WATCH_AUDIO_MAGIC_0 || bytes[1] !== WATCH_AUDIO_MAGIC_1) {
    return null;
  }
  const version = bytes[2]!;
  if (version !== WATCH_VOICE_PROTOCOL_VERSION) {
    return null;
  }
  const dirByte = bytes[3]!;
  if (dirByte !== 0 && dirByte !== 1) return null;
  const codecByte = bytes[4]!;
  if (codecByte !== 0 && codecByte !== 1) return null;
  const flags = bytes[5]!;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sampleRate = view.getUint16(6, false);
  if (sampleRate < 8_000 || sampleRate > 48_000) return null;
  const seq = view.getUint32(8, false);
  const generation = view.getUint32(12, false);
  const timestampMs = view.getUint32(16, false);
  const itemIdLength = view.getUint16(20, false);
  const payloadLength = view.getUint16(22, false);
  if (
    itemIdLength > WATCH_AUDIO_MAX_ITEM_ID_BYTES ||
    payloadLength > WATCH_AUDIO_MAX_PAYLOAD_BYTES ||
    WATCH_AUDIO_FRAME_HEADER_BYTES + itemIdLength + payloadLength !== bytes.byteLength
  ) {
    return null;
  }
  const codec: WatchAudioCodec = codecByte === 1 ? 'ima_adpcm' : 'pcm16';
  const isDtx = (flags & WATCH_AUDIO_FLAG_SILENCE_DTX) !== 0;
  if (codec === 'pcm16' && payloadLength % 2 !== 0) return null;
  if (codec === 'ima_adpcm' && !isDtx && payloadLength > 0 && payloadLength < 4) return null;

  const itemIdStart = WATCH_AUDIO_FRAME_HEADER_BYTES;
  const payloadStart = itemIdStart + itemIdLength;
  const itemId = itemIdLength > 0 ? textDecoder.decode(bytes.subarray(itemIdStart, payloadStart)) : '';
  const payload = bytes.slice(payloadStart, payloadStart + payloadLength);
  return {
    version,
    direction: dirByte === 1 ? 'downlink' : 'uplink',
    codec,
    flags,
    sampleRate,
    seq,
    generation,
    timestampMs,
    itemId,
    payload,
  };
}

function parseWatchVoiceSelection(raw: unknown): WatchVoiceSelection | null {
  if (!isPlainRecord(raw)) return null;
  const providerId = boundedString(raw.providerId, 128);
  const modelId = boundedString(raw.modelId, 128);
  const voice = boundedString(raw.voice, 128);
  const protocol =
    typeof raw.protocol === 'string' && VALID_VOICE_PROTOCOLS.has(raw.protocol as WatchVoiceSelection['protocol'])
      ? (raw.protocol as WatchVoiceSelection['protocol'])
      : null;
  if (!providerId || !modelId || !voice || !protocol) return null;
  const agent =
    raw.agent === undefined || raw.agent === null
      ? undefined
      : typeof raw.agent === 'string' && VALID_VOICE_AGENTS.has(raw.agent as 'claude-code' | 'codex' | 'pi')
        ? (raw.agent as 'claude-code' | 'codex' | 'pi')
        : null;
  if (agent === null) return null;
  let speed: number | undefined;
  if (raw.speed !== undefined && raw.speed !== null) {
    const parsedSpeed = finiteBoundedNumber(raw.speed, 0.25, 1.5);
    if (parsedSpeed === null || protocol !== 'openai-realtime') return null;
    speed = Math.round(parsedSpeed * 100) / 100;
  }
  return {
    providerId,
    ...(agent ? { agent } : {}),
    modelId,
    voice,
    protocol,
    ...(speed !== undefined ? { speed } : {}),
  };
}

function parseWatchCompanion(entry: unknown): WatchCompanionSummary | null {
  if (!isPlainRecord(entry)) return null;
  const id = boundedString(entry.id, 128);
  const name = boundedString(entry.name, 128);
  const monogram = boundedString(entry.monogram, 4) ?? name?.slice(0, 1) ?? 'C';
  if (!id || !name) return null;
  const hostName = optionalBoundedString(entry.hostName, 128);
  const deviceId = optionalBoundedString(entry.deviceId, 128);
  const botId = optionalBoundedString(entry.botId, 128);
  const canonicalSessionId = optionalBoundedString(entry.canonicalSessionId, 128);
  return {
    id,
    name,
    monogram,
    ...(hostName ? { hostName } : {}),
    hostOnline: Boolean(entry.hostOnline),
    ...(deviceId ? { deviceId } : {}),
    ...(botId ? { botId } : {}),
    ...(canonicalSessionId ? { canonicalSessionId } : {}),
  };
}

function parseWatchSessionSummary(entry: unknown): WatchSessionSummary | null {
  if (!isPlainRecord(entry)) return null;
  const id = boundedString(entry.id, 128);
  const deviceId = boundedString(entry.deviceId, 128);
  const title = boundedString(entry.title, 160);
  const status =
    typeof entry.status === 'string' && VALID_SESSION_STATUSES.has(entry.status as WatchSessionStatus)
      ? (entry.status as WatchSessionStatus)
      : null;
  const updatedAtMs = finiteBoundedNumber(entry.updatedAtMs, 0, Number.MAX_SAFE_INTEGER);
  const pendingApprovalCount = nonNegativeSafeInt(entry.pendingApprovalCount, 99);
  if (!id || !deviceId || !title || !status || updatedAtMs === null || pendingApprovalCount === null) {
    return null;
  }
  const preview = typeof entry.preview === 'string' ? entry.preview.slice(0, 240) : '';
  const hostName = optionalBoundedString(entry.hostName, 128);
  const companionId = optionalBoundedString(entry.companionId, 128);
  const pendingQuestionCount = nonNegativeSafeInt(entry.pendingQuestionCount, 99);
  const conclusion = optionalBoundedString(entry.conclusion, 200);
  return {
    id,
    deviceId,
    ...(hostName ? { hostName } : {}),
    title,
    preview,
    status,
    updatedAtMs: Math.round(updatedAtMs),
    pendingApprovalCount,
    ...(pendingQuestionCount ? { pendingQuestionCount } : {}),
    ...(conclusion ? { conclusion } : {}),
    ...(companionId ? { companionId } : {}),
    ...(entry.unread === true ? { unread: true } : {}),
  };
}

function parseWatchApprovalItem(entry: unknown): WatchApprovalItem | null {
  if (!isPlainRecord(entry)) return null;
  const requestId = boundedString(entry.requestId, 128);
  const sessionId = boundedString(entry.sessionId, 128);
  const deviceId = boundedString(entry.deviceId, 128);
  const sessionTitle = boundedString(entry.sessionTitle, 160);
  const toolName = boundedString(entry.toolName, 128);
  const title = boundedString(entry.title, 200);
  const detail = typeof entry.detail === 'string' ? entry.detail.slice(0, 320) : '';
  const createdAtMs = finiteBoundedNumber(entry.createdAtMs, 0, Number.MAX_SAFE_INTEGER);
  if (
    !requestId ||
    !sessionId ||
    !deviceId ||
    !sessionTitle ||
    !toolName ||
    !title ||
    typeof entry.canAlwaysAllow !== 'boolean' ||
    createdAtMs === null
  ) {
    return null;
  }
  const hostName = optionalBoundedString(entry.hostName, 128);
  const riskSummary = optionalBoundedString(entry.riskSummary, 240);
  return {
    requestId,
    sessionId,
    deviceId,
    sessionTitle,
    ...(hostName ? { hostName } : {}),
    toolName,
    title,
    detail,
    ...(riskSummary ? { riskSummary } : {}),
    canAlwaysAllow: false,
    requiresPhone: entry.requiresPhone !== false || Boolean(riskSummary),
    createdAtMs: Math.round(createdAtMs),
  };
}

function parseWatchHosts(raw: unknown): WatchHostSummary[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.slice(0, WATCH_VOICE_MAX_HOSTS).flatMap((entry) => {
    if (!isPlainRecord(entry)) return [];
    const deviceId = boundedString(entry.deviceId, 128);
    const name = boundedString(entry.name, 128);
    return deviceId && name
      ? [{ deviceId, name, online: entry.online === true, canWake: entry.canWake === true }]
      : [];
  });
}

function parseWatchQuestions(raw: unknown): WatchQuestionItem[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.slice(0, WATCH_VOICE_MAX_QUESTIONS).flatMap((entry) => {
    if (!isPlainRecord(entry)) return [];
    const requestId = boundedString(entry.requestId, 128);
    const sessionId = boundedString(entry.sessionId, 128);
    const deviceId = boundedString(entry.deviceId, 128);
    const sessionTitle = boundedString(entry.sessionTitle, 160);
    const question = boundedString(entry.question, 400);
    if (!requestId || !sessionId || !deviceId || !sessionTitle || !question) return [];
    const options = Array.isArray(entry.options)
      ? entry.options.filter((option): option is string => typeof option === 'string' && option.length > 0)
      : [];
    return [{
      requestId,
      sessionId,
      deviceId,
      sessionTitle,
      question,
      options,
      requiresPhone: entry.requiresPhone !== false || options.length === 0,
    }];
  });
}

export function parseWatchToPhoneCommand(raw: unknown): WatchToPhoneCommand | null {
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') return null;
  switch (raw.type) {
    case 'hello': {
      const protocolVersion = nonNegativeSafeInt(raw.protocolVersion, 100);
      const watchAppVersion = boundedString(raw.watchAppVersion, 64);
      if (protocolVersion === null || protocolVersion < 1 || !watchAppVersion) return null;
      if (!isPlainRecord(raw.capabilities)) return null;
      const rawCodecs = Array.isArray(raw.capabilities.audioCodecs) ? raw.capabilities.audioCodecs : [];
      const audioCodecs = rawCodecs.filter(
        (c): c is WatchAudioCodec => typeof c === 'string' && VALID_CODECS.has(c as WatchAudioCodec),
      );
      if (audioCodecs.length === 0) return null;
      const supportsWatchAudio = Boolean(raw.capabilities.supportsWatchAudio);
      const supportsHardwareAec = Boolean(raw.capabilities.supportsHardwareAec);
      const maxPacketBytes = nonNegativeSafeInt(raw.capabilities.maxPacketBytes, WATCH_AUDIO_MAX_PACKET_BYTES);
      if (maxPacketBytes === null || maxPacketBytes < 512) return null;
      const wristState = VALID_WRIST_STATES.has(raw.wristState as WatchWristState)
        ? (raw.wristState as WatchWristState)
        : 'raised';
      const route = VALID_AUDIO_ROUTES.has(raw.route as WatchAudioRoute)
        ? (raw.route as WatchAudioRoute)
        : 'watch_speaker';
      return {
        type: 'hello',
        protocolVersion,
        watchAppVersion,
        capabilities: {
          audioCodecs,
          supportsWatchAudio,
          supportsHardwareAec,
          maxPacketBytes,
          ...(raw.capabilities.supportsApprovals === true ? { supportsApprovals: true } : {}),
          ...(raw.capabilities.supportsSessions === true ? { supportsSessions: true } : {}),
          ...(raw.capabilities.supportsStandaloneDirect === true ? { supportsStandaloneDirect: true } : {}),
          ...(raw.capabilities.supportsVoiceSettings === true ? { supportsVoiceSettings: true } : {}),
        },
        wristState,
        route,
      };
    }
    case 'sync_roster':
      return { type: 'sync_roster' };
    case 'select_companion': {
      const companionId = boundedString(raw.companionId, 128);
      if (!companionId) return null;
      return { type: 'select_companion', companionId };
    }
    case 'start_call': {
      const companionId = optionalBoundedString(raw.companionId, 128);
      const startRequestId = optionalBoundedString(raw.startRequestId, 64);
      const sessionId = optionalBoundedString(raw.sessionId, 128);
      const deviceId = optionalBoundedString(raw.deviceId, 128);
      const audioMode = VALID_AUDIO_MODES.has(raw.audioMode as WatchAudioMode)
        ? (raw.audioMode as WatchAudioMode)
        : null;
      const preferredCodec = VALID_CODECS.has(raw.preferredCodec as WatchAudioCodec)
        ? (raw.preferredCodec as WatchAudioCodec)
        : 'ima_adpcm';
      const wristState = VALID_WRIST_STATES.has(raw.wristState as WatchWristState)
        ? (raw.wristState as WatchWristState)
        : 'raised';
      if (!audioMode) return null;
      return {
        type: 'start_call',
        ...(startRequestId ? { startRequestId } : {}),
        ...(companionId ? { companionId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(deviceId ? { deviceId } : {}),
        audioMode,
        preferredCodec,
        wristState,
      };
    }
    case 'resume_call': {
      const startRequestId = optionalBoundedString(raw.startRequestId, 64);
      const companionId = optionalBoundedString(raw.companionId, 128);
      const audioMode = VALID_AUDIO_MODES.has(raw.audioMode as WatchAudioMode)
        ? (raw.audioMode as WatchAudioMode)
        : null;
      const preferredCodec = VALID_CODECS.has(raw.preferredCodec as WatchAudioCodec)
        ? (raw.preferredCodec as WatchAudioCodec)
        : 'ima_adpcm';
      const wristState = VALID_WRIST_STATES.has(raw.wristState as WatchWristState)
        ? (raw.wristState as WatchWristState)
        : 'raised';
      if (!audioMode) return null;
      return {
        type: 'resume_call',
        ...(startRequestId ? { startRequestId } : {}),
        ...(companionId ? { companionId } : {}),
        audioMode,
        preferredCodec,
        wristState,
      };
    }
    case 'cancel_start': {
      const startRequestId = boundedString(raw.startRequestId, 64);
      return startRequestId ? { type: 'cancel_start', startRequestId } : null;
    }
    case 'set_muted': {
      const callId = boundedString(raw.callId, 64);
      if (!callId || typeof raw.muted !== 'boolean') return null;
      return { type: 'set_muted', callId, muted: raw.muted };
    }
    case 'interrupt': {
      const callId = boundedString(raw.callId, 64);
      const reason = raw.reason === 'barge_in' || raw.reason === 'manual' ? raw.reason : null;
      const playbackGeneration = nonNegativeSafeInt(raw.playbackGeneration);
      if (!callId || !reason || playbackGeneration === null) return null;
      let position: { itemId: string; playedMs: number } | undefined;
      if (raw.position !== undefined && raw.position !== null) {
        if (!isPlainRecord(raw.position)) return null;
        const itemId = boundedString(raw.position.itemId, WATCH_AUDIO_MAX_ITEM_ID_BYTES);
        const playedMs = finiteBoundedNumber(raw.position.playedMs, 0, 3_600_000);
        if (!itemId || playedMs === null) return null;
        position = { itemId, playedMs: Math.round(playedMs) };
      }
      return {
        type: 'interrupt',
        callId,
        reason,
        playbackGeneration,
        ...(position ? { position } : {}),
      };
    }
    case 'end_call': {
      const callId = boundedString(raw.callId, 64);
      const reason =
        raw.reason === 'user' ||
        raw.reason === 'wrist_idle' ||
        raw.reason === 'audio_error' ||
        raw.reason === 'audio_interrupted'
          ? raw.reason
          : 'user';
      if (!callId) return null;
      return { type: 'end_call', callId, reason };
    }
    case 'wrist_state': {
      if (!VALID_WRIST_STATES.has(raw.state as WatchWristState)) return null;
      const callId = optionalBoundedString(raw.callId, 64);
      return {
        type: 'wrist_state',
        state: raw.state as WatchWristState,
        ...(callId ? { callId } : {}),
      };
    }
    case 'playback_progress': {
      const callId = boundedString(raw.callId, 64);
      const itemId = boundedString(raw.itemId, WATCH_AUDIO_MAX_ITEM_ID_BYTES);
      const playbackGeneration = nonNegativeSafeInt(raw.playbackGeneration);
      const playedMs = finiteBoundedNumber(raw.playedMs, 0, 3_600_000);
      const level = finiteBoundedNumber(raw.level, 0, 1);
      if (
        !callId ||
        !itemId ||
        playbackGeneration === null ||
        playedMs === null ||
        level === null ||
        typeof raw.finished !== 'boolean'
      ) {
        return null;
      }
      return {
        type: 'playback_progress',
        callId,
        itemId,
        playbackGeneration,
        playedMs: Math.round(playedMs),
        level,
        finished: raw.finished,
      };
    }
    case 'audio_route_changed': {
      if (!VALID_AUDIO_ROUTES.has(raw.route as WatchAudioRoute)) return null;
      if (typeof raw.interrupted !== 'boolean') return null;
      const callId = optionalBoundedString(raw.callId, 64);
      return {
        type: 'audio_route_changed',
        ...(callId ? { callId } : {}),
        route: raw.route as WatchAudioRoute,
        interrupted: raw.interrupted,
      };
    }
    case 'ping': {
      const sentAtMs = finiteBoundedNumber(raw.sentAtMs, 0, Number.MAX_SAFE_INTEGER);
      if (sentAtMs === null) return null;
      const callId = optionalBoundedString(raw.callId, 64);
      return { type: 'ping', ...(callId ? { callId } : {}), sentAtMs: Math.round(sentAtMs) };
    }
    case 'check_dispatch': {
      const clientRequestId = boundedString(raw.clientRequestId, 128);
      const deviceId = boundedString(raw.deviceId, 128);
      return clientRequestId && deviceId ? { type: 'check_dispatch', clientRequestId, deviceId } : null;
    }
    case 'create_session': {
      const clientRequestId = boundedString(raw.clientRequestId, 128);
      if (!clientRequestId) return null;
      const deviceId = optionalBoundedString(raw.deviceId, 128);
      const title = optionalBoundedString(raw.title, 160);
      const initialMessage = optionalBoundedString(raw.initialMessage, 2_000);
      return {
        type: 'create_session',
        clientRequestId,
        ...(deviceId ? { deviceId } : {}),
        ...(title ? { title } : {}),
        ...(initialMessage ? { initialMessage } : {}),
      };
    }
    case 'open_session': {
      const deviceId = boundedString(raw.deviceId, 128);
      const sessionId = boundedString(raw.sessionId, 128);
      if (!deviceId || !sessionId) return null;
      const focusId = optionalBoundedString(raw.focusId, 128);
      return { type: 'open_session', deviceId, sessionId, ...(focusId ? { focusId } : {}) };
    }
    case 'close_session': {
      const focusId = boundedString(raw.focusId, 128);
      return focusId ? { type: 'close_session', focusId } : null;
    }
    case 'send_session_message': {
      const deviceId = boundedString(raw.deviceId, 128);
      const sessionId = boundedString(raw.sessionId, 128);
      const text = boundedString(raw.text, 2_000);
      const clientId = boundedString(raw.clientId, 128);
      if (!deviceId || !sessionId || !text || !clientId) return null;
      return { type: 'send_session_message', deviceId, sessionId, text, clientId };
    }
    case 'resolve_approval': {
      const deviceId = interactionId(raw.deviceId);
      const sessionId = interactionId(raw.sessionId);
      const requestId = interactionId(raw.requestId);
      const decision =
        typeof raw.decision === 'string' && VALID_APPROVAL_DECISIONS.has(raw.decision as WatchApprovalDecision)
          ? (raw.decision as WatchApprovalDecision)
          : null;
      if (!deviceId || !sessionId || !requestId || !decision) return null;
      return { type: 'resolve_approval', deviceId, sessionId, requestId, decision };
    }
    case 'answer_question': {
      const deviceId = interactionId(raw.deviceId);
      const sessionId = interactionId(raw.sessionId);
      const requestId = interactionId(raw.requestId);
      const option = typeof raw.option === 'string' && raw.option.length <= 240 ? raw.option : '';
      if (!deviceId || !sessionId || !requestId || !option) return null;
      return { type: 'answer_question', deviceId, sessionId, requestId, option };
    }
    case 'stop_session': {
      const deviceId = boundedString(raw.deviceId, 128);
      const sessionId = boundedString(raw.sessionId, 128);
      const clientId = boundedString(raw.clientId, 128);
      return deviceId && sessionId && clientId ? { type: 'stop_session', deviceId, sessionId, clientId } : null;
    }
    case 'wake_host': {
      const deviceId = boundedString(raw.deviceId, 128);
      return deviceId ? { type: 'wake_host', deviceId } : null;
    }
    case 'open_on_phone': {
      const deviceId = boundedString(raw.deviceId, 128);
      const sessionId = boundedString(raw.sessionId, 128);
      return deviceId && sessionId ? { type: 'open_on_phone', deviceId, sessionId } : null;
    }
    case 'get_voice_settings': {
      const companionId = optionalBoundedString(raw.companionId, 128);
      return { type: 'get_voice_settings', ...(companionId ? { companionId } : {}) };
    }
    case 'set_voice_settings': {
      const companionId = optionalBoundedString(raw.companionId, 128);
      const selection = raw.selection === null ? null : parseWatchVoiceSelection(raw.selection);
      if (raw.selection !== null && !selection) return null;
      return {
        type: 'set_voice_settings',
        ...(companionId ? { companionId } : {}),
        selection,
      };
    }
    case 'request_standalone_auth_sync':
      return { type: 'request_standalone_auth_sync' };
    default:
      return null;
  }
}

function parseCallSnapshot(raw: unknown): WatchCallSnapshot | null {
  if (!isPlainRecord(raw)) return null;
  if (!VALID_PHASES.has(raw.phase as WatchVoicePhase)) return null;
  if (!VALID_AUDIO_MODES.has(raw.audioMode as WatchAudioMode)) return null;
  const callId = raw.callId == null ? null : boundedString(raw.callId, 64);
  if (raw.callId != null && !callId) return null;
  const startRequestId = optionalBoundedString(raw.startRequestId, 64);
  const companionId = typeof raw.companionId === 'string' ? raw.companionId.slice(0, 128) : '';
  const companionName = typeof raw.companionName === 'string' ? raw.companionName.slice(0, 128) : '';
  const hostName = optionalBoundedString(raw.hostName, 128);
  const playbackGeneration = nonNegativeSafeInt(raw.playbackGeneration);
  const inputGeneration = nonNegativeSafeInt(raw.inputGeneration);
  const level = finiteBoundedNumber(raw.level, 0, 1);
  if (
    typeof raw.muted !== 'boolean' ||
    playbackGeneration === null ||
    inputGeneration === null ||
    level === null
  ) {
    return null;
  }
  let reconnecting: WatchCallSnapshot['reconnecting'] = null;
  if (raw.reconnecting !== null && raw.reconnecting !== undefined) {
    if (!isPlainRecord(raw.reconnecting)) return null;
    const attempt = nonNegativeSafeInt(raw.reconnecting.attempt, 99);
    const maxAttempts = nonNegativeSafeInt(raw.reconnecting.maxAttempts, 99);
    const source =
      raw.reconnecting.source === 'phone_link' || raw.reconnecting.source === 'realtime'
        ? raw.reconnecting.source
        : null;
    if (attempt === null || maxAttempts === null || !source) return null;
    reconnecting = { attempt, maxAttempts, source };
  }
  const exitCountdownSeconds =
    raw.exitCountdownSeconds === null || raw.exitCountdownSeconds === undefined
      ? null
      : nonNegativeSafeInt(raw.exitCountdownSeconds, 60);
  const error =
    raw.error === null || raw.error === undefined
      ? null
      : VALID_ERROR_CODES.has(raw.error as WatchVoiceErrorCode)
        ? (raw.error as WatchVoiceErrorCode)
        : null;
  return {
    callId,
    ...(startRequestId ? { startRequestId } : {}),
    phase: raw.phase as WatchVoicePhase,
    audioMode: raw.audioMode as WatchAudioMode,
    companionId,
    companionName,
    ...(hostName ? { hostName } : {}),
    muted: raw.muted,
    level,
    playbackGeneration,
    inputGeneration,
    reconnecting,
    exitCountdownSeconds,
    speakerFiltered: Boolean(raw.speakerFiltered),
    error,
  };
}

export function parsePhoneToWatchEvent(raw: unknown): PhoneToWatchEvent | null {
  if (!isPlainRecord(raw) || typeof raw.type !== 'string') return null;
  switch (raw.type) {
    case 'snapshot': {
      const protocolVersion = nonNegativeSafeInt(raw.protocolVersion, 100);
      const revision = nonNegativeSafeInt(raw.revision);
      if (
        protocolVersion === null ||
        protocolVersion < 1 ||
        revision === null ||
        typeof raw.phoneAccountReady !== 'boolean' ||
        !VALID_REASONS.has(raw.reason as WatchUnavailableReason) ||
        !Array.isArray(raw.companions) ||
        typeof raw.selectedCompanionId !== 'string' ||
        !isPlainRecord(raw.capabilities)
      ) {
        return null;
      }
      const companions: WatchCompanionSummary[] = [];
      for (const entry of raw.companions.slice(0, WATCH_VOICE_MAX_COMPANIONS)) {
        const parsed = parseWatchCompanion(entry);
        if (parsed) companions.push(parsed);
      }
      let sessions: WatchSessionSummary[] | undefined;
      if (Array.isArray(raw.sessions)) {
        sessions = [];
        for (const entry of raw.sessions.slice(0, WATCH_VOICE_MAX_SESSIONS)) {
          const parsed = parseWatchSessionSummary(entry);
          if (parsed) sessions.push(parsed);
        }
      }
      let approvals: WatchApprovalItem[] | undefined;
      if (Array.isArray(raw.approvals)) {
        approvals = [];
        for (const entry of raw.approvals.slice(0, WATCH_VOICE_MAX_APPROVALS)) {
          const parsed = parseWatchApprovalItem(entry);
          if (parsed) approvals.push(parsed);
        }
      }
      let standaloneStatus: WatchStandaloneAuthStatus | undefined;
      if (isPlainRecord(raw.standaloneStatus)) {
        const expiresAtMs =
          raw.standaloneStatus.expiresAtMs === undefined
            ? undefined
            : finiteBoundedNumber(raw.standaloneStatus.expiresAtMs, 0, Number.MAX_SAFE_INTEGER) ?? undefined;
        const realm =
          typeof raw.standaloneStatus.realm === 'string' && VALID_REALMS.has(raw.standaloneStatus.realm as 'cn' | 'global' | 'dev')
            ? (raw.standaloneStatus.realm as 'cn' | 'global' | 'dev')
            : undefined;
        const reason =
          raw.standaloneStatus.reason === 'ready' ||
          raw.standaloneStatus.reason === 'expired' ||
          raw.standaloneStatus.reason === 'not_provisioned' ||
          raw.standaloneStatus.reason === 'self_hosted_relay_unsupported' ||
          raw.standaloneStatus.reason === 'signed_out'
            ? raw.standaloneStatus.reason
            : undefined;
        standaloneStatus = {
          provisioned: Boolean(raw.standaloneStatus.provisioned),
          valid: Boolean(raw.standaloneStatus.valid),
          ...(expiresAtMs !== undefined ? { expiresAtMs: Math.round(expiresAtMs) } : {}),
          ...(realm ? { realm } : {}),
          ...(reason ? { reason } : {}),
        };
      }
      const call = raw.call === null ? null : parseCallSnapshot(raw.call);
      if (raw.call !== null && !call) return null;
      const rawCodecs = Array.isArray(raw.capabilities.supportedCodecs)
        ? raw.capabilities.supportedCodecs
        : ['ima_adpcm', 'pcm16'];
      const supportedCodecs = rawCodecs.filter(
        (c): c is WatchAudioCodec => typeof c === 'string' && VALID_CODECS.has(c as WatchAudioCodec),
      );
      const accountId = optionalBoundedString(raw.accountId, 128);
      const hosts = parseWatchHosts(raw.hosts);
      const questions = parseWatchQuestions(raw.questions);
      return {
        type: 'snapshot',
        protocolVersion,
        revision,
        phoneAccountReady: raw.phoneAccountReady,
        reason: raw.reason as WatchUnavailableReason,
        companions,
        selectedCompanionId: raw.selectedCompanionId.slice(0, 128),
        ...(sessions !== undefined ? { sessions } : {}),
        ...(approvals !== undefined ? { approvals } : {}),
        ...(accountId ? { accountId } : {}),
        ...(hosts ? { hosts } : {}),
        ...(questions ? { questions } : {}),
        call,
        ...(standaloneStatus ? { standaloneStatus } : {}),
        capabilities: {
          watchAudioSupported: Boolean(raw.capabilities.watchAudioSupported),
          standaloneSupported: Boolean(raw.capabilities.standaloneSupported),
          supportedCodecs: supportedCodecs.length ? supportedCodecs : ['ima_adpcm', 'pcm16'],
          ...(raw.capabilities.approvalsSupported === true ? { approvalsSupported: true } : {}),
          ...(raw.capabilities.sessionsSupported === true ? { sessionsSupported: true } : {}),
          ...(raw.capabilities.voiceSettingsSupported === true ? { voiceSettingsSupported: true } : {}),
        },
      };
    }
    case 'call_state': {
      const call = parseCallSnapshot(raw.call);
      if (!call) return null;
      return { type: 'call_state', call };
    }
    case 'transcript': {
      const callId = boundedString(raw.callId, 64);
      if (!callId || typeof raw.liveDraft !== 'string' || !Array.isArray(raw.items)) return null;
      const items: WatchTranscriptItem[] = [];
      for (const entry of raw.items.slice(0, WATCH_VOICE_MAX_TRANSCRIPT_ITEMS)) {
        if (!isPlainRecord(entry)) continue;
        const id = boundedString(entry.id, 128);
        const kind =
          entry.kind === 'user' || entry.kind === 'assistant' || entry.kind === 'task'
            ? entry.kind
            : null;
        const text = typeof entry.text === 'string' ? entry.text.slice(0, 512) : null;
        if (!id || !kind || text === null) continue;
        const handoffState =
          entry.handoffState === 'sending' ||
          entry.handoffState === 'accepted' ||
          entry.handoffState === 'completed' ||
          entry.handoffState === 'failed'
            ? entry.handoffState
            : undefined;
        const time = optionalBoundedString(entry.time, 16);
        items.push({
          id,
          kind,
          text,
          ...(handoffState ? { handoffState } : {}),
          ...(entry.failed === true ? { failed: true } : {}),
          ...(time ? { time } : {}),
        });
      }
      return {
        type: 'transcript',
        callId,
        liveDraft: raw.liveDraft.slice(0, 512),
        items,
      };
    }
    case 'stop_playback': {
      const callId = boundedString(raw.callId, 64);
      const playbackGeneration = nonNegativeSafeInt(raw.playbackGeneration);
      if (!callId || playbackGeneration === null) return null;
      const throughResponse =
        raw.throughResponse === undefined
          ? undefined
          : nonNegativeSafeInt(raw.throughResponse, 2_000) ?? undefined;
      return {
        type: 'stop_playback',
        callId,
        playbackGeneration,
        ...(throughResponse !== undefined ? { throughResponse } : {}),
      };
    }
    case 'audio_cue': {
      const callId = boundedString(raw.callId, 64);
      const kind =
        raw.kind === 'connected' || raw.kind === 'disconnect' || raw.kind === 'reconnected'
          ? raw.kind
          : null;
      if (!callId || !kind) return null;
      return { type: 'audio_cue', callId, kind };
    }
    case 'pong': {
      const sentAtMs = finiteBoundedNumber(raw.sentAtMs, 0, Number.MAX_SAFE_INTEGER);
      const serverNowMs = finiteBoundedNumber(raw.serverNowMs, 0, Number.MAX_SAFE_INTEGER);
      if (sentAtMs === null || serverNowMs === null) return null;
      const callId = optionalBoundedString(raw.callId, 64);
      return {
        type: 'pong',
        ...(callId ? { callId } : {}),
        sentAtMs: Math.round(sentAtMs),
        serverNowMs: Math.round(serverNowMs),
      };
    }
    case 'sessions_update': {
      if (!Array.isArray(raw.sessions)) return null;
      const sessions: WatchSessionSummary[] = [];
      for (const entry of raw.sessions.slice(0, WATCH_VOICE_MAX_SESSIONS)) {
        const parsed = parseWatchSessionSummary(entry);
        if (parsed) sessions.push(parsed);
      }
      return { type: 'sessions_update', sessions };
    }
    case 'session_detail': {
      if (!isPlainRecord(raw.detail)) return null;
      const d = raw.detail;
      const sessionId = boundedString(d.sessionId, 128);
      const deviceId = boundedString(d.deviceId, 128);
      const title = boundedString(d.title, 160);
      const status =
        typeof d.status === 'string' && VALID_SESSION_STATUSES.has(d.status as WatchSessionStatus)
          ? (d.status as WatchSessionStatus)
          : null;
      if (!sessionId || !deviceId || !title || !status || !Array.isArray(d.messages)) return null;
      const messages: WatchSessionMessagePreview[] = [];
      for (const entry of d.messages.slice(0, WATCH_VOICE_MAX_DETAIL_MESSAGES)) {
        if (!isPlainRecord(entry)) continue;
        const id = boundedString(entry.id, 128);
        const role =
          entry.role === 'user' || entry.role === 'assistant' || entry.role === 'system'
            ? entry.role
            : null;
        const text = typeof entry.text === 'string' ? entry.text.slice(0, 512) : null;
        if (!id || !role || text === null) continue;
        const time = optionalBoundedString(entry.time, 16);
        messages.push({ id, role, text, ...(time ? { time } : {}) });
      }
      const pendingApprovals: WatchApprovalItem[] = [];
      if (Array.isArray(d.pendingApprovals)) {
        for (const entry of d.pendingApprovals.slice(0, WATCH_VOICE_MAX_APPROVALS)) {
          const parsed = parseWatchApprovalItem(entry);
          if (parsed) pendingApprovals.push(parsed);
        }
      }
      const hostName = optionalBoundedString(d.hostName, 128);
      const companionId = optionalBoundedString(d.companionId, 128);
      const focusId = optionalBoundedString(raw.focusId, 128);
      return {
        type: 'session_detail',
        ...(focusId ? { focusId } : {}),
        detail: {
          sessionId,
          deviceId,
          title,
          ...(hostName ? { hostName } : {}),
          status,
          ...(companionId ? { companionId } : {}),
          messages,
          pendingApprovals,
        },
      };
    }
    case 'session_created': {
      const clientRequestId = boundedString(raw.clientRequestId, 128);
      if (!clientRequestId || typeof raw.ok !== 'boolean') return null;
      const session = raw.session === undefined ? undefined : parseWatchSessionSummary(raw.session) ?? undefined;
      const error = optionalBoundedString(raw.error, 200);
      return {
        type: 'session_created',
        clientRequestId,
        ok: raw.ok,
        ...(session ? { session } : {}),
        ...(error ? { error } : {}),
      };
    }
    case 'session_message_result': {
      const clientId = boundedString(raw.clientId, 128);
      const sessionId = boundedString(raw.sessionId, 128);
      if (!clientId || !sessionId || typeof raw.ok !== 'boolean') return null;
      const error = optionalBoundedString(raw.error, 200);
      return {
        type: 'session_message_result',
        clientId,
        sessionId,
        ok: raw.ok,
        ...(error ? { error } : {}),
      };
    }
    case 'approval_update': {
      if (!Array.isArray(raw.approvals)) return null;
      const approvals: WatchApprovalItem[] = [];
      for (const entry of raw.approvals.slice(0, WATCH_VOICE_MAX_APPROVALS)) {
        const parsed = parseWatchApprovalItem(entry);
        if (parsed) approvals.push(parsed);
      }
      return { type: 'approval_update', approvals };
    }
    case 'approval_result': {
      const requestId = boundedString(raw.requestId, 128);
      const sessionId = boundedString(raw.sessionId, 128);
      const outcome =
        typeof raw.outcome === 'string' && VALID_APPROVAL_OUTCOMES.has(raw.outcome as WatchApprovalOutcome)
          ? (raw.outcome as WatchApprovalOutcome)
          : null;
      if (!requestId || !sessionId || !outcome) return null;
      const message = optionalBoundedString(raw.message, 200);
      return {
        type: 'approval_result',
        requestId,
        sessionId,
        outcome,
        ...(message ? { message } : {}),
      };
    }
    case 'hosts_update': {
      const hosts = parseWatchHosts(raw.hosts);
      return hosts ? { type: 'hosts_update', hosts } : null;
    }
    case 'question_update': {
      const questions = parseWatchQuestions(raw.questions);
      return questions ? { type: 'question_update', questions } : null;
    }
    case 'question_result': {
      const requestId = boundedString(raw.requestId, 128);
      const sessionId = boundedString(raw.sessionId, 128);
      if (!requestId || !sessionId || !VALID_APPROVAL_OUTCOMES.has(raw.outcome as WatchApprovalOutcome)) return null;
      return { type: 'question_result', requestId, sessionId, outcome: raw.outcome as WatchApprovalOutcome };
    }
    case 'wake_result': {
      const deviceId = boundedString(raw.deviceId, 128);
      return deviceId && typeof raw.ok === 'boolean' ? { type: 'wake_result', deviceId, ok: raw.ok } : null;
    }
    case 'open_on_phone_result': {
      const deviceId = boundedString(raw.deviceId, 128);
      const sessionId = boundedString(raw.sessionId, 128);
      return deviceId && sessionId && typeof raw.ok === 'boolean'
        ? { type: 'open_on_phone_result', deviceId, sessionId, ok: raw.ok }
        : null;
    }
    case 'voice_settings': {
      if (!isPlainRecord(raw.settings)) return null;
      const s = raw.settings;
      const error =
        s.error === 'unsupported_host' || s.error === 'offline' || s.error === 'failed'
          ? s.error
          : undefined;
      const companionId = boundedString(s.companionId, 128) ?? (error && s.companionId === '' ? '' : null);
      const deviceId = boundedString(s.deviceId, 128) ?? (error && s.deviceId === '' ? '' : null);
      if (companionId === null || deviceId === null || !Array.isArray(s.models)) return null;
      const models: WatchVoiceSettingModelOption[] = [];
      for (const entry of s.models.slice(0, WATCH_VOICE_MAX_SETTINGS_MODELS)) {
        if (!isPlainRecord(entry)) continue;
        const id = boundedString(entry.id, 128);
        const name = boundedString(entry.name, 128);
        const providerId = boundedString(entry.providerId, 128);
        const providerName = boundedString(entry.providerName, 128);
        const protocol =
          typeof entry.protocol === 'string' && VALID_VOICE_PROTOCOLS.has(entry.protocol as WatchVoiceSelection['protocol'])
            ? (entry.protocol as WatchVoiceSelection['protocol'])
            : null;
        if (!id || !name || !providerId || !providerName || !protocol || !Array.isArray(entry.voices)) {
          continue;
        }
        const agent =
          typeof entry.agent === 'string' && VALID_VOICE_AGENTS.has(entry.agent as 'claude-code' | 'codex' | 'pi')
            ? (entry.agent as 'claude-code' | 'codex' | 'pi')
            : undefined;
        const voices: WatchVoiceSettingVoiceOption[] = [];
        for (const v of entry.voices.slice(0, WATCH_VOICE_MAX_SETTINGS_VOICES)) {
          if (!isPlainRecord(v)) continue;
          const vid = boundedString(v.id, 128);
          const vname = boundedString(v.name, 128);
          if (vid && vname) voices.push({ id: vid, name: vname });
        }
        models.push({
          id,
          name,
          providerId,
          providerName,
          ...(agent ? { agent } : {}),
          protocol,
          voices,
        });
      }
      const selection = s.selection === null || s.selection === undefined ? null : parseWatchVoiceSelection(s.selection);
      const resolvedDefault =
        s.resolvedDefault === null || s.resolvedDefault === undefined
          ? null
          : parseWatchVoiceSelection(s.resolvedDefault);
      return {
        type: 'voice_settings',
        settings: {
          companionId,
          deviceId,
          models,
          selection,
          resolvedDefault,
          ...(error ? { error } : {}),
        },
      };
    }
    case 'standalone_auth_sync': {
      if (!isPlainRecord(raw.bundle)) return null;
      const b = raw.bundle;
      if (b.version !== 1 || b.authScheme !== 'Bearer') return null;
      const accountId = boundedString(b.accountId, 128);
      const realm =
        typeof b.realm === 'string' && VALID_REALMS.has(b.realm as 'cn' | 'global' | 'dev')
          ? (b.realm as 'cn' | 'global' | 'dev')
          : null;
      const relayWsUrl = boundedString(b.relayWsUrl, 512);
      const accessToken = boundedString(b.accessToken, 4_096);
      const issuedAtMs = finiteBoundedNumber(b.issuedAtMs, 0, Number.MAX_SAFE_INTEGER);
      const expiresAtMs = finiteBoundedNumber(b.expiresAtMs, 0, Number.MAX_SAFE_INTEGER);
      if (!accountId || !realm || !relayWsUrl || !accessToken || issuedAtMs === null || expiresAtMs === null) {
        return null;
      }
      if (!/^wss?:\/\//.test(relayWsUrl)) return null;
      const primaryDeviceId = optionalBoundedString(b.primaryDeviceId, 128);
      const knownHosts: WatchStandaloneKnownHost[] = [];
      if (Array.isArray(b.knownHosts)) {
        for (const host of b.knownHosts.slice(0, 16)) {
          if (!isPlainRecord(host)) continue;
          const deviceId = boundedString(host.deviceId, 128);
          const name = boundedString(host.name, 128);
          if (deviceId && name) {
            knownHosts.push({ deviceId, name, online: Boolean(host.online) });
          }
        }
      }
      const companions: WatchCompanionSummary[] = [];
      if (Array.isArray(b.companions)) {
        for (const entry of b.companions.slice(0, WATCH_VOICE_MAX_COMPANIONS)) {
          const parsed = parseWatchCompanion(entry);
          if (parsed) companions.push(parsed);
        }
      }
      return {
        type: 'standalone_auth_sync',
        bundle: {
          version: 1,
          accountId,
          realm,
          relayWsUrl,
          authScheme: 'Bearer',
          accessToken,
          issuedAtMs: Math.round(issuedAtMs),
          expiresAtMs: Math.round(expiresAtMs),
          ...(primaryDeviceId ? { primaryDeviceId } : {}),
          knownHosts,
          companions,
        },
      };
    }
    case 'standalone_auth_revoke': {
      const reason =
        raw.reason === 'logout' ||
        raw.reason === 'account_switch' ||
        raw.reason === 'revoked' ||
        raw.reason === 'self_hosted_relay'
          ? raw.reason
          : null;
      if (!reason) return null;
      const accountId = optionalBoundedString(raw.accountId, 128);
      return {
        type: 'standalone_auth_revoke',
        reason,
        ...(accountId ? { accountId } : {}),
      };
    }
    default:
      return null;
  }
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_CANONICAL_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BASE64_BINARY_CHUNK_SIZE = 0x2000;

function encodeBase64Manually(bytes: Uint8Array): string {
  const table = BASE64_ALPHABET;
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += table[(triple >> 18) & 63];
    out += table[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? table[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? table[triple & 63] : '=';
  }
  return out;
}

function decodeBase64Manually(base64: string): Uint8Array {
  const alphabet = BASE64_ALPHABET;
  const clean = base64.replace(/[\r\n\s]+/g, '').replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const value = alphabet.indexOf(clean[i]!);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset++] = (buffer >> bits) & 0xff;
    }
  }
  return offset === out.length ? out : out.subarray(0, offset);
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  if (typeof btoa !== 'function') return encodeBase64Manually(bytes);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += BASE64_BINARY_CHUNK_SIZE) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + BASE64_BINARY_CHUNK_SIZE)));
  }
  return btoa(parts.join(''));
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  if (typeof atob === 'function' && BASE64_CANONICAL_PATTERN.test(base64)) {
    const binary = atob(base64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }
  return decodeBase64Manually(base64);
}
