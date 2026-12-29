import type { VoiceCallRecord } from '@cindy/maker-core';
export { readVoiceCallRecord } from '@cindy/maker-shared/voice-call-record';
export type { VoiceCallRecord } from '@cindy/maker-core';
import type { AudioTrace, ConversationInputEvent } from '@cindy/voice-input-core';
import type { AgentKind } from '@cindy/model-providers';
import type { AgentRequestReceipt } from './forwardedRequest.js';
import type {
  RealtimeProtocol,
  RealtimeVoiceSelection,
  RealtimeVoiceModel,
  RealtimeVoiceEvent,
  RealtimePlaybackPosition,
  RealtimeVoiceTier,
  RealtimeVoiceTierVoicePreference,
  RealtimeVoiceTierVoicePreferences,
} from './realtimeVoice.js';

export const VOICE_CALL_MODES = ['realtime', 'speech'] as const;
export type VoiceCallMode = (typeof VOICE_CALL_MODES)[number];
export const DEFAULT_VOICE_CALL_MODE: VoiceCallMode = 'realtime';
export const DEFAULT_VOICE_CALL_OPENING_GREETING = true;

export type CompanionVoiceOverride = {
  mode?: VoiceCallMode;
  realtimeVoice?: string;
  realtimeProtocol?: RealtimeProtocol;
  realtimeModelKey?: string;
  speechVoice?: string;
  speechModelKey?: string;
  speechProtocol?: SpeechProtocol;
};

export type GlobalVoiceConversationPreference = {
  mode: VoiceCallMode;
  modeCustomized: boolean;
  realtimeTier?: RealtimeVoiceTier;
  realtimeTierCustomized?: boolean;
  realtimeTierVoicePreferences?: RealtimeVoiceTierVoicePreferences;
  realtimeSelection: RealtimeVoiceSelection | null;
  previousRealtimeSelection?: RealtimeVoiceSelection;
  speechSelection: VoiceConversationSelection | null;
  sentencePlayback: boolean;
  sentencePlaybackCustomized: boolean;
  openingGreeting: boolean;
  openingGreetingCustomized: boolean;
  customized: boolean;
};

export type EffectiveVoiceCallConfig = {
  mode: VoiceCallMode;
  modeExplicit: boolean;
  modeAutoFallback: boolean;
  selection: VoiceCallSelection | null;
  speechSelection: VoiceConversationSelection | null;
  realtimeSelection: RealtimeVoiceSelection | null;
  voiceOverrideFallback: boolean;
  modelName?: string;
  sentencePlayback: boolean;
  openingGreeting: boolean;
};

export function isVoiceCallTaskMessage(
  clientId: string,
  sessionId: string,
  text: string,
  receipt: unknown,
): boolean {
  if (!receipt || typeof receipt !== 'object') return false;
  const candidate = receipt as Partial<AgentRequestReceipt>;
  const source = candidate.kind === 'agent-request' ? candidate.request : undefined;
  if (typeof source?.clientId !== 'string' || !source.clientId
    || source.sessionId !== sessionId || source.userText !== text) return false;
  const prefix = 'voice-task:';
  const suffix = `:${source.clientId}`;
  return clientId.startsWith(prefix) && clientId.endsWith(suffix)
    && clientId.length > prefix.length + suffix.length;
}

export type VoiceCallSnapshot = {
  callRecord?: VoiceCallRecord;
  phase:
    | 'idle'
    | 'connecting'
    | 'microphone'
    | 'listening'
    | 'thinking'
    | 'preparing'
    | 'speaking'
    | 'sleeping'
    | 'paused'
    | 'error';
  transcript: string;
  unsent: string;
  questionDraft?: string;
  level: number;
  error:
    | 'connection'
    | 'busy'
    | 'quota'
    | 'microphone'
    | 'send'
    | 'speech'
    | 'speechTimeout'
    | 'guideOutdated'
    | 'companionSpeechUnsupported'
    | 'modelUnavailable'
    | 'unsupportedHost'
    | 'hostOffline'
    | null;
  muted: boolean;
  microphonePending: boolean;
  microphoneError: boolean;
  speakerFiltered: boolean;
  serverModel?: string;
  reconnecting?: { attempt: number; maxAttempts: number } | null;
  exitCountdown: {
    reason: 'idle' | 'farewell' | 'semantic';
    secondsRemaining: number;
    waitingForSend?: boolean;
  } | null;
};
export type VoiceCallBot = {
  id: string;
  name: string;
  kind?: 'companion' | 'session';
  deviceId?: string;
  deviceName?: string;
  projectName?: string;
  templateId?: string;
  avatar?: string | null;
  avatarColor?: string | null;
};
export type VoiceCallStatus = {
  open: boolean;
  bot: VoiceCallBot;
  sessionId: string;
  callId: string | null;
  state: VoiceCallSnapshot;
  loading: boolean;
  blocked: boolean;
  configurationError: boolean;
  questionPending: boolean;
  questionElsewhere: boolean;
};

