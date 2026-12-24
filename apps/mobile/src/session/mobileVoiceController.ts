import {
  BufferedAsrProvider,
  DictationRefiner,
  HybridAsrProvider,
  RecordingSoundDetector,
  FailedVoiceAudioAccumulator,
  buildAsrRecognitionHints,
  hasAsrRecognitionHints,
  shouldRetainFailedVoiceAudio,
  sliceRetainedAudioForReplay,
  VoiceInputController,
  VoiceTimelineLogger,
  type AsrProvider,
  type AsrRecognitionHints,
  type AudioGate,
  type AudioTrace,
  type DictationRefinementContext,
  type EditableRange,
  type HybridAsrStatus,
  type RefineRequestBudget,
  type RefinementResult,
  type RetainedFailedVoiceAudio,
  type VoiceInputErrorCode,
  type VoiceInputDraftSource,
  type VoiceInputState,
  type VoiceInputStopOptions,
  type VoiceTimelineEvent,
} from '@cindy/voice-input-core';
import { i18n } from '@/i18n';
import { mobileDebugEnabled } from '@/debug/mobileDebugLog';
import { recordMobileHealth } from '@/debug/structuredDiagnosticEvents';
import type { StoredMobileVoiceCredential } from '@/session/mobileVoiceCredentialStore';
import { redactMobileVoiceCredentialText } from '@/session/mobileVoiceCredentialRedaction';
import { createMobileAsrProvider } from '@/session/mobileRealtimeAsrProvider';
import {
  CINDY_MANAGED_REFINER_PROVIDER,
  type MobileCindyVoiceAsrConnection,
} from '@/session/mobileCindyVoiceSession';
import {
  appendVoiceTranscriptDraftWithRange,
  insertVoiceTranscriptDraftWithRange,
  type MobileVoiceSelection,
  buildMobileVoiceRefinementContext,
  makeMobileRefinerPromptCacheKey,
  MobileLiteLlmTextModelClient,
  mobileVoiceErrorCodeMessage,
  isMobileVoiceRateLimited,
  mobileVoiceRateLimitMessage,
  mobileVoiceTranscriptKeptError,
  type MobileVoiceDraftInsertion,
} from '@/session/mobileVoiceInput';
import { startMobileRealtimeAudio, type MobileRealtimeAudioChunk } from '@/session/mobileRealtimeAudio';
import { MobileVoiceAudioLevels } from '@/session/mobileVoiceAudioLevels';
import { MobilePendingAudioGate } from '@/session/mobilePendingAudioGate';
import { readCachedMobileVoiceDictionary } from '@/session/mobileVoiceDictionaryCache';
import {
  classifyMobileVoiceFailure,
  createMobileVoiceTimelineRecorder,
  logMobileVoice,
  shortRunId,
  tryMobileVoiceDiagnostics,
} from '@/session/mobileVoiceDiagnostics';

type StartRealtimeAudio = (options: {
  sampleRate: number;
  onChunk: (chunk: MobileRealtimeAudioChunk) => boolean | void;
  onError?: (error: Error) => void;
  onCaptureInput?: (info: { inputPortTypes: string[] }) => void;
  signal?: AbortSignal;
}) => Promise<(stoppedAt?: number) => Promise<void>>;

type MobileDictationRefiner = {
  refine(input: {
    text: string;
    runId: string;
    segmentIds: string[];
    onPartial?: (text: string) => void;
  }): Promise<RefinementResult>;
};

export type MobileVoiceStopOptions = VoiceInputStopOptions & {
  cloudFlushBudgetMs?: number;
};

export type MobileVoiceControllerSession = {
  start(): Promise<void>;
  stop(options?: MobileVoiceStopOptions): Promise<string>;
  cancel(): Promise<void>;
  currentDraft(): string;
};

type MobileVoiceControllerOptions = {
  credential: StoredMobileVoiceCredential;
  initialDraft: string;
  initialSelection?: MobileVoiceSelection;
  refinementContext?: DictationRefinementContext;
  localVoiceInputHistory?: MobileVoiceInputHistorySource;
  asr?: AsrProvider;
  onDeviceAsr?: AsrProvider | null;
  cloudFlushBudgetMs?: number;
  refiner?: MobileDictationRefiner | null;
  connectionProvider?: (provider: string) => Promise<MobileCindyVoiceAsrConnection>;
  refinerTargetProvider?: (provider: string, options?: { refreshAccessToken?: boolean }) => Promise<{
    url: string;
    authorization: string;
  }>;
  refineRequestBudget?: () => RefineRequestBudget | undefined;
  maxSessionMs?: () => number | undefined;
  warmRefiner?: (input: {
    system: string;
    user: unknown;
    promptCacheKey: string;
  }) => Promise<void>;
  startAudio?: StartRealtimeAudio;
  readCurrentDraft?: () => string;
  onDraftChanged: (draft: string, selection?: MobileVoiceSelection, replacement?: MobileVoiceDraftInsertion) => void;
  onLiveTranscript?: (input: { settled: string; pending: string; source: 'local' | 'cloud' }) => void;
  onAudioLevel?: (level: number) => void;
  onHybridStatusChanged?: (status: HybridAsrStatus) => void;
  onCloudTranscriptObserved?: (text: string) => void;
  onStateChanged?: (state: VoiceInputState) => void;
  onError?: (message: string) => void;
  onRetainedFailedAudio?: (audio: RetainedFailedVoiceAudio) => void;
  onRefinementOverdue?: (refinedText: Promise<string | undefined>) => void;
  onReadyForStartCue?: () => void;
  onReadyForEndCue?: () => void;
  recordHistory?: (text: string) => string | null | void | Promise<string | null | void>;
  updateHistoryEntry?: (entryId: string, text: string) => void | Promise<void>;
  onRefinementApplied?: (input: {
    draft: string;
    rawTranscriptText: string;
    refinedText: string;
    start: number;
    end: number;
  }) => void;
  onTimelineEvent?: (event: VoiceTimelineEvent) => void;
  audioGate?: AudioGate | Promise<AudioGate | undefined>;
  requestedAt?: number;
  getAppState?: () => string | null | undefined;
  isReplay?: boolean;
};

type MobileVoiceInputHistorySource = readonly string[] | (() => readonly string[] | undefined);

