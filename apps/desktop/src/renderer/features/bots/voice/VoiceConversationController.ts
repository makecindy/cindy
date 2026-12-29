import {
  DEFAULT_VOICE_CALL_OPENING_GREETING,
  type VoiceCallMode,
  type VoiceCallSnapshot,
  type VoiceConversationApi,
  type VoiceCallSelection,
  type VoiceExitDecision,
  type VoiceOpeningGreetingResult,
} from '@/../shared/voiceConversation';
import type { VoiceInputPowerReleaseReason } from '@/../shared/voiceInputPowerIpc';
import { SPEAKER_FILTER_NOTICE_MS } from '@cindy/voice-input-core';
import { remoteVoiceExitIntent } from '@cindy/device-link';

import type { ChatMessage } from '@/lib/makerChatStore';
import { createLogger } from '@/lib/logger';
import i18n from '@/i18n';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { PcmChunk } from '@/voice-input/WebMicAudioEngine';
import type { SpeechPlayer } from './PcmSpeechPlayer';
import { speechChunks, VoiceReplyTracker, type VoiceTaskFailure } from './VoiceReplyTracker';
import { SpeechPlaybackQueue } from './SpeechPlaybackQueue';
import { microphoneDiagnostic } from './microphoneDiagnostics';
import { voiceExitIntent } from './voiceExitIntent';
import type { VoiceQuestionTarget } from '@/components/new-chat/voiceQuestionSelection';

const log = createLogger('voice-conversation');
const IDLE_EXIT_DELAY_MS = 60_000;
const IDLE_SLEEP_DELAY_MS = 60_000;
const IDLE_COUNTDOWN_MS = 10_000;
const FAREWELL_COUNTDOWN_MS = 3_000;
const MIC_RECOVERY_MAX_ATTEMPTS = 2;
const MIC_RECOVERY_DEFAULT_DELAY_MS = 300;
const MIC_HEALTHY_RESET_MS = 10_000;
const ENTRY_CUE_ECHO_GUARD_MS = 120;
const ENTRY_CUE_MAX_WAIT_MS = 1_000;
const LEVEL_FLUSH_INTERVAL_MS = 50;
const LEVEL_EPSILON = 0.02;
const LEVEL_SILENCE_FLOOR = 0.01;
type ExitReason =
  | VoiceInputPowerReleaseReason
  | 'user'
  | 'idle_timeout'
  | 'voice_command'
  | 'farewell'
  | 'semantic'
  | 'remote_end'
  | 'view_closed'
  | 'view_cleanup'
  | 'account_changed';
type QueuedUtterance = { text: string; id?: string };
type IntentExitReason = 'voice_command' | 'farewell' | 'semantic';

export type VoicePhase = VoiceCallSnapshot['phase'];
export type VoiceSnapshot = VoiceCallSnapshot;
interface Microphone {
  onPcm16k(callback: (chunk: PcmChunk) => void): void;
  start(): Promise<void>;
  stop(): Promise<unknown>;
}

export class VoiceConversationController {
  private state: VoiceSnapshot = {
    phase: 'idle',
    transcript: '',
    unsent: '',
    level: 0,
    error: null,
    reconnecting: null,
    muted: false,
    microphonePending: false,
    microphoneError: false,
    speakerFiltered: false,
    exitCountdown: null,
  };
  private listeners = new Set<() => void>();
  private levelListeners = new Set<() => void>();
  private currentLevel = 0;
  private pendingLevel: { value: number; epoch: number; source: 'mic' | 'player' } | null = null;
  private levelFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private lastLevelEmitAt = 0;
  private levelEpoch = 0;
  private epoch = 0;
  private semanticVersion = 0;
  private speechEpoch = 0;
  private callId: string | null = null;
  private microphone: Microphone | null = null;
  private player: SpeechPlayer | null = null;
  private unsubscribe?: () => void;
  private selection?: VoiceCallSelection;
  private remoteMode: VoiceCallMode | null = null;
  private remoteSubmitRetainedText = false;
  private realtimeItem: string | null = null;
  private realtimeQueue: Array<{ itemId: string; sampleRate?: number }> = [];
  private realtimeThinking = false;
  private realtimeReconnecting = false;
  private realtimeInputs = new Map<string, { captureVersion: number; question: { pending: boolean; target: VoiceQuestionTarget | null } }>();
  private get realtime(): boolean { return this.selection?.mode === 'realtime'; }
  private get streamManaged(): boolean { return this.realtime || Boolean(this.deps.remoteDeviceId); }
  private blocked = false;
  private suspendedForDictation = false;
  private sleeping = false;
  private wakePending = false;
  private enabled = false;
  private tracker = new VoiceReplyTracker();
  private pendingInput: string | null = null;
  private latestMessages: readonly ChatMessage[] = [];
  private latestTaskFailure: VoiceTaskFailure | null = null;
  private sending = false;
  private inFlight: Promise<void> = Promise.resolve();
  private queued: QueuedUtterance[] = [];
  private latestUtterance: QueuedUtterance | null = null;
  private pendingStart: Promise<unknown> = Promise.resolve();
  private teardown: Promise<unknown> = Promise.resolve();
  private speechCandidate = false;
  private replyPhase: 'thinking' | 'preparing' | 'speaking' | null = null;
  private sentencePlayback = true;
  private openingGreeting = DEFAULT_VOICE_CALL_OPENING_GREETING;
  private entryCueEchoGuard = false;
  private cancelEntryCueGuard?: () => void;
  private replyComplete = false;
  private deferringSpeech = false;
  private playback: SpeechPlaybackQueue | null = null;
  private replyStartedAt = 0;
  private phaseStartedAt = Date.now();
  private candidateStartedAt = 0;
  private captureVersion = 0;
  private inputGeneration = 0;
  private resumingInput = false;
  private inputChange: Promise<void> = Promise.resolve();
  private pendingCapture: Promise<unknown> = Promise.resolve();
  private micRecovering: symbol | null = null;
  private micRecoveryAttempts = 0;
  private micHealthySince = 0;
  private cancelMicRecovery?: () => void;
  private idleSince: number | null = null;
  private exitDeadline = 0;
  private exitTimer: ReturnType<typeof setTimeout> | undefined;
  private speakerFilteredTimer: ReturnType<typeof setTimeout> | undefined;
  private exitVersion = 0;
  private exitAfterSend: { reason: IntentExitReason } | null = null;
  private pendingExitHandoffs = 0;
  private readonly playedCallResults = new Set<string>();
  private questionPending = false;
  private capturedQuestion: { pending: boolean; target: VoiceQuestionTarget | null } | undefined;
  private retainedQuestion: VoiceQuestionTarget | null | undefined;

  constructor(
    private readonly deps: {
      api: VoiceConversationApi;
      botId?: string;
      sessionId: string;
      remoteDeviceId?: string;
      locale?: string;
      isTaskBusy(): boolean;
      isContinuousMode?(): boolean;
      isQuestionPending?(): boolean;
      getQuestionTarget?(): VoiceQuestionTarget | null;
      onAutoEnd(): void;
      onCallIdChange?(callId: string | null): void;
      microphone(
        onInterrupted: () => void,
        onStateChange: (event: string, details?: Record<string, unknown>) => void,
      ): Microphone;
      player(onLevel: (level: number) => void): SpeechPlayer;
      playCue?(cue: 'connected' | 'disconnect' | 'reconnected'): void | boolean | Promise<void | boolean>;
      micRecoveryDelayMs?: number;
      entryCueEchoGuardMs?: number;
      send(
        text: string,
        onCreated: (id: string) => void,
        isCurrent: () => boolean,
      ): Promise<boolean>;
    },
  ) {}

