import { AppState } from 'react-native';
import { getLocales } from 'expo-localization';
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from 'expo-audio';
import type { DictationRefinementContext, RetainedFailedVoiceAudio } from '@cindy/voice-input-core';
import type { ApiFetchOptions } from '@/api/client';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { classifySyncErrorCode } from '@/debug/syncErrorCode';
import { i18n } from '@/i18n';
import {
  CINDY_MANAGED_REFINER_PROVIDER,
  createMobileCindyVoiceCredential,
  MobileCindyVoiceRunContext,
} from '@/session/mobileCindyVoiceSession';
import { isMobileRealtimeAudioAvailable } from '@/session/mobileRealtimeAudio';
import { isMobileVoiceAsrRateLimitOrConcurrencyError } from '@/session/mobileVoiceInput';
import { createMobileSpeakerGate, warmMobileSpeakerFilter } from '@/session/mobileSpeakerFilter';
import {
  hydrateMobileSpokenLocale,
  recordObservedSpokenText,
  resolveMobileOnDeviceSpeechLocale,
} from '@/session/mobileSpokenLocaleStore';
import {
  createMobileVoiceControllerSession,
  type MobileVoiceControllerSession,
} from '@/session/mobileVoiceController';
import {
  hydrateMobileVoiceDictionary,
  refreshMobileVoiceDictionary,
} from '@/session/mobileVoiceDictionaryCache';
import {
  getMobileVoiceInputHistoryForHost,
  recordMobileVoiceInputHistoryForHost,
  updateMobileVoiceInputHistoryEntryForHost,
} from '@/session/mobileVoiceHistoryStore';
import {
  applyMobileVoiceInteractionSoundToCredential,
  beginMobileVoiceInteractionSoundRead,
  getMobileVoiceInteractionSoundScopeEpoch,
  hydrateMobileVoiceInteractionSounds,
  readCachedMobileVoiceInteractionSound,
} from '@/session/mobileVoiceInteractionSoundStore';
import {
  currentMobileVoiceUiLanguage,
  resolveMobileVoiceRefinementSourceLanguage,
} from '@/session/mobileVoiceLanguage';
import {
  discardPendingPrewarm,
  prewarmMobileVoiceStart,
  takePrewarmedMobileVoiceAsr,
} from '@/session/mobileVoicePrewarm';
import {
  resolveMobileVoiceRecordingPermission,
  waitForMobileVoiceAppActive,
} from '@/session/mobileVoiceStartup';
import { playMobileVoiceInputEndCue } from '@/session/mobileVoiceCue';
import {
  createMobileOnDeviceAsrProvider,
  warmOnDeviceSpeechAssets,
} from '@/session/mobileOnDeviceAsrProvider';
import type { HoldToTalkExternalActionKind, HoldToTalkOutcome } from './composerHoldToTalk';
import type { HoldToTalkHybridDriver, HoldToTalkOverlaySink } from './useComposerHoldToTalk';

const HOLD_SEND_CLOUD_FLUSH_BUDGET_MS = 900;
const HOLD_SEND_REFINEMENT_DEADLINE_MS = 2_000;
const HOLD_SEND_STABLE_WAIT_MS = 120;
const HOLD_EDIT_CLOUD_FLUSH_BUDGET_MS = 3_500;
const HOLD_INTERRUPT_CLOUD_FLUSH_BUDGET_MS = 250;
const HOLD_INTERRUPT_STABLE_WAIT_MS = 50;

type HoldDraft = { text: string; finalized: boolean; failed?: boolean };

function resolveHoldDraft(
  kind: 'send' | 'edit' | 'interrupted',
  { text, finalized, failed }: HoldDraft,
  overdueRefinement?: Promise<string | undefined>,
): HoldToTalkOutcome {
  if (!text) {
    if (kind === 'interrupted') return { kind: 'cancelled' };
    return failed ? { kind: 'failed', reason: 'recognition' } : { kind: 'empty' };
  }
  if (kind === 'interrupted') return { kind, text };
  if (kind !== 'send' || !finalized) return { kind: 'edit', text };
  return {
    kind: 'send',
    text,
    ...(overdueRefinement ? { lateRefinement: { submittedText: text, refinedText: overdueRefinement } } : {}),
  };
}