const PARTIAL_DRAFT_PUBLISH_INTERVAL_MS = 80;
const START_CUE_DURATION_MS = 110;
const START_CUE_ECHO_TAIL_MS = 280;
const LEADING_ZERO_SCAN_LIMIT_MS = 2_000;
const MAX_DIAGNOSTIC_SAMPLE_RATE = 192_000;

export function createMobileVoiceControllerSession(
  options: MobileVoiceControllerOptions,
): MobileVoiceControllerSession {
  const enableStartCue = options.credential.settings?.playInteractionSound === true;
  const startAudio = options.startAudio ?? ((input) => startMobileRealtimeAudio({
    ...input,
    ...(enableStartCue ? { enableStartCue } : {}),
  }));
  const recognitionHints = buildMobileAsrRecognitionHints(
    options.credential.hostDeviceId,
    options.localVoiceInputHistory,
  );
  const cloudAsr = options.asr ?? createMobileAsrProvider(options.credential, {
    connectionProvider: options.connectionProvider,
    recognitionHints,
  });
  const onDeviceAsr = options.onDeviceAsr ?? null;
  let startedSuccessfully = false;
  let managedRefinerWarmed = false;
  const hybridAsr = onDeviceAsr
    ? new HybridAsrProvider({
      cloud: cloudAsr,
      local: onDeviceAsr,
      cloudFlushBudgetMs: options.cloudFlushBudgetMs,
      onStatusChanged: (status) => {
        options.onHybridStatusChanged?.(status);
        if (status.cloudReady && !status.cloudFailed) {
          maybeWarmManagedRefinerPromptCache();
        }
      },
      onCloudTranscriptObserved: options.onCloudTranscriptObserved,
    })
    : null;
  const asr: AsrProvider = hybridAsr ?? new BufferedAsrProvider(cloudAsr);
  const refiner = options.refiner === undefined
    ? createMobileRefiner(options.credential, {
      refinementContext: options.refinementContext,
      localVoiceInputHistory: options.localVoiceInputHistory,
      refinerTargetProvider: options.refinerTargetProvider,
      shouldAbortRefinement: () => Boolean(hybridAsr?.getStatus().cloudFailed),
    })
    : options.refiner ?? undefined;
  const maybeWarmManagedRefinerPromptCache = (): void => {
    if (managedRefinerWarmed || !startedSuccessfully || !voiceInsertion) return;
    if (currentRunPhase() !== 'running') return;
    if (hybridAsr) {
      const status = hybridAsr.getStatus();
      if (!status.cloudReady || status.cloudFailed) return;
    }
    if (!options.warmRefiner || !(refiner instanceof DictationRefiner)) return;
    managedRefinerWarmed = true;
    try {
      const request = refiner.buildWarmupRequest();
      const promptCacheKey = makeMobileRefinerPromptCacheKey({
        model: CINDY_MANAGED_REFINER_PROVIDER,
        schemaName: 'dictation_refinement',
        promptVersion: request.promptVersion,
        system: request.system,
        scope: mobileRefinerPromptCacheScope(options.credential),
      });
      void options.warmRefiner({
        system: request.system,
        user: { schemaName: 'dictation_refinement', input: request.user },
        promptCacheKey,
      }).then(() => {
        logMobileVoice('debug', 'refiner prompt cache warmed');
      }, (error) => {
        logMobileVoice('warn', 'refiner warmup failed (non-fatal)', { reason: classifyMobileVoiceFailure(error) });
      });
    } catch (error) {
      logMobileVoice('warn', 'refiner warmup skipped', { reason: classifyMobileVoiceFailure(error) });
    }
  };
  const baseDraft = options.initialDraft;
  let latestDraft = baseDraft;
  let lastPublishedDraft = baseDraft;
  let pendingDraftToPublish: string | null = null;
  let draftPublishThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  let stopAudio: ((stoppedAt?: number) => Promise<void>) | null = null;
  let audioOpening: Promise<void> | null = null;
  let audioStopping: Promise<void> | null = null;
  let captureAbort: AbortController | null = null;
  let captureStopRequestedAt: number | undefined;
  let state: VoiceInputState = 'idle';
  let controllerError: Error | null = null;
  let runPhase: 'idle' | 'running' | 'stopping' | 'cancelled' | 'failed' = 'idle';
  const currentRunPhase = (): typeof runPhase => runPhase;
  const captureTornDown = (): boolean => runPhase === 'stopping' || runPhase === 'cancelled' || runPhase === 'failed';
  let captureLive = false;
  let captureLiveSampleAt = 0;
  let leadingZeroPcmMs = 0;
  let leadingZeroPending = false;
  let listeningPendingCaptureLive = false;
  let soundDetected = false;
  const soundDetector = new RecordingSoundDetector();
  let audioLevels = new MobileVoiceAudioLevels();
  const failedAudioAccumulator = new FailedVoiceAudioAccumulator({
    sampleRate: options.credential.asr.pcmSampleRate ?? 16_000,
  });
  let failedAudioRetainedEmitted = false;
  let speechLost = false;
  let failureReported = false;
  let interruptedStop = false;
  let captureInputPort: MobileVoiceInputSource | undefined;
  let recoveryAttempts = 0;
  const reportFailure = (phase: 'microphone' | 'asr' | 'recognition', action: string): void => {
    if (failureReported || currentRunPhase() === 'cancelled' || interruptedStop) return;
    if (action === 'permission' || action === 'cancelled') return;
    failureReported = true;
    const levels = audioLevels.summary();
    const appState = options.getAppState?.();
    recordMobileHealth({
      code: speechLost || action === 'empty_transcript' ? 'MOBILE_VOICE_RESULT_LOST' : 'MOBILE_VOICE_INPUT_FAILED',
      action,
      phase,
      durationMs: Date.now() - runStartedAt,
      capturedAudioMs: levels.capturedAudioMs,
      voicedMs: controller.totalVoicedMs,
      kind: classifyAudioLoudness(levels),
      ...(captureInputPort ? { source: captureInputPort } : {}),
      engine: classifyAsrEngine(activeAsrProviderName(cloudAsr, options.credential.asr.provider)),
      transport: classifyAsrTransport(hybridAsr, options.isReplay === true),
      retryCount: recoveryAttempts,
      ...(appState ? { appState } : {}),
    });
  };
  const emitRetainedFailedAudioIfEligible = (flags?: { captureFailed?: boolean; cancelled?: boolean }): void => {
    if (failedAudioRetainedEmitted) return;
    const eligible = shouldRetainFailedVoiceAudio({
      hasSound: (soundDetected || soundDetector.hasSound) && failedAudioAccumulator.hasSound,
      transcriptLanded: Boolean(voiceInsertion),
      cancelled: Boolean(flags?.cancelled || currentRunPhase() === 'cancelled' || interruptedStop),
      captureFailed: Boolean(flags?.captureFailed || audioFailureError),
    });
    speechLost ||= eligible;
    const snapshot = eligible
      ? failedAudioAccumulator.snapshot(controller.id || `mobile-voice-${Date.now()}`)
      : null;
    failedAudioAccumulator.clear();
    if (!snapshot) return;
    failedAudioRetainedEmitted = true;
    options.onRetainedFailedAudio?.(snapshot);
  };
  let runStartedAt = Date.now();
  const runTag = (): string => shortRunId(controller.id);
  const recordTimeline = createMobileVoiceTimelineRecorder({ provider: options.credential.asr.provider });
  let asrStartPromise: Promise<void> | null = null;
  let asrStartError: unknown = null;
  let asrReady = false;
  let audioFailureError: Error | null = null;
  let voiceInsertion: MobileVoiceDraftInsertion | null = null;
  let voiceInsertionReplacementRange: { start: number; end: number } | null = null;
  let publishedVoiceInsertion: MobileVoiceDraftInsertion | null = null;
  let voiceInsertionSegmentIds: string[] = [];
  let voiceInsertionTouched = false;
  let historyEntryId: string | null = null;
  let historyEntryPromise: Promise<string | null | void> | null = null;
  let pendingHistoryUpdateText: string | null = null;
  let submittedTextForLearning: string | null = null;
  let pendingPreRefinedSubmission: {
    draft: string;
    rawTranscriptText: string;
    refinedText: string;
    start: number;
    end: number;
  } | null = null;
  let lastStableLiveText = '';
  let lastAudioLevelAt = 0;
  const doneWaiters: Array<() => void> = [];

  const readCurrentDraft = (): string => {
    const visibleDraft = options.readCurrentDraft?.() ?? latestDraft;
    if (
      options.readCurrentDraft && pendingDraftToPublish !== null
      && visibleDraft !== lastPublishedDraft
      && voiceInsertion && publishedVoiceInsertion
      && isInsertionIntact(visibleDraft, publishedVoiceInsertion)
    ) {
      return replaceInsertionText(visibleDraft, publishedVoiceInsertion, voiceInsertion.text);
    }
    if (
      visibleDraft === lastPublishedDraft
      && (pendingDraftToPublish !== null || draftPublishThrottleTimer !== null)
    ) {
      return latestDraft;
    }
    return visibleDraft;
  };

  const publishDraftNow = (draft: string): void => {
    pendingDraftToPublish = null;
    if (lastPublishedDraft === draft && (!voiceInsertion || publishedVoiceInsertion)) return;
    const replacement = voiceInsertion
      ? publishedVoiceInsertion
        ? { ...publishedVoiceInsertion, text: voiceInsertion.text }
        : voiceInsertionReplacementRange
          ? { ...voiceInsertionReplacementRange, text: voiceInsertion.text }
          : undefined
      : undefined;
    lastPublishedDraft = draft;
    publishedVoiceInsertion = voiceInsertion ? { ...voiceInsertion } : null;
    options.onDraftChanged(draft, voiceInsertion
      ? { start: voiceInsertion.end, end: voiceInsertion.end }
      : undefined, replacement);
  };

  const publishPendingDraftNow = (): void => {
    const pending = pendingDraftToPublish;
    if (pending === null) return;
    const currentDraft = readCurrentDraft();
    if (voiceInsertion && !isInsertionIntact(currentDraft, voiceInsertion)) {
      voiceInsertionTouched = true;
      pendingDraftToPublish = null;
      return;
    }
    latestDraft = currentDraft;
    publishDraftNow(currentDraft);
  };

  const cancelPendingDraftPublish = (): void => {
    if (draftPublishThrottleTimer) {
      clearTimeout(draftPublishThrottleTimer);
      draftPublishThrottleTimer = null;
    }
    pendingDraftToPublish = null;
  };

  const notifyReadyForStartCue = (): void => {
    tryMobileVoiceDiagnostics(() => logMobileVoice('debug', 'capture start cue ready', {
      runId: runTag(), elapsedMs: Date.now() - runStartedAt, captureLive,
    }));
    try {
      options.onReadyForStartCue?.();
    } catch {
    }
  };

  const notifyReadyForEndCue = (): void => {
    try {
      options.onReadyForEndCue?.();
    } catch {
    }
  };

  const markCaptureLive = (trace: AudioTrace, timestampSource?: 'hardware' | 'delivery'): void => {
    if (captureLive) return;
    captureLive = true;
    captureLiveSampleAt = trace.capturedAt;
    tryMobileVoiceDiagnostics(() => logMobileVoice('debug', 'capture live', {
      runId: runTag(), elapsedMs: Date.now() - runStartedAt,
      timestampSource: timestampSource ?? 'delivery',
      ...(timestampSource === 'hardware' ? {
        firstSampleAfterRequestMs: trace.capturedAt - runStartedAt,
        deliveryDelayMs: Date.now() - trace.capturedAt,
      } : {}),
    }));
    if (listeningPendingCaptureLive && state === 'listening') {
      listeningPendingCaptureLive = false;
      options.onStateChanged?.('listening');
    }
  };

  const finishLeadingZeroScan = (scanCapped: boolean): void => {
    leadingZeroPending = false;
    tryMobileVoiceDiagnostics(() => logMobileVoice('debug', 'capture leading digital silence', {
      runId: runTag(), leadingZeroPcmMs, scanCapped,
    }));
  };

  const observeLeadingZeroPcm = (chunk: MobileRealtimeAudioChunk): void => {
    const sampleRate = chunk.trace.sampleRate ?? options.credential.asr.pcmSampleRate ?? 16_000;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0 || sampleRate > MAX_DIAGNOSTIC_SAMPLE_RATE) {
      leadingZeroPending = false;
      return;
    }
    const remainingSamples = Math.round((LEADING_ZERO_SCAN_LIMIT_MS - leadingZeroPcmMs) * sampleRate / 1000);
    const limit = Math.min(Math.floor(chunk.pcm16.byteLength / Int16Array.BYTES_PER_ELEMENT), remainingSamples);
    const samples = new Int16Array(chunk.pcm16, 0, limit);
    let zeroSamples = 0;
    while (zeroSamples < limit && samples[zeroSamples] === 0) zeroSamples++;
    leadingZeroPcmMs += zeroSamples * 1000 / sampleRate;
    if (zeroSamples === remainingSamples) {
      leadingZeroPcmMs = LEADING_ZERO_SCAN_LIMIT_MS;
      finishLeadingZeroScan(true);
    } else if (zeroSamples < limit) {
      finishLeadingZeroScan(false);
    }
  };

  const publishDraftChange = (draft: string, mode: 'deferred' | 'immediate'): void => {
    if (mode === 'immediate') {
      cancelPendingDraftPublish();
      publishDraftNow(draft);
      return;
    }
    if (!draftPublishThrottleTimer) {
      publishDraftNow(draft);
      draftPublishThrottleTimer = setTimeout(() => {
        draftPublishThrottleTimer = null;
        publishPendingDraftNow();
      }, PARTIAL_DRAFT_PUBLISH_INTERVAL_MS);
      return;
    }
    pendingDraftToPublish = draft;
  };

  const publishText = (
    text: string,
    segmentIds: string[],
    mode: 'deferred' | 'immediate',
  ): EditableRange | undefined => {
    const normalized = text.trim();
    if (!normalized) return undefined;

    const currentDraft = readCurrentDraft();
    latestDraft = currentDraft;

    if (voiceInsertion) {
      if (!isInsertionIntact(currentDraft, voiceInsertion)) {
        voiceInsertionTouched = true;
        return undefined;
      }
      const nextDraft = replaceInsertionText(currentDraft, voiceInsertion, normalized);
      voiceInsertion = {
        start: voiceInsertion.start,
        end: voiceInsertion.start + normalized.length,
        text: normalized,
      };
      voiceInsertionSegmentIds = segmentIds;
      latestDraft = nextDraft;
      publishDraftChange(nextDraft, mode);
      return buildEditableRange(voiceInsertion, segmentIds, voiceInsertionTouched);
    }

    const result = options.initialSelection && currentDraft === baseDraft
      ? insertVoiceTranscriptDraftWithRange(currentDraft, normalized, options.initialSelection)
      : appendVoiceTranscriptDraftWithRange(currentDraft, normalized);
    if (!result.insertion) return undefined;
    voiceInsertion = result.insertion;
    voiceInsertionReplacementRange = options.initialSelection && currentDraft === baseDraft
      ? 'atomRange' in options.initialSelection
        ? null
        : { start: options.initialSelection.start, end: options.initialSelection.end }
      : { start: result.insertion.start, end: result.insertion.start };
    voiceInsertionSegmentIds = segmentIds;
    latestDraft = result.draft;
    publishDraftChange(latestDraft, mode);
    return buildEditableRange(result.insertion, segmentIds, false);
  };

  const selectedAudioGate = options.audioGate instanceof Promise
    ? new MobilePendingAudioGate(options.audioGate, (error) => {
      void handleAudioFailure(error instanceof Error ? error : new Error(String(error)));
    })
    : options.audioGate;
  const recordingGate: AudioGate | undefined = selectedAudioGate && {
    begin(emit) {
      selectedAudioGate.begin((chunk, trace) => {
        failedAudioAccumulator.append(chunk);
        emit(chunk, trace);
      });
    },
    push: (chunk, trace) => selectedAudioGate.push(chunk, trace),
    finish: () => selectedAudioGate.finish(),
    abort: () => selectedAudioGate.abort(),
  };
  const controller = new VoiceInputController({
    asr,
    refiner,
    pauseRefinementEnabled: true,
    refineRequestBudget: options.refineRequestBudget,
    sessionRotation: options.maxSessionMs ? { getMaxSessionMs: options.maxSessionMs } : undefined,
    retryEmptyTranscript: true,
    recoveryErrorMessage: mobileVoiceRateLimitMessage,
    audioGate: recordingGate,
    logger: new VoiceTimelineLogger((event) => {
      if (event.type === 'asr_recovery_attempted') recoveryAttempts += 1;
      recordTimeline(event);
      options.onTimelineEvent?.(event);
    }),
    callbacks: {
      onStateChanged(nextState) {
        if (runPhase === 'failed' && nextState === 'done') {
          doneWaiters.splice(0).forEach((resolve) => resolve());
          return;
        }
        state = nextState;
        if (nextState === 'listening' && !captureLive) {
          listeningPendingCaptureLive = true;
          return;
        }
        options.onStateChanged?.(nextState);
        if (nextState === 'done' && pendingPreRefinedSubmission) {
          const pending = pendingPreRefinedSubmission;
          pendingPreRefinedSubmission = null;
          options.onRefinementApplied?.(pending);
        }
        if (nextState === 'done' || nextState === 'error') {
          doneWaiters.splice(0).forEach((resolve) => resolve());
        }
      },
      onDraftChanged(text, segment, source: VoiceInputDraftSource) {
        publishText(text, [segment.id], source === 'partial' ? 'deferred' : 'immediate');
        maybeWarmManagedRefinerPromptCache();
        const trimmed = text.trim();
        const status = hybridAsr?.getStatus();
        const activeSource = status ? status.activeSource : 'cloud';
        const provisionalLocal = Boolean(status && activeSource === 'local' && !status.cloudFailed);
        if (source !== 'partial' && !provisionalLocal) {
          lastStableLiveText = trimmed;
          options.onLiveTranscript?.({ settled: trimmed, pending: '', source: activeSource });
        } else if (!provisionalLocal && lastStableLiveText && trimmed.startsWith(lastStableLiveText)) {
          options.onLiveTranscript?.({
            settled: lastStableLiveText,
            pending: trimmed.slice(lastStableLiveText.length),
            source: activeSource,
          });
        } else {
          options.onLiveTranscript?.({ settled: '', pending: trimmed, source: activeSource });
        }
      },
      onSubmitted(text, segment) {
        const range = publishText(text, [segment.id], 'immediate');
        const activeSource = hybridAsr ? hybridAsr.getStatus().activeSource : 'cloud';
        lastStableLiveText = text.trim();
        options.onLiveTranscript?.({ settled: lastStableLiveText, pending: '', source: activeSource });
        if (!hybridAsr && text.trim()) {
          options.onCloudTranscriptObserved?.(text);
        }
        if (range) {
          failedAudioAccumulator.clear();
          submittedTextForLearning = segment.basedOnText ?? text;
          pendingPreRefinedSubmission = (
            voiceInsertion
            && segment.basedOnText
            && segment.basedOnText.trim() !== text.trim()
          )
            ? {
              draft: latestDraft,
              rawTranscriptText: segment.basedOnText,
              refinedText: text,
              start: voiceInsertion.start,
              end: voiceInsertion.end,
            }
            : null;
          recordSubmittedHistory(text);
        }
        return range;
      },
      applyRefinement(range, refinedText) {
        pendingPreRefinedSubmission = null;
        const applied = publishText(refinedText, range.segmentIds, 'immediate') !== undefined;
        if (applied) {
          options.onLiveTranscript?.({
            settled: refinedText.trim(),
            pending: '',
            source: hybridAsr ? hybridAsr.getStatus().activeSource : 'cloud',
          });
          updateSubmittedHistory(refinedText);
          if (voiceInsertion && submittedTextForLearning) {
            options.onRefinementApplied?.({
              draft: latestDraft,
              rawTranscriptText: submittedTextForLearning,
              refinedText,
              start: voiceInsertion.start,
              end: voiceInsertion.end,
            });
          }
        }
        return applied;
      },
      onRefinementOverdue: options.onRefinementOverdue,
      isRangeUserTouched(range) {
        if (range.userTouched || voiceInsertionTouched) return true;
        if (!voiceInsertion) return false;
        const sameRange = range.startOffset === voiceInsertion.start
          && range.segmentIds.every((id, index) => voiceInsertionSegmentIds[index] === id);
        return sameRange && !isInsertionIntact(readCurrentDraft(), voiceInsertion);
      },
      onError(message, code: VoiceInputErrorCode | undefined, details) {
        const cause = code
          ? mobileVoiceErrorCodeMessage(code)
          : redactMobileVoiceCredentialText(message, options.credential);
        const localizedMessage = details?.transcriptKept
          ? mobileVoiceTranscriptKeptError(cause)
          : cause;
        controllerError = new Error(localizedMessage);
        emitRetainedFailedAudioIfEligible();
        if (code || asrReady) reportFailure('recognition', code ?? classifyMobileVoiceFailure(message));
        if (!interruptedStop) options.onError?.(localizedMessage);
      },
    },
  });

  return {
    async start() {
      submittedTextForLearning = null;
      pendingPreRefinedSubmission = null;
      lastStableLiveText = '';
      lastAudioLevelAt = 0;
      captureLive = false;
      leadingZeroPcmMs = 0;
      leadingZeroPending = process.env.EXPO_OS === 'ios' && (__DEV__ || mobileDebugEnabled());
      listeningPendingCaptureLive = false;
      soundDetected = false;
      soundDetector.reset();
      audioLevels = new MobileVoiceAudioLevels();
      failedAudioAccumulator.clear();
      failedAudioRetainedEmitted = false;
      speechLost = false;
      failureReported = false;
      interruptedStop = false;
      captureInputPort = undefined;
      recoveryAttempts = 0;
      audioStopping = null;
      captureStopRequestedAt = undefined;
      runStartedAt = options.requestedAt ?? Date.now();
      runPhase = 'running';
      captureAbort?.abort();
      captureAbort = new AbortController();
      const startSignal = captureAbort.signal;
      asrStartError = null;
      asrReady = false;
      audioFailureError = null;
      controllerError = null;
      asrStartPromise = controller.start().then(() => {
        asrReady = true;
        logMobileVoice('debug', 'asr ready', { runId: runTag(), elapsedMs: Date.now() - runStartedAt });
      }, (error: unknown) => {
        asrStartError = error;
      });
      logMobileVoice('info', 'start', {
        runId: runTag(),
        provider: options.credential.asr.provider,
        sampleRate: options.credential.asr.pcmSampleRate ?? 16_000,
        refinement: Boolean(refiner),
      });
      let cueStartedAt: number | undefined;
      try {
        audioOpening = startAudio({
          sampleRate: options.credential.asr.pcmSampleRate ?? 16_000,
          signal: startSignal,
          onCaptureInput: ({ inputPortTypes }) => {
            captureInputPort = classifyInputPort(inputPortTypes);
          },
          onChunk: (chunk) => {
            if (captureTornDown() && !(runPhase === 'stopping' && chunk.drained)) return false;
            const firstLiveChunk = !captureLive && runPhase === 'running' && chunk.pcm16.byteLength > 0;
            const inCueEchoWindow = cueStartedAt !== undefined
              && chunk.trace.capturedAt + chunk.trace.durationMs > cueStartedAt
              && chunk.trace.capturedAt < cueStartedAt + START_CUE_DURATION_MS + START_CUE_ECHO_TAIL_MS;
            const trace = inCueEchoWindow ? { ...chunk.trace, startCueEchoWindow: true } : chunk.trace;
            audioLevels.append(chunk.pcm16, trace.sampleRate ?? options.credential.asr.pcmSampleRate ?? 16_000);
            if (options.onAudioLevel && runPhase === 'running') {
              const now = Date.now();
              if (now - lastAudioLevelAt >= 50) {
                lastAudioLevelAt = now;
                options.onAudioLevel(computePcm16AudioLevel(chunk.pcm16));
              }
            }
            if (!recordingGate) failedAudioAccumulator.append(chunk.pcm16);
            const firstSound = !soundDetected && soundDetector.append(chunk.pcm16, trace.startCueEchoWindow ? {
              durationMs: trace.durationMs,
              sampleRate: trace.sampleRate,
              startCueEchoWindow: true,
            } : undefined);
            if (firstSound) soundDetected = true;
            if (firstLiveChunk) markCaptureLive(chunk.trace, chunk.timestampSource);
            if (firstSound && captureLive && process.env.EXPO_OS === 'ios') {
              tryMobileVoiceDiagnostics(() => logMobileVoice('debug', 'capture first sound', {
                runId: runTag(),
                soundAfterCaptureLiveMs: Math.max(0, chunk.trace.capturedAt - captureLiveSampleAt),
                timestampSource: chunk.timestampSource ?? 'delivery',
              }));
            }
            if (leadingZeroPending && captureLive && !tryMobileVoiceDiagnostics(() => observeLeadingZeroPcm(chunk))) {
              leadingZeroPending = false;
            }
            controller.appendAudio(chunk.pcm16, trace);
            if (firstLiveChunk && currentRunPhase() === 'running' && !asrStartError) {
              const playStartCue = enableStartCue ? chunk.playStartCue : undefined;
              if (!playStartCue && options.onReadyForStartCue) notifyReadyForStartCue();
              if (playStartCue && currentRunPhase() === 'running') {
                if (!tryMobileVoiceDiagnostics(() => {
                  void playStartCue(() => {
                    if (currentRunPhase() !== 'running' || asrStartError) return false;
                    cueStartedAt = Date.now();
                    notifyReadyForStartCue();
                    return true;
                  }).then(played => {
                    if (!played) cueStartedAt = undefined;
                  }, () => { cueStartedAt = undefined; });
                })) cueStartedAt = undefined;
              }
            }
          },
          onError: (error) => {
            void handleAudioFailure(error);
          },
        }).then((stop) => { stopAudio = stop; });
        await audioOpening;
      } catch (error) {
        if (currentRunPhase() === 'cancelled' || startSignal.aborted || interruptedStop) {
          if (!interruptedStop) await controller.cancel().catch(() => undefined);
          return;
        }
        runPhase = 'failed';
        await controller.cancel().catch(() => undefined);
        logMobileVoiceFailure('start failed', 'microphone', error);
        reportFailure('microphone', classifyMobileVoiceFailure(error));
        throw redactMobileVoiceError(error, options.credential);
      }
      if (captureTornDown() && stopAudio) {
        await stopNativeCapture();
      }
      if (currentRunPhase() === 'cancelled' || interruptedStop) {
        if (!interruptedStop) await controller.cancel().catch(() => undefined);
        return;
      }
      await asrStartPromise;
      if (currentRunPhase() === 'cancelled' || interruptedStop) {
        return;
      }
      if (asrStartError) {
        runPhase = 'failed';
        if (stopAudio) {
          const stop = stopAudio;
          stopAudio = null;
          await stop().catch(() => undefined);
        }
        emitRetainedFailedAudioIfEligible();
        await controller.cancel().catch(() => undefined);
        logMobileVoiceFailure('start failed', 'asr', asrStartError);
        reportFailure('asr', classifyMobileVoiceFailure(asrStartError));
        throw redactMobileVoiceError(asrStartError, options.credential);
      }
      if (currentRunPhase() === 'failed') {
        throw redactMobileVoiceError(
          audioFailureError ?? new Error('Realtime voice capture was interrupted during startup.'),
          options.credential,
        );
      }
      startedSuccessfully = true;
      maybeWarmManagedRefinerPromptCache();
    },
    async stop(stopOptions?: MobileVoiceStopOptions) {
      if (runPhase === 'running') runPhase = 'stopping';
      if (stopOptions?.interrupted) interruptedStop = true;
      if (stopOptions?.cloudFlushBudgetMs !== undefined && hybridAsr) {
        hybridAsr.setFlushBudget(stopOptions.cloudFlushBudgetMs);
      }
      const stopRequestedAt = Date.now();
      captureStopRequestedAt = stopRequestedAt;
      if (interruptedStop && !captureLive && !stopAudio) {
        captureAbort?.abort();
      }
      logMobileVoice('debug', 'stop requested', {
        runId: runTag(),
        elapsedMs: stopRequestedAt - runStartedAt,
        captureLive,
        soundDetected,
        ...audioLevels.summary(),
        hasTranscript: Boolean(voiceInsertion),
        ...(interruptedStop ? { interrupted: true } : {}),
      });
      if (runPhase === 'stopping' && voiceInsertion && stopOptions?.refinementDeadlineMs !== 0) {
        controller.prepareStopRefinement();
      }
      if (!stopAudio && !audioStopping) await audioOpening?.catch(() => undefined);
      await stopNativeCapture();
      if (leadingZeroPending && leadingZeroPcmMs > 0) finishLeadingZeroScan(false);
      if (
        (currentRunPhase() === 'stopping' || (interruptedStop && currentRunPhase() === 'failed'))
        && !voiceInsertion
        && ((!soundDetected && !soundDetector.hasSound) || (interruptedStop && !asrReady))
      ) {
        logMobileVoice(
          'info',
          interruptedStop && !asrReady
            ? 'interrupted recording ended before ASR ready'
            : 'silent recording ended without ASR finalization',
          {
            runId: runTag(),
            elapsedMs: Date.now() - runStartedAt,
            captureLive,
          },
        );
        runPhase = 'cancelled';
        failedAudioAccumulator.clear();
        cancelPendingDraftPublish();
        await controller.cancel().catch(() => undefined);
        if (!interruptedStop) notifyReadyForEndCue();
        return latestDraft;
      }
      const handshakeWaitStartedAt = Date.now();
      if (asrStartPromise) await asrStartPromise.catch(() => undefined);
      const handshakeWaitMs = Date.now() - handshakeWaitStartedAt;
      if (handshakeWaitMs > 50) logMobileVoice('debug', 'stop waited for ASR connection', { waitMs: handshakeWaitMs });
      if (asrStartError || audioFailureError) {
        runPhase = 'failed';
        emitRetainedFailedAudioIfEligible({ captureFailed: Boolean(audioFailureError) });
        await controller.cancel().catch(() => undefined);
        if (interruptedStop) return latestDraft;
        throw redactMobileVoiceError(
          asrStartError ?? audioFailureError ?? new Error('Realtime voice capture was interrupted during startup.'),
          options.credential,
        );
      }
      if (!interruptedStop) notifyReadyForEndCue();
      const flushTimeoutMs = stopOptions?.flushTimeoutMs
        ?? (interruptedStop && !hybridAsr ? stopOptions?.cloudFlushBudgetMs : undefined);
      await controller.stop({
        refinementDeadlineMs: stopOptions?.refinementDeadlineMs,
        stableWaitMs: stopOptions?.stableWaitMs,
        flushTimeoutMs,
        retryEmptyTranscript: stopOptions?.retryEmptyTranscript ?? (interruptedStop ? false : undefined),
        interrupted: interruptedStop,
      });
      if (state === 'error' || controllerError) {
        runPhase = 'failed';
        emitRetainedFailedAudioIfEligible();
        if (interruptedStop) return latestDraft;
        throw controllerError ?? new Error(i18n.t('composer.voice.incomplete'));
      }
      if (state === 'submitting' || state === 'refining') await waitForDone(doneWaiters);
      if (runPhase === 'stopping') runPhase = 'idle';
      logMobileVoice('debug', 'stop finished', { runId: runTag(), stopToDoneMs: Date.now() - stopRequestedAt, state });
      return latestDraft;
    },
    async cancel() {
      cancelPendingDraftPublish();
      runPhase = 'cancelled';
      captureAbort?.abort();
      captureAbort = null;
      failedAudioAccumulator.clear();
      try {
        if (stopAudio) {
          const stop = stopAudio;
          stopAudio = null;
          await stop();
        }
      } finally {
        await controller.cancel();
      }
    },
    currentDraft() {
      return readCurrentDraft();
    },
  };

  async function handleAudioFailure(error: Error): Promise<void> {
    if (runPhase !== 'running' && runPhase !== 'stopping') return;
    runPhase = 'failed';
    audioFailureError = error;
    failedAudioAccumulator.clear();
    logMobileVoiceFailure('capture failed', 'microphone', error);
    reportFailure('microphone', classifyMobileVoiceFailure(error));
    cancelPendingDraftPublish();
    state = 'error';
    options.onStateChanged?.('error');
    if (!interruptedStop) options.onError?.(redactMobileVoiceCredentialText(error, options.credential));
    const stop = stopAudio;
    stopAudio = null;
    try {
      await stop?.();
    } finally {
      await controller.cancel().catch(() => undefined);
    }
  }

  async function stopNativeCapture(): Promise<void> {
    if (audioStopping) return audioStopping;
    const stop = stopAudio;
    if (!stop) return;
    stopAudio = null;
    audioStopping = stop(captureStopRequestedAt).catch(async (error: unknown) => {
      await handleAudioFailure(error instanceof Error ? error : new Error(String(error)));
    });
    return audioStopping;
  }

  function recordSubmittedHistory(text: string): void {
    if (!options.recordHistory) return;
    let recording: ReturnType<NonNullable<MobileVoiceControllerOptions['recordHistory']>>;
    try {
      recording = options.recordHistory(text);
    } catch (error) {
      console.warn(
        '[mobile-voice] record history failed (non-fatal):',
        error instanceof Error ? error.message : String(error),
      );
      return;
    }
    historyEntryPromise = Promise.resolve(recording)
      .then((entryId) => {
        if (typeof entryId === 'string' && entryId.trim()) {
          historyEntryId = entryId.trim();
          if (pendingHistoryUpdateText) {
            updateHistoryEntryNow(historyEntryId, pendingHistoryUpdateText);
            pendingHistoryUpdateText = null;
          }
          return historyEntryId;
        }
        return null;
      })
      .catch(() => null);
  }

  function updateSubmittedHistory(text: string): void {
    if (!options.updateHistoryEntry) return;
    pendingHistoryUpdateText = text;
    if (historyEntryId) {
      updateHistoryEntryNow(historyEntryId, text);
      pendingHistoryUpdateText = null;
    }
    void historyEntryPromise;
  }

  function updateHistoryEntryNow(entryId: string, text: string): void {
    if (!options.updateHistoryEntry) return;
    void Promise.resolve(options.updateHistoryEntry(entryId, text)).catch(() => undefined);
  }
}