export function canReplaceFailedVoiceCall(status: VoiceCallStatus): boolean {
  return status.open && status.state.phase === 'error' && status.callId === null &&
    !status.loading && !status.blocked && !status.state.unsent && !status.state.questionDraft;
}

export type VoiceCallStatusUpdate =
  | { status: VoiceCallStatus | null }
  | { level: number }
  | { ready: boolean };
export type VoiceCallCommand =
  | { type: 'start'; bot: VoiceCallBot; sessionId: string; wakeEpoch?: number }
  | {
      type: 'end' | 'mute' | 'interrupt' | 'send' | 'cancel-exit' | 'resume';
      sessionId: string;
      wakeEpoch?: number;
    };

export type VoiceExitDecision = boolean | 'submit_then_exit';

export { speechSpeedRange, isSpeechSpeedSupported, resolveSpeechSpeed } from './speechProtocols.js';
export type { SpeechProtocol } from './speechProtocols.js';
import { SPEECH_PROTOCOLS, type SpeechProtocol, type SpeechSpeedRange } from './speechProtocols.js';

export type SpeechModelSelection = {
  providerId?: string;
  agent?: AgentKind;
  modelId: string;
  protocol?: SpeechProtocol;
};
export type VoiceConversationSelection = SpeechModelSelection & {
  mode?: 'speech';
  voice: string;
  speed?: number;
};
export type SpeechVoice = { id: string; name: string };
export type SpeechVoiceCatalog = {
  voices: SpeechVoice[];
  source: 'provider' | 'reference' | 'mixed' | 'manual';
  truncated?: boolean;
  customVoicesUnavailable?: boolean;
};
export type VoicePreviewSelection = VoiceConversationSelection | RealtimeVoiceSelection;
export type SpeechPreviewStart = VoicePreviewSelection & {
  previewId: string;
  botId?: string;
  sessionId?: string;
  text: string;
};
export type VoiceConversationModel = {
  pickerVisible?: boolean;
  id: string;
  name: string;
  providerId?: string;
  providerName?: string;
  agent?: AgentKind;
  protocol?: SpeechProtocol;
  outputFormat?: 'mp3';
  protocolLocked?: boolean;
  speedRange?: SpeechSpeedRange;
  defaultVoice?: string;
};
export type VoiceConversationPreference = {
  selection: VoiceConversationSelection | null;
  customized: boolean;
  sentencePlayback?: boolean;
  realtimeSelection?: RealtimeVoiceSelection | null;
  previousRealtimeSelection?: RealtimeVoiceSelection;
  companionOverride?: CompanionVoiceOverride;
  global?: GlobalVoiceConversationPreference;
};
export type EncodedSpeechAudio = { format: 'mp3'; data: ArrayBuffer };
export type SpeechAudioResult = { sampleRate: number } | EncodedSpeechAudio;
export const MAX_ENCODED_SPEECH_BYTES = 8 * 1024 * 1024;
export type SpeechStartResult = SpeechAudioResult | { deferred: true };
export { voiceModelKey } from '@cindy/device-link';
export type VoiceConversationEvent = {
  callId: string;
  inputGeneration?: number;
  event:
    | ConversationInputEvent
    | RealtimeVoiceEvent
    | { type: 'ended' }
    | { type: 'call-record'; record: VoiceCallRecord }
    | { type: 'speaker-filtered' }
    | { type: 'dictation-suspended'; suspended: boolean };
};
export type VoiceOpeningGreetingResult = {
  played: boolean;
  text?: string;
};
export type VoiceCallSelection = VoiceConversationSelection | RealtimeVoiceSelection;
export type VoiceConversationStart = VoiceCallSelection & {
  callId: string;
  botId?: string;
  sessionId: string;
};
export type RemoteVoiceConversationStart = {
  remote: true;
  deviceId: string;
  callId: string;
  botId?: string;
  sessionId: string;
  locale?: string;
};
export type VoiceConversationStartInput = (VoiceConversationStart | RemoteVoiceConversationStart) & {
  wakeEpoch?: number;
};
export type VoiceConversationStartResult = {
  callId: string;
  inputGeneration?: number;
  mode?: VoiceCallMode;
  openingGreeting?: boolean;
  playInteractionSound?: boolean;
  submitRetainedText?: true;
  serverModel?: string;
};
export interface VoiceConversationApi {
  realtimeCustomVoices?(route: Pick<RealtimeVoiceSelection, 'providerId' | 'agent' | 'modelId'>, requestId: string): Promise<SpeechVoiceCatalog>;
  cancelRealtimeCustomVoices?(requestId: string): Promise<void>;
  realtimeModels?(): Promise<RealtimeVoiceModel[]>;
  globalPreference?(): Promise<GlobalVoiceConversationPreference>;
  setGlobalMode?(mode: VoiceCallMode | null): Promise<GlobalVoiceConversationPreference>;
  setGlobalRealtimeTier?(
    tier: RealtimeVoiceTier | null,
    voicePref?: RealtimeVoiceTierVoicePreference | null,
  ): Promise<GlobalVoiceConversationPreference>;
  setGlobalRealtimePreference?(selection: RealtimeVoiceSelection | null): Promise<GlobalVoiceConversationPreference>;
  setGlobalSpeechPreference?(
    selection: VoiceConversationSelection | null | undefined,
    sentencePlayback?: boolean | null,
  ): Promise<GlobalVoiceConversationPreference>;
  setGlobalOpeningGreeting?(enabled: boolean | null): Promise<GlobalVoiceConversationPreference>;
  playOpeningGreeting?(callId: string): Promise<VoiceOpeningGreetingResult>;
  setCompanionOverride?(
    botId: string,
    override: CompanionVoiceOverride | null,
  ): Promise<VoiceConversationPreference>;
  effectiveConfig?(botId?: string): Promise<EffectiveVoiceCallConfig>;
  setRealtimePreference?(botId: string, selection: RealtimeVoiceSelection | null): Promise<VoiceConversationPreference>;
  setRealtimeQuestion?(callId: string, pending: boolean): Promise<void>;
  models(): Promise<VoiceConversationModel[]>;
  voices(selection: SpeechModelSelection): Promise<SpeechVoiceCatalog>;
  preview(input: SpeechPreviewStart): Promise<SpeechAudioResult>;
  readPreview(previewId: string): Promise<{ pcm: ArrayBuffer; done: boolean }>;
  stopPreview(previewId: string): Promise<void>;
  preference(botId: string): Promise<VoiceConversationPreference>;
  setPreference(
    botId: string,
    selection: VoiceConversationSelection | null | undefined,
    sentencePlayback?: boolean | null,
  ): Promise<VoiceConversationPreference>;
  start(input: VoiceConversationStartInput): Promise<VoiceConversationStartResult>;
  promoteTurn?(callId: string, inputId: string): Promise<boolean>;
  submitTurn?(callId: string, inputId: string, text: string, forceHandoff: boolean): Promise<boolean>;
  startPlayback(input: VoiceConversationStart & { messageId?: string }): Promise<{ callId: string; replyText?: string }>;
  classifyExit(
    callId: string,
    utteranceId: string,
    inputGeneration: number,
  ): Promise<VoiceExitDecision>;
  audio(input: {
    callId: string;
    pcm: ArrayBuffer;
    inputGeneration?: number;
    trace?: AudioTrace;
  }): void;
  setInputMuted(callId: string, muted: boolean): Promise<{ inputGeneration: number }>;
  setCallSleeping(
    callId: string,
    sleeping: boolean,
    wakeEpoch?: number,
  ): Promise<{ inputGeneration: number }>;
  finishUtterance(callId: string): Promise<void>;
  end(callId: string, wakeEpoch?: number): Promise<void>;
  speak(input: {
    callId: string;
    requestId: string;
    text: string;
    streaming?: boolean;
  }): Promise<SpeechStartResult>;
  readSpeech(callId: string, requestId: string): Promise<{ pcm: ArrayBuffer; done: boolean }>;
  interrupt(callId: string, position?: RealtimePlaybackPosition, throughResponse?: number): Promise<void>;
  onEvent(callback: (event: VoiceConversationEvent) => void): () => void;
  callStatus(): Promise<VoiceCallStatus | null>;
  publishCallStatus(update: VoiceCallStatusUpdate): void;
  callCommand(command: VoiceCallCommand): Promise<{ ok: boolean }>;
  onCallStatus(callback: (update: VoiceCallStatusUpdate) => void): () => void;
  onCallCommand(callback: (command: VoiceCallCommand) => void): () => void;
  runVoiceConductorBenchmark?(input?: {
    models?: Array<string | { modelId: string; voice?: string; label?: string }>;
    voice?: string;
    targetKind?: 'companion' | 'session';
    scenarioIds?: string[];
    split?: 'all' | 'core' | 'held-out';
    runs?: number;
    probeProtocol?: boolean;
    audioVad?: boolean | { pauseCasesMs?: number[] };
  }): Promise<unknown>;
}

