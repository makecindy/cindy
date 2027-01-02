import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AsrProvider } from '@cindy/voice-input-core';

const storage = new Map<string, string>();
const soundStoragePrefix = 'xdt.mobileVoiceInteractionSound.v1';
const soundScopeIndex = `${soundStoragePrefix}.scopes`;
let beforeStorageWrite: ((key: string) => Promise<void>) | undefined;
let beforeStorageRead: ((key: string) => Promise<void>) | undefined;
let beforeStorageRemove: ((key: string) => Promise<void>) | undefined;
let multiGetOverride: ((keys: readonly string[]) => Promise<unknown>) | undefined;

function delayStorageRead(key: string) {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  beforeStorageRead = async (readingKey) => {
    if (readingKey !== key) return;
    markStarted();
    await pending;
  };
  return { started, release };
}

function delayStorageWrite(key: string) {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  beforeStorageWrite = async (writingKey) => {
    if (writingKey !== key) return;
    markStarted();
    await pending;
  };
  return { started, release };
}

const mockCreateController = vi.fn();
const mockPlayEndCue = vi.fn();
const mockCreateAsrProvider = vi.fn();
const mockHydrateSpokenLocale = vi.fn(async () => undefined);

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => {
      await beforeStorageRead?.(key);
      const value = storage.get(key);
      return value ? value : null;
    },
    multiGet: async (keys: readonly string[]) => {
      if (multiGetOverride) {
        return multiGetOverride(keys);
      }
      const entries: [string, string | null][] = [];
      for (const key of keys) {
        await beforeStorageRead?.(key);
        entries.push([key, storage.has(key) ? (storage.get(key) ?? '') : null]);
      }
      return entries;
    },
    setItem: async (key: string, value: string) => {
      await beforeStorageWrite?.(key);
      storage.set(key, value);
    },
    removeItem: async (key: string) => {
      await beforeStorageRemove?.(key);
      storage.delete(key);
    },
  },
}));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => undefined }),
  },
}));
vi.mock('expo-constants', () => ({
  default: {
    nativeAppVersion: '1.2.3',
    expoConfig: { version: '1.2.3' },
  },
}));
vi.mock('expo-localization', () => ({
  getLocales: () => [{ languageTag: 'en-US' }],
}));
vi.mock('expo-audio', () => ({
  getRecordingPermissionsAsync: vi.fn(async () => ({ granted: true, canAskAgain: true })),
  requestRecordingPermissionsAsync: vi.fn(async () => ({ granted: true, canAskAgain: true })),
}));
vi.mock('@/config/env', () => ({
  AUTH_REGION: 'global',
  VOICE_API_BASE_URL: 'https://voice.example.com/',
}));
vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: vi.fn(async () => null),
  setSecureItem: vi.fn(async () => undefined),
  deleteSecureItem: vi.fn(async () => undefined),
}));
vi.mock('@/i18n', () => ({
  i18n: { language: 'en', t: (key: string) => key },
}));
vi.mock('@/session/mobileRealtimeAudio', () => ({
  isMobileRealtimeAudioAvailable: () => true,
  prewarmMobileRealtimeAudio: vi.fn(),
}));
vi.mock('@/session/mobileRealtimeAsrProvider', () => ({
  createMobileAsrProvider: (...args: unknown[]) => mockCreateAsrProvider(...args),
}));
vi.mock('@/session/mobileOnDeviceAsrProvider', () => ({
  createMobileOnDeviceAsrProvider: vi.fn(() => null),
  warmOnDeviceSpeechAssets: vi.fn(),
}));
vi.mock('@/session/mobileSpeakerFilter', () => ({
  createMobileSpeakerGate: vi.fn(async () => undefined),
  warmMobileSpeakerFilter: vi.fn(),
}));
vi.mock('@/session/mobileVoiceHistoryStore', () => ({
  getMobileVoiceInputHistoryForHost: async () => [] as string[],
  recordMobileVoiceInputHistoryForHost: async () => null,
  updateMobileVoiceInputHistoryEntryForHost: async () => undefined,
  listMobileVoiceHistoryHosts: async () => [] as string[],
}));
vi.mock('@/session/mobileVoiceDictionaryCache', () => ({
  readCachedMobileVoiceDictionary: () => [],
  hydrateMobileVoiceDictionary: async () => undefined,
}));
vi.mock('@/session/mobileSpokenLocaleStore', () => ({
  hydrateMobileSpokenLocale: () => mockHydrateSpokenLocale(),
  recordObservedSpokenText: vi.fn(),
  resolveMobileOnDeviceSpeechLocale: () => 'en-US',
}));
vi.mock('@/session/mobileVoiceStartup', () => ({
  resolveMobileVoiceRecordingPermission: async () => 'granted',
}));
vi.mock('@/session/mobileVoiceCue', () => ({
  playMobileVoiceInputEndCue: (...args: unknown[]) => mockPlayEndCue(...args),
}));
vi.mock('@/session/mobileVoiceController', () => ({
  createMobileVoiceControllerSession: (...args: unknown[]) => mockCreateController(...args),
  replayMobileVoiceAudio: vi.fn(),
}));

function makeFakeAsr(): AsrProvider {
  return {
    start: async () => undefined,
    stop: async () => undefined,
    appendAudio: () => undefined,
    flushAudio: async () => undefined,
    onEvent: () => undefined,
    dispose: async () => undefined,
  };
}

beforeEach(() => {
  storage.clear();
  beforeStorageWrite = undefined;
  beforeStorageRead = undefined;
  beforeStorageRemove = undefined;
  multiGetOverride = undefined;
  mockCreateController.mockReset();
  mockPlayEndCue.mockReset();
  mockCreateAsrProvider.mockReset();
  mockHydrateSpokenLocale.mockReset();
  mockHydrateSpokenLocale.mockImplementation(async () => undefined);
  mockCreateAsrProvider.mockImplementation(() => makeFakeAsr());
  mockCreateController.mockImplementation((options: { onReadyForEndCue?: () => void }) => ({
    start: async () => undefined,
    currentDraft: () => '',
    stop: async () => {
      options.onReadyForEndCue?.();
      return '';
    },
    cancel: async () => undefined,
  }));
});

