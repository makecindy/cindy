import { AppState } from 'react-native';
import { getLocales } from 'expo-localization';

import type { RetainedFailedVoiceAudio } from '@cindy/voice-input-core';

import { i18n } from '@/i18n';
import type { AskCardAuth } from '@/session/askCardAuth';
import {
  CINDY_MANAGED_REFINER_PROVIDER,
  createMobileCindyVoiceCredential,
  MobileCindyVoiceRunContext,
} from '@/session/mobileCindyVoiceSession';
import {
  createMobileOnDeviceAsrProvider,
  warmOnDeviceSpeechAssets,
} from '@/session/mobileOnDeviceAsrProvider';
import {
  hydrateMobileSpokenLocale,
  recordObservedSpokenText,
  resolveMobileOnDeviceSpeechLocale,
} from '@/session/mobileSpokenLocaleStore';
import { hydrateMobileVoiceInteractionSounds } from '@/session/mobileVoiceInteractionSoundStore';
import {
  createMobileVoiceControllerSession,
  replayMobileVoiceAudio,
} from '@/session/mobileVoiceController';
import { playMobileVoiceInputEndCue } from '@/session/mobileVoiceCue';
import {
  mobileVoiceMicPermissionError,
  mobileVoiceRealtimeAudioUnavailableError,
  type MobileVoiceSelection,
} from '@/session/mobileVoiceInput';
import { isMobileRealtimeAudioAvailable } from '@/session/mobileRealtimeAudio';
import { createMobileSpeakerGate } from '@/session/mobileSpeakerFilter';
import { resolveMobileVoiceRecordingPermission } from '@/session/mobileVoiceStartup';

type AppStateListener = (state: string) => void;

export class AskCardVoiceCancelledError extends Error {
  constructor() {
    super(i18n.t('composer.voice.cancelled'));
    this.name = 'AskCardVoiceCancelledError';
  }
}

export function isAskCardVoiceCancelled(error: unknown): boolean {
  return error instanceof AskCardVoiceCancelledError;
}

export async function startAskCardDictation(input: {
  deviceId: string;
  signal?: AbortSignal;
  getAccessToken: () => Promise<string | null>;
  refreshAccessToken: () => Promise<string | null>;
  apiFetch: AskCardAuth['apiFetch'];
  isAppActive?: () => boolean;
  subscribeToAppState?: (listener: AppStateListener) => () => void;
  getText: () => string;
  setText: (value: string, selection?: MobileVoiceSelection) => void;
  getSelection: () => MobileVoiceSelection;
  onPermissionPromptChange?: (pending: boolean) => void;
  onListening: () => void;
  onRunCreated?: (run: { stop: () => Promise<void>; cancel: () => Promise<void> }) => void;
  onError: (message: string) => void;
  onSpeakerFiltered?: () => void;
  onRetainedFailedAudio?: (audio: RetainedFailedVoiceAudio) => void;
}): Promise<{ stop: () => Promise<void>; cancel: () => Promise<void> }> {
  const requestedAt = Date.now();
  if (!isMobileRealtimeAudioAvailable()) {
    throw new Error(mobileVoiceRealtimeAudioUnavailableError());
  }
  const { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } = await import('expo-audio');
  const isAppActive = input.isAppActive ?? (() => AppState.currentState === 'active');
  const subscribeToAppState = input.subscribeToAppState ?? ((listener: AppStateListener) => {
    const subscription = AppState.addEventListener('change', (state) => listener(state));
    return () => subscription.remove();
  });
  const abort = new AbortController();
  const forwardAbort = () => abort.abort();
  if (input.signal?.aborted) throw new AskCardVoiceCancelledError();
  input.signal?.addEventListener('abort', forwardAbort, { once: true });
  try {
    const permission = await resolveMobileVoiceRecordingPermission({
      getPermission: getRecordingPermissionsAsync,
      requestPermission: async () => {
        input.onPermissionPromptChange?.(true);
        try {
          return await requestRecordingPermissionsAsync();
        } finally {
          input.onPermissionPromptChange?.(false);
        }
      },
      isRequestCurrent: () => !abort.signal.aborted,
      isAppActive,
      subscribeToAppState,
      signal: abort.signal,
      waitForAppActive: () => waitUntilActive(isAppActive, subscribeToAppState, abort.signal),
    });
    if (abort.signal.aborted) throw new AskCardVoiceCancelledError();
    if (permission === 'denied') throw new Error(mobileVoiceMicPermissionError());
    if (permission !== 'granted') throw new AskCardVoiceCancelledError();
  } finally {
    input.signal?.removeEventListener('abort', forwardAbort);
  }

  await Promise.all([
    hydrateMobileVoiceInteractionSounds().catch(() => undefined),
    hydrateMobileSpokenLocale(),
  ]);
  const deviceLanguageTag = getLocales()[0]?.languageTag;
  const onDeviceSpeechLocale = resolveMobileOnDeviceSpeechLocale({
    appLanguage: i18n.language,
    deviceLanguageTag,
  });
  if (input.signal?.aborted) throw new AskCardVoiceCancelledError();
  warmOnDeviceSpeechAssets(onDeviceSpeechLocale);
  const credential = createMobileCindyVoiceCredential(input.deviceId);
  const voiceContext = new MobileCindyVoiceRunContext(
    input.getAccessToken,
    input.refreshAccessToken,
    input.apiFetch as ConstructorParameters<typeof MobileCindyVoiceRunContext>[2],
    credential.settings?.language,
    CINDY_MANAGED_REFINER_PROVIDER,
  );
  const audioGate = createMobileSpeakerGate(input.onSpeakerFiltered).catch(() => undefined);
  const initialDraft = input.getText();
  const session = createMobileVoiceControllerSession({
    credential,
    audioGate,
    requestedAt,
    onDeviceAsr: createMobileOnDeviceAsrProvider({
      locale: onDeviceSpeechLocale,
      sampleRate: credential.asr.pcmSampleRate ?? 16_000,
    }),
    onCloudTranscriptObserved: (text) => {
      recordObservedSpokenText(text, { appLanguage: i18n.language, deviceLanguageTag });
    },
    connectionProvider: (providerId, signal) => voiceContext.createAsrConnection(providerId, signal),
    refinerTargetProvider: (providerId, options) => voiceContext.createRefinerTarget(providerId, options),
    warmRefiner: (request) => voiceContext.warmRefiner(request),
    refineRequestBudget: () => voiceContext.refineRequestBudget(),
    initialDraft,
    initialSelection: input.getSelection(),
    readCurrentDraft: input.getText,
    onDraftChanged: (text, selection) => input.setText(text, selection),
    onStateChanged: (state) => {
      if (state === 'listening') input.onListening();
    },
    onError: input.onError,
    onRetainedFailedAudio: input.onRetainedFailedAudio,
    onReadyForEndCue: credential.settings?.playInteractionSound ? playMobileVoiceInputEndCue : undefined,
  });
  let cancelling: Promise<void> | undefined;
  const run = {
    stop: () => session.stop().then(() => undefined),
    cancel: () => cancelling ??= session.cancel(),
  };
  if (!isAppActive() && AppState.currentState === 'inactive') {
    await waitUntilActive(isAppActive, subscribeToAppState, input.signal ?? abort.signal);
  }
  if (input.signal?.aborted || !isAppActive()) throw new AskCardVoiceCancelledError();
  input.onRunCreated?.(run);
  try {
    await session.start();
  } catch (error) {
    await run.cancel().catch(() => undefined);
    throw error;
  }
  if (input.signal?.aborted) {
    await run.cancel().catch(() => undefined);
    throw new AskCardVoiceCancelledError();
  }
  return run;
}

