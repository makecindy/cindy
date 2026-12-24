import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { createMobileHybridHoldToTalkDriver } from '@/session/mobileHybridHoldToTalk';
import { createMobileVoiceControllerSession } from '@/session/mobileVoiceController';
import { playMobileVoiceInputEndCue } from '@/session/mobileVoiceCue';
import {
  __resetMobileVoiceInteractionSoundCacheForTests,
  setMobileVoiceInteractionSound,
} from '@/session/mobileVoiceInteractionSoundStore';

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
  takePrewarmedMobileVoiceAsr: async () => ({
    credential: { asr: {}, settings: { playInteractionSound: true } }, voiceContext: {},
  }),
  discardPendingPrewarm: vi.fn(),
}));
vi.mock('@/session/mobileVoiceStartup', () => ({ resolveMobileVoiceRecordingPermission: async () => 'granted' }));
vi.mock('@/session/mobileVoiceCue', () => ({ playMobileVoiceInputEndCue: vi.fn() }));
vi.mock('@/session/mobileOnDeviceAsrProvider', () => ({
  createMobileOnDeviceAsrProvider: vi.fn(),
  warmOnDeviceSpeechAssets: vi.fn(),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
}));

beforeEach(() => {
  __resetMobileVoiceInteractionSoundCacheForTests();
});

function createDriver(getDeviceId = () => 'host') {
  return createMobileHybridHoldToTalkDriver({
    getDeviceId,
    getAccessToken: async () => null,
    refreshAccessToken: async () => null,
    apiFetch: async () => { throw new Error('Unexpected network request'); },
  });
}

function captureCueDiagnostics() {
  const log = vi.fn();
  setMobileDebugSink(log);
  onTestFinished(() => setMobileDebugSink(undefined));
  return log;
}

async function stopSilentInput(
  driver: ReturnType<typeof createDriver>,
  readSound?: (deviceId: string) => Promise<boolean | undefined>,
) {
  vi.mocked(createMobileVoiceControllerSession).mockImplementationOnce((options) => ({
    start: async () => undefined,
    currentDraft: () => '',
    stop: async () => {
      options.onReadyForEndCue?.();
      return '';
    },
    cancel: async () => undefined,
  }));
  expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() }, readSound)).toBeNull();
  expect(await driver.finish('edit')).toEqual({ kind: 'empty' });
}

async function recording(currentDraft = 'draft', pending = 'preview') {
  const stop = vi.fn<() => Promise<string>>();
  const cancel = vi.fn(async () => undefined);
  vi.mocked(createMobileVoiceControllerSession).mockImplementationOnce((options) => ({
    start: async () => options.onLiveTranscript?.({ settled: '', pending, source: 'local' }),
    currentDraft: () => currentDraft,
    stop,
    cancel,
  }));
  const driver = createDriver();
  expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() })).toBeNull();
  return { driver, stop, cancel };
}

describe('mobile hybrid hold to talk', () => {
  it('uses the selected computer for each tap even with a prewarmed credential', async () => {
    let selected = 'quiet';
    const driver = createDriver(() => selected);
    const readSound = vi.fn(async (deviceId: string) => deviceId === 'audible');
    const play = vi.mocked(playMobileVoiceInputEndCue).mockClear();
    for (const [deviceId, calls] of [['quiet', 0], ['audible', 1], ['quiet', 1]] as const) {
      selected = deviceId;
      await stopSilentInput(driver, readSound);
      expect(play).toHaveBeenCalledTimes(calls);
    }
    expect(readSound.mock.calls).toEqual([['quiet'], ['audible'], ['quiet']]);
  });

  it('keeps the credential default on a missing flag or ordinary hold without reporting a failure', async () => {
    const play = vi.mocked(playMobileVoiceInputEndCue).mockClear();
    const driver = createDriver();
    const log = captureCueDiagnostics();
    await stopSilentInput(driver, async () => undefined);
    await stopSilentInput(driver);
    expect(play).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    ['DEVICE_OFFLINE', 'warn', 'SYNC_DEVICE_OFFLINE'],
    ['NOT_CONNECTED', 'warn', 'SYNC_NOT_CONNECTED'],
    ['PRIVATE_REMOTE_CODE', 'warn', 'SYNC_FAILED'],
    ['ABORT_ERR', 'debug', 'SYNC_ABORTED'],
  ])('keeps the cue default and reports only a controlled code for %s', async (code, level, errorCode) => {
    const play = vi.mocked(playMobileVoiceInputEndCue).mockClear();
    const log = captureCueDiagnostics();
    await stopSilentInput(createDriver(), async () => {
      throw Object.assign(new Error('private response'), { code });
    });
    expect(play).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledExactlyOnceWith(level, 'voice', [
      'end cue settings read failed', { stage: 'get-settings', errorCode },
    ]);
  });

  it('does not block capture or double-play when the read outlives the tap', async () => {
    const play = vi.mocked(playMobileVoiceInputEndCue).mockClear();
    const driver = createDriver();
    let reply!: (enabled: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { reply = resolve; });
    await stopSilentInput(driver, () => pending);
    expect(play).toHaveBeenCalledTimes(1);
    reply(true);
    await stopSilentInput(driver, async () => false);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('keeps start and end cues muted from cached false even when get-settings fails or finishes late', async () => {
    const play = vi.mocked(playMobileVoiceInputEndCue).mockClear();
    await setMobileVoiceInteractionSound('quiet', false);
    const driver = createDriver(() => 'quiet');
    await stopSilentInput(driver, async () => {
      throw Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' });
    });
    const lastOptions = vi.mocked(createMobileVoiceControllerSession).mock.calls.at(-1)?.[0];
    expect(lastOptions?.credential.settings?.playInteractionSound).toBe(false);
    expect(play).not.toHaveBeenCalled();

    let reply!: (enabled: boolean) => void;
    const pending = new Promise<boolean>((resolve) => { reply = resolve; });
    await stopSilentInput(driver, () => pending);
    expect(play).not.toHaveBeenCalled();
    reply(true);
    await Promise.resolve();
    expect(play).not.toHaveBeenCalled();
  });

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

  it.each(['send', 'edit'] as const)('cancels a pending %s stop on unmount', async kind => {
    const { driver, stop, cancel } = await recording('', '');
    stop.mockReturnValueOnce(new Promise<string>(() => undefined));
    void driver.finish(kind);
    expect(stop).toHaveBeenCalledOnce();
    driver.cancel();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('interrupts a pending limit stop without waiting for the normal final', async () => {
    const { driver, stop, cancel } = await recording();
    let release!: (text: string) => void;
    stop.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const pause = driver.pauseForLimit?.();
    const finish = driver.finish('interrupted');
    const cancelled = cancel.mock.calls.length;
    release('late');
    await pause;
    expect(cancelled).toBe(1);
    expect(await finish).toEqual({ kind: 'interrupted', text: 'draft' });
  });

  it('preserves restoration on interruption', async () => {
    const interrupted = await recording();
    interrupted.stop.mockRejectedValueOnce(new Error('interrupted'));
    expect(await interrupted.driver.finish('interrupted')).toEqual({ kind: 'interrupted', text: 'draft' });
    expect(interrupted.stop).toHaveBeenCalledWith(expect.objectContaining({ interrupted: true, cloudFlushBudgetMs: 250 }));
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
});