  getSnapshot = (): VoiceSnapshot => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getLevel = (): number => this.currentLevel;
  subscribeLevel = (listener: () => void): (() => void) => {
    this.levelListeners.add(listener);
    return () => this.levelListeners.delete(listener);
  };
  private notifyLevel(): void {
    for (const listener of this.levelListeners) listener();
  }
  private resetLevel(): void {
    clearTimeout(this.levelFlushTimer);
    this.levelFlushTimer = undefined;
    this.pendingLevel = null;
    this.lastLevelEmitAt = 0;
    ++this.levelEpoch;
    if (this.currentLevel !== 0) {
      this.currentLevel = 0;
      this.notifyLevel();
    }
  }
  private scheduleLevel(raw: number, source: 'mic' | 'player'): void {
    const clamped = !Number.isFinite(raw) || raw <= LEVEL_SILENCE_FLOOR ? 0 : Math.min(1, raw);
    this.pendingLevel = { value: clamped, epoch: this.levelEpoch, source };
    if (this.levelFlushTimer !== undefined) return;
    const meaningful =
      clamped === 0
        ? this.currentLevel !== 0
        : Math.abs(clamped - this.currentLevel) >= LEVEL_EPSILON;
    if (!meaningful) {
      this.pendingLevel = null;
      return;
    }
    const elapsed = Date.now() - this.lastLevelEmitAt;
    const delay = elapsed >= LEVEL_FLUSH_INTERVAL_MS ? 0 : LEVEL_FLUSH_INTERVAL_MS - elapsed;
    this.levelFlushTimer = setTimeout(() => this.flushPendingLevel(), delay);
  }
  private flushPendingLevel(): void {
    this.levelFlushTimer = undefined;
    const pending = this.pendingLevel;
    this.pendingLevel = null;
    if (!pending || pending.epoch !== this.levelEpoch) return;
    if (!this.enabled || !this.callId || this.blocked || this.suspendedForDictation || this.sleeping) return;
    if (
      pending.source === 'mic' &&
      (this.state.muted ||
        this.state.phase === 'speaking' ||
        this.entryCueEchoGuard ||
        !this.microphone)
    ) {
      return;
    }
    if (pending.source === 'player' && (this.state.phase !== 'speaking' || !this.player)) {
      return;
    }
    const meaningful =
      pending.value === 0
        ? this.currentLevel !== 0
        : Math.abs(pending.value - this.currentLevel) >= LEVEL_EPSILON;
    if (!meaningful) return;
    this.currentLevel = pending.value;
    this.lastLevelEmitAt = Date.now();
    this.notifyLevel();
  }
  private patch(patch: Partial<VoiceSnapshot>): void {
    const keys = Object.keys(patch) as (keyof VoiceSnapshot)[];
    const changed = keys.some((key) => !Object.is(this.state[key], patch[key]));
    if (changed) {
      if (patch.phase && patch.phase !== this.state.phase) {
        log.info('phase changed', {
          callId: this.callId,
          from: this.state.phase,
          to: patch.phase,
          elapsedMs: Date.now() - this.phaseStartedAt,
          muted: patch.muted ?? this.state.muted,
        });
        this.phaseStartedAt = Date.now();
      }
      this.state = { ...this.state, ...patch };
      for (const listener of this.listeners) listener();
    }
    if (keys.some((key) => key !== 'level' && key !== 'exitCountdown'))
      this.refreshActivity();
  }

  private showSpeakerFiltered(): void {
    clearTimeout(this.speakerFilteredTimer);
    this.speakerFilteredTimer = setTimeout(() => this.clearSpeakerFiltered(), SPEAKER_FILTER_NOTICE_MS);
    if (!this.state.speakerFiltered) this.patch({ speakerFiltered: true });
  }

  private clearSpeakerFiltered(): void {
    clearTimeout(this.speakerFilteredTimer);
    this.speakerFilteredTimer = undefined;
    if (this.state.speakerFiltered) this.patch({ speakerFiltered: false });
  }

  private isIdle(): boolean {
    return (
      this.enabled &&
      !!this.callId &&
      !this.blocked &&
      !this.sleeping &&
      !this.wakePending &&
      !this.suspendedForDictation &&
      !this.realtimeReconnecting &&
      !this.micRecovering &&
      !this.resumingInput &&
      !this.deps.isQuestionPending?.() &&
      this.state.phase === 'listening' &&
      !this.state.microphonePending &&
      !this.speechCandidate &&
      !this.state.transcript.trim() &&
      !this.state.unsent.trim() &&
      !this.state.questionDraft?.trim() &&
      !this.sending &&
      !this.queued.length &&
      !this.pendingInput &&
      !this.playback &&
      !this.replyPhase &&
      !this.deferringSpeech &&
      !this.realtimeThinking &&
      !this.realtimeItem &&
      !this.realtimeQueue.length &&
      !this.deps.isTaskBusy()
    );
  }

  private isContinuousMode(): boolean {
    return this.deps.isContinuousMode?.() === true;
  }

  refreshActivity(): void {
    if (this.hasIntentCountdown()) return;
    if (this.isContinuousMode() && this.state.exitCountdown?.reason === 'idle') {
      this.clearExitTimer();
      this.idleSince = null;
      this.patch({ exitCountdown: null });
    }
    if (!this.isIdle()) {
      this.cancelCountdown('activity');
      return;
    }
    this.idleSince ??= Date.now();
    if (this.exitTimer || this.state.exitCountdown) return;
    if (this.isContinuousMode()) {
      const remaining = IDLE_SLEEP_DELAY_MS - (Date.now() - this.idleSince);
      if (remaining <= 0) void this.enterSleep();
      else this.scheduleExitCheck(remaining, () => this.refreshActivity());
      return;
    }
    const remaining = IDLE_EXIT_DELAY_MS - (Date.now() - this.idleSince);
    if (remaining <= 0) this.beginCountdown('idle', IDLE_COUNTDOWN_MS);
    else this.scheduleExitCheck(remaining, () => this.refreshActivity());
  }

  private clearExitTimer(): void {
    clearTimeout(this.exitTimer);
    this.exitTimer = undefined;
    ++this.exitVersion;
  }

  private scheduleExitCheck(delay: number, callback: () => void): void {
    const epoch = this.epoch;
    const version = ++this.exitVersion;
    this.exitTimer = setTimeout(() => {
      if (epoch !== this.epoch || version !== this.exitVersion || !this.enabled || !this.callId)
        return;
      this.exitTimer = undefined;
      callback();
    }, delay);
  }

  private hasIntentCountdown(): boolean {
    return !!this.state.exitCountdown && this.state.exitCountdown.reason !== 'idle';
  }

  private beginCountdown(reason: 'idle' | 'farewell' | 'semantic', delay: number): void {
    this.clearExitTimer();
    this.exitDeadline = Date.now() + delay;
    log.info('exit countdown started', {
      callId: this.callId,
      reason,
      delayMs: delay,
      ...(reason === 'idle' && this.idleSince !== null
        ? { idleMs: Date.now() - this.idleSince }
        : {}),
    });
    this.patch({ exitCountdown: { reason, secondsRemaining: delay / 1000 } });
    this.tickCountdown();
  }

  private tickCountdown(): void {
    const countdown = this.state.exitCountdown;
    if (!countdown) return;
    if (countdown.reason === 'idle' && this.isContinuousMode()) {
      this.cancelCountdown('activity');
      return;
    }
    if (countdown.reason === 'idle' && !this.isIdle()) {
      this.refreshActivity();
      return;
    }
    const remaining = this.exitDeadline - Date.now();
    if (remaining <= 0) {
      this.autoEnd(countdown.reason === 'idle' ? 'idle_timeout' : countdown.reason);
      return;
    }
    this.patch({ exitCountdown: { ...countdown, secondsRemaining: Math.ceil(remaining / 1000) } });
    this.scheduleExitCheck(Math.min(1000, remaining), () => this.tickCountdown());
  }

  private cancelCountdown(
    trigger: 'activity' | 'speech' | 'user_continue' | 'control' | 'release',
    resume = true,
  ): void {
    this.clearExitTimer();
    this.idleSince = null;
    this.exitAfterSend = null;
    if (trigger !== 'activity') ++this.semanticVersion;
    const countdown = this.state.exitCountdown;
    if (!countdown) return;
    log.info('exit countdown cancelled', {
      callId: this.callId,
      reason: countdown.reason,
      trigger,
    });
    this.patch({ exitCountdown: null });
    if (resume && countdown.reason !== 'idle' && !this.speechCandidate) {
      this.resumeReply();
      this.setReplyPhase(this.replyPhase);
      this.updateMessages(this.latestMessages);
    }
  }

  cancelExit(): void {
    this.cancelCountdown('user_continue');
    this.refreshActivity();
  }

  private waitForSendBeforeExit(reason: IntentExitReason): void {
    this.clearExitTimer();
    this.exitAfterSend = { reason };
    this.patch({
      exitCountdown: {
        reason: reason === 'voice_command' ? 'semantic' : reason,
        secondsRemaining: 0,
        waitingForSend: true,
      },
    });
    log.info('exit waiting for input acceptance', { callId: this.callId, reason });
  }

  private finishExitAfterSend(): void {
    const pending = this.exitAfterSend;
    if (!pending || this.sending || this.queued.length || this.pendingExitHandoffs) return;
    if (
      !this.enabled ||
      !this.callId ||
      this.blocked ||
      this.state.unsent ||
      this.state.questionDraft ||
      this.speechCandidate ||
      this.state.transcript.trim()
    ) {
      this.cancelCountdown('activity');
      return;
    }
    this.exitAfterSend = null;
    log.info('exit input acceptance confirmed', { callId: this.callId, reason: pending.reason });
    this.autoEnd(pending.reason);
  }

  private autoEnd(reason: 'idle_timeout' | 'voice_command' | 'farewell' | 'semantic'): void {
    if (reason !== 'idle_timeout' && (this.sending || this.queued.length)) {
      this.waitForSendBeforeExit(reason);
      return;
    }
    this.clearExitTimer();
    this.patch({ exitCountdown: null });
    this.end(reason);
    this.deps.onAutoEnd();
  }