export function normalizeVoiceConversationSelection(
  value: unknown,
): VoiceConversationSelection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const route = normalizeSpeechModelSelection(value);
  const voice = normalizeSpeechVoiceId((value as Partial<VoiceConversationSelection>).voice);
  const speed = (value as Partial<VoiceConversationSelection>).speed;
  if (speed !== undefined && (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.25 || speed > 4))
    return undefined;
  return route && voice ? { ...route, voice, ...(speed !== undefined ? { speed } : {}) } : undefined;
}

export function normalizeSpeechVoiceId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128) return undefined;
  const voice = value.trim();
  const invalid = [...value].some(
    (char) =>
      char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 || char === '/' || char === '\\',
  );
  return voice && !invalid ? voice : undefined;
}

export function normalizeSpeechModelSelection(value: unknown): SpeechModelSelection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { modelId, providerId, agent, protocol } = value as Partial<SpeechModelSelection>;
  if (
    typeof modelId !== 'string' ||
    !modelId.trim() ||
    modelId.length > 256 ||
    (providerId !== undefined &&
      (typeof providerId !== 'string' || !providerId.trim() || providerId.length > 256)) ||
    (protocol !== undefined && !SPEECH_PROTOCOLS.includes(protocol)) ||
    ((providerId === undefined || providerId === 'xd') &&
      protocol !== undefined &&
      protocol !== 'openai') ||
    (agent !== undefined && !['claude-code', 'codex', 'pi'].includes(agent)) ||
    (providerId !== undefined && providerId !== 'xd' && !agent) ||
    ((providerId === undefined || providerId === 'xd') && agent !== undefined)
  )
    return undefined;
  return {
    modelId: modelId.trim(),
    ...(providerId ? { providerId } : {}),
    ...(agent ? { agent } : {}),
    ...(protocol ? { protocol } : {}),
  };
}

