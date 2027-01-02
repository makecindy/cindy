import { Button } from '@/components/ui/button';
import { usesMacProtectionOverride } from '../../shared/macControlPermission';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { Check, Copy, Settings, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  FailedVoiceAudioAccumulator,
  FAILED_VOICE_AUDIO_TTL_MS,
  isRetainedFailedVoiceAudioExpired,
  shouldRetainFailedVoiceAudio,
  type DictationRefinementContext,
  type RetainedFailedVoiceAudio,
  type VoiceInputErrorCode,
  type VoiceInputState,
  type VoiceInputRendererEvent,
} from '@cindy/voice-input-core';

import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import {
  isCodexSessionExpiredError,
  useCodexSessionExpiredPrompt,
} from '@/hooks/useCodexSessionExpiredPrompt';
import { isChatGptConnectionConnected, useCodexAuth } from '@/hooks/useCodexAuth';
import { codexRecoveryActionKey, type CodexCredentialScope } from '@/hooks/codexAuthRecovery';
import type { VoiceInputHistoryWriteReceipt } from '../../shared/voiceInputData';
import {
  adviseAndRecordVoiceInputDictionaryLearning,
  getVoiceInputSettings,
  subscribeVoiceInputSettings,
} from '@/hooks/useVoiceInputSettings';
import {
  recordVoiceInputRefinementUsage,
  recordVoiceInputUsage,
  type VoiceInputUsageOutcome,
} from '@/hooks/useVoiceInputUsageStats';
import {
  createStartCueEchoTracker,
  createStartCueGate,
  playVoiceInputEndCue,
  playVoiceInputStartCue,
  type StartCueEchoTracker,
  type StartCueGate,
} from './startCue';
import {
  VOICE_INPUT_REFINEMENT_CACHE_SCOPE,
} from './refinementContext';
import {
  WebMicAudioEngine,
  disposeKeepAliveVoiceInputMicrophone,
  isMicrophoneDeviceUnavailableError,
  isSelectedMicrophoneUnavailableError,
  prewarmVoiceInputBenchmarkFixture,
  prewarmVoiceInputMicrophoneWithAutomaticFallback,
  type PcmChunk,
} from './WebMicAudioEngine';
import { prewarmVoiceInputAudio } from './audioContextPool';
import { createVoiceInputAudioProfile } from './audioProfile';
import { startVoiceInputCaptureSession } from './captureSession';
import { captureEventDebugDetails, captureEventDiagnostic } from './captureDiagnostics';
import { trackPendingVoiceInputRun, type PendingVoiceInputRun } from './pendingVoiceInputRun';
import { streamRetainedAudioToMain } from './failedAudioReplay';
import {
  buildBaseVoiceInputRefinementContext,
  resolveBrowserVoiceInputLanguage,
} from './refinementContextBuilder';
import { requestRendererMicrophonePermission, resolveVoiceInputStartGuards } from './startGuards';
import { createVoiceInputStartupTimeline, type VoiceInputStartupTimeline } from './startupTimeline';
import { formatVoiceInputShortcut } from './shortcut';
import { VoiceInputMicWaveIcon } from './VoiceInputMicWaveIcon';
import { getVoiceInputWorkletUrl } from './workletUrl';
import { VoiceInputPointerHintLayer } from './VoiceInputPointerHintLayer';
import { getVoiceInputErrorMessageKey, VOICE_INPUT_ERROR_CODE_KEYS } from './overlayErrors';
import {
  resolveVoiceInputReadinessRecovery,
  type VoiceInputRecoverySettingsTab,
} from './readinessRecovery';
import { buildRefinementPreviewText } from './refinementPreviewText';
import { useVoiceProcessingIndicator } from './useVoiceProcessingIndicator';
import { dispatchVoiceInputEvent } from './eventScope';
import { VoiceInputStatusErrorIcon, VoiceInputStatusNotice } from './VoiceInputStatusNotice';
import { useVoiceInputOverlayDrag } from './useVoiceInputOverlayDrag';
import { useSpeakerFilterNotice } from './useSpeakerFilterNotice';

const log = createLogger('voice-input-overlay');
const workletUrl = getVoiceInputWorkletUrl();

const STOP_WAIT_TIMEOUT_MS = 90_000;
const START_READY_STOP_TIMEOUT_MS = 10_000;
const OVERLAY_ERROR_CLOSE_MS = 8_000;
const OVERLAY_COPIED_CLOSE_MS = 4_500;
const OVERLAY_RETRY_ERROR_CLOSE_MS = 60_000;
const LONG_SILENT_RECORDING_THRESHOLD_MS = 3_000;

type StartVoiceInputResult = { ok: true; runId: string } | { ok: false; error: string; authErrorReason?: string };
type StartReadyState = {
  attemptId: number;
  promise: Promise<StartVoiceInputResult>;
  resolve: (result: StartVoiceInputResult) => void;
};
type GlobalOverlayCommand =
  | { type: 'start' | 'submit' }
  | { type: 'cancel'; restorePasteTarget?: boolean };
type CloseOverlayOptions = { preservePasteTarget?: boolean; restorePasteTarget?: boolean };
type CodexRecoveryPromptAttempt = { attemptId: number; reason: string };
type PasteErrorCode =
  | 'empty'
  | 'unavailable'
  | 'unconfirmed'
  | 'permission'
  | 'appNotAllowed'
  | 'copiedToClipboard'
  | 'clipboardUnconfirmed'
  | 'failed'
  | 'retained';
type PermissionPromptKind = 'microphone' | 'accessibility';

export function isCurrentCodexRecoveryPromptAttempt(
  pending: CodexRecoveryPromptAttempt | null,
  attemptId: number,
  reason: string,
): boolean {
  return pending?.attemptId === attemptId && pending.reason === reason;
}

function resetOverlayFocus(): void {
  const activeElement = document.activeElement;
  if (activeElement instanceof HTMLElement) activeElement.blur();
}

function preventOverlayButtonFocus(event: ReactFocusEvent<HTMLElement>): void {
  event.currentTarget.blur();
}

function beginOverlayButtonAction(event: ReactPointerEvent<HTMLElement>): void {
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.blur();
}

function suppressOverlayButtonClick(event: ReactMouseEvent<HTMLElement>): void {
  event.preventDefault();
  event.stopPropagation();
}

function normalizePasteErrorCode(errorCode: string | undefined): PasteErrorCode {
  if (
    errorCode === 'empty' ||
    errorCode === 'unavailable' ||
    errorCode === 'unconfirmed' ||
    errorCode === 'permission' ||
    errorCode === 'appNotAllowed' ||
    errorCode === 'copiedToClipboard' ||
    errorCode === 'clipboardUnconfirmed' ||
    errorCode === 'failed'
  ) {
    return errorCode;
  }
  return 'failed';
}

function getPasteErrorHintKey(errorCode: PasteErrorCode | null): string {
  switch (errorCode) {
    case 'empty':
      return 'voiceInputOverlay.pasteErrors.empty';
    case 'unavailable':
      return 'voiceInputOverlay.pasteErrors.unavailable';
    case 'unconfirmed':
      return 'voiceInputOverlay.pasteErrors.unconfirmed';
    case 'permission':
      return 'voiceInputOverlay.pasteErrors.permission';
    case 'copiedToClipboard':
      return 'voiceInputOverlay.pasteErrors.copiedToClipboard';
    case 'clipboardUnconfirmed':
      return 'voiceInputOverlay.pasteErrors.clipboardUnconfirmed';
    case 'retained':
      return 'voiceInputOverlay.status.transcriptKept';
    case 'failed':
    default:
      return 'voiceInputOverlay.pasteErrors.failed';
  }
}

