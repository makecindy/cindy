import { describe, expect, it, vi } from 'vitest';
import { createMobileHybridHoldToTalkDriver } from '@/session/mobileHybridHoldToTalk';
import { createMobileVoiceControllerSession } from '@/session/mobileVoiceController';
import { resolveMobileVoiceRecordingPermission } from '@/session/mobileVoiceStartup';

vi.mock('react-native', () => ({ AppState: { currentState: 'active' } }));
vi.mock('expo-audio', () => ({ getRecordingPermissionsAsync: vi.fn(), requestRecordingPermissionsAsync: vi.fn() }));
vi.mock('@/i18n', () => ({ i18n: { language: 'en' } }));
vi.mock('@/session/mobileCindyVoiceSession', () => ({}));
vi.mock('@/session/mobileRealtimeAudio', () => ({ isMobileRealtimeAudioAvailable: () => true }));
vi.mock('@/session/mobileVoiceInput', () => ({}));
vi.mock('@/session/mobileSpeakerFilter', () => ({ createMobileSpeakerGate: vi.fn(), warmMobileSpeakerFilter: vi.fn() }));
vi.mock('@/session/mobileSpokenLocaleStore', () => ({
  hydrateMobileSpokenLocale: vi.fn(),
  resolveMobileOnDeviceSpeechLocale: () => 'en-US',
}));
vi.mock('@/session/mobileVoiceController', () => ({ createMobileVoiceControllerSession: vi.fn() }));
vi.mock('@/session/mobileVoiceDictionaryCache', () => ({ hydrateMobileVoiceDictionary: async () => undefined }));
vi.mock('@/session/mobileVoiceHistoryStore', () => ({ getMobileVoiceInputHistoryForHost: async () => [] }));
vi.mock('@/session/mobileVoiceLanguage', () => ({}));
vi.mock('@/session/mobileVoicePrewarm', () => ({
  prewarmMobileVoiceStart: vi.fn(),
  takePrewarmedMobileVoiceAsr: async () => ({ credential: { asr: {} }, voiceContext: {} }),
  discardPendingPrewarm: vi.fn(),
}));
vi.mock('@/session/mobileVoiceStartup', () => ({ resolveMobileVoiceRecordingPermission: vi.fn(async () => 'granted') }));
vi.mock('@/session/mobileVoiceCue', () => ({}));
vi.mock('@/session/mobileOnDeviceAsrProvider', () => ({
  createMobileOnDeviceAsrProvider: vi.fn(),
  warmOnDeviceSpeechAssets: vi.fn(),
}));

function createDriver() {
  return createMobileHybridHoldToTalkDriver({
    getDeviceId: () => 'host',
    getAccessToken: async () => null,
    refreshAccessToken: async () => null,
    apiFetch: async () => { throw new Error('Unexpected network request'); },
  });
}

async function recording(currentDraft = 'draft', pending = 'preview') {
  const stop = vi.fn<() => Promise<string>>();
  vi.mocked(createMobileVoiceControllerSession).mockImplementationOnce((options) => ({
    start: async () => options.onLiveTranscript?.({ settled: '', pending, source: 'local' }),
    currentDraft: () => currentDraft,
    stop,
    cancel: async () => undefined,
  }));
  const driver = createDriver();
  expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() })).toBeNull();
  return { driver, stop };
}

describe('mobile hybrid hold to talk', () => {
  it('does not open the microphone when interrupted while awaiting permission', async () => {
    const driver = createDriver();
    const before = vi.mocked(createMobileVoiceControllerSession).mock.calls.length;
    const starting = driver.start({ update: vi.fn(), dismiss: vi.fn() });
    expect(await driver.finish('interrupted')).toEqual({ kind: 'cancelled' });
    await starting;
    expect(createMobileVoiceControllerSession).toHaveBeenCalledTimes(before);
  });

  describe.each([false, true])('paused at limit: %s', (atLimit) => {
    it('distinguishes a silent release from a failed recording with no text', async () => {
      const silent = await recording('', '');
      silent.stop.mockResolvedValueOnce('');
      if (atLimit) await silent.driver.pauseForLimit?.();
      expect(await silent.driver.finish('send')).toEqual({ kind: 'empty' });

      const failed = await recording('', '');
      failed.stop.mockRejectedValueOnce(new Error('failed'));
      if (atLimit) await failed.driver.pauseForLimit?.();
      expect(await failed.driver.finish('send')).toEqual({ kind: 'failed', reason: 'recognition' });
    });

    it('keeps recoverable text editable when stopping fails', async () => {
      const { driver, stop } = await recording();
      stop.mockRejectedValueOnce(new Error('capture failed'));
      if (atLimit) await driver.pauseForLimit?.();
      expect(await driver.finish('send')).toEqual({ kind: 'edit', text: 'draft' });
      expect(stop).toHaveBeenCalledTimes(1);
    });

    it('never sends a live preview if the final transcript is empty', async () => {
      const { driver, stop } = await recording('');
      stop.mockResolvedValueOnce(' ');
      if (atLimit) await driver.pauseForLimit?.();
      expect(await driver.finish('send')).toEqual({ kind: 'edit', text: 'preview' });
    });

    it('sends a successful final transcript even when release races the limit', async () => {
      const { driver, stop } = await recording();
      stop.mockResolvedValueOnce('final');
      const pause = atLimit ? driver.pauseForLimit?.() : undefined;
      expect(await driver.finish('send')).toEqual({ kind: 'send', text: 'final' });
      await pause;
      expect(stop).toHaveBeenCalledTimes(1);
    });
  });

  it('preserves restoration on interruption', async () => {
    const interrupted = await recording();
    interrupted.stop.mockRejectedValueOnce(new Error('interrupted'));
    expect(await interrupted.driver.finish('interrupted')).toEqual({ kind: 'interrupted', text: 'draft' });
  });

  it('does not send a remaining preview when a second release has no session', async () => {
    const { driver, stop } = await recording();
    let resolveStop!: (text: string) => void;
    stop.mockReturnValueOnce(new Promise((resolve) => { resolveStop = resolve; }));
    const first = driver.finish('interrupted');
    expect(await driver.finish('send')).toEqual({ kind: 'edit', text: 'preview' });
    resolveStop('final');
    await first;
  });

  it('aborts pending microphone startup immediately when interrupted before capture begins', async () => {
    vi.mocked(createMobileVoiceControllerSession).mockClear();
    let resolvePermission!: (value: 'granted' | 'denied' | 'cancelled') => void;
    let capturedSignal: AbortSignal | undefined;
    vi.mocked(resolveMobileVoiceRecordingPermission).mockImplementationOnce((input) => {
      capturedSignal = input.signal;
      return new Promise((resolve) => { resolvePermission = resolve; });
    });
    const driver = createMobileHybridHoldToTalkDriver({
      getDeviceId: () => 'host',
      getAccessToken: async () => null,
      refreshAccessToken: async () => null,
      apiFetch: async () => { throw new Error('Unexpected network request'); },
    });
    const starting = driver.start({ update: vi.fn(), dismiss: vi.fn() });
    await Promise.resolve();
    expect(await driver.finish('interrupted')).toEqual({ kind: 'cancelled' });
    expect(capturedSignal?.aborted).toBe(true);
    resolvePermission('granted');
    expect(await starting).toBeNull();
    expect(createMobileVoiceControllerSession).not.toHaveBeenCalled();
  });
});
