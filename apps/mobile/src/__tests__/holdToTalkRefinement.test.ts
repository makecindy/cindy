import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AsrEvent, RefinementResult } from '@cindy/voice-input-core';
import { resolveHoldToTalkAction } from '@/session/composerHoldToTalk';
import { createMobileHybridHoldToTalkDriver } from '@/session/mobileHybridHoldToTalk';

const speech = vi.hoisted(() => ({
  emit: (_event: AsrEvent) => {},
  polishMs: 0,
}));

vi.mock('react-native', () => ({ AppState: { currentState: 'active' } }));
vi.mock('expo-audio', () => ({ getRecordingPermissionsAsync: vi.fn(), requestRecordingPermissionsAsync: vi.fn() }));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-US' }] }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => undefined },
}));
vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: async () => null, setSecureItem: async () => undefined, deleteSecureItem: async () => undefined,
}));
vi.mock('@/i18n', () => ({ i18n: { language: 'en', t: (key: string) => key } }));
vi.mock('@/session/mobileCindyVoiceSession', () => ({ CINDY_MANAGED_REFINER_PROVIDER: 'cindy-managed' }));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  isMobileRealtimeAudioAvailable: () => true,
  startMobileRealtimeAudio: async () => async () => undefined,
}));
vi.mock('@/session/mobileSpeakerFilter', () => ({ createMobileSpeakerGate: () => undefined, warmMobileSpeakerFilter: vi.fn() }));
vi.mock('@/session/mobileOnDeviceAsrProvider', () => ({ createMobileOnDeviceAsrProvider: () => null, warmOnDeviceSpeechAssets: vi.fn() }));
vi.mock('@/session/mobileVoiceCue', () => ({ playMobileVoiceInputEndCue: vi.fn() }));
vi.mock('@/session/mobileVoiceStartup', () => ({ resolveMobileVoiceRecordingPermission: async () => 'granted' }));
vi.mock('@/session/mobileVoicePrewarm', () => ({
  prewarmMobileVoiceStart: vi.fn(),
  discardPendingPrewarm: vi.fn(),
  takePrewarmedMobileVoiceAsr: async () => ({
    credential: { asr: {}, refiner: {}, settings: {} },
    voiceContext: { refineRequestBudget: () => undefined, maxSessionMs: () => undefined },
    asr: {
      onEvent: (callback: (event: AsrEvent) => void) => { speech.emit = callback; },
      start: async () => speech.emit({ type: 'connected', at: Date.now() }),
      stop: async () => undefined,
      appendAudio: () => undefined,
      flushAudio: async () => undefined,
    },
  }),
}));
vi.mock('@/session/mobileVoiceController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/session/mobileVoiceController')>();
  return {
    ...actual,
    createMobileVoiceControllerSession: (options: Parameters<typeof actual.createMobileVoiceControllerSession>[0]) =>
      actual.createMobileVoiceControllerSession({
        ...options,
        refiner: {
          refine: ({ text, segmentIds }) => new Promise<RefinementResult>((resolve) => setTimeout(() => resolve({
            accepted: true, basedOnText: text, refinedText: `Polished ${text}`, sourceSegmentIds: segmentIds, elapsedMs: speech.polishMs,
          }), speech.polishMs)),
        },
      }),
  };
});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function createDriver() {
  return createMobileHybridHoldToTalkDriver({
    getDeviceId: () => 'host',
    getAccessToken: async () => null,
    refreshAccessToken: async () => null,
    apiFetch: async () => { throw new Error('Unexpected network request'); },
  });
}

async function speakAndRelease(driver: ReturnType<typeof createDriver>, text: string, polishMs: number) {
  speech.polishMs = polishMs;
  expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() })).toBeNull();
  speech.emit({ type: 'stable', text, at: Date.now() });
  const released = driver.finish('send').then(resolveHoldToTalkAction);
  await vi.advanceTimersByTimeAsync(2_200);
  return released;
}

it('sends the polished words when they are ready within two seconds of release', async () => {
  await expect(speakAndRelease(createDriver(), 'spoken words', 1_800)).resolves.toEqual({
    type: 'send', text: 'Polished spoken words',
  });
});

it('sends the spoken words after two seconds while the polished text is still on its way', async () => {
  const driver = createDriver();
  const action = await speakAndRelease(driver, 'spoken words', 2_600);
  if (action.type !== 'send') throw new Error(`Expected the words to be sent, got ${action.type}`);
  expect(action).toMatchObject({ text: 'spoken words', lateRefinement: { submittedText: 'spoken words' } });
  await vi.advanceTimersByTimeAsync(400);
  await expect(action.lateRefinement?.refinedText).resolves.toBe('Polished spoken words');

  await expect(speakAndRelease(driver, 'next words', 100)).resolves.toEqual({
    type: 'send', text: 'Polished next words',
  });
});
