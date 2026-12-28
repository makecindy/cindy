import {
  DL_VOICE_CALL_CHANNEL,
  REMOTE_VOICE_CALL_PING_INTERVAL_MS,
  remoteVoiceExitIntent,
  type RemoteVoiceCallProbeResult,
  type RemoteVoiceCallPushPayload,
  type RemoteVoiceCallRecord,
  type RemoteVoiceCallSetMutedResult,
  type RemoteVoiceCallStartResult,
} from '@cindy/device-link';
import {
  SPEAKER_FILTER_NOTICE_MS,
  type AudioGate,
} from '@cindy/voice-input-core';
import {
  recordMobileHealth,
  type VoiceCallMicrophoneStage,
  type VoiceCallRemoteStage,
} from '@/debug/structuredDiagnosticEvents';
import type {
  MobileRealtimeAudioChunk,
  MobileVoiceCallAudioHandle,
} from '@/session/mobileRealtimeAudio';
import {
  classifySpeechCallHostFailure,
  classifyVoiceCallAudioFailure,
  classifyVoiceCallHostFailure,
  classifyVoiceCallRejection,
  logMobileVoice,
  type VoiceCallAudioFailure,
} from '@/session/mobileVoiceDiagnostics';

export type MobileVoiceCallPhase =
  | 'idle'
  | 'connecting'
  | 'microphone'
  | 'listening'
  | 'thinking'
  | 'preparing'
  | 'speaking'
  | 'paused'
  | 'error';

export type MobileVoiceCallErrorCode =
  | 'unsupported_native'
  | 'unsupported_host'
  | 'permission'
  | 'microphone'
  | 'busy'
  | 'model_unavailable'
  | 'host_offline'
  | 'connection'
  | 'invalid_companion'
  | 'invalid_session';

export type MobileVoiceCallExitCountdown = {
  reason: 'farewell';
  secondsRemaining: number;
};

export type MobileVoiceCallSnapshot = {
  phase: MobileVoiceCallPhase;
  callId: string | null;
  mode?: 'realtime' | 'speech';
  muted: boolean;
  level: number;
  transcript: string;
  callRecord: RemoteVoiceCallRecord | null;
  modelName: string;
  serverModel?: string;
  voice: string;
  reconnecting: { attempt: number; maxAttempts: number } | null;
  speakerFiltered: boolean;
  exitCountdown: MobileVoiceCallExitCountdown | null;
  error: MobileVoiceCallErrorCode | null;
};

export type MobileVoiceCallQuestionTarget = {
  receive(text: string): void;
};

export type MobileVoiceCallControllerDeps = {
  deviceId: string;
  botId?: string;
  sessionId: string;
  locale?: string;
  isAudioSupported(): boolean;
  requestMicPermission(): Promise<'granted' | 'denied' | 'cancelled'>;
  invoke<T = unknown>(
    deviceId: string,
    channel: string,
    args?: unknown[],
    opts?: { noResultCache?: boolean; background?: boolean; preSend?: () => void },
  ): Promise<T>;
  subscribePush(
    listener: (deviceId: string, payload: RemoteVoiceCallPushPayload) => void,
  ): () => void;
  startAudio(options: {
    sampleRate: number;
    playbackSampleRate: number;
    captureState?: () => { muted: boolean; round: number };
    canStart?: () => boolean;
    signal?: AbortSignal;
    onChunk: (chunk: MobileRealtimeAudioChunk) => void;
    onError: (error: Error, recovery?: { canRetry: boolean; playbackFailed?: boolean }) => void;
    onPlaybackLevel: (event: { itemId: string; level: number; playedMs: number }) => void;
    onPlaybackFinished: (event: { itemId: string; playedMs: number }) => void;
  }): Promise<MobileVoiceCallAudioHandle>;
  createSpeakerGate?(onFiltered: () => void): Promise<AudioGate | undefined>;
  shouldPlayCue?(): boolean;
  shouldPlayOpeningGreeting?(): boolean;
  shouldEmitLevel?(): boolean;
  isQuestionPending?(): boolean;
  getQuestionTarget?(): MobileVoiceCallQuestionTarget | null;
  onAutoEnd?(): void;
  createCallId?(): string;
  pingIntervalMs?: number;
  micRecoveryDelayMs?: number;
  openingGreetingDelayMs?: number;
};

const PCM_SAMPLE_RATE = 16_000;
const PLAYBACK_SAMPLE_RATE = 24_000;
const UPLINK_TARGET_BYTES = 2_560;
const UPLINK_MAX_BUFFER_BYTES = 16_000;
const AUDIO_STARTUP_TIMEOUT_MS = 60_000;
const MIC_RECOVERY_MAX_ATTEMPTS = 2;
const MIC_RECOVERY_DEFAULT_DELAY_MS = 350;
const MIC_HEALTHY_RESET_MS = 10_000;
const CAPTURE_ALIGN_TIMEOUT_MS = 5_000;
const FAREWELL_COUNTDOWN_SECONDS = 5;
const ENTRY_CUE_GREETING_DELAY_MS = 180;
const LEVEL_UPDATE_INTERVAL_MS = 60;
const LEVEL_EPSILON = 0.02;
const LEVEL_SILENCE_FLOOR = 0.01;

const INITIAL_SNAPSHOT: MobileVoiceCallSnapshot = {
  phase: 'idle',
  callId: null,
  muted: false,
  level: 0,
  transcript: '',
  callRecord: null,
  modelName: '',
  voice: '',
  reconnecting: null,
  speakerFiltered: false,
  exitCountdown: null,
  error: null,
};

function normalizeServerModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 ? trimmed : undefined;
}