function buildEditableRange(
  insertion: MobileVoiceDraftInsertion,
  segmentIds: string[],
  userTouched: boolean,
): EditableRange {
  return {
    id: `mobile-voice-range-${segmentIds.join('-')}`,
    segmentIds,
    startOffset: insertion.start,
    endOffset: insertion.end,
    userTouched,
  };
}

function isInsertionIntact(draft: string, insertion: MobileVoiceDraftInsertion): boolean {
  return insertion.start >= 0
    && insertion.end >= insertion.start
    && insertion.end <= draft.length
    && draft.slice(insertion.start, insertion.end) === insertion.text;
}

function replaceInsertionText(
  draft: string,
  insertion: MobileVoiceDraftInsertion,
  text: string,
): string {
  return `${draft.slice(0, insertion.start)}${text}${draft.slice(insertion.end)}`;
}


type MobileVoiceInputSource =
  | 'built_in_mic'
  | 'bluetooth_hfp'
  | 'bluetooth_le'
  | 'wired_mic'
  | 'usb_audio'
  | 'car_audio'
  | 'unknown';

function classifyAudioLoudness(levels: { capturedAudioMs: number; rmsDbfs?: number }): string {
  if (levels.capturedAudioMs <= 0 || levels.rmsDbfs === undefined || levels.rmsDbfs <= -65) return 'silent';
  if (levels.rmsDbfs <= -48) return 'very_quiet';
  if (levels.rmsDbfs <= -34) return 'quiet';
  if (levels.rmsDbfs <= -18) return 'normal';
  return 'loud';
}

