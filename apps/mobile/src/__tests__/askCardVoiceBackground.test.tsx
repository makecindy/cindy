// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AsrEvent } from '@cindy/voice-input-core';

import { __testing } from '@/session/mobileRealtimeAudio';
import { hydrateMobileSpokenLocale } from '@/session/mobileSpokenLocaleStore';
import { useAskCardVoice } from '@/session/useAskCardVoice';

const app = vi.hoisted(() => ({
  platform: { OS: 'ios' },
  currentState: 'active',
  listeners: new Set<(state: string) => void>(),
  addEventListener(_name: string, listener: (state: string) => void) {
    this.listeners.add(listener);
    return { remove: () => this.listeners.delete(listener) };
  },
  getPermission: vi.fn(async () => ({ granted: true })),
  requestPermission: vi.fn(async () => ({ granted: true })),
}));

const mic = vi.hoisted(() => ({
  starts: [] as string[],
  async start() { this.starts.push(app.currentState); },
  stop: vi.fn(async () => undefined),
  listeners: new Map<string, (event: unknown) => void>(),
  addListener(name: string, listener: (event: unknown) => void) {
    this.listeners.set(name, listener);
    return { remove: () => this.listeners.delete(name) };
  },
}));

vi.mock('react-native', () => ({ AppState: app, Platform: app.platform }));
vi.mock('expo-modules-core', () => ({
  requireNativeModule: (id: string) => {
    if (id === 'XdtMobileRealtimeAudio') return mic;
    throw new Error(id);
  },
  requireOptionalNativeModule: () => null,
  UnavailabilityError: class extends Error {},
}));
vi.mock('expo-audio', () => ({
  getRecordingPermissionsAsync: app.getPermission,
  requestRecordingPermissionsAsync: app.requestPermission,
}));
vi.mock('expo-localization', () => ({ getLocales: () => [] }));
vi.mock('@/auth/secureStorage', () => ({ getSecureItem: async () => null, setSecureItem: vi.fn(), deleteSecureItem: vi.fn() }));
vi.mock('@/platform/haptics', () => ({ playHaptic: vi.fn() }));
vi.mock('@/session/askCardAuth', () => ({ useAskCardAuth: () => ({}) }));
vi.mock('@/session/useMobileFailedVoiceRetry', () => ({ useMobileFailedVoiceRetry: () => ({ clear: vi.fn(), retain: vi.fn() }) }));
vi.mock('@/session/useSpeakerFilterNotice', () => ({ useSpeakerFilterNotice: () => ({ show: vi.fn(), clear: vi.fn() }) }));
vi.mock('@/session/mobileSpeakerFilter', () => ({ createMobileSpeakerGate: async () => undefined }));
vi.mock('@/session/mobileVoiceInteractionSoundStore', () => ({ hydrateMobileVoiceInteractionSounds: async () => undefined }));
vi.mock('@/session/mobileSpokenLocaleStore', () => ({
  hydrateMobileSpokenLocale: vi.fn(async () => undefined),
  resolveMobileOnDeviceSpeechLocale: () => 'en-US',
  recordObservedSpokenText: vi.fn(),
}));
vi.mock('@/session/mobileOnDeviceAsrProvider', () => ({
  createMobileOnDeviceAsrProvider: () => null,
  warmOnDeviceSpeechAssets: vi.fn(),
}));
vi.mock('@/session/mobileCindyVoiceSession', () => ({
  CINDY_MANAGED_REFINER_PROVIDER: 'auto',
  MobileCindyVoiceRunContext: class {},
  createMobileCindyVoiceCredential: (hostDeviceId: string) => ({
    hostDeviceId,
    asr: { provider: 'litellm-gpt-realtime-whisper', pcmSampleRate: 16000 },
    settings: { refinementEnabled: false, playInteractionSound: false },
  }),
}));

let emitAsr: (event: AsrEvent) => void;
vi.mock('@/session/mobileRealtimeAsrProvider', () => ({
  createMobileAsrProvider: () => ({
    onEvent(callback: typeof emitAsr) { emitAsr = callback; },
    async start() { emitAsr({ type: 'connected', at: Date.now() }); },
    async recover() { throw new Error('offline'); },
    appendAudio: vi.fn(),
    stop: vi.fn(async () => undefined),
    flushAudio: vi.fn(async () => undefined),
  }),
}));