export type CreateMobileHybridHoldToTalkDriverOptions = {
  getDeviceId: () => string | null | undefined;
  getAccessToken: () => Promise<string | null>;
  refreshAccessToken: () => Promise<string | null>;
  apiFetch: <T>(path: string, options: Omit<ApiFetchOptions, 'token'>) => Promise<T>;
  openLink?: (deviceId: string) => Promise<unknown>;
  fetchVoiceDictionary?: Parameters<typeof refreshMobileVoiceDictionary>[1];
  buildRefinementContext?: () => DictationRefinementContext | undefined;
  onBeforeStart?: () => void;
  onSpeakerFiltered?: () => void;
  onRetainedFailedAudio?: (audio: RetainedFailedVoiceAudio) => void;
  onBackgroundEditRefined?: (input: { initialText: string; refinedText: string }) => void;
  onRefinementApplied?: (input: {
    draft: string;
    rawTranscriptText: string;
    refinedText: string;
    start: number;
    end: number;
    uiLanguage: string;
    sourceLanguage: string;
  }) => void;
  limitSeconds?: number;
};

export function createMobileHybridHoldToTalkDriver(
  options: CreateMobileHybridHoldToTalkDriverOptions,
): HoldToTalkHybridDriver {
  let runSeq = 0;
  let activeSession: MobileVoiceControllerSession | null = null;
  let backgroundStoppingSession: MobileVoiceControllerSession | null = null;
  let startPromise: Promise<HoldToTalkOutcome | null> | null = null;
  let stoppingSession: MobileVoiceControllerSession | null = null;
  let limitPausePromise: Promise<HoldDraft> | null = null;
  let permissionAbort: AbortController | null = null;
  let latestSettled = '';
  let latestPending = '';
  let latestLevel = 0;
  let latestPhase: 'preparing' | 'listening' | 'finishing' = 'preparing';
  let overlaySink: HoldToTalkOverlaySink | null = null;
  let finishPendingKind: HoldToTalkExternalActionKind | null = null;
  let overdueRefinement: Promise<string | undefined> | undefined;

  const readDraft = (finalDraft?: string, session?: MobileVoiceControllerSession): HoldDraft => {
    const finalText = finalDraft?.trim();
    const text = finalText || session?.currentDraft().trim() || `${latestSettled}${latestPending}`.trim();
    return { text, finalized: Boolean(finalText) };
  };

  const pushOverlay = (): void => {
    overlaySink?.update({
      settled: latestSettled,
      pending: latestPending,
      level: latestLevel,
      phase: latestPhase,
    });
  };

  const resetRunState = (): void => {
    activeSession = null;
    startPromise = null;
    limitPausePromise = null;
    stoppingSession = null;
    overlaySink = null;
    finishPendingKind = null;
    overdueRefinement = undefined;
    latestSettled = '';
    latestPending = '';
    latestLevel = 0;
    latestPhase = 'preparing';
  };

  const concludeRun = (kind: 'send' | 'edit' | 'interrupted', draft: HoldDraft): HoldToTalkOutcome => {
    const refinedText = overdueRefinement;
    resetRunState();
    return resolveHoldDraft(kind, draft, refinedText);
  };

  return {
    limitSeconds: options.limitSeconds ?? 180,
    start(overlay, readInteractionSound): Promise<HoldToTalkOutcome | null> {
      const seq = ++runSeq;
      const soundScopeEpoch = getMobileVoiceInteractionSoundScopeEpoch();
      permissionAbort?.abort();
      permissionAbort = new AbortController();
      const abortSignal = permissionAbort.signal;
      const previous = activeSession ?? stoppingSession;
      if (previous) {
        stoppingSession = null;
        activeSession = null;
        void previous.cancel().catch(() => undefined);
      }
      if (backgroundStoppingSession) {
        const previousBackground = backgroundStoppingSession;
        backgroundStoppingSession = null;
        void previousBackground.cancel().catch(() => undefined);
      }
      overlaySink = overlay;
      limitPausePromise = null;
      finishPendingKind = null;
      overdueRefinement = undefined;
      latestSettled = '';
      latestPending = '';
      latestLevel = 0;
      latestPhase = 'preparing';
      pushOverlay();

      const promise = (async (): Promise<HoldToTalkOutcome | null> => {
        const deviceId = options.getDeviceId()?.trim();
        if (!deviceId || !isMobileRealtimeAudioAvailable()) {
          return { kind: 'failed', reason: 'micUnavailable' };
        }
        options.onBeforeStart?.();
        warmMobileSpeakerFilter();
        prewarmMobileVoiceStart(deviceId, {
          getAccessToken: options.getAccessToken,
          refreshAccessToken: options.refreshAccessToken,
          apiFetch: options.apiFetch,
        });

        const permissionResult = await resolveMobileVoiceRecordingPermission({
          getPermission: getRecordingPermissionsAsync,
          requestPermission: requestRecordingPermissionsAsync,
          isRequestCurrent: () => runSeq === seq && !abortSignal.aborted,
          isAppActive: () => AppState.currentState === 'active',
          subscribeToAppState: (listener) => {
            const subscription = AppState.addEventListener('change', listener);
            return () => subscription.remove();
          },
          signal: abortSignal,
          waitForAppActive: () => waitForMobileVoiceAppActive({
            isAppActive: () => AppState.currentState === 'active',
            subscribe: (listener) => {
              const subscription = AppState.addEventListener('change', listener);
              return () => subscription.remove();
            },
            signal: abortSignal,
          }),
        });
        if (runSeq !== seq || abortSignal.aborted) return null;
        if (permissionResult === 'cancelled') {
          discardPendingPrewarm();
          resetRunState();
          return { kind: 'cancelled' };
        }
        if (permissionResult === 'denied') {
          discardPendingPrewarm();
          resetRunState();
          return { kind: 'failed', reason: 'micDenied' };
        }

        if (options.openLink) {
          void options.openLink(deviceId).catch(() => undefined);
        }
        if (options.fetchVoiceDictionary) {
          void refreshMobileVoiceDictionary(deviceId, options.fetchVoiceDictionary);
        }
        void hydrateMobileVoiceDictionary(deviceId).catch(() => undefined);
        void hydrateMobileSpokenLocale();
        void hydrateMobileVoiceInteractionSounds().catch(() => undefined);

        const prewarmedVoice = await (takePrewarmedMobileVoiceAsr(deviceId) ?? Promise.resolve(null));
        if (runSeq !== seq || abortSignal.aborted) {
          void prewarmedVoice?.asr.stop().catch(() => undefined);
          return null;
        }

        let localVoiceInputHistory: readonly string[] | undefined;
        void getMobileVoiceInputHistoryForHost(
          deviceId,
          prewarmedVoice?.credential.settings?.voiceInputHistory,
        ).then((history) => {
          localVoiceInputHistory = history;
        }, () => undefined);

        const credential = applyMobileVoiceInteractionSoundToCredential(
          prewarmedVoice?.credential ?? createMobileCindyVoiceCredential(deviceId),
          deviceId,
        );
        const defaultEndCue = credential.settings?.playInteractionSound === true;
        if (readInteractionSound) {
          const acceptSound = beginMobileVoiceInteractionSoundRead(deviceId);
          void readInteractionSound(deviceId).then(
            (enabled) => {
              if (soundScopeEpoch === getMobileVoiceInteractionSoundScopeEpoch() && typeof enabled === 'boolean') {
                acceptSound(enabled);
              }
            },
            (error) => {
              const errorCode = classifySyncErrorCode(error);
              mobileDebugLog(errorCode === 'SYNC_ABORTED' ? 'debug' : 'warn', 'voice', 'end cue settings read failed', {
                stage: 'get-settings', errorCode,
              });
            },
          );
        }
        const voiceContext = prewarmedVoice
          ? prewarmedVoice.voiceContext
          : new MobileCindyVoiceRunContext(
            options.getAccessToken,
            options.refreshAccessToken,
            options.apiFetch,
            credential.settings?.language,
            CINDY_MANAGED_REFINER_PROVIDER,
          );
        const appLanguage = i18n.language;
        const deviceLanguageTag = getLocales()[0]?.languageTag;
        const onDeviceSpeechLocale = resolveMobileOnDeviceSpeechLocale({
          appLanguage,
          deviceLanguageTag,
          recentHistory: prewarmedVoice?.credential.settings?.voiceInputHistory,
        });
        warmOnDeviceSpeechAssets(onDeviceSpeechLocale);

        const audioGate = createMobileSpeakerGate(() => {
          if (runSeq === seq) options.onSpeakerFiltered?.();
        });

        let latestDraftText = '';
        const session = createMobileVoiceControllerSession({
          credential,
          audioGate,
          requestedAt: Date.now(),
          ...(prewarmedVoice ? { asr: prewarmedVoice.asr } : {}),
          onDeviceAsr: createMobileOnDeviceAsrProvider({
            locale: onDeviceSpeechLocale,
            sampleRate: credential.asr.pcmSampleRate ?? 16_000,
          }),
          cloudFlushBudgetMs: HOLD_SEND_CLOUD_FLUSH_BUDGET_MS,
          connectionProvider: (providerId, signal) => voiceContext.createAsrConnection(providerId, signal),
          refinerTargetProvider: (providerId, targetOptions) =>
            voiceContext.createRefinerTarget(providerId, targetOptions),
          refineRequestBudget: () => voiceContext.refineRequestBudget(),
          maxSessionMs: () => voiceContext.maxSessionMs(),
          warmRefiner: (warmInput) => voiceContext.warmRefiner(warmInput),
          initialDraft: '',
          refinementContext: options.buildRefinementContext?.(),
          localVoiceInputHistory: () => localVoiceInputHistory,
          readCurrentDraft: () => latestDraftText,
          onDraftChanged: (draft) => {
            if (runSeq !== seq) return;
            latestDraftText = draft;
          },
          onLiveTranscript: ({ settled, pending }) => {
            if (runSeq !== seq) return;
            latestSettled = settled;
            latestPending = pending;
            if (latestPhase === 'preparing') latestPhase = 'listening';
            pushOverlay();
          },
          onAudioLevel: (level) => {
            if (runSeq !== seq) return;
            latestLevel = level;
            if (latestPhase === 'preparing') latestPhase = 'listening';
            pushOverlay();
          },
          onCloudTranscriptObserved: (text) => {
            recordObservedSpokenText(text, { appLanguage, deviceLanguageTag });
          },
          onStateChanged: (next) => {
            if (runSeq !== seq) return;
            if (next === 'listening') {
              latestPhase = 'listening';
              pushOverlay();
            } else if (next === 'submitting' || next === 'refining') {
              latestPhase = 'finishing';
              pushOverlay();
            }
          },
          onRetainedFailedAudio: (audio) => {
            if (runSeq === seq) options.onRetainedFailedAudio?.(audio);
          },
          onRefinementOverdue: (refinedText) => {
            if (runSeq === seq) overdueRefinement = refinedText;
          },
          onReadyForEndCue: () => {
            const cachedSound = soundScopeEpoch === getMobileVoiceInteractionSoundScopeEpoch()
              ? readCachedMobileVoiceInteractionSound(deviceId)
              : undefined;
            if (cachedSound ?? defaultEndCue) playMobileVoiceInputEndCue();
          },
          recordHistory: (text) => recordMobileVoiceInputHistoryForHost(deviceId, text),
          updateHistoryEntry: (entryId, text) =>
            updateMobileVoiceInputHistoryEntryForHost(deviceId, entryId, text),
          onRefinementApplied: (refinementInput) => {
            const uiLanguage = currentMobileVoiceUiLanguage();
            options.onRefinementApplied?.({
              ...refinementInput,
              uiLanguage,
              sourceLanguage: resolveMobileVoiceRefinementSourceLanguage(
                credential.settings?.language,
                uiLanguage,
              ),
            });
          },
        });

        activeSession = session;
        try {
          await session.start();
        } catch (error) {
          if (activeSession === session) activeSession = null;
          if (runSeq !== seq || abortSignal.aborted) return null;
          resetRunState();
          const localizedRateLimit = i18n.t('composer.voice.rateLimited');
          const rateLimited = isMobileVoiceAsrRateLimitOrConcurrencyError(error)
            || (error instanceof Error && error.message === localizedRateLimit);
          return { kind: 'failed', reason: rateLimited ? 'rateLimited' : 'recognition' };
        }

        if (runSeq !== seq || abortSignal.aborted) {
          if (activeSession === session) activeSession = null;
          await session.cancel().catch(() => undefined);
          return null;
        }
        return null;
      })();

      startPromise = promise;
      return promise;
    },

    async pauseForLimit(): Promise<void> {
      const seq = runSeq;
      if (limitPausePromise) {
        await limitPausePromise.catch(() => undefined);
        return;
      }
      if (!activeSession && startPromise) {
        await startPromise.catch(() => null);
      }
      if (runSeq !== seq) return;
      const session = activeSession;
      activeSession = null;
      stoppingSession = session;
      limitPausePromise = (async (): Promise<HoldDraft> => {
        if (!session) return readDraft();
        let finalDraft: string | undefined;
        try {
          finalDraft = await session.stop({ cloudFlushBudgetMs: HOLD_EDIT_CLOUD_FLUSH_BUDGET_MS });
        } catch {
          finalDraft = undefined;
        } finally {
          if (stoppingSession === session) stoppingSession = null;
        }
        if (runSeq !== seq) return { text: '', finalized: false };
        const draft = readDraft(finalDraft, session);
        latestSettled = draft.text;
        latestPending = '';
        latestLevel = 0;
        latestPhase = 'listening';
        pushOverlay();
        return { ...draft, failed: finalDraft === undefined };
      })();
      await limitPausePromise;
    },

    async finish(kind: HoldToTalkExternalActionKind): Promise<HoldToTalkOutcome> {
      const seq = runSeq;
      if (kind === 'limitReached') {
        await this.pauseForLimit?.();
        return { kind: 'cancelled' };
      }
      finishPendingKind = kind;

      const interruptedBeforeCapture = kind === 'interrupted' && !activeSession && !limitPausePromise && startPromise !== null;
      if (kind === 'cancel' || interruptedBeforeCapture || (kind === 'interrupted' && stoppingSession)) {
        const restored = kind === 'interrupted' && stoppingSession ? readDraft(undefined, stoppingSession) : null;
        runSeq += 1;
        permissionAbort?.abort();
        permissionAbort = null;
        const session = activeSession ?? stoppingSession;
        resetRunState();
        discardPendingPrewarm();
        const cancelling = session?.cancel().catch(() => undefined);
        if (restored) return resolveHoldDraft('interrupted', restored);
        await cancelling;
        return { kind: 'cancelled' };
      }

      if (limitPausePromise) {
        const draft = await limitPausePromise.catch(() => readDraft());
        if (runSeq !== seq) return { kind: 'cancelled' };
        return concludeRun(kind, draft);
      }

      if (!activeSession && startPromise) {
        const earlyOutcome = await startPromise.catch(() => null);
        if (runSeq !== seq) return { kind: 'cancelled' };
        if (earlyOutcome && !activeSession) {
          resetRunState();
          return earlyOutcome;
        }
      }

      const session = activeSession;
      activeSession = null;
      if (!session) {
        const draft = readDraft();
        resetRunState();
        return resolveHoldDraft(kind, draft);
      }

      if (kind === 'edit') {
        const currentText = (session.currentDraft() || `${latestSettled}${latestPending}`).trim();
        if (currentText) {
          resetRunState();
          backgroundStoppingSession = session;
          void session
            .stop({ cloudFlushBudgetMs: HOLD_EDIT_CLOUD_FLUSH_BUDGET_MS })
            .then((refinedDraft) => {
              if (backgroundStoppingSession === session) backgroundStoppingSession = null;
              if (runSeq !== seq) return;
              const refinedText = refinedDraft.trim();
              if (refinedText && refinedText !== currentText) {
                options.onBackgroundEditRefined?.({ initialText: currentText, refinedText });
              }
            })
            .catch(() => {
              if (backgroundStoppingSession === session) backgroundStoppingSession = null;
            });
          return { kind: 'edit', text: currentText };
        }
      }

      stoppingSession = session;
      latestPhase = 'finishing';
      pushOverlay();

      try {
        const stopOptions = kind === 'send'
          ? {
            cloudFlushBudgetMs: HOLD_SEND_CLOUD_FLUSH_BUDGET_MS,
            refinementDeadlineMs: HOLD_SEND_REFINEMENT_DEADLINE_MS,
            stableWaitMs: HOLD_SEND_STABLE_WAIT_MS,
          }
          : kind === 'interrupted'
            ? {
              interrupted: true,
              cloudFlushBudgetMs: HOLD_INTERRUPT_CLOUD_FLUSH_BUDGET_MS,
              refinementDeadlineMs: 0,
              stableWaitMs: HOLD_INTERRUPT_STABLE_WAIT_MS,
            }
            : {
              cloudFlushBudgetMs: HOLD_EDIT_CLOUD_FLUSH_BUDGET_MS,
            };
        const finalDraft = await session.stop(stopOptions);
        if (runSeq !== seq) return { kind: 'cancelled' };
        return concludeRun(kind, readDraft(finalDraft, session));
      } catch {
        if (runSeq !== seq) return { kind: 'cancelled' };
        const draft = readDraft(undefined, session);
        resetRunState();
        return resolveHoldDraft(kind, { ...draft, failed: true });
      } finally {
        if (stoppingSession === session) stoppingSession = null;
        if (runSeq === seq && finishPendingKind === kind) finishPendingKind = null;
      }
    },

    cancel(): void {
      runSeq += 1;
      permissionAbort?.abort();
      permissionAbort = null;
      const session = activeSession ?? stoppingSession;
      const backgroundSession = backgroundStoppingSession;
      backgroundStoppingSession = null;
      resetRunState();
      discardPendingPrewarm();
      if (session) {
        void session.cancel().catch(() => undefined);
      }
      if (backgroundSession) {
        void backgroundSession.cancel().catch(() => undefined);
      }
    },
  };
}