function classifyInputPort(ports: readonly string[]): MobileVoiceInputSource {
  for (const port of ports) {
    if (port === 'BluetoothHFP') return 'bluetooth_hfp';
    if (port === 'BluetoothLE') return 'bluetooth_le';
    if (port === 'MicrophoneWired' || port === 'HeadsetMic') return 'wired_mic';
    if (port === 'USBAudio') return 'usb_audio';
    if (port === 'CarAudio') return 'car_audio';
  }
  if (ports.includes('MicrophoneBuiltIn')) return 'built_in_mic';
  return 'unknown';
}

function activeAsrProviderName(cloudAsr: AsrProvider, fallbackProvider: string): string {
  const active = (cloudAsr as AsrProvider & { activeProviderKind?: unknown }).activeProviderKind;
  return typeof active === 'string' && active.trim() ? active : fallbackProvider;
}

function classifyAsrEngine(provider: string): string {
  const lower = provider.toLowerCase();
  if (lower.includes('volcengine')) return 'volcengine';
  if (lower.includes('qwen')) return 'qwen';
  if (lower.includes('openai') || lower.includes('whisper')) return 'openai';
  return 'other';
}

function classifyAsrTransport(hybridAsr: HybridAsrProvider | null, isReplay: boolean): string {
  if (isReplay) return 'replay';
  if (!hybridAsr) return 'cloud';
  return hybridAsr.getStatus().localFailed ? 'hybrid_local_failed' : 'hybrid';
}

