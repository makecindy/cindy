export const WATCH_VOICE_PROTOCOL_VERSION = 1;

/** Compact binary frame header ("CW" v1, big-endian, 24 bytes fixed). */
export const WATCH_AUDIO_FRAME_HEADER_BYTES = 24;
export const WATCH_AUDIO_MAX_ITEM_ID_BYTES = 128;
export const WATCH_AUDIO_MAX_SAMPLE_RATE = 48_000;
export const WATCH_AUDIO_MAX_PAYLOAD_BYTES = 16_000;
export const WATCH_AUDIO_MAX_PACKET_BYTES = 16_384;
export const WATCH_VOICE_MAX_TRANSCRIPT_ITEMS = 8;
export const WATCH_VOICE_MAX_COMPANIONS = 24;

export const WATCH_AUDIO_MAGIC_0 = 0x43; // 'C'
export const WATCH_AUDIO_MAGIC_1 = 0x57; // 'W'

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
  | 'connectionFailed';

export type WatchCompanionSummary = {
  id: string;
  name: string;
  monogram: string;
  hostName?: string;
  hostOnline: boolean;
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
      reason: 'user' | 'wrist_idle' | 'audio_error';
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
      call: WatchCallSnapshot | null;
      capabilities: {
        watchAudioSupported: boolean;
        standaloneSupported: false;
        supportedCodecs: WatchAudioCodec[];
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
  'connectionFailed',
]);
const VALID_ERROR_CODES = new Set<WatchVoiceErrorCode>([
  'phone_not_paired',
  'phone_unreachable',
  'phone_away',
  'phone_sign_in_required',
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

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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
  if (!Number.isInteger(frame.sampleRate) || frame.sampleRate < 8_000 || frame.sampleRate > WATCH_AUDIO_MAX_SAMPLE_RATE) {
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
  if (sampleRate < 8_000 || sampleRate > WATCH_AUDIO_MAX_SAMPLE_RATE) return null;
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
        raw.reason === 'user' || raw.reason === 'wrist_idle' || raw.reason === 'audio_error'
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
        if (!isPlainRecord(entry)) continue;
        const id = boundedString(entry.id, 128);
        const name = boundedString(entry.name, 128);
        const monogram = boundedString(entry.monogram, 4) ?? name?.slice(0, 1) ?? 'C';
        if (!id || !name) continue;
        const hostName = optionalBoundedString(entry.hostName, 128);
        companions.push({
          id,
          name,
          monogram,
          ...(hostName ? { hostName } : {}),
          hostOnline: Boolean(entry.hostOnline),
        });
      }
      const call = raw.call === null ? null : parseCallSnapshot(raw.call);
      if (raw.call !== null && !call) return null;
      const rawCodecs = Array.isArray(raw.capabilities.supportedCodecs)
        ? raw.capabilities.supportedCodecs
        : ['ima_adpcm', 'pcm16'];
      const supportedCodecs = rawCodecs.filter(
        (c): c is WatchAudioCodec => typeof c === 'string' && VALID_CODECS.has(c as WatchAudioCodec),
      );
      return {
        type: 'snapshot',
        protocolVersion,
        revision,
        phoneAccountReady: raw.phoneAccountReady,
        reason: raw.reason as WatchUnavailableReason,
        companions,
        selectedCompanionId: raw.selectedCompanionId.slice(0, 128),
        call,
        capabilities: {
          watchAudioSupported: Boolean(raw.capabilities.watchAudioSupported),
          standaloneSupported: false,
          supportedCodecs: supportedCodecs.length ? supportedCodecs : ['ima_adpcm', 'pcm16'],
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
    default:
      return null;
  }
}

export function encodeBytesToBase64(bytes: Uint8Array): string {
  const table = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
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

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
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
