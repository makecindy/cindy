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
/** App-wide default voice conversation mode: Realtime voice first. */
export const DEFAULT_VOICE_CALL_MODE: VoiceCallMode = 'realtime';
/** App-wide default for speaking a brief AI opening greeting after the entry cue. */
export const DEFAULT_VOICE_CALL_OPENING_GREETING = true;

/** Sparse per-companion override layered on top of the global voice configuration. */
export type CompanionVoiceOverride = {
  /** Absent = inherit global voice conversation mode. */
  mode?: VoiceCallMode;
  /** Absent = inherit global realtime voice. */
  realtimeVoice?: string;
  /** Protocol `realtimeVoice` was chosen for; detects global realtime model/protocol changes. */
  realtimeProtocol?: RealtimeProtocol;
  /** Model key for realtime voices scoped to a specific route. */
  realtimeModelKey?: string;
  /** Absent = inherit global speech (TTS) voice. */
  speechVoice?: string;
  /** Model key `speechVoice` was chosen for; detects global speech model changes. */
  speechModelKey?: string;
  /** Effective protocol used when choosing the speech voice, including inferred protocols. */
  speechProtocol?: SpeechProtocol;
};

/** App-level global voice conversation preferences (default + sparse overrides). */
export type GlobalVoiceConversationPreference = {
  mode: VoiceCallMode;
  modeCustomized: boolean;
  /** Active server-switchable recommended tier when not pinned to a Custom selection. */
  realtimeTier?: RealtimeVoiceTier;
  realtimeTierCustomized?: boolean;
  /** Per-tier voice/speed preferences while following recommended tiers (never pins modelId). */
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

/** Resolved effective voice call config for either an ordinary task or a companion. */
export type EffectiveVoiceCallConfig = {
  mode: VoiceCallMode;
  /** True when the effective mode was explicitly set (globally or per companion). */
  modeExplicit: boolean;
  /** True when default realtime auto-fell back to speech because no realtime model was available. */
  modeAutoFallback: boolean;
  /** Selected call payload ready for `start`, or null when the target mode has no usable model. */
  selection: VoiceCallSelection | null;
  /** Effective TTS selection (also used by message read-aloud regardless of call mode). */
  speechSelection: VoiceConversationSelection | null;
  /** Effective Realtime selection (resolved against available realtime models). */
  realtimeSelection: RealtimeVoiceSelection | null;
  /** True if a saved companion voice override was incompatible with the current global model/protocol and fell back. */
  voiceOverrideFallback: boolean;
  modelName?: string;
  sentencePlayback: boolean;
  openingGreeting: boolean;
};

/** Display-only recognition of the existing host-generated dispatch id and
 * protected source receipt. Never use this marker as permission or acceptance.
 * It works even when the call card is outside the current history page. */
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

/** Presentation frame of the one live call, published by the main window's call host. */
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
    | 'paused'
    | 'error';
  transcript: string;
  unsent: string;
  /** Partial question answers must never be concatenated into ordinary chat. */
  questionDraft?: string;
  level: number;
  error: 'connection' | 'busy' | 'quota' | 'microphone' | 'send' | 'speech' | 'speechTimeout' | 'guideOutdated' | null;
  muted: boolean;
  microphonePending: boolean;
  microphoneError: boolean;
  /** "Recognize my voice" just muted someone else; cleared shortly after. */
  speakerFiltered: boolean;
  /** Non-null while a dropped realtime socket is automatically reconnecting in place. */
  reconnecting?: { attempt: number; maxAttempts: number } | null;
  exitCountdown: {
    reason: 'idle' | 'farewell' | 'semantic';
    secondsRemaining: number;
    waitingForSend?: boolean;
  } | null;
};
export type VoiceCallBot = {
  /** Companion ID when `kind !== 'session'`; empty string for ordinary task sessions. */
  id: string;
  name: string;
  /** Absent / 'companion' = Companion chat; 'session' = ordinary task session. */
  kind?: 'companion' | 'session';
  /** Optional project name displayed for ordinary task calls. */
  projectName?: string;
  templateId?: string;
  avatar?: string | null;
  avatarColor?: string | null;
};
/** A call is owned by the app, not by a task page: every window renders this same state. */
export type VoiceCallStatus = {
  /** False only during the exit transition, before the status is cleared. */
  open: boolean;
  bot: VoiceCallBot;
  sessionId: string;
  callId: string | null;
  state: VoiceCallSnapshot;
  loading: boolean;
  blocked: boolean;
  configurationError: boolean;
  questionPending: boolean;
  /** The task asks a question, but its card is not on screen in the host window. */
  questionElsewhere: boolean;
};
/** Level-only updates keep PCM-rate meters from cloning the call record over IPC. */
export type VoiceCallStatusUpdate =
  | { status: VoiceCallStatus | null }
  | { level: number }
  /** The main window's call host can (or can no longer) receive commands. Never broadcast. */
  | { ready: boolean };
