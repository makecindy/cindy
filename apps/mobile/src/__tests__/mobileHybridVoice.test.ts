import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AsrEvent, AsrProvider, AudioTrace } from '@cindy/voice-input-core';

const hoisted = vi.hoisted(() => {
  const storage = new Map<string, string>();
  const transcriptListeners = new Set<(event: {
    sessionId: string;
    settled: string;
    pending: string;
    text: string;
    isFinal: boolean;
  }) => void>();
  const errorListeners = new Set<(event: { sessionId: string; reason: string }) => void>();
  const appended: Array<{ sessionId: string; base64Pcm16: string }> = [];
  const nativeModule = {
    supported: true,
    pcmSpeechSupported: true,
    externalOverlaySupported: true,
    availability: vi.fn(async () => 'ready'),
    prepareAssets: vi.fn(async () => true),
    startPcmTranscription: vi.fn(async () => true),
    appendPcm16: vi.fn((sessionId: string, base64Pcm16: string) => {
      appended.push({ sessionId, base64Pcm16 });
    }),
    finishPcmTranscription: vi.fn(async () => ''),
    cancelPcmTranscription: vi.fn(),
    updateExternalOverlay: vi.fn(),
    dismissExternalOverlay: vi.fn(),
    addListener: vi.fn((eventName: string, listener: (event: never) => void) => {
      if (eventName === 'onPcmTranscript') {
        transcriptListeners.add(listener as never);
        return { remove: () => transcriptListeners.delete(listener as never) };
      }
      errorListeners.add(listener as never);
      return { remove: () => errorListeners.delete(listener as never) };
    }),
  };
  return {
    storage,
    transcriptListeners,
    errorListeners,
    appended,
    nativeModule,
  };
});

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => hoisted.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      hoisted.storage.set(key, value);
    }),
  },
}));

vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: vi.fn(async () => null),
  setSecureItem: vi.fn(async () => undefined),
  deleteSecureItem: vi.fn(async () => undefined),
}));

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => hoisted.nativeModule,
  requireNativeModule: () => {
    throw new Error('not available');
  },
  UnavailabilityError: class UnavailabilityError extends Error {},
}));

vi.mock('@/config/env', () => ({
  AUTH_REGION: 'global',
  DEVICE_LINK_API_BASE_URL: 'https://api.example.com',
  VOICE_API_BASE_URL: 'https://voice.example.com',
}));

vi.mock('@/i18n', () => ({
  i18n: {
    language: 'en',
    t: (key: string) => key,
  },
}));

import {
  __testing as onDeviceTesting,
  createMobileOnDeviceAsrProvider,
  encodeArrayBufferToBase64,
  warmOnDeviceSpeechAssets,
} from '@/session/mobileOnDeviceAsrProvider';
import {
  __testing as spokenLocaleTesting,
  hydrateMobileSpokenLocale,
  recordObservedSpokenText,
  resolveMobileOnDeviceSpeechLocale,
} from '@/session/mobileSpokenLocaleStore';
import { createMobileVoiceControllerSession } from '@/session/mobileVoiceController';
import { subscribeVoiceRecordingLevel } from '@/session/voiceRecordingLevel';
import type { StoredMobileVoiceCredential } from '@/session/mobileVoiceCredentialStore';

class FakeCloudAsr implements AsrProvider {
  private readonly callbacks: Array<(event: AsrEvent) => void> = [];
  startImpl: () => Promise<void> = async () => {
    this.emit({ type: 'connected', at: Date.now() });
  };
  flushImpl: () => Promise<void> = async () => undefined;

  onEvent(callback: (event: AsrEvent) => void): void {
    this.callbacks.push(callback);
  }

  emit(event: AsrEvent): void {
    for (const callback of this.callbacks) {
      callback(event);
    }
  }

  async start(): Promise<void> {
    await this.startImpl();
  }

  appendAudio(_chunk: ArrayBuffer, _trace?: AudioTrace): void {}

  async flushAudio(): Promise<void> {
    await this.flushImpl();
  }

  async stop(): Promise<void> {}
}

