import type {
  AsrEvent,
  AsrProvider,
  AudioTrace,
  EditableRange,
  RefineRequestBudget,
  RefinementResult,
  SpeechSegment,
  VoiceInputCallbacks,
  VoiceInputErrorCode,
  VoiceInputDraftReason,
  VoiceInputDraftSource,
  VoiceInputState,
  VoiceInputTerminalOutcome,
} from './types';
import { VoiceTimelineLogger } from './VoiceTimelineLogger';
import type { AudioGate } from './SpeakerGate';
import { AdaptiveVoicedDetector } from './pcmActivity';
import {
  DEFAULT_MAX_REFINE_CHUNK_CHARS,
  endsWithSentenceBoundary,
  extractRecentRefinedContext,
  hasAdditionalSentence,
  joinRefinedSegments,
  sliceUnrefinedDelta,
  splitLongDeltaForRefinement,
  stripLeadingJoinPunctuation,
} from './pauseRefinement';

type DictationRefiner = {
  refine(input: {
    text: string;
    runId: string;
    segmentIds: string[];
    precedingRefinedText?: string;
    onPartial?: (text: string) => void;
  }): Promise<RefinementResult>;
};

export type SessionRotationOptions = {
  softRotateAfterMs?: number;
  hardRotateAfterMs?: number;
  pauseQuietMs?: number;
  getMaxSessionMs?: () => number | undefined;
};

type FrozenRefinedSegment = {
  rawEndPrefix: string;
  rawDelta: string;
  refinedDelta: string;
  cumulativeRefined: string;
};

type PendingRefinement = {
  text: string;
  deltaText: string;
  frozenPrefixRefined: string;
  segmentIds: string[];
  startedAt: number;
  latestPreview?: string;
  onPreview?: (text: string) => void;
  onProgress?: () => void;
  promise: Promise<{ result?: RefinementResult; error?: unknown }>;
  settled?: boolean;
  result?: RefinementResult;
};

export type VoiceInputStopOptions = {
  refinementDeadlineMs?: number;
  stableWaitMs?: number;
};

type VoiceInputControllerOptions = {
  asr: AsrProvider;
  refiner?: DictationRefiner;
  logger: VoiceTimelineLogger;
  callbacks: VoiceInputCallbacks;
  stableWaitMs?: number;
  pauseRefinementEnabled?: boolean;
  prefetchShortSentence?: boolean;
  refineRequestBudget?: () => RefineRequestBudget | undefined;
  maxRefineChunkChars?: number;
  sessionRotation?: SessionRotationOptions;
  retryEmptyTranscript?: boolean;
  recoveryErrorMessage?: (error: unknown) => string | undefined;
  audioGate?: AudioGate;
};

type CryptoWithUuid = {
  randomUUID?: () => string;
};

const ASR_STALL_WARN_AFTER_WALL_MS = 4_000;
const ASR_STALL_WARN_AFTER_VOICED_MS = 2_000;
const ASR_STALL_CHECK_INTERVAL_MS = 1_000;
export const ASR_NETWORK_RECOVERY_MAX_ATTEMPTS = 3;
const ASR_NETWORK_RECOVERY_WINDOW_MS = 60_000;
const DEFAULT_SOFT_ROTATE_AFTER_MS = 150_000;
const DEFAULT_HARD_ROTATE_AFTER_MS = 165_000;
const DEFAULT_ROTATE_PAUSE_QUIET_MS = 800;
const ROTATION_RETRY_BACKOFF_MS = 5_000;
const EMPTY_TRANSCRIPT_ERROR = 'Voice input detected speech but returned no transcript. Please try again.';
const REFINEMENT_IDLE_TIMEOUT_MS = 8_000;

export class VoiceInputController {
  private readonly asr: AsrProvider;
  private readonly refiner?: DictationRefiner;
  private readonly logger: VoiceTimelineLogger;
  private readonly callbacks: VoiceInputCallbacks;
  private readonly stableWaitMs: number;
  private readonly pauseRefinementEnabled: boolean;
  private readonly prefetchShortSentence: boolean;
  private readonly refineRequestBudget?: () => RefineRequestBudget | undefined;
  private readonly maxRefineChunkChars: number;
  private readonly sessionRotation?: SessionRotationOptions;
  private refineBudgetSessionKey: string | undefined;
  private refineRequestsStarted = 0;
  private speculativeRefineSkipLogged = false;
  private readonly retryEmptyTranscript: boolean;
  private readonly recoveryErrorMessage?: (error: unknown) => string | undefined;
  private readonly audioGate?: AudioGate;
  private readonly voicedDetector = new AdaptiveVoicedDetector();
  private lastSoundAt = 0;
  private lastTranscriptChangeAt = 0;
  private pauseRefinement?: PendingRefinement;
  private pauseTimer?: ReturnType<typeof setTimeout>;
  private preparedStopRefinement?: PendingRefinement;
  private lastPauseAttemptRaw = '';
  private frozenSegments: FrozenRefinedSegment[] = [];
  private liveRefinementPreview?: { basedOnText: string; text: string };
  private state: VoiceInputState = 'idle';
  private runId = '';
  private startedAt = 0;
  private sessionStartedAt = 0;
  private sessionRotationInFlight = false;
  private rotationTransportLost = false;
  private sessionRotationCount = 0;
  private nextRotationRetryAt = 0;
  private latestPartial = '';
  private latestStable = '';
  private latestTranscript = '';
  private latestTranscriptSource: 'partial' | 'stable' = 'partial';
  private firstPartialSeen = false;
  private firstAudioChunkSeen = false;
  private speechActivitySeen = false;
  private pendingStableResolvers: Array<(text: string | undefined) => void> = [];
  private currentRunCancelled = false;
  private interrupting = false;
  private asrStarted = false;
  private lastAsrSignalAt = 0;
  private audioMsSinceLastSignal = 0;
  private voicedAudioMsSinceLastSignal = 0;
  private stallWarned = false;
  private stallCheckTimer?: ReturnType<typeof setInterval>;
  private networkRecoveryInFlight = false;
  private networkRecoveryAttempts = 0;
  private lastNetworkRecoveryAt = Number.NEGATIVE_INFINITY;
  private everSawAsrSignal = false;
  private transcriptEmitted = false;
  private submitCallbackThrew = false;
  private cancelRefinementWait?: () => void;

  constructor(options: VoiceInputControllerOptions) {
    this.asr = options.asr;
    this.refiner = options.refiner;
    this.logger = options.logger;
    this.callbacks = options.callbacks;
    this.stableWaitMs = options.stableWaitMs ?? 500;
    this.pauseRefinementEnabled = options.pauseRefinementEnabled ?? false;
    this.prefetchShortSentence = options.prefetchShortSentence ?? false;
    this.refineRequestBudget = options.refineRequestBudget;
    this.maxRefineChunkChars = options.maxRefineChunkChars ?? DEFAULT_MAX_REFINE_CHUNK_CHARS;
    this.sessionRotation = options.sessionRotation;
    this.retryEmptyTranscript = options.retryEmptyTranscript ?? false;
    this.recoveryErrorMessage = options.recoveryErrorMessage;
    this.audioGate = options.audioGate;

    this.asr.onEvent((event) => this.handleAsrEvent(event));
  }