export type VoiceCallCommand =
  | { type: 'start'; bot: VoiceCallBot; sessionId: string }
  | {
      type: 'end' | 'mute' | 'interrupt' | 'send' | 'cancel-exit' | 'resume';
      sessionId: string;
    };

/** Call-local exit decision, observed alongside normal message dispatch.
 * true offers a cancellable countdown after acceptance; submit_then_exit closes
 * immediately after acceptance. Neither result retracts or resends the message.
 * Keep boolean outcomes for local bridge/test compatibility. */
export type VoiceExitDecision = boolean | 'submit_then_exit';

export { speechSpeedRange, isSpeechSpeedSupported, resolveSpeechSpeed } from './speechProtocols.js';
export type { SpeechProtocol } from './speechProtocols.js';
import { SPEECH_PROTOCOLS, type SpeechProtocol, type SpeechSpeedRange } from './speechProtocols.js';

// Missing provider/runtime is the original Cindy AI selection, never another connection.
export type SpeechModelSelection = {
  providerId?: string;
  agent?: AgentKind;
  modelId: string;
  /** Custom endpoints allow overrides; official endpoints always use their own adapter. */
  protocol?: SpeechProtocol;
};
export type VoiceConversationSelection = SpeechModelSelection & {
  mode?: 'speech';
  voice: string;
  /** Explicit per-companion synthesis speed. Absent keeps the provider default (1×). */
  speed?: number;
};
export type SpeechVoice = { id: string; name: string };
export type SpeechVoiceCatalog = {
  voices: SpeechVoice[];
  /** References are model-specific suggestions, not proof a compatible proxy supports them. */
  source: 'provider' | 'reference' | 'mixed' | 'manual';
  truncated?: boolean;
  /** Public references and verified entries remain usable after a partial private lookup. */
  customVoicesUnavailable?: boolean;
};
export type VoicePreviewSelection = VoiceConversationSelection | RealtimeVoiceSelection;
export type SpeechPreviewStart = VoicePreviewSelection & {
  previewId: string;
  /** Optional: omitted when previewing from app-level global Voice settings. */
  botId?: string;
  /** Optional: omitted when previewing from app-level global Voice settings. */
  sessionId?: string;
  text: string;
};
export type VoiceConversationModel = {
  /** Display preference only; hidden routes remain available for saved selections. */
  pickerVisible?: boolean;
  id: string;
  name: string;
  providerId?: string;
  providerName?: string;
  agent?: AgentKind;
  protocol?: SpeechProtocol;
  /** Routes that require encoded audio are unavailable for remote PCM playback. */
  outputFormat?: 'mp3';
  /** The official endpoint fixes protocol; saved overrides cannot select another adapter. */
  protocolLocked?: boolean;
  /** Host-owned route capability. Absent uses protocol defaults; null omits speed.
   * Display only, never persisted or accepted as a caller-provided capability. */
  speedRange?: SpeechSpeedRange;
  defaultVoice?: string;
};
export type VoiceConversationPreference = {
  selection: VoiceConversationSelection | null;
  customized: boolean;
  /** Absent on older local bridges; the current default is enabled. */
  sentencePlayback?: boolean;
  realtimeSelection?: RealtimeVoiceSelection | null;
  /** Inactive choice for the settings picker only. */
  previousRealtimeSelection?: RealtimeVoiceSelection;
  /** Companion-only lightweight overrides (mode + voice) layered on top of global settings. */
  companionOverride?: CompanionVoiceOverride;
  /** Snapshot of global voice preferences for UI summary / resolution. */
  global?: GlobalVoiceConversationPreference;
};
/** Local-only synthesis result. PCM remains pull-driven; encoded segments are
 * received during bounded prefetch and decoded by the sandboxed audio player. */
