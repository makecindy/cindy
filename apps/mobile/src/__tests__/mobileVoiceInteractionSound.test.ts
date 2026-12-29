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
});
