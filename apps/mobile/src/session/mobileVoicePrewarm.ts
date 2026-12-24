import {
  buildAsrRecognitionHints,
  hasAsrRecognitionHints,
  type AsrEvent,
  type AsrProvider,
} from '@cindy/voice-input-core';
import type { ApiFetchOptions } from '@/api/client';
import type { StoredMobileVoiceCredential } from '@/session/mobileVoiceCredentialStore';
import { createMobileAsrProvider } from '@/session/mobileRealtimeAsrProvider';
import { prewarmMobileRealtimeAudio } from '@/session/mobileRealtimeAudio';
import { readCachedMobileVoiceDictionary } from '@/session/mobileVoiceDictionaryCache';
import { getMobileVoiceInputHistoryForHost } from '@/session/mobileVoiceHistoryStore';
import { isMobileVoiceAsrRateLimitOrConcurrencyError } from '@/session/mobileVoiceInput';
import {
  CINDY_MANAGED_REFINER_PROVIDER,
  createMobileCindyVoiceCredential,
  MobileCindyVoiceRunContext,
} from '@/session/mobileCindyVoiceSession';
import { applyMobileVoiceInteractionSoundToCredential } from '@/session/mobileVoiceInteractionSoundStore';

export type PrewarmedMobileVoiceAsr = {
  credential: StoredMobileVoiceCredential;
  asr: AsrProvider;
  voiceContext: MobileCindyVoiceRunContext;
};

type PendingPrewarm = {
  deviceId: string;
  createdAt: number;
  cancelled: boolean;
  promise: Promise<PrewarmedMobileVoiceAsr | null>;
  expireTimer: ReturnType<typeof setTimeout>;
};

const PREWARM_MAX_AGE_MS = 15_000;

let pendingPrewarm: PendingPrewarm | null = null;

export function prewarmMobileVoiceStart(
  deviceId: string,
  options?: {
    getAccessToken: () => Promise<string | null>;
    refreshAccessToken: () => Promise<string | null>;
    apiFetch: <T>(path: string, options: Omit<ApiFetchOptions, 'token'>) => Promise<T>;
  },
): void {
  prewarmMobileRealtimeAudio();
  if (
    pendingPrewarm
    && pendingPrewarm.deviceId === deviceId
    && Date.now() - pendingPrewarm.createdAt < PREWARM_MAX_AGE_MS
  ) {
    return;
  }
  discardPendingPrewarm();
  const entry: PendingPrewarm = {
    deviceId,
    createdAt: Date.now(),
    cancelled: false,
    promise: Promise.resolve(null),
    expireTimer: setTimeout(() => {
      if (pendingPrewarm === entry) discardPendingPrewarm();
    }, PREWARM_MAX_AGE_MS),
  };
  entry.promise = buildPrewarm(deviceId, () => entry.cancelled, options);
  pendingPrewarm = entry;
}

export function takePrewarmedMobileVoiceAsr(
  deviceId: string,
): Promise<PrewarmedMobileVoiceAsr | null> | null {
  const entry = pendingPrewarm;
  if (!entry || entry.deviceId !== deviceId || Date.now() - entry.createdAt >= PREWARM_MAX_AGE_MS) {
    return null;
  }
  pendingPrewarm = null;
  clearTimeout(entry.expireTimer);
  return entry.promise.then((prewarmed) => {
    if (!prewarmed) return null;
    const credential = applyMobileVoiceInteractionSoundToCredential(prewarmed.credential, deviceId);
    return credential === prewarmed.credential ? prewarmed : { ...prewarmed, credential };
  });
}

export function discardPendingPrewarm(): void {
  const entry = pendingPrewarm;
  if (!entry) return;
  entry.cancelled = true;
  pendingPrewarm = null;
  clearTimeout(entry.expireTimer);
  void entry.promise
    .then((prewarmed) => prewarmed?.asr.stop())
    .catch(() => undefined);
}