  get id(): string {
    return this.runId;
  }

  get currentState(): VoiceInputState {
    return this.state;
  }

  async start(): Promise<string> {
    if (this.state !== 'idle' && this.state !== 'done' && this.state !== 'error') return this.runId;

    this.runId = createVoiceInputId();
    this.startedAt = performance.now();
    this.sessionStartedAt = this.startedAt;
    this.sessionRotationInFlight = false;
    this.rotationTransportLost = false;
    this.sessionRotationCount = 0;
    this.nextRotationRetryAt = 0;
    this.voicedDetector.reset();
    this.latestPartial = '';
    this.latestStable = '';
    this.latestTranscript = '';
    this.latestTranscriptSource = 'partial';
    this.firstPartialSeen = false;
    this.firstAudioChunkSeen = false;
    this.speechActivitySeen = false;
    this.currentRunCancelled = false;
    this.interrupting = false;
    this.asrStarted = false;
    this.lastAsrSignalAt = performance.now();
    this.audioMsSinceLastSignal = 0;
    this.voicedAudioMsSinceLastSignal = 0;
    this.stallWarned = false;
    this.networkRecoveryAttempts = 0;
    this.lastNetworkRecoveryAt = Number.NEGATIVE_INFINITY;
    this.networkRecoveryInFlight = false;
    this.everSawAsrSignal = false;
    this.transcriptEmitted = false;
    this.submitCallbackThrew = false;
    this.lastSoundAt = performance.now();
    this.lastTranscriptChangeAt = performance.now();
    this.pauseRefinement = undefined;
    this.lastPauseAttemptRaw = '';
    this.frozenSegments = [];
    this.liveRefinementPreview = undefined;
    this.refineBudgetSessionKey = undefined;
    this.refineRequestsStarted = 0;
    this.speculativeRefineSkipLogged = false;
    const gateRunId = this.runId;
    this.audioGate?.begin((chunk, trace) => this.forwardAudio(gateRunId, chunk, trace));
    this.startStallWatchdog();
    this.setState('listening');
    this.logger.record({ type: 'start_clicked', runId: this.runId, at: Date.now() });

    try {
      await this.asr.start();
      if (gateRunId === this.runId && !this.currentRunCancelled) {
        this.asrStarted = true;
        if (!this.everSawAsrSignal) {
          this.lastAsrSignalAt = performance.now();
        }
      }
      return this.runId;
    } catch (error) {
      if (gateRunId !== this.runId || this.currentRunCancelled || this.interrupting) return gateRunId;
      this.fail(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  appendAudio(chunk: ArrayBuffer, trace?: AudioTrace): void {
    if (this.state !== 'listening') return;
    if (this.audioGate) {
      this.audioGate.push(chunk, trace);
      return;
    }
    this.forwardAudio(this.runId, chunk, trace);
  }

  private forwardAudio(runId: string, chunk: ArrayBuffer, trace?: AudioTrace): void {
    if (runId !== this.runId) return;
    if (this.state !== 'listening' && this.state !== 'submitting') return;
    if (!this.firstAudioChunkSeen) {
      this.firstAudioChunkSeen = true;
      this.logger.record({
        type: 'first_audio_chunk',
        runId: this.runId,
        at: Date.now(),
        elapsedMs: performance.now() - this.startedAt,
      });
    }
    const { voiced } = this.voicedDetector.observe(chunk, {
      durationMs: trace?.durationMs,
      sampleRate: trace?.sampleRate,
      startCueEchoWindow: trace?.startCueEchoWindow,
    });
    if (voiced) {
      this.lastSoundAt = performance.now();
      this.speechActivitySeen = true;
    }
    if (typeof trace?.durationMs === 'number') {
      this.audioMsSinceLastSignal += trace.durationMs;
      if (voiced) {
        this.voicedAudioMsSinceLastSignal += trace.durationMs;
      }
    }
    this.asr.appendAudio(chunk, trace);
  }

  prepareStopRefinement(): void {
    if (this.state !== 'listening' || !this.asrStarted || this.latestTranscriptSource !== 'stable') return;
    if (this.sessionRotationInFlight || this.networkRecoveryInFlight || this.preparedStopRefinement) return;
    this.preparedStopRefinement = this.startOptimisticRefinement(this.runId);
  }

  async interrupt(drain: () => Promise<void>, budgetMs: number, stableWaitMs: number): Promise<void> {
    if (this.state !== 'listening' || this.interrupting) return;
    const runId = this.runId;
    this.interrupting = true;
    this.stopStallWatchdog();
    this.asr.interrupt?.();
    const current = () => runId === this.runId && !this.currentRunCancelled && this.interrupting;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, budgetMs); });
    const finish = async () => {
      await drain();
      if (!current()) return;
      this.setState('submitting');
      await this.audioGate?.finish();
      if (!current()) return;
      await this.asr.flushAudio();
      if (current()) await this.waitForStable(stableWaitMs);
    };
    try {
      await Promise.race([finish(), deadline]);
    } catch (error) {
      if (current()) this.logger.record({
        type: 'asr_stop_error_ignored', runId, at: Date.now(),
        message: error instanceof Error ? error.message : String(error), textChars: this.latestTranscript.length,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!current()) return;
    this.asr.finalizeInterruption?.();
    this.salvageTranscript();
    void this.cancel().catch((error: unknown) => {
      this.logger.record({
        type: 'asr_stop_error_ignored', runId, at: Date.now(),
        message: error instanceof Error ? error.message : String(error), textChars: 0,
      });
    });
  }

  async stop(options?: VoiceInputStopOptions): Promise<void> {
    if (this.state !== 'listening') return;
    const runId = this.runId;
    const stableWaitMs = options?.stableWaitMs ?? this.stableWaitMs;
    const refinementDeadlineMs = options?.refinementDeadlineMs;
    const skipRefinement = refinementDeadlineMs === 0;
    this.stopStallWatchdog();
    this.setState('submitting');
    this.logger.record({ type: 'stop_clicked', runId, at: Date.now() });
    if (this.audioGate) await this.audioGate.finish().catch(() => undefined);
    if (runId !== this.runId || this.leftSubmittingState()) return;
    let optimisticRefinement = skipRefinement ? undefined
      : this.preparedStopRefinement ?? this.startOptimisticRefinement(runId);
    this.preparedStopRefinement = undefined;
    const interrupted = (): boolean => {
      if (runId !== this.runId) return true;
      if (!this.currentRunCancelled) return false;
      this.discardRefinement(runId, optimisticRefinement, 'cancelled');
      return true;
    };

    let stable: string | undefined;
    try {
      await this.asr.flushAudio();
      if (interrupted()) return;
      if (!this.leftSubmittingState()) stable = await this.waitForStable(stableWaitMs);
      if (interrupted()) return;
      if (!this.leftSubmittingState() && !normalizeSubmittedText(stable || this.latestTranscript)
        && this.speechActivitySeen && this.retryEmptyTranscript && this.asr.recover
        && !this.networkRecoveryInFlight) {
        stable = await this.retryEmptyRecording(runId);
      }
    } catch (error) {
      if (interrupted()) return;
      this.fail(this.recoveryErrorMessage?.(error) ?? (error instanceof Error ? error.message : String(error)));
      await this.asr.stop();
      return;
    }

    if (interrupted()) return;
    const text = normalizeSubmittedText(stable || this.latestTranscript);
    const source = stable ? 'stable' : this.latestTranscriptSource;
    if (!skipRefinement && text && optimisticRefinement?.text !== text && this.pauseRefinement?.text === text) {
      optimisticRefinement = this.pauseRefinement;
    }

    await this.asr.stop();

    if (runId !== this.runId) return;
    if (this.leftSubmittingState() || this.transcriptEmitted) {
      this.discardRefinement(runId, optimisticRefinement, this.currentRunCancelled ? 'cancelled' : 'run_failed');
      return;
    }

    if (!text) {
      this.discardRefinement(runId, optimisticRefinement, 'no_submitted_text');
      if (this.speechActivitySeen) {
        this.fail(EMPTY_TRANSCRIPT_ERROR, 'empty_transcript');
      } else {
        this.setState('done', 'no_speech');
      }
      return;
    }

    const frozen = this.unwindFrozenSegments(text);
    const readyResult = this.pauseRefinementEnabled && optimisticRefinement?.text === text
      ? optimisticRefinement.result : undefined;
    const readyText = readyResult?.accepted && readyResult.refinedText
      && normalizeSubmittedText(readyResult.basedOnText) === text
      ? readyResult.refinedText
      : this.pauseRefinementEnabled && frozen?.rawEndPrefix === text
        ? frozen.cumulativeRefined
        : undefined;
    const frozenWithRawTail = !readyText && this.pauseRefinementEnabled && frozen
      ? this.composeFrozenWithRawTail(frozen, text)
      : undefined;
    const initialDisplayText = readyText ?? frozenWithRawTail ?? text;
    const segment: SpeechSegment = {
      id: optimisticRefinement?.text === text ? optimisticRefinement.segmentIds[0] : createVoiceInputId(),
      source: 'mic',
      status: 'submitted',
      text: initialDisplayText,
      ...(initialDisplayText !== text ? { basedOnText: text } : {}),
      updatedAt: Date.now(),
    };
    let range: EditableRange | undefined;
    try {
      range = this.callbacks.onSubmitted(initialDisplayText, segment);
    } catch (error) {
      this.submitCallbackThrew = true;
      this.discardRefinement(runId, optimisticRefinement, 'run_failed');
      this.fail(error instanceof Error ? error.message : String(error));
      return;
    }
    this.transcriptEmitted = Boolean(range);
    this.logger.record({ type: 'submitted', runId, at: Date.now(), text, source });

    if (this.refiner && range && !skipRefinement) {
      let refinement: PendingRefinement;
      if (optimisticRefinement?.text === text) {
        refinement = optimisticRefinement;
      } else if (this.pauseRefinementEnabled && frozen?.rawEndPrefix === text) {
        this.discardRefinement(runId, optimisticRefinement, 'final_text_changed');
        const resolvedResult: RefinementResult = {
          accepted: true,
          sourceSegmentIds: [segment.id],
          basedOnText: text,
          refinedText: frozen.cumulativeRefined,
          elapsedMs: 0,
        };
        refinement = {
          text,
          deltaText: '',
          frozenPrefixRefined: frozen.cumulativeRefined,
          segmentIds: [segment.id],
          startedAt: performance.now(),
          settled: true,
          result: resolvedResult,
          promise: Promise.resolve({ result: resolvedResult }),
        };
      } else {
        this.discardRefinement(runId, optimisticRefinement, 'final_text_changed');
        const rawDelta = frozen ? sliceUnrefinedDelta(frozen.rawEndPrefix, text) : text;
        const cleanDelta = frozen && rawDelta
          ? stripLeadingJoinPunctuation(rawDelta, frozen.cumulativeRefined)
          : (rawDelta ?? text);
        refinement = this.startFinalRefinementRequest(runId, {
          fullRawText: text,
          deltaText: cleanDelta,
          frozenPrefixRefined: frozen?.cumulativeRefined ?? '',
          segmentIds: [segment.id],
        });
      }
      this.setState('refining');
      void this.finishRefinement(runId, segment, range, refinement, refinementDeadlineMs);
    } else {
      this.discardRefinement(runId, optimisticRefinement, 'no_editable_range');
      this.setState('done');
    }
  }

  private async retryEmptyRecording(runId: string): Promise<string | undefined> {
    const startedAt = performance.now();
    this.logger.record({
      type: 'asr_recovery_attempted', runId, at: Date.now(), trigger: 'empty_transcript', attempt: (this.asr.retryCount ?? 0) + 1,
      audioMsSinceLastSignal: this.audioMsSinceLastSignal,
      voicedAudioMsSinceLastSignal: this.voicedAudioMsSinceLastSignal,
      wallMsSinceLastSignal: startedAt - this.lastAsrSignalAt,
      everSawSignal: this.everSawAsrSignal,
    });
    try {
      await this.asr.recover!();
      if (runId !== this.runId || this.leftSubmittingState()) return;
      await this.asr.flushAudio();
      if (runId !== this.runId || this.leftSubmittingState()) return;
      const stable = await this.waitForStable(this.stableWaitMs);
      if (runId !== this.runId || this.leftSubmittingState()) return;
      const elapsedMs = performance.now() - startedAt;
      if (normalizeSubmittedText(stable || this.latestTranscript)) {
        this.logger.record({ type: 'asr_recovery_succeeded', runId, at: Date.now(), elapsedMs });
      } else {
        this.logger.record({ type: 'asr_recovery_failed', runId, at: Date.now(), elapsedMs, reason: 'empty_transcript' });
      }
      return stable;
    } catch (error) {
      if (runId !== this.runId || this.leftSubmittingState()) return;
      this.logger.record({
        type: 'asr_recovery_failed', runId, at: Date.now(), elapsedMs: performance.now() - startedAt,
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private leftSubmittingState(): boolean {
    return this.state !== 'submitting';
  }

  async cancel(): Promise<void> {
    if (!this.runId || this.currentRunCancelled) return;
    const runId = this.runId;
    this.currentRunCancelled = true;
    this.audioGate?.abort();
    this.stopStallWatchdog();
    this.pendingStableResolvers.splice(0).forEach((resolve) => resolve(undefined));
    this.logger.record({ type: 'cancelled', runId, at: Date.now() });
    this.setState('done', 'cancelled');
    await this.asr.stop();
  }

  private handleAsrEvent(event: AsrEvent): void {
    if (!this.runId || this.currentRunCancelled) return;
    if (this.interrupting && (event.type === 'error' || event.type === 'disconnected')) return;

    switch (event.type) {
      case 'connected':
        if (
          !this.sessionRotationInFlight
          && !this.networkRecoveryInFlight
          && this.sessionRotationCount === 0
          && !this.everSawAsrSignal
        ) {
          this.sessionStartedAt = performance.now();
        }
        this.logger.record({
          type: 'asr_connected',
          runId: this.runId,
          at: Date.now(),
          elapsedMs: performance.now() - this.startedAt,
        });
        break;
      case 'partial': {
        if (this.state !== 'listening' && this.state !== 'submitting') return;
        const submissionText = event.submissionText ?? event.text;
        if (submissionText !== this.latestTranscript) this.lastTranscriptChangeAt = performance.now();
        this.latestPartial = event.text;
        this.latestTranscript = submissionText;
        this.latestTranscriptSource = 'partial';
        this.resetStallCounters();
        if (this.state !== 'listening') return;
        if (!this.firstPartialSeen) {
          this.firstPartialSeen = true;
          this.logger.record({
            type: 'first_partial',
            runId: this.runId,
            at: Date.now(),
            elapsedMs: performance.now() - this.startedAt,
            text: event.text,
          });
        }
        this.publishDraft('partial');
        break;
      }
      case 'stable':
        if (this.state !== 'listening' && this.state !== 'submitting') return;
        if (event.text !== this.latestTranscript) this.lastTranscriptChangeAt = performance.now();
        this.latestStable = event.text;
        this.latestTranscript = event.text;
        this.latestTranscriptSource = 'stable';
        this.resetStallCounters();
        this.logger.record({
          type: 'stable_received',
          runId: this.runId,
          at: Date.now(),
          text: event.text,
        });
        if (this.state === 'listening') {
          this.publishDraft('stable');
        }
        this.pendingStableResolvers.splice(0).forEach((resolve) => resolve(event.text));
        break;
      case 'error':
        if (this.currentRunCancelled) break;
        if (this.state === 'submitting' || this.state === 'refining') {
          const text = normalizeSubmittedText(this.latestStable || this.latestPartial);
          if (text) {
            this.logger.record({
              type: 'asr_stop_error_ignored',
              runId: this.runId,
              at: Date.now(),
              message: event.message,
              textChars: text.length,
            });
            break;
          }
        }
        if (this.state === 'listening' && this.tryRecover('error')) break;
        this.fail(event.message);
        break;
      case 'disconnected':
        if (this.currentRunCancelled) break;
        if (this.state === 'listening' && this.tryRecover('disconnected')) break;
        if (this.state === 'listening') {
          this.fail(
            'Voice input connection was interrupted. Please try again.',
            'connection_interrupted',
          );
        }
        break;
    }
  }

  private tryRecover(trigger: 'error' | 'disconnected'): boolean {
    if (typeof this.asr.recover !== 'function') return false;
    if (this.sessionRotationInFlight) {
      this.rotationTransportLost = true;
      return true;
    }
    if (this.networkRecoveryInFlight) return true;
    if (performance.now() - this.lastNetworkRecoveryAt >= ASR_NETWORK_RECOVERY_WINDOW_MS) {
      this.networkRecoveryAttempts = 0;
    }
    if (this.networkRecoveryAttempts >= ASR_NETWORK_RECOVERY_MAX_ATTEMPTS) return false;
    this.attemptNetworkRecovery(
      trigger,
      this.audioMsSinceLastSignal,
      this.voicedAudioMsSinceLastSignal,
      performance.now() - this.lastAsrSignalAt,
    );
    return true;
  }

  private unwindFrozenSegments(rawText: string): FrozenRefinedSegment | undefined {
    let popped = false;
    while (this.frozenSegments.length > 0) {
      const top = this.frozenSegments[this.frozenSegments.length - 1];
      if (sliceUnrefinedDelta(top.rawEndPrefix, rawText) !== null) {
        break;
      }
      this.frozenSegments.pop();
      popped = true;
    }
    const top = this.frozenSegments.at(-1);
    if (popped) {
      this.liveRefinementPreview = top
        ? { basedOnText: top.rawEndPrefix, text: top.cumulativeRefined }
        : undefined;
    }
    return top;
  }

  private composeFrozenWithRawTail(
    frozen: FrozenRefinedSegment,
    fullRaw: string,
  ): string | undefined {
    const rawTail = sliceUnrefinedDelta(frozen.rawEndPrefix, fullRaw);
    if (rawTail === null) return undefined;
    if (!rawTail) return frozen.cumulativeRefined;
    const cleanTail = stripLeadingJoinPunctuation(rawTail, frozen.cumulativeRefined);
    return joinRefinedSegments(frozen.cumulativeRefined, cleanTail, rawTail);
  }

  private publishDraft(source: VoiceInputDraftSource): void {
    const text = this.latestTranscriptSource === 'partial' ? this.latestPartial : this.latestStable;
    let normalized = text.trim();
    if (!normalized) return;
    const rawText = normalizeSubmittedText(text);
    this.unwindFrozenSegments(rawText);
    const preview = this.liveRefinementPreview;
    const usedRefinementPreview = Boolean(preview && rawText.startsWith(preview.basedOnText));
    if (preview && usedRefinementPreview) {
      const rawTail = rawText.slice(preview.basedOnText.length).trim();
      normalized = rawTail
        ? joinRefinedSegments(
          preview.text,
          stripLeadingJoinPunctuation(rawTail, preview.text),
          rawTail,
        )
        : preview.text;
    }
    const reason: VoiceInputDraftReason = source === 'refinement'
      ? 'refinement_preview'
      : source === 'stable' ? 'asr_stable' : 'asr_partial';
    const segment: SpeechSegment = {
      id: `draft-${this.runId}`,
      source: 'mic',
      status: 'draft',
      text: normalized,
      ...(usedRefinementPreview || source === 'refinement' ? { basedOnText: rawText } : {}),
      updatedAt: Date.now(),
    };
    this.callbacks.onDraftChanged(normalized, segment, source);
    this.logger.record({
      type: 'draft_changed',
      runId: this.runId,
      at: Date.now(),
      text: normalized,
      reason,
      source,
    });
  }

  private waitForStable(timeoutMs: number): Promise<string | undefined> {
    if (this.latestTranscriptSource === 'stable' && this.latestTranscript) {
      return Promise.resolve(this.latestTranscript);
    }
    return new Promise((resolve) => {
      const resolver = (text: string | undefined): void => {
        clearTimeout(timer);
        this.pendingStableResolvers = this.pendingStableResolvers.filter((item) => item !== resolver);
        resolve(text);
      };
      const timer = setTimeout(() => {
        this.pendingStableResolvers = this.pendingStableResolvers.filter((item) => item !== resolver);
        resolve(undefined);
      }, timeoutMs);
      this.pendingStableResolvers.push(resolver);
    });
  }

  private startOptimisticRefinement(runId: string): PendingRefinement | undefined {
    if (!this.refiner) return undefined;
    const text = normalizeSubmittedText(this.latestTranscript);
    if (!text) return undefined;
    if (this.pauseRefinement?.text === text) return this.pauseRefinement;
    if (this.pauseRefinementEnabled && (this.pauseRefinement || this.latestTranscriptSource !== 'stable')) return undefined;
    if (!this.speculativeRefineLeavesFinalRequest('stop')) return undefined;
    if (text.length > this.maxRefineChunkChars) return undefined;
    return this.startDeltaRefinementRequest(runId, {
      fullRawText: text,
      deltaText: text,
      frozenPrefixRefined: '',
      segmentIds: [createVoiceInputId()],
    });
  }

  private maybeRefineDuringPause(): void {
    if (!this.pauseRefinementEnabled || !this.refiner || this.state !== 'listening') return;
    const now = performance.now();
    if (this.preparedStopRefinement || !this.latestTranscript) return;
    const quietMs = now - Math.max(this.lastSoundAt, this.lastTranscriptChangeAt);
    const prefetch = this.prefetchShortSentence && !this.lastPauseAttemptRaw && !this.pauseRefinement
      && this.latestTranscriptSource === 'stable' && this.latestTranscript.length < 40
      && endsWithSentenceBoundary(this.latestTranscript) && quietMs < 2_000;
    const remaining = (prefetch ? 1_000 : 2_000) - quietMs;
    if (remaining > 0) {
      if (this.pauseTimer === undefined && remaining <= ASR_STALL_CHECK_INTERVAL_MS) {
        this.pauseTimer = setTimeout(() => {
          this.pauseTimer = undefined;
          if (this.networkRecoveryInFlight || this.sessionRotationInFlight || !this.asrStarted) return;
          this.maybeRefineDuringPause();
        }, Math.ceil(remaining));
      }
      return;
    }
    if (this.pauseRefinement && !this.pauseRefinement.settled) return;
    const fullRaw = normalizeSubmittedText(this.latestTranscript);
    if (!fullRaw || fullRaw === this.lastPauseAttemptRaw) return;
    const frozen = this.unwindFrozenSegments(fullRaw);
    const comparisonBase = fullRaw.startsWith(this.lastPauseAttemptRaw)
      ? this.lastPauseAttemptRaw
      : (frozen?.rawEndPrefix ?? '');
    if (!hasAdditionalSentence(comparisonBase, fullRaw)) return;

    const rawDelta = sliceUnrefinedDelta(frozen?.rawEndPrefix ?? '', fullRaw);
    if (!rawDelta) return;
    const cleanDelta = frozen
      ? stripLeadingJoinPunctuation(rawDelta, frozen.cumulativeRefined)
      : rawDelta;
    if (!cleanDelta) return;

    let targetRawEnd = fullRaw;
    let targetDelta = cleanDelta;
    if (cleanDelta.length > this.maxRefineChunkChars) {
      const firstChunk = splitLongDeltaForRefinement(cleanDelta, this.maxRefineChunkChars)[0];
      if (!firstChunk) return;
      const frozenLen = frozen?.rawEndPrefix.length ?? 0;
      const chunkIdx = fullRaw.indexOf(firstChunk, frozenLen);
      if (chunkIdx < 0) return;
      targetDelta = firstChunk;
      targetRawEnd = fullRaw.slice(0, chunkIdx + firstChunk.length).trim();
      if (!targetRawEnd || targetRawEnd === this.lastPauseAttemptRaw) return;
    }

    if (!this.speculativeRefineLeavesFinalRequest('pause')) return;
    const runId = this.runId;
    const frozenPrefixRaw = frozen?.rawEndPrefix ?? '';
    const frozenPrefixRefined = frozen?.cumulativeRefined ?? '';
    const precedingRefinedText = frozenPrefixRefined
      ? extractRecentRefinedContext(frozenPrefixRefined)
      : undefined;
    this.lastPauseAttemptRaw = targetRawEnd;
    const request = this.startDeltaRefinementRequest(runId, {
      fullRawText: targetRawEnd,
      deltaText: targetDelta,
      frozenPrefixRefined,
      precedingRefinedText,
      segmentIds: [createVoiceInputId()],
    });
    this.pauseRefinement = request;
    if (prefetch) {
      void request.promise.then(({ error }) => {
        if (error && this.pauseRefinement === request) this.pauseRefinement = undefined;
      });
      return;
    }
    void request.promise.then(({ result }) => {
      if (runId !== this.runId || this.currentRunCancelled) return;
      if (this.pauseRefinement !== request) return;
      if (!result) return;
      if (normalizeSubmittedText(result.basedOnText) !== targetRawEnd) return;
      const currentRaw = normalizeSubmittedText(this.latestTranscript);
      if (!currentRaw.startsWith(targetRawEnd)) return;
      if ((this.frozenSegments.at(-1)?.rawEndPrefix ?? '') !== frozenPrefixRaw) return;

      if (result.accepted && result.refinedText) {
        const refinedDelta = frozenPrefixRefined && result.refinedText.startsWith(frozenPrefixRefined)
          ? result.refinedText.slice(frozenPrefixRefined.length).trim()
          : result.refinedText;
        this.frozenSegments.push({
          rawEndPrefix: targetRawEnd,
          rawDelta: targetDelta,
          refinedDelta,
          cumulativeRefined: result.refinedText,
        });
        if (this.state === 'listening') {
          this.liveRefinementPreview = { basedOnText: targetRawEnd, text: result.refinedText };
          this.publishDraft('refinement');
        }
      } else if (result.rejectionReason === 'no_change' && frozenPrefixRefined) {
        const cumulative = joinRefinedSegments(frozenPrefixRefined, targetDelta, targetDelta);
        this.frozenSegments.push({
          rawEndPrefix: targetRawEnd,
          rawDelta: targetDelta,
          refinedDelta: targetDelta,
          cumulativeRefined: cumulative,
        });
        if (this.state === 'listening') {
          this.liveRefinementPreview = { basedOnText: targetRawEnd, text: cumulative };
          this.publishDraft('refinement');
        }
      }
    });
  }

  private currentRefineBudget(): { limit: number; started: number } | undefined {
    const budget = this.refineRequestBudget?.();
    if (!budget) return undefined;
    if (budget.sessionKey !== this.refineBudgetSessionKey) {
      this.refineBudgetSessionKey = budget.sessionKey;
      this.refineRequestsStarted = 0;
      this.speculativeRefineSkipLogged = false;
    }
    return { limit: budget.limit, started: this.refineRequestsStarted };
  }

  private speculativeRefineLeavesFinalRequest(stage: 'pause' | 'stop'): boolean {
    const budget = this.currentRefineBudget();
    if (!budget || budget.started + 2 <= budget.limit) return true;
    if (!this.speculativeRefineSkipLogged) {
      this.speculativeRefineSkipLogged = true;
      this.logger.record({
        type: 'speculative_refine_skipped',
        runId: this.runId,
        at: Date.now(),
        stage,
        reason: 'final_request_reserved',
        requestLimit: budget.limit,
        requestsStarted: budget.started,
      });
    }
    return false;
  }

  private startDeltaRefinementRequest(
    runId: string,
    input: {
      fullRawText: string;
      deltaText: string;
      frozenPrefixRefined: string;
      precedingRefinedText?: string;
      segmentIds: string[];
    },
  ): PendingRefinement {
    if (!this.refiner) throw new Error('Dictation refiner is not configured.');
    this.currentRefineBudget();
    this.refineRequestsStarted += 1;
    const refineStartedAt = performance.now();
    this.logger.record({ type: 'refine_requested', runId, at: Date.now(), text: input.deltaText });

    const request: PendingRefinement = {
      text: input.fullRawText,
      deltaText: input.deltaText,
      frozenPrefixRefined: input.frozenPrefixRefined,
      segmentIds: input.segmentIds,
      startedAt: refineStartedAt,
      promise: Promise.resolve({}),
    };
    const refineInput: Parameters<DictationRefiner['refine']>[0] = {
      text: input.deltaText,
      runId,
      segmentIds: input.segmentIds,
      ...(input.precedingRefinedText ? { precedingRefinedText: input.precedingRefinedText } : {}),
      onPartial: (partial) => {
        const composedPreview = input.frozenPrefixRefined
          ? joinRefinedSegments(input.frozenPrefixRefined, partial, input.deltaText)
          : partial;
        if (composedPreview.trim() && composedPreview !== request.latestPreview) request.onProgress?.();
        request.latestPreview = composedPreview;
        request.onPreview?.(composedPreview);
      },
    };
    request.promise = this.refiner.refine(refineInput).then(
      (deltaResult) => {
        const composed = composeDeltaRefinementResult(
          deltaResult,
          input.fullRawText,
          input.deltaText,
          input.frozenPrefixRefined,
          input.segmentIds,
        );
        request.settled = true;
        request.result = composed;
        return { result: composed };
      },
      (error: unknown) => { request.settled = true; return { error }; },
    );
    return request;
  }

  private startFinalRefinementRequest(
    runId: string,
    input: {
      fullRawText: string;
      deltaText: string;
      frozenPrefixRefined: string;
      segmentIds: string[];
    },
  ): PendingRefinement {
    if (!this.refiner) throw new Error('Dictation refiner is not configured.');
    const rawChunks = splitLongDeltaForRefinement(input.deltaText, this.maxRefineChunkChars);
    const budget = this.currentRefineBudget();
    const maxAllowedChunks = budget
      ? Math.max(1, budget.limit - budget.started)
      : rawChunks.length;
    const chunks = rawChunks.slice(0, maxAllowedChunks);
    const unrefinedChunks = rawChunks.slice(maxAllowedChunks);
    if (rawChunks.length <= 1) {
      const singleDelta = chunks[0] ?? input.deltaText;
      const precedingRefinedText = input.frozenPrefixRefined
        ? extractRecentRefinedContext(input.frozenPrefixRefined)
        : undefined;
      return this.startDeltaRefinementRequest(runId, {
        fullRawText: input.fullRawText,
        deltaText: singleDelta,
        frozenPrefixRefined: input.frozenPrefixRefined,
        precedingRefinedText,
        segmentIds: input.segmentIds,
      });
    }

    const refineStartedAt = performance.now();
    const request: PendingRefinement = {
      text: input.fullRawText,
      deltaText: input.deltaText,
      frozenPrefixRefined: input.frozenPrefixRefined,
      segmentIds: input.segmentIds,
      startedAt: refineStartedAt,
      promise: Promise.resolve({}),
    };
    const refiner = this.refiner;
    request.promise = (async () => {
      let accumulated = input.frozenPrefixRefined;
      let anyAccepted = Boolean(input.frozenPrefixRefined);
      let firstError: unknown;
      for (const chunk of chunks) {
        if (runId !== this.runId || this.currentRunCancelled || this.state === 'error') {
          return { error: new Error('Refinement cancelled') };
        }
        this.currentRefineBudget();
        this.refineRequestsStarted += 1;
        this.logger.record({ type: 'refine_requested', runId, at: Date.now(), text: chunk });
        const preceding = accumulated ? extractRecentRefinedContext(accumulated) : undefined;
        try {
          const chunkResult = await refiner.refine({
            text: chunk,
            runId,
            segmentIds: input.segmentIds,
            ...(preceding ? { precedingRefinedText: preceding } : {}),
            onPartial: (partial) => {
              const composedPreview = accumulated
                ? joinRefinedSegments(accumulated, partial, chunk)
                : partial;
              if (composedPreview.trim() && composedPreview !== request.latestPreview) {
                request.onProgress?.();
              }
              request.latestPreview = composedPreview;
              request.onPreview?.(composedPreview);
            },
          });
          if (chunkResult.accepted && chunkResult.refinedText) {
            accumulated = accumulated
              ? joinRefinedSegments(accumulated, chunkResult.refinedText, chunk)
              : chunkResult.refinedText;
            anyAccepted = true;
          } else {
            accumulated = accumulated
              ? joinRefinedSegments(accumulated, chunk, chunk)
              : chunk;
          }
          request.onProgress?.();
        } catch (error) {
          firstError ??= error;
          accumulated = accumulated ? joinRefinedSegments(accumulated, chunk, chunk) : chunk;
        }
      }
      for (const chunk of unrefinedChunks) {
        accumulated = accumulated ? joinRefinedSegments(accumulated, chunk, chunk) : chunk;
      }
      if (!anyAccepted && firstError) {
        request.settled = true;
        return { error: firstError };
      }
      const changed = normalizeSubmittedText(accumulated) !== input.fullRawText;
      const finalResult: RefinementResult = changed
        ? {
          accepted: true,
          sourceSegmentIds: input.segmentIds,
          basedOnText: input.fullRawText,
          refinedText: accumulated,
          elapsedMs: performance.now() - refineStartedAt,
        }
        : {
          accepted: false,
          sourceSegmentIds: input.segmentIds,
          basedOnText: input.fullRawText,
          refinedText: accumulated,
          rejectionReason: 'no_change',
          elapsedMs: performance.now() - refineStartedAt,
        };
      request.settled = true;
      request.result = finalResult;
      return { result: finalResult };
    })();
    return request;
  }

  private async finishRefinement(
    runId: string,
    segment: SpeechSegment,
    range: EditableRange,
    request: PendingRefinement,
    deadlineMs?: number,
  ): Promise<void> {
    const pending = request.settled ? request.promise : this.waitForRefinement(request, deadlineMs);
    if (!request.settled && this.callbacks.onRefinementPreview) this.attachRefinementPreview(runId, segment, range, request);
    const { result, error } = await pending;
    if (runId !== this.runId) {
      this.discardRefinement(runId, request, 'stale_run');
      return;
    }
    if (this.currentRunCancelled) {
      this.discardRefinement(runId, request, 'cancelled');
      return;
    }
    if (this.state === 'error') {
      this.discardRefinement(runId, request, 'run_failed');
      return;
    }

    if (error) {
      this.logger.record({
        type: 'refine_rejected',
        runId,
        at: Date.now(),
        reason: error instanceof Error ? error.message : String(error),
        elapsedMs: performance.now() - request.startedAt,
      });
      if (!request.settled) this.callbacks.onRefinementOverdue?.(this.overdueRefinement(runId, request));
      this.setState('done');
      return;
    }

    if (!result?.accepted || !result.refinedText) {
      this.logger.record({
        type: 'refine_rejected',
        runId,
        at: Date.now(),
        reason: result?.rejectionReason ?? 'unknown',
        elapsedMs: result?.elapsedMs,
        basedOnText: result?.basedOnText,
        refinedText: result?.refinedText,
      });
      this.setState('done');
      return;
    }

    this.logger.record({
      type: 'refine_accepted',
      runId,
      at: Date.now(),
      basedOnText: result.basedOnText,
      refinedText: result.refinedText,
      elapsedMs: result.elapsedMs,
    });

    if (this.callbacks.isRangeUserTouched?.(range) ?? range.userTouched) {
      this.logger.record({ type: 'refine_skipped_user_touched', runId, at: Date.now(), rangeId: range.id });
      this.setState('done');
      return;
    }

    const applied = this.callbacks.applyRefinement?.(range, result.refinedText) ?? false;
    if (applied) {
      this.logger.record({
        type: 'refine_applied',
        runId,
        at: Date.now(),
        rangeId: range.id,
        refinedText: result.refinedText,
      });
    }
    this.setState('done');
  }

  private async overdueRefinement(runId: string, request: PendingRefinement): Promise<string | undefined> {
    const { result } = await request.promise;
    if (runId !== this.runId || this.currentRunCancelled || !result?.accepted || !result.refinedText) return undefined;
    this.logger.record({
      type: 'refine_accepted',
      runId,
      at: Date.now(),
      basedOnText: result.basedOnText,
      refinedText: result.refinedText,
      elapsedMs: result.elapsedMs,
    });
    return result.refinedText;
  }

  private async waitForRefinement(
    request: PendingRefinement,
    deadlineMs?: number,
  ): Promise<{ result?: RefinementResult; error?: unknown }> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let cancel!: () => void;
    const interrupted = new Promise<{ error?: unknown }>((resolve) => {
      cancel = () => resolve({});
      request.onProgress = () => {
        if (timeout !== undefined) clearTimeout(timeout);
        timeout = setTimeout(() => resolve({ error: new Error('Refinement stopped producing text') }), REFINEMENT_IDLE_TIMEOUT_MS);
      };
      request.onProgress();
      if (deadlineMs !== undefined && Number.isFinite(deadlineMs) && deadlineMs > 0) {
        deadlineTimer = setTimeout(() => resolve({ error: new Error('Refinement deadline exceeded') }), deadlineMs);
      }
    });
    this.cancelRefinementWait = cancel;
    try {
      return await Promise.race([request.promise, interrupted]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      request.onProgress = undefined;
      request.onPreview = undefined;
      if (this.cancelRefinementWait === cancel) this.cancelRefinementWait = undefined;
    }
  }

  private attachRefinementPreview(
    runId: string,
    segment: SpeechSegment,
    range: EditableRange,
    request: PendingRefinement,
  ): void {
    const emitPreview = (text: string): void => {
      const normalized = text.replace(/\r\n?/g, '\n').trim();
      if (!normalized || normalized === request.text) return;
      if (runId !== this.runId || this.currentRunCancelled || this.state === 'error') return;
      if (this.callbacks.isRangeUserTouched?.(range) ?? range.userTouched) return;
      this.callbacks.onRefinementPreview?.(normalized, {
        ...segment,
        status: 'draft',
        basedOnText: request.text,
        text: normalized,
        updatedAt: Date.now(),
      }, range);
    };
    request.onPreview = emitPreview;
    if (request.latestPreview) emitPreview(request.latestPreview);
  }

  private discardRefinement(
    runId: string,
    request: PendingRefinement | undefined,
    reason: 'final_text_changed' | 'stale_run' | 'cancelled' | 'no_submitted_text' | 'no_editable_range' | 'run_failed',
  ): void {
    if (!request) return;
    this.logger.record({
      type: 'refine_discarded',
      runId,
      at: Date.now(),
      reason,
      basedOnText: request.text,
    });
  }

  private setState(state: VoiceInputState, outcome?: VoiceInputTerminalOutcome): void {
    this.state = state;
    if (state === 'done' || state === 'error') {
      this.discardRefinement(this.runId, this.preparedStopRefinement, this.currentRunCancelled ? 'cancelled' : 'run_failed');
      this.preparedStopRefinement = undefined;
      this.cancelRefinementWait?.();
    }
    const terminalOutcome = outcome
      ?? (state === 'error' ? 'failed' : state === 'done' ? 'success' : undefined);
    this.callbacks.onStateChanged?.(state, terminalOutcome);
  }

  private fail(message: string, code?: VoiceInputErrorCode): void {
    if (this.state === 'error' || this.state === 'done') return;
    this.audioGate?.abort();
    if (this.runId) {
      this.logger.record({ type: 'error', runId: this.runId, at: Date.now(), message, code });
    }
    this.stopStallWatchdog();
    this.pendingStableResolvers.splice(0).forEach((resolve) => resolve(undefined));
    this.salvageTranscript();
    this.setState('error', 'failed');
    this.callbacks.onError?.(message, code, { transcriptKept: this.transcriptEmitted });
  }

  private salvageTranscript(): boolean {
    if (this.transcriptEmitted || this.submitCallbackThrew) return false;
    const text = normalizeSubmittedText(this.latestTranscript);
    if (!text) return false;
    const segment: SpeechSegment = {
      id: createVoiceInputId(),
      source: 'mic',
      status: 'submitted',
      text,
      updatedAt: Date.now(),
    };
    let accepted = false;
    try {
      accepted = Boolean(this.callbacks.onSubmitted(text, segment));
    } catch {
      accepted = false;
    }
    this.logger.record({
      type: 'transcript_salvaged',
      runId: this.runId,
      at: Date.now(),
      text,
      source: this.latestTranscriptSource,
      accepted,
    });
    if (!accepted) return false;
    this.transcriptEmitted = true;
    return true;
  }

  private resetStallCounters(): void {
    this.lastAsrSignalAt = performance.now();
    this.audioMsSinceLastSignal = 0;
    this.voicedAudioMsSinceLastSignal = 0;
    this.stallWarned = false;
    this.everSawAsrSignal = true;
  }

  private startStallWatchdog(): void {
    this.stopStallWatchdog();
    this.stallCheckTimer = setInterval(() => this.checkAsrStall(), ASR_STALL_CHECK_INTERVAL_MS);
  }

  private stopStallWatchdog(): void {
    if (this.pauseTimer !== undefined) clearTimeout(this.pauseTimer);
    this.pauseTimer = undefined;
    if (this.stallCheckTimer === undefined) return;
    clearInterval(this.stallCheckTimer);
    this.stallCheckTimer = undefined;
  }

  private checkAsrStall(): void {
    if (this.state !== 'listening') {
      this.stopStallWatchdog();
      return;
    }
    if (!this.asrStarted) return;
    if (this.networkRecoveryInFlight || this.sessionRotationInFlight) return;
    this.maybeRotateSession();
    if (this.sessionRotationInFlight) return;
    this.maybeRefineDuringPause();

    const wallMs = performance.now() - this.lastAsrSignalAt;
    const audioMs = this.audioMsSinceLastSignal;
    const voicedMs = this.voicedAudioMsSinceLastSignal;

    if (
      !this.stallWarned &&
      voicedMs >= ASR_STALL_WARN_AFTER_VOICED_MS &&
      wallMs >= ASR_STALL_WARN_AFTER_WALL_MS
    ) {
      this.stallWarned = true;
      this.logger.record({
        type: 'asr_stall_warning',
        runId: this.runId,
        at: Date.now(),
        audioMsSinceLastSignal: Math.round(audioMs),
        voicedAudioMsSinceLastSignal: Math.round(voicedMs),
        wallMsSinceLastSignal: Math.round(wallMs),
        everSawSignal: this.everSawAsrSignal,
      });
    }
  }

  private maybeRotateSession(): void {
    if (!this.sessionRotation || typeof this.asr.rotateSession !== 'function') return;
    if (this.state !== 'listening' || this.sessionRotationInFlight || this.networkRecoveryInFlight) return;
    const now = performance.now();
    if (now < this.nextRotationRetryAt) return;

    const dynamicMax = this.sessionRotation.getMaxSessionMs?.();
    const validMax = typeof dynamicMax === 'number' && Number.isFinite(dynamicMax) && dynamicMax > 30_000
      ? dynamicMax
      : undefined;
    const softAfterMs = this.sessionRotation.softRotateAfterMs
      ?? (validMax ? Math.max(10_000, validMax - 30_000) : DEFAULT_SOFT_ROTATE_AFTER_MS);
    const hardAfterMs = this.sessionRotation.hardRotateAfterMs
      ?? (validMax ? Math.max(15_000, validMax - 15_000) : DEFAULT_HARD_ROTATE_AFTER_MS);
    const pauseQuietMs = this.sessionRotation.pauseQuietMs ?? DEFAULT_ROTATE_PAUSE_QUIET_MS;

    const sessionElapsedMs = now - this.sessionStartedAt;
    if (sessionElapsedMs < softAfterMs) return;

    if (sessionElapsedMs >= hardAfterMs) {
      this.attemptSessionRotation('deadline', sessionElapsedMs);
      return;
    }

    const isQuietPause = now - this.lastSoundAt >= pauseQuietMs
      && now - this.lastTranscriptChangeAt >= pauseQuietMs;
    if (isQuietPause) {
      this.attemptSessionRotation('pause', sessionElapsedMs);
    }
  }

  private attemptSessionRotation(reason: 'pause' | 'deadline', sessionElapsedMs: number): void {
    const rotateSession = this.asr.rotateSession;
    if (typeof rotateSession !== 'function') return;
    const runId = this.runId;
    this.sessionRotationInFlight = true;
    this.rotationTransportLost = false;
    const rotationCount = this.sessionRotationCount + 1;
    const startedAt = performance.now();
    this.logger.record({
      type: 'asr_session_rotation_attempted',
      runId,
      at: Date.now(),
      reason,
      sessionElapsedMs: Math.round(sessionElapsedMs),
      rotationCount,
    });
    void rotateSession.call(this.asr)
      .then(() => {
        if (runId !== this.runId || this.currentRunCancelled || this.interrupting) return;
        this.rotationTransportLost = false;
        this.sessionRotationCount = rotationCount;
        this.sessionStartedAt = performance.now();
        this.nextRotationRetryAt = 0;
        this.lastAsrSignalAt = this.sessionStartedAt;
        this.audioMsSinceLastSignal = 0;
        this.voicedAudioMsSinceLastSignal = 0;
        this.stallWarned = false;
        this.logger.record({
          type: 'asr_session_rotation_succeeded',
          runId,
          at: Date.now(),
          elapsedMs: performance.now() - startedAt,
          rotationCount,
        });
      })
      .catch((error: unknown) => {
        if (runId !== this.runId || this.currentRunCancelled || this.interrupting) return;
        const message = error instanceof Error ? error.message : String(error);
        this.nextRotationRetryAt = performance.now() + ROTATION_RETRY_BACKOFF_MS;
        this.logger.record({
          type: 'asr_session_rotation_failed',
          runId,
          at: Date.now(),
          elapsedMs: performance.now() - startedAt,
          reason: message,
          rotationCount,
        });
      })
      .finally(() => {
        if (runId !== this.runId || this.currentRunCancelled || this.interrupting) return;
        this.sessionRotationInFlight = false;
        if (this.rotationTransportLost && this.state === 'listening') {
          this.rotationTransportLost = false;
          if (!this.tryRecover('disconnected')) {
            this.fail('Voice input connection was interrupted. Please try again.', 'connection_interrupted');
          }
        }
      });
  }

  private attemptNetworkRecovery(
    trigger: 'error' | 'disconnected',
    audioMs: number,
    voicedMs: number,
    wallMs: number,
  ): void {
    if (!this.asr.recover) return;
    const runId = this.runId;
    this.networkRecoveryInFlight = true;
    this.networkRecoveryAttempts += 1;
    const startedAt = performance.now();
    this.lastNetworkRecoveryAt = startedAt;
    this.logger.record({
      type: 'asr_recovery_attempted',
      runId,
      at: Date.now(),
      trigger,
      attempt: this.asr.retryCount === undefined ? this.networkRecoveryAttempts : this.asr.retryCount + 1,
      audioMsSinceLastSignal: Math.round(audioMs),
      voicedAudioMsSinceLastSignal: Math.round(voicedMs),
      wallMsSinceLastSignal: Math.round(wallMs),
      everSawSignal: this.everSawAsrSignal,
    });
    void this.asr
      .recover()
      .then(() => {
        if (runId !== this.runId || this.currentRunCancelled || this.interrupting) return;
        this.sessionStartedAt = performance.now();
        this.lastAsrSignalAt = this.sessionStartedAt;
        this.audioMsSinceLastSignal = 0;
        this.voicedAudioMsSinceLastSignal = 0;
        this.stallWarned = false;
        this.logger.record({
          type: 'asr_recovery_succeeded',
          runId,
          at: Date.now(),
          elapsedMs: performance.now() - startedAt,
        });
      })
      .catch((error: unknown) => {
        if (runId !== this.runId || this.currentRunCancelled || this.interrupting) return;
        const reason = error instanceof Error ? error.message : String(error);
        this.logger.record({
          type: 'asr_recovery_failed',
          runId,
          at: Date.now(),
          elapsedMs: performance.now() - startedAt,
          reason,
        });
        this.stopStallWatchdog();
        const message = this.recoveryErrorMessage?.(error);
        this.fail(
          message ?? 'Voice input stopped receiving recognition. Please try again.',
          message === undefined ? 'recognition_stalled' : undefined,
        );
      })
      .finally(() => {
        if (runId !== this.runId || this.currentRunCancelled || this.interrupting) return;
        this.networkRecoveryInFlight = false;
      });
  }
}

function composeDeltaRefinementResult(
  deltaResult: RefinementResult,
  fullRawText: string,
  deltaText: string,
  frozenPrefixRefined: string,
  segmentIds: string[],
): RefinementResult {
  if (!frozenPrefixRefined) {
    return deltaResult;
  }
  if (deltaResult.accepted && deltaResult.refinedText) {
    return {
      accepted: true,
      sourceSegmentIds: segmentIds,
      basedOnText: fullRawText,
      refinedText: joinRefinedSegments(frozenPrefixRefined, deltaResult.refinedText, deltaText),
      elapsedMs: deltaResult.elapsedMs,
    };
  }
  if (deltaResult.rejectionReason === 'no_change') {
    const combined = joinRefinedSegments(frozenPrefixRefined, deltaText, deltaText);
    if (normalizeSubmittedText(combined) !== fullRawText) {
      return {
        accepted: true,
        sourceSegmentIds: segmentIds,
        basedOnText: fullRawText,
        refinedText: combined,
        elapsedMs: deltaResult.elapsedMs,
      };
    }
  }
  return {
    ...deltaResult,
    sourceSegmentIds: segmentIds,
    basedOnText: fullRawText,
  };
}

function normalizeSubmittedText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function createVoiceInputId(): string {
  const cryptoLike = (globalThis as { crypto?: CryptoWithUuid }).crypto;
  if (typeof cryptoLike?.randomUUID === 'function') {
    return cryptoLike.randomUUID();
  }
  return `voice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}