function logMobileVoiceFailure(message: string, stage: 'microphone' | 'asr', error: unknown): void {
  logMobileVoice('warn', message, {
    stage,
    rateLimited: isMobileVoiceRateLimited(error),
    reason: classifyMobileVoiceFailure(error),
  });
}

function redactMobileVoiceError(error: unknown, credential: StoredMobileVoiceCredential): Error {
  const rateLimitMessage = mobileVoiceRateLimitMessage(error);
  if (rateLimitMessage) return new Error(rateLimitMessage);
  const message = redactMobileVoiceCredentialText(
    error instanceof Error ? error.message : String(error),
    credential,
  );
  const redacted = new Error(message);
  if (error instanceof Error) redacted.name = error.name;
  return redacted;
}

function mobileRefinerPromptCacheScope(credential: StoredMobileVoiceCredential): string {
  return `mobile-voice:${credential.hostDeviceId}`;
}

function createMobileRefiner(
  credential: StoredMobileVoiceCredential,
  options: {
    refinementContext?: DictationRefinementContext;
    localVoiceInputHistory?: MobileVoiceInputHistorySource;
    refinerTargetProvider?: (provider: string, options?: { refreshAccessToken?: boolean }) => Promise<{
      url: string;
      authorization: string;
    }>;
    shouldAbortRefinement?: () => boolean;
  },
): DictationRefiner | undefined {
  if (credential.settings?.refinementEnabled === false) return undefined;
  const refinerTargetProvider = options.refinerTargetProvider;
  if (!refinerTargetProvider) {
    throw new Error(i18n.t('composer.voice.missingRefinerTargetProvider'));
  }
  return new DictationRefiner({
    client: new MobileLiteLlmTextModelClient({
      requestTargetProvider: (requestOptions) => {
        if (options.shouldAbortRefinement?.()) {
          return Promise.reject(new Error('Cloud voice service unavailable'));
        }
        return refinerTargetProvider(CINDY_MANAGED_REFINER_PROVIDER, requestOptions);
      },
    }),
    model: CINDY_MANAGED_REFINER_PROVIDER,
    promptCacheScope: mobileRefinerPromptCacheScope(credential),
    contextProvider: () => buildMobileVoiceRefinementContext(credential, {
      refinementContext: options.refinementContext,
      localVoiceInputHistory: typeof options.localVoiceInputHistory === 'function'
        ? options.localVoiceInputHistory()
        : options.localVoiceInputHistory,
      dictionaryEntries: readCachedMobileVoiceDictionary(credential.hostDeviceId),
    }),
  });
}