function encodeBytesBase64(bytes: Uint8Array): string {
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

function computePcm16Level(pcm: ArrayBuffer): number {
  const view = new DataView(pcm);
  const frames = Math.floor(view.byteLength / 2);
  if (!frames) return 0;
  let sumSq = 0;
  for (let i = 0; i < frames; i += 1) {
    const s = view.getInt16(i * 2, true) / 32768;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / frames);
  return Math.min(1, rms * 3.8);
}

function errorDetails(error: unknown): { code: string; msg: string } {
  return {
    code:
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : '',
    msg: error instanceof Error ? error.message : String(error ?? ''),
  };
}

function classifyCallError(error: unknown, isOrdinarySession = false): MobileVoiceCallErrorCode {
  const { code, msg } = errorDetails(error);
  if (
    code === 'CHANNEL_NOT_ALLOWED' ||
    msg.includes('CHANNEL_NOT_ALLOWED') ||
    (isOrdinarySession && msg.includes('invalid_request'))
  ) {
    return 'unsupported_host';
  }
  if (
    code === 'VOICE_CONVERSATION_BUSY' ||
    msg.includes('VOICE_CONVERSATION_BUSY') ||
    msg.includes('busy')
  ) {
    return 'busy';
  }
  if (
    code === 'VOICE_MODEL_UNAVAILABLE' ||
    msg.includes('VOICE_MODEL_UNAVAILABLE') ||
    msg.includes('model_unavailable') ||
    msg.includes('speech_format_unsupported')
  ) {
    return 'model_unavailable';
  }
  if (msg.includes('invalid_companion')) {
    return 'invalid_companion';
  }
  if (msg.includes('invalid_session')) {
    return 'invalid_session';
  }
  if (
    code === 'DEVICE_OFFLINE' ||
    code === 'REMOTE_DISABLED' ||
    code === 'ACCESS_REVOKED' ||
    msg.includes('DEVICE_OFFLINE') ||
    msg.includes('REMOTE_DISABLED')
  ) {
    return 'host_offline';
  }
  return 'connection';
}

function classifyStartError(error: unknown, isOrdinarySession: boolean): MobileVoiceCallErrorCode {
  const known = classifyCallError(error, isOrdinarySession);
  if (known !== 'connection') return known;
  const { code, msg } = errorDetails(error);
  if (msg.includes('VOICE_CALL_UNAVAILABLE')) return 'unsupported_host';
  if (code === 'NOT_CONNECTED' || code === 'LINK_NOT_OPEN') return 'host_offline';
  return 'connection';
}

export class MobileVoiceCallController {
  private snapshot: MobileVoiceCallSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private epoch = 0;
  private startedAt = 0;
  private muteToggleEpoch = 0;
  private unmutingInFlight = false;
  private allowBackground: boolean | null = null;
  private callId: string | null = null;
  private inputGeneration = 0;
  private audio: MobileVoiceCallAudioHandle | null = null;
  private speakerGate: AudioGate | null = null;
  private unsubPush: (() => void) | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private audioStartup: { controller: AbortController; finish(): void } | null = null;
  private cancelAudioRestart: (() => void) | null = null;
  private speakerFilteredTimer: ReturnType<typeof setTimeout> | null = null;
  private farewellTimer: ReturnType<typeof setInterval> | null = null;
  private micRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private openingGreetingTimer: ReturnType<typeof setTimeout> | null = null;
  private hostPlayInteractionSound = true;
  private hostOpeningGreeting = false;
  private openingGreetingBlocked = false;
  private micRecoveryAttempts = 0;
  private micRecoveryDeferred = false;
  private micFailure: { first: VoiceCallAudioFailure; last: VoiceCallAudioFailure } | null = null;
  private capturedAudioMs = 0;
  private audioGeneration = 0;
  private captureRound = 0;
  private captureAlignment: { audio: MobileVoiceCallAudioHandle; round: number; settled: Promise<void> } | null = null;
  private micHealthySince = 0;
  private activePlaybackItemId: string | null = null;
  private activePlaybackPlayedMs = 0;
  private pendingThinking = false;
  private lastInputLevelAt = 0;
  private lastPlaybackLevelAt = 0;
  private lastQuestionPending = false;

  private uplinkQueue: Uint8Array[] = [];
  private uplinkQueuedBytes = 0;
  private uplinkInFlight = false;

  constructor(private readonly deps: MobileVoiceCallControllerDeps) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): MobileVoiceCallSnapshot => this.snapshot;

  private patch(next: Partial<MobileVoiceCallSnapshot>): void {
    const keys = Object.keys(next) as (keyof MobileVoiceCallSnapshot)[];
    if (!keys.some((key) => !Object.is(this.snapshot[key], next[key]))) return;
    this.snapshot = { ...this.snapshot, ...next };
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
      }
    }
  }

  private playCue(kind: 'connected' | 'disconnect' | 'reconnected'): boolean {
    if (!this.hostPlayInteractionSound) return false;
    if (this.deps.shouldPlayCue && !this.deps.shouldPlayCue()) return false;
    if (!this.audio) return false;
    void this.audio.playCue(kind).catch(() => undefined);
    return true;
  }

  private clearOpeningGreetingTimer(): void {
    if (this.openingGreetingTimer) {
      clearTimeout(this.openingGreetingTimer);
      this.openingGreetingTimer = null;
    }
  }

  private blockOpeningGreeting(): void {
    this.openingGreetingBlocked = true;
    this.clearOpeningGreetingTimer();
  }

  private scheduleOpeningGreeting(epoch: number, callId: string, cuePlayed: boolean): void {
    this.clearOpeningGreetingTimer();
    if (!this.hostOpeningGreeting) return;
    if (this.deps.shouldPlayOpeningGreeting && !this.deps.shouldPlayOpeningGreeting()) return;
    if (
      this.openingGreetingBlocked ||
      this.lastQuestionPending ||
      this.deps.isQuestionPending?.()
    ) {
      return;
    }
    const trigger = () => {
      this.openingGreetingTimer = null;
      if (
        this.epoch !== epoch ||
        this.callId !== callId ||
        this.openingGreetingBlocked ||
        this.snapshot.muted ||
        this.snapshot.reconnecting ||
        this.lastQuestionPending ||
        this.deps.isQuestionPending?.()
      ) {
        return;
      }
      this.openingGreetingBlocked = true;
      void this.deps
        .invoke(
          this.deps.deviceId,
          DL_VOICE_CALL_CHANNEL,
          [{ op: 'play-opening-greeting', callId }],
          { noResultCache: true },
        )
        .catch(() => undefined);
    };
    const delayMs = cuePlayed
      ? (this.deps.openingGreetingDelayMs ?? ENTRY_CUE_GREETING_DELAY_MS)
      : 0;
    if (delayMs <= 0) {
      trigger();
      return;
    }
    this.openingGreetingTimer = setTimeout(trigger, delayMs);
  }

  async start(): Promise<void> {
    const epoch = ++this.epoch;
    const isCurrent = () => this.epoch === epoch;
    await this.teardownResources(false);
    if (!isCurrent()) return;

    this.startedAt = Date.now();
    this.patch({
      phase: 'connecting',
      callId: null,
      muted: false,
      level: 0,
      transcript: '',
      mode: undefined,
      serverModel: undefined,
      reconnecting: null,
      speakerFiltered: false,
      exitCountdown: null,
      error: null,
    });

    if (!this.deps.isAudioSupported()) {
      this.fail('unsupported_native');
      return;
    }

    const permission = await this.deps.requestMicPermission();
    if (!isCurrent()) return;
    if (permission === 'denied') {
      this.fail('permission');
      return;
    }
    if (permission !== 'granted') {
      this.patch({ phase: 'idle', error: null });
      return;
    }

    const callId =
      this.deps.createCallId?.() ??
      `mcall-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.callId = callId;
    this.inputGeneration = 0;
    this.unmutingInFlight = false;
    this.allowBackground = null;
    this.micRecoveryAttempts = 0;
    this.micFailure = null;
    this.capturedAudioMs = 0;
    this.captureRound = 0;
    this.captureAlignment = null;
    this.micHealthySince = 0;
    this.activePlaybackItemId = null;
    this.activePlaybackPlayedMs = 0;
    this.lastInputLevelAt = 0;
    this.lastPlaybackLevelAt = 0;
    this.hostPlayInteractionSound = true;
    this.hostOpeningGreeting = false;
    this.openingGreetingBlocked = false;
    this.clearOpeningGreetingTimer();
    this.lastQuestionPending = Boolean(this.deps.isQuestionPending?.());

    this.unsubPush = this.deps.subscribePush((deviceId, payload) => {
      if (!isCurrent() || deviceId !== this.deps.deviceId || payload.callId !== this.callId) {
        return;
      }
      this.handlePushEvent(epoch, payload);
    });

    let started: RemoteVoiceCallStartResult;
    try {
      started = await this.deps.invoke<RemoteVoiceCallStartResult>(
        this.deps.deviceId,
        DL_VOICE_CALL_CHANNEL,
        [
          {
            op: 'start',
            callId,
            ...(this.deps.botId ? { botId: this.deps.botId } : {}),
            sessionId: this.deps.sessionId,
            ...(this.deps.locale ? { locale: this.deps.locale } : {}),
          },
        ],
        { noResultCache: true },
      );
    } catch (error) {
      if (!isCurrent()) return;
      this.cleanupPush();
      this.callId = null;
      this.fail(
        classifyStartError(error, !this.deps.botId),
        'start_rejected',
        classifyVoiceCallRejection(error),
      );
      return;
    }

    if (!isCurrent()) {
      void this.sendEndBestEffort(callId);
      return;
    }

    this.inputGeneration = started.inputGeneration ?? 0;
    this.hostPlayInteractionSound = started.playInteractionSound !== false;
    this.hostOpeningGreeting = started.openingGreeting === true;
    const startupFinished = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (isCurrent()) this.fail('microphone', 'startup_timeout');
      }, AUDIO_STARTUP_TIMEOUT_MS);
      this.audioStartup = {
        controller: new AbortController(),
        finish: () => {
          clearTimeout(timer);
          this.audioStartup = null;
          resolve();
        },
      };
    });
    this.startKeepalive(epoch);
    this.patch({
      phase: 'microphone',
      callId,
      mode: started.mode ?? 'realtime',
      modelName: started.modelName,
      serverModel: normalizeServerModel(started.serverModel),
      voice: started.voice,
    });
    if (!isCurrent()) return;

    if (this.lastQuestionPending) {
      void this.deps
        .invoke(
          this.deps.deviceId,
          DL_VOICE_CALL_CHANNEL,
          [{ op: 'set-question', callId, pending: true }],
          { noResultCache: true },
        )
        .catch(() => undefined);
    }

    try {
      await Promise.race([this.prepareAudio(epoch), startupFinished]);
    } catch (error) {
      if (!isCurrent()) return;
      logMobileVoice('warn', 'voice call audio start failed', {
        reason: this.noteMicFailure(error),
      });
      this.fail('microphone', 'start_failed');
    }
  }

  private async prepareAudio(epoch: number): Promise<void> {
    const isCurrent = () => this.epoch === epoch;
    if (this.deps.createSpeakerGate) {
      const gate = await this.deps
        .createSpeakerGate(() => {
          if (isCurrent()) this.showSpeakerFiltered();
        })
        .catch(() => undefined);
      if (!isCurrent()) {
        gate?.abort();
        return;
      }
      if (gate) {
        this.speakerGate = gate;
        gate.begin((pcm) => {
          if (isCurrent()) this.enqueueUplinkPcm(epoch, pcm);
        });
      }
    }

    await this.openNativeAudio(epoch);
  }

  private async openNativeAudio(
    epoch: number,
    canStart = () => this.epoch === epoch,
    signal = this.audioStartup?.controller.signal,
  ): Promise<void> {
    const generation = ++this.audioGeneration;
    const isCurrent = () => this.epoch === epoch && this.audioGeneration === generation && !signal?.aborted;
    let failed = false;
    let lostWhileMuted = false;
    let playbackFailed = false;
    let receivedAudio = false;
    let handleReady = false;
    this.capturedAudioMs = 0;
    const handle = await this.deps.startAudio({
      sampleRate: PCM_SAMPLE_RATE,
      playbackSampleRate: PLAYBACK_SAMPLE_RATE,
      captureState: () => ({ muted: this.snapshot.muted, round: this.captureRound }),
      canStart,
      signal,
      onChunk: (chunk) => {
        receivedAudio = true;
        if (failed || !isCurrent()) return;
        this.capturedAudioMs += chunk.trace.durationMs;
        if (this.snapshot.muted || this.snapshot.reconnecting) return;
        if (chunk.captureRound !== undefined && chunk.captureRound !== this.captureRound) return;
        const now = Date.now();
        if (this.micHealthySince === 0) {
          this.micHealthySince = now;
        } else if (
          this.micRecoveryAttempts > 0 &&
          now - this.micHealthySince >= MIC_HEALTHY_RESET_MS
        ) {
          this.micRecoveryAttempts = 0;
          this.micFailure = null;
        }
        if (
          this.snapshot.phase === 'listening' &&
          (this.deps.shouldEmitLevel?.() ?? true) &&
          now - this.lastInputLevelAt >= LEVEL_UPDATE_INTERVAL_MS
        ) {
          const rawLevel = computePcm16Level(chunk.pcm16);
          const nextLevel = rawLevel <= LEVEL_SILENCE_FLOOR ? 0 : rawLevel;
          if (
            nextLevel === 0
              ? this.snapshot.level !== 0
              : Math.abs(nextLevel - this.snapshot.level) >= LEVEL_EPSILON
          ) {
            this.lastInputLevelAt = now;
            this.patch({ level: nextLevel });
          }
        }
        if (this.speakerGate) {
          this.speakerGate.push(chunk.pcm16, chunk.trace);
        } else {
          this.enqueueUplinkPcm(epoch, chunk.pcm16);
        }
      },
      onError: (error, recovery) => {
        if (failed || !isCurrent()) return;
        const reason = this.noteMicFailure(error);
        if (recovery?.canRetry === false) {
          this.fail('microphone', 'not_resumable');
          return;
        }
        playbackFailed = recovery?.playbackFailed === true;
        if (this.snapshot.muted && !playbackFailed) {
          if (handleReady) this.micRecoveryDeferred = true;
          else lostWhileMuted = true;
          return;
        }
        failed = true;
        logMobileVoice('warn', 'voice call audio interrupted', {
          receivedAudio,
          reason,
          attempt: this.micRecoveryAttempts + 1,
        });
        if (handleReady) this.scheduleMicRecovery(epoch, playbackFailed);
      },
      onPlaybackLevel: ({ itemId, level, playedMs }) => {
        if (failed || !isCurrent()) return;
        this.activePlaybackItemId = itemId;
        this.activePlaybackPlayedMs = playedMs;
        const emitLevel = this.deps.shouldEmitLevel?.() ?? true;
        const nextLevel =
          emitLevel && Number.isFinite(level) && level > LEVEL_SILENCE_FLOOR
            ? Math.min(1, level)
            : 0;
        if (this.snapshot.phase !== 'speaking') {
          if (emitLevel) this.lastPlaybackLevelAt = Date.now();
          this.patch({ phase: 'speaking', level: nextLevel });
        } else if (emitLevel) {
          const now = Date.now();
          const meaningful =
            nextLevel === 0
              ? this.snapshot.level !== 0
              : Math.abs(nextLevel - this.snapshot.level) >= LEVEL_EPSILON;
          if (meaningful && (nextLevel === 0 || now - this.lastPlaybackLevelAt >= LEVEL_UPDATE_INTERVAL_MS)) {
            this.lastPlaybackLevelAt = now;
            this.patch({ level: nextLevel });
          }
        }
      },
      onPlaybackFinished: ({ itemId }) => {
        if (failed || !isCurrent()) return;
        if (this.activePlaybackItemId === itemId) {
          this.activePlaybackItemId = null;
          this.activePlaybackPlayedMs = 0;
          if (this.snapshot.phase === 'speaking' || this.snapshot.phase === 'preparing') {
            this.patch({ phase: this.pendingThinking ? 'thinking' : 'listening', level: 0 });
          }
        }
      },
    });
    if (!isCurrent()) {
      await handle.stop().catch(() => undefined);
      return;
    }
    this.audio = handle;
    handleReady = true;
    if (lostWhileMuted) {
      if (this.snapshot.muted) this.micRecoveryDeferred = true;
      else failed = true;
    }
    if (failed) {
      this.scheduleMicRecovery(epoch, playbackFailed);
      return;
    }
    if (this.allowBackground !== null) {
      await handle.setAllowBackground?.(this.allowBackground)?.catch(() => undefined);
    }
    if (handle.captureRound === undefined ? this.snapshot.muted : handle.captureRound !== this.captureRound) {
      await this.alignCapture(epoch);
    }
    if (isCurrent() && !failed && this.callId && this.audioStartup) {
      this.audioStartup.finish();
      this.patch({ phase: 'listening', error: null });
      const cuePlayed = this.playCue('connected');
      this.scheduleOpeningGreeting(epoch, this.callId, cuePlayed);
    }
  }

  private alignCapture(epoch: number): Promise<void> {
    const audio = this.audio;
    if (!audio) return Promise.resolve();
    const round = this.captureRound;
    const muted = this.snapshot.muted;
    if (audio.captureRound === undefined) return audio.setCaptureMuted(muted).catch(() => undefined);
    if (this.captureAlignment?.audio === audio && this.captureAlignment.round === round) {
      return this.captureAlignment.settled;
    }
    let timer: ReturnType<typeof setTimeout>;
    const settled = Promise.race([
      audio.setCaptureMuted(muted, round),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Realtime audio capture mute timed out.')), CAPTURE_ALIGN_TIMEOUT_MS);
      }),
    ]).catch((error: unknown) => {
      if (this.epoch !== epoch || this.audio !== audio || this.captureRound !== round) return;
      logMobileVoice('warn', 'voice call capture mute failed', { reason: this.noteMicFailure(error), muted });
      this.scheduleMicRecovery(epoch);
    }).finally(() => clearTimeout(timer));
    this.captureAlignment = { audio, round, settled };
    return settled;
  }

  setAllowBackground(allow: boolean): void {
    if (this.allowBackground === allow) return;
    this.allowBackground = allow;
    void this.audio?.setAllowBackground?.(allow)?.catch(() => undefined);
  }

  private noteMicFailure(error: unknown): VoiceCallAudioFailure {
    const last = classifyVoiceCallAudioFailure(error);
    this.micFailure = { first: this.micFailure?.first ?? last, last };
    return last;
  }

  private scheduleMicRecovery(epoch: number, playbackFailed = false): void {
    if (this.epoch !== epoch) return;
    if (this.snapshot.muted && !playbackFailed) {
      this.micRecoveryDeferred = true;
      return;
    }
    this.cancelAudioRestart?.();
    this.micRecoveryDeferred = false;
    if (this.micRecoveryAttempts >= MIC_RECOVERY_MAX_ATTEMPTS) {
      this.fail('microphone', 'recovery_exhausted');
      return;
    }
    this.micRecoveryAttempts += 1;
    this.micHealthySince = 0;
    ++this.audioGeneration;
    const prevAudio = this.audio;
    this.audio = null;
    this.activePlaybackItemId = null;
    this.activePlaybackPlayedMs = 0;
    if (this.snapshot.phase === 'speaking' || this.snapshot.phase === 'preparing') {
      this.patch({ phase: this.pendingThinking ? 'thinking' : 'listening', level: 0 });
    }
    void prevAudio?.stop().catch(() => undefined);
    const delayMs = this.deps.micRecoveryDelayMs ?? MIC_RECOVERY_DEFAULT_DELAY_MS;
    if (this.micRecoveryTimer) clearTimeout(this.micRecoveryTimer);
    this.micRecoveryTimer = setTimeout(() => {
      this.micRecoveryTimer = null;
      if (this.epoch !== epoch) return;
      const blockedByMute = () => this.snapshot.muted && !playbackFailed;
      if (blockedByMute()) {
        this.micRecoveryAttempts -= 1;
        this.micRecoveryDeferred = true;
        return;
      }
      const controller = new AbortController();
      let startSkipped = false;
      const canStart = () => {
        if (this.epoch !== epoch || controller.signal.aborted) return false;
        startSkipped = blockedByMute();
        return !startSkipped;
      };
      const finish = () => {
        clearTimeout(timeout);
        if (this.cancelAudioRestart === cancel) this.cancelAudioRestart = null;
      };
      const cancel = () => {
        finish();
        controller.abort();
      };
      const failed = (error: unknown) => {
        if (this.epoch !== epoch || this.cancelAudioRestart !== cancel) return;
        cancel();
        if (startSkipped) {
          this.micRecoveryAttempts -= 1;
        } else {
          logMobileVoice('warn', 'voice call audio restart failed', {
            reason: this.noteMicFailure(error),
            attempt: this.micRecoveryAttempts,
          });
        }
        this.scheduleMicRecovery(epoch, playbackFailed);
      };
      const timeout = setTimeout(() => {
        failed(new Error('Realtime audio capture start timed out.'));
      }, AUDIO_STARTUP_TIMEOUT_MS);
      this.cancelAudioRestart = cancel;
      void this.openNativeAudio(epoch, canStart, controller.signal).then(finish, failed);
    }, delayMs);
  }

  private enqueueUplinkPcm(epoch: number, pcm: ArrayBuffer): void {
    if (this.epoch !== epoch || !this.callId || this.snapshot.muted || this.snapshot.reconnecting) {
      return;
    }
    const bytes = new Uint8Array(pcm);
    if (!bytes.byteLength) return;
    this.uplinkQueue.push(bytes);
    this.uplinkQueuedBytes += bytes.byteLength;
    while (this.uplinkQueuedBytes > UPLINK_MAX_BUFFER_BYTES && this.uplinkQueue.length > 1) {
      const dropped = this.uplinkQueue.shift()!;
      this.uplinkQueuedBytes -= dropped.byteLength;
    }
    if (!this.uplinkInFlight && this.uplinkQueuedBytes >= UPLINK_TARGET_BYTES) {
      void this.flushUplink(epoch);
    }
  }

  private async flushUplink(epoch: number): Promise<void> {
    if (this.uplinkInFlight) return;
    this.uplinkInFlight = true;
    try {
      while (
        this.epoch === epoch &&
        this.callId &&
        !this.snapshot.muted &&
        !this.snapshot.reconnecting &&
        this.uplinkQueuedBytes > 0
      ) {
        const chunks = this.uplinkQueue.splice(0);
        const total = this.uplinkQueuedBytes;
        this.uplinkQueuedBytes = 0;
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const callId = this.callId;
        const inputGeneration = this.inputGeneration;
        try {
          await this.deps.invoke(
            this.deps.deviceId,
            DL_VOICE_CALL_CHANNEL,
            [
              {
                op: 'audio',
                callId,
                inputGeneration,
                pcmBase64: encodeBytesBase64(merged),
              },
            ],
            { noResultCache: true },
          );
        } catch (error) {
          if (this.epoch !== epoch) return;
          if (this.failIfCallLost(error)) return;
          break;
        }
      }
    } finally {
      this.uplinkInFlight = false;
    }
  }

  private startKeepalive(epoch: number): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    const intervalMs = this.deps.pingIntervalMs ?? REMOTE_VOICE_CALL_PING_INTERVAL_MS;
    this.pingTimer = setInterval(() => {
      if (this.epoch !== epoch || !this.callId) return;
      const callId = this.callId;
      void this.deps
        .invoke(
          this.deps.deviceId,
          DL_VOICE_CALL_CHANNEL,
          [{ op: 'ping', callId }],
          { noResultCache: true },
        )
        .catch((error) => {
          if (this.epoch !== epoch) return;
          this.failIfCallLost(error);
        });
    }, intervalMs);
  }

  private handlePushEvent(epoch: number, payload: RemoteVoiceCallPushPayload): void {
    if (this.epoch !== epoch) return;
    const ev = payload.event;
    switch (ev.type) {
      case 'call-record':
        this.patch({ callRecord: ev.record });
        return;
      case 'draft':
        if (ev.text.trim()) {
          this.blockOpeningGreeting();
          this.cancelExitCountdown();
        }
        this.patch({ transcript: ev.text });
        return;
      case 'utterance': {
        this.blockOpeningGreeting();
        this.cancelExitCountdown();
        const text = ev.text.trim();
        this.patch({ transcript: '' });
        if (!text) return;
        const intent = remoteVoiceExitIntent(text);
        if (intent === 'command') {
          void this.end();
          this.deps.onAutoEnd?.();
          return;
        }
        if (intent === 'farewell') {
          this.beginFarewellCountdown(epoch);
          return;
        }
        if (this.deps.isQuestionPending?.()) {
          const target = this.deps.getQuestionTarget?.();
          if (target) target.receive(text);
        }
        return;
      }
      case 'realtime-input-start':
        this.blockOpeningGreeting();
        this.cancelExitCountdown();
        this.patch({ phase: 'listening', level: 0 });
        return;
      case 'realtime-utterance': {
        this.blockOpeningGreeting();
        const text = ev.text.trim();
        if (!text) return;
        const intent = remoteVoiceExitIntent(text);
        if (intent === 'command') {
          void this.end();
          this.deps.onAutoEnd?.();
          return;
        }
        if (intent === 'farewell') {
          this.beginFarewellCountdown(epoch);
          return;
        }
        if (ev.question && this.deps.isQuestionPending?.()) {
          this.deps.getQuestionTarget?.()?.receive(text);
        }
        return;
      }
      case 'realtime-thinking':
        this.blockOpeningGreeting();
        this.pendingThinking = true;
        if (
          !this.activePlaybackItemId &&
          this.snapshot.phase !== 'speaking' &&
          this.snapshot.phase !== 'preparing'
        ) {
          this.patch({ phase: 'thinking', level: 0 });
        }
        return;
      case 'realtime-interrupt':
        this.pendingThinking = false;
        {
          const callId = this.callId;
          const itemId = this.activePlaybackItemId;
          const playedMs = this.activePlaybackPlayedMs;
          const isSpeechMode = this.snapshot.mode === 'speech';
          void Promise.resolve(this.audio?.stopPlayback())
            .then((stopped) => {
              if (isSpeechMode) return;
              if (!callId || this.callId !== callId || this.epoch !== epoch) return;
              const positionItemId = stopped?.itemId ?? itemId;
              return this.deps.invoke(this.deps.deviceId, DL_VOICE_CALL_CHANNEL, [{
                op: 'interrupt', callId, throughResponse: ev.throughResponse,
                ...(positionItemId ? { position: {
                  itemId: positionItemId,
                  playedMs: stopped?.playedMs ?? playedMs,
                } } : {}),
              }], { noResultCache: true });
            })
            .catch(() => undefined);
        }
        this.activePlaybackItemId = null;
        this.activePlaybackPlayedMs = 0;
        this.patch({ phase: 'listening', level: 0 });
        return;
      case 'realtime-audio-chunk': {
        this.blockOpeningGreeting();
        if (!this.audio) return;
        if (this.deps.isQuestionPending?.()) {
          void this.interrupt();
          return;
        }
        this.pendingThinking = false;
        this.activePlaybackItemId = ev.itemId;
        if (
          this.snapshot.phase !== 'speaking' &&
          this.snapshot.phase !== 'preparing'
        ) {
          this.patch({ phase: 'preparing' });
        }
        void this.audio
          ?.enqueuePlayback(ev.itemId, ev.pcmBase64, ev.sampleRate, ev.done)
          .catch(() => undefined);
        return;
      }
      case 'realtime-reconnecting':
        this.blockOpeningGreeting();
        this.cancelExitCountdown();
        this.pendingThinking = false;
        this.activePlaybackItemId = null;
        this.activePlaybackPlayedMs = 0;
        this.clearUplink();
        void this.audio?.stopPlayback().catch(() => undefined);
        if (ev.attempt === 1) this.playCue('disconnect');
        this.patch({
          phase: 'connecting',
          serverModel: undefined,
          reconnecting: { attempt: ev.attempt, maxAttempts: ev.maxAttempts },
          level: 0,
        });
        return;
      case 'realtime-reconnected': {
        const wasReconnecting = Boolean(this.snapshot.reconnecting);
        this.pendingThinking = false;
        this.patch({
          phase: 'listening',
          reconnecting: null,
          level: 0,
        });
        if (wasReconnecting) this.playCue('reconnected');
        return;
      }
      case 'realtime-model':
        this.patch({ serverModel: normalizeServerModel(ev.serverModel) });
        return;
      case 'speaker-filtered':
        this.showSpeakerFiltered();
        return;
      case 'error': {
        const reason = this.snapshot.mode === 'speech'
          ? classifySpeechCallHostFailure(ev.text, this.snapshot.transcript)
          : classifyVoiceCallHostFailure(ev.text);
        this.fail(
          reason === 'speech_format_unsupported' ? 'model_unavailable' : 'connection',
          'host_error',
          reason,
        );
        return;
      }
      case 'ended':
        if (this.snapshot.phase === 'connecting') {
          this.fail('connection', 'host_ended');
        } else {
          void this.end();
        }
        return;
    }
  }

  async toggleMute(): Promise<void> {
    if (!this.callId) return;
    const epoch = this.epoch;
    const callId = this.callId;
    const nextMuted = !this.snapshot.muted;
    if (!nextMuted && this.unmutingInFlight) return;
    const toggleEpoch = ++this.muteToggleEpoch;
    const isCurrentToggle = () =>
      this.epoch === epoch && this.callId === callId && this.muteToggleEpoch === toggleEpoch;

    if (nextMuted) {
      this.blockOpeningGreeting();
      this.unmutingInFlight = false;
      this.captureRound += 1;
      this.patch({ muted: true, level: 0 });
      this.clearUplink();
      await this.alignCapture(epoch);
      if (!isCurrentToggle()) return;
      try {
        const result = await this.deps.invoke<RemoteVoiceCallSetMutedResult>(
          this.deps.deviceId,
          DL_VOICE_CALL_CHANNEL,
          [{ op: 'set-muted', callId, muted: true }],
          { noResultCache: true },
        );
        if (isCurrentToggle() && typeof result?.inputGeneration === 'number') {
          this.inputGeneration = result.inputGeneration;
        }
      } catch {
      }
      return;
    }

    this.unmutingInFlight = true;
    try {
      const result = await this.deps.invoke<RemoteVoiceCallSetMutedResult>(
        this.deps.deviceId,
        DL_VOICE_CALL_CHANNEL,
        [{ op: 'set-muted', callId, muted: false }],
        { noResultCache: true },
      );
      if (!isCurrentToggle()) return;
      if (typeof result?.inputGeneration === 'number') {
        this.inputGeneration = result.inputGeneration;
      }
      const audio = this.audio;
      const resumesFirst = audio !== null && audio.captureRound === undefined;
      if (resumesFirst && !this.micRecoveryDeferred) {
        await audio.setCaptureMuted(false).catch(() => undefined);
        if (!isCurrentToggle()) return;
      }
      this.captureRound += 1;
      this.patch({ muted: false });
      if (!isCurrentToggle()) return;
      if (this.micRecoveryDeferred) this.scheduleMicRecovery(epoch);
      else if (!resumesFirst) await this.alignCapture(epoch);
    } catch (error) {
      if (!isCurrentToggle()) return;
      this.failIfCallLost(error);
    } finally {
      if (this.muteToggleEpoch === toggleEpoch) {
        this.unmutingInFlight = false;
      }
    }
  }

  async interrupt(): Promise<void> {
    if (!this.callId) return;
    this.blockOpeningGreeting();
    const callId = this.callId;
    const stopped = await this.audio?.stopPlayback().catch(() => ({
      itemId: this.activePlaybackItemId,
      playedMs: this.activePlaybackPlayedMs,
    }));
    const itemId = stopped?.itemId ?? this.activePlaybackItemId;
    const playedMs = stopped?.playedMs ?? this.activePlaybackPlayedMs;
    this.pendingThinking = false;
    this.activePlaybackItemId = null;
    this.activePlaybackPlayedMs = 0;
    if (this.snapshot.phase === 'speaking' || this.snapshot.phase === 'preparing') {
      this.patch({ phase: 'listening', level: 0 });
    }
    void this.deps
      .invoke(
        this.deps.deviceId,
        DL_VOICE_CALL_CHANNEL,
        [
          {
            op: 'interrupt',
            callId,
            ...(itemId ? { position: { itemId, playedMs } } : {}),
          },
        ],
        { noResultCache: true },
      )
      .catch(() => undefined);
  }

  async finishUtterance(): Promise<void> {
    if (!this.callId || this.snapshot.mode !== 'speech') return;
    await this.deps
      .invoke(
        this.deps.deviceId,
        DL_VOICE_CALL_CHANNEL,
        [{ op: 'finish-utterance', callId: this.callId }],
        { noResultCache: true },
      )
      .catch(() => undefined);
  }

  refreshQuestion(): void {
    const pending = Boolean(this.deps.isQuestionPending?.());
    if (pending === this.lastQuestionPending) return;
    this.lastQuestionPending = pending;
    if (pending) this.blockOpeningGreeting();
    if (!this.callId) return;
    void this.deps
      .invoke(
        this.deps.deviceId,
        DL_VOICE_CALL_CHANNEL,
        [{ op: 'set-question', callId: this.callId, pending }],
        { noResultCache: true },
      )
      .catch(() => undefined);
  }

  async pauseForBackground(): Promise<void> {
    if (
      this.snapshot.phase === 'idle' ||
      this.snapshot.phase === 'paused' ||
      this.snapshot.phase === 'error'
    ) {
      return;
    }
    ++this.epoch;
    this.patch({
      phase: 'paused',
      serverModel: undefined,
      level: 0,
      reconnecting: null,
      exitCountdown: null,
    });
    await this.teardownResources(true);
  }

  handleHostDisconnected(): void {
    if (this.snapshot.phase === 'idle' || this.snapshot.phase === 'error') return;
    this.fail('host_offline');
  }

  cancelExitCountdown(): void {
    if (this.farewellTimer) {
      clearInterval(this.farewellTimer);
      this.farewellTimer = null;
    }
    if (this.snapshot.exitCountdown) {
      this.patch({ exitCountdown: null });
    }
  }

  async end(): Promise<void> {
    ++this.epoch;
    this.patch({
      phase: 'idle',
      callId: null,
      muted: false,
      level: 0,
      transcript: '',
      serverModel: undefined,
      reconnecting: null,
      speakerFiltered: false,
      exitCountdown: null,
      error: null,
    });
    await this.teardownResources(true);
  }

  private beginFarewellCountdown(epoch: number): void {
    this.cancelExitCountdown();
    let remaining = FAREWELL_COUNTDOWN_SECONDS;
    this.patch({ exitCountdown: { reason: 'farewell', secondsRemaining: remaining } });
    this.farewellTimer = setInterval(() => {
      if (this.epoch !== epoch) {
        this.cancelExitCountdown();
        return;
      }
      remaining -= 1;
      if (remaining <= 0) {
        this.cancelExitCountdown();
        void this.end();
        this.deps.onAutoEnd?.();
      } else {
        this.patch({ exitCountdown: { reason: 'farewell', secondsRemaining: remaining } });
      }
    }, 1_000);
  }

  private showSpeakerFiltered(): void {
    if (this.speakerFilteredTimer) clearTimeout(this.speakerFilteredTimer);
    this.patch({ speakerFiltered: true });
    this.speakerFilteredTimer = setTimeout(() => {
      this.speakerFilteredTimer = null;
      this.patch({ speakerFiltered: false });
    }, SPEAKER_FILTER_NOTICE_MS);
  }

  private failIfCallLost(error: unknown): boolean {
    const { msg } = errorDetails(error);
    const ended = msg.includes('VOICE_CALL_ENDED') || msg.includes('call_ended');
    if (!ended && classifyCallError(error) !== 'host_offline') return false;
    this.fail(
      ended ? 'connection' : 'host_offline',
      'request_rejected',
      classifyVoiceCallRejection(error),
    );
    return true;
  }

  private fail(code: 'microphone', stage: VoiceCallMicrophoneStage): void;
  private fail(code: MobileVoiceCallErrorCode, stage?: VoiceCallRemoteStage, reason?: string): void;
  private fail(
    code: MobileVoiceCallErrorCode,
    stage?: VoiceCallMicrophoneStage | VoiceCallRemoteStage,
    reason?: string,
  ): void {
    const shouldPlayDisconnect =
      this.snapshot.phase !== 'idle' &&
      this.snapshot.phase !== 'error' &&
      code !== 'unsupported_native' &&
      code !== 'permission';
    if (shouldPlayDisconnect) {
      this.playCue('disconnect');
      if (this.snapshot.phase !== 'paused') {
        recordMobileHealth({
          code: 'MOBILE_VOICE_CALL_DROPPED',
          action: code,
          phase: this.snapshot.reconnecting ? 'reconnecting' : this.snapshot.phase,
          durationMs: Date.now() - this.startedAt,
          stage,
          reason,
          ...(code === 'microphone' ? {
            reason: this.micFailure?.last,
            source: this.micFailure?.first,
            capturedAudioMs: this.capturedAudioMs,
          } : {}),
        });
      }
    }
    ++this.epoch;
    void this.teardownResources(code === 'microphone');
    this.patch({
      phase: 'error',
      serverModel: undefined,
      level: 0,
      reconnecting: null,
      exitCountdown: null,
      error: code,
    });
  }

  private clearUplink(): void {
    this.uplinkQueue.length = 0;
    this.uplinkQueuedBytes = 0;
  }

  private cleanupPush(): void {
    const unsub = this.unsubPush;
    this.unsubPush = null;
    unsub?.();
  }

  private async sendEndBestEffort(callId: string): Promise<void> {
    await this.deps
      .invoke(
        this.deps.deviceId,
        DL_VOICE_CALL_CHANNEL,
        [{ op: 'end', callId }],
        { noResultCache: true },
      )
      .catch(() => undefined);
  }

  private async teardownResources(notifyHost: boolean): Promise<void> {
    const startup = this.audioStartup;
    startup?.finish();
    startup?.controller.abort();
    this.cancelAudioRestart?.();
    ++this.muteToggleEpoch;
    this.unmutingInFlight = false;
    this.micRecoveryDeferred = false;
    this.blockOpeningGreeting();
    this.cancelExitCountdown();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.speakerFilteredTimer) {
      clearTimeout(this.speakerFilteredTimer);
      this.speakerFilteredTimer = null;
    }
    if (this.micRecoveryTimer) {
      clearTimeout(this.micRecoveryTimer);
      this.micRecoveryTimer = null;
    }
    this.cleanupPush();
    this.clearUplink();
    const gate = this.speakerGate;
    this.speakerGate = null;
    gate?.abort();
    const audio = this.audio;
    this.audio = null;
    const callId = this.callId;
    this.callId = null;
    this.pendingThinking = false;
    this.activePlaybackItemId = null;
    this.activePlaybackPlayedMs = 0;
    this.lastInputLevelAt = 0;
    this.lastPlaybackLevelAt = 0;
    await Promise.all([
      audio?.stop().catch(() => undefined),
      (notifyHost || startup) && callId ? this.sendEndBestEffort(callId) : undefined,
    ]);
  }
}

export async function probeMobileVoiceCall(
  invoke: MobileVoiceCallControllerDeps['invoke'],
  deviceId: string,
  botId: string | undefined,
  sessionId: string,
): Promise<RemoteVoiceCallProbeResult> {
  return invoke<RemoteVoiceCallProbeResult>(
    deviceId,
    DL_VOICE_CALL_CHANNEL,
    [{ op: 'probe', ...(botId ? { botId } : {}), sessionId }],
    { noResultCache: true },
  );
}