  private async enterSleep(): Promise<void> {
    if (!this.enabled || !this.callId || this.blocked || this.sleeping || !this.isIdle()) return;
    const callId = this.callId;
    const epoch = this.epoch;
    this.clearExitTimer();
    this.idleSince = null;
    this.exitAfterSend = null;
    ++this.semanticVersion;
    this.sleeping = true;
    this.clearEntryCueGuard();
    this.cancelMicRecovery?.();
    this.micRecovering = null;
    this.pendingInput = null;
    this.tracker.interrupt();
    if (this.playback) {
      this.playback.cancel();
      this.playback = null;
    }
    this.realtimeItem = null;
    this.realtimeQueue = [];
    this.realtimeThinking = false;
    this.realtimeReconnecting = false;
    this.replyComplete = false;
    this.deferringSpeech = false;
    this.speechCandidate = false;
    this.replyPhase = null;
    this.queued = [];
    this.latestUtterance = null;
    this.capturedQuestion = undefined;
    ++this.captureVersion;
    ++this.speechEpoch;
    this.player?.cancel();
    this.player?.pause();
    const mic = this.microphone;
    this.microphone = null;
    void mic?.stop().catch(() => undefined);
    this.clearSpeakerFiltered();
    this.resetLevel();
    this.patch({
      phase: 'sleeping',
      transcript: '',
      unsent: '',
      questionDraft: '',
      level: 0,
      muted: false,
      microphonePending: false,
      microphoneError: false,
      exitCountdown: null,
      reconnecting: null,
    });
    log.info('voice mode entered idle sleep', { callId });
    try {
      await this.deps.api.setCallSleeping(callId, true);
    } catch {
      if (this.enabled && epoch === this.epoch && this.callId === callId && this.sleeping)
        this.fail('connection');
    }
  }

  wake(wakeEpoch?: number): void {
    if (!this.enabled || !this.callId || !this.sleeping || this.blocked || this.suspendedForDictation)
      return;
    const callId = this.callId;
    const epoch = this.epoch;
    const current = () =>
      this.enabled && epoch === this.epoch && this.callId === callId && !this.blocked;
    this.sleeping = false;
    this.wakePending = true;
    this.patch({ error: null, reconnecting: null });
    void (async () => {
      try {
        const result =
          wakeEpoch === undefined
            ? await this.deps.api.setCallSleeping(callId, false)
            : await this.deps.api.setCallSleeping(callId, false, wakeEpoch);
        if (!current() || this.sleeping) return;
        this.wakePending = false;
        this.inputGeneration = Math.max(this.inputGeneration, result.inputGeneration);
        if (this.suspendedForDictation) return;
        this.patch({ phase: 'microphone' });
        this.questionPending = this.deps.isQuestionPending?.() ?? false;
        const sync = this.deps.api.setRealtimeQuestion?.(callId, this.questionPending);
        if (sync) await sync.catch(() => undefined);
        if (!current() || this.sleeping || this.suspendedForDictation) return;
        if (!this.state.muted && !this.microphone) {
          const capturing = this.openMicrophone(epoch);
          this.pendingCapture = capturing.catch(() => undefined);
          try {
            await capturing;
          } catch {
            if (current() && !this.sleeping && !this.suspendedForDictation) this.fail('microphone');
            return;
          }
        }
        if (!current() || this.sleeping || this.suspendedForDictation) return;
        this.resumeReply();
        this.setReplyPhase(null);
        this.updateMessages(this.latestMessages);
        log.info('voice mode woke from idle sleep', { callId });
      } catch (error) {
        if (!current() || this.sleeping) return;
        this.wakePending = false;
        if (extractIpcError(error)?.code === 'VOICE_WAKE_REVOKED') {
          this.sleeping = true;
          this.patch({ phase: 'sleeping' });
          return;
        }
        const code = extractIpcError(error)?.code;
        if (code === 'VOICE_MODEL_UNAVAILABLE') this.fail('modelUnavailable');
        else if (code === 'VOICE_UNSUPPORTED_HOST') this.fail('unsupportedHost');
        else this.fail('connection');
      }
    })();
  }

  async start(
    selection: VoiceCallSelection,
    sentencePlayback = this.sentencePlayback,
    openingGreeting = this.openingGreeting,
    wakeEpoch?: number,
  ): Promise<void> {
    return this.startSession({
      remote: false,
      selection,
      sentencePlayback,
      openingGreeting,
      wakeEpoch,
    });
  }

  async startRemote(): Promise<void> {
    if (!this.deps.remoteDeviceId) return;
    return this.startSession({ remote: true });
  }

