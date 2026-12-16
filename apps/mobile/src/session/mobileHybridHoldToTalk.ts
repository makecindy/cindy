import { AppState } from 'react-native';
import { getLocales } from 'expo-localization';
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from 'expo-audio';
import type { DictationRefinementContext, RetainedFailedVoiceAudio } from '@cindy/voice-input-core';
import type { ApiFetchOptions } from '@/api/client';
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
const HOLD_SEND_REFINEMENT_DEADLINE_MS = 750;
const HOLD_SEND_STABLE_WAIT_MS = 120;
const HOLD_EDIT_CLOUD_FLUSH_BUDGET_MS = 3_500;
const HOLD_INTERRUPT_CLOUD_FLUSH_BUDGET_MS = 250;
const HOLD_INTERRUPT_STABLE_WAIT_MS = 50;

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
  let limitPausePromise: Promise<string> | null = null;
  let heldFinalText: string | null = null;
  let permissionAbort: AbortController | null = null;
  let latestSettled = '';
  let latestPending = '';
  let latestLevel = 0;
  let latestPhase: 'preparing' | 'listening' | 'finishing' = 'preparing';
  let overlaySink: HoldToTalkOverlaySink | null = null;
  let finishPendingKind: HoldToTalkExternalActionKind | null = null;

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
    heldFinalText = null;
    overlaySink = null;
    finishPendingKind = null;
    latestSettled = '';
    latestPending = '';
    latestLevel = 0;
    latestPhase = 'preparing';
  };

  return {
    limitSeconds: options.limitSeconds ?? 180,
    start(overlay: HoldToTalkOverlaySink): Promise<HoldToTalkOutcome | null> {
      const seq = ++runSeq;
      permissionAbort?.abort();
      permissionAbort = new AbortController();
      const abortSignal = permissionAbort.signal;
      if (activeSession) {
        const previous = activeSession;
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
      heldFinalText = null;
      finishPendingKind = null;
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
        if (runSeq !== seq || abortSignal.aborted) {
          discardPendingPrewarm();
          return null;
        }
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

        const credential = prewarmedVoice?.credential ?? createMobileCindyVoiceCredential(deviceId);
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
          connectionProvider: (providerId) => voiceContext.createAsrConnection(providerId),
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
          onReadyForEndCue: credential.settings?.playInteractionSound
            ? playMobileVoiceInputEndCue
            : undefined,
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
      if (!session) {
        heldFinalText = `${latestSettled}${latestPending}`.trim();
        return;
      }
      const pausing = (async (): Promise<string> => {
        try {
          const finalDraft = await session.stop({
            cloudFlushBudgetMs: HOLD_EDIT_CLOUD_FLUSH_BUDGET_MS,
          });
          const text = (finalDraft || `${latestSettled}${latestPending}`).trim();
          if (runSeq === seq) {
            heldFinalText = text;
            latestSettled = text;
            latestPending = '';
            latestLevel = 0;
            latestPhase = 'listening';
            pushOverlay();
          }
          return text;
        } catch {
          const salvaged = (session.currentDraft() || `${latestSettled}${latestPending}`).trim();
          if (runSeq === seq) {
            heldFinalText = salvaged;
            latestSettled = salvaged;
            latestPending = '';
            latestLevel = 0;
            latestPhase = 'listening';
            pushOverlay();
          }
          return salvaged;
        }
      })();
      limitPausePromise = pausing;
      await pausing;
    },

    async finish(kind: HoldToTalkExternalActionKind): Promise<HoldToTalkOutcome> {
      const seq = runSeq;
      if (kind === 'limitReached') {
        await this.pauseForLimit?.();
        return { kind: 'cancelled' };
      }
      finishPendingKind = kind;

      if (kind === 'cancel') {
        runSeq += 1;
        permissionAbort?.abort();
        permissionAbort = null;
        const session = activeSession;
        resetRunState();
        discardPendingPrewarm();
        if (session) await session.cancel().catch(() => undefined);
        return { kind: 'cancelled' };
      }

      if (limitPausePromise) {
        const pausedText = await limitPausePromise.catch(() => '');
        if (runSeq !== seq) return { kind: 'cancelled' };
        const text = (pausedText || heldFinalText || `${latestSettled}${latestPending}`).trim();
        resetRunState();
        if (!text) return kind === 'interrupted' ? { kind: 'cancelled' } : { kind: 'empty' };
        return kind === 'send'
          ? { kind: 'send', text }
          : kind === 'edit'
            ? { kind: 'edit', text }
            : { kind: 'interrupted', text };
      }

      if (heldFinalText !== null) {
        const text = heldFinalText.trim();
        resetRunState();
        if (!text) return kind === 'interrupted' ? { kind: 'cancelled' } : { kind: 'empty' };
        return kind === 'send'
          ? { kind: 'send', text }
          : kind === 'edit'
            ? { kind: 'edit', text }
            : { kind: 'interrupted', text };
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
        const fallbackText = `${latestSettled}${latestPending}`.trim();
        resetRunState();
        if (!fallbackText) return kind === 'interrupted' ? { kind: 'cancelled' } : { kind: 'empty' };
        return kind === 'send'
          ? { kind: 'send', text: fallbackText }
          : kind === 'edit'
            ? { kind: 'edit', text: fallbackText }
            : { kind: 'interrupted', text: fallbackText };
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
              cloudFlushBudgetMs: HOLD_INTERRUPT_CLOUD_FLUSH_BUDGET_MS,
              refinementDeadlineMs: 0,
              stableWaitMs: HOLD_INTERRUPT_STABLE_WAIT_MS,
            }
            : {
              cloudFlushBudgetMs: HOLD_EDIT_CLOUD_FLUSH_BUDGET_MS,
            };
        const finalDraft = await session.stop(stopOptions);
        if (runSeq !== seq) return { kind: 'cancelled' };
        const text = (finalDraft || `${latestSettled}${latestPending}`).trim();
        resetRunState();
        if (!text) return kind === 'interrupted' ? { kind: 'cancelled' } : { kind: 'empty' };
        return kind === 'send'
          ? { kind: 'send', text }
          : kind === 'edit'
            ? { kind: 'edit', text }
            : { kind: 'interrupted', text };
      } catch {
        if (runSeq !== seq) return { kind: 'cancelled' };
        const salvaged = (session.currentDraft() || `${latestSettled}${latestPending}`).trim();
        resetRunState();
        if (salvaged) {
          return kind === 'send'
            ? { kind: 'send', text: salvaged }
            : kind === 'edit'
              ? { kind: 'edit', text: salvaged }
              : { kind: 'interrupted', text: salvaged };
        }
        return kind === 'interrupted'
          ? { kind: 'cancelled' }
          : { kind: 'failed', reason: 'recognition' };
      } finally {
        if (runSeq === seq && finishPendingKind === kind) finishPendingKind = null;
      }
    },

    cancel(): void {
      runSeq += 1;
      permissionAbort?.abort();
      permissionAbort = null;
      const session = activeSession;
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