let root: Root | undefined;
let voice: ReturnType<typeof useAskCardVoice>;
let answer: string;

function Card() {
  const input = {
    deviceId: 'computer',
    answerScopeKey: 'question-1',
    getText: () => answer,
    getSelection: () => ({ start: answer.length, end: answer.length }),
    setText: (text: string) => { answer = text; },
  };
  voice = useAskCardVoice(input);
  return null;
}

async function changeState(state: 'active' | 'inactive' | 'background') {
  await act(async () => {
    app.currentState = state;
    for (const listener of [...app.listeners]) listener(state);
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function tapMic() {
  await act(async () => {
    voice.toggle();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(100);
  });
}

async function firstFrame() {
  expect(mic.listeners.has('onAudioChunk')).toBe(true);
  await act(async () => {
    mic.listeners.get('onAudioChunk')?.({
      chunkIndex: 0, base64Pcm16: '6APoAw==', sampleRate: 16000, capturedAt: Date.now(), durationMs: 0.125,
    });
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(voice.listening).toBe(true);
}

function delayLocale() {
  let finish!: () => void;
  vi.mocked(hydrateMobileSpokenLocale).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  return async () => {
    await act(async () => {
      finish();
      await vi.advanceTimersByTimeAsync(100);
    });
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  app.currentState = 'active';
  app.platform.OS = 'ios';
  mic.starts.length = 0;
  answer = '';
  root = createRoot(document.createElement('div'));
  await act(async () => root?.render(createElement(Card)));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  await vi.advanceTimersByTimeAsync(100);
  __testing.resetNativeBindingForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(hydrateMobileSpokenLocale).mockReset();
  vi.clearAllMocks();
  app.listeners.clear();
  mic.listeners.clear();
});

describe('ask card dictation across app state changes', () => {
  it('releases capture and keeps dictated text for the next foreground recording', async () => {
    await tapMic();
    await firstFrame();
    await act(async () => {
      emitAsr({ type: 'stable', text: 'First answer', at: Date.now() });
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(answer).toBe('First answer');
    await changeState('background');
    expect(mic.stop).toHaveBeenCalledTimes(1);
    expect(voice.busy).toBe(false);
    expect(answer).toBe('First answer');
    await changeState('active');
    await tapMic();
    await firstFrame();
    expect(mic.starts).toEqual(['active', 'active']);
    expect(answer).toBe('First answer');
  });

  it('does not start capture in the background after permission and slow locale loading', async () => {
    const finish = delayLocale();
    await tapMic();
    expect(hydrateMobileSpokenLocale).toHaveBeenCalledOnce();
    expect(mic.starts).toEqual([]);
    await changeState('background');
    await finish();
    expect(mic.starts).toEqual([]);
    expect(voice.busy).toBe(false);
  });

  it('checks the foreground state before starting even if the change event is late', async () => {
    const finish = delayLocale();
    await tapMic();
    expect(hydrateMobileSpokenLocale).toHaveBeenCalledOnce();
    app.currentState = 'background';
    await finish();
    expect(mic.starts).toEqual([]);
    expect(voice.busy).toBe(false);
    expect(voice.error).toBeNull();
  });

  it('ignores the old locale result after a new foreground recording has started', async () => {
    const finish = delayLocale();
    await tapMic();
    expect(hydrateMobileSpokenLocale).toHaveBeenCalledOnce();
    await changeState('background');
    await changeState('active');
    await tapMic();
    expect(mic.starts).toEqual(['active']);
    await firstFrame();
    await finish();
    expect(mic.starts).toEqual(['active']);
    expect(mic.stop).not.toHaveBeenCalled();
    expect(voice.listening).toBe(true);
  });

  it('cancels before the first frame without restarting capture in the background', async () => {
    await tapMic();
    expect(mic.starts).toEqual(['active']);
    await changeState('background');
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(mic.starts).toEqual(['active']);
    expect(mic.stop).toHaveBeenCalledTimes(1);
    expect(voice.busy).toBe(false);
    await changeState('active');
    await tapMic();
    await firstFrame();
    expect(mic.starts).toEqual(['active', 'active']);
  });

  async function openAndroidPermissionPrompt() {
    app.platform.OS = 'android';
    const permission = Promise.withResolvers<{ granted: boolean }>();
    app.getPermission.mockResolvedValueOnce({ granted: false });
    app.requestPermission.mockReturnValueOnce(permission.promise);
    await tapMic();
    expect(app.requestPermission).toHaveBeenCalledOnce();
    await changeState('background');
    return () => act(async () => { permission.resolve({ granted: true }); });
  }

  it.each(['grant first', 'active first'])('starts once after the Android system prompt (%s)', async (order) => {
    const grant = await openAndroidPermissionPrompt();
    if (order === 'grant first') {
      await grant();
      expect(mic.starts).toEqual([]);
      await changeState('active');
    } else {
      await changeState('active');
      expect(mic.starts).toEqual([]);
      await grant();
    }
    expect(mic.starts).toEqual(['active']);
    await firstFrame();
  });

  it.each(['cancel', 'unmount'])('honours %s while waiting for Android permission', async (action) => {
    const grant = await openAndroidPermissionPrompt();
    await changeState('active');
    if (action === 'cancel') {
      expect(voice.starting).toBe(true);
      await tapMic();
    } else act(() => { root?.unmount(); root = undefined; });
    await grant();
    expect(mic.starts).toEqual([]);
    expect(app.listeners.size).toBe(0);
  });

  it.each(['inactive', 'background'] as const)('abandons preflight when the app becomes %s', async (state) => {
    if (state === 'background') app.platform.OS = 'android';
    const preflight = Promise.withResolvers<{ granted: boolean }>();
    app.getPermission.mockReturnValueOnce(preflight.promise);
    await tapMic();
    expect(app.getPermission).toHaveBeenCalledOnce();
    await changeState(state);
    await act(async () => { preflight.resolve({ granted: false }); });
    await changeState('active');
    expect(app.requestPermission).not.toHaveBeenCalled();
    expect(mic.starts).toEqual([]);
    expect(voice.busy).toBe(false);
  });

  it('cancels a real background transition after the Android prompt while loading settings', async () => {
    const finish = delayLocale();
    const grant = await openAndroidPermissionPrompt();
    await changeState('active');
    await grant();
    expect(hydrateMobileSpokenLocale).toHaveBeenCalledOnce();
    await changeState('background');
    await changeState('active');
    await finish();
    expect(mic.starts).toEqual([]);
    expect(voice.busy).toBe(false);
  });

  it('waits out the iOS permission prompt without cancelling the start', async () => {
    let allow!: () => void;
    app.getPermission.mockResolvedValueOnce({ granted: false });
    app.requestPermission.mockImplementationOnce(() => new Promise((resolve) => {
      allow = () => resolve({ granted: true });
    }));
    await tapMic();
    expect(app.requestPermission).toHaveBeenCalledOnce();
    await changeState('inactive');
    await act(async () => { allow(); });
    expect(mic.starts).toEqual([]);
    await changeState('active');
    await firstFrame();
    expect(mic.starts).toEqual(['active']);
  });

  it('waits until active when locale loading finishes during a brief interruption', async () => {
    const finish = delayLocale();
    await tapMic();
    await changeState('inactive');
    await finish();
    expect(mic.starts).toEqual([]);
    await changeState('active');
    await firstFrame();
    expect(mic.starts).toEqual(['active']);
  });

  it('keeps listening through a brief inactive state', async () => {
    await tapMic();
    await firstFrame();
    await changeState('inactive');
    await changeState('active');
    expect(voice.listening).toBe(true);
    expect(mic.stop).not.toHaveBeenCalled();
    expect(mic.starts).toEqual(['active']);
  });

  it.each(['error', 'disconnected', 'unmount'] as const)('releases capture on %s', async (reason) => {
    await tapMic();
    await firstFrame();
    await act(async () => {
      if (reason === 'unmount') {
        root?.unmount();
        root = undefined;
      } else if (reason === 'error') {
        emitAsr({ type: 'error', message: 'recognition failed', at: Date.now() });
      } else {
        emitAsr({ type: 'disconnected', at: Date.now() });
      }
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(mic.stop).toHaveBeenCalledTimes(1);
    expect(mic.listeners.has('onAudioChunk')).toBe(false);
    if (root) expect(voice.busy).toBe(false);
    expect(app.listeners.size).toBe(0);
  });
});