  private async startSession(
    config:
      | { remote: true }
      | {
          remote: false;
          selection: VoiceCallSelection;
          sentencePlayback: boolean;
          openingGreeting: boolean;
          wakeEpoch?: number;
        },
  ): Promise<void> {
    if (this.blocked || this.callId || this.state.phase === 'connecting') return;
    const localCompanionSpeech = !config.remote && !!this.deps.botId && config.selection.mode !== 'realtime';
    let endedDuringStart = false;
    this.selection = config.remote ? undefined : config.selection;
    this.remoteMode = null;
    this.remoteSubmitRetainedText = false;
    this.sentencePlayback = config.remote ? true : config.sentencePlayback;
    this.openingGreeting = config.remote ? false : config.openingGreeting;
    this.enabled = true;
    this.sleeping = false;
    const epoch = ++this.epoch;
    this.inputGeneration = 0;
    this.micRecovering = null;
    this.micRecoveryAttempts = 0;
    this.micHealthySince = 0;
    this.realtimeReconnecting = false;
    this.resetLevel();
    this.patch({
      phase: 'connecting',
      callRecord: undefined,
      error: null,
      reconnecting: null,
      serverModel: undefined,
      muted: false,
      microphonePending: false,
      microphoneError: false,
    });
    const current = () => this.enabled && epoch === this.epoch && !this.blocked;
    try {
      this.player = this.deps.player((level) => {
        if (current() && this.state.phase === 'speaking') this.scheduleLevel(level, 'player');
      });
      await this.teardown;
      if (!current()) return;
      this.unsubscribe = this.deps.api.onEvent(({ callId, inputGeneration = 0, event }) => {
        if (!current() || callId !== this.callId) return;
        if (
          this.sleeping &&
          event.type !== 'call-record' &&
          event.type !== 'ended' &&
          event.type !== 'dictation-suspended'
        )
          return;
        if (event.type === 'call-record') {
          this.receiveCallRecord(event.record);
          return;
        }
        if (event.type === 'dictation-suspended') {
          this.handleDictationSuspended(epoch, event.suspended, inputGeneration);
          return;
        }
        if (event.type === 'realtime-request-rejected') {
          toast.info(i18n.t('bots.voiceMode.errors.send'));
          return;
        }
        if (event.type === 'realtime-reconnect-audio-lost') {
          toast.info(i18n.t('bots.voiceMode.realtime.repeatAfterReconnect'));
          return;
        }
        if (event.type === 'realtime-model') {
          this.patch({ serverModel: event.serverModel });
          return;
        }
        if (event.type === 'realtime-idle-ended') {
          toast.info(i18n.t('remoteDesktop.idleDisconnected'));
          this.autoEnd('idle_timeout');
          return;
        }
        if (event.type === 'ended') {
          if (this.state.phase === 'error') return;
          if (
            this.state.phase === 'connecting' &&
            (localCompanionSpeech || (!config.remote && config.wakeEpoch !== undefined))
          ) {
            endedDuringStart = true;
            return;
          }
          if (this.state.phase === 'connecting') this.fail('connection');
          else this.end('remote_end');
          return;
        }
        if (event.type === 'realtime-audio') {
          if (this.blocked || this.deps.isQuestionPending?.()) { this.interrupt(); return; }
          this.speechCandidate = false;
          this.realtimeThinking = false;
          this.realtimeQueue.push({ itemId: event.itemId, sampleRate: event.sampleRate });
          void this.playRealtime(epoch);
          return;
        }
        if (event.type === 'realtime-interrupt') {
          const notifyHost = !(Boolean(this.deps.remoteDeviceId) && this.remoteMode === 'speech');
          this.interrupt('new_utterance', event.throughResponse, notifyHost);
          return;
        }
        if (event.type === 'realtime-thinking') {
          this.speechCandidate = false;
          this.realtimeThinking = true;
          if (!this.realtimeItem && !this.realtimeQueue.length) {
            this.setReplyPhase('thinking');
          }
          return;
        }
        if (event.type === 'realtime-reconnecting') {
          const wasVisibleReconnecting = !!this.state.reconnecting;
          this.realtimeReconnecting = true;
          this.cancelCountdown('control', false);
          this.realtimeInputs.clear();
          this.realtimeItem = null;
          this.realtimeQueue = [];
          this.realtimeThinking = false;
          ++this.speechEpoch;
          this.speechCandidate = false;
          this.replyPhase = null;
          this.player?.cancel();
          const showReconnecting = event.attempt > 1;
          if (!this.suspendedForDictation) {
            this.player?.resume();
            if (showReconnecting && !wasVisibleReconnecting) this.deps.playCue?.('disconnect');
          }
          this.resetLevel();
          this.patch({
            phase: 'listening',
            serverModel: undefined,
            reconnecting: showReconnecting
              ? { attempt: event.attempt, maxAttempts: event.maxAttempts }
              : null,
          });
          return;
        }
        if (event.type === 'realtime-reconnected') {
          const wasVisibleReconnecting = !!this.state.reconnecting;
          this.realtimeReconnecting = false;
          this.speechCandidate = false;
          this.realtimeThinking = false;
          this.replyPhase = null;
          this.resetLevel();
          this.patch({
            phase: 'listening',
            reconnecting: null,
          });
          if (wasVisibleReconnecting && !this.suspendedForDictation) this.deps.playCue?.('reconnected');
          return;
        }
        if (event.type === 'error' && this.streamManaged) {
          this.fail(
            event.text === 'realtime_guide_outdated'
              ? 'guideOutdated'
              : event.text === 'quota' || event.text === 'quota_exceeded'
                ? 'quota'
                : event.text === 'model_unavailable'
                  ? 'modelUnavailable'
                  : event.text === 'unsupported_host'
                    ? 'unsupportedHost'
                    : event.text === 'host_offline'
                      ? 'hostOffline'
                      : event.text === 'speech'
                        ? 'speech'
                        : event.text === 'send'
                          ? 'send'
                          : 'connection',
          );
          return;
        }
        if (event.type === 'realtime-input-start') {
          this.realtimeInputs.set(event.itemId, { captureVersion: this.captureVersion, question: this.questionContext() });
          event = { type: 'speech-started' };
        } else if (event.type === 'realtime-utterance') {
          const input = this.realtimeInputs.get(event.itemId);
          this.realtimeInputs.delete(event.itemId);
          if (!input || input.captureVersion !== this.captureVersion || event.question !== input.question.pending) return;
          this.capturedQuestion = input.question;
          event = { type: 'utterance', id: event.itemId, text: event.text };
        }
        if (inputGeneration !== this.inputGeneration) return;
        if (this.state.muted) {
          if (event.type === 'error' && this.resumingInput) this.patch({ microphoneError: true });
          return;
        }
        if (event.type === 'speaker-filtered') {
          this.showSpeakerFiltered();
          return;
        }
        if (event.type === 'speech-started') {
          this.captureQuestion();
          this.latestUtterance = null;
          if (!this.speechCandidate) {
            this.speechCandidate = true;
            this.cancelCountdown('speech');
            this.candidateStartedAt = Date.now();
            if (!this.streamManaged) this.player?.pause();
            this.playback?.pause();
            log.info('reply held for possible speech', { callId, pendingInput: this.pendingInput });
            this.resetLevel();
            this.patch({ phase: 'listening' });
          }
        } else if (event.type === 'speech-idle') {
          this.capturedQuestion = undefined;
          if (this.speechCandidate) {
            this.speechCandidate = false;
            this.resumeReply();
            log.info('reply resumed after empty speech', {
              callId,
              pendingInput: this.pendingInput,
              heldMs: Date.now() - this.candidateStartedAt,
            });
            this.setReplyPhase(this.replyPhase);
            this.updateMessages(this.latestMessages);
          }
        } else if (event.type === 'draft') {
          if (event.text.trim()) {
            this.captureQuestion();
            this.latestUtterance = null;
            this.cancelCountdown('speech');
          }
          this.patch({ transcript: event.text });
        } else if (event.type === 'utterance') {
          this.cancelCountdown('speech');
          const question = this.capturedQuestion ?? this.questionContext();
          this.capturedQuestion = undefined;
          const matchExitIntent = this.deps.remoteDeviceId ? remoteVoiceExitIntent : voiceExitIntent;
          const intent =
            (this.deps.remoteDeviceId || (!this.state.unsent && !this.queued.length)) ? matchExitIntent(event.text) : null;
          if (intent === 'command') {
            this.speechCandidate = false;
            this.resetLevel();
            this.patch({ transcript: '' });
            this.autoEnd('voice_command');
            return;
          }
          if (intent === 'farewell') {
            this.speechCandidate = false;
            this.player?.pause();
            this.playback?.pause();
            this.beginCountdown('farewell', FAREWELL_COUNTDOWN_MS);
            this.resetLevel();
            this.patch({ transcript: '' });
            return;
          }
          if (question.pending || this.deps.isQuestionPending?.()) {
            const target = this.deps.getQuestionTarget?.();
            const current = question.pending && question.target && question.target === target;
            if (this.retainedQuestion !== undefined) {
              this.retainedQuestion = undefined;
              this.patch({ questionDraft: '' });
            }
            const delivered = !!(current && event.text.trim());
            if (delivered) question.target!.receive(event.text);
            log.info('question voice input routed', {
              callId,
              result: delivered ? 'delivered' : current ? 'empty' : 'stale',
              characters: event.text.length,
            });
            this.speechCandidate = false;
            this.resetLevel();
            this.patch({ transcript: '' });
            this.setReplyPhase(this.replyPhase);
            return;
          }
          if (this.retainedQuestion !== undefined) {
            this.retainedQuestion = undefined;
            this.patch({ questionDraft: '' });
          }
          const utterance = { text: event.text, id: event.id };
          if (this.streamManaged) {
            this.latestUtterance = utterance;
            this.speechCandidate = false;
            this.patch({ transcript: '' });
            this.setReplyPhase(this.replyPhase);
            return;
          }
          this.queued.push(utterance);
          this.latestUtterance = utterance;
          this.patch({ transcript: '' });
          if (
            [this.state.unsent, ...this.queued.map((item) => item.text)].join(' ').length > 16_000
          )
            this.fail('send');
          else void this.drain(epoch);
        } else if (event.type === 'error') {
          this.fail('connection', event.text);
        }
      });
      this.callId = crypto.randomUUID();
      this.deps.onCallIdChange?.(this.callId);
      const opening = config.remote
        ? this.deps.api.start({
            remote: true,
            deviceId: this.deps.remoteDeviceId!,
            callId: this.callId,
            ...(this.deps.botId ? { botId: this.deps.botId } : {}),
            sessionId: this.deps.sessionId,
            ...(this.deps.locale ? { locale: this.deps.locale } : {}),
          })
        : this.deps.api.start({
            ...config.selection,
            callId: this.callId,
            ...(this.deps.botId ? { botId: this.deps.botId } : {}),
            sessionId: this.deps.sessionId,
            ...(config.remote ? {} : config.wakeEpoch !== undefined ? { wakeEpoch: config.wakeEpoch } : {}),
          });
      this.pendingStart = opening
        .then(async (result) => {
          if (!current()) await this.deps.api.end(result.callId);
        })
        .catch(() => undefined);
      const result = await opening;
      if (!current()) {
        await this.pendingStart;
        return;
      }
      if (endedDuringStart) {
        this.fail('connection');
        return;
      }
      this.callId = result.callId;
      if (result.serverModel) this.patch({ serverModel: result.serverModel });
      if (typeof result.inputGeneration === 'number') {
        this.inputGeneration = result.inputGeneration;
      }
      if (config.remote) {
        this.remoteMode = result.mode ?? 'realtime';
        this.remoteSubmitRetainedText = result.submitRetainedText === true;
        this.openingGreeting = result.openingGreeting === true;
      }
      if (this.streamManaged) await this.deps.api.setRealtimeQuestion?.(result.callId, this.deps.isQuestionPending?.() ?? false);
      if (!current()) return;
      this.deps.onCallIdChange?.(this.callId);
      this.patch({ phase: 'microphone' });
      try {
        const capturing = this.openMicrophone(epoch);
        this.pendingCapture = capturing.catch(() => undefined);
        await capturing;
      } catch {
        if (current()) this.fail('microphone');
        return;
      }
      if (!current()) return;
      this.setReplyPhase(this.pendingInput ? 'thinking' : null);
      this.updateMessages(this.latestMessages);
      void this.runOpeningPrompt(epoch, result.callId);
    } catch (error) {
      if (current()) {
        const code = extractIpcError(error)?.code;
        if (code === 'VOICE_WAKE_REVOKED') {
          this.end('user');
          this.deps.onAutoEnd();
          return;
        }
        if (code === 'VOICE_MODEL_UNAVAILABLE' && localCompanionSpeech) {
          this.fail('companionSpeechUnsupported');
          return;
        }
        this.fail(
          code === 'VOICE_CONVERSATION_BUSY'
            ? 'busy'
            : code === 'VOICE_REALTIME_GUIDE_OUTDATED'
              ? 'guideOutdated'
              : code === 'VOICE_QUOTA_EXCEEDED'
                ? 'quota'
                : code === 'VOICE_MODEL_UNAVAILABLE'
                  ? 'modelUnavailable'
                  : code === 'VOICE_UNSUPPORTED_HOST'
                    ? 'unsupportedHost'
                    : code === 'VOICE_HOST_OFFLINE'
                      ? 'hostOffline'
                      : 'connection',
        );
      }
    }
  }