export function normalizeVoiceConversationPreferences(
  value: unknown,
): Record<string, VoiceConversationSelection | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([id, raw]) => {
      const selection = raw === null ? null : normalizeVoiceConversationSelection(raw);
      return id.trim() && id.length <= 256 && selection !== undefined ? [[id, selection]] : [];
    }),
  );
}

export function normalizeSentencePlaybackOverrides(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([id, enabled]) => id.trim() && id.length <= 256 && typeof enabled === 'boolean',
    ),
  ) as Record<string, boolean>;
}

const COMPANION_REALTIME_PROTOCOLS: readonly RealtimeProtocol[] = [
  'openai-realtime',
  'qwen-audio-realtime',
  'glm-realtime',
  'gemini-live',
];

export function normalizeVoiceCallMode(value: unknown): VoiceCallMode | undefined {
  return value === 'realtime' || value === 'speech' ? value : undefined;
}

export function normalizeCompanionVoiceOverride(value: unknown): CompanionVoiceOverride | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Partial<CompanionVoiceOverride>;
  const mode = normalizeVoiceCallMode(raw.mode);
  const realtimeVoice = normalizeSpeechVoiceId(raw.realtimeVoice);
  const realtimeProtocol =
    realtimeVoice &&
    typeof raw.realtimeProtocol === 'string' &&
    COMPANION_REALTIME_PROTOCOLS.includes(raw.realtimeProtocol as RealtimeProtocol)
      ? (raw.realtimeProtocol as RealtimeProtocol)
      : undefined;
  const realtimeModelKey =
    realtimeVoice &&
    typeof raw.realtimeModelKey === 'string' &&
    raw.realtimeModelKey.trim().length > 0 &&
    raw.realtimeModelKey.length <= 512
      ? raw.realtimeModelKey
      : undefined;
  const speechVoice = normalizeSpeechVoiceId(raw.speechVoice);
  const speechModelKey =
    speechVoice &&
    typeof raw.speechModelKey === 'string' &&
    raw.speechModelKey.trim().length > 0 &&
    raw.speechModelKey.length <= 512
      ? raw.speechModelKey
      : undefined;
  const speechProtocol =
    speechVoice && raw.speechProtocol && SPEECH_PROTOCOLS.includes(raw.speechProtocol)
      ? raw.speechProtocol
      : undefined;
  if (!mode && !realtimeVoice && !speechVoice) return undefined;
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

export function normalizeCompanionVoiceOverrides(
  value: unknown,
): Record<string, CompanionVoiceOverride> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).flatMap(([id, raw]) => {
      const normalized = normalizeCompanionVoiceOverride(raw);
      return id.trim() && id.length <= 256 && normalized ? [[id, normalized]] : [];
    }),
  );
}