export function VoiceInputOverlay() {
  const { t, i18n } = useTranslation();
  const [codexRecovery, setCodexRecovery] = useState<{
    reason: string;
    scope: CodexCredentialScope;
  } | null>(null);
  const [codexRecoveryPromptPending, setCodexRecoveryPromptPending] = useState(false);
  const codexSessionPromptActiveRef = useRef(false);
  const codexRecoveryPromptAttemptRef = useRef<CodexRecoveryPromptAttempt | null>(null);
  const codexPromptCloseTimerRef = useRef<number | null>(null);
  const invalidateCodexRecoveryPrompt = useCallback(() => {
    if (codexPromptCloseTimerRef.current !== null) {
      window.clearTimeout(codexPromptCloseTimerRef.current);
      codexPromptCloseTimerRef.current = null;
    }
    codexRecoveryPromptAttemptRef.current = null;
    codexSessionPromptActiveRef.current = false;
    setCodexRecoveryPromptPending(false);
  }, []);
  const promptCodexSessionExpired = useCodexSessionExpiredPrompt({
    onPromptStarted: (reason) => {
      codexRecoveryPromptAttemptRef.current = {
        attemptId: startAttemptIdRef.current,
        reason,
      };
      setCodexRecoveryPromptPending(true);
    },
    onPromptClosed: () => {
      codexSessionPromptActiveRef.current = false;
      if (codexPromptCloseTimerRef.current !== null) {
        window.clearTimeout(codexPromptCloseTimerRef.current);
      }
      codexPromptCloseTimerRef.current = window.setTimeout(() => {
        codexPromptCloseTimerRef.current = null;
        codexRecoveryPromptAttemptRef.current = null;
        setCodexRecoveryPromptPending(false);
      }, 0);
    },
    onInlineRecoveryRequired: (reason, scope) => {
      if (codexPromptCloseTimerRef.current !== null) {
        window.clearTimeout(codexPromptCloseTimerRef.current);
        codexPromptCloseTimerRef.current = null;
      }
      if (!isCurrentCodexRecoveryPromptAttempt(
        codexRecoveryPromptAttemptRef.current,
        startAttemptIdRef.current,
        reason,
      )) return;
      codexRecoveryPromptAttemptRef.current = null;
      setCodexRecoveryPromptPending(false);
      codexSessionPromptActiveRef.current = true;
      setCodexRecovery({ reason, scope });
    },
  });
  const [state, setState] = useState<VoiceInputState>('idle');
  const showProcessing = useVoiceProcessingIndicator(state);
  const [draftText, setDraftText] = useState('');
  const [finalText, setFinalText] = useState('');
  const [refinementPreviewText, setRefinementPreviewText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [microphoneNotice, setMicrophoneNotice] = useState<string | null>(null);
  const {
    visible: speakerFiltered,
    show: showSpeakerFiltered,
    clear: clearSpeakerFiltered,
  } = useSpeakerFilterNotice();
  const [hasPasteError, setHasPasteError] = useState(false);
  const [pasteErrorCode, setPasteErrorCode] = useState<PasteErrorCode | null>(null);
  const [permissionPrompt, setPermissionPrompt] = useState<PermissionPromptKind | null>(null);
  const [settingsRecoveryTab, setSettingsRecoveryTab] = useState<VoiceInputRecoverySettingsTab | null>(null);
  const [actionTipsDisabled, setActionTipsDisabled] = useState(false);
  const [stopInFlight, setStopInFlight] = useState(false);
  const [canRetryRecognition, setCanRetryRecognition] = useState(false);
  const [shortcutLabel, setShortcutLabel] = useState(() => (
    formatVoiceInputShortcut(getVoiceInputSettings().shortcut)
  ));

  const settingsRef = useRef(getVoiceInputSettings());
  const startupTimelineRef = useRef<VoiceInputStartupTimeline | null>(null);
  const engineRef = useRef<WebMicAudioEngine | null>(null);
  const startCueGateRef = useRef<StartCueGate | null>(null);
  const startCueEchoTrackerRef = useRef<StartCueEchoTracker>(createStartCueEchoTracker());
  const runIdRef = useRef<string | null>(null);
  const stateRef = useRef<VoiceInputState>('idle');
  const stopInFlightRef = useRef(false);
  const errorCloseTimerRef = useRef<number | null>(null);
  const audioAccumulatorRef = useRef(new FailedVoiceAudioAccumulator());
  const retainedFailedAudioRef = useRef<RetainedFailedVoiceAudio | null>(null);
  const retainedAudioExpireTimerRef = useRef<number | null>(null);
  const retryingAudioRef = useRef(false);
  const draftTextRef = useRef('');
  const finalTextRef = useRef('');
  const rawTranscriptTextRef = useRef('');
  const useOriginalTextRef = useRef<string | null>(null);
  const pendingPasteTextRef = useRef('');
  const historyWriteRef = useRef<Promise<VoiceInputHistoryWriteReceipt | null> | null>(null);
  const sentAudioMsRef = useRef(0);
  const silentAudioMsRef = useRef(0);
  const hasRecordingContentRef = useRef(false);
  const hasCaptureSoundRef = useRef<(() => boolean) | null>(null);
  const terminalOutcomeRef = useRef<VoiceInputUsageOutcome>('success');
  const recordingIdRef = useRef<string | null>(null);
  const audioMutePromisesRef = useRef(new Map<string, Promise<void>>());
  const closingRef = useRef(false);
  const startAttemptIdRef = useRef(0);
  const pasteAttemptIdRef = useRef(0);
  const doneWaitersRef = useRef(new Set<() => void>());
  const startReadyRef = useRef<StartReadyState | null>(null);
  const ownedRunIdRef = useRef<string | null>(null);
  const pendingStartRunRef = useRef<PendingVoiceInputRun | null>(null);
  const transcriptScrollRef = useRef<HTMLDivElement>(null);
  const cancelRequestedRef = useRef(false);
  const suppressedStartErrorAttemptsRef = useRef(new Set<number>());
  const settingsRecoveryTabRef = useRef<VoiceInputRecoverySettingsTab | null>(null);
  const openSettingsInFlightRef = useRef(false);

  const {
    state: codexAuthState,
    reconnectCredentialScope,
    recoveryCheck: codexRecoveryCheck,
    refresh: refreshCodexAuth,
    triggerLogin: triggerCodexLogin,
  } = useCodexAuth({
    enabled: Boolean(codexRecovery),
    recoveryHint: codexRecovery
      ? { reason: codexRecovery.reason, credentialScope: codexRecovery.scope }
      : undefined,
  });

  const requestCodexSessionExpiredPrompt = useCallback((reason: string) => {
    return promptCodexSessionExpired(reason);
  }, [promptCodexSessionExpired]);

  const setVoiceState = useCallback((next: VoiceInputState) => {
    stateRef.current = next;
    if (next === 'error') terminalOutcomeRef.current = 'failed';
    setState(next);
  }, []);

  const resetOverlayInteraction = useCallback(() => {
    resetOverlayFocus();
    setActionTipsDisabled(true);
  }, []);

  const clearErrorCloseTimer = useCallback(() => {
    if (errorCloseTimerRef.current === null) return;
    window.clearTimeout(errorCloseTimerRef.current);
    errorCloseTimerRef.current = null;
  }, []);

  const clearRetainedFailedAudio = useCallback(() => {
    if (retainedAudioExpireTimerRef.current !== null) {
      window.clearTimeout(retainedAudioExpireTimerRef.current);
      retainedAudioExpireTimerRef.current = null;
    }
    retainedFailedAudioRef.current = null;
    retryingAudioRef.current = false;
    setCanRetryRecognition(false);
  }, []);

  const retainFailedAudioIfEligible = useCallback((flags?: {
    cancelled?: boolean;
    permissionDenied?: boolean;
    captureFailed?: boolean;
  }): boolean => {
    if (retryingAudioRef.current) {
      retryingAudioRef.current = false;
      if (retainedFailedAudioRef.current && !isRetainedFailedVoiceAudioExpired(retainedFailedAudioRef.current)) {
        setCanRetryRecognition(true);
        return true;
      }
      clearRetainedFailedAudio();
      return false;
    }
    const recordingId = recordingIdRef.current;
    if (
      !flags?.cancelled &&
      !flags?.permissionDenied &&
      !flags?.captureFailed &&
      recordingId &&
      retainedFailedAudioRef.current?.id === recordingId &&
      !isRetainedFailedVoiceAudioExpired(retainedFailedAudioRef.current)
    ) {
      setCanRetryRecognition(true);
      return true;
    }
    const eligible = shouldRetainFailedVoiceAudio({
      hasSound: audioAccumulatorRef.current.hasSound,
      transcriptLanded: Boolean(finalTextRef.current.trim() || draftTextRef.current.trim()),
      cancelled: Boolean(flags?.cancelled || cancelRequestedRef.current),
      permissionDenied: flags?.permissionDenied,
      captureFailed: flags?.captureFailed,
    });
    const snapshot = eligible
      ? audioAccumulatorRef.current.snapshot(recordingId ?? `overlay-${Date.now()}`)
      : null;
    audioAccumulatorRef.current.clear();
    if (!snapshot) {
      clearRetainedFailedAudio();
      return false;
    }
    if (retainedAudioExpireTimerRef.current !== null) {
      window.clearTimeout(retainedAudioExpireTimerRef.current);
    }
    retainedFailedAudioRef.current = snapshot;
    setCanRetryRecognition(true);
    retainedAudioExpireTimerRef.current = window.setTimeout(() => {
      retainedAudioExpireTimerRef.current = null;
      retainedFailedAudioRef.current = null;
      setCanRetryRecognition(false);
    }, FAILED_VOICE_AUDIO_TTL_MS);
    return true;
  }, [clearRetainedFailedAudio]);

  const resetHiddenOverlaySession = useCallback(() => {
    setError(null);
    setCodexRecovery(null);
    invalidateCodexRecoveryPrompt();
    setMicrophoneNotice(null);
    clearSpeakerFiltered();
    audioAccumulatorRef.current.clear();
    clearRetainedFailedAudio();
    setHasPasteError(false);
    setPasteErrorCode(null);
    setPermissionPrompt(null);
    setSettingsRecoveryTab(null);
    settingsRecoveryTabRef.current = null;
    openSettingsInFlightRef.current = false;
    setDraftText('');
    setFinalText('');
    setRefinementPreviewText('');
    draftTextRef.current = '';
    finalTextRef.current = '';
    rawTranscriptTextRef.current = '';
    useOriginalTextRef.current = null;
    pendingPasteTextRef.current = '';
    historyWriteRef.current = null;
    terminalOutcomeRef.current = 'success';
    runIdRef.current = null;
    ownedRunIdRef.current = null;
    startReadyRef.current = null;
    recordingIdRef.current = null;
    closingRef.current = false;
    cancelRequestedRef.current = false;
    stopInFlightRef.current = false;
    clearErrorCloseTimer();
    setStopInFlight(false);
    setVoiceState('idle');
    resetOverlayInteraction();
  }, [clearErrorCloseTimer, clearSpeakerFiltered, invalidateCodexRecoveryPrompt, resetOverlayInteraction, setVoiceState]);

  const enableActionTips = useCallback(() => {
    setActionTipsDisabled(false);
  }, []);

  const isActiveStartAttempt = useCallback((attemptId: number) => (
    startAttemptIdRef.current === attemptId
    && (stateRef.current === 'listening' || stateRef.current === 'submitting')
  ), []);

  const invalidateStartAttempt = useCallback(() => {
    startAttemptIdRef.current += 1;
    startReadyRef.current?.resolve({ ok: false, error: 'Voice input start was cancelled.' });
    startReadyRef.current = null;
  }, []);

  const createStartReadyState = useCallback((attemptId: number) => {
    let resolveStartReady!: (result: StartVoiceInputResult) => void;
    const promise = new Promise<StartVoiceInputResult>((resolve) => {
      resolveStartReady = resolve;
    });
    const startReady: StartReadyState = {
      attemptId,
      promise,
      resolve: resolveStartReady,
    };
    startReadyRef.current = startReady;
    return startReady;
  }, []);

  const resolveStartReadyState = useCallback((attemptId: number, result: StartVoiceInputResult) => {
    const startReady = startReadyRef.current;
    if (startReady?.attemptId !== attemptId) return;
    startReady.resolve(result);
    startReadyRef.current = null;
  }, []);

  const waitForStartReadyWhileStopping = useCallback((startReady: StartReadyState): Promise<StartVoiceInputResult> => (
    new Promise((resolve) => {
      let settled = false;
      function finish(result: StartVoiceInputResult): void {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(result);
      }
      const timer = window.setTimeout(() => {
        const result: StartVoiceInputResult = {
          ok: false,
          error: 'Voice input did not finish starting in time.',
        };
        log.warn('global voice input start readiness timed out while stopping', {
          attemptId: startReady.attemptId,
          timeoutMs: START_READY_STOP_TIMEOUT_MS,
        });
        if (startReadyRef.current === startReady) {
          startReadyRef.current = null;
        }
        startReady.resolve(result);
        finish(result);
      }, START_READY_STOP_TIMEOUT_MS);
      void startReady.promise.then(finish);
    })
  ), []);

  const resolveDoneWaiters = useCallback(() => {
    const waiters = Array.from(doneWaitersRef.current);
    doneWaitersRef.current.clear();
    waiters.forEach((resolve) => resolve());
  }, []);

  const stopEngine = useCallback(async () => {
    startCueGateRef.current?.abandon();
    startCueEchoTrackerRef.current.reset();
    const engine = engineRef.current;
    engineRef.current = null;
    if (engine) await engine.stop();
  }, []);

  const drainQueuedAudioToMain = useCallback(async () => {
    const drainAudioQueue = window.electronAPI.voiceInput.drainAudioQueue;
    if (typeof drainAudioQueue !== 'function') {
      log.warn('voice input audio drain queue unavailable');
      return;
    }
    try {
      await drainAudioQueue();
    } catch (error) {
      log.warn('voice input audio drain queue failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, []);

  const drainAndStopEngine = useCallback(async () => {
    startCueGateRef.current?.abandon();
    const engine = engineRef.current;
    if (!engine) return;
    try {
      await engine.drainBufferedAudio();
      await engine.stop();
    } finally {
      if (engineRef.current === engine) {
        engineRef.current = null;
      }
    }
    await drainQueuedAudioToMain();
  }, [drainQueuedAudioToMain]);

  const commitUsageStats = useCallback(() => {
    const audioMs = sentAudioMsRef.current;
    sentAudioMsRef.current = 0;
    if (audioMs > 0) recordVoiceInputUsage(audioMs, terminalOutcomeRef.current);
  }, []);

  const formatVoiceInputStartError = useCallback((message: string): string => {
    const key = getVoiceInputErrorMessageKey(message);
    return key ? t(key) : message;
  }, [t]);

  const formatVoiceInputError = useCallback((
    message: string,
    code?: VoiceInputErrorCode,
    transcriptKept?: boolean,
  ): string => {
    const cause = code ? t(VOICE_INPUT_ERROR_CODE_KEYS[code]) : formatVoiceInputStartError(message);
    return transcriptKept ? t('voiceInputOverlay.transcriptKeptOverlay', { message: cause }) : cause;
  }, [formatVoiceInputStartError, t]);

  const appendAudioChunk = useCallback((chunk: PcmChunk) => {
    sentAudioMsRef.current += chunk.trace.durationMs;
    if (!hasRecordingContentRef.current && !chunk.trace.startCueEchoWindow) {
      silentAudioMsRef.current += chunk.trace.durationMs;
    }
    window.electronAPI.voiceInput.appendAudio(chunk);
  }, []);

  const muteSystemAudioForRecording = useCallback((feedback: Promise<void>, recordingId: string) => {
    if (!supportsSystemAudioMute()) return Promise.resolve();
    const pending = audioMutePromisesRef.current.get(recordingId);
    if (pending) return pending;
    const mutePromise = feedback.catch(() => undefined)
      .then(() => recordingIdRef.current === recordingId
        ? window.electronAPI.voiceInput.muteSystemAudio({ recordingId })
        : undefined)
      .then((result) => {
        if (result && !result.ok) {
          log.warn('global system audio mute failed:', result.error);
        }
      })
      .catch((muteError) => {
        log.warn('global system audio mute failed:', muteError instanceof Error ? muteError.message : String(muteError));
      });
    audioMutePromisesRef.current.set(recordingId, mutePromise);
    return mutePromise;
  }, []);

  const restoreSystemAudioForRecording = useCallback(async (recordingId = recordingIdRef.current) => {
    if (!supportsSystemAudioMute() || !recordingId) return;
    const pendingMute = audioMutePromisesRef.current.get(recordingId);
    if (!pendingMute) return;
    await pendingMute;
    if (!audioMutePromisesRef.current.delete(recordingId)) return;
    try {
      const result = await window.electronAPI.voiceInput.restoreSystemAudio({ recordingId });
      if (!result.ok) {
        log.warn('system audio restore failed:', result.error);
      }
    } catch (restoreError) {
      log.warn('system audio restore failed:', restoreError instanceof Error ? restoreError.message : String(restoreError));
    }
  }, []);

  const replaceRecordingId = useCallback(() => {
    const previous = recordingIdRef.current;
    const recordingId = crypto.randomUUID();
    recordingIdRef.current = recordingId;
    void restoreSystemAudioForRecording(previous);
    return recordingId;
  }, [restoreSystemAudioForRecording]);

  const restoreSystemAudioAndMaybePlayEndCue = useCallback((playEndCue: boolean) => {
    return restoreSystemAudioForRecording().finally(() => {
      if (playEndCue) playVoiceInputEndCue();
    });
  }, [restoreSystemAudioForRecording]);

  const closeOverlay = useCallback(async (options?: CloseOverlayOptions) => {
    log.debug('global overlay close requested', {
      state: stateRef.current,
      hasPendingPasteText: Boolean(pendingPasteTextRef.current),
      hasPasteError,
      preservePasteTarget: Boolean(options?.preservePasteTarget),
    });
    try {
      await window.electronAPI.voiceInput.closeGlobalOverlay(options);
    } catch (closeError) {
      log.warn('global overlay close failed:', closeError instanceof Error ? closeError.message : String(closeError));
    }
  }, [hasPasteError]);

  const scheduleErrorClose = useCallback(() => {
    clearErrorCloseTimer();
    const delayMs = retainedFailedAudioRef.current ? OVERLAY_RETRY_ERROR_CLOSE_MS : OVERLAY_ERROR_CLOSE_MS;
    errorCloseTimerRef.current = window.setTimeout(() => {
      errorCloseTimerRef.current = null;
      void closeOverlay();
    }, delayMs);
  }, [clearErrorCloseTimer, closeOverlay]);

  const closeOverlayAndReset = useCallback(async (options?: CloseOverlayOptions) => {
    const presentation = pasteAttemptIdRef.current;
    await closeOverlay(options);
    if (pasteAttemptIdRef.current === presentation) resetHiddenOverlaySession();
  }, [closeOverlay, resetHiddenOverlaySession]);

  const showStartFailure = useCallback(async (message: string, authErrorReason?: string) => {
    const failureAttemptId = startAttemptIdRef.current;
    const recordingId = recordingIdRef.current;
    resetOverlayInteraction();
    log.warn('global voice input start failed:', message);
    await stopEngine();
    await restoreSystemAudioForRecording(recordingId);
    const readiness = await window.electronAPI.voiceInput.getReadiness().catch((readinessError) => {
      log.warn(
        'read voice input readiness after start failure failed:',
        readinessError instanceof Error ? readinessError.message : String(readinessError),
      );
      return null;
    });
    const readinessRecovery = readiness && !readiness.ok
      ? resolveVoiceInputReadinessRecovery(readiness, readiness.serviceMode)
      : null;
    if (startAttemptIdRef.current !== failureAttemptId) return;
    const promptReason = authErrorReason ?? message;
    const shouldPromptCodexSessionExpired = requestCodexSessionExpiredPrompt(promptReason);
    if (shouldPromptCodexSessionExpired) {
      codexSessionPromptActiveRef.current = true;
    }
    setError(readinessRecovery ? t(readinessRecovery.messageKey) : formatVoiceInputStartError(message));
    settingsRecoveryTabRef.current = readinessRecovery?.settingsTab ?? null;
    setSettingsRecoveryTab(readinessRecovery?.settingsTab ?? null);
    setMicrophoneNotice(null);
    setHasPasteError(false);
    setPasteErrorCode(null);
    setPermissionPrompt(null);
    setVoiceState('error');
    closingRef.current = false;
    retainFailedAudioIfEligible({
      permissionDenied: Boolean(readinessRecovery),
    });
    const showResult = await window.electronAPI.voiceInput.showGlobalOverlay();
    if (startAttemptIdRef.current !== failureAttemptId) return;
    if (!showResult.ok) {
      log.warn('show global voice input start failure overlay failed:', showResult.error);
    }
    if (!shouldPromptCodexSessionExpired && !readinessRecovery) {
      scheduleErrorClose();
    }
  }, [
    closeOverlay,
    formatVoiceInputStartError,
    requestCodexSessionExpiredPrompt,
    resetOverlayInteraction,
    restoreSystemAudioForRecording,
    scheduleErrorClose,
    setVoiceState,
    stopEngine,
    t,
  ]);

  const openReadinessSettings = useCallback(async () => {
    const tab = settingsRecoveryTab;
    if (!tab || openSettingsInFlightRef.current) return;
    openSettingsInFlightRef.current = true;
    try {
      await window.electronAPI.voiceInput.openSettings(tab);
    } catch (settingsError) {
      const ipcError = extractIpcError(settingsError);
      log.warn(
        'open voice input recovery settings failed:',
        ipcError?.message ?? (settingsError instanceof Error ? settingsError.message : String(settingsError)),
      );
      setError(t('voiceInputOverlay.settingsOpenFailed'));
    } finally {
      openSettingsInFlightRef.current = false;
    }
  }, [settingsRecoveryTab, t]);

  const cancelAndClose = useCallback(async (options?: { notice?: string; restorePasteTarget?: boolean }) => {
    if (cancelRequestedRef.current) return;
    invalidateCodexRecoveryPrompt();
    cancelRequestedRef.current = true;
    audioAccumulatorRef.current.clear();
    clearRetainedFailedAudio();
    suppressedStartErrorAttemptsRef.current.add(startAttemptIdRef.current);
    closingRef.current = true;
    invalidateStartAttempt();
    pasteAttemptIdRef.current += 1;
    resolveDoneWaiters();

    const runId = ownedRunIdRef.current ?? runIdRef.current;
    const pendingRun = pendingStartRunRef.current;
    pendingStartRunRef.current = null;
    const recordingId = recordingIdRef.current;
    recordingIdRef.current = null;
    runIdRef.current = null;
    ownedRunIdRef.current = null;
    if (runId) {
      void window.electronAPI.voiceInput.cancel({ runId })
        .catch(() => log.warn('global voice input cancel failed after local cancellation'));
    } else if (pendingRun) {
      void pendingRun.cancel()
        .catch(() => log.warn('global voice input cancel failed after local cancellation'));
    } else {
      void window.electronAPI.voiceInput.cancel(undefined)
        .catch(() => log.warn('global voice input cancel failed after local cancellation'));
    }
    void stopEngine()
      .catch(() => log.warn('global voice input device shutdown failed'))
      .then(() => restoreSystemAudioForRecording(recordingId));
    commitUsageStats();
    if (options?.notice) {
      setError(options.notice);
      setVoiceState('error');
      closingRef.current = false;
      cancelRequestedRef.current = false;
      scheduleErrorClose();
      return;
    }
    setVoiceState('done');
    await closeOverlayAndReset(
      options?.restorePasteTarget === false ? { restorePasteTarget: false } : undefined,
    );
  }, [
    closeOverlayAndReset,
    commitUsageStats,
    resolveDoneWaiters,
    restoreSystemAudioForRecording,
    scheduleErrorClose,
    stopEngine,
    invalidateCodexRecoveryPrompt,
    invalidateStartAttempt,
  ]);

  const failRecording = useCallback(async (message: string) => {
    if (stateRef.current !== 'listening') return;
    log.warn('global microphone capture interrupted:', message);
    const attemptId = startAttemptIdRef.current;
    const recordingId = recordingIdRef.current;
    const runId = ownedRunIdRef.current ?? runIdRef.current;
    const pendingRun = pendingStartRunRef.current;
    pendingStartRunRef.current = null;
    runIdRef.current = null;
    ownedRunIdRef.current = null;
    const recognizedText = (finalTextRef.current || draftTextRef.current).trim();
    if (recognizedText) {
      audioAccumulatorRef.current.clear();
      pendingPasteTextRef.current = recognizedText;
      setError(formatVoiceInputError(message, undefined, true));
      setPasteErrorCode('retained');
      setHasPasteError(true);
      if (!finalTextRef.current) {
        void window.electronAPI.voiceInput.recordOverlayHistory?.(recognizedText)
          .catch(() => log.warn('global voice history record failed'));
      }
    } else {
      setError(message);
    }
    setVoiceState('error');
    resolveDoneWaiters();
    try {
      const cancellation = runId
        ? window.electronAPI.voiceInput.cancel({ runId })
        : pendingRun
          ? pendingRun.cancel()
          : window.electronAPI.voiceInput.cancel(undefined);
      await Promise.all([stopEngine(), cancellation]);
    } catch {
      log.warn('global voice input cleanup failed after capture interruption');
    } finally {
      await restoreSystemAudioForRecording(recordingId);
      if (startAttemptIdRef.current === attemptId) commitUsageStats();
    }
    if (!recognizedText && startAttemptIdRef.current === attemptId) scheduleErrorClose();
  }, [
    formatVoiceInputError,
    closeOverlay,
    commitUsageStats,
    resolveDoneWaiters,
    restoreSystemAudioForRecording,
    scheduleErrorClose,
    setVoiceState,
    stopEngine,
  ]);

  const buildRefinementContext = useCallback((): DictationRefinementContext => {
    const settings = settingsRef.current;
    return buildBaseVoiceInputRefinementContext({
      settings,
      uiLanguage: i18n.resolvedLanguage ?? i18n.language ?? navigator.language,
    });
  }, [i18n.language, i18n.resolvedLanguage]);

  const formatMicrophoneStartError = useCallback((error: unknown): string => {
    if (isMicrophoneDeviceUnavailableError(error)) {
      return t(
        isSelectedMicrophoneUnavailableError(error)
          ? 'settings.voiceInput.microphone.errors.selectedUnavailable'
          : 'settings.voiceInput.microphone.errors.deviceUnavailable',
      );
    }
    return error instanceof Error ? error.message : String(error);
  }, [t]);

  const formatMicrophoneFallbackMessage = useCallback((): string => (
    t('settings.voiceInput.microphone.errors.fallbackToAuto')
  ), [t]);

  const lastKeepAliveConfigRef = useRef<string | null>(null);

  const prewarmFastActivationIfEnabled = useCallback((settings: ReturnType<typeof getVoiceInputSettings>) => {
    const configKey = `${settings.fastActivationEnabled ? 'on' : 'off'}|${settings.microphoneDeviceId ?? ''}`;
    if (lastKeepAliveConfigRef.current === configKey) return;
    lastKeepAliveConfigRef.current = configKey;
    if (!settings.fastActivationEnabled) {
      void disposeKeepAliveVoiceInputMicrophone('setting_disabled').catch(() => undefined);
      return;
    }
    const permission = window.electronAPI.voiceInput.getMicrophonePermissionCached();
    if (!permission.ok) return;
    void prewarmVoiceInputMicrophoneWithAutomaticFallback(
      {
        workletUrl,
        deviceId: settings.microphoneDeviceId ?? undefined,
        ...createVoiceInputAudioProfile(true),
      },
      () => {
        log.warn('fast activation selected microphone unavailable, prewarming automatic microphone');
      },
    ).catch((error) => {
      log.warn('fast activation microphone prewarm failed', {
        error: error instanceof Error ? error.message : String(error),
        workletUrl,
        hasDeviceId: Boolean(settings.microphoneDeviceId),
      });
    });
  }, []);

  const startRecording = useCallback(async () => {
    if (stateRef.current === 'listening' || stateRef.current === 'submitting' || stateRef.current === 'refining') {
      return;
    }
    const timeline = createVoiceInputStartupTimeline('overlay');
    startupTimelineRef.current = timeline;
    invalidateCodexRecoveryPrompt();
    clearErrorCloseTimer();
    resetOverlayInteraction();
    const attemptId = startAttemptIdRef.current + 1;
    startAttemptIdRef.current = attemptId;
    const recordingId = replaceRecordingId();
    createStartReadyState(attemptId);
    suppressedStartErrorAttemptsRef.current.delete(attemptId);
    pasteAttemptIdRef.current += 1;
    const settings = settingsRef.current;
    closingRef.current = false;
    cancelRequestedRef.current = false;
    await stopEngine();
    if (startAttemptIdRef.current !== attemptId) return;
    stopInFlightRef.current = false;
    setStopInFlight(false);
    const { elapsedMs } = timeline;

    setError(null);
    setCodexRecovery(null);
    setMicrophoneNotice(null);
    clearSpeakerFiltered();
    audioAccumulatorRef.current.clear();
    clearRetainedFailedAudio();
    setHasPasteError(false);
    setPasteErrorCode(null);
    setPermissionPrompt(null);
    setSettingsRecoveryTab(null);
    settingsRecoveryTabRef.current = null;
    openSettingsInFlightRef.current = false;
    setDraftText('');
    setFinalText('');
    setRefinementPreviewText('');
    draftTextRef.current = '';
    finalTextRef.current = '';
    rawTranscriptTextRef.current = '';
    useOriginalTextRef.current = null;
    pendingPasteTextRef.current = '';
    historyWriteRef.current = null;
    sentAudioMsRef.current = 0;
    silentAudioMsRef.current = 0;
    hasRecordingContentRef.current = false;
    hasCaptureSoundRef.current = null;
    terminalOutcomeRef.current = 'success';
    runIdRef.current = null;
    ownedRunIdRef.current = null;
    pendingStartRunRef.current = null;

    setVoiceState('listening');

    log.debug('global voice input bootstrap requested');

    const cueGate = createStartCueGate();
    startCueGateRef.current = cueGate;
    const cueEchoTracker = createStartCueEchoTracker();
    startCueEchoTrackerRef.current = cueEchoTracker;

    const capturePromise = startVoiceInputCaptureSession({
      label: 'global',
      workletUrl,
      deviceId: settings.microphoneDeviceId ?? undefined,
      fastActivationEnabled: settings.fastActivationEnabled,
      getRunId: () => runIdRef.current,
      setEngine: (engine) => {
        engineRef.current = engine;
      },
      isCurrentEngine: (engine) => startAttemptIdRef.current === attemptId && engineRef.current === engine,
      timeline,
      appendAudioChunk,
      onCaptureReady: () => cueGate.release(),
      onPcmCaptured: (pcm) => audioAccumulatorRef.current.append(pcm),
      onSoundDetected: () => { hasRecordingContentRef.current = true; },
      onSoundEvidenceAvailable: (hasSound) => { hasCaptureSoundRef.current = hasSound; },
      isInStartCueEchoWindow: () => cueEchoTracker.isInEchoWindow(),
      onInterrupted: (message) => {
        if (isActiveStartAttempt(attemptId)) void failRecording(message);
      },
      onStateChange: (event, details) => {
        const diagnostic = captureEventDiagnostic(event, details);
        if (diagnostic) {
          log.warn('global microphone capture failed', diagnostic);
        } else {
          log.debug('global microphone engine', event, captureEventDebugDetails(details));
        }
      },
      getFallbackMessage: formatMicrophoneFallbackMessage,
      onFallback: setMicrophoneNotice,
      formatStartError: formatMicrophoneStartError,
      elapsedMs,
    });

    const feedback = cueGate.released.then((play) => {
      if (!play || !settings.playInteractionSound) return;
      if (!isActiveStartAttempt(attemptId) || stateRef.current !== 'listening') return;
      timeline.mark('start_cue_released');
      cueEchoTracker.markCueStarted();
      return playVoiceInputStartCue().finally(() => {
        cueEchoTracker.markCueEnded();
      });
    });
    void capturePromise.then((capture) => { if (!capture.ok) cueGate.abandon(); });
    if (settings.muteSystemAudio && supportsSystemAudioMute()) {
      void muteSystemAudioForRecording(feedback, recordingId).then(() => timeline.mark('mute_finished'));
    } else {
      void feedback.catch(() => undefined);
    }
    let guards: Awaited<ReturnType<typeof resolveVoiceInputStartGuards>>;
    try {
      guards = await resolveVoiceInputStartGuards({ requireAccessibility: true });
    } catch (error) {
      if (isActiveStartAttempt(attemptId)) {
        const message = error instanceof Error ? error.message : String(error);
        resolveStartReadyState(attemptId, { ok: false, error: message });
        await failRecording(message);
      }
      return;
    }
    timeline.mark('checks_finished');
    log.info('global voice input start guards checked', {
      ok: guards.ok,
      failed: guards.ok ? undefined : guards.failed,
      permissionSource: guards.permissionSource,
      accessibilitySource: guards.accessibilitySource,
      readinessSource: guards.readinessSource,
      auth: guards.readiness.auth,
      elapsedMs: elapsedMs(),
    });
    if (!isActiveStartAttempt(attemptId)) {
      resolveStartReadyState(attemptId, { ok: false, error: 'Voice input start was cancelled.' });
      return;
    }
    if (!guards.permission.ok) {
      resolveStartReadyState(attemptId, { ok: false, error: t('voiceInputOverlay.permissionPrompts.microphone.message') });
      setError(t('voiceInputOverlay.permissionPrompts.microphone.message'));
      setPermissionPrompt('microphone');
      setVoiceState('done');
      closingRef.current = false;
      await stopEngine();
      await restoreSystemAudioForRecording(recordingId);
      return;
    }
    if (!guards.accessibility.ok) {
      resolveStartReadyState(attemptId, { ok: false, error: t('voiceInputOverlay.permissionPrompts.accessibility.message') });
      setError(t('voiceInputOverlay.permissionPrompts.accessibility.message'));
      setPermissionPrompt('accessibility');
      setVoiceState('done');
      closingRef.current = false;
      await stopEngine();
      await restoreSystemAudioForRecording(recordingId);
      return;
    }
    if (!guards.readiness.ok) {
      const error = guards.readiness.auth === 'codex'
        ? t('voiceInputOverlay.codexRequired')
        : t('voiceInputOverlay.apiKeyRequired');
      const authErrorReason = guards.readiness.authErrorReason;
      await showStartFailure(error, authErrorReason);
      resolveStartReadyState(attemptId, { ok: false, error });
      return;
    }

    const startResultPromise: Promise<StartVoiceInputResult> = window.electronAPI.voiceInput
      .start({
        recordingId,
        sourceLanguage: settings.language,
        refinementEnabled: settings.refinementEnabled,
        refinementContext: settings.refinementEnabled ? buildRefinementContext() : undefined,
        refinementCacheScope: VOICE_INPUT_REFINEMENT_CACHE_SCOPE,
      })
      .then((result) => {
        if (result.ok) timeline.mark('connection_ready');
        return result;
      })
      .catch((startError): StartVoiceInputResult => ({
        ok: false,
        error: startError instanceof Error ? startError.message : String(startError),
      }));
    const pendingRun = trackPendingVoiceInputRun(startResultPromise, (runId) =>
      window.electronAPI.voiceInput.cancel({ runId }),
    );
    pendingStartRunRef.current = pendingRun;
    const cancelPendingRun = () => {
      if (pendingStartRunRef.current === pendingRun) pendingStartRunRef.current = null;
      return pendingRun.cancel();
    };

    const captureStart = await capturePromise;
    if (!isActiveStartAttempt(attemptId)) {
      resolveStartReadyState(attemptId, { ok: false, error: 'Voice input start was cancelled.' });
      void cancelPendingRun().catch((error) => {
        log.warn('cancel pending global voice input start failed:', error instanceof Error ? error.message : String(error));
      });
      return;
    }
    if (!captureStart.ok) {
      if (captureStart.cancelled) {
        log.debug('global microphone start cancelled');
        resolveStartReadyState(attemptId, { ok: false, error: captureStart.error });
        startAttemptIdRef.current += 1;
        void cancelPendingRun().catch((error) => {
          log.warn('cancel pending global voice input start failed:', error instanceof Error ? error.message : String(error));
        });
        suppressedStartErrorAttemptsRef.current.delete(attemptId);
        await restoreSystemAudioForRecording(recordingId);
        if (startAttemptIdRef.current !== attemptId + 1) return;
        await closeOverlayAndReset();
        return;
      }
      log.warn('global microphone start failed:', captureStart.error);
      resolveStartReadyState(attemptId, { ok: false, error: captureStart.error });
      startAttemptIdRef.current += 1;
      void cancelPendingRun().catch((error) => {
        log.warn('cancel pending global voice input start failed:', error instanceof Error ? error.message : String(error));
      });
      suppressedStartErrorAttemptsRef.current.delete(attemptId);
      await restoreSystemAudioForRecording(recordingId);
      if (startAttemptIdRef.current !== attemptId + 1) return;
      if (captureStart.permissionDenied) {
        setError(t('voiceInputOverlay.permissionPrompts.microphone.message'));
        setPermissionPrompt('microphone');
        setVoiceState('done');
        closingRef.current = false;
        return;
      }
      setError(captureStart.error);
      setVoiceState('error');
      scheduleErrorClose();
      return;
    }

    if (!isActiveStartAttempt(attemptId)) {
      resolveStartReadyState(attemptId, { ok: false, error: 'Voice input start was cancelled.' });
      void cancelPendingRun().catch((error) => {
        log.warn('cancel pending global voice input start failed:', error instanceof Error ? error.message : String(error));
      });
      await stopEngine();
      await restoreSystemAudioForRecording(recordingId);
      return;
    }

    const result = await startResultPromise;
    if (!isActiveStartAttempt(attemptId)) {
      resolveStartReadyState(attemptId, { ok: false, error: result.ok ? 'Voice input start was cancelled.' : result.error });
      await cancelPendingRun().catch((error) => {
        log.warn('cancel pending global voice input start failed:', error instanceof Error ? error.message : String(error));
      });
      suppressedStartErrorAttemptsRef.current.delete(attemptId);
      return;
    }
    if (!result.ok) {
      if (pendingStartRunRef.current === pendingRun) pendingStartRunRef.current = null;
      await showStartFailure(result.error, result.authErrorReason);
      resolveStartReadyState(attemptId, result);
      suppressedStartErrorAttemptsRef.current.delete(attemptId);
      return;
    }

    pendingRun.claim();
    if (pendingStartRunRef.current === pendingRun) pendingStartRunRef.current = null;
    runIdRef.current = result.runId;
    ownedRunIdRef.current = result.runId;
    suppressedStartErrorAttemptsRef.current.delete(attemptId);
    captureStart.drainPendingChunks();
    resolveStartReadyState(attemptId, result);
  }, [
    appendAudioChunk,
    buildRefinementContext,
    clearErrorCloseTimer,
    clearSpeakerFiltered,
    closeOverlay,
    closeOverlayAndReset,
    createStartReadyState,
    failRecording,
    formatMicrophoneFallbackMessage,
    formatMicrophoneStartError,
    showStartFailure,
    isActiveStartAttempt,
    invalidateCodexRecoveryPrompt,
    muteSystemAudioForRecording,
    requestCodexSessionExpiredPrompt,
    replaceRecordingId,
    resetOverlayInteraction,
    resolveStartReadyState,
    restoreSystemAudioForRecording,
    scheduleErrorClose,
    setCodexRecovery,
    setVoiceState,
    stopEngine,
    t,
  ]);

  const codexRecoveryScope = codexAuthState.kind === 'reconnect-required'
    ? (codexAuthState.credentialScope ?? 'unknown')
    : (reconnectCredentialScope ?? codexRecovery?.scope ?? 'unknown');
  const codexRecoveryRecovered = Boolean(codexRecovery) && isChatGptConnectionConnected(codexAuthState, false);
  const codexRecoveryBusy =
    codexAuthState.kind === 'loading' ||
    codexAuthState.kind === 'login-pending' ||
    codexRecoveryCheck === 'checking';
  const handleCodexRecovery = useCallback(async () => {
    if (codexRecoveryBusy) return;
    if (codexRecoveryRecovered) {
      codexSessionPromptActiveRef.current = false;
      setCodexRecovery(null);
      void startRecording();
      return;
    }
    if (codexRecoveryCheck === 'failed') {
      await refreshCodexAuth();
      return;
    }
    if (codexRecoveryScope === 'system-shared') {
      try {
        const opened = await window.electronAPI.openChatGPTApp();
        if (!opened.success) setError(t('chatgptAuthRecovery.openAppFailed'));
      } catch {
        setError(t('chatgptAuthRecovery.openAppFailed'));
      }
      return;
    }
    await triggerCodexLogin();
  }, [codexRecoveryBusy, codexRecoveryCheck, codexRecoveryRecovered, codexRecoveryScope, refreshCodexAuth, startRecording, t, triggerCodexLogin]);

  const waitForDone = useCallback(() => {
    return new Promise<void>((resolve) => {
      doneWaitersRef.current.add(resolve);
      window.setTimeout(resolve, STOP_WAIT_TIMEOUT_MS);
    });
  }, []);

  const copyPendingText = useCallback(async () => {
    const text = (pendingPasteTextRef.current || finalTextRef.current || draftTextRef.current).trim();
    if (!text) {
      setVoiceState('done');
      await closeOverlayAndReset();
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch (copyError) {
      log.warn('copy failed after global paste failure:', copyError instanceof Error ? copyError.message : String(copyError));
      return;
    }
    try {
      const restoreResult = await window.electronAPI.voiceInput.restoreGlobalPasteTargetFocus();
      if (!restoreResult.ok) {
        log.warn('restore global paste target focus after copy failed:', restoreResult.error);
      }
    } catch (restoreError) {
      log.warn(
        'restore global paste target focus after copy failed:',
        restoreError instanceof Error ? restoreError.message : String(restoreError),
      );
    }
    await closeOverlayAndReset();
  }, [closeOverlayAndReset]);

  const openAccessibilitySettings = useCallback(async () => {
    try {
      const result = await window.electronAPI.voiceInput.openAccessibilitySettings();
      if (!result.ok) {
        log.warn('open accessibility settings failed:', result.error);
      }
    } catch (error) {
      log.warn('open accessibility settings failed:', error instanceof Error ? error.message : String(error));
    }
  }, []);

  const openMicrophonePermission = useCallback(async () => {
    try {
      const requestResult = await requestRendererMicrophonePermission();
      if (requestResult.ok) return;
      if (requestResult.status === 'device-unavailable') {
        await showStartFailure(t('settings.voiceInput.microphone.errors.deviceUnavailable'));
        return;
      }
      const settingsResult = await window.electronAPI.voiceInput.openMicrophoneSettings();
      if (!settingsResult.ok) {
        log.warn('open microphone settings failed:', settingsResult.error);
      }
    } catch (error) {
      log.warn('open microphone settings failed:', error instanceof Error ? error.message : String(error));
    }
  }, [showStartFailure, t]);

  const openPermissionPromptSettings = useCallback(() => {
    const prompt = permissionPrompt;
    if (!prompt) return;

    void closeOverlayAndReset().finally(() => {
      if (prompt === 'microphone') {
        void openMicrophonePermission();
        return;
      }
      void openAccessibilitySettings();
    });
  }, [closeOverlayAndReset, openAccessibilitySettings, openMicrophonePermission, permissionPrompt]);

  const showPasteFailure = useCallback(async (
    message: string,
    pasteAttemptId: number,
    errorCode?: string,
  ) => {
    if (pasteAttemptIdRef.current !== pasteAttemptId) return;
    resetOverlayInteraction();
    const normalizedCode = normalizePasteErrorCode(errorCode);
    if (normalizedCode === 'copiedToClipboard') {
      log.debug('global voice input copied to clipboard fallback:', message);
    } else {
      log.warn('global paste failed:', message);
    }
    setError(null);
    setHasPasteError(true);
    setPasteErrorCode(normalizedCode);
    setVoiceState('done');
    closingRef.current = false;
    const showResult = await window.electronAPI.voiceInput.showGlobalOverlay();
    if (pasteAttemptIdRef.current !== pasteAttemptId) return;
    if (!showResult.ok) {
      log.warn('show global paste failure overlay failed:', showResult.error);
    }
    if (normalizedCode === 'copiedToClipboard') {
      clearErrorCloseTimer();
      errorCloseTimerRef.current = window.setTimeout(() => {
        errorCloseTimerRef.current = null;
        void closeOverlay();
      }, OVERLAY_COPIED_CLOSE_MS);
    }
  }, [clearErrorCloseTimer, closeOverlay, resetOverlayInteraction, setVoiceState]);

  const pastePendingTextInBackground = useCallback((
    text: string,
    pasteAttemptId: number,
    hiddenPromise: Promise<unknown>,
    rawTranscriptText?: string,
  ) => {
    log.debug('global background paste started', {
      chars: text.length,
      rawTranscriptChars: rawTranscriptText?.length ?? 0,
      pasteAttemptId,
    });
    void window.electronAPI.voiceInput
      .pasteIntoFocusedTarget(text, rawTranscriptText)
      .then((pasteResult) => {
        if (pasteAttemptIdRef.current !== pasteAttemptId) return;
        if (pasteResult.ok) {
          log.debug('global background paste finished', { pasteAttemptId });
          void hiddenPromise.finally(() => {
            if (pasteAttemptIdRef.current === pasteAttemptId) resetHiddenOverlaySession();
          });
          return;
        }
        void showPasteFailure(pasteResult.error, pasteAttemptId, pasteResult.errorCode);
      })
      .catch((pasteError) => {
        const message = pasteError instanceof Error ? pasteError.message : String(pasteError);
        void showPasteFailure(message, pasteAttemptId);
      });
  }, [resetHiddenOverlaySession, showPasteFailure]);

  const useOriginalAndPaste = useCallback(() => {
    const runId = ownedRunIdRef.current;
    const text = rawTranscriptTextRef.current.trim();
    if (stateRef.current !== 'refining' || !runId || !text || cancelRequestedRef.current) return;

    useOriginalTextRef.current = text;
    ownedRunIdRef.current = null;
    stateRef.current = 'done';
    resolveDoneWaiters();
    void window.electronAPI.voiceInput.cancel({ runId }).catch((cancelError) => {
      log.warn('could not cancel refinement after choosing original text', cancelError);
    });
  }, [resolveDoneWaiters]);

  const stopAndPaste = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    const presentation = pasteAttemptIdRef.current;
    const isCurrentStop = () => pasteAttemptIdRef.current === presentation && !cancelRequestedRef.current;

    const settings = settingsRef.current;
    if (hasRecordingContentRef.current) setVoiceState('submitting');
    await drainAndStopEngine();
    if (hasCaptureSoundRef.current?.()) hasRecordingContentRef.current = true;
    if (!isCurrentStop()) return;
    void restoreSystemAudioAndMaybePlayEndCue(settings.playInteractionSound);
    if (!hasRecordingContentRef.current && !draftTextRef.current.trim() && !finalTextRef.current.trim()) {
      const silentAudioMs = silentAudioMsRef.current;
      const shouldPromptLongSilence = silentAudioMs >= LONG_SILENT_RECORDING_THRESHOLD_MS;
      const diagnostic = {
        stage: 'stop',
        reason: shouldPromptLongSilence ? 'long_silent_recording' : 'silent_recording',
        silentAudioMs,
        promptShown: shouldPromptLongSilence,
      };
      if (shouldPromptLongSilence) {
        log.warn('global voice input stopped after long silence without recognition', diagnostic);
        await cancelAndClose({ notice: t('voiceInputOverlay.noSoundDetectedCheckMicrophone') });
      } else {
        log.info('global silent recording ended without ASR finalization', diagnostic);
        await cancelAndClose();
      }
      return;
    }
    setVoiceState('submitting');

    let runId = runIdRef.current;
    if (!runId && startReadyRef.current) {
      const startReady = startReadyRef.current;
      const startResult = await waitForStartReadyWhileStopping(startReady);
      if (!isCurrentStop()) return;
      if (!startResult.ok) {
        if (settingsRecoveryTabRef.current) {
          commitUsageStats();
          closingRef.current = false;
          return;
        }
        invalidateStartAttempt();
        retainFailedAudioIfEligible();
        setError(formatVoiceInputStartError(startResult.error));
        setVoiceState('error');
        commitUsageStats();
        closingRef.current = false;
        scheduleErrorClose();
        return;
      }
      runId = startResult.runId;
      await drainAndStopEngine();
      if (!isCurrentStop()) return;
      await drainQueuedAudioToMain();
      if (!isCurrentStop()) return;
    }
    startAttemptIdRef.current += 1;
    runIdRef.current = null;
    if (!runId) {
      const pendingRun = pendingStartRunRef.current;
      pendingStartRunRef.current = null;
      if (pendingRun) {
        await pendingRun.cancel();
      } else {
        await window.electronAPI.voiceInput.cancel();
      }
      if (!isCurrentStop()) return;
      commitUsageStats();
    } else {
      const donePromise = waitForDone();
      stopInFlightRef.current = true;
      setStopInFlight(true);
      let result: Awaited<ReturnType<typeof window.electronAPI.voiceInput.stop>>;
      try {
        result = await window.electronAPI.voiceInput.stop();
      } finally {
        if (isCurrentStop()) {
          stopInFlightRef.current = false;
          setStopInFlight(false);
        }
      }
      if (!isCurrentStop()) return;
      if (!result.ok) {
        retainFailedAudioIfEligible();
        setError(result.error);
        setVoiceState('error');
        commitUsageStats();
        closingRef.current = false;
        return;
      }
      await donePromise;
      if (!isCurrentStop()) return;
      if (stateRef.current === 'error') {
        commitUsageStats();
        closingRef.current = false;
        return;
      }
    }

    if (!isCurrentStop()) return;
    const text = (useOriginalTextRef.current ?? (finalTextRef.current || draftTextRef.current)).trim();
    if (codexSessionPromptActiveRef.current && !text) {
      stateRef.current = 'done';
      setVoiceState('done');
      closingRef.current = false;
      window.setTimeout(commitUsageStats, 0);
      return;
    }

    if (!text) {
      stateRef.current = 'done';
      commitUsageStats();
      void closeOverlayAndReset();
      return;
    }
    audioAccumulatorRef.current.clear();
    clearRetainedFailedAudio();
    pendingPasteTextRef.current = text;
    const pasteAttemptId = pasteAttemptIdRef.current + 1;
    pasteAttemptIdRef.current = pasteAttemptId;

    stateRef.current = 'done';
    const deferOverlayCloseToMain =
      window.electronAPI.platform === 'linux' &&
      !window.electronAPI.voiceInput?.supportsGlobalShortcut;
    const hiddenPromise = deferOverlayCloseToMain
      ? Promise.resolve()
      : closeOverlay({ preservePasteTarget: true });
    pastePendingTextInBackground(text, pasteAttemptId, hiddenPromise, rawTranscriptTextRef.current || undefined);
    window.setTimeout(commitUsageStats, 0);
  }, [
    closeOverlay,
    closeOverlayAndReset,
    commitUsageStats,
    cancelAndClose,
    drainAndStopEngine,
    drainQueuedAudioToMain,
    formatVoiceInputStartError,
    invalidateStartAttempt,
    pastePendingTextInBackground,
    restoreSystemAudioAndMaybePlayEndCue,
    scheduleErrorClose,
    setVoiceState,
    t,
    waitForStartReadyWhileStopping,
    waitForDone,
  ]);

  useEffect(() => {
    return subscribeVoiceInputSettings((next) => {
      settingsRef.current = next;
      setShortcutLabel(formatVoiceInputShortcut(next.shortcut));
      prewarmFastActivationIfEnabled(next);
    });
  }, [prewarmFastActivationIfEnabled]);

  useEffect(() => {
    return window.electronAPI.voiceInput.onDictionaryLearningEvidence((payload) => {
      void adviseAndRecordVoiceInputDictionaryLearning({
        ...payload.evidence,
        context: {
          ...payload.evidence.context,
          uiLanguage: navigator.language,
          sourceLanguage: resolveBrowserVoiceInputLanguage(settingsRef.current.language),
        },
      });
      log.debug('global voice input dictionary learning evidence recorded', {
        beforeChars: payload.evidence.beforeText.length,
        afterChars: payload.evidence.afterText.length,
      });
    });
  }, []);

  useEffect(() => {
    let subscribed = true;
    const unsubscribe = window.electronAPI.voiceInput.onEvent((event) => {
      dispatchVoiceInputEvent(
        event,
        () => subscribed ? ownedRunIdRef.current : null,
        startReadyRef.current?.promise,
        handleEvent,
      );
    });
    function handleEvent(event: VoiceInputRendererEvent): void {
      switch (event.type) {
        case 'auth-required':
          codexSessionPromptActiveRef.current = requestCodexSessionExpiredPrompt(event.reason);
          break;
        case 'state':
          if (event.outcome) terminalOutcomeRef.current = event.outcome;
          if (closingRef.current && event.state === 'done') {
            stateRef.current = event.state;
            resolveDoneWaiters();
            runIdRef.current = null;
            ownedRunIdRef.current = null;
            break;
          }
          setVoiceState(event.state);
          if (event.state === 'done' || event.state === 'error') {
            resolveDoneWaiters();
            if (event.state === 'done') {
              runIdRef.current = null;
              ownedRunIdRef.current = null;
            }
          }
          break;
        case 'draft':
          if (event.text.trim()) hasRecordingContentRef.current = true;
          if (event.text.trim()) startupTimelineRef.current?.mark('first_transcript');
          draftTextRef.current = event.text;
          setDraftText(event.text);
          break;
        case 'submitted':
          if (event.text.trim()) hasRecordingContentRef.current = true;
          if (event.text.trim()) startupTimelineRef.current?.mark('first_transcript');
          finalTextRef.current = event.text;
          rawTranscriptTextRef.current = event.segment.basedOnText ?? event.text;
          setRefinementPreviewText('');
          setFinalText(event.text);
          audioAccumulatorRef.current.clear();
          clearRetainedFailedAudio();
          historyWriteRef.current = window.electronAPI.voiceInput.recordOverlayHistory?.(event.text)
            .catch(() => {
              log.warn('global voice history record failed');
              return null;
            }) ?? null;
          break;
        case 'refinement-preview':
          setRefinementPreviewText(event.text);
          break;
        case 'refined':
          finalTextRef.current = event.text;
          rawTranscriptTextRef.current = event.segment.basedOnText ?? rawTranscriptTextRef.current;
          setRefinementPreviewText('');
          if (!closingRef.current) {
            setFinalText(event.text);
          } else {
            resolveDoneWaiters();
          }
          const rawTranscript = rawTranscriptTextRef.current || undefined;
          void historyWriteRef.current?.then((receipt) => {
            if (receipt) return window.electronAPI.voiceInput.updateOverlayHistory?.(receipt, event.text, rawTranscript);
          }).catch(() => log.warn('global voice history refinement update failed'));
          break;
        case 'error': {
          log.warn('global voice input error:', event.message);
          terminalOutcomeRef.current = 'failed';
          const formattedMessage = formatVoiceInputError(event.message, event.code, event.transcriptKept);
          if (requestCodexSessionExpiredPrompt(formattedMessage)) {
            codexSessionPromptActiveRef.current = true;
          }
          const recognizedText = (finalTextRef.current || draftTextRef.current).trim();
          if (closingRef.current && recognizedText && !event.transcriptKept) {
            break;
          }
          setError(formattedMessage);
          if (recognizedText) {
            pendingPasteTextRef.current = recognizedText;
            setPasteErrorCode(event.transcriptKept ? 'retained' : 'failed');
            setHasPasteError(true);
            clearRetainedFailedAudio();
          } else {
            retainFailedAudioIfEligible();
          }
          setVoiceState('error');
          runIdRef.current = null;
          ownedRunIdRef.current = null;
          resolveDoneWaiters();
          if (!closingRef.current) {
            const recordingId = recordingIdRef.current;
            void stopEngine()
              .catch(() => log.warn('global voice input device shutdown failed'))
              .then(() => restoreSystemAudioForRecording(recordingId));
            if (recognizedText) audioAccumulatorRef.current.clear();
          }
          break;
        }
        case 'usage':
          if (closingRef.current) {
            window.setTimeout(() => recordVoiceInputRefinementUsage(event.refinement), 0);
          } else {
            recordVoiceInputRefinementUsage(event.refinement);
          }
          break;
        case 'speaker-filtered':
          showSpeakerFiltered();
          break;
        case 'timeline':
          if (
            event.event.type === 'refine_rejected' &&
            isCodexSessionExpiredError(event.event.reason)
          ) {
            codexSessionPromptActiveRef.current = requestCodexSessionExpiredPrompt(event.event.reason);
          }
          break;
      }
    }
    return () => {
      subscribed = false;
      unsubscribe();
    };
  }, [
    formatVoiceInputError,
    requestCodexSessionExpiredPrompt,
    resolveDoneWaiters,
    restoreSystemAudioForRecording,
    setVoiceState,
    showSpeakerFiltered,
    stopEngine,
  ]);

  useEffect(() => {
    const unsubscribe = window.electronAPI.voiceInput.onGlobalOverlayCommand((command: GlobalOverlayCommand) => {
      if (command.type === 'start') {
        void startRecording();
        return;
      }
      if (command.type === 'submit') {
        if (stateRef.current === 'error') {
          if (stopInFlightRef.current) return;
          if (codexRecoveryPromptPending) return;
          if (codexRecovery) {
            void handleCodexRecovery();
            return;
          }
          codexSessionPromptActiveRef.current = false;
          void startRecording();
          return;
        }
        void stopAndPaste();
        return;
      }
      if (command.type === 'cancel') {
        void cancelAndClose(
          command.restorePasteTarget === false ? { restorePasteTarget: false } : undefined,
        );
      }
    });
    window.electronAPI.voiceInput.notifyGlobalOverlayReady();
    return unsubscribe;
  }, [cancelAndClose, codexRecovery, codexRecoveryPromptPending, handleCodexRecovery, startRecording, stopAndPaste]);

  useEffect(() => {
    void window.electronAPI.voiceInput.prewarm({
      sourceLanguage: settingsRef.current.language,
      refinementEnabled: settingsRef.current.refinementEnabled,
    }).catch(() => undefined);
    void prewarmVoiceInputAudio(workletUrl).catch(() => undefined);
    prewarmFastActivationIfEnabled(settingsRef.current);
    if (import.meta.env.DEV) void prewarmVoiceInputBenchmarkFixture().catch(() => undefined);
  }, [prewarmFastActivationIfEnabled]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      void cancelAndClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [cancelAndClose]);

  const retryRecognition = useCallback(async () => {
    const retained = retainedFailedAudioRef.current;
    if (!retained || isRetainedFailedVoiceAudioExpired(retained)) {
      clearRetainedFailedAudio();
      await startRecording();
      return;
    }
    if (stateRef.current === 'listening' || stateRef.current === 'submitting' || stateRef.current === 'refining') {
      return;
    }
    clearErrorCloseTimer();
    resetOverlayInteraction();
    const attemptId = startAttemptIdRef.current + 1;
    startAttemptIdRef.current = attemptId;
    const recordingId = replaceRecordingId();
    createStartReadyState(attemptId);
    pasteAttemptIdRef.current += 1;
    const presentation = pasteAttemptIdRef.current;
    const isCurrentRetry = () => pasteAttemptIdRef.current === presentation && !cancelRequestedRef.current && startAttemptIdRef.current === attemptId;
    const settings = settingsRef.current;
    closingRef.current = true;
    cancelRequestedRef.current = false;
    retryingAudioRef.current = true;
    setError(null);
    setCodexRecovery(null);
    setMicrophoneNotice(null);
    clearSpeakerFiltered();
    setHasPasteError(false);
    setPasteErrorCode(null);
    setPermissionPrompt(null);
    setSettingsRecoveryTab(null);
    settingsRecoveryTabRef.current = null;
    setDraftText('');
    setFinalText('');
    setRefinementPreviewText('');
    draftTextRef.current = '';
    finalTextRef.current = '';
    rawTranscriptTextRef.current = '';
    useOriginalTextRef.current = null;
    pendingPasteTextRef.current = '';
    historyWriteRef.current = null;
    sentAudioMsRef.current = retained.durationMs;
    silentAudioMsRef.current = 0;
    hasRecordingContentRef.current = true;
    terminalOutcomeRef.current = 'success';
    runIdRef.current = null;
    ownedRunIdRef.current = null;
    setVoiceState('submitting');

    let result: StartVoiceInputResult;
    try {
      result = await window.electronAPI.voiceInput.start({
        recordingId,
        sourceLanguage: settings.language,
        refinementEnabled: settings.refinementEnabled,
        refinementContext: settings.refinementEnabled ? buildRefinementContext() : undefined,
        refinementCacheScope: VOICE_INPUT_REFINEMENT_CACHE_SCOPE,
      });
    } catch (startError) {
      result = {
        ok: false,
        error: startError instanceof Error ? startError.message : String(startError),
      };
    }
    if (!isCurrentRetry()) {
      resolveStartReadyState(attemptId, { ok: false, error: 'Voice input start was cancelled.' });
      if (result.ok) await window.electronAPI.voiceInput.cancel({ runId: result.runId }).catch(() => undefined);
      return;
    }
    if (!result.ok) {
      await showStartFailure(result.error, result.authErrorReason);
      resolveStartReadyState(attemptId, result);
      return;
    }

    runIdRef.current = result.runId;
    ownedRunIdRef.current = result.runId;
    resolveStartReadyState(attemptId, result);
    const streamed = await streamRetainedAudioToMain(retained, isCurrentRetry);
    if (!streamed || !isCurrentRetry()) return;
    runIdRef.current = null;

    const donePromise = waitForDone();
    stopInFlightRef.current = true;
    setStopInFlight(true);
    let stopResult: Awaited<ReturnType<typeof window.electronAPI.voiceInput.stop>>;
    try {
      stopResult = await window.electronAPI.voiceInput.stop();
    } finally {
      if (pasteAttemptIdRef.current === presentation && !cancelRequestedRef.current) {
        stopInFlightRef.current = false;
        setStopInFlight(false);
      }
    }
    if (!isCurrentRetry()) return;
    if (!stopResult.ok) {
      retainFailedAudioIfEligible();
      setError(formatVoiceInputStartError(stopResult.error));
      setVoiceState('error');
      commitUsageStats();
      closingRef.current = false;
      scheduleErrorClose();
      return;
    }
    await donePromise;
    if (!isCurrentRetry()) return;
    if (stateRef.current === 'error') {
      commitUsageStats();
      closingRef.current = false;
      scheduleErrorClose();
      return;
    }
    const text = (useOriginalTextRef.current ?? (finalTextRef.current || draftTextRef.current)).trim();
    if (!text) {
      stateRef.current = 'done';
      commitUsageStats();
      void closeOverlayAndReset();
      return;
    }
    clearRetainedFailedAudio();
    pendingPasteTextRef.current = text;
    const pasteAttemptId = pasteAttemptIdRef.current + 1;
    pasteAttemptIdRef.current = pasteAttemptId;
    stateRef.current = 'done';
    const deferOverlayCloseToMain =
      window.electronAPI.platform === 'linux' &&
      !window.electronAPI.voiceInput?.supportsGlobalShortcut;
    const hiddenPromise = deferOverlayCloseToMain
      ? Promise.resolve()
      : closeOverlay({ preservePasteTarget: true });
    pastePendingTextInBackground(text, pasteAttemptId, hiddenPromise, rawTranscriptTextRef.current || undefined);
    window.setTimeout(commitUsageStats, 0);
  }, [
    buildRefinementContext,
    clearErrorCloseTimer,
    clearRetainedFailedAudio,
    clearSpeakerFiltered,
    closeOverlay,
    closeOverlayAndReset,
    commitUsageStats,
    createStartReadyState,
    formatVoiceInputStartError,
    pastePendingTextInBackground,
    replaceRecordingId,
    resetOverlayInteraction,
    resolveStartReadyState,
    retainFailedAudioIfEligible,
    scheduleErrorClose,
    setVoiceState,
    showStartFailure,
    startRecording,
    waitForDone,
  ]);

  useEffect(() => {
    return () => {
      audioAccumulatorRef.current.clear();
      clearRetainedFailedAudio();
      if (closingRef.current) return;
      startAttemptIdRef.current += 1;
      resolveDoneWaiters();
      commitUsageStats();
      void stopEngine();
      void restoreSystemAudioForRecording();
      const pendingRun = pendingStartRunRef.current;
      pendingStartRunRef.current = null;
      if (runIdRef.current) {
        void window.electronAPI.voiceInput.cancel({ runId: runIdRef.current });
      } else if (pendingRun) {
        void pendingRun.cancel();
      } else {
        void window.electronAPI.voiceInput.cancel(undefined);
      }
    };
  }, [clearRetainedFailedAudio, commitUsageStats, resolveDoneWaiters, restoreSystemAudioForRecording, stopEngine]);

  const dragHandlers = useVoiceInputOverlayDrag();

  const hasPermissionPrompt = Boolean(permissionPrompt);
  const hasSettingsRecovery = Boolean(settingsRecoveryTab);
  const hasBlockingError = Boolean(error) && !hasPasteError && !hasPermissionPrompt;
  const displayText = hasPasteError
    ? pendingPasteTextRef.current || finalText || draftText
    : hasPermissionPrompt
      ? error ?? ''
    : finalText || draftText;
  const displayContent: ReactNode = refinementPreviewText && !hasPasteError && !hasPermissionPrompt
    ? buildRefinementPreviewText(rawTranscriptTextRef.current, refinementPreviewText)
    : displayText;
  const showTranscriptPointerHint = Boolean(displayText) && !hasBlockingError && !hasPasteError && !hasPermissionPrompt;

  useEffect(() => {
    const el = transcriptScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [displayText, refinementPreviewText, hasBlockingError, error]);
  const submitTooltip = shortcutLabel
    ? t('voiceInputOverlay.submitWithShortcut', { shortcut: shortcutLabel })
    : t('voiceInputOverlay.submit');
  const closeTooltip = t('voiceInputOverlay.closeWithShortcut', { shortcut: 'Esc' });
  const statusLabel = useMemo(() => {
    if (hasPermissionPrompt) return t('voiceInputOverlay.status.permissionRequired');
    if (pasteErrorCode === 'copiedToClipboard') return t('voiceInputOverlay.status.copiedToClipboard');
    if (pasteErrorCode === 'clipboardUnconfirmed') return t('voiceInputOverlay.status.clipboardUnconfirmed');
    if (pasteErrorCode === 'retained') return t('voiceInputOverlay.status.transcriptKept');
    if (hasPasteError) return t('voiceInputOverlay.status.inputFailed');
    if (hasBlockingError) return t('voiceInputOverlay.status.error');
    if ((state === 'submitting' || state === 'refining') && !showProcessing) return '';
    if (state === 'refining') return t('voiceInputOverlay.status.refining');
    if (state === 'submitting') return t('voiceInputOverlay.status.submitting');
    return t('voiceInputOverlay.status.listening');
  }, [hasBlockingError, hasPasteError, hasPermissionPrompt, pasteErrorCode, state, showProcessing, t]);
  const controlHint = (pasteErrorCode === 'permission' || permissionPrompt === 'accessibility')
    && usesMacProtectionOverride(window.electronAPI.platform, window.electronAPI.osRelease)
    ? t('macControlPermission.selectApp', { app: window.electronAPI.macPermissionAppName ?? 'Cindy' })
    : '';
  const pasteFailureHint = pasteErrorCode === 'retained'
    ? error ?? t('voiceInputOverlay.status.transcriptKept')
    : pasteErrorCode === 'appNotAllowed'
      ? t('voiceInputOverlay.pasteErrors.appNotAllowed', { app: window.electronAPI.macPermissionAppName ?? 'Cindy' })
      : (pasteErrorCode === 'permission' && controlHint) || t(getPasteErrorHintKey(pasteErrorCode));
  const permissionPromptHint = permissionPrompt &&
    ((permissionPrompt === 'accessibility' && controlHint) || t(`voiceInputOverlay.permissionPrompts.${permissionPrompt}.hint`));
  const transcriptClassName = hasPasteError || hasPermissionPrompt || hasSettingsRecovery
    ? 'min-h-[44px] max-h-[72px] cursor-default overflow-y-auto whitespace-pre-wrap break-words text-15 leading-6 text-[var(--cmd-palette-item-text)]'
    : 'h-[88px] cursor-default overflow-y-auto whitespace-pre-wrap break-words text-15 leading-6 text-[var(--cmd-palette-item-text)]';
  const showLiveMicWave = state === 'listening' && !hasBlockingError && !hasPasteError && !hasPermissionPrompt;

  return (
    <div
      className="flex h-screen w-screen select-none items-start justify-center bg-transparent p-[52px] text-13 text-[var(--cmd-palette-item-text)]"
      onPointerMove={actionTipsDisabled ? enableActionTips : undefined}
    >
      <div
        className="w-full rounded-xl border border-[var(--cmd-palette-border)] px-4 py-3 shadow-[shadow:var(--shadow-menu)] backdrop-blur"
        style={{ backgroundColor: 'color-mix(in srgb, var(--cmd-palette-bg) 95%, transparent)' }}
        {...dragHandlers}
      >
        <div className="mb-2 flex items-center gap-2 text-[var(--cmd-palette-item-meta)]">
          {hasBlockingError ? (
            <VoiceInputStatusErrorIcon />
          ) : pasteErrorCode === 'copiedToClipboard' ? (
            <Check className="h-4 w-4 text-[var(--cmd-palette-item-text)]" aria-hidden="true" />
          ) : showProcessing ? (
            <Spinner size={16} className="text-[var(--cmd-palette-item-text)]" />
          ) : (
            <VoiceInputMicWaveIcon
              active={showLiveMicWave}
              className="inline-flex h-4 w-4 text-[var(--cmd-palette-item-text)]"
            />
          )}
          <span className="font-medium text-[var(--cmd-palette-item-text)]">{statusLabel}</span>
          {speakerFiltered && !hasBlockingError && !hasPasteError && !hasPermissionPrompt && (
            <span className="min-w-0 truncate text-12">{t('voiceInputOverlay.speakerFiltered')}</span>
          )}
          <div className="ml-auto flex items-center gap-1">
            {state === 'refining' && !hasBlockingError && !hasPasteError && !hasPermissionPrompt ? (
              <Button
                variant="secondary"
                size="sm"
                compact
                tabIndex={-1}
                onFocus={preventOverlayButtonFocus}
                onPointerDown={(event) => {
                  beginOverlayButtonAction(event);
                  useOriginalAndPaste();
                }}
                onClick={suppressOverlayButtonClick}
              >
                {t('voiceInputOverlay.useOriginal')}
              </Button>
            ) : !hasBlockingError && !hasPasteError && !hasPermissionPrompt && (
              <Tip text={submitTooltip} side="bottom" delay={150} disabled={actionTipsDisabled}>
                <button
                  type="button"
                  aria-label={submitTooltip}
                  tabIndex={-1}
                  className="rounded-full p-1.5 text-[var(--cmd-palette-item-meta)] transition hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--cmd-palette-item-text)] active:scale-95 disabled:cursor-default disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-[var(--cmd-palette-item-meta)]"
                  disabled={state === 'submitting' || state === 'refining'}
                  onFocus={preventOverlayButtonFocus}
                  onPointerDown={(event) => {
                    beginOverlayButtonAction(event);
                    void stopAndPaste();
                  }}
                  onClick={suppressOverlayButtonClick}
                >
                  <Check className="h-3.5 w-3.5" />
                </button>
              </Tip>
            )}
            {!hasPermissionPrompt && (
              <Tip text={closeTooltip} side="bottom" delay={150} disabled={actionTipsDisabled}>
                <button
                  type="button"
                  aria-label={closeTooltip}
                  tabIndex={-1}
                  className="rounded-full p-1.5 text-[var(--cmd-palette-item-meta)] transition hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--cmd-palette-item-text)] active:scale-95"
                  onFocus={preventOverlayButtonFocus}
                  onPointerDown={(event) => {
                    beginOverlayButtonAction(event);
                    void cancelAndClose();
                  }}
                  onClick={suppressOverlayButtonClick}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </Tip>
            )}
          </div>
        </div>
        <VoiceInputPointerHintLayer
          ref={transcriptScrollRef}
          active={showTranscriptPointerHint}
          state={state}
          className={transcriptClassName}
        >
          {hasBlockingError ? (
            <div className="flex h-full flex-col items-center justify-center gap-3">
              <VoiceInputStatusNotice
                message={error!}
                className="w-full justify-start rounded-xl shadow-none"
                maxWidthClassName="max-w-none"
              />
              <div className="flex items-center gap-2">
                <Button
                  variant="cta"
                  size="lg"
                  type="button"
                  tabIndex={-1}
                  onFocus={preventOverlayButtonFocus}
                  onPointerDown={(event) => {
                    beginOverlayButtonAction(event);
                    void (codexRecovery
                      ? handleCodexRecovery()
                      : (canRetryRecognition && !hasSettingsRecovery)
                        ? retryRecognition()
                        : startRecording());
                  }}
                  onClick={suppressOverlayButtonClick}
                  disabled={stopInFlight || codexRecoveryBusy || codexRecoveryPromptPending}
                >
                  {codexRecovery
                    ? codexRecoveryRecovered
                      ? t('voiceInputOverlay.retry')
                      : t(codexRecoveryActionKey(
                          codexRecoveryScope,
                          codexRecoveryBusy ? 'checking' : codexRecoveryCheck,
                        ))
                    : (canRetryRecognition && !hasSettingsRecovery)
                      ? t('voiceInputOverlay.retryRecognition')
                      : t('voiceInputOverlay.retry')}
                </Button>
                {canRetryRecognition && !codexRecovery && !hasSettingsRecovery && (
                  <Button
                    variant="secondary"
                    size="lg"
                    type="button"
                    tabIndex={-1}
                    onFocus={preventOverlayButtonFocus}
                    onPointerDown={(event) => {
                      beginOverlayButtonAction(event);
                      void startRecording();
                    }}
                    onClick={suppressOverlayButtonClick}
                    disabled={stopInFlight}
                  >
                    {t('voiceInputOverlay.recordAgain')}
                  </Button>
                )}
              </div>
            </div>
          ) : displayText ? (
            displayContent
          ) : (
            <span className="text-[var(--cmd-palette-item-meta)]">{t('voiceInputOverlay.placeholder')}</span>
          )}
        </VoiceInputPointerHintLayer>
        {microphoneNotice && !hasBlockingError && !hasPasteError && !hasPermissionPrompt && (
          <div className="mt-2 text-12 leading-5 text-[var(--cmd-palette-item-meta)]">
            {microphoneNotice}
          </div>
        )}
        {hasPermissionPrompt && !hasPasteError && (
          <div className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
            <span className="min-w-0 text-12 leading-5 text-[var(--cmd-palette-item-meta)]">
              {permissionPromptHint}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="secondary"
                size="lg"
                type="button"
                tabIndex={-1}
                onFocus={preventOverlayButtonFocus}
                onPointerDown={(event) => {
                  beginOverlayButtonAction(event);
                  void cancelAndClose();
                }}
                onClick={suppressOverlayButtonClick}
                className="shrink-0"
              >
                {t('commonUi.confirmDialog.cancel')}
              </Button>
              <Button
                variant="cta"
                size="lg"
                type="button"
                tabIndex={-1}
                onFocus={preventOverlayButtonFocus}
                onPointerDown={(event) => {
                  beginOverlayButtonAction(event);
                  openPermissionPromptSettings();
                }}
                onClick={suppressOverlayButtonClick}
                className="shrink-0"
              >
                <Settings className="h-3.5 w-3.5" />
                {t('voiceInputOverlay.openPermissionSettings')}
              </Button>
            </div>
          </div>
        )}
        {hasSettingsRecovery && hasBlockingError && (
          <div className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
            <span className="min-w-0 text-12 leading-5 text-[var(--cmd-palette-item-meta)]">
              {t('voiceInputOverlay.settingsRecoveryHint')}
            </span>
            <Button
              variant="cta"
              size="lg"
              type="button"
              tabIndex={-1}
              onFocus={preventOverlayButtonFocus}
              onPointerDown={(event) => {
                beginOverlayButtonAction(event);
                void openReadinessSettings();
              }}
              onClick={suppressOverlayButtonClick}
              className="shrink-0"
            >
              <Settings className="h-3.5 w-3.5" />
              {t('voiceInputOverlay.openSettings')}
            </Button>
          </div>
        )}
        {hasPasteError && (
          <div className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
            <span className="min-w-0 text-12 leading-5 text-[var(--cmd-palette-item-meta)]">
              {pasteFailureHint}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {(pasteErrorCode === 'permission' || pasteErrorCode === 'appNotAllowed') && (
                <Button
                  variant="cta"
                  size="lg"
                  type="button"
                  tabIndex={-1}
                  onFocus={preventOverlayButtonFocus}
                  onPointerDown={(event) => {
                    beginOverlayButtonAction(event);
                    void openAccessibilitySettings();
                  }}
                  onClick={suppressOverlayButtonClick}
                  className="shrink-0"
                >
                  <Settings className="h-3.5 w-3.5" />
                  {t('voiceInputOverlay.openPermissionSettings')}
                </Button>
              )}
              <Button
                variant="secondary"
                size="lg"
                type="button"
                tabIndex={-1}
                onFocus={preventOverlayButtonFocus}
                onPointerDown={(event) => {
                  beginOverlayButtonAction(event);
                  void copyPendingText();
                }}
                onClick={suppressOverlayButtonClick}
                className="shrink-0"
              >
                <Copy className="h-3.5 w-3.5" />
                {t('voiceInputOverlay.copy')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function supportsSystemAudioMute(): boolean {
  const platform = window.electronAPI.platform;
  return platform === 'darwin' || platform === 'win32' || platform === 'linux';
}