  private async openMicrophone(epoch: number): Promise<void> {
    const version = ++this.captureVersion;
    const startedAt = Date.now();
    const current = () =>
      this.enabled &&
      epoch === this.epoch &&
      version === this.captureVersion &&
      !this.blocked &&
      !this.suspendedForDictation &&
      !this.sleeping;
    let firstFrame = true;
    let started = false;
    let interrupted = false;
    const mic = this.deps.microphone(
      () => {
        if (!current()) return;
        interrupted = true;
        if (!started || this.state.muted) return;
        void this.recoverMicrophone(epoch, mic);
      },
      (event, details) => {
        if (!current()) return;
        const safe = microphoneDiagnostic(event, details);
        if (safe)
          log.info('microphone capture', {
            callId: this.callId,
            elapsedMs: Date.now() - startedAt,
            ...safe,
          });
      },
    );
    this.microphone = mic;
    mic.onPcm16k(({ pcm16k }) => {
      if (!current() || !this.callId || this.state.muted) return;
      if (firstFrame) {
        firstFrame = false;
        this.micHealthySince = Date.now();
        log.info('microphone first frame', {
          callId: this.callId,
          inputGeneration: this.inputGeneration,
          elapsedMs: Date.now() - startedAt,
        });
      } else if (
        this.micRecoveryAttempts > 0 &&
        Date.now() - this.micHealthySince >= MIC_HEALTHY_RESET_MS
      ) {
        this.micRecoveryAttempts = 0;
      }
      if (this.entryCueEchoGuard) return;
      this.deps.api.audio({
        callId: this.callId,
        pcm: pcm16k,
        inputGeneration: this.inputGeneration,
      });
      if (this.state.phase !== 'speaking') {
        const samples = new Int16Array(pcm16k);
        const rms = Math.sqrt(
          samples.reduce((sum, sample) => sum + sample * sample, 0) / Math.max(1, samples.length),
        );
        this.scheduleLevel(Math.min(1, rms / 5000), 'mic');
      }
    });
    try {
      await mic.start();
      if (interrupted) throw new Error('microphone_interrupted');
      started = true;
      if (current())
        log.info('microphone ready', { callId: this.callId, elapsedMs: Date.now() - startedAt });
    } finally {
      if (!current()) {
        if (this.microphone === mic) this.microphone = null;
        await mic.stop();
      }
    }
  }

  private clearEntryCueGuard(): void {
    this.entryCueEchoGuard = false;
    const cancel = this.cancelEntryCueGuard;
    this.cancelEntryCueGuard = undefined;
    cancel?.();
  }