function makeCredential(): StoredMobileVoiceCredential {
  return {
    temporary: true,
    credentialVersion: 1,
    issuedAt: '2026-12-14T00:00:00.000Z',
    proxyBaseUrl: 'https://voice.example.com',
    proxyApiKey: 'ticket',
    asr: {
      provider: 'litellm-volcengine-sauc-asr',
      model: 'volcengine-sauc-asr',
      auth: 'api-key',
      mode: 'provider-native-websocket',
      endpointPath: '/volcengine',
      pcmSampleRate: 16_000,
      protocolProfile: 'volcengine-sauc-duration',
      resourceId: 'volc.seedasr.sauc.duration',
    },
    refiner: {
      provider: 'litellm-gpt-5.4-mini',
      model: 'gpt-5.4-mini',
      auth: 'api-key',
      transport: 'litellm-chat-completions',
      endpointPath: '/v1/chat/completions',
    },
    settings: {
      language: 'auto',
      refinementEnabled: false,
      playInteractionSound: false,
    },
    hostDeviceId: 'host-1',
    storageVersion: 1,
    syncedAt: '2026-12-14T00:00:00.000Z',
  };
}

function makeVoicedChunk(index: number): { pcm16: ArrayBuffer; trace: AudioTrace } {
  const samples = new Int16Array(320);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = Math.round(Math.sin((i / 20) * Math.PI * 2) * 3000);
  }
  return {
    pcm16: samples.buffer,
    trace: {
      capturedAt: Date.now(),
      convertedAt: Date.now(),
      chunkIndex: index,
      sampleRate: 16_000,
      durationMs: 20,
    },
  };
}