async function buildPrewarm(
  deviceId: string,
  isCancelled: () => boolean,
  auth?: {
    getAccessToken: () => Promise<string | null>;
    refreshAccessToken: () => Promise<string | null>;
    apiFetch: <T>(path: string, options: Omit<ApiFetchOptions, 'token'>) => Promise<T>;
  },
): Promise<PrewarmedMobileVoiceAsr | null> {
  if (!auth || isCancelled()) return null;
  try {
    const credential = createMobileCindyVoiceCredential(deviceId);
    const voiceContext = new MobileCindyVoiceRunContext(
      auth.getAccessToken,
      auth.refreshAccessToken,
      auth.apiFetch,
      credential.settings?.language,
      CINDY_MANAGED_REFINER_PROVIDER,
    );
    const recentHistory = await getMobileVoiceInputHistoryForHost(
      deviceId,
      credential.settings?.voiceInputHistory,
    ).catch(() => undefined);
    if (isCancelled()) return null;
    const rawHints = buildAsrRecognitionHints({
      dictionaryEntries: readCachedMobileVoiceDictionary(deviceId),
      recentHistory,
      recentHistoryOrder: 'newest-first',
    });
    const provider = createMobileAsrProvider(credential, {
      connectionProvider: (providerId) => voiceContext.createAsrConnection(providerId),
      recognitionHints: hasAsrRecognitionHints(rawHints) ? rawHints : undefined,
    });
    const startPromise = provider.start();
    startPromise.catch(() => undefined);
    return { credential, voiceContext, asr: withPrewarmedStart(provider, startPromise) };
  } catch {
    return null;
  }
}

function withPrewarmedStart(provider: AsrProvider, startPromise: Promise<void>): AsrProvider {
  let firstStartConsumed = false;
  let prewarmSettled = false;
  let stopped = false;
  let transportDroppedWhileParked = false;
  let connectedWhileParked: number | null = null;
  let consumerCallback: ((event: AsrEvent) => void) | null = null;
  void startPromise.then(
    () => {
      prewarmSettled = true;
    },
    () => {
      prewarmSettled = true;
    },
  );
  provider.onEvent((event) => {
    if (consumerCallback) return;
    if (event.type === 'connected') {
      connectedWhileParked = event.at;
    } else if (event.type === 'disconnected' || event.type === 'error') {
      transportDroppedWhileParked = true;
      connectedWhileParked = null;
    }
  });
  return {
    start(): Promise<void> {
      if (!firstStartConsumed) {
        firstStartConsumed = true;
        const settledBeforeClaim = prewarmSettled;
        return startPromise.then(
          () => {
            if (stopped) throw new Error('Mobile prewarmed ASR provider stopped.');
            if (transportDroppedWhileParked) {
              transportDroppedWhileParked = false;
              return provider.start();
            }
            if (connectedWhileParked !== null) {
              const at = connectedWhileParked;
              connectedWhileParked = null;
              consumerCallback?.({ type: 'connected', at });
            }
            return undefined;
          },
          (error: unknown) => {
            if (stopped || isMobileVoiceAsrRateLimitOrConcurrencyError(error) || !settledBeforeClaim) {
              throw error;
            }
            return provider.start();
          },
        );
      }
      stopped = false;
      return provider.start();
    },
    async stop(): Promise<void> {
      stopped = true;
      await provider.stop();
    },
    appendAudio(chunk, trace): void {
      provider.appendAudio(chunk, trace);
    },
    flushAudio(): Promise<void> {
      return provider.flushAudio();
    },
    onEvent(callback): void {
      consumerCallback = callback;
      provider.onEvent(callback);
    },
    dispose(): Promise<void> {
      return provider.dispose?.() ?? Promise.resolve();
    },
    get recover(): (() => Promise<void>) | undefined {
      const innerRecover = provider.recover;
      if (typeof innerRecover !== 'function') return undefined;
      return () => innerRecover.call(provider);
    },
    get rotateSession(): (() => Promise<void>) | undefined {
      const innerRotate = provider.rotateSession;
      if (typeof innerRotate !== 'function') return undefined;
      return () => innerRotate.call(provider);
    },
  };
}

export const __testing = {
  reset(): void {
    discardPendingPrewarm();
  },
  hasPending(): boolean {
    return pendingPrewarm !== null;
  },
  withPrewarmedStart,
};
