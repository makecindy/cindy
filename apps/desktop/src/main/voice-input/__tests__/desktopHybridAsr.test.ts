import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HybridAsrProvider,
  VoiceInputController,
  VoiceTimelineLogger,
  type AsrEvent,
  type AsrProvider,
} from '@cindy/voice-input-core';

import {
  __macOnDeviceAsrTesting,
  getCachedMacOnDeviceSpeechAvailability,
  MacOnDeviceAsrProvider,
  warmMacOnDeviceSpeechAssets,
  type MacOnDeviceSpeechAvailability,
  type MacSpeechHelperTransport,
  type MacSpeechSessionCallbacks,
} from '../MacOnDeviceAsrProvider.js';
import {
  __desktopSpokenLocaleTesting,
  getDesktopRecentSpokenLocales,
  recordDesktopObservedSpokenText,
  resolveDesktopOnDeviceSpeechLocale,
} from '../desktopSpokenLocaleStore.js';
import { createDesktopHybridLocalAsrProvider } from '../desktopHybridAsr.js';
import { FallbackAsrProvider } from '../FallbackAsrProvider.js';
import { isVoiceInputStartRateLimited } from '../voiceInputStartError.js';
import { resetVoiceInputProviderHealthForTests } from '../VoiceInputProviderHealth.js';

type FakeTransport = MacSpeechHelperTransport & {
  callbacksBySession: Map<string, MacSpeechSessionCallbacks>;
  appended: Array<{ sessionId: string; base64Pcm16: string }>;
  cancelled: string[];
  prepared: string[];
  setAvailability: (status: MacOnDeviceSpeechAvailability) => void;
  setStartOk: (ok: boolean) => void;
  setFinishText: (text: string) => void;
};

function createFakeTransport(): FakeTransport {
  let availability: MacOnDeviceSpeechAvailability = 'ready';
  let startOk = true;
  let finishText = '';
  const callbacksBySession = new Map<string, MacSpeechSessionCallbacks>();
  const appended: Array<{ sessionId: string; base64Pcm16: string }> = [];
  const cancelled: string[] = [];
  const prepared: string[] = [];

  return {
    callbacksBySession,
    appended,
    cancelled,
    prepared,
    setAvailability: (status) => { availability = status; },
    setStartOk: (ok) => { startOk = ok; },
    setFinishText: (text) => { finishText = text; },
    checkAvailability: vi.fn(async () => availability),
    prepareAssets: vi.fn(async (locale: string) => {
      prepared.push(locale);
      return true;
    }),
    startSession: vi.fn(async (sessionId, _locale, _sampleRate, _allowDownload, callbacks) => {
      if (!startOk) return false;
      callbacksBySession.set(sessionId, callbacks);
      return true;
    }),
    appendPcm16: vi.fn((sessionId, base64Pcm16) => {
      appended.push({ sessionId, base64Pcm16 });
    }),
    finishSession: vi.fn(async (sessionId) => {
      callbacksBySession.delete(sessionId);
      return finishText;
    }),
    cancelSession: vi.fn((sessionId) => {
      callbacksBySession.delete(sessionId);
      cancelled.push(sessionId);
    }),
    shutdown: vi.fn(),
  };
}

function createManualAsrProvider(options?: {
  startGate?: Promise<void>;
  startError?: Error;
}): AsrProvider & { emit: (event: AsrEvent) => void; chunks: ArrayBuffer[] } {
  const listeners: Array<(event: AsrEvent) => void> = [];
  const chunks: ArrayBuffer[] = [];
  return {
    chunks,
    start: vi.fn(async () => {
      if (options?.startError) throw options.startError;
      if (options?.startGate) await options.startGate;
      for (const listener of listeners) listener({ type: 'connected', at: Date.now() });
    }),
    stop: vi.fn(async () => {}),
    appendAudio: vi.fn((chunk: ArrayBuffer) => { chunks.push(chunk); }),
    flushAudio: vi.fn(async () => {}),
    onEvent: (callback) => { listeners.push(callback); },
    dispose: vi.fn(async () => {}),
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
  };
}

const tempDirs: string[] = [];