beforeEach(() => {
  hoisted.storage.clear();
  hoisted.transcriptListeners.clear();
  hoisted.errorListeners.clear();
  hoisted.appended.length = 0;
  vi.clearAllMocks();
  hoisted.nativeModule.availability.mockReset();
  onDeviceTesting.resetNativeModule(hoisted.nativeModule);
  spokenLocaleTesting.reset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('mobile hybrid voice modules', () => {
  it('learns Chinese spoken locale on an English system from observed cloud transcripts', async () => {
    expect(resolveMobileOnDeviceSpeechLocale({
      appLanguage: 'en',
      deviceLanguageTag: 'en-NZ',
    })).toBe('en-NZ');

    recordObservedSpokenText('帮我把这两个语音输入合并一下', {
      appLanguage: 'en',
      deviceLanguageTag: 'en-NZ',
    });

    expect(resolveMobileOnDeviceSpeechLocale({
      appLanguage: 'en',
      deviceLanguageTag: 'en-NZ',
    })).toBe('zh-CN');

    spokenLocaleTesting.reset();
    await hydrateMobileSpokenLocale();
    expect(resolveMobileOnDeviceSpeechLocale({
      appLanguage: 'en',
      deviceLanguageTag: 'en-NZ',
    })).toBe('zh-CN');
  });

  it('streams PCM16 to native on-device speech and falls back when cloud is offline', async () => {
    const cloud = new FakeCloudAsr();
    cloud.startImpl = async () => {
      throw new Error('Offline');
    };
    hoisted.nativeModule.finishPcmTranscription.mockImplementationOnce(async () => '离线端侧保底成功');

    let emitChunk!: (chunk: ReturnType<typeof makeVoicedChunk>) => void;
    const drafts: string[] = [];
    const levels: number[] = [];
    const liveUpdates: Array<{ settled: string; pending: string; source: 'local' | 'cloud' }> = [];

    const session = createMobileVoiceControllerSession({
      credential: makeCredential(),
      initialDraft: '',
      asr: cloud,
      refiner: null,
      onDeviceAsr: createMobileOnDeviceAsrProvider({ locale: 'zh-CN', sampleRate: 16_000 }),
      startAudio: async ({ onChunk }) => {
        emitChunk = (chunk) => {
          onChunk(chunk);
        };
        return async () => undefined;
      },
      onDraftChanged: (draft) => drafts.push(draft),
      onAudioLevel: (level) => levels.push(level),
      onLiveTranscript: (update) => liveUpdates.push(update),
    });

    const recordingPillLevels: number[] = [];
    const unsubscribe = subscribeVoiceRecordingLevel((level) => recordingPillLevels.push(level));
    await session.start();
    const startedSessionId = (hoisted.nativeModule.startPcmTranscription.mock.calls[0] as unknown[] | undefined)?.[0] as string;
    expect(startedSessionId).toBeTruthy();

    emitChunk(makeVoicedChunk(0));
    expect(hoisted.appended).toHaveLength(1);
    expect(levels.length).toBeGreaterThan(0);
    expect(recordingPillLevels).toEqual(levels);
    unsubscribe();

    for (const listener of hoisted.transcriptListeners) {
      listener({
        sessionId: startedSessionId,
        settled: '',
        pending: '离线端侧',
        text: '离线端侧',
        isFinal: false,
      });
    }
    expect(drafts.at(-1)).toBe('离线端侧');

    const finalDraft = await session.stop({ cloudFlushBudgetMs: 300, stableWaitMs: 50 });
    expect(finalDraft).toBe('离线端侧保底成功');
    expect(liveUpdates.at(-1)).toEqual({
      settled: '离线端侧保底成功',
      pending: '',
      source: 'local',
    });
  });

  it('encodes PCM bytes cleanly to base64 and surfaces on-device provider events', async () => {
    const provider = createMobileOnDeviceAsrProvider({ locale: 'zh-CN', sampleRate: 16_000 });
    expect(provider).not.toBeNull();
    const events: AsrEvent[] = [];
    provider!.onEvent((event) => events.push(event));
    await provider!.start();
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    provider!.appendAudio(bytes);
    expect(hoisted.appended[0]?.base64Pcm16).toBe(encodeArrayBufferToBase64(bytes));
    await provider!.stop();
    expect(events[0]?.type).toBe('connected');
    expect(hoisted.nativeModule.cancelPcmTranscription).toHaveBeenCalledTimes(1);
  });

  it('rechecks after an Android support check times out and prepares assets only once', async () => {
    vi.useFakeTimers();
    hoisted.nativeModule.availability
      .mockResolvedValueOnce('unavailable')
      .mockResolvedValueOnce('needsDownload');

    warmOnDeviceSpeechAssets('zh-CN');
    await vi.advanceTimersByTimeAsync(0);
    expect(hoisted.nativeModule.prepareAssets).not.toHaveBeenCalled();

    warmOnDeviceSpeechAssets('zh-CN');
    warmOnDeviceSpeechAssets('zh-CN');
    await vi.advanceTimersByTimeAsync(0);
    expect(hoisted.nativeModule.availability).toHaveBeenCalledTimes(2);
    expect(hoisted.nativeModule.prepareAssets).toHaveBeenCalledTimes(1);
    expect(hoisted.nativeModule.prepareAssets).toHaveBeenCalledWith('zh-CN');
  });

  it('retries asset warmup after a transient native availability error without retrying confirmed unsupported locales', async () => {
    hoisted.nativeModule.availability
      .mockRejectedValueOnce(new Error('bridge busy'))
      .mockResolvedValueOnce('needsDownload');

    warmOnDeviceSpeechAssets('zh-CN');
    await vi.waitFor(() => expect(hoisted.nativeModule.availability).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(hoisted.nativeModule.prepareAssets).not.toHaveBeenCalled();

    warmOnDeviceSpeechAssets('zh-CN');
    await vi.waitFor(() => {
      expect(hoisted.nativeModule.availability).toHaveBeenCalledTimes(2);
      expect(hoisted.nativeModule.prepareAssets).toHaveBeenCalledWith('zh-CN');
    });

    hoisted.nativeModule.availability.mockResolvedValue('unsupported');
    warmOnDeviceSpeechAssets('de-DE');
    await vi.waitFor(() => expect(hoisted.nativeModule.availability).toHaveBeenCalledTimes(3));
    await Promise.resolve();

    warmOnDeviceSpeechAssets('de-DE');
    await Promise.resolve();
    expect(hoisted.nativeModule.availability).toHaveBeenCalledTimes(3);
  });
});