export async function replayAskCardDictation(input: {
  deviceId: string;
  audio: RetainedFailedVoiceAudio;
  signal?: AbortSignal;
  getAccessToken: () => Promise<string | null>;
  refreshAccessToken: () => Promise<string | null>;
  apiFetch: AskCardAuth['apiFetch'];
  getText: () => string;
  setText: (value: string, selection?: MobileVoiceSelection) => void;
  getSelection: () => MobileVoiceSelection;
  onError: (message: string) => void;
}): Promise<void> {
  const credential = createMobileCindyVoiceCredential(input.deviceId);
  const voiceContext = new MobileCindyVoiceRunContext(
    input.getAccessToken,
    input.refreshAccessToken,
    input.apiFetch as ConstructorParameters<typeof MobileCindyVoiceRunContext>[2],
    credential.settings?.language,
    CINDY_MANAGED_REFINER_PROVIDER,
  );
  await replayMobileVoiceAudio({
    audio: input.audio,
    signal: input.signal,
    credential,
    requestedAt: Date.now(),
    connectionProvider: (providerId, signal) => voiceContext.createAsrConnection(providerId, signal),
    refinerTargetProvider: (providerId, options) => voiceContext.createRefinerTarget(providerId, options),
    warmRefiner: (request) => voiceContext.warmRefiner(request),
    refineRequestBudget: () => voiceContext.refineRequestBudget(),
    initialDraft: input.getText(),
    initialSelection: input.getSelection(),
    readCurrentDraft: input.getText,
    onDraftChanged: (text, selection) => input.setText(text, selection),
    onError: input.onError,
  });
}

function waitUntilActive(
  isAppActive: () => boolean,
  subscribe: (listener: AppStateListener) => () => void,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (isAppActive()) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    const unsubscribe = subscribe((state) => {
      if (state !== 'active' && !isAppActive()) return;
      unsubscribe();
      resolve(true);
    });
    signal.addEventListener('abort', () => {
      unsubscribe();
      reject(new AskCardVoiceCancelledError());
    }, { once: true });
  });
}