describe('desktop hybrid voice input', () => {
  beforeEach(() => {
    resetVoiceInputProviderHealthForTests();
    __macOnDeviceAsrTesting.reset(undefined);
    __desktopSpokenLocaleTesting.reset('');
  });

  afterEach(() => {
    __macOnDeviceAsrTesting.reset(undefined);
    __desktopSpokenLocaleTesting.reset('');
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('desktopSpokenLocaleStore', () => {
    it('learns Chinese spoken locale on English macOS and persists across reloads', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-spoken-locale-'));
      tempDirs.push(dir);
      const storePath = path.join(dir, 'spoken-locales.json');
      __desktopSpokenLocaleTesting.reset(storePath);

      expect(resolveDesktopOnDeviceSpeechLocale({
        appLanguage: 'en',
        deviceLanguageTag: 'en-US',
      })).toBe('en-US');

      const inferred = recordDesktopObservedSpokenText('请帮我把桌面端语音识别也升级成混合模式', {
        appLanguage: 'en',
        deviceLanguageTag: 'en-US',
      });
      expect(inferred).toBe('zh-CN');
      await __desktopSpokenLocaleTesting.flushPersist();

      __desktopSpokenLocaleTesting.reset(storePath);
      expect(getDesktopRecentSpokenLocales()).toEqual(['zh-CN']);
      expect(resolveDesktopOnDeviceSpeechLocale({
        appLanguage: 'en',
        deviceLanguageTag: 'en-US',
      })).toBe('zh-CN');
      expect(resolveDesktopOnDeviceSpeechLocale({
        explicitLocale: 'ja',
        appLanguage: 'en',
        deviceLanguageTag: 'en-US',
      })).toBe('ja');
    });

    it('infers Chinese immediately from recent dictation history on English UI', () => {
      expect(resolveDesktopOnDeviceSpeechLocale({
        appLanguage: 'en',
        deviceLanguageTag: 'en-US',
        recentTexts: ['帮我看一下今天的会议纪要'],
      })).toBe('zh-CN');
    });
  });

  describe('MacOnDeviceAsrProvider', () => {
    it('streams PCM16 chunks, emits partials, finalizes stable text, and cleans up', async () => {
      const transport = createFakeTransport();
      transport.setFinishText('今天天气非常好');
      const provider = new MacOnDeviceAsrProvider(transport, {
        locale: 'zh-CN',
        sampleRate: 16_000,
      });
      const events: AsrEvent[] = [];
      provider.onEvent((event) => events.push(event));

      await provider.start();
      expect(events[0]?.type).toBe('connected');
      expect(getCachedMacOnDeviceSpeechAvailability('zh-CN')).toBe('ready');

      const pcm = new Uint8Array([1, 2, 3, 4]).buffer;
      provider.appendAudio(pcm);
      expect(transport.appended).toHaveLength(1);
      expect(transport.appended[0]?.base64Pcm16).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));

      const sessionId = transport.appended[0]!.sessionId;
      transport.callbacksBySession.get(sessionId)?.onTranscript({
        sessionId,
        settled: '',
        pending: '今天天气',
        text: '今天天气',
        isFinal: false,
      });
      expect(events.at(-1)).toMatchObject({ type: 'partial', text: '今天天气' });

      await provider.flushAudio();
      expect(events.at(-1)).toMatchObject({ type: 'stable', text: '今天天气非常好' });

      await provider.stop();
      expect(transport.cancelled).toContain(sessionId);
    });

    it('triggers background asset warmup without blocking when assets need download', async () => {
      const transport = createFakeTransport();
      transport.setAvailability('needsDownload');
      transport.setStartOk(false);
      __macOnDeviceAsrTesting.reset(transport);

      const provider = new MacOnDeviceAsrProvider(transport, { locale: 'zh-CN' });
      await expect(provider.start()).rejects.toThrow('not ready');

      await vi.waitFor(() => {
        expect(transport.prepared).toEqual(['zh-CN']);
      });
      expect(getCachedMacOnDeviceSpeechAvailability('zh-CN')).toBe('ready');
    });

    it('caches unsupported availability when native helper reports unsupported error', async () => {
      const transport = createFakeTransport();
      const provider = new MacOnDeviceAsrProvider(transport, { locale: 'fr-FR' });
      const events: AsrEvent[] = [];
      provider.onEvent((event) => events.push(event));

      await provider.start();
      const [sessionId, callbacks] = [...transport.callbacksBySession.entries()][0]!;
      callbacks.onError({ sessionId, reason: 'unsupported' });

      expect(getCachedMacOnDeviceSpeechAvailability('fr-FR')).toBe('unsupported');
      expect(events.at(-1)).toMatchObject({ type: 'error', message: 'unsupported' });
      await provider.stop();
    });

    it('retries asset warmup after a transient availability check failure without retrying confirmed unsupported locales', async () => {
      const transport = createFakeTransport();
      const checkAvailability = vi.mocked(transport.checkAvailability);
      checkAvailability
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('needsDownload');
      __macOnDeviceAsrTesting.reset(transport);

      warmMacOnDeviceSpeechAssets('zh-CN');
      await vi.waitFor(() => expect(checkAvailability).toHaveBeenCalledTimes(1));
      await Promise.resolve();
      expect(getCachedMacOnDeviceSpeechAvailability('zh-CN')).toBeNull();
      expect(transport.prepared).toEqual([]);

      warmMacOnDeviceSpeechAssets('zh-CN');
      await vi.waitFor(() => {
        expect(checkAvailability).toHaveBeenCalledTimes(2);
        expect(transport.prepared).toEqual(['zh-CN']);
      });
      expect(getCachedMacOnDeviceSpeechAvailability('zh-CN')).toBe('ready');

      checkAvailability.mockResolvedValue('unsupported');
      warmMacOnDeviceSpeechAssets('de-DE');
      await vi.waitFor(() => expect(checkAvailability).toHaveBeenCalledTimes(3));
      await Promise.resolve();
      expect(getCachedMacOnDeviceSpeechAvailability('de-DE')).toBe('unsupported');

      warmMacOnDeviceSpeechAssets('de-DE');
      await Promise.resolve();
      expect(checkAvailability).toHaveBeenCalledTimes(3);
    });
  });

  describe('createDesktopHybridLocalAsrProvider', () => {
    it('returns null when offlineMode is always so pure local mode stays intact', () => {
      const result = createDesktopHybridLocalAsrProvider({
        platform: 'darwin',
        offlineMode: 'always',
        appLanguage: 'en',
        createMacProvider: () => createManualAsrProvider(),
        createSherpaProvider: () => createManualAsrProvider(),
      });
      expect(result).toBeNull();
    });

    it('prefers macOS native speech on darwin even when offlineMode is off', () => {
      const macProvider = createManualAsrProvider();
      const createMacProvider = vi.fn(() => macProvider);
      const result = createDesktopHybridLocalAsrProvider({
        platform: 'darwin',
        offlineMode: 'off',
        appLanguage: 'en',
        deviceLanguageTag: 'en-US',
        recentTexts: ['帮我发个消息'],
        getMacAvailability: () => 'ready',
        createMacProvider,
      });
      expect(result).toEqual({
        kind: 'macos-speech',
        provider: macProvider,
        locale: 'zh-CN',
      });
      expect(createMacProvider).toHaveBeenCalledWith('zh-CN');
    });

    it('warms macOS assets and falls back to SenseVoice on darwin when macOS assets need download', () => {
      const sherpaProvider = createManualAsrProvider();
      const warmMacAssets = vi.fn();
      const result = createDesktopHybridLocalAsrProvider({
        platform: 'darwin',
        offlineMode: 'fallback',
        appLanguage: 'zh-CN',
        getMacAvailability: () => 'needsDownload',
        warmMacAssets,
        createMacProvider: () => createManualAsrProvider(),
        createSherpaProvider: () => sherpaProvider,
      });
      expect(warmMacAssets).toHaveBeenCalledWith('zh-CN');
      expect(result).toEqual({
        kind: 'local-sherpa-onnx',
        provider: sherpaProvider,
      });
    });

    it.each(['win32', 'linux'] as const)('uses parallel SenseVoice on %s when offlineMode is fallback', (platform) => {
      const sherpaProvider = createManualAsrProvider();
      const createSherpaProvider = vi.fn(() => sherpaProvider);
      const hybrid = createDesktopHybridLocalAsrProvider({
        platform,
        offlineMode: 'fallback',
        sourceLanguage: 'zh',
        appLanguage: 'en',
        createSherpaProvider,
      });
      expect(hybrid).toEqual({
        kind: 'local-sherpa-onnx',
        provider: sherpaProvider,
      });
      expect(createSherpaProvider).toHaveBeenCalledWith('zh');

      const cloudOnly = createDesktopHybridLocalAsrProvider({
        platform,
        offlineMode: 'off',
        appLanguage: 'en',
        createSherpaProvider,
      });
      expect(cloudOnly).toBeNull();
    });
  });

  describe('HybridAsrProvider desktop integration', () => {
    it.each([
      ['final', '明天'],
      ['empty', '明天'],
      ['timeout', '明天'],
      ['interrupted', '明天'],
      ['confirmed', '明天上午'],
      ['corrected', '明天下午'],
      ['split during finish', '明天'],
      ['confirmed during finish', '明天上午'],
    ] as const)(
      'keeps a split macOS preview visible but only submits the current speech snapshot (%s)',
      async (mode, expected) => {
        vi.useFakeTimers();
        const transport = createFakeTransport();
        __macOnDeviceAsrTesting.reset(transport);
        const local = createDesktopHybridLocalAsrProvider({
          platform: 'darwin', offlineMode: 'off', appLanguage: 'zh-CN', sourceLanguage: 'zh-CN',
        })!;
        const cloud = createManualAsrProvider();
        const hybrid = new HybridAsrProvider({ cloud, local: local.provider, preferLocalFinalOnSlowStart: true });
        const drafts: string[] = [];
        const submitted: string[] = [];
        const controller = new VoiceInputController({
          asr: hybrid,
          logger: new VoiceTimelineLogger(),
          callbacks: {
            onDraftChanged: text => drafts.push(text),
            onSubmitted: (text, segment) => {
              submitted.push(text);
              return { id: 'range', segmentIds: [segment.id], startOffset: 0, endOffset: text.length, userTouched: false };
            },
          },
        });
        try {
          await controller.start();
          controller.appendAudio(new Int16Array(320).buffer);
          const sessionId = transport.appended[0]!.sessionId;
          const callbacks = transport.callbacksBySession.get(sessionId)!;
          callbacks.onTranscript({ sessionId, text: '明天上午', settled: '', pending: '明天上午', isFinal: false });
          const split = () => callbacks.onTranscript({
            sessionId, text: '明天上午', settled: '明天', pending: '上午', submissionText: '明天', isFinal: false,
          });
          const confirm = () => callbacks.onTranscript({
            sessionId, text: '明天上午', settled: '明天上午', pending: '', isFinal: false,
          });
          if (mode !== 'split during finish') split();
          expect(drafts.at(-1)).toBe('明天上午');
          cloud.emit({ type: 'error', message: 'offline', at: Date.now() });
          expect(drafts.every(text => text === '明天上午')).toBe(true);
          expect(submitted).toEqual([]);

          let finishLate!: (text: string) => void;
          if (mode === 'final') transport.setFinishText('明天');
          if (mode === 'corrected') transport.setFinishText('明天下午');
          if (mode === 'confirmed') confirm();
          if (mode === 'interrupted') callbacks.onError({ sessionId, reason: 'recognition' });
          const timesOut = mode === 'timeout' || mode === 'split during finish' || mode === 'confirmed during finish';
          if (timesOut) {
            vi.mocked(transport.finishSession).mockReturnValueOnce(new Promise(resolve => { finishLate = resolve; }));
          }
          const stopping = controller.stop();
          if (timesOut) {
            await vi.advanceTimersByTimeAsync(1199);
            expect(transport.finishSession).toHaveBeenCalledWith(sessionId, 1200);
            if (mode === 'split during finish') split();
            if (mode === 'confirmed during finish') confirm();
            expect(submitted).toEqual([]);
            await vi.advanceTimersByTimeAsync(1);
          }
          await stopping;
          expect(submitted).toEqual([expected]);

          if (timesOut) {
            await controller.start();
            const [nextId, next] = [...transport.callbacksBySession.entries()][0]!;
            next.onTranscript({ sessionId: nextId, text: '第二轮', settled: '', pending: '第二轮', isFinal: false });
            finishLate('迟到的定稿');
            await vi.advanceTimersByTimeAsync(0);
            expect(drafts.at(-1)).toBe('第二轮');
            await controller.stop();
            expect(submitted).toEqual([expected, '第二轮']);
          }
        } finally {
          await hybrid.dispose();
          vi.useRealTimers();
        }
      },
    );

    it('shows instant local preview, upgrades to cloud transcript, and teaches spoken locale', async () => {
      let releaseCloud!: () => void;
      const cloudGate = new Promise<void>((resolve) => { releaseCloud = resolve; });
      const cloud = createManualAsrProvider({ startGate: cloudGate });
      const local = createManualAsrProvider();
      const drafts: string[] = [];
      const submitted: string[] = [];

      const hybrid = new HybridAsrProvider({
        cloud,
        local,
        onCloudTranscriptObserved: (text) => {
          recordDesktopObservedSpokenText(text, {
            appLanguage: 'en',
            deviceLanguageTag: 'en-US',
          });
        },
      });
      const controller = new VoiceInputController({
        asr: hybrid,
        logger: new VoiceTimelineLogger(),
        callbacks: {
          onDraftChanged: (text) => drafts.push(text),
          onSubmitted: (text, segment) => {
            submitted.push(text);
            return { id: 'r1', segmentIds: [segment.id], startOffset: 0, endOffset: text.length, userTouched: false };
          },
          onError: vi.fn(),
        },
      });

      await controller.start();
      const chunk = new Uint8Array([10, 20, 30, 40]).buffer;
      controller.appendAudio(chunk);
      local.emit({ type: 'partial', text: '桌面语音', at: Date.now() });
      expect(drafts.at(-1)).toBe('桌面语音');

      releaseCloud();
      await vi.waitFor(() => expect(cloud.chunks).toHaveLength(1));
      cloud.emit({ type: 'partial', text: '桌面语音识别升级', at: Date.now() });
      expect(drafts.at(-1)).toBe('桌面语音识别升级');

      cloud.emit({ type: 'stable', text: '桌面语音识别升级完成', at: Date.now() });
      await controller.stop();

      expect(submitted).toEqual(['桌面语音识别升级完成']);
      expect(resolveDesktopOnDeviceSpeechLocale({
        appLanguage: 'en',
        deviceLanguageTag: 'en-US',
      })).toBe('zh-CN');
    });

    it('falls back seamlessly to local transcript when cloud hits managed HTTP 429 rate limit', async () => {
      const rateLimitError = Object.assign(
        new Error('Volcengine SAUC ASR handshake failed: HTTP 429 Too Many Requests'),
        { code: 'RATE_LIMITED', statusCode: 429 },
      );
      expect(isVoiceInputStartRateLimited(rateLimitError)).toBe(true);

      const backupCloud = vi.fn(async () => createManualAsrProvider());
      const cloudFallback = new FallbackAsrProvider([
        {
          kind: 'litellm-volcengine-sauc-asr',
          create: async () => createManualAsrProvider({ startError: rateLimitError }),
        },
        {
          kind: 'litellm-qwen3-asr-flash-realtime',
          create: backupCloud,
        },
      ], { hedgeDelayMs: null, sharedAccountRateLimit: true });

      const local = createManualAsrProvider();
      const onError = vi.fn();
      const submitted: string[] = [];

      const hybrid = new HybridAsrProvider({
        cloud: cloudFallback,
        local,
      });
      const controller = new VoiceInputController({
        asr: hybrid,
        logger: new VoiceTimelineLogger(),
        callbacks: {
          onDraftChanged: () => {},
          onSubmitted: (text, segment) => {
            submitted.push(text);
            return { id: 'r2', segmentIds: [segment.id], startOffset: 0, endOffset: text.length, userTouched: false };
          },
          onError,
        },
      });

      await controller.start();
      await vi.waitFor(() => expect(hybrid.getStatus().cloudFailed).toBe(true));
      expect(backupCloud).not.toHaveBeenCalled();

      local.emit({ type: 'partial', text: '断网或限流也能正常输入', at: Date.now() });
      await controller.stop();

      expect(onError).not.toHaveBeenCalled();
      expect(submitted).toEqual(['断网或限流也能正常输入']);
      await hybrid.dispose();
    });
  });
});