function waitForDone(waiters: Array<() => void>): Promise<void> {
  return new Promise((resolve) => {
    waiters.push(resolve);
  });
}

function computePcm16AudioLevel(pcm16: ArrayBuffer): number {
  const samples = new Int16Array(pcm16);
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const normalized = samples[index] / 32_768;
    sumSq += normalized * normalized;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db + 50) / 40));
}

function buildMobileAsrRecognitionHints(
  hostDeviceId: string,
  localVoiceInputHistory?: MobileVoiceInputHistorySource,
): AsrRecognitionHints | undefined {
  const history = typeof localVoiceInputHistory === 'function'
    ? localVoiceInputHistory()
    : localVoiceInputHistory;
  const hints = buildAsrRecognitionHints({
    dictionaryEntries: readCachedMobileVoiceDictionary(hostDeviceId),
    recentHistory: history,
    recentHistoryOrder: 'newest-first',
  });
  return hasAsrRecognitionHints(hints) ? hints : undefined;
}

export type MobileVoiceReplayOptions = Omit<
  MobileVoiceControllerOptions,
  'startAudio' | 'audioGate' | 'onRetainedFailedAudio' | 'onReadyForStartCue' | 'onReadyForEndCue' | 'isReplay'
> & {
  audio: RetainedFailedVoiceAudio;
  signal?: AbortSignal;
};