export type EncodedSpeechAudio = { format: 'mp3'; data: ArrayBuffer };
export type SpeechAudioResult = { sampleRate: number } | EncodedSpeechAudio;
export const MAX_ENCODED_SPEECH_BYTES = 8 * 1024 * 1024;
export type SpeechStartResult = SpeechAudioResult | { deferred: true };
export { voiceModelKey } from '@cindy/device-link';
export type VoiceConversationEvent = {
  callId: string;
  /** Identifies the ASR capture generation; ended events have no input generation. */
  inputGeneration?: number;
  event:
    | ConversationInputEvent
    | RealtimeVoiceEvent
    | { type: 'ended' }
    | { type: 'call-record'; record: VoiceCallRecord }
    /** "Recognize my voice" muted speech judged to be someone else. */
    | { type: 'speaker-filtered' }
    /** Local dictation temporarily suspended/resumed this desktop call's mic and playback. */
    | { type: 'dictation-suspended'; suspended: boolean };
};
export type VoiceOpeningGreetingResult = {
  played: boolean;
  text?: string;
};
export type VoiceCallSelection = VoiceConversationSelection | RealtimeVoiceSelection;
export type VoiceConversationStart = VoiceCallSelection & {
  callId: string;
  /** Absent for ordinary task sessions; required for companion canonical chats. */
  botId?: string;
  sessionId: string;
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
    /** undefined preserves this override; null restores the current default. */
    sentencePlayback?: boolean | null,
  ): Promise<VoiceConversationPreference>;
  start(input: VoiceConversationStart): Promise<{ callId: string }>;
  /** Explicit message read-aloud: the same TTS lease and queue, without ASR or microphone input. */
  promoteTurn?(callId: string, inputId: string): Promise<boolean>;
  submitTurn?(callId: string, inputId: string, text: string, forceHandoff: boolean): Promise<boolean>;
  startPlayback(input: VoiceConversationStart & { messageId?: string }): Promise<{ callId: string; replyText?: string }>;
  /** One finalized ASR utterance, bound to the active local call; never creates a task. */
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
  finishUtterance(callId: string): Promise<void>;
  end(callId: string): Promise<void>;
  speak(input: {
    callId: string;
    requestId: string;
    text: string;
    /** Main defers unfinished replies while an outgoing reply hook is enabled. */
    streaming?: boolean;
  }): Promise<SpeechStartResult>;
  readSpeech(callId: string, requestId: string): Promise<{ pcm: ArrayBuffer; done: boolean }>;
  interrupt(callId: string, position?: RealtimePlaybackPosition, throughResponse?: number): Promise<void>;
  onEvent(callback: (event: VoiceConversationEvent) => void): () => void;
  /** Reads the live call and subscribes this window to its later updates. */
  callStatus(): Promise<VoiceCallStatus | null>;
  /** Main window only: Main ignores status published by any other window. */
  publishCallStatus(update: VoiceCallStatusUpdate): void;
  /** Routes an operation to the main window, which owns capture and playback. */
  callCommand(command: VoiceCallCommand): Promise<{ ok: boolean }>;
  onCallStatus(callback: (update: VoiceCallStatusUpdate) => void): () => void;
  onCallCommand(callback: (command: VoiceCallCommand) => void): () => void;
  /** Opt-in isolated dev-only runner for `pnpm benchmark:voice-conductor --cdp`. */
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
  // Check the broad protocol envelope here; Main checks the resolved adapter's
  // narrower range, never a renderer-supplied protocol for an official endpoint.
  if (speed !== undefined && (typeof speed !== 'number' || !Number.isFinite(speed) || speed < 0.25 || speed > 4))
    return undefined;
  return route && voice ? { ...route, voice, ...(speed !== undefined ? { speed } : {}) } : undefined;
}

/** Voice IDs are opaque provider identifiers; MiniMax IDs include spaces and parentheses. */
export function normalizeSpeechVoiceId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128) return undefined;
  const voice = value.trim();
  // Retain the path/control-character boundary for manual IDs. URL use also encodes the ID.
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

/** Only explicit per-companion choices are stored, never copies of the default. */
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