describe('mobileVoiceInteractionSound', () => {
  it('persists per-host settings across cold start, isolates hosts and accounts, and clears on logout', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');

    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(true);
    await store.setMobileVoiceInteractionSound('host-1', false);
    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(false);
    expect(store.resolveMobileVoiceInteractionSound('host-2')).toBe(true);

    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.hydrateMobileVoiceInteractionSounds();
    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(true);
    await store.setMobileVoiceInteractionSound('host-2', false);

    // reset-modules: simulate cold start recovery from AsyncStorage
    vi.resetModules();
    const reloaded = await import('@/session/mobileVoiceInteractionSoundStore');
    reloaded.setMobileVoiceInteractionSoundAccountScope('user-a');
    await reloaded.hydrateMobileVoiceInteractionSounds();
    expect(reloaded.resolveMobileVoiceInteractionSound('host-1')).toBe(false);
    expect(reloaded.resolveMobileVoiceInteractionSound('host-2')).toBe(true);

    await reloaded.setMobileVoiceInteractionSound('host-1', true);
    // reset-modules: simulate cold start recovery from AsyncStorage
    vi.resetModules();
    const reloadedAgain = await import('@/session/mobileVoiceInteractionSoundStore');
    reloadedAgain.setMobileVoiceInteractionSoundAccountScope('user-a');
    await reloadedAgain.hydrateMobileVoiceInteractionSounds();
    expect(reloadedAgain.resolveMobileVoiceInteractionSound('host-1')).toBe(true);

    reloadedAgain.setMobileVoiceInteractionSoundAccountScope('user-b');
    await reloadedAgain.setMobileVoiceInteractionSound('host-3', false);
    await reloadedAgain.hydrateMobileVoiceInteractionSounds();
    expect(reloadedAgain.resolveMobileVoiceInteractionSound('host-2')).toBe(false);
    expect(reloadedAgain.resolveMobileVoiceInteractionSound('host-3')).toBe(false);

    await reloadedAgain.clearAllMobileVoiceInteractionSounds();
    expect(reloadedAgain.resolveMobileVoiceInteractionSound('host-2')).toBe(true);
    expect(reloadedAgain.resolveMobileVoiceInteractionSound('host-3')).toBe(true);
    expect(storage.size).toBe(0);
  });

  it.each(['data', 'index'])('keeps per-account settings when switching during a %s write', async (phase) => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.setMobileVoiceInteractionSound('host-3', false);
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('host-1', false);

    const accountKey = `${soundStoragePrefix}.scope.user-a`;
    if (phase === 'index') storage.set(soundScopeIndex, JSON.stringify(['user-b']));
    const delayed = delayStorageWrite(phase === 'data' ? accountKey : soundScopeIndex);
    const writing = store.setMobileVoiceInteractionSound('host-2', false);
    await delayed.started;
    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.hydrateMobileVoiceInteractionSounds();
    delayed.release();
    await writing;

    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(true);
    expect(store.resolveMobileVoiceInteractionSound('host-2')).toBe(true);
    expect(store.resolveMobileVoiceInteractionSound('host-3')).toBe(false);

    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.hydrateMobileVoiceInteractionSounds();
    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(false);

    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.hydrateMobileVoiceInteractionSounds();
    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(false);
    expect(store.resolveMobileVoiceInteractionSound('host-2')).toBe(false);
    expect(store.resolveMobileVoiceInteractionSound('host-3')).toBe(true);
    expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual(['user-b', 'user-a']);
  });

  it.each(['data', 'index'])('hydrates the latest settings when switching back during a %s write', async (phase) => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const { createMobileHybridHoldToTalkDriver } = await import('@/session/mobileHybridHoldToTalk');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.setMobileVoiceInteractionSound('host-3', false);
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('host-1', false);

    const accountKey = `${soundStoragePrefix}.scope.user-a`;
    if (phase === 'index') storage.set(soundScopeIndex, JSON.stringify(['user-b']));
    const delayed = delayStorageWrite(phase === 'data' ? accountKey : soundScopeIndex);
    const writing = store.setMobileVoiceInteractionSound('host-2', false);
    await delayed.started;
    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.hydrateMobileVoiceInteractionSounds();
    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(true);
    expect(store.resolveMobileVoiceInteractionSound('host-2')).toBe(true);
    expect(store.resolveMobileVoiceInteractionSound('host-3')).toBe(false);

    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    const hydrating = store.hydrateMobileVoiceInteractionSounds();
    delayed.release();
    await Promise.all([writing, hydrating]);

    expect(store.resolveMobileVoiceInteractionSound('host-3')).toBe(true);
    for (const host of ['host-1', 'host-2']) {
      expect(store.readCachedMobileVoiceInteractionSound(host)).toBe(false);
      const driver = createMobileHybridHoldToTalkDriver({
        getDeviceId: () => host,
        getAccessToken: async () => 'token',
        refreshAccessToken: async () => 'token',
        apiFetch: async () => { throw new Error('unexpected'); },
      });
      expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() })).toBeNull();
      expect(mockCreateController.mock.lastCall?.[0].credential.settings.playInteractionSound).toBe(false);
      await driver.finish('edit');
    }
    expect(mockPlayEndCue).not.toHaveBeenCalled();
  });

  it.each(['data', 'index'])('clears persisted settings even with a %s write in flight', async (phase) => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('host-1', false);

    if (phase === 'index') store.setMobileVoiceInteractionSoundAccountScope('user-b');
    const delayed = delayStorageWrite(
      phase === 'data' ? `${soundStoragePrefix}.scope.user-a` : soundScopeIndex,
    );
    const writing = store.setMobileVoiceInteractionSound('host-2', false);
    await delayed.started;
    const clearing = store.clearAllMobileVoiceInteractionSounds();
    const hydrating = store.hydrateMobileVoiceInteractionSounds();
    delayed.release();
    await clearing;
    await hydrating;

    expect(storage.size).toBe(0);
    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(true);
    expect(store.resolveMobileVoiceInteractionSound('host-2')).toBe(true);
    await writing;
    expect(storage.size).toBe(0);
  });

  it('applies fresh reads per host and ignores older responses after a newer read succeeds', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');

    const olderRead = store.beginMobileVoiceInteractionSoundRead('host-1');
    const newerRead = store.beginMobileVoiceInteractionSoundRead('host-1');
    const otherHostRead = store.beginMobileVoiceInteractionSoundRead('host-2');
    await store.setMobileVoiceInteractionSound('host-3', false);

    olderRead(false);
    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(false);
    newerRead(true);
    const staleRead = store.beginMobileVoiceInteractionSoundRead('host-1');
    const latestRead = store.beginMobileVoiceInteractionSoundRead('host-1');
    latestRead(true);
    staleRead(false);
    otherHostRead(false);

    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(true);
    expect(store.resolveMobileVoiceInteractionSound('host-2')).toBe(false);
    await store.setMobileVoiceInteractionSound('host-3', true);
    const persisted = JSON.parse(storage.get('xdt.mobileVoiceInteractionSound.v1.scope.user-a') ?? '{}');
    expect(persisted).toEqual({ 'host-1': true, 'host-2': false, 'host-3': true });
  });

  it('applies per-host playInteractionSound in createMobileCindyVoiceCredential and after cold start', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const session = await import('@/session/mobileCindyVoiceSession');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('quiet-host', false);

    expect(session.createMobileCindyVoiceCredential('quiet-host').settings?.playInteractionSound).toBe(false);
    expect(session.createMobileCindyVoiceCredential('other-host').settings?.playInteractionSound).toBe(true);

    await store.setMobileVoiceInteractionSound('quiet-host', true);
    expect(session.createMobileCindyVoiceCredential('quiet-host').settings?.playInteractionSound).toBe(true);

    await store.setMobileVoiceInteractionSound('quiet-host', false);
    // reset-modules: simulate cold start recovery from AsyncStorage
    vi.resetModules();
    const reloadedStore = await import('@/session/mobileVoiceInteractionSoundStore');
    const reloadedSession = await import('@/session/mobileCindyVoiceSession');
    reloadedStore.setMobileVoiceInteractionSoundAccountScope('user-a');
    await reloadedStore.hydrateMobileVoiceInteractionSounds();
    expect(reloadedSession.createMobileCindyVoiceCredential('quiet-host').settings?.playInteractionSound).toBe(false);
  });

  it('overrides stale prewarmed playInteractionSound when setting changes before consumption', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const prewarm = await import('@/session/mobileVoicePrewarm');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    prewarm.__testing.reset();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');

    const auth = {
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: async () => { throw new Error('unexpected'); },
    };

    prewarm.prewarmMobileVoiceStart('host-1', auth);
    await store.setMobileVoiceInteractionSound('host-1', false);
    const quietClaim = await prewarm.takePrewarmedMobileVoiceAsr('host-1');
    expect(quietClaim?.credential.settings?.playInteractionSound).toBe(false);

    prewarm.prewarmMobileVoiceStart('host-1', auth);
    await store.setMobileVoiceInteractionSound('host-1', true);
    const loudClaim = await prewarm.takePrewarmedMobileVoiceAsr('host-1');
    expect(loudClaim?.credential.settings?.playInteractionSound).toBe(true);
  });

  it('uses per-host playInteractionSound in startAskCardDictation', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const askCard = await import('@/session/askCardVoiceStart');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('quiet-host', false);

    const baseInput = {
      signal: new AbortController().signal,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: async () => { throw new Error('unexpected'); },
      getText: () => '',
      setText: vi.fn(),
      getSelection: () => ({ start: 0, end: 0 }),
      onListening: vi.fn(),
      onError: vi.fn(),
    };

    await askCard.startAskCardDictation({ ...baseInput, deviceId: 'quiet-host' });
    const quietOptions = mockCreateController.mock.calls[0]?.[0];
    expect(quietOptions.credential.settings.playInteractionSound).toBe(false);
    expect(quietOptions.onReadyForEndCue).toBeUndefined();

    await askCard.startAskCardDictation({ ...baseInput, deviceId: 'loud-host' });
    const loudOptions = mockCreateController.mock.calls[1]?.[0];
    expect(loudOptions.credential.settings.playInteractionSound).toBe(true);
    expect(loudOptions.onReadyForEndCue).toBeTypeOf('function');
  });

  it('applies cached playInteractionSound to hybrid hold-to-talk start cue and end cue', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const prewarm = await import('@/session/mobileVoicePrewarm');
    const { createMobileHybridHoldToTalkDriver } = await import('@/session/mobileHybridHoldToTalk');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    prewarm.__testing.reset();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');

    const auth = {
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: async () => { throw new Error('unexpected'); },
    };

    prewarm.prewarmMobileVoiceStart('quiet-host', auth);
    await store.setMobileVoiceInteractionSound('quiet-host', false);

    const driver = createMobileHybridHoldToTalkDriver({
      getDeviceId: () => 'quiet-host',
      ...auth,
    });

    expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() }, async () => {
      throw new Error('offline');
    })).toBeNull();
    expect(mockCreateController.mock.calls[0]?.[0].credential.settings.playInteractionSound).toBe(false);
    await driver.finish('edit');
    expect(mockPlayEndCue).not.toHaveBeenCalled();

    let resolveDelayed!: (value: boolean) => void;
    const delayed = new Promise<boolean>((resolve) => { resolveDelayed = resolve; });
    expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() }, () => delayed)).toBeNull();
    expect(mockCreateController.mock.calls[1]?.[0].credential.settings.playInteractionSound).toBe(false);
    await driver.finish('edit');
    resolveDelayed(true);
    await Promise.resolve();
    expect(mockPlayEndCue).not.toHaveBeenCalled();
    expect(store.resolveMobileVoiceInteractionSound('quiet-host')).toBe(true);

    let resolveSecondDelayed!: (value: boolean) => void;
    const secondDelayed = new Promise<boolean>((resolve) => { resolveSecondDelayed = resolve; });
    expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() }, () => secondDelayed)).toBeNull();
    expect(mockCreateController.mock.calls[2]?.[0].credential.settings.playInteractionSound).toBe(true);
    await driver.finish('edit');
    expect(mockPlayEndCue).toHaveBeenCalledTimes(1);
    resolveSecondDelayed(false);
    await Promise.resolve();
    expect(mockPlayEndCue).toHaveBeenCalledTimes(1);
    expect(store.resolveMobileVoiceInteractionSound('quiet-host')).toBe(false);

    let resolveBeforeSave!: (value: boolean) => void;
    const pendingAcrossSave = new Promise<boolean>((resolve) => {
      resolveBeforeSave = resolve;
    });
    expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() }, () => pendingAcrossSave)).toBeNull();
    await store.setMobileVoiceInteractionSound('other-host', false);
    await store.setMobileVoiceInteractionSound('quiet-host', true);
    resolveBeforeSave(false);
    await Promise.resolve();
    expect(store.resolveMobileVoiceInteractionSound('quiet-host')).toBe(true);
    await driver.finish('edit');
    expect(mockPlayEndCue).toHaveBeenCalledTimes(2);

    expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() })).toBeNull();
    expect(mockCreateController.mock.lastCall?.[0].credential.settings.playInteractionSound).toBe(true);
    await driver.finish('edit');

    await store.setMobileVoiceInteractionSound('quiet-host', false);
    let resolveAfterAccountSwitch!: (value: boolean) => void;
    const pendingAcrossAccounts = new Promise<boolean>((resolve) => {
      resolveAfterAccountSwitch = resolve;
    });
    expect(await driver.start({ update: vi.fn(), dismiss: vi.fn() }, () => pendingAcrossAccounts)).toBeNull();
    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.hydrateMobileVoiceInteractionSounds();
    resolveAfterAccountSwitch(false);
    await Promise.resolve();
    expect(store.resolveMobileVoiceInteractionSound('quiet-host')).toBe(true);
    await driver.cancel();
  });

  it('waits for in-flight hydration before starting hybrid hold-to-talk on cold start', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const prewarm = await import('@/session/mobileVoicePrewarm');
    const { createMobileHybridHoldToTalkDriver } = await import('@/session/mobileHybridHoldToTalk');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    prewarm.__testing.reset();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('quiet-host', false);
    const savedKey = `${soundStoragePrefix}.scope.user-a`;
    expect(storage.get(savedKey)).toBe(JSON.stringify({ 'quiet-host': false }));

    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    const delayedRead = delayStorageRead(savedKey);
    const hydrating = store.hydrateMobileVoiceInteractionSounds();
    await delayedRead.started;

    const auth = {
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: async () => { throw new Error('unexpected'); },
    };
    const driver = createMobileHybridHoldToTalkDriver({
      getDeviceId: () => 'quiet-host',
      ...auth,
    });

    const starting = driver.start({ update: vi.fn(), dismiss: vi.fn() }, () => new Promise(() => undefined));
    await Promise.resolve();
    await Promise.resolve();
    expect(mockCreateController).not.toHaveBeenCalled();

    delayedRead.release();
    await hydrating;
    expect(await starting).toBeNull();
    expect(mockCreateController.mock.calls[0]?.[0].credential.settings.playInteractionSound).toBe(false);
    await driver.finish('edit');
    expect(mockPlayEndCue).not.toHaveBeenCalled();

    store.__resetMobileVoiceInteractionSoundCacheForTests();
    prewarm.__testing.reset();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    const cancelledRead = delayStorageRead(savedKey);
    const hydratingCancelled = store.hydrateMobileVoiceInteractionSounds();
    await cancelledRead.started;
    const asr = makeFakeAsr();
    const start = vi.spyOn(asr, 'start');
    const stop = vi.spyOn(asr, 'stop');
    mockCreateAsrProvider.mockReturnValueOnce(asr);
    const cancelledStart = driver.start({ update: vi.fn(), dismiss: vi.fn() }, () => new Promise(() => undefined));
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(await driver.finish('cancel')).toEqual({ kind: 'cancelled' });
    expect(stop).toHaveBeenCalledOnce();
    cancelledRead.release();
    await hydratingCancelled;
    expect(await cancelledStart).toBeNull();
    expect(stop).toHaveBeenCalledOnce();
    expect(mockCreateController).toHaveBeenCalledTimes(1);
  });

  it('waits for in-flight hydration before starting ask-card dictation on cold start', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const askCard = await import('@/session/askCardVoiceStart');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('quiet-host', false);
    const savedKey = `${soundStoragePrefix}.scope.user-a`;

    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    const delayedRead = delayStorageRead(savedKey);
    const hydrating = store.hydrateMobileVoiceInteractionSounds();
    await delayedRead.started;

    let markSpokenLocaleHydrateStarted!: () => void;
    const spokenLocaleHydrateStarted = new Promise<void>((resolve) => {
      markSpokenLocaleHydrateStarted = resolve;
    });
    mockHydrateSpokenLocale.mockImplementationOnce(async () => {
      markSpokenLocaleHydrateStarted();
    });

    const starting = askCard.startAskCardDictation({
      deviceId: 'quiet-host',
      signal: new AbortController().signal,
      getAccessToken: async () => 'token',
      refreshAccessToken: async () => 'token',
      apiFetch: async () => { throw new Error('unexpected'); },
      getText: () => '',
      setText: vi.fn(),
      getSelection: () => ({ start: 0, end: 0 }),
      onListening: vi.fn(),
      onError: vi.fn(),
    });
    await spokenLocaleHydrateStarted;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(mockCreateController).not.toHaveBeenCalled();

    delayedRead.release();
    await hydrating;
    await starting;
    const options = mockCreateController.mock.calls[0]?.[0];
    expect(options.credential.settings.playInteractionSound).toBe(false);
    expect(options.onReadyForEndCue).toBeUndefined();
  });

  it.each(['shrink-succeeds', 'shrink-fails'] as const)('retains failed scope index on removeItem failure and completes cleanup after cold restart (%s)', async (shrinkMode) => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('host-1', false);
    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.setMobileVoiceInteractionSound('host-2', false);

    const keyA = `${soundStoragePrefix}.scope.user-a`;
    const keyB = `${soundStoragePrefix}.scope.user-b`;
    beforeStorageRemove = async (key) => {
      if (key === keyA) throw new Error('remove failed');
    };
    if (shrinkMode === 'shrink-fails') {
      beforeStorageWrite = async (key) => {
        if (key === soundScopeIndex) throw new Error('index shrink failed');
      };
    }

    await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
    expect(storage.has(keyB)).toBe(false);
    expect(storage.has(keyA)).toBe(true);
    expect(storage.has(soundScopeIndex)).toBe(true);
    const retainedIndex = JSON.parse(storage.get(soundScopeIndex) ?? 'null') as string[];
    expect(retainedIndex).toContain('user-a');
    if (shrinkMode === 'shrink-succeeds') {
      expect(retainedIndex).toEqual(['user-a']);
    }

    beforeStorageRemove = undefined;
    beforeStorageWrite = undefined;
    // reset-modules: verify cold-restart cleanup reloads persisted scope index without in-memory cache
    vi.resetModules();
    const reloaded = await import('@/session/mobileVoiceInteractionSoundStore');
    await reloaded.clearAllMobileVoiceInteractionSounds();
    expect(storage.size).toBe(0);
  });

  it('refuses to overwrite unreadable or corrupt scope index and avoids unindexed orphans while initializing from null', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const keyA = `${soundStoragePrefix}.scope.user-a`;

    store.__resetMobileVoiceInteractionSoundCacheForTests();
    storage.set(soundScopeIndex, JSON.stringify(['user-existing']));
    beforeStorageRead = async (key) => {
      if (key === soundScopeIndex) throw new Error('transient read error');
    };
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('host-1', false);
    expect(storage.get(soundScopeIndex)).toBe(JSON.stringify(['user-existing']));
    expect(storage.has(keyA)).toBe(false);
    beforeStorageRead = undefined;

    for (const badRaw of ['{bad-json', '{}', '""', '']) {
      storage.clear();
      storage.set(soundScopeIndex, badRaw);
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope('user-a');
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(storage.get(soundScopeIndex)).toBe(badRaw);
      expect(storage.has(keyA)).toBe(false);
    }

    storage.clear();
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('host-1', false);
    expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual(['user-a']);
    expect(JSON.parse(storage.get(keyA) ?? 'null')).toEqual({ 'host-1': false });
  });

  it.each(['data', 'index'] as const)('isolates account B writes while keeping failed account A indexed and prevents in-flight %s writes from resurrecting after clearAll', async (phase) => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('host-1', false);

    const keyA = `${soundStoragePrefix}.scope.user-a`;
    const keyB = `${soundStoragePrefix}.scope.user-b`;
    beforeStorageRemove = async (key) => {
      if (key === keyA) throw new Error('user-a locked');
    };
    await store.clearAllMobileVoiceInteractionSounds();
    beforeStorageRemove = undefined;

    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.hydrateMobileVoiceInteractionSounds();
    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(true);
    await store.setMobileVoiceInteractionSound('host-2', false);

    expect(JSON.parse(storage.get(keyA) ?? 'null')).toEqual({ 'host-1': false });
    expect(JSON.parse(storage.get(keyB) ?? 'null')).toEqual({ 'host-2': false });
    expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual(['user-a', 'user-b']);

    const delayed = delayStorageWrite(phase === 'data' ? keyB : soundScopeIndex);
    if (phase === 'index') {
      store.setMobileVoiceInteractionSoundAccountScope('user-c');
    }
    const writing = store.setMobileVoiceInteractionSound('host-3', false);
    await delayed.started;
    const clearing = store.clearAllMobileVoiceInteractionSounds();
    delayed.release();
    await Promise.all([writing, clearing]);

    expect(storage.size).toBe(0);
    expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(true);
    expect(store.resolveMobileVoiceInteractionSound('host-2')).toBe(true);
    expect(store.resolveMobileVoiceInteractionSound('host-3')).toBe(true);
  });

  it('preserves a zero-length scope index across save and clear even when native getItem folds empty strings to null', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const keyA = `${soundStoragePrefix}.scope.user-a`;
    const keyB = `${soundStoragePrefix}.scope.user-b`;

    storage.set(soundScopeIndex, '');
    expect(await AsyncStorage.getItem(soundScopeIndex)).toBeNull();
    expect(await AsyncStorage.multiGet([soundScopeIndex])).toEqual([[soundScopeIndex, '']]);

    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.setMobileVoiceInteractionSound('host-1', false);
    expect(storage.get(soundScopeIndex)).toBe('');
    expect(storage.has(keyB)).toBe(false);

    await store.clearAllMobileVoiceInteractionSounds();
    expect(storage.has(soundScopeIndex)).toBe(true);
    expect(storage.get(soundScopeIndex)).toBe('');

    storage.clear();
    storage.set(soundScopeIndex, JSON.stringify(['user-a', 123]));
    storage.set(keyA, JSON.stringify({ 'host-1': false }));
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.setMobileVoiceInteractionSound('host-2', false);
    expect(storage.get(soundScopeIndex)).toBe(JSON.stringify(['user-a', 123]));
    expect(storage.has(keyB)).toBe(false);
    await store.clearAllMobileVoiceInteractionSounds();
    expect(storage.has(keyA)).toBe(false);
    expect(storage.get(soundScopeIndex)).toBe(JSON.stringify(['user-a', 123]));

    storage.clear();
    expect(await AsyncStorage.multiGet([soundScopeIndex])).toEqual([[soundScopeIndex, null]]);
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-a');
    await store.setMobileVoiceInteractionSound('host-1', false);
    expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual(['user-a']);
    expect(JSON.parse(storage.get(keyA) ?? 'null')).toEqual({ 'host-1': false });
    await store.clearAllMobileVoiceInteractionSounds();
    expect(storage.size).toBe(0);
  });

  it('fails closed on save and clear when multiGet rejects, returns malformed pairs, or is unavailable', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const keyB = `${soundStoragePrefix}.scope.user-b`;
    const seededIndex = JSON.stringify(['user-existing']);

    const malformedPayloads: unknown[] = [
      null,
      [],
      [[soundScopeIndex, null], [soundScopeIndex, null]],
      [soundScopeIndex],
      [[soundScopeIndex]],
      [[soundScopeIndex, null, 'extra']],
      [['other.key', null]],
      [[soundScopeIndex, undefined]],
    ];

    for (const payload of malformedPayloads) {
      storage.clear();
      storage.set(soundScopeIndex, seededIndex);
      multiGetOverride = async () => payload;
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope('user-b');
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(storage.get(soundScopeIndex)).toBe(seededIndex);
      expect(storage.has(keyB)).toBe(false);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(storage.get(soundScopeIndex)).toBe(seededIndex);
    }

    storage.clear();
    storage.set(soundScopeIndex, seededIndex);
    multiGetOverride = async () => {
      throw new Error('multiGet failed');
    };
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope('user-b');
    await store.setMobileVoiceInteractionSound('host-1', false);
    expect(storage.get(soundScopeIndex)).toBe(seededIndex);
    expect(storage.has(keyB)).toBe(false);
    await store.clearAllMobileVoiceInteractionSounds();
    expect(storage.get(soundScopeIndex)).toBe(seededIndex);
    multiGetOverride = undefined;

    const originalMultiGet = AsyncStorage.multiGet;
    (AsyncStorage as { multiGet?: typeof originalMultiGet }).multiGet = undefined;
    try {
      storage.clear();
      storage.set(soundScopeIndex, seededIndex);
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope('user-b');
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(storage.get(soundScopeIndex)).toBe(seededIndex);
      expect(storage.has(keyB)).toBe(false);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(storage.get(soundScopeIndex)).toBe(seededIndex);
    } finally {
      AsyncStorage.multiGet = originalMultiGet;
    }
  });

  it('logs a clear diagnostic after cold start when the scope index read fails and leaves persisted data and index unchanged', async () => {
    const oldKey = soundStoragePrefix + '.scope.old-account';
    const seededIndex = JSON.stringify(['old-account']);
    const oldData = JSON.stringify({ 'host-1': false });
    storage.set(soundScopeIndex, seededIndex);
    storage.set(oldKey, oldData);
    // reset-modules: simulate cold start before switching accounts and clearing
    vi.resetModules();
    const debug = await import('@/debug/mobileDebugLog');
    const records: Array<{ level: string; scope: string; args: unknown[] }> = [];
    debug.setMobileDebugSink((level, scope, args) => {
      records.push({ level, scope, args });
    });
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    multiGetOverride = async () => {
      throw Object.assign(new Error('read failed'), { code: 'EIO' });
    };
    try {
      store.setMobileVoiceInteractionSoundAccountScope('new-account');
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(storage.get(soundScopeIndex)).toBe(seededIndex);
      expect(storage.get(oldKey)).toBe(oldData);
      expect(records).toEqual([{
        level: 'warn',
        scope: 'voice',
        args: [
          'interaction sound persist skipped',
          {
            operation: 'mobile_voice_interaction_sound_clear',
            stage: 'read_failed',
            errorCode: 'EIO',
          },
        ],
      }]);
    } finally {
      multiGetOverride = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

  it('logs a clear diagnostic after cold start for a corrupt scope index and leaves persisted data and index unchanged', async () => {
    const oldKey = soundStoragePrefix + '.scope.old-account';
    const corruptIndex = '{broken-index';
    const oldData = JSON.stringify({ 'host-1': false });
    storage.set(soundScopeIndex, corruptIndex);
    storage.set(oldKey, oldData);
    // reset-modules: simulate cold start before switching accounts and clearing
    vi.resetModules();
    const debug = await import('@/debug/mobileDebugLog');
    const records: Array<{ level: string; scope: string; args: unknown[] }> = [];
    debug.setMobileDebugSink((level, scope, args) => {
      records.push({ level, scope, args });
    });
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    try {
      store.setMobileVoiceInteractionSoundAccountScope('new-account');
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(storage.get(soundScopeIndex)).toBe(corruptIndex);
      expect(storage.get(oldKey)).toBe(oldData);
      expect(records).toEqual([{
        level: 'warn',
        scope: 'voice',
        args: [
          'interaction sound persist skipped',
          {
            operation: 'mobile_voice_interaction_sound_clear',
            stage: 'index_corrupt',
            errorCode: 'INVALID_JSON',
          },
        ],
      }]);
    } finally {
      debug.setMobileDebugSink(undefined);
    }
  });

  it('logs sanitized stage/errorCode diagnostics on scope index read failure and corruption, throttles repeats, resets on recovery, and logs unreadable clear indexes', async () => {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const { setMobileDebugSink } = await import('@/debug/mobileDebugLog');
    const records: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => {
      records.push({ level, scope, args });
    });

    const keyA = `${soundStoragePrefix}.scope.acct-secret-1`;
    const seededIndex = JSON.stringify(['acct-existing-secret']);
    try {
      storage.set(soundScopeIndex, seededIndex);
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope('acct-secret-1');
      beforeStorageRead = async (key) => {
        if (key === soundScopeIndex) {
          throw Object.assign(new Error('raw-secret-exception-detail'), { code: 'EIO' });
        }
      };

      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(store.readCachedMobileVoiceInteractionSound('host-1')).toBe(false);
      expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(false);
      expect(storage.get(soundScopeIndex)).toBe(seededIndex);
      expect(storage.has(keyA)).toBe(false);
      expect(records).toHaveLength(1);
      expect(records[0]).toEqual({
        level: 'warn',
        scope: 'voice',
        args: [
          'interaction sound persist skipped',
          {
            operation: 'mobile_voice_interaction_sound_save',
            stage: 'read_failed',
            errorCode: 'EIO',
          },
        ],
      });
      const readLogText = JSON.stringify(records[0]);
      expect(readLogText).not.toContain('raw-secret-exception-detail');
      expect(readLogText).not.toContain('acct-secret-1');
      expect(readLogText).not.toContain('acct-existing-secret');

      await store.setMobileVoiceInteractionSound('host-2', false);
      await store.setMobileVoiceInteractionSound('host-3', false);
      expect(records).toHaveLength(1);

      beforeStorageRead = undefined;
      await store.setMobileVoiceInteractionSound('host-4', false);
      expect(JSON.parse(storage.get(keyA) ?? 'null')).toEqual({ 'host-4': false });
      expect(records).toHaveLength(1);

      beforeStorageRead = async (key) => {
        if (key === soundScopeIndex) {
          throw Object.assign(new Error('second-raw-detail'), { code: 'EIO' });
        }
      };
      await store.setMobileVoiceInteractionSound('host-5', false);
      expect(records).toHaveLength(2);
      expect(records[1]?.args[1]).toEqual({
        operation: 'mobile_voice_interaction_sound_save',
        stage: 'read_failed',
        errorCode: 'EIO',
      });
      beforeStorageRead = undefined;

      storage.clear();
      const corruptRaw = '{corrupt-index-payload-secret';
      storage.set(soundScopeIndex, corruptRaw);
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope('acct-secret-2');
      records.length = 0;

      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(store.readCachedMobileVoiceInteractionSound('host-1')).toBe(false);
      expect(store.resolveMobileVoiceInteractionSound('host-1')).toBe(false);
      expect(storage.get(soundScopeIndex)).toBe(corruptRaw);
      expect(storage.has(`${soundStoragePrefix}.scope.acct-secret-2`)).toBe(false);
      expect(records).toHaveLength(1);
      expect(records[0]).toEqual({
        level: 'warn',
        scope: 'voice',
        args: [
          'interaction sound persist skipped',
          {
            operation: 'mobile_voice_interaction_sound_save',
            stage: 'index_corrupt',
            errorCode: 'INVALID_JSON',
          },
        ],
      });
      const corruptLogText = JSON.stringify(records[0]);
      expect(corruptLogText).not.toContain(corruptRaw);
      expect(corruptLogText).not.toContain('acct-secret-2');

      records.length = 0;
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toEqual([{
        level: 'warn',
        scope: 'voice',
        args: [
          'interaction sound persist skipped',
          {
            operation: 'mobile_voice_interaction_sound_clear',
            stage: 'index_corrupt',
            errorCode: 'INVALID_JSON',
          },
        ],
      }]);
      records.length = 0;

      storage.clear();
      storage.set(soundScopeIndex, corruptRaw);
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope('acct-secret-3');
      const delayed = delayStorageRead(soundScopeIndex);
      const cancelledWrite = store.setMobileVoiceInteractionSound('host-1', false);
      await delayed.started;
      const clearing = store.clearAllMobileVoiceInteractionSounds();
      delayed.release();
      await Promise.all([cancelledWrite, clearing]);
      expect(records).toEqual([{
        level: 'warn',
        scope: 'voice',
        args: [
          'interaction sound persist skipped',
          {
            operation: 'mobile_voice_interaction_sound_clear',
            stage: 'index_corrupt',
            errorCode: 'INVALID_JSON',
          },
        ],
      }]);
    } finally {
      beforeStorageRead = undefined;
      setMobileDebugSink(undefined);
    }
  });

  async function startFailingIndexSession(scope: string) {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const debug = await import('@/debug/mobileDebugLog');
    const records: Array<Record<string, unknown>> = [];
    debug.setMobileDebugSink((_level, _scope, args) => {
      records.push(args[1] as Record<string, unknown>);
    });
    storage.clear();
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope(scope);
    return { store, debug, records };
  }

  const logged = (stage: string, errorCode: string) => ({
    operation: 'mobile_voice_interaction_sound_save',
    stage,
    errorCode,
  });

  it('records only allow-listed error codes and UNKNOWN for anything else', async () => {
    const { store, debug, records } = await startFailingIndexSession('ACCT_SECRET_123');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const thrown: unknown[] = [
      { code: 'ACCT_SECRET_123' },
      { code: 'A'.repeat(4096) },
      { code: { account: 'ACCT_SECRET_123' } },
      new Error('raw-detail'),
      null,
      { code: 'ENOSPC' },
    ];
    try {
      for (const [index, failure] of thrown.entries()) {
        clock.mockReturnValue(1_000_000 + index * 30_000);
        multiGetOverride = async () => { throw failure; };
        await store.setMobileVoiceInteractionSound('host-1', false);
      }
      expect(records).toEqual([
        ...Array.from({ length: 5 }, () => logged('read_failed', 'UNKNOWN')),
        logged('read_failed', 'ENOSPC'),
      ]);
    } finally {
      multiGetOverride = undefined;
      clock.mockRestore();
      debug.setMobileDebugSink(undefined);
    }
  });

  it('throttles each stage independently of the error code until the window ends or the index reads again', async () => {
    const { store, debug, records } = await startFailingIndexSession('throttle');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const failRead = (code: string) => { multiGetOverride = async () => { throw { code }; }; };
    const corrupt = () => { multiGetOverride = async () => [[soundScopeIndex, '{broken']]; };
    const save = () => store.setMobileVoiceInteractionSound('host-1', false);
    try {
      for (let turn = 0; turn < 10; turn += 1) {
        if (turn % 2 === 0) failRead(turn % 4 === 0 ? 'EIO' : 'ENOENT');
        else corrupt();
        await save();
      }
      expect(records).toEqual([logged('read_failed', 'EIO'), logged('index_corrupt', 'INVALID_JSON')]);

      records.length = 0;
      clock.mockReturnValue(129_999);
      failRead('EACCES');
      await save();
      expect(records).toEqual([]);
      clock.mockReturnValue(130_000);
      await save();
      expect(records).toEqual([logged('read_failed', 'EACCES')]);

      records.length = 0;
      multiGetOverride = async () => [[soundScopeIndex, null]];
      await save();
      failRead('EIO');
      await save();
      expect(records).toEqual([logged('read_failed', 'EIO')]);

      records.length = 0;
      multiGetOverride = undefined;
      storage.set(soundScopeIndex, '[]');
      await store.clearAllMobileVoiceInteractionSounds();
      failRead('EIO');
      await save();
      expect(records).toEqual([logged('read_failed', 'EIO')]);
    } finally {
      multiGetOverride = undefined;
      clock.mockRestore();
      debug.setMobileDebugSink(undefined);
    }
  });

  it.each([
    ['an error whose code getter throws', () => { multiGetOverride = async () => { throw { get code(): string { throw new Error('raw-getter'); } }; }; }],
    ['a multiGet accessor that throws', () => { multiGetOverride = undefined; }],
    ['a logger that throws', () => { multiGetOverride = async () => { throw { code: 'EIO' }; }; }],
  ])('keeps save and clear outcomes unchanged with %s', async (name, arrange) => {
    const { store, debug, records } = await startFailingIndexSession('outcome');
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const originalMultiGet = AsyncStorage.multiGet;
    const scopeKey = `${soundStoragePrefix}.scope.outcome`;
    const logger = name === 'a logger that throws'
      ? vi.spyOn(debug, 'mobileDebugLog').mockImplementation(() => { throw new Error('logger failed'); })
      : null;
    try {
      storage.set(soundScopeIndex, '{broken-index');
      arrange();
      if (name === 'a multiGet accessor that throws') {
        Object.defineProperty(AsyncStorage, 'multiGet', {
          configurable: true,
          get() { throw new Error('accessor failed'); },
        });
      }
      await expect(store.setMobileVoiceInteractionSound('host-1', false)).resolves.toBeUndefined();
      expect(store.readCachedMobileVoiceInteractionSound('host-1')).toBe(false);
      expect(storage.has(scopeKey)).toBe(false);
      if (logger) expect(logger).toHaveBeenCalled();

      storage.set(scopeKey, JSON.stringify({ 'host-1': false }));
      records.length = 0;
      logger?.mockClear();
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      if (logger) {
        expect(logger).toHaveBeenCalledTimes(1);
        expect(records).toEqual([]);
      } else {
        expect(records).toEqual([{
          operation: 'mobile_voice_interaction_sound_clear',
          stage: 'read_failed',
          errorCode: 'UNKNOWN',
        }]);
      }
      expect(storage.has(scopeKey)).toBe(false);
      expect(storage.get(soundScopeIndex)).toBe('{broken-index');
    } finally {
      logger?.mockRestore();
      Object.defineProperty(AsyncStorage, 'multiGet', {
        configurable: true,
        writable: true,
        value: originalMultiGet,
      });
      multiGetOverride = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

  it('still clears the readable scopes of a partly invalid index and keeps that index', async () => {
    const { store, debug, records } = await startFailingIndexSession('partly-invalid');
    const staleKey = `${soundStoragePrefix}.scope.old`;
    storage.set(soundScopeIndex, '["old",1]');
    storage.set(staleKey, '{}');
    try {
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toEqual([logged('index_corrupt', 'INVALID_INDEX_ENTRY')]);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toEqual([
        logged('index_corrupt', 'INVALID_INDEX_ENTRY'),
        {
          operation: 'mobile_voice_interaction_sound_clear',
          stage: 'index_corrupt',
          errorCode: 'INVALID_INDEX_ENTRY',
        },
      ]);
      expect(storage.has(staleKey)).toBe(false);
      expect(storage.get(soundScopeIndex)).toBe('["old",1]');
    } finally {
      debug.setMobileDebugSink(undefined);
    }
  });
  type StorageDiagnosticRecord = { level: string; scope: string; args: unknown[] };
  const storageSavedOperation = 'mobile_voice_interaction_sound_save';
  const storageClearedOperation = 'mobile_voice_interaction_sound_clear';

  function storageDiagnostic(operation: string, stage: string, errorCode: string) {
    return {
      level: 'warn',
      scope: 'voice',
      args: [
        'interaction sound persist skipped',
        { operation, stage, errorCode },
      ],
    };
  }

  function expectSanitizedStorageRecords(records: StorageDiagnosticRecord[], secrets: string[]) {
    const serialized = JSON.stringify(records);
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
    }
  }

  async function startStorageDiagnosticSession(scope: string) {
    const store = await import('@/session/mobileVoiceInteractionSoundStore');
    const debug = await import('@/debug/mobileDebugLog');
    const records: StorageDiagnosticRecord[] = [];
    debug.setMobileDebugSink((level, recordScope, args) => {
      records.push({ level, scope: recordScope, args });
    });
    storage.clear();
    beforeStorageRead = undefined;
    beforeStorageWrite = undefined;
    beforeStorageRemove = undefined;
    multiGetOverride = undefined;
    store.__resetMobileVoiceInteractionSoundCacheForTests();
    store.setMobileVoiceInteractionSoundAccountScope(scope);
    return { store, debug, records };
  }

  it('logs nothing on a normal clear of persisted settings', async () => {
    const { store, debug, records } = await startStorageDiagnosticSession('acct-normal-clear');
    try {
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toHaveLength(0);
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(storage.size).toBe(0);
      expect(records).toHaveLength(0);
    } finally {
      debug.setMobileDebugSink(undefined);
    }
  });

  it('logs each clear failure stage once with sanitized operation and stage fields', async () => {
    const scope = 'acct-secret-clear';
    const key = `${soundStoragePrefix}.scope.${scope}`;
    const { store, debug, records } = await startStorageDiagnosticSession(scope);
    const secrets = [
      scope,
      key,
      'host-secret-clear',
      'raw-remove-secret',
      'raw-shrink-secret',
      'raw-index-remove-secret',
    ];
    try {
      await store.setMobileVoiceInteractionSound('host-secret-clear', false);
      expect(records).toHaveLength(0);

      beforeStorageRemove = async (target) => {
        if (target === key) throw Object.assign(new Error('raw-remove-secret'), { code: 'EIO' });
      };
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(records).toEqual([storageDiagnostic(storageClearedOperation, 'remove_failed', 'EIO')]);
      expect(storage.has(key)).toBe(true);
      expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual([scope]);
      expectSanitizedStorageRecords(records, secrets);

      records.length = 0;
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      beforeStorageRemove = async (target) => {
        if (target === key) throw Object.assign(new Error('raw-remove-secret'), { code: 'EIO' });
      };
      beforeStorageWrite = async (target) => {
        if (target === soundScopeIndex) throw Object.assign(new Error('raw-shrink-secret'), { code: 'ENOSPC' });
      };
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(records).toEqual([
        storageDiagnostic(storageClearedOperation, 'remove_failed', 'EIO'),
        storageDiagnostic(storageClearedOperation, 'index_shrink_failed', 'ENOSPC'),
      ]);
      expect(storage.has(key)).toBe(true);
      expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual([scope]);
      expectSanitizedStorageRecords(records, secrets);

      records.length = 0;
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      beforeStorageWrite = undefined;
      beforeStorageRemove = async (target) => {
        if (target === soundScopeIndex) throw Object.assign(new Error('raw-index-remove-secret'), { code: 'EACCES' });
      };
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(storage.has(key)).toBe(false);
      expect(storage.has(soundScopeIndex)).toBe(true);
      expect(records).toEqual([storageDiagnostic(storageClearedOperation, 'index_remove_failed', 'EACCES')]);
      expectSanitizedStorageRecords(records, secrets);
    } finally {
      beforeStorageRemove = undefined;
      beforeStorageWrite = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

  it('logs each save failure stage once with sanitized operation and stage fields', async () => {
    const scope = 'acct-secret-save';
    const key = `${soundStoragePrefix}.scope.${scope}`;
    const { store, debug, records } = await startStorageDiagnosticSession(scope);
    const secrets = [
      scope,
      key,
      'host-secret-save',
      'raw-data-read-secret',
      'raw-index-write-secret',
      'raw-data-write-secret',
    ];
    try {
      beforeStorageRead = async (target) => {
        if (target === key) throw Object.assign(new Error('raw-data-read-secret'), { code: 'EIO' });
      };
      await expect(store.setMobileVoiceInteractionSound('host-secret-save', false)).resolves.toBeUndefined();
      expect(store.readCachedMobileVoiceInteractionSound('host-secret-save')).toBe(false);
      expect(storage.has(key)).toBe(false);
      expect(records).toEqual([storageDiagnostic(storageSavedOperation, 'data_read_failed', 'EIO')]);
      expectSanitizedStorageRecords(records, secrets);

      records.length = 0;
      storage.clear();
      beforeStorageRead = undefined;
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope(scope);
      beforeStorageWrite = async (target) => {
        if (target === soundScopeIndex) throw Object.assign(new Error('raw-index-write-secret'), { code: 'ENOSPC' });
      };
      await expect(store.setMobileVoiceInteractionSound('host-secret-save', false)).resolves.toBeUndefined();
      expect(store.readCachedMobileVoiceInteractionSound('host-secret-save')).toBe(false);
      expect(storage.has(key)).toBe(false);
      expect(storage.has(soundScopeIndex)).toBe(false);
      expect(records).toEqual([storageDiagnostic(storageSavedOperation, 'index_write_failed', 'ENOSPC')]);
      expectSanitizedStorageRecords(records, secrets);

      records.length = 0;
      storage.clear();
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope(scope);
      beforeStorageWrite = async (target) => {
        if (target === key) throw Object.assign(new Error('raw-data-write-secret'), { code: 'EACCES' });
      };
      await expect(store.setMobileVoiceInteractionSound('host-secret-save', false)).resolves.toBeUndefined();
      expect(store.readCachedMobileVoiceInteractionSound('host-secret-save')).toBe(false);
      expect(storage.has(key)).toBe(false);
      expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual([scope]);
      expect(records).toEqual([storageDiagnostic(storageSavedOperation, 'data_write_failed', 'EACCES')]);
      expectSanitizedStorageRecords(records, secrets);
    } finally {
      beforeStorageRead = undefined;
      beforeStorageWrite = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

  it('logs only one remove failure diagnostic when multiple accounts fail to clear', async () => {
    const { store, debug, records } = await startStorageDiagnosticSession('acct-secret-a');
    const keyA = `${soundStoragePrefix}.scope.acct-secret-a`;
    const keyB = `${soundStoragePrefix}.scope.acct-secret-b`;
    try {
      await store.setMobileVoiceInteractionSound('host-a', false);
      store.setMobileVoiceInteractionSoundAccountScope('acct-secret-b');
      await store.setMobileVoiceInteractionSound('host-b', false);
      expect(records).toHaveLength(0);
      const failingKeys = new Set([keyA, keyB]);
      beforeStorageRemove = async (target) => {
        if (failingKeys.has(target)) {
          throw Object.assign(new Error('raw-multi-remove-secret'), { code: 'EIO' });
        }
      };
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(records).toEqual([storageDiagnostic(storageClearedOperation, 'remove_failed', 'EIO')]);
      expect(storage.has(keyA)).toBe(true);
      expect(storage.has(keyB)).toBe(true);
      expect(new Set(JSON.parse(storage.get(soundScopeIndex) ?? 'null') as string[])).toEqual(
        new Set(['acct-secret-a', 'acct-secret-b']),
      );
      expectSanitizedStorageRecords(records, [
        'acct-secret-a',
        'acct-secret-b',
        keyA,
        keyB,
        'host-a',
        'host-b',
        'raw-multi-remove-secret',
      ]);
    } finally {
      beforeStorageRemove = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

  it('keeps outcomes unchanged and logs UNKNOWN when new failure code getters throw', async () => {
    const scope = 'acct-secret-getter';
    const key = `${soundStoragePrefix}.scope.${scope}`;
    const { store, debug, records } = await startStorageDiagnosticSession(scope);
    const throwingCodeError = () => ({
      get code(): string {
        throw new Error('raw-getter-secret');
      },
    });
    try {
      beforeStorageRead = async (target) => {
        if (target === key) throw throwingCodeError();
      };
      await expect(store.setMobileVoiceInteractionSound('host-getter', false)).resolves.toBeUndefined();
      expect(store.readCachedMobileVoiceInteractionSound('host-getter')).toBe(false);
      expect(storage.has(key)).toBe(false);
      expect(records).toEqual([storageDiagnostic(storageSavedOperation, 'data_read_failed', 'UNKNOWN')]);

      records.length = 0;
      storage.clear();
      beforeStorageRead = undefined;
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope(scope);
      beforeStorageWrite = async (target) => {
        if (target === soundScopeIndex) throw throwingCodeError();
      };
      await expect(store.setMobileVoiceInteractionSound('host-getter', false)).resolves.toBeUndefined();
      expect(store.readCachedMobileVoiceInteractionSound('host-getter')).toBe(false);
      expect(storage.has(key)).toBe(false);
      expect(storage.has(soundScopeIndex)).toBe(false);
      expect(records).toEqual([storageDiagnostic(storageSavedOperation, 'index_write_failed', 'UNKNOWN')]);

      records.length = 0;
      storage.clear();
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope(scope);
      beforeStorageWrite = async (target) => {
        if (target === key) throw throwingCodeError();
      };
      await expect(store.setMobileVoiceInteractionSound('host-getter', false)).resolves.toBeUndefined();
      expect(store.readCachedMobileVoiceInteractionSound('host-getter')).toBe(false);
      expect(storage.has(key)).toBe(false);
      expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual([scope]);
      expect(records).toEqual([storageDiagnostic(storageSavedOperation, 'data_write_failed', 'UNKNOWN')]);

      records.length = 0;
      storage.clear();
      beforeStorageWrite = undefined;
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope(scope);
      await store.setMobileVoiceInteractionSound('host-getter', false);
      records.length = 0;
      beforeStorageRemove = async (target) => {
        if (target === key) throw throwingCodeError();
      };
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(storage.has(key)).toBe(true);
      expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual([scope]);
      expect(records).toEqual([storageDiagnostic(storageClearedOperation, 'remove_failed', 'UNKNOWN')]);

      records.length = 0;
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      beforeStorageRemove = async (target) => {
        if (target === key) throw throwingCodeError();
      };
      beforeStorageWrite = async (target) => {
        if (target === soundScopeIndex) throw throwingCodeError();
      };
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(storage.has(key)).toBe(true);
      expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual([scope]);
      expect(records).toEqual([
        storageDiagnostic(storageClearedOperation, 'remove_failed', 'UNKNOWN'),
        storageDiagnostic(storageClearedOperation, 'index_shrink_failed', 'UNKNOWN'),
      ]);

      records.length = 0;
      beforeStorageWrite = undefined;
      beforeStorageRemove = async (target) => {
        if (target === soundScopeIndex) throw throwingCodeError();
      };
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(storage.has(key)).toBe(false);
      expect(storage.has(soundScopeIndex)).toBe(true);
      expect(records).toEqual([storageDiagnostic(storageClearedOperation, 'index_remove_failed', 'UNKNOWN')]);
      expectSanitizedStorageRecords(records, [scope, key, 'raw-getter-secret', 'host-getter']);
    } finally {
      beforeStorageRead = undefined;
      beforeStorageWrite = undefined;
      beforeStorageRemove = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

  it('keeps new failure outcomes unchanged when logging itself throws', async () => {
    const scope = 'acct-logger-throws';
    const key = `${soundStoragePrefix}.scope.${scope}`;
    const { store, debug, records } = await startStorageDiagnosticSession(scope);
    const logger = vi.spyOn(debug, 'mobileDebugLog').mockImplementation(() => {
      throw new Error('logger failed');
    });
    try {
      beforeStorageRead = async (target) => {
        if (target === key) throw Object.assign(new Error('read failed'), { code: 'EIO' });
      };
      await expect(store.setMobileVoiceInteractionSound('host-logger', false)).resolves.toBeUndefined();
      expect(store.readCachedMobileVoiceInteractionSound('host-logger')).toBe(false);
      expect(storage.has(key)).toBe(false);
      expect(logger).toHaveBeenCalled();

      logger.mockClear();
      beforeStorageRead = undefined;
      storage.clear();
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope(scope);
      await store.setMobileVoiceInteractionSound('host-logger', false);
      records.length = 0;
      beforeStorageRemove = async (target) => {
        if (target === key) throw Object.assign(new Error('remove failed'), { code: 'EIO' });
      };
      beforeStorageWrite = async (target) => {
        if (target === soundScopeIndex) throw Object.assign(new Error('shrink failed'), { code: 'ENOSPC' });
      };
      await expect(store.clearAllMobileVoiceInteractionSounds()).resolves.toBeUndefined();
      expect(storage.has(key)).toBe(true);
      expect(JSON.parse(storage.get(soundScopeIndex) ?? 'null')).toEqual([scope]);
      expect(logger).toHaveBeenCalledTimes(2);
      expect(records).toHaveLength(0);
    } finally {
      logger.mockRestore();
      beforeStorageRead = undefined;
      beforeStorageWrite = undefined;
      beforeStorageRemove = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

  it('stays silent when a cancelled or superseded save fails at each stage', async () => {
    const { store, debug, records } = await startStorageDiagnosticSession('stale-scope');
    try {
      const readKey = `${soundStoragePrefix}.scope.stale-scope`;
      let markReadStarted!: () => void;
      let releaseRead!: () => void;
      const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      beforeStorageRead = async (target) => {
        if (target !== readKey) return;
        markReadStarted();
        await readGate;
        throw Object.assign(new Error('stale read failed'), { code: 'EIO' });
      };
      const writingRead = store.setMobileVoiceInteractionSound('host-1', false);
      await readStarted;
      const clearingWhileRead = store.clearAllMobileVoiceInteractionSounds();
      releaseRead();
      await Promise.all([writingRead, clearingWhileRead]);
      expect(records).toHaveLength(0);

      beforeStorageRead = undefined;
      storage.clear();
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope('stale-index');
      let markIndexStarted!: () => void;
      let releaseIndex!: () => void;
      const indexStarted = new Promise<void>((resolve) => { markIndexStarted = resolve; });
      const indexGate = new Promise<void>((resolve) => { releaseIndex = resolve; });
      beforeStorageWrite = async (target) => {
        if (target !== soundScopeIndex) return;
        markIndexStarted();
        await indexGate;
        throw Object.assign(new Error('stale index failed'), { code: 'ENOSPC' });
      };
      const writingIndex = store.setMobileVoiceInteractionSound('host-1', false);
      await indexStarted;
      store.setMobileVoiceInteractionSoundAccountScope('stale-index-next');
      releaseIndex();
      await writingIndex;
      expect(records).toHaveLength(0);

      beforeStorageWrite = undefined;
      storage.clear();
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      const clearKey = `${soundStoragePrefix}.scope.stale-data`;
      storage.set(soundScopeIndex, JSON.stringify(['stale-data']));
      store.setMobileVoiceInteractionSoundAccountScope('stale-data');
      let markDataStarted!: () => void;
      let releaseData!: () => void;
      const dataStarted = new Promise<void>((resolve) => { markDataStarted = resolve; });
      const dataGate = new Promise<void>((resolve) => { releaseData = resolve; });
      beforeStorageWrite = async (target) => {
        if (target !== clearKey) return;
        markDataStarted();
        await dataGate;
        throw Object.assign(new Error('stale data failed'), { code: 'EACCES' });
      };
      const writingData = store.setMobileVoiceInteractionSound('host-1', false);
      await dataStarted;
      const clearingWhileWrite = store.clearAllMobileVoiceInteractionSounds();
      releaseData();
      await Promise.all([writingData, clearingWhileWrite]);
      expect(records).toHaveLength(0);
    } finally {
      beforeStorageRead = undefined;
      beforeStorageWrite = undefined;
      beforeStorageRemove = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

  it('throttles each save failure stage for 30 seconds and resets it after recovery', async () => {
    const { store, debug, records } = await startStorageDiagnosticSession('throttle-read');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(200_000);
    try {
      const readKey = `${soundStoragePrefix}.scope.throttle-read`;
      beforeStorageRead = async (target) => {
        if (target === readKey) throw { code: 'EIO' };
      };
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toEqual([storageDiagnostic(storageSavedOperation, 'data_read_failed', 'EIO')]);
      await store.setMobileVoiceInteractionSound('host-1', true);
      expect(records).toHaveLength(1);
      clock.mockReturnValue(229_999);
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toHaveLength(1);
      clock.mockReturnValue(230_000);
      await store.setMobileVoiceInteractionSound('host-1', true);
      expect(records).toHaveLength(2);
      beforeStorageRead = undefined;
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toHaveLength(2);
      clock.mockReturnValue(230_001);
      beforeStorageRead = async (target) => {
        if (target === readKey) throw { code: 'EACCES' };
      };
      await store.setMobileVoiceInteractionSound('host-1', true);
      expect(records).toHaveLength(3);
      expect(records[2]).toEqual(storageDiagnostic(storageSavedOperation, 'data_read_failed', 'EACCES'));

      records.length = 0;
      beforeStorageRead = undefined;
      storage.clear();
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope('throttle-index');
      clock.mockReturnValue(300_000);
      beforeStorageWrite = async (target) => {
        if (target === soundScopeIndex) throw { code: 'ENOSPC' };
      };
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toEqual([storageDiagnostic(storageSavedOperation, 'index_write_failed', 'ENOSPC')]);
      await store.setMobileVoiceInteractionSound('host-1', true);
      expect(records).toHaveLength(1);
      clock.mockReturnValue(329_999);
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toHaveLength(1);
      clock.mockReturnValue(330_000);
      await store.setMobileVoiceInteractionSound('host-1', true);
      expect(records).toHaveLength(2);
      beforeStorageWrite = undefined;
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toHaveLength(2);
      expect(storage.has(`${soundStoragePrefix}.scope.throttle-index`)).toBe(true);
      store.setMobileVoiceInteractionSoundAccountScope('throttle-index-next');
      clock.mockReturnValue(330_001);
      beforeStorageWrite = async (target) => {
        if (target === soundScopeIndex) throw { code: 'EBUSY' };
      };
      await store.setMobileVoiceInteractionSound('host-2', false);
      expect(records).toHaveLength(3);
      expect(records[2]).toEqual(storageDiagnostic(storageSavedOperation, 'index_write_failed', 'EBUSY'));

      records.length = 0;
      beforeStorageWrite = undefined;
      storage.clear();
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      store.setMobileVoiceInteractionSoundAccountScope('throttle-write');
      const writeKey = `${soundStoragePrefix}.scope.throttle-write`;
      clock.mockReturnValue(400_000);
      beforeStorageWrite = async (target) => {
        if (target === writeKey) throw { code: 'EACCES' };
      };
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toEqual([storageDiagnostic(storageSavedOperation, 'data_write_failed', 'EACCES')]);
      await store.setMobileVoiceInteractionSound('host-1', true);
      expect(records).toHaveLength(1);
      clock.mockReturnValue(429_999);
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toHaveLength(1);
      clock.mockReturnValue(430_000);
      await store.setMobileVoiceInteractionSound('host-1', true);
      expect(records).toHaveLength(2);
      beforeStorageWrite = undefined;
      await store.setMobileVoiceInteractionSound('host-1', false);
      expect(records).toHaveLength(2);
      expect(storage.has(writeKey)).toBe(true);
      clock.mockReturnValue(430_001);
      beforeStorageWrite = async (target) => {
        if (target === writeKey) throw { code: 'EBUSY' };
      };
      await store.setMobileVoiceInteractionSound('host-1', true);
      expect(records).toHaveLength(3);
      expect(records[2]).toEqual(storageDiagnostic(storageSavedOperation, 'data_write_failed', 'EBUSY'));
    } finally {
      clock.mockRestore();
      beforeStorageRead = undefined;
      beforeStorageWrite = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

  it('throttles each clear failure stage for 30 seconds and resets it after recovery', async () => {
    const { store, debug, records } = await startStorageDiagnosticSession('throttle-clear-remove');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(500_000);
    try {
      const removeKey = `${soundStoragePrefix}.scope.throttle-clear-remove`;
      await store.setMobileVoiceInteractionSound('host-1', false);
      beforeStorageRemove = async (target) => {
        if (target === removeKey) throw { code: 'EIO' };
      };
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toEqual([storageDiagnostic(storageClearedOperation, 'remove_failed', 'EIO')]);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(1);
      clock.mockReturnValue(529_999);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(1);
      clock.mockReturnValue(530_000);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(2);
      beforeStorageRemove = undefined;
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(2);
      expect(storage.size).toBe(0);
      clock.mockReturnValue(530_001);
      beforeStorageRemove = async (target) => {
        if (target === removeKey) throw { code: 'EACCES' };
      };
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(3);
      expect(records[2]).toEqual(storageDiagnostic(storageClearedOperation, 'remove_failed', 'EACCES'));

      records.length = 0;
      beforeStorageRemove = undefined;
      beforeStorageWrite = undefined;
      storage.clear();
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      const shrinkScope = 'throttle-clear-shrink';
      const shrinkKey = `${soundStoragePrefix}.scope.${shrinkScope}`;
      store.setMobileVoiceInteractionSoundAccountScope(shrinkScope);
      await store.setMobileVoiceInteractionSound('host-1', false);
      records.length = 0;
      clock.mockReturnValue(600_000);
      beforeStorageRemove = async (target) => {
        if (target === shrinkKey) throw { code: 'EIO' };
      };
      beforeStorageWrite = async (target) => {
        if (target === soundScopeIndex) throw { code: 'ENOSPC' };
      };
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toEqual([
        storageDiagnostic(storageClearedOperation, 'remove_failed', 'EIO'),
        storageDiagnostic(storageClearedOperation, 'index_shrink_failed', 'ENOSPC'),
      ]);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(2);
      clock.mockReturnValue(629_999);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(2);
      clock.mockReturnValue(630_000);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(4);
      beforeStorageWrite = undefined;
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(4);
      clock.mockReturnValue(630_001);
      beforeStorageWrite = async (target) => {
        if (target === soundScopeIndex) throw { code: 'EBUSY' };
      };
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(5);
      expect(records[4]).toEqual(storageDiagnostic(storageClearedOperation, 'index_shrink_failed', 'EBUSY'));

      records.length = 0;
      beforeStorageRemove = undefined;
      beforeStorageWrite = undefined;
      storage.clear();
      store.__resetMobileVoiceInteractionSoundCacheForTests();
      const indexScope = 'throttle-clear-index';
      store.setMobileVoiceInteractionSoundAccountScope(indexScope);
      await store.setMobileVoiceInteractionSound('host-1', false);
      records.length = 0;
      clock.mockReturnValue(700_000);
      beforeStorageRemove = async (target) => {
        if (target === soundScopeIndex) throw { code: 'EACCES' };
      };
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toEqual([
        storageDiagnostic(storageClearedOperation, 'index_remove_failed', 'EACCES'),
      ]);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(1);
      clock.mockReturnValue(729_999);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(1);
      clock.mockReturnValue(730_000);
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(2);
      beforeStorageRemove = undefined;
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(2);
      expect(storage.size).toBe(0);
      clock.mockReturnValue(730_001);
      beforeStorageRemove = async (target) => {
        if (target === soundScopeIndex) throw { code: 'EBUSY' };
      };
      await store.clearAllMobileVoiceInteractionSounds();
      expect(records).toHaveLength(3);
      expect(records[2]).toEqual(
        storageDiagnostic(storageClearedOperation, 'index_remove_failed', 'EBUSY'),
      );
    } finally {
      clock.mockRestore();
      beforeStorageRemove = undefined;
      beforeStorageWrite = undefined;
      debug.setMobileDebugSink(undefined);
    }
  });

});