export async function replayMobileVoiceAudio(
  options: MobileVoiceReplayOptions,
): Promise<string> {
  if (options.signal?.aborted) throw new Error('Voice replay cancelled');
  const chunks = sliceRetainedAudioForReplay(options.audio);
  const startAudio: StartRealtimeAudio = async ({ onChunk }) => {
    const baseAt = Date.now();
    for (const item of chunks) {
      onChunk({
        pcm16: item.pcm,
        trace: {
          capturedAt: baseAt,
          convertedAt: baseAt,
          chunkIndex: item.chunkIndex,
          sampleRate: options.audio.sampleRate,
          durationMs: item.durationMs,
        },
      });
    }
    return async () => undefined;
  };
  const session = createMobileVoiceControllerSession({
    ...options,
    onDeviceAsr: null,
    isReplay: true,
    startAudio,
    onStateChanged: (next) => {
      options.onStateChanged?.(next === 'listening' ? 'submitting' : next);
    },
  });
  let rejectAborted!: (error: Error) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAborted = reject; });
  const cancelReplay = () => {
    void session.cancel().catch(() => undefined);
    rejectAborted(new Error('Voice replay cancelled'));
  };
  options.signal?.addEventListener('abort', cancelReplay, { once: true });
  options.onStateChanged?.('submitting');
  try {
    if (options.signal?.aborted) throw new Error('Voice replay cancelled');
    await Promise.race([session.start(), aborted]);
    if (options.signal?.aborted) throw new Error('Voice replay cancelled');
    const draft = await Promise.race([session.stop(), aborted]);
    if (options.signal?.aborted) throw new Error('Voice replay cancelled');
    return draft;
  } catch (error) {
    await session.cancel().catch(() => undefined);
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', cancelReplay);
  }
}