  private waitBounded(epoch: number, delayMs: number): Promise<void> {
    if (delayMs <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.cancelEntryCueGuard === done) this.cancelEntryCueGuard = undefined;
        resolve();
      };
      const timer = setTimeout(() => {
        if (epoch !== this.epoch) {
          done();
          return;
        }
        done();
      }, delayMs);
      this.cancelEntryCueGuard = done;
    });
  }

  private async runOpeningPrompt(epoch: number, callId: string): Promise<void> {
    const isEligible = () =>
      this.enabled &&
      epoch === this.epoch &&
      this.callId === callId &&
      !this.blocked &&
      !this.suspendedForDictation &&
      !this.state.muted &&
      !this.realtimeReconnecting &&
      !this.state.reconnecting;

    if (this.deps.playCue && isEligible()) {
      const guardMs = this.deps.entryCueEchoGuardMs ?? ENTRY_CUE_ECHO_GUARD_MS;
      this.entryCueEchoGuard = true;
      let cuePlayed = true;
      try {
        const raw = this.deps.playCue('connected');
        if (raw === false) {
          cuePlayed = false;
        } else if (raw && typeof (raw as PromiseLike<unknown>).then === 'function') {
          const settled = await Promise.race([
            (raw as Promise<void | boolean>).catch(() => false),
            this.waitBounded(epoch, ENTRY_CUE_MAX_WAIT_MS).then(() => true),
          ]);
          this.cancelEntryCueGuard?.();
          if (settled === false) cuePlayed = false;
        }
      } catch {
        cuePlayed = false;
      }
      if (!isEligible()) {
        this.clearEntryCueGuard();
        return;
      }
      if (cuePlayed && guardMs > 0) {
        await this.waitBounded(epoch, guardMs);
      }
      this.clearEntryCueGuard();
    }

    if (!this.openingGreeting || !this.deps.api.playOpeningGreeting) return;
    if (
      !isEligible() ||
      this.deps.isQuestionPending?.() ||
      this.speechCandidate ||
      this.state.transcript.trim() ||
      this.pendingInput ||
      this.sending ||
      this.queued.length > 0 ||
      this.realtimeItem ||
      this.realtimeQueue.length > 0 ||
      this.realtimeThinking ||
      this.playback ||
      this.hasIntentCountdown()
    ) {
      return;
    }

    let greeting: VoiceOpeningGreetingResult | undefined;
    try {
      greeting = await this.deps.api.playOpeningGreeting(callId);
    } catch {
      return;
    }
    if (
      this.streamManaged ||
      !greeting?.played ||
      !greeting.text ||
      !isEligible() ||
      this.deps.isQuestionPending?.() ||
      this.speechCandidate ||
      this.state.transcript.trim() ||
      this.pendingInput ||
      this.sending ||
      this.queued.length > 0 ||
      this.playback ||
      this.hasIntentCountdown()
    ) {
      return;
    }
    this.replyStartedAt = Date.now();
    this.playback = this.createPlayback({ bestEffort: true });
    this.playback?.append([greeting.text], true);
  }

  private async recoverMicrophone(epoch: number, stalledMic: Microphone): Promise<void> {
    if (this.micRecovering || this.microphone !== stalledMic) return;
    const recovery = Symbol();
    const isStillLive = () =>
      this.micRecovering === recovery &&
      this.enabled &&
      epoch === this.epoch &&
      !!this.callId &&
      !this.blocked &&
      !this.sleeping &&
      !this.suspendedForDictation &&
      !this.state.muted;
    this.micRecovering = recovery;
    if (!isStillLive()) {
      this.micRecovering = null;
      return;
    }
    this.resetLevel();
    const delayMs = this.deps.micRecoveryDelayMs ?? MIC_RECOVERY_DEFAULT_DELAY_MS;
    if (this.microphone === stalledMic) this.microphone = null;
    ++this.captureVersion;
    await stalledMic.stop().catch(() => undefined);
    try {
      while (this.micRecoveryAttempts < MIC_RECOVERY_MAX_ATTEMPTS) {
        if (!isStillLive()) return;
        const attempt = ++this.micRecoveryAttempts;
        log.warn('microphone interrupted, attempting in-place recovery', {
          callId: this.callId,
          attempt,
          maxAttempts: MIC_RECOVERY_MAX_ATTEMPTS,
        });
        if (delayMs > 0) {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              if (this.cancelMicRecovery === done) this.cancelMicRecovery = undefined;
              resolve();
            };
            const timer = setTimeout(done, delayMs);
            this.cancelMicRecovery = done;
          });
        }
        if (!isStillLive()) return;
        try {
          const capturing = this.openMicrophone(epoch);
          this.pendingCapture = capturing.catch(() => undefined);
          await capturing;
          if (isStillLive()) {
            log.info('microphone recovered in place', {
              callId: this.callId,
              attempt,
            });
          }
          return;
        } catch {
          log.warn('microphone recovery attempt failed', {
            callId: this.callId,
            attempt,
            maxAttempts: MIC_RECOVERY_MAX_ATTEMPTS,
          });
        }
      }
      if (isStillLive()) this.fail('microphone');
    } finally {
      if (this.micRecovering === recovery) {
        this.micRecovering = null;
        this.refreshActivity();
      }
    }
  }

  private setReplyPhase(phase: typeof this.replyPhase): void {
    if (this.sleeping) return;
    this.replyPhase = phase;
    this.resetLevel();
    this.patch({
      phase: this.speechCandidate || this.deps.isQuestionPending?.() ? 'listening' : (phase ?? 'listening'),
    });
  }

  private questionContext() {
    return {
      pending: this.deps.isQuestionPending?.() ?? false,
      target: this.deps.getQuestionTarget?.() ?? null,
    };
  }

  private captureQuestion(): void {
    this.capturedQuestion ??= this.questionContext();
  }

  private retainQuestionDraft(text = this.state.transcript): boolean {
    if (text.trim() && this.capturedQuestion?.pending) {
      this.retainedQuestion = this.capturedQuestion.target;
      this.patch({ questionDraft: text });
      return true;
    }
    return false;
  }

  private resumeReply(): void {
    if (this.sleeping || this.suspendedForDictation || this.deps.isQuestionPending?.()) return;
    this.player?.resume();
    this.playback?.resume();
    this.reconcileCallPlayback();
  }

  refreshQuestion(): void {
    const pending = this.deps.isQuestionPending?.() ?? false;
    if (pending === this.questionPending) return;
    this.questionPending = pending;
    if (this.sleeping) return;
    if (this.streamManaged && this.callId) {
      if (pending) this.interrupt();
      const epoch = this.epoch;
      void this.deps.api.setRealtimeQuestion?.(this.callId, pending)
        .catch(() => { if (this.enabled && epoch === this.epoch) this.fail('connection'); });
    }
    this.cancelCountdown('activity');
    if (pending) {
      this.player?.pause();
      this.playback?.pause();
    } else if (!this.speechCandidate && !this.hasIntentCountdown()) {
      this.resumeReply();
    }
    if (this.enabled && this.callId && !this.blocked) {
      this.setReplyPhase(this.replyPhase);
      this.updateMessages(this.latestMessages);
      if (!pending && this.queued.length) void this.drain(this.epoch);
    }
    this.refreshActivity();
  }

  interrupt(
    reason: 'user_stop' | 'new_utterance' | 'task_error' | 'task_cancelled' = 'user_stop',
    throughResponse?: number,
    notifyHost = true,
  ): void {
    if (this.sleeping) return;
    if (reason === 'user_stop') this.cancelCountdown('control');
    log.info('reply interrupted', {
      callId: this.callId,
      reason,
      pendingInput: this.pendingInput,
      ...(this.speechCandidate ? { heldMs: Date.now() - this.candidateStartedAt } : {}),
    });
    const position = this.realtimeItem ? { itemId: this.realtimeItem, playedMs: this.player?.playedMilliseconds?.() ?? 0 } : undefined;
    this.realtimeItem = null;
    this.realtimeQueue = [];
    this.realtimeThinking = false;
    ++this.speechEpoch;
    this.playback?.cancel();
    this.playback = null;
    this.replyComplete = false;
    this.deferringSpeech = false;
    this.speechCandidate = false;
    this.replyPhase = null;
    this.tracker.interrupt();
    this.pendingInput = null;
    this.player?.cancel();
    if (!this.suspendedForDictation) this.player?.resume();
    if (notifyHost && this.callId) {
      const epoch = this.epoch;
      void (throughResponse !== undefined ? this.deps.api.interrupt(this.callId, position, throughResponse)
        : position ? this.deps.api.interrupt(this.callId, position) : this.deps.api.interrupt(this.callId))
        .catch(() => { if (this.streamManaged && epoch === this.epoch) this.fail('connection'); });
    }
    this.resetLevel();
    if (
      this.state.phase === 'speaking' ||
      this.state.phase === 'preparing' ||
      this.state.phase === 'thinking'
    )
      this.patch({ phase: 'listening' });
    this.refreshActivity();
  }

  private async submit(
    text: string,
    epoch: number,
    preserveCurrentSpeech = false,
  ): Promise<boolean> {
    if (this.sleeping) return false;
    const captureVersion = this.captureVersion;
    const current = () => this.enabled && epoch === this.epoch && !this.blocked && !this.sleeping;
    const canEnqueue = () => current() && captureVersion === this.captureVersion && !this.deps.isQuestionPending?.();
    if (!current()) return false;
    const candidate = this.speechCandidate;
    const transcript = this.state.transcript;
    this.interrupt('new_utterance', undefined, !this.deps.remoteDeviceId);
    if (preserveCurrentSpeech) this.speechCandidate = candidate;
    this.setReplyPhase('thinking');
    this.patch({ transcript: preserveCurrentSpeech ? transcript : '', unsent: '' });
    const replyEpoch = this.speechEpoch;
    let clientId: string | null = null;
    try {
      const accepted = this.deps.api.submitTurn
        ? await (async () => {
            if (!canEnqueue() || !this.callId) return false;
            clientId = crypto.randomUUID();
            if (!this.streamManaged) {
              this.pendingInput = clientId;
              this.replyStartedAt = Date.now();
              this.tracker.expect(clientId);
            }
            return this.deps.api.submitTurn!(this.callId, clientId, text, !!this.exitAfterSend);
          })()
        : await this.deps.send(
        text,
        (id) => {
          clientId = id;
        },
        canEnqueue,
      );
      if (!current()) {
        if (!accepted && this.enabled)
          this.patch({ unsent: [text, this.state.unsent].filter(Boolean).join(' ') });
        return accepted && !!clientId;
      }
      if (!accepted || !clientId) {
        if (!canEnqueue()) {
          this.patch({ unsent: [text, this.state.unsent].filter(Boolean).join(' ') });
          this.setReplyPhase(null);
          return false;
        }
        this.fail('send', text);
        return false;
      }
      if (replyEpoch !== this.speechEpoch) return true;
      log.info('voice input accepted', { callId: this.callId, clientId, characters: text.length });
      if (!this.deps.api.submitTurn) {
        this.pendingInput = clientId;
        this.replyStartedAt = Date.now();
        this.tracker.expect(clientId);
        this.updateMessages(this.latestMessages);
      }
      return true;
    } catch (error) {
      if (
        this.deps.botId &&
        this.selection &&
        !this.realtime &&
        extractIpcError(error)?.code === 'VOICE_MODEL_UNAVAILABLE'
      ) {
        if (current()) toast.warning(i18n.t('bots.voiceMode.errors.companionSpeechUnsupported'));
        return true;
      }
      if (canEnqueue()) this.fail('send', text);
      else if (this.enabled) {
        this.patch({ unsent: [text, this.state.unsent].filter(Boolean).join(' ') });
        if (current() && replyEpoch === this.speechEpoch) this.setReplyPhase(null);
      }
      return false;
    }
  }

  private async submitAndCheckExit(utterance: QueuedUtterance, epoch: number): Promise<void> {
    const text = [this.state.unsent, utterance.text].filter(Boolean).join(' ');
    const canJudge =
      !!utterance.id &&
      this.latestUtterance === utterance &&
      !this.state.unsent &&
      !this.queued.length;
    const callId = this.callId!;
    const captureVersion = this.captureVersion;
    const semanticVersion = this.semanticVersion;
    const current = () =>
      this.enabled &&
      this.epoch === epoch &&
      this.callId === callId &&
      !this.blocked &&
      !this.sleeping &&
      !this.deps.isQuestionPending?.() &&
      captureVersion === this.captureVersion &&
      semanticVersion === this.semanticVersion &&
      !this.state.muted &&
      this.latestUtterance === utterance &&
      !this.speechCandidate &&
      !this.queued.length &&
      !this.state.unsent;

    log.info('voice input dispatch started', { callId, characters: text.length });
    const submitted = this.submit(text, epoch, this.latestUtterance !== utterance);
    if (canJudge) void this.checkExitAfterSubmit(callId, utterance.id!, submitted, current, this.pendingInput);
    await submitted;
  }

  private async checkExitAfterSubmit(
    callId: string,
    utteranceId: string,
    submitted: Promise<boolean>,
    current: () => boolean,
    callInputId: string | null = null,
  ): Promise<void> {
    let decision: VoiceExitDecision = false;
    try {
      decision = await this.deps.api.classifyExit(callId, utteranceId, this.inputGeneration);
    } catch {
    }
    if (!decision || !current()) return;
    if (decision === 'submit_then_exit' && !this.deps.api.promoteTurn)
      this.waitForSendBeforeExit('semantic');
    if (!(await submitted) || !current()) return;
    if (decision === 'submit_then_exit') {
      if (this.deps.api.promoteTurn && callInputId) {
        ++this.pendingExitHandoffs;
        this.waitForSendBeforeExit('semantic');
        const accepted = await this.deps.api.promoteTurn(callId, callInputId)
          .catch(() => false).finally(() => { --this.pendingExitHandoffs; });
        if (!current()) return;
        if (!accepted) { this.cancelCountdown('activity'); return; }
      }
      this.finishExitAfterSend();
    } else {
      this.player?.pause();
      this.playback?.pause();
      this.resetLevel();
      this.beginCountdown('semantic', FAREWELL_COUNTDOWN_MS);
    }
  }

  private async drain(epoch: number): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queued.length && this.enabled && epoch === this.epoch && !this.blocked && !this.deps.isQuestionPending?.()) {
        this.inFlight = this.submitAndCheckExit(this.queued.shift()!, epoch);
        await this.inFlight;
      }
    } finally {
      this.sending = false;
      this.finishExitAfterSend();
      this.reconcileCallPlayback();
      if (this.queued.length && this.callId && this.enabled && !this.blocked && !this.deps.isQuestionPending?.())
        void this.drain(this.epoch);
      this.refreshActivity();
    }
  }

  updateMessages(
    messages: readonly ChatMessage[],
    failure: VoiceTaskFailure | null = this.latestTaskFailure,
  ): void {
    if (this.streamManaged) { this.refreshActivity(); return; }
    if (messages !== this.latestMessages && !this.hasIntentCountdown())
      this.cancelCountdown('activity');
    this.latestMessages = messages;
    this.latestTaskFailure = failure;
    this.refreshActivity();
    if (!this.enabled || !this.callId || this.blocked || this.sleeping || !this.pendingInput) return;
    if (failure?.clientId === this.pendingInput && !this.replyComplete) {
      const speechCandidate = this.speechCandidate;
      this.interrupt(failure.reason === 'error' ? 'task_error' : 'task_cancelled');
      this.speechCandidate = speechCandidate;
      this.setReplyPhase(null);
      return;
    }
    if (
      this.speechCandidate ||
      this.deps.isQuestionPending?.() ||
      this.hasIntentCountdown() ||
      this.deferringSpeech
    )
      return;
    const inputIndex = messages.findIndex((message) => message.clientId === this.pendingInput);
    if (
      inputIndex >= 0 &&
      messages.slice(inputIndex + 1).some((message) => message.role === 'user')
    ) {
      this.interrupt();
      return;
    }
    const reply = this.tracker.take(messages, this.sentencePlayback);
    if (!reply) {
      if (!this.tracker.hasPendingReply && !this.replyComplete) {
        log.info('reply ownership superseded', {
          callId: this.callId,
          pendingInput: this.pendingInput,
        });
        this.interrupt();
      }
      return;
    }
    if (reply.invalidated) {
      log.info('speech prefix replaced', { callId: this.callId, replyId: reply.id });
      this.interrupt();
      return;
    }
    this.replyComplete = reply.complete;
    log.info('reply speech available', {
      callId: this.callId,
      replyId: reply.id,
      characters: reply.text.length,
      complete: reply.complete,
      elapsedMs: Date.now() - this.replyStartedAt,
    });
    if (!this.playback) this.playback = this.createPlayback();
    this.playback?.append(
      speechChunks(reply.text, this.sentencePlayback ? 500 : 3_500),
      reply.complete,
    );
  }

  private receiveCallRecord(record: import('@cindy/maker-core').VoiceCallRecord): void {
    const previous = this.state.callRecord;
    this.patch({ callRecord: record });
    if (this.streamManaged || this.sleeping) return;
    const failed = record.turns.filter(turn => turn.role === 'user' && turn.failed
      && !previous?.turns.some(old => old.id === turn.id && old.failed));
    if (failed.length) {
      this.fail('send', failed.map(turn => turn.text).join(' '));
      return;
    }
    this.reconcileCallPlayback();
  }

  private reconcileCallPlayback(): void {
    if (this.streamManaged) return;
    const record = this.state.callRecord;
    if (!record || !this.enabled || !this.callId || this.sleeping) return;
    if (record.handoffs.some(task => task.inputId === this.pendingInput
      && (task.state === 'accepted' || task.state === 'completed'))) {
      this.pendingInput = null;
      this.tracker.interrupt();
      this.setReplyPhase(null);
    }
    if (!this.pendingInput && !this.sending && !this.queued.length && !this.speechCandidate
      && !this.state.transcript.trim() && !this.blocked && !this.deps.isQuestionPending?.()
      && !this.hasIntentCountdown()) {
      const result = record.turns.find(turn => turn.role === 'assistant'
        && turn.id.endsWith(':result') && !turn.failed && !this.playedCallResults.has(turn.id));
      if (result) {
        this.playedCallResults.add(result.id);
        this.pendingInput = `${result.id}:input`;
        this.replyStartedAt = Date.now();
        this.replyComplete = false;
        this.tracker.expect(this.pendingInput);
      }
    }
    if (!this.pendingInput) return;
    const resultId = this.pendingInput.endsWith(':result:input')
      ? this.pendingInput.slice(0, -':input'.length) : null;
    const reply = record.turns.find(turn => turn.id === (resultId ?? `${this.pendingInput}:reply`));
    if (reply?.failed) {
      this.interrupt('task_cancelled');
      return;
    }
    const input = resultId
      ? { id: this.pendingInput, role: 'user' as const, text: '', createdAt: record.startedAt, complete: true }
      : record.turns.find(turn => turn.id === this.pendingInput);
    if (!input) return;
    const turns: ChatMessage[] = [input, ...(reply ? [reply] : [])].map(turn => ({
      clientId: turn.id, role: turn.role, content: turn.text,
      isStreaming: !turn.complete, turnCompleted: turn.role === 'assistant' && turn.complete,
      assistantPhase: 'final_answer', createdAt: new Date(turn.createdAt).toISOString(),
    }));
    this.updateMessages(turns);
  }

  private async playRealtime(epoch: number): Promise<void> {
    if (this.realtimeItem || !this.callId || !this.player || !this.enabled) return;
    const item = this.realtimeQueue.shift();
    if (!item) return;
    this.realtimeItem = item.itemId;
    const callId = this.callId, speechEpoch = this.speechEpoch;
    const current = () => this.enabled && epoch === this.epoch && speechEpoch === this.speechEpoch;
    this.setReplyPhase('preparing');
    try {
      await this.player.play(() => this.deps.api.readSpeech(callId, item.itemId), item.sampleRate ?? 24_000,
        () => { if (current()) this.setReplyPhase('speaking'); });
      if (!current()) return;
      this.realtimeItem = null;
      if (this.realtimeQueue.length > 0) {
        void this.playRealtime(epoch);
      } else {
        this.setReplyPhase(this.realtimeThinking ? 'thinking' : null);
      }
    } catch { if (current()) this.fail('speech'); }
  }

  private createPlayback(options?: { bestEffort?: boolean }): SpeechPlaybackQueue | null {
    const epoch = this.epoch;
    const speechEpoch = ++this.speechEpoch;
    const callId = this.callId;
    const player = this.player;
    if (!callId || !player) return null;
    const bestEffort = options?.bestEffort === true;
    const current = () =>
      epoch === this.epoch &&
      speechEpoch === this.speechEpoch &&
      this.enabled &&
      !this.blocked &&
      !this.sleeping;
    return new SpeechPlaybackQueue({
      api: this.deps.api,
      callId,
      prefix: String(speechEpoch),
      player,
      prefetch: this.sentencePlayback,
      phase: (phase) => {
        if (current()) this.setReplyPhase(phase);
      },
      drained: () => {
        if (!current()) return;
        this.pendingInput = null;
        this.playback = null;
        this.refreshActivity();
        queueMicrotask(() => { if (current()) this.reconcileCallPlayback(); });
      },
      deferred: (alreadyPlayed) => {
        if (!current()) return;
        if (bestEffort) {
          this.playback = null;
          this.setReplyPhase(null);
          this.refreshActivity();
          return;
        }
        if (alreadyPlayed || !this.pendingInput) {
          this.interrupt();
          return;
        }
        ++this.speechEpoch;
        this.playback = null;
        this.replyComplete = false;
        this.deferringSpeech = true;
        this.tracker.expect(this.pendingInput);
        this.tracker.deferUntilComplete();
        this.setReplyPhase('thinking');
        const deferredEpoch = this.speechEpoch;
        void this.deps.api
          .interrupt(callId)
          .then(() => {
            if (epoch === this.epoch && deferredEpoch === this.speechEpoch) {
              this.deferringSpeech = false;
              this.updateMessages(this.latestMessages);
            }
          })
          .catch(() => {
            if (epoch === this.epoch && deferredEpoch === this.speechEpoch) this.fail('speech');
          });
      },
      failed: (error) => {
        if (!current()) return;
        if (bestEffort) {
          log.warn('opening greeting playback failed', { callId });
          this.playback = null;
          this.setReplyPhase(null);
          this.refreshActivity();
          return;
        }
        this.fail(extractIpcError(error)?.code === 'VOICE_SPEECH_TIMEOUT' ? 'speechTimeout' : 'speech');
      },
      diagnostic: (event, details) => {
        if (current())
          log.info(event, { callId, elapsedMs: Date.now() - this.replyStartedAt, ...details });
      },
    });
  }

  finishUtterance(): void {
    if (this.sleeping) return;
    this.cancelCountdown('control');
    const epoch = this.epoch;
    if (this.callId && !this.state.muted && !this.state.microphonePending)
      void this.deps.api.finishUtterance(this.callId).catch(() => {
        if (epoch === this.epoch) this.fail('connection');
      });
  }

  handlePowerRelease(reason: VoiceInputPowerReleaseReason): void {
    if (this.state.phase === 'sleeping') {
      this.end(reason);
      this.deps.onAutoEnd();
      return;
    }
    if (this.state.phase !== 'error') this.setBlocked(true);
  }

  setBlocked(blocked: boolean): void {
    if (blocked === this.blocked) return;
    this.blocked = blocked;
    if (blocked && this.enabled) {
      const questionDraft = this.retainQuestionDraft();
      this.cancelCountdown('control', false);
      const unsent = [
        this.state.unsent,
        ...this.queued.map((item) => item.text),
        questionDraft ? '' : this.state.transcript,
      ]
        .filter(Boolean)
        .join(' ');
      this.release();
      this.patch({
        phase: 'paused',
        reconnecting: null,
        unsent,
        transcript: '',
        level: 0,
        microphonePending: false,
        microphoneError: false,
      });
    }
  }

  private handleDictationSuspended(
    epoch: number,
    suspended: boolean,
    inputGeneration: number,
  ): void {
    if (!this.enabled || epoch !== this.epoch || !this.callId || this.blocked) return;
    if (this.sleeping || this.wakePending) {
      this.suspendedForDictation = suspended;
      this.inputGeneration = inputGeneration;
      return;
    }
    if (suspended) {
      if (this.suspendedForDictation) return;
      this.suspendedForDictation = true;
      this.inputGeneration = inputGeneration;
      this.clearEntryCueGuard();
      this.cancelCountdown('control', false);
      this.cancelMicRecovery?.();
      this.micRecovering = null;
      ++this.captureVersion;
      const mic = this.microphone;
      this.microphone = null;
      void mic?.stop().catch(() => undefined);
      this.speechCandidate = false;
      this.player?.pause();
      this.playback?.pause();
      this.resetLevel();
      this.patch({ transcript: '' });
      log.info('voice call suspended for dictation', {
        callId: this.callId,
        muted: this.state.muted,
      });
      return;
    }
    if (!this.suspendedForDictation) return;
    this.suspendedForDictation = false;
    this.inputGeneration = inputGeneration;
    if (!this.deps.isQuestionPending?.() && !this.hasIntentCountdown()) {
      this.resumeReply();
    }
    this.setReplyPhase(this.replyPhase);
    if (!this.state.muted && !this.microphone) {
      const current = () =>
        this.enabled &&
        epoch === this.epoch &&
        !this.blocked &&
        !this.suspendedForDictation &&
        !this.state.muted;
      const capturing = this.openMicrophone(epoch);
      this.pendingCapture = capturing.catch(() => undefined);
      void capturing.catch(() => {
        if (current()) this.patch({ muted: true, microphoneError: true });
      });
    }
    log.info('voice call resumed after dictation', {
      callId: this.callId,
      muted: this.state.muted,
    });
  }

  toggleMute(): Promise<void> {
    if (this.sleeping) return Promise.resolve();
    if (
      !this.callId ||
      this.state.microphonePending ||
      ['connecting', 'microphone'].includes(this.state.phase)
    )
      return this.inputChange;
    const epoch = this.epoch;
    const callId = this.callId;
    this.cancelCountdown('control');
    const unmuting = this.state.muted;
    if (this.suspendedForDictation) {
      this.patch({ muted: !unmuting, microphoneError: false });
      this.inputChange = this.deps.api
        .setInputMuted(callId, !unmuting)
        .then((result) => {
          if (this.enabled && epoch === this.epoch && this.callId === callId) {
            this.inputGeneration = result.inputGeneration;
          }
        })
        .catch(() => undefined);
      return this.inputChange;
    }
    this.resumingInput = unmuting;
    const startedAt = Date.now();
    const current = () =>
      this.enabled && epoch === this.epoch && this.callId === callId && !this.blocked;
    this.patch({ microphonePending: true, microphoneError: false });
    if (!unmuting) {
      this.clearEntryCueGuard();
      this.resetLevel();
      const questionDraft = this.retainQuestionDraft();
      ++this.captureVersion;
      const unsent = [
        this.state.unsent,
        ...this.queued.map((item) => item.text),
        questionDraft ? '' : this.state.transcript,
      ]
        .filter(Boolean)
        .join(' ');
      this.queued = [];
      this.capturedQuestion = undefined;
      this.patch({ muted: true, transcript: '', unsent });
      this.clearSpeakerFiltered();
      if (this.speechCandidate) {
        this.speechCandidate = false;
        this.resumeReply();
        log.info('reply resumed on microphone mute', {
          callId,
          heldMs: Date.now() - this.candidateStartedAt,
        });
      }
      this.setReplyPhase(this.replyPhase);
      this.updateMessages(this.latestMessages);
    }
    const mic = this.microphone;
    if (!unmuting) this.microphone = null;
    this.inputChange = (async () => {
      let stage: 'asr' | 'microphone' = 'asr';
      try {
        if (!unmuting) {
          const [result] = await Promise.all([
            this.deps.api.setInputMuted(callId, true),
            mic?.stop().catch(() => {
              log.warn('microphone cleanup failed', { callId });
            }),
          ]);
          if (current()) this.inputGeneration = result.inputGeneration;
        } else {
          const result = await this.deps.api.setInputMuted(callId, false);
          if (!current()) return;
          this.inputGeneration = result.inputGeneration;
          stage = 'microphone';
          await this.openMicrophone(epoch);
          if (!current()) return;
          if (this.state.microphoneError) {
            stage = 'asr';
            throw new Error('input_ended');
          }
          this.patch({ muted: false });
        }
        if (current())
          log.info('microphone mute changed', {
            callId,
            muted: !unmuting,
            elapsedMs: Date.now() - startedAt,
          });
      } catch {
        if (!current()) return;
        if (!unmuting) {
          this.fail('connection');
          return;
        }
        ++this.captureVersion;
        const failedMic = this.microphone;
        this.microphone = null;
        this.resetLevel();
        this.patch({ muted: true, microphoneError: true });
        await Promise.allSettled([failedMic?.stop(), this.deps.api.setInputMuted(callId, true)]);
        log.warn('microphone resume failed', { callId, stage, elapsedMs: Date.now() - startedAt });
      } finally {
        if (current()) {
          this.resumingInput = false;
          this.patch({ microphonePending: false });
        }
      }
    })();
    return this.inputChange;
  }

  retryUnsent(): void {
    if (!this.callId || this.blocked || this.sleeping) return;
    if (this.state.questionDraft) {
      const text = this.state.questionDraft;
      const target = this.retainedQuestion;
      this.retainedQuestion = undefined;
      this.patch({ questionDraft: '' });
      if (target && target === this.deps.getQuestionTarget?.()) target.receive(text);
      return;
    }
    if (!this.state.unsent) return;
    if (this.deps.isQuestionPending?.()) return;
    if (this.deps.remoteDeviceId && (!this.remoteSubmitRetainedText || !this.deps.api.submitTurn)) {
      this.patch({ error: 'unsupportedHost' });
      return;
    }
    this.cancelCountdown('control');
    const text = this.state.unsent;
    this.patch({ unsent: '' });
    this.queued.push({ text });
    void this.drain(this.epoch);
  }

  private fail(error: VoiceSnapshot['error'], text?: string): void {
    const questionDraft = this.retainQuestionDraft(error === 'send' ? this.state.transcript : text || this.state.transcript);
    this.cancelCountdown('control', false);
    log.warn('voice mode failed', { callId: this.callId, phase: this.state.phase, reason: error });
    const unsent = [
      this.state.unsent,
      error === 'send' ? text : '',
      ...this.queued.map((item) => item.text),
      questionDraft ? '' : error === 'send' ? this.state.transcript : text || this.state.transcript,
    ]
      .filter(Boolean)
      .join(' ');
    const playDisconnectCue = !this.suspendedForDictation && error !== 'companionSpeechUnsupported';
    this.release();
    if (playDisconnectCue) this.deps.playCue?.('disconnect');
    this.patch({
      phase: 'error',
      error,
      reconnecting: null,
      serverModel: undefined,
      unsent,
      transcript: '',
      level: 0,
      microphonePending: false,
      microphoneError: false,
    });
  }

  private release(): void {
    this.clearEntryCueGuard();
    this.resetLevel();
    this.suspendedForDictation = false;
    this.sleeping = false;
    this.wakePending = false;
    this.remoteMode = null;
    this.remoteSubmitRetainedText = false;
    this.realtimeInputs.clear();
    this.realtimeItem = null;
    this.realtimeQueue = [];
    this.realtimeThinking = false;
    this.realtimeReconnecting = false;
    this.cancelMicRecovery?.();
    this.micRecovering = null;
    this.micRecoveryAttempts = 0;
    this.micHealthySince = 0;
    this.cancelCountdown('release', false);
    this.clearSpeakerFiltered();
    ++this.epoch;
    this.resumingInput = false;
    ++this.captureVersion;
    ++this.speechEpoch;
    if (this.playback) {
      this.playback.cancel();
      this.playback = null;
      this.tracker.interrupt();
      this.pendingInput = null;
    }
    this.replyComplete = false;
    this.deferringSpeech = false;
    this.speechCandidate = false;
    this.replyPhase = null;
    this.queued = [];
    this.latestUtterance = null;
    this.playedCallResults.clear();
    this.capturedQuestion = undefined;
    const callId = this.callId;
    const microphone = this.microphone;
    const releasedAt = Date.now();
    this.callId = null;
    this.deps.onCallIdChange?.(null);
    this.microphone = null;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.player?.close();
    this.player = null;
    this.teardown = Promise.allSettled([
      this.teardown,
      this.pendingStart,
      this.pendingCapture,
      this.inputChange,
      this.inFlight,
      microphone?.stop(),
      callId ? this.deps.api.end(callId) : undefined,
    ]).then((results) => {
      if (callId)
        log.info('voice resources released', {
          callId,
          elapsedMs: Date.now() - releasedAt,
          failedOperations: results.filter((result) => result.status === 'rejected').length,
        });
    });
  }

  end(reason: ExitReason = 'user'): void {
    if (this.callId) log.info('voice mode ended', { callId: this.callId, reason });
    this.enabled = false;
    this.release();
    this.tracker.interrupt();
    this.pendingInput = null;
    this.patch({
      phase: 'idle',
      reconnecting: null,
      serverModel: undefined,
      transcript: '',
      level: 0,
      muted: false,
      microphonePending: false,
      microphoneError: false,
    });
  }
}
