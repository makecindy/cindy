import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: vi.fn(async () => null),
  setSecureItem: vi.fn(async () => undefined),
  deleteSecureItem: vi.fn(async () => undefined),
}));
import { DEFAULT_MOBILE_VOICE_LITELLM_BASE_URL } from '@/config/env';
import { resetMobileHealthThrottle, setStructuredDiagnosticSink } from '@/debug/structuredDiagnosticEvents';
import type {
  AsrEvent,
  AsrProvider,
  AudioTrace,
  AudioGate,
  RefinementResult,
  RetainedFailedVoiceAudio,
} from '@cindy/voice-input-core';
import type { StoredMobileVoiceCredential } from '@/session/mobileVoiceCredentialStore';
import {
  createMobileVoiceControllerSession,
  replayMobileVoiceAudio,
} from '@/session/mobileVoiceController';
import { mobileVoiceEmptyTranscriptError } from '@/session/mobileVoiceInput';
import { composerDocumentProjectedText, reconcileComposerVoiceDraft, serializeComposerDocument, type ComposerDocument } from '@/session/composerDocument';

vi.mock('@/session/mobileRealtimeAudio', () => ({
  startMobileRealtimeAudio: vi.fn(),
}));

const keepAwakeNative = vi.hoisted(() => ({
  activate: vi.fn<(tag: string) => Promise<void>>(async () => undefined),
  deactivate: vi.fn<(tag: string) => Promise<void>>(async () => undefined),
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => (name === 'ExpoKeepAwake' ? keepAwakeNative : null),
}));

class FakeAsrProvider implements AsrProvider {
  private callback: (event: AsrEvent) => void = () => {};
  stopCalls = 0;

  async start(): Promise<void> {
    this.callback({ type: 'connected', at: Date.now() });
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    this.callback({ type: 'disconnected', at: Date.now() });
  }

  appendAudio(_chunk: ArrayBuffer, _trace?: AudioTrace): void {
    this.callback({ type: 'partial', text: 'raw draft', at: Date.now() });
  }

  async flushAudio(): Promise<void> {
    this.callback({ type: 'stable', text: 'raw final', at: Date.now() });
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.callback = callback;
  }

  emit(event: AsrEvent): void {
    this.callback(event);
  }
}

class FinalOnlyAsrProvider extends FakeAsrProvider {
  appendAudio(_chunk: ArrayBuffer, _trace?: AudioTrace): void {}
}

class EmptyTranscriptAsrProvider extends FakeAsrProvider {
  appendAudio(_chunk: ArrayBuffer, _trace?: AudioTrace): void {}

  async flushAudio(): Promise<void> {
    this.emit({ type: 'stable', text: '', at: Date.now() });
  }
}

class ThrowingStartAsrProvider extends FakeAsrProvider {
  async start(): Promise<void> {
    throw new Error('cannot connect with sk-mobile-voice');
  }
}

class OrderedStartAsrProvider extends FakeAsrProvider {
  constructor(private readonly onStart: () => void) {
    super();
  }

  async start(): Promise<void> {
    this.onStart();
    await super.start();
  }
}

class GatedStartAsrProvider extends FakeAsrProvider {
  readonly appended: ArrayBuffer[] = [];
  flushCalls = 0;
  private release: (() => void) | null = null;
  private fail: ((error: Error) => void) | null = null;
  private readonly gate = new Promise<void>((resolve, reject) => {
    this.release = resolve;
    this.fail = reject;
  });

  resolveStart(): void {
    this.release?.();
  }

  failStart(error: Error): void {
    this.fail?.(error);
  }

  async start(): Promise<void> {
    await this.gate;
    await super.start();
  }

  appendAudio(chunk: ArrayBuffer, trace?: AudioTrace): void {
    this.appended.push(chunk);
    super.appendAudio(chunk, trace);
  }

  async flushAudio(): Promise<void> {
    this.flushCalls += 1;
    await super.flushAudio();
  }
}

async function startAudibleAudio({ onChunk }: {
  onChunk: (chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void;
}): Promise<() => Promise<void>> {
  onChunk({
    pcm16: new Int16Array(160).fill(1000).buffer,
    trace: { capturedAt: 1, convertedAt: 2, chunkIndex: 1, sampleRate: 16000, durationMs: 10 },
  });
  return async () => undefined;
}

function credential(): StoredMobileVoiceCredential {
  return {
    temporary: true,
    credentialVersion: 1,
    issuedAt: '2026-06-19T00:00:00.000Z',
    proxyBaseUrl: DEFAULT_MOBILE_VOICE_LITELLM_BASE_URL,
    proxyApiKey: 'sk-mobile-voice',
    hostDeviceId: 'host-a',
    storageVersion: 1,
    syncedAt: '2026-06-19T00:01:00.000Z',
    asr: {
      provider: 'litellm-gpt-realtime-whisper',
      model: 'gpt-realtime-whisper',
      auth: 'api-key',
      mode: 'realtime-websocket',
      endpointPath: '/openai/passthrough/v1/realtime?intent=transcription',
      pcmSampleRate: 24000,
      protocolProfile: 'openai-transcription-manual',
    },
    refiner: {
      provider: 'litellm-gpt-5.4-mini',
      model: 'gpt-5.4-mini',
      auth: 'api-key',
      transport: 'litellm-chat-completions',
      endpointPath: '/v1/chat/completions',
    },
    settings: {
      language: 'zh-CN',
      refinementEnabled: true,
      playInteractionSound: true,
    },
  };
}

describe('mobileVoiceController', () => {
  it.each([
    ['raw final', ['raw final']],
    ['before drain', ['before drain', 'raw final']],
  ] as const)('overlaps stable draft %s with native shutdown and only applies the final match', async (stable, expected) => {
    const asr = new FinalOnlyAsrProvider();
    const requests: string[] = [];
    const order: string[] = [];
    const session = createMobileVoiceControllerSession({
      credential: credential(), asr, initialDraft: '', onDraftChanged: vi.fn(),
      startAudio: async () => async () => { order.push('drain'); },
      refiner: {
        async refine(input) {
          order.push('refine');
          requests.push(input.text);
          return {
            accepted: true, basedOnText: input.text, sourceSegmentIds: input.segmentIds,
            refinedText: 'refined ' + input.text, elapsedMs: 1,
          };
        },
      },
    });
    await session.start();
    asr.emit({ type: 'stable', text: stable, at: Date.now() });
    const result = await session.stop({ refinementDeadlineMs: 750 });
    expect(order.slice(0, 2)).toEqual(['refine', 'drain']);
    expect(requests).toEqual(expected);
    expect(result).toBe('refined raw final');
  });

  it.each(['recognition error', 'failed reconnect', 'both providers failed'] as const)(
    'releases capture without a tap after %s and preserves transcribed text', async failure => {
      const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
      const stopCapture = vi.fn(async () => undefined);
      const asr = new FinalOnlyAsrProvider();
      if (failure !== 'recognition error') {
        Object.assign(asr, { recover: async () => { throw new Error('offline'); } });
      }
      const local = failure === 'both providers failed' ? new FinalOnlyAsrProvider() : null;
      const onError = vi.fn();
      const onStateChanged = vi.fn();
      const onAudioLevel = vi.fn();
      let frame!: () => void;
      keepAwakeNative.deactivate.mockClear();
      vi.mocked(startMobileRealtimeAudio).mockImplementationOnce(async ({ onChunk }) => {
        frame = () => onChunk({
          pcm16: new Int16Array(480).fill(2000).buffer,
          trace: { capturedAt: Date.now(), convertedAt: Date.now(), chunkIndex: 1, sampleRate: 24000, durationMs: 20 },
        });
        return stopCapture;
      });
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: '', asr, onDeviceAsr: local, refiner: null,
        onDraftChanged: vi.fn(), onStateChanged, onAudioLevel, onError,
      });
      vi.useFakeTimers();
      try {
        await session.start();
        await vi.dynamicImportSettled();
        frame();
        asr.emit({ type: 'stable', text: 'already dictated', at: Date.now() });
        local?.emit({ type: 'error', message: 'local speech unavailable', at: Date.now() });
        expect(stopCapture).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
        asr.emit(failure === 'recognition error'
          ? { type: 'error', message: 'recognition failed', at: Date.now() }
          : { type: 'disconnected', at: Date.now() });
        await vi.advanceTimersByTimeAsync(100);
        expect(onError).toHaveBeenCalledOnce();
        expect(onStateChanged).toHaveBeenLastCalledWith('error');
        expect(session.currentDraft()).toBe('already dictated');
        expect(stopCapture).toHaveBeenCalledOnce();
        expect(keepAwakeNative.deactivate).toHaveBeenCalledOnce();
        frame();
        expect(onAudioLevel).toHaveBeenCalledOnce();
        await session.cancel();
        expect(stopCapture).toHaveBeenCalledOnce();
        expect(keepAwakeNative.deactivate).toHaveBeenCalledOnce();
      } finally {
        await session.cancel();
        vi.useRealTimers();
      }
    },
  );

  it('does not reopen a queued microphone after recognition has already failed', async () => {
    const pending = Promise.withResolvers<void>();
    const asr = new FinalOnlyAsrProvider();
    const open = vi.fn();
    const session = createMobileVoiceControllerSession({
      credential: credential(), initialDraft: '', asr, refiner: null, onDraftChanged: vi.fn(),
      startAudio: async ({ signal }) => {
        await pending.promise;
        if (signal?.aborted) throw new Error('cancelled');
        open();
        return async () => undefined;
      },
    });
    const starting = session.start();
    await vi.dynamicImportSettled();
    asr.emit({ type: 'error', message: 'terminal', at: Date.now() });
    pending.resolve();
    await expect(starting).rejects.toThrow('terminal');
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['reconnect', 'local fallback'])('continues capturing after %s', async path => {
    const recover = vi.fn(async () => {
      if (path === 'local fallback') throw new Error('offline');
    });
    const cloud = Object.assign(new FinalOnlyAsrProvider(), { recover });
    const local = path === 'local fallback' ? new FinalOnlyAsrProvider() : null;
    const stopCapture = vi.fn(async () => undefined);
    const onError = vi.fn();
    const session = createMobileVoiceControllerSession({
      credential: credential(), initialDraft: '', asr: cloud, onDeviceAsr: local, refiner: null,
      onDraftChanged: vi.fn(), onError, startAudio: async input => {
        await startAudibleAudio(input);
        return stopCapture;
      },
    });
    vi.useFakeTimers();
    try {
      await session.start();
      cloud.emit({ type: 'disconnected', at: Date.now() });
      await vi.advanceTimersByTimeAsync(100);
      expect(recover).toHaveBeenCalledOnce();
      (local ?? cloud).emit({ type: 'stable', text: 'still listening', at: Date.now() });
      expect(session.currentDraft()).toBe('still listening');
      expect(onError).not.toHaveBeenCalled();
      expect(stopCapture).not.toHaveBeenCalled();
    } finally {
      await session.cancel();
      vi.useRealTimers();
    }
    expect(stopCapture).toHaveBeenCalledOnce();
  });

  it('stops capture once when recognition fails while a manual stop is draining', async () => {
    const drain = Promise.withResolvers<void>();
    const stopCapture = vi.fn(() => drain.promise);
    const asr = new FinalOnlyAsrProvider();
    const onError = vi.fn();
    const session = createMobileVoiceControllerSession({
      credential: credential(), asr, refiner: null, initialDraft: '', onDraftChanged: vi.fn(), onError,
      startAudio: async input => {
        await startAudibleAudio(input);
        return stopCapture;
      },
    });
    await session.start();
    asr.emit({ type: 'stable', text: 'keep this', at: Date.now() });
    const stopping = session.stop();
    expect(stopCapture).toHaveBeenCalledOnce();
    asr.emit({ type: 'error', message: 'recognition failed', at: Date.now() });
    drain.resolve();
    await expect(stopping).rejects.toThrow();
    expect(session.currentDraft()).toBe('keep this');
    expect(onError).toHaveBeenCalledOnce();
    expect(stopCapture).toHaveBeenCalledOnce();
  });

  it.each(['stop', 'cancel', 'capture failure', 'failed start'] as const)(
    'keeps the screen awake while capturing and lets it sleep after %s',
    async (ending) => {
      const active = new Set<string>();
      keepAwakeNative.activate.mockImplementation(async (tag) => { active.add(tag); });
      keepAwakeNative.deactivate.mockClear().mockImplementation(async (tag) => { active.delete(tag); });
      let failCapture!: (error: Error) => void;
      const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
      vi.mocked(startMobileRealtimeAudio).mockImplementationOnce(async ({ onError }) => {
        if (ending === 'failed start') throw new Error('microphone busy');
        failCapture = (error) => onError?.(error);
        return async () => undefined;
      });
      const session = createMobileVoiceControllerSession({
        credential: credential(), asr: new FinalOnlyAsrProvider(), refiner: null,
        initialDraft: '', onDraftChanged: vi.fn(),
      });
      const starting = session.start();
      if (ending === 'failed start') {
        await expect(starting).rejects.toThrow('microphone busy');
      } else {
        await starting;
        await vi.waitFor(() => expect(active.size).toBe(1));
        if (ending === 'capture failure') failCapture(new Error('route lost'));
        else await session[ending]();
      }
      await vi.waitFor(() => expect(keepAwakeNative.deactivate).toHaveBeenCalledOnce());
      expect(active.size).toBe(0);
    },
  );

  it.each(['resolves', 'rejects'] as const)(
    'releases the cancelled recording keep-awake tag before native startup %s',
    async (outcome) => {
      const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
      const opening = Promise.withResolvers<() => Promise<void>>();
      const stopLateCapture = vi.fn(async () => undefined);
      vi.mocked(startMobileRealtimeAudio).mockReturnValueOnce(opening.promise);
      keepAwakeNative.activate.mockClear();
      keepAwakeNative.deactivate.mockClear();
      const createSession = () => createMobileVoiceControllerSession({
        credential: credential(), asr: new FinalOnlyAsrProvider(), refiner: null,
        initialDraft: 'existing draft', onDraftChanged: vi.fn(),
      });
      const first = createSession();
      const starting = first.start();
      await vi.waitFor(() => expect(keepAwakeNative.activate).toHaveBeenCalledOnce());
      const firstTag = keepAwakeNative.activate.mock.calls[0][0];
      await first.cancel();
      expect(first.currentDraft()).toBe('existing draft');
      await vi.waitFor(() => expect(keepAwakeNative.deactivate.mock.calls).toEqual([[firstTag]]));

      vi.mocked(startMobileRealtimeAudio).mockResolvedValueOnce(async () => undefined);
      const next = createSession();
      await next.start();
      await vi.waitFor(() => expect(keepAwakeNative.activate).toHaveBeenCalledTimes(2));
      const nextTag = keepAwakeNative.activate.mock.calls[1][0];
      expect(nextTag).not.toBe(firstTag);
      if (outcome === 'resolves') opening.resolve(stopLateCapture);
      else opening.reject(new Error('microphone busy'));
      await starting;
      expect(stopLateCapture).toHaveBeenCalledTimes(outcome === 'resolves' ? 1 : 0);
      expect(keepAwakeNative.deactivate.mock.calls).toEqual([[firstTag]]);
      await next.stop();
      await vi.waitFor(() => expect(keepAwakeNative.deactivate.mock.calls).toEqual([[firstTag], [nextTag]]));
    },
  );

  it('cleans the speaker filter and ASR when cancelling after native drain fails', async () => {
    const asr = new FinalOnlyAsrProvider();
    const abort = vi.fn();
    const gate: AudioGate = {
      begin: vi.fn(), push: vi.fn(), finish: async () => undefined, abort,
    };
    const session = createMobileVoiceControllerSession({
      credential: credential(), asr, refiner: null, initialDraft: '',
      audioGate: gate, onDraftChanged: vi.fn(),
      startAudio: async () => async () => { throw new Error('native drain overflow'); },
    });
    await session.start();
    abort.mockClear();
    const stopsBeforeCancel = asr.stopCalls;

    await expect(session.cancel()).rejects.toThrow('native drain overflow');

    expect(abort).toHaveBeenCalledOnce();
    expect(asr.stopCalls).toBeGreaterThan(stopsBeforeCancel);
  });

  it('fails capture if pending speaker settings reject instead of uploading unfiltered audio', async () => {
    let reject!: (error: Error) => void;
    const asr = new FinalOnlyAsrProvider();
    const append = vi.spyOn(asr, 'appendAudio');
    const error = vi.fn();
    const session = createMobileVoiceControllerSession({
      credential: credential(), asr, refiner: null, initialDraft: '', onDraftChanged: vi.fn(), onError: error,
      startAudio: startAudibleAudio, audioGate: new Promise((_resolve, fail) => { reject = fail; }),
    });
    await session.start();
    reject(new Error('speaker settings unavailable'));
    await Promise.resolve();
    await expect(session.stop()).rejects.toThrow('speaker settings unavailable');
    expect(append).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledOnce();
  });

  it('keeps a short utterance delivered only by the stop receipt, while rejecting ordinary late events', async () => {
    const asr = new FinalOnlyAsrProvider();
    const append = vi.spyOn(asr, 'appendAudio');
    const session = createMobileVoiceControllerSession({
      credential: credential(), asr, refiner: null, initialDraft: '', onDraftChanged: vi.fn(),
      startAudio: async ({ onChunk }) => async () => {
        const chunk = { pcm16: new Int16Array(160).fill(1000).buffer,
          trace: { capturedAt: 1, convertedAt: 2, chunkIndex: 0, sampleRate: 16000, durationMs: 10 } };
        onChunk(chunk);
        onChunk({ ...chunk, drained: true });
      },
    });
    await session.start();
    expect(await session.stop()).toBe('raw final');
    expect(append).toHaveBeenCalledOnce();
  });

  it('waits for a pending native start and its drain before treating an immediate stop as silence', async () => {
    let open!: () => void;
    const asr = new FinalOnlyAsrProvider();
    const append = vi.spyOn(asr, 'appendAudio');
    const session = createMobileVoiceControllerSession({
      credential: credential(), asr, refiner: null, initialDraft: '', onDraftChanged: vi.fn(),
      startAudio: ({ onChunk }) => new Promise((resolve) => {
        open = () => resolve(async () => {
          onChunk({ pcm16: new Int16Array(160).fill(1000).buffer, drained: true,
            trace: { capturedAt: 1, convertedAt: 2, chunkIndex: 0, sampleRate: 16000, durationMs: 10 } });
        });
      }),
    });
    const starting = session.start();
    const stopping = session.stop();
    open();
    expect(await stopping).toBe('raw final');
    await starting;
    expect(append).toHaveBeenCalledOnce();
  });

  it('captures while the speaker settings load, and filters every retained chunk before ASR', async () => {
    let resolveGate!: (gate: AudioGate | undefined) => void;
    const pendingGate = new Promise<AudioGate | undefined>((resolve) => { resolveGate = resolve; });
    const asr = new FinalOnlyAsrProvider();
    const append = vi.spyOn(asr, 'appendAudio');
    let emit!: (chunk: ArrayBuffer, trace?: AudioTrace) => void;
    const gate: AudioGate = {
      begin: (callback) => { emit = callback; },
      push: (chunk, trace) => emit(new ArrayBuffer(chunk.byteLength), trace),
      finish: async () => undefined,
      abort: vi.fn(),
    };
    const open = vi.fn(startAudibleAudio);
    const session = createMobileVoiceControllerSession({
      credential: credential(), asr, refiner: null, initialDraft: '',
      audioGate: pendingGate, startAudio: open, onDraftChanged: vi.fn(),
    });
    await session.start();
    expect(open).toHaveBeenCalledOnce();
    expect(append).not.toHaveBeenCalled();
    resolveGate(gate);
    await session.stop();
    expect(append).toHaveBeenCalledOnce();
    expect(new Int16Array(append.mock.calls[0][0]).every((sample) => sample === 0)).toBe(true);
  });

  it('discards pending speaker audio on cancel, including a late settings result', async () => {
    let resolveGate!: (gate: AudioGate | undefined) => void;
    const pendingGate = new Promise<AudioGate | undefined>((resolve) => { resolveGate = resolve; });
    const asr = new FinalOnlyAsrProvider();
    const append = vi.spyOn(asr, 'appendAudio');
    const session = createMobileVoiceControllerSession({
      credential: credential(), asr, refiner: null, initialDraft: '',
      audioGate: pendingGate, startAudio: startAudibleAudio, onDraftChanged: vi.fn(),
    });
    await session.start();
    await session.cancel();
    resolveGate(undefined);
    await Promise.resolve();
    expect(append).not.toHaveBeenCalled();
  });

  it.each([false, true])('removes selected quotes even when the first identical transcript arrives at stop (partials=%s)', async (partials) => {
    const initialDocument: ComposerDocument = { version: 1, nodes: [
      { type: 'quote', quote: { text: 'selected quote' } }, { type: 'text', text: 'raw final' },
    ] };
    const initialSelection = { start: 0, end: 9, atomRange: { start: 0, end: 1 } };
    let document = initialDocument;
    const asr = new FinalOnlyAsrProvider();
    const config = credential();
    config.settings!.refinementEnabled = false;
    const session = createMobileVoiceControllerSession({
      credential: config, asr, initialDraft: 'raw final', initialSelection,
      readCurrentDraft: () => composerDocumentProjectedText(document),
      startAudio: startAudibleAudio,
      onDraftChanged: (draft, selection, replacement) => {
        document = reconcileComposerVoiceDraft(document, { draft, initialDocument, initialSelection, insertionEnd: selection?.end, replacement });
      },
    });
    await session.start();
    if (partials) {
      asr.emit({ type: 'partial', text: 'raw draft', at: Date.now() });
      expect(serializeComposerDocument(document).text).toBe('raw draft');
    }
    expect(await session.stop()).toBe('raw final');
    expect(serializeComposerDocument(document).text).toBe('raw final');
  });

  it.each([
    ['甲乙', 0, 0, '', '甲乙'],
    ['甲乙', 1, 1, '甲', '乙'],
    ['甲乙', 2, 2, '甲乙', ''],
    ['甲旧词乙', 1, 3, '甲', '乙'],
    ['🙂\n乙', 3, 3, '🙂\n', '乙'],
  ])('keeps streaming ASR and refinement at selection in %s [%s, %s]', async (initialDraft, start, end, prefix, suffix) => {
    let draft = initialDraft;
    const drafts: string[] = [];
    const selections: Array<{ start: number; end: number } | undefined> = [];
    const asr = new FakeAsrProvider();
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft,
      initialSelection: { start, end },
      readCurrentDraft: () => draft,
      asr,
      refiner: {
        async refine(input) {
          input.onPartial?.('润色中');
          return { accepted: true, sourceSegmentIds: input.segmentIds, basedOnText: input.text,
            refinedText: '润色完成', elapsedMs: 1 };
        },
      },
      startAudio: async () => async () => undefined,
      onDraftChanged: (text, selection) => {
        draft = text;
        drafts.push(text);
        selections.push(selection);
      },
    });
    await session.start();
    asr.emit({ type: 'partial', text: '识别中', at: Date.now() });
    expect(draft).toBe(prefix + '识别中' + suffix);
    expect(await session.stop()).toBe(prefix + '润色完成' + suffix);
    expect(drafts).toEqual(['识别中', 'raw final', '润色完成'].map((text) => prefix + text + suffix));
    expect(selections.at(-1)).toEqual({ start: prefix.length + 4, end: prefix.length + 4 });
  });

  it('preserves typing that changed the selected draft before the first ASR result', async () => {
    let draft = '用户刚修改';
    const asr = new FakeAsrProvider();
    const session = createMobileVoiceControllerSession({
      credential: credential(), initialDraft: '原选区', initialSelection: { start: 0, end: 3 },
      readCurrentDraft: () => draft, asr, refiner: null,
      startAudio: async () => async () => undefined,
      onDraftChanged: (text) => { draft = text; },
    });
    await session.start();
    asr.emit({ type: 'partial', text: '转写', at: Date.now() });
    expect(draft).toBe('用户刚修改\n转写');
    expect(await session.stop()).toBe('用户刚修改\nraw final');
  });

  it('reports the original range when the first transcript is published after a user move', async () => {
    let draft = '前后';
    let firstReplacement: { start: number; end: number; text: string } | undefined;
    const session = createMobileVoiceControllerSession({
      credential: credential(), initialDraft: draft, initialSelection: { start: 1, end: 1 },
      asr: new FinalOnlyAsrProvider(), refiner: null,
      startAudio: startAudibleAudio,
      readCurrentDraft: () => draft,
      onDraftChanged: (text, _selection, replacement) => {
        draft = text;
        firstReplacement ??= replacement;
      },
    });
    await session.start();
    expect(await session.stop()).toBe('前raw final后');
    expect(firstReplacement).toEqual({ start: 1, end: 1, text: 'raw final' });
  });

  it('propagates and localizes empty-transcript failures from stop()', async () => {
    const errors: string[] = [];
    const states: string[] = [];
    let onChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr: new EmptyTranscriptAsrProvider(),
      refiner: null,
      startAudio: async ({ onChunk: nextOnChunk }) => {
        onChunk = nextOnChunk;
        return async () => undefined;
      },
      onDraftChanged: vi.fn(),
      onStateChanged: (state) => states.push(state),
      onError: (message) => errors.push(message),
    });

    await session.start();
    onChunk?.({
      pcm16: new Int16Array([1000, 1000]).buffer,
      trace: { capturedAt: 1, convertedAt: 2, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 },
    });

    await expect(session.stop()).rejects.toThrow(mobileVoiceEmptyTranscriptError());
    expect(errors).toEqual([mobileVoiceEmptyTranscriptError()]);
    expect(states).toContain('error');
    expect(states).not.toContain('done');
  });

  it.each([true, false])('plays only on the first frame when feedback is enabled (%s), even before ASR', async enabled => {
    const synced = credential();
    synced.settings!.playInteractionSound = enabled;
    const asr = new GatedStartAsrProvider();
    const playStartCue = vi.fn(async () => true);
    const onStateChanged = vi.fn();
    type StartAudio = NonNullable<Parameters<typeof createMobileVoiceControllerSession>[0]['startAudio']>;
    let deliver!: Parameters<StartAudio>[0]['onChunk'];
    let captureOpened!: () => void;
    const opened = new Promise<void>(resolve => { captureOpened = resolve; });
    const session = createMobileVoiceControllerSession({
      credential: synced, initialDraft: '', asr, refiner: null,
      startAudio: async ({ onChunk }) => {
        deliver = onChunk;
        captureOpened();
        return async () => undefined;
      },
      onDraftChanged: vi.fn(), onStateChanged,
    });
    const starting = session.start();
    await opened;
    expect(playStartCue).not.toHaveBeenCalled();
    const pcm = new Int16Array(160).fill(1000).buffer;
    for (const chunkIndex of [0, 1]) {
      deliver({
        pcm16: pcm, playStartCue,
        trace: { capturedAt: Date.now(), convertedAt: Date.now(), chunkIndex, sampleRate: 16_000, durationMs: 10 },
      });
    }
    expect(playStartCue).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(asr.appended).toHaveLength(0);
    asr.resolveStart();
    await starting;
    expect(asr.appended).toHaveLength(2);
    expect(onStateChanged.mock.calls.filter(([state]) => state === 'listening')).toHaveLength(1);
    expect(asr.appended[0]).toBe(pcm);
    expect(asr.appended[1]).toBe(pcm);
    await session.cancel();
  });

  it.each([true, false])('keeps raw PCM and applies sound hold only inside the cue window (%s)', async inWindow => {
    const asr = new FakeAsrProvider();
    const append = vi.spyOn(asr as AsrProvider, 'appendAudio').mockImplementation(() => undefined);
    const flush = vi.spyOn(asr, 'flushAudio');
    type StartAudio = NonNullable<Parameters<typeof createMobileVoiceControllerSession>[0]['startAudio']>;
    let deliver!: Parameters<StartAudio>[0]['onChunk'];
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: '', asr, refiner: null,
        startAudio: async ({ onChunk }) => {
          deliver = onChunk;
          return async () => undefined;
        },
        onDraftChanged: vi.fn(),
      });
      await session.start();
      deliver({
        pcm16: new Int16Array(160).buffer, playStartCue: async onRequested => { onRequested?.(); return true; },
        trace: { capturedAt: now - 10, convertedAt: now, chunkIndex: 0, sampleRate: 16_000, durationMs: 10 },
      });
      const capturedAt = now + (inWindow ? 200 : 390);
      const samples = Int16Array.from({ length: 160 }, (_, index) => index % 2 ? 1200 : -900);
      const expected = [...samples];
      deliver({
        pcm16: samples.buffer,
        trace: { capturedAt, convertedAt: capturedAt, chunkIndex: 1, sampleRate: 16_000, durationMs: 10 },
      });
      const [received, trace] = append.mock.calls[1];
      expect([...new Int16Array(received)]).toEqual(expected);
      expect(trace?.startCueEchoWindow).toBe(inWindow ? true : undefined);
      await expect(session.stop()).resolves.toBe(inWindow ? '' : 'raw final');
      expect(flush).toHaveBeenCalledTimes(inWindow ? 0 : 1);
    } finally {
      clock.mockRestore();
    }
  });

  it('uses the synced desktop ASR sample rate and exposes realtime ASR draft while recording', async () => {
    const drafts: string[] = [];
    let audioChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    let capturedSampleRate = 0;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: 'existing',
      asr: new FakeAsrProvider(),
      refiner: null,
      startAudio: async ({ sampleRate, onChunk }) => {
        capturedSampleRate = sampleRate;
        audioChunk = onChunk;
        return async () => undefined;
      },
      onDraftChanged: (draft) => drafts.push(draft),
    });

    await session.start();
    audioChunk?.({
      pcm16: new Uint8Array([1, 2]).buffer,
      trace: {
        capturedAt: 1,
        convertedAt: 2,
        chunkIndex: 1,
        sampleRate: 24000,
        durationMs: 120,
      },
    });

    expect(capturedSampleRate).toBe(24000);
    expect(session.currentDraft()).toBe('existing\nraw draft');
    expect(drafts).toEqual(['existing\nraw draft']);

    await session.cancel();
  });

  it('throttles repeated ASR partial draft publishes but applies stable text immediately', async () => {
    vi.useFakeTimers();
    try {
      const drafts: string[] = [];
      let currentDraft = '';
      const asr = new FakeAsrProvider();
      const session = createMobileVoiceControllerSession({
        credential: credential(),
        initialDraft: currentDraft,
        readCurrentDraft: () => currentDraft,
        asr,
        refiner: null,
        startAudio: async () => async () => undefined,
        onDraftChanged: (draft) => {
          currentDraft = draft;
          drafts.push(draft);
        },
      });

      await session.start();
      asr.emit({ type: 'partial', text: 'one', at: Date.now() });
      asr.emit({ type: 'partial', text: 'one two', at: Date.now() });
      asr.emit({ type: 'partial', text: 'one two three', at: Date.now() });

      expect(drafts).toEqual(['one']);
      expect(session.currentDraft()).toBe('one two three');

      vi.advanceTimersByTime(80);
      expect(drafts).toEqual(['one', 'one two three']);

      asr.emit({ type: 'partial', text: 'one two three four', at: Date.now() });
      asr.emit({ type: 'partial', text: 'one two three four five', at: Date.now() });
      asr.emit({ type: 'stable', text: 'final words', at: Date.now() });

      expect(drafts).toEqual(['one', 'one two three', 'one two three four', 'final words']);
      expect(session.currentDraft()).toBe('final words');
      vi.advanceTimersByTime(80);
      expect(drafts).toEqual(['one', 'one two three', 'one two three four', 'final words']);

      await session.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not publish deferred partials over manual composer edits', async () => {
    vi.useFakeTimers();
    try {
      const drafts: string[] = [];
      let currentDraft = '';
      const asr = new FakeAsrProvider();
      const session = createMobileVoiceControllerSession({
        credential: credential(),
        initialDraft: currentDraft,
        readCurrentDraft: () => currentDraft,
        asr,
        refiner: null,
        startAudio: async () => async () => undefined,
        onDraftChanged: (draft) => {
          currentDraft = draft;
          drafts.push(draft);
        },
      });

      await session.start();
      asr.emit({ type: 'partial', text: 'one', at: Date.now() });
      asr.emit({ type: 'partial', text: 'one two', at: Date.now() });
      currentDraft = 'manual edit';

      vi.advanceTimersByTime(80);
      expect(drafts).toEqual(['one']);
      expect(session.currentDraft()).toBe('manual edit');

      asr.emit({ type: 'stable', text: 'final words', at: Date.now() });
      expect(drafts).toEqual(['one']);
      expect(session.currentDraft()).toBe('manual edit');

      await session.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rebases deferred partials onto edits outside the published voice range', async () => {
    vi.useFakeTimers();
    try {
      let draft = '前 后';
      const asr = new FakeAsrProvider();
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: draft, initialSelection: { start: 1, end: 1 },
        readCurrentDraft: () => draft, asr, refiner: null,
        startAudio: async () => async () => undefined,
        onDraftChanged: (text) => { draft = text; },
      });
      await session.start();
      asr.emit({ type: 'partial', text: 'one', at: Date.now() });
      asr.emit({ type: 'partial', text: 'one two', at: Date.now() });
      draft = '前one 用户修改后文';
      vi.advanceTimersByTime(80);
      expect(draft).toBe('前one two 用户修改后文');
      asr.emit({ type: 'stable', text: 'final', at: Date.now() });
      expect(draft).toBe('前final 用户修改后文');
      await session.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not rebase an internal pending draft when no external draft reader exists', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FakeAsrProvider();
      const drafts: string[] = [];
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: '', asr, refiner: null,
        startAudio: async () => async () => undefined,
        onDraftChanged: (text) => { drafts.push(text); },
      });
      await session.start();
      asr.emit({ type: 'partial', text: 'one', at: Date.now() });
      asr.emit({ type: 'partial', text: 'one two', at: Date.now() });
      expect(session.currentDraft()).toBe('one two');
      vi.advanceTimersByTime(80);
      expect(drafts).toEqual(['one', 'one two']);
      await session.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not resurrect a pending partial after cancellation with an external suffix edit', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FakeAsrProvider();
      let draft = '前 后';
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: draft, initialSelection: { start: 1, end: 1 },
        readCurrentDraft: () => draft, asr, refiner: null,
        startAudio: async () => async () => undefined,
        onDraftChanged: (text) => { draft = text; },
      });
      await session.start();
      asr.emit({ type: 'partial', text: 'one', at: Date.now() });
      asr.emit({ type: 'partial', text: 'one two', at: Date.now() });
      draft = '前one 用户修改后文';
      await session.cancel();
      vi.advanceTimersByTime(80);
      expect(session.currentDraft()).toBe('前one 用户修改后文');
      expect(draft).toBe('前one 用户修改后文');
    } finally {
      vi.useRealTimers();
    }
  });

  it('projects realtime ASR and streaming refinement into one composer insertion', async () => {
    const drafts: string[] = [];
    const states: string[] = [];
    const order: string[] = [];
    const recordedHistory: string[] = [];
    const updatedHistory: Array<{ entryId: string; text: string }> = [];
    const appliedLearning: Array<{
      draft: string;
      rawTranscriptText: string;
      refinedText: string;
      start: number;
      end: number;
    }> = [];
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: 'prefix',
      asr: new FakeAsrProvider(),
      refiner: {
        async refine(input): Promise<RefinementResult> {
          order.push(`refine:${input.text}`);
          if (input.text === 'raw final') input.onPartial?.('refined preview');
          return {
            accepted: true,
            sourceSegmentIds: input.segmentIds,
            basedOnText: input.text,
            refinedText: input.text === 'raw final' ? 'refined final' : 'ignored optimistic refine',
            elapsedMs: 1,
          };
        },
      },
      startAudio: async ({ onChunk }) => {
        onChunk({
          pcm16: new Uint8Array([1, 2]).buffer,
          trace: {
            capturedAt: 1,
            convertedAt: 2,
            chunkIndex: 1,
            sampleRate: 24000,
            durationMs: 120,
          },
        });
        return async () => {
          order.push('audio-stopped');
        };
      },
      onDraftChanged: (draft) => drafts.push(draft),
      onStateChanged: (state) => states.push(state),
      onReadyForEndCue: () => order.push('end-cue'),
      recordHistory: (text) => {
        recordedHistory.push(text);
        return `history:${text}`;
      },
      updateHistoryEntry: (entryId, text) => {
        updatedHistory.push({ entryId, text });
      },
      onRefinementApplied: (input) => {
        appliedLearning.push(input);
      },
    });

    await session.start();
    const finalDraft = await session.stop();

    expect(drafts).toEqual([
      'prefix\nraw draft',
      'prefix\nraw final',
      'prefix\nrefined final',
    ]);
    expect(finalDraft).toBe('prefix\nrefined final');
    expect(states).toContain('listening');
    expect(states).toContain('submitting');
    expect(states).toContain('refining');
    expect(states.at(-1)).toBe('done');
    expect(order).toEqual([
      'audio-stopped',
      'end-cue',
      'refine:raw final',
    ]);
    expect(recordedHistory).toEqual(['raw final']);
    expect(updatedHistory).toEqual([
      { entryId: 'history:raw final', text: 'refined final' },
    ]);
    expect(appliedLearning).toEqual([
      expect.objectContaining({
        draft: 'prefix\nrefined final',
        rawTranscriptText: 'raw final',
        refinedText: 'refined final',
        start: 7,
        end: 20,
      }),
    ]);
  });

  it('does not let optional end feedback block stop-time submission', async () => {
    const drafts: string[] = [];
    const states: string[] = [];
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr: new FakeAsrProvider(),
      refiner: null,
      startAudio: async ({ onChunk }) => {
        onChunk({
          pcm16: new Uint8Array([1, 2]).buffer,
          trace: {
            capturedAt: 1,
            convertedAt: 2,
            chunkIndex: 1,
            sampleRate: 24000,
            durationMs: 120,
          },
        });
        return async () => undefined;
      },
      onDraftChanged: (draft) => drafts.push(draft),
      onStateChanged: (state) => states.push(state),
      onReadyForEndCue: () => {
        throw new Error('end feedback unavailable');
      },
    });

    await session.start();
    const finalDraft = await session.stop();

    expect(drafts).toEqual(['raw draft', 'raw final']);
    expect(finalDraft).toBe('raw final');
    expect(states).toContain('submitting');
    expect(states.at(-1)).toBe('done');
  });

  it('does not overwrite the composer when the visible voice insertion changed externally', async () => {
    const drafts: string[] = [];
    const refineInputs: string[] = [];
    const recordedHistory: string[] = [];
    let currentDraft = 'prefix';
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: currentDraft,
      readCurrentDraft: () => currentDraft,
      asr: new FakeAsrProvider(),
      refiner: {
        async refine(input): Promise<RefinementResult> {
          refineInputs.push(input.text);
          input.onPartial?.('refined preview');
          return {
            accepted: true,
            sourceSegmentIds: input.segmentIds,
            basedOnText: input.text,
            refinedText: 'refined final',
            elapsedMs: 1,
          };
        },
      },
      startAudio: async ({ onChunk }) => {
        onChunk({
          pcm16: new Uint8Array([1, 2]).buffer,
          trace: {
            capturedAt: 1,
            convertedAt: 2,
            chunkIndex: 1,
            sampleRate: 24000,
            durationMs: 120,
          },
        });
        return async () => undefined;
      },
      onDraftChanged: (draft) => {
        currentDraft = draft;
        drafts.push(draft);
      },
      recordHistory: (text) => {
        recordedHistory.push(text);
      },
    });

    await session.start();
    currentDraft = 'prefix\nmanual edit';
    const finalDraft = await session.stop();

    expect(drafts).toEqual(['prefix\nraw draft']);
    expect(finalDraft).toBe('prefix\nmanual edit');
    expect(refineInputs).toEqual([]);
    expect(recordedHistory).toEqual([]);
  });

  it('updates refined history even when async secure storage returns the history id late', async () => {
    const updatedHistory: Array<{ entryId: string; text: string }> = [];
    let resolveHistory: ((entryId: string) => void) | undefined;
    const historyRecorded = new Promise<string>((resolve) => {
      resolveHistory = resolve;
    });
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr: new FakeAsrProvider(),
      refiner: {
        async refine(input): Promise<RefinementResult> {
          return {
            accepted: true,
            sourceSegmentIds: input.segmentIds,
            basedOnText: input.text,
            refinedText: 'refined final',
            elapsedMs: 1,
          };
        },
      },
      startAudio: async ({ onChunk }) => {
        onChunk({
          pcm16: new Uint8Array([1, 2]).buffer,
          trace: {
            capturedAt: 1,
            convertedAt: 2,
            chunkIndex: 1,
            sampleRate: 24000,
            durationMs: 120,
          },
        });
        return async () => undefined;
      },
      onDraftChanged: vi.fn(),
      recordHistory: () => historyRecorded,
      updateHistoryEntry: (entryId, text) => {
        updatedHistory.push({ entryId, text });
      },
    });

    await session.start();
    const stopped = session.stop();
    await stopped;
    expect(updatedHistory).toEqual([]);

    resolveHistory?.('history-late');
    await Promise.resolve();
    await Promise.resolve();

    expect(updatedHistory).toEqual([
      { entryId: 'history-late', text: 'refined final' },
    ]);
  });

  it('redacts synced mobile voice keys from startup failures surfaced to the session caller', async () => {
    const errors: string[] = [];
    const startCues: string[] = [];
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr: new ThrowingStartAsrProvider(),
      refiner: null,
      startAudio: async () => async () => undefined,
      onDraftChanged: vi.fn(),
      onError: (message) => errors.push(message),
      onReadyForStartCue: () => startCues.push('start-cue'),
    });

    let thrown: unknown;
    try {
      await session.start();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('[REDACTED]');
    expect((thrown as Error).message).not.toContain('sk-mobile-voice');
    expect(errors).toEqual(['cannot connect with [REDACTED]']);
    expect(startCues).toEqual([]);
  });

  it('redacts synced mobile voice keys from microphone startup failures', async () => {
    const errors: string[] = [];
    const startCues: string[] = [];
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr: new FakeAsrProvider(),
      refiner: null,
      startAudio: async () => {
        throw new Error('microphone failed before using sk-mobile-voice');
      },
      onDraftChanged: vi.fn(),
      onError: (message) => errors.push(message),
      onReadyForStartCue: () => startCues.push('start-cue'),
    });

    let thrown: unknown;
    try {
      await session.start();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('[REDACTED]');
    expect((thrown as Error).message).not.toContain('sk-mobile-voice');
    expect(errors).toEqual([]);
    expect(startCues).toEqual([]);
  });

  it('cancels the active ASR session when native microphone capture is interrupted', async () => {
    const errors: string[] = [];
    const states: string[] = [];
    let audioChunkCb: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    let audioError: ((error: Error) => void) | undefined;
    let audioStopCalls = 0;
    const asr = new FakeAsrProvider();
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async ({ onChunk, onError }) => {
        audioChunkCb = onChunk;
        audioError = onError;
        return async () => {
          audioStopCalls += 1;
        };
      },
      onDraftChanged: vi.fn(),
      onStateChanged: (state) => states.push(state),
      onError: (message) => errors.push(message),
    });

    await session.start();
    audioChunkCb?.({
      pcm16: new Uint8Array([1, 2]).buffer,
      trace: { capturedAt: 1, convertedAt: 2, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 },
    });
    audioError?.(new Error('native capture interrupted before sk-mobile-voice could finish'));
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toEqual(['native capture interrupted before [REDACTED] could finish']);
    expect(states).toContain('listening');
    expect(states).toContain('error');
    expect(states).not.toContain('done');
    expect(audioStopCalls).toBe(1);
    expect(asr.stopCalls).toBe(1);
  });

  it('buffers audio captured during the ASR handshake and flushes it in order once ASR is ready', async () => {
    const asr = new GatedStartAsrProvider();
    let onChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async (input) => {
        onChunk = input.onChunk;
        return async () => undefined;
      },
      onDraftChanged: vi.fn(),
    });

    const trace: AudioTrace = { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 };
    const a = new Uint8Array([1]).buffer;
    const b = new Uint8Array([2]).buffer;

    const startPromise = session.start();
    await Promise.resolve();
    await Promise.resolve();

    onChunk?.({ pcm16: a, trace });
    onChunk?.({ pcm16: b, trace });
    expect(asr.appended).toEqual([]);

    asr.resolveStart();
    await startPromise;

    expect(asr.appended).toEqual([a, b]);

    const c = new Uint8Array([3]).buffer;
    onChunk?.({ pcm16: c, trace });
    expect(asr.appended).toEqual([a, b, c]);

    await session.cancel();
  });

  it('flushes handshake-buffered audio when stop() is called before the ASR connection is ready', async () => {
    const asr = new GatedStartAsrProvider();
    let onChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async (input) => {
        onChunk = input.onChunk;
        return async () => undefined;
      },
      onDraftChanged: vi.fn(),
    });

    const trace: AudioTrace = { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 };
    const a = new Uint8Array([9]).buffer;

    const startPromise = session.start();
    await Promise.resolve();
    await Promise.resolve();
    onChunk?.({ pcm16: a, trace });

    const stopPromise = session.stop();
    await Promise.resolve();
    expect(asr.appended).toEqual([]);
    expect(asr.flushCalls).toBe(0);

    asr.resolveStart();
    await startPromise;
    await stopPromise;

    expect(asr.appended).toEqual([a]);
    expect(asr.flushCalls).toBe(1);
    expect(asr.stopCalls).toBe(1);
  });

  it('does not replay handshake audio into a cancelled controller when the mic fails mid-handshake, and start() rejects', async () => {
    const asr = new GatedStartAsrProvider();
    let onChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    let onError: ((error: Error) => void) | undefined;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async (input) => {
        onChunk = input.onChunk;
        onError = input.onError;
        return async () => undefined;
      },
      onDraftChanged: vi.fn(),
      onError: vi.fn(),
      onStateChanged: vi.fn(),
    });

    const trace: AudioTrace = { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 };
    const startPromise = session.start();
    await Promise.resolve();
    await Promise.resolve();
    onChunk?.({ pcm16: new Uint8Array([1]).buffer, trace });

    onError?.(new Error('native capture interrupted before sk-mobile-voice could finish'));
    await Promise.resolve();
    await Promise.resolve();

    asr.resolveStart();
    await expect(startPromise).rejects.toThrow();
    expect(asr.appended).toEqual([]);
    await startPromise.catch((err: unknown) => {
      expect(String((err as Error).message)).not.toContain('sk-mobile-voice');
    });
  });

  it('surfaces the ASR handshake failure through stop() when stop() is called before it settles', async () => {
    const asr = new GatedStartAsrProvider();
    let onChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async (input) => {
        onChunk = input.onChunk;
        return async () => undefined;
      },
      onDraftChanged: vi.fn(),
      onError: vi.fn(),
      onStateChanged: vi.fn(),
    });

    const trace: AudioTrace = { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 };
    const startPromise = session.start();
    await Promise.resolve();
    await Promise.resolve();
    onChunk?.({ pcm16: new Uint8Array([1]).buffer, trace });

    const stopPromise = session.stop();
    await Promise.resolve();
    asr.failStart(new Error('cannot connect with sk-mobile-voice'));

    await expect(startPromise).rejects.toThrow();
    await expect(stopPromise).rejects.toThrow();
    await stopPromise.catch((err: unknown) => {
      expect(String((err as Error).message)).not.toContain('sk-mobile-voice');
    });
  });

  it('stops the just-opened provider and does not revive the run when cancel() lands during the handshake', async () => {
    const asr = new GatedStartAsrProvider();
    let onChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async (input) => {
        onChunk = input.onChunk;
        return async () => undefined;
      },
      onDraftChanged: vi.fn(),
      onError: vi.fn(),
      onStateChanged: vi.fn(),
    });

    const trace: AudioTrace = { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 };
    const startPromise = session.start();
    await Promise.resolve();
    await Promise.resolve();
    onChunk?.({ pcm16: new Uint8Array([1]).buffer, trace });

    await session.cancel();
    const stopsAfterCancel = asr.stopCalls;

    asr.resolveStart();
    await startPromise;
    await Promise.resolve();
    await Promise.resolve();

    expect(asr.appended).toEqual([]);
    expect(asr.stopCalls).toBeGreaterThan(stopsAfterCancel);
  });

  it('closes native capture when cancel() lands before startAudio has resolved', async () => {
    const asr = new FakeAsrProvider();
    let releaseStartAudio: (() => void) | undefined;
    let audioStopCalls = 0;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async () => {
        await new Promise<void>((resolve) => {
          releaseStartAudio = resolve;
        });
        return async () => {
          audioStopCalls += 1;
        };
      },
      onDraftChanged: vi.fn(),
      onError: vi.fn(),
      onStateChanged: vi.fn(),
    });

    const startPromise = session.start();
    await Promise.resolve();
    await Promise.resolve();

    await session.cancel();
    expect(audioStopCalls).toBe(0);

    releaseStartAudio?.();
    await startPromise;
    expect(audioStopCalls).toBe(1);
  });

  it('surfaces the failure through stop() when the mic fails during the handshake before an early stop', async () => {
    const asr = new GatedStartAsrProvider();
    let onChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    let onError: ((error: Error) => void) | undefined;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async (input) => {
        onChunk = input.onChunk;
        onError = input.onError;
        return async () => undefined;
      },
      onDraftChanged: vi.fn(),
      onError: vi.fn(),
      onStateChanged: vi.fn(),
    });

    const trace: AudioTrace = { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 };
    const startPromise = session.start();
    await Promise.resolve();
    await Promise.resolve();
    onChunk?.({ pcm16: new Uint8Array([1]).buffer, trace });

    onError?.(new Error('native capture interrupted before sk-mobile-voice could finish'));
    await Promise.resolve();
    const stopPromise = session.stop();
    asr.resolveStart();

    await expect(startPromise).rejects.toThrow();
    await expect(stopPromise).rejects.toThrow();
    await stopPromise.catch((err: unknown) => {
      expect(String((err as Error).message)).not.toContain('sk-mobile-voice');
    });
  });

  it('allows a fresh recording after a mic failure interrupted the previous run', async () => {
    const states: string[] = [];
    let onChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    let onError: ((error: Error) => void) | undefined;
    const asr = new FakeAsrProvider();
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async (input) => {
        onChunk = input.onChunk;
        onError = input.onError;
        return async () => undefined;
      },
      onDraftChanged: vi.fn(),
      onError: vi.fn(),
      onStateChanged: (state) => states.push(state),
    });

    const trace: AudioTrace = { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 };

    await session.start();
    onChunk?.({ pcm16: new Uint8Array([1]).buffer, trace });
    onError?.(new Error('native capture interrupted'));
    await Promise.resolve();
    await Promise.resolve();
    expect(states).toContain('error');

    states.length = 0;
    await expect(session.start()).resolves.toBeUndefined();
    onChunk?.({ pcm16: new Uint8Array([2]).buffer, trace });
    expect(states).toContain('listening');
    expect(states).not.toContain('error');

    await session.cancel();
  });

  it('stops native capture before awaiting the handshake and drops post-stop audio on early stop', async () => {
    const asr = new GatedStartAsrProvider();
    let onChunk: ((chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void) | undefined;
    let micStopped = false;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      startAudio: async (input) => {
        onChunk = input.onChunk;
        return async () => {
          micStopped = true;
        };
      },
      onDraftChanged: vi.fn(),
    });

    const trace: AudioTrace = { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 };
    const pre = new Uint8Array([1]).buffer;
    const post = new Uint8Array([2]).buffer;

    const startPromise = session.start();
    await Promise.resolve();
    await Promise.resolve();
    onChunk?.({ pcm16: pre, trace });

    const stopPromise = session.stop();
    await Promise.resolve();
    expect(micStopped).toBe(true);

    onChunk?.({ pcm16: post, trace });

    asr.resolveStart();
    await startPromise;
    await stopPromise;

    expect(asr.appended).toEqual([pre]);
    expect(asr.flushCalls).toBe(1);
  });

  it('leaves an existing draft untouched and skips all refinement work on silence', async () => {
    const asr = new EmptyTranscriptAsrProvider();
    const flush = vi.spyOn(asr, 'flushAudio');
    const warmRefiner = vi.fn(async () => undefined);
    const refinerTargetProvider = vi.fn(async () => { throw new Error('Unexpected refinement'); });
    const onDraftChanged = vi.fn();
    const onError = vi.fn();
    const recordHistory = vi.fn();
    const session = createMobileVoiceControllerSession({
      credential: credential(), initialDraft: '已有草稿', asr, warmRefiner, refinerTargetProvider,
      onDraftChanged, onError, recordHistory,
      startAudio: async ({ onChunk }) => {
        onChunk({
          pcm16: new Int16Array(320).buffer,
          trace: { capturedAt: 1, convertedAt: 2, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 },
        });
        return async () => undefined;
      },
    });
    await session.start();
    await expect(session.stop()).resolves.toBe('已有草稿');
    for (const call of [flush, warmRefiner, refinerTargetProvider, onDraftChanged, onError, recordHistory]) {
      expect(call).not.toHaveBeenCalled();
    }
  });

  it('warms the refiner just once when the first words arrive', async () => {
    const asr = new FinalOnlyAsrProvider();
    const warmRefiner = vi.fn(async () => undefined);
    const session = createMobileVoiceControllerSession({
      credential: credential(), initialDraft: '', asr, warmRefiner,
      refinerTargetProvider: vi.fn(), onDraftChanged: vi.fn(), startAudio: startAudibleAudio,
    });
    await session.start();
    expect(warmRefiner).not.toHaveBeenCalled();
    asr.emit({ type: 'partial', text: '你好', at: Date.now() });
    expect(warmRefiner).toHaveBeenCalledOnce();
    asr.emit({ type: 'partial', text: '你好世界', at: Date.now() });
    expect(warmRefiner).toHaveBeenCalledOnce();
    await session.cancel();
  });

  it('ends a silent recording at stop without waiting for the pending ASR handshake', async () => {
    const asr = new GatedStartAsrProvider();
    const onError = vi.fn();
    const states: string[] = [];
    const order: string[] = [];
    let micStopped = false;
    const session = createMobileVoiceControllerSession({
      credential: credential(),
      initialDraft: 'prefix',
      asr,
      refiner: null,
      onError,
      startAudio: async ({ onChunk }) => {
        onChunk({ pcm16: new Int16Array(320).buffer, trace: { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 } });
        onChunk({ pcm16: Int16Array.from({ length: 320 }, (_, i) => (i % 2 ? 12 : -12)).buffer, trace: { capturedAt: 1, convertedAt: 1, chunkIndex: 1, sampleRate: 16_000, durationMs: 20 } });
        return async () => { micStopped = true; };
      },
      onDraftChanged: () => order.push('draft'),
      onStateChanged: (state) => states.push(state),
      onReadyForEndCue: () => order.push('end-cue'),
    });

    const startPromise = session.start();
    await Promise.resolve();
    await Promise.resolve();

    await expect(session.stop()).resolves.toBe('prefix');
    expect(micStopped).toBe(true);
    expect(order).toEqual(['end-cue']);
    expect(asr.flushCalls).toBe(0);
    expect(states.at(-1)).toBe('done');

    asr.failStart(new Error('late connect failure'));
    await expect(startPromise).resolves.toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it('submits a ready pause refinement and keeps the raw transcript for dictionary learning', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FinalOnlyAsrProvider();
      const refineInputs: string[] = [];
      const drafts: string[] = [];
      const recordedHistory: string[] = [];
      const appliedLearning: Array<{ rawTranscriptText: string; refinedText: string }> = [];
      const session = createMobileVoiceControllerSession({
        credential: credential(),
        initialDraft: '',
        asr,
        refiner: {
          async refine(input): Promise<RefinementResult> {
            refineInputs.push(input.text);
            return { accepted: true, sourceSegmentIds: input.segmentIds, basedOnText: input.text, refinedText: 'Raw final.', elapsedMs: 1 };
          },
        },
        startAudio: startAudibleAudio,
        onDraftChanged: (draft) => drafts.push(draft),
        recordHistory: (text) => { recordedHistory.push(text); },
        onRefinementApplied: ({ rawTranscriptText, refinedText }) => appliedLearning.push({ rawTranscriptText, refinedText }),
      });

      await session.start();
      asr.emit({ type: 'stable', text: 'raw final', at: Date.now() });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(refineInputs).toEqual(['raw final']);
      expect(drafts.at(-1)).toBe('Raw final.');

      const stopped = session.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(stopped).resolves.toBe('Raw final.');
      expect(refineInputs).toEqual(['raw final']);
      expect(recordedHistory).toEqual(['Raw final.']);
      expect(appliedLearning).toEqual([{ rawTranscriptText: 'raw final', refinedText: 'Raw final.' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops pause refinement before it uses the managed session allowance kept for the final text', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FinalOnlyAsrProvider();
      const refineInputs: string[] = [];
      const session = createMobileVoiceControllerSession({
        credential: credential(),
        initialDraft: '',
        asr,
        refiner: {
          async refine(input): Promise<RefinementResult> {
            refineInputs.push(input.text);
            return { accepted: true, sourceSegmentIds: input.segmentIds, basedOnText: input.text, refinedText: `${input.text}!`, elapsedMs: 1 };
          },
        },
        refineRequestBudget: () => ({ sessionKey: 'session-1', limit: 2 }),
        startAudio: startAudibleAudio,
        onDraftChanged: () => {},
      });

      await session.start();
      asr.emit({ type: 'stable', text: 'First.', at: Date.now() });
      await vi.advanceTimersByTimeAsync(3_000);
      asr.emit({ type: 'stable', text: 'First. Second.', at: Date.now() });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(refineInputs).toEqual(['First.']);

      const stopped = session.stop();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(stopped).resolves.toBe('raw final!');
      expect(refineInputs).toEqual(['First.', 'raw final']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains voiced PCM on ASR failure and replays it without reopening the microphone', async () => {
    const retained: RetainedFailedVoiceAudio[] = [];
    const baseCred = credential();
    const noRefineCred: StoredMobileVoiceCredential = {
      ...baseCred,
      settings: { ...baseCred.settings!, refinementEnabled: false },
    };
    const startSubstantialAudibleAudio = async ({ onChunk }: {
      onChunk: (chunk: { pcm16: ArrayBuffer; trace: AudioTrace }) => void;
    }): Promise<() => Promise<void>> => {
      onChunk({
        pcm16: new Int16Array(6_000).fill(2_000).buffer,
        trace: { capturedAt: 1, convertedAt: 2, chunkIndex: 1, sampleRate: 24_000, durationMs: 250 },
      });
      return async () => undefined;
    };
    const failingAsr = new EmptyTranscriptAsrProvider();
    const session = createMobileVoiceControllerSession({
      credential: noRefineCred,
      initialDraft: '前文：',
      asr: failingAsr,
      startAudio: startSubstantialAudibleAudio,
      onDraftChanged: () => {},
      onRetainedFailedAudio: (audio) => retained.push(audio),
    });

    await session.start();
    await expect(session.stop()).rejects.toThrow();
    expect(retained).toHaveLength(1);
    expect(retained[0]!.durationMs).toBeGreaterThanOrEqual(200);

    const replayAsr = new GatedStartAsrProvider();
    const states: string[] = [];
    const drafts: string[] = [];
    const replayPromise = replayMobileVoiceAudio({
      audio: retained[0]!,
      credential: baseCred,
      initialDraft: '前文：',
      initialSelection: { start: 3, end: 3 },
      asr: replayAsr,
      refiner: {
        async refine(input): Promise<RefinementResult> {
          return {
            accepted: true,
            sourceSegmentIds: input.segmentIds,
            basedOnText: input.text,
            refinedText: '重放识别成功。',
            elapsedMs: 1,
          };
        },
      },
      onDraftChanged: (draft) => drafts.push(draft),
      onStateChanged: (next) => states.push(next),
    });
    replayAsr.resolveStart();
    await expect(replayPromise).resolves.toBe('前文：重放识别成功。');
    expect(replayAsr.appended.length).toBeGreaterThan(0);
    expect(replayAsr.flushCalls).toBe(1);
    expect(states).not.toContain('listening');
    expect(drafts.at(-1)).toBe('前文：重放识别成功。');
  });

  it('retains only speaker-filtered PCM for failed-audio replay', async () => {
    const retained: RetainedFailedVoiceAudio[] = [];
    const base = credential();
    let emit!: (chunk: ArrayBuffer, trace?: AudioTrace) => void;
    let chunkCount = 0;
    const gate: AudioGate = {
      begin: (callback) => { emit = callback; },
      push: (chunk, trace) => {
        chunkCount += 1;
        emit(chunkCount === 1 ? new ArrayBuffer(chunk.byteLength) : chunk, trace);
      },
      finish: async () => undefined,
      abort: () => undefined,
    };
    const session = createMobileVoiceControllerSession({
      credential: { ...base, settings: { ...base.settings!, refinementEnabled: false } },
      initialDraft: '',
      asr: new EmptyTranscriptAsrProvider(),
      audioGate: gate,
      startAudio: async ({ onChunk }) => {
        for (let index = 0; index < 2; index += 1) {
          onChunk({
            pcm16: new Int16Array(4_000).fill(index === 0 ? 1_000 : 2_000).buffer,
            trace: { capturedAt: 1, convertedAt: 1, chunkIndex: index, sampleRate: 16_000, durationMs: 250 },
          });
        }
        return async () => undefined;
      },
      onDraftChanged: () => undefined,
      onRetainedFailedAudio: (audio) => retained.push(audio),
    });
    await session.start();
    await expect(session.stop()).rejects.toThrow();
    expect(retained).toHaveLength(1);
    expect(new Int16Array(retained[0]!.chunks[0]!.buffer).every((sample) => sample === 0)).toBe(true);
    expect(new Int16Array(retained[0]!.chunks[1]!.buffer).every((sample) => sample === 2_000)).toBe(true);
  });

  it('cancels an in-flight replay when its owner aborts', async () => {
    const asr = new GatedStartAsrProvider();
    const start = vi.spyOn(asr, 'start');
    const abort = new AbortController();
    const replay = replayMobileVoiceAudio({
      audio: {
        id: 'failed-voice', sampleRate: 16_000,
        chunks: [new Uint8Array(new Int16Array(4_000).fill(2_000).buffer)],
        totalBytes: 8_000, durationMs: 250, capturedAt: Date.now(), expiresAt: Date.now() + 60_000,
      },
      signal: abort.signal,
      credential: credential(),
      initialDraft: '',
      asr,
      refiner: null,
      onDraftChanged: () => undefined,
    });
    for (let index = 0; index < 10 && start.mock.calls.length === 0; index += 1) await Promise.resolve();
    expect(start).toHaveBeenCalledOnce();
    abort.abort();
    await expect(replay).rejects.toThrow('Voice replay cancelled');
    asr.resolveStart();
    await vi.waitFor(() => expect(asr.stopCalls).toBeGreaterThan(0));
  });

  it('does not retain failed audio on silent takes, explicit cancel, or mic capture error', async () => {
    const retained: RetainedFailedVoiceAudio[] = [];
    const baseCred = credential();
    const noRefineCredential: StoredMobileVoiceCredential = {
      ...baseCred,
      settings: { ...baseCred.settings!, refinementEnabled: false },
    };

    const silentAsr = new EmptyTranscriptAsrProvider();
    const silentSession = createMobileVoiceControllerSession({
      credential: noRefineCredential,
      initialDraft: '',
      asr: silentAsr,
      startAudio: async ({ onChunk }) => {
        onChunk({
          pcm16: new Int16Array(4_000).buffer,
          trace: { capturedAt: 1, convertedAt: 1, chunkIndex: 1, sampleRate: 16_000, durationMs: 250 },
        });
        return async () => undefined;
      },
      onDraftChanged: () => {},
      onRetainedFailedAudio: (audio) => retained.push(audio),
    });
    await silentSession.start();
    await expect(silentSession.stop()).resolves.toBe('');
    expect(retained).toHaveLength(0);

    const cancelAsr = new FakeAsrProvider();
    const cancelSession = createMobileVoiceControllerSession({
      credential: noRefineCredential,
      initialDraft: '',
      asr: cancelAsr,
      startAudio: async ({ onChunk }) => {
        onChunk({
          pcm16: new Int16Array(4_000).fill(2_000).buffer,
          trace: { capturedAt: 1, convertedAt: 1, chunkIndex: 1, sampleRate: 16_000, durationMs: 250 },
        });
        return async () => undefined;
      },
      onDraftChanged: () => {},
      onRetainedFailedAudio: (audio) => retained.push(audio),
    });
    await cancelSession.start();
    await cancelSession.cancel();
    expect(retained).toHaveLength(0);

    let triggerMicError: ((err: Error) => void) | undefined;
    const micErrAsr = new FakeAsrProvider();
    const micErrSession = createMobileVoiceControllerSession({
      credential: noRefineCredential,
      initialDraft: '',
      asr: micErrAsr,
      startAudio: async ({ onChunk, onError }) => {
        triggerMicError = onError;
        const pcm = new Int16Array(4_000);
        pcm.fill(2_000);
        onChunk({
          pcm16: pcm.buffer,
          trace: { capturedAt: 1, convertedAt: 1, chunkIndex: 1, sampleRate: 16_000, durationMs: 250 },
        });
        return async () => undefined;
      },
      onDraftChanged: () => {},
      onRetainedFailedAudio: (audio) => retained.push(audio),
    });
    await micErrSession.start();
    const emitMicError = triggerMicError as ((err: Error) => void) | undefined;
    emitMicError?.(new Error('microphone interrupted'));
    await Promise.resolve();
    expect(retained).toHaveLength(0);
  });

  describe('failure diagnostics', () => {
    const sink = vi.fn();
    type StartAudio = NonNullable<Parameters<typeof createMobileVoiceControllerSession>[0]['startAudio']>;

    beforeEach(() => {
      sink.mockClear();
      setStructuredDiagnosticSink(sink);
    });

    afterEach(() => {
      setStructuredDiagnosticSink(null);
    });

    const quiet: StartAudio = async () => async () => undefined;
    const speech: StartAudio = async ({ onChunk }) => {
      onChunk({
        pcm16: new Int16Array(6_000).fill(2_000).buffer,
        trace: { capturedAt: 1, convertedAt: 2, chunkIndex: 1, sampleRate: 24_000, durationMs: 250 },
      });
      return async () => undefined;
    };
    function record(asr: AsrProvider, startAudio: StartAudio) {
      return createMobileVoiceControllerSession({
        credential: credential(), initialDraft: '', asr, refiner: null, startAudio,
        requestedAt: Date.now() - 1_200, onDraftChanged: () => undefined,
      });
    }
    function expectOnly(code: string, action: string, phase: string) {
      expect(sink).toHaveBeenCalledOnce();
      expect(sink.mock.calls[0]?.[0]).toMatchObject({ code, meta: { action, phase } });
      expect(sink.mock.calls[0]?.[0].meta.durationMs).toBeGreaterThanOrEqual(1_200);
      expect(JSON.stringify(sink.mock.calls)).not.toMatch(/private words|sk-mobile-voice|host-a/);
    }

    it.each([false, true])('recovers five spaced-out disconnects and reports their total in one recording (hybrid=%s)', async hybrid => {
      vi.useFakeTimers();
      const cloud = Object.assign(new FakeAsrProvider(), { recover: vi.fn(async () => undefined) });
      const onStateChanged = vi.fn();
      const onHybridStatusChanged = vi.fn();
      let failCapture: Parameters<StartAudio>[0]['onError'];
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: '', asr: cloud, onDeviceAsr: hybrid ? new FakeAsrProvider() : null,
        refiner: null, onDraftChanged: vi.fn(), onStateChanged, onHybridStatusChanged,
        startAudio: input => {
          failCapture = input.onError;
          return speech(input);
        },
      });
      try {
        await session.start();
        for (let drop = 1; drop <= 5; drop++) {
          await vi.advanceTimersByTimeAsync(180_000);
          cloud.emit({ type: 'disconnected', at: Date.now() });
          await vi.advanceTimersByTimeAsync(0);
          expect(onStateChanged, `drop ${drop}`).toHaveBeenLastCalledWith('listening');
          if (hybrid) {
            expect(onHybridStatusChanged, `drop ${drop}`).toHaveBeenLastCalledWith(
              expect.objectContaining({ cloudReady: true, cloudFailed: false }),
            );
          }
          expect(cloud.recover).toHaveBeenCalledTimes(drop);
        }
        expect(sink).not.toHaveBeenCalled();
        failCapture?.(new Error('microphone interrupted'));
        expect(sink).toHaveBeenCalledOnce();
        expect(sink.mock.calls[0][0].meta.retryCount).toBe(5);
      } finally {
        await session.cancel();
        vi.useRealTimers();
      }
    });

    it('keeps a longer stable local result at the interruption deadline while cloud flush hangs', async () => {
      vi.useFakeTimers();
      try {
        const cloud = new EmptyTranscriptAsrProvider();
        const local = new EmptyTranscriptAsrProvider();
        cloud.flushAudio = () => new Promise<void>(() => undefined);
        local.flushAudio = async () => local.emit({ type: 'stable', text: '今天下午开会', at: 2 });
        const session = createMobileVoiceControllerSession({
          credential: credential(), initialDraft: '', asr: cloud, onDeviceAsr: local,
          refiner: null, startAudio: speech, onDraftChanged: vi.fn(),
        });
        await session.start();
        cloud.emit({ type: 'partial', text: '今天', at: 1 });
        const result = vi.fn();
        const stop = session.stop({ interrupted: true, cloudFlushBudgetMs: 250 }).then(result);
        await vi.advanceTimersByTimeAsync(250);
        expect(result).toHaveBeenCalledWith('今天下午开会');
        await stop;
        expect(sink).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['drain', 'flush', 'empty'] as const)('bounds interruption including %s and never replays', async phase => {
      vi.useFakeTimers();
      const recover = vi.fn(async () => undefined);
      const asr = Object.assign(new EmptyTranscriptAsrProvider(), { recover });
      const retained = vi.fn();
      const error = vi.fn();
      const pending = () => new Promise<void>(() => undefined);
      if (phase === 'flush') asr.flushAudio = pending;
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: '', asr, refiner: null, onDraftChanged: vi.fn(),
        onRetainedFailedAudio: retained, onError: error,
        startAudio: async input => {
          const stop = await speech(input);
          return phase === 'drain' ? pending : stop;
        },
      });
      try {
        await session.start();
        if (phase !== 'empty') asr.emit({ type: 'partial', text: 'keep', at: 1 });
        const result = vi.fn();
        const stop = session.stop({ interrupted: true, cloudFlushBudgetMs: 250, stableWaitMs: 50 }).then(result, result);
        await vi.advanceTimersByTimeAsync(250);
        expect(result).toHaveBeenCalledWith(phase === 'empty' ? '' : 'keep');
        await stop;
        expect(asr.stopCalls).toBe(1);
        expect(recover).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        expect(retained).not.toHaveBeenCalled();
        expect(sink).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([true, false])('cancels an unfinished handshake before native drain (hybrid=%s)', async hybrid => {
      vi.useFakeTimers();
      let aborted = false;
      const asr = Object.assign(new EmptyTranscriptAsrProvider(), {
        start: ({ signal }: { signal?: AbortSignal } = {}) => new Promise<void>((_, reject) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('stopped'));
          });
        }),
      });
      const error = vi.fn();
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: '', asr, onDeviceAsr: hybrid ? new FakeAsrProvider() : null,
        refiner: null, startAudio: speech, onDraftChanged: vi.fn(), onError: error,
      });
      try {
        const start = session.start();
        await vi.advanceTimersByTimeAsync(0);
        const stop = session.stop({ interrupted: true, cloudFlushBudgetMs: 250 });
        expect(aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(250);
        await start;
        expect(await stop).toBe(hybrid ? 'raw final' : '');
        expect(error).not.toHaveBeenCalled();
        expect(sink).not.toHaveBeenCalled();
      } finally {
        await session.cancel();
        vi.useRealTimers();
      }
    });

    it('stops native capture and ASR when interrupting a recording that already failed', async () => {
      let stopAudioCalls = 0;
      const asr = new FakeAsrProvider();
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: '', asr, refiner: null,
        onDraftChanged: vi.fn(), onError: vi.fn(),
        startAudio: async ({ onChunk }) => {
          onChunk({
            pcm16: new Int16Array(160).fill(1000).buffer,
            trace: { capturedAt: 1, convertedAt: 2, chunkIndex: 0, sampleRate: 16000, durationMs: 10 },
          });
          return async () => { stopAudioCalls += 1; };
        },
      });
      await session.start();
      asr.emit({ type: 'disconnected', at: Date.now() });
      expect(await session.stop({ interrupted: true, cloudFlushBudgetMs: 250 })).toBe('raw draft');
      expect(stopAudioCalls).toBe(1);
      expect(asr.stopCalls).toBe(1);
    });

    it('counts a shared recovery once and respects the mobile cap through finalization', async () => {
      vi.useFakeTimers();
      const cloud = Object.assign(new EmptyTranscriptAsrProvider(), { recover: vi.fn(async () => undefined) });
      const session = record(cloud, speech);
      try {
        await session.start();
        for (let i = 0; i < 3; i++) {
          cloud.emit({ type: 'disconnected', at: i });
          await vi.advanceTimersByTimeAsync(0);
        }
        const stop = expect(session.stop({ stableWaitMs: 0 })).rejects.toThrow(mobileVoiceEmptyTranscriptError());
        await vi.advanceTimersByTimeAsync(600);
        await stop;
        expect(cloud.recover).toHaveBeenCalledTimes(3);
        expect(sink.mock.calls[0][0].meta.retryCount).toBe(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps the actual cloud engine and failed recovery count on local fallback', async () => {
      const cloud = Object.assign(new EmptyTranscriptAsrProvider(), {
        activeProviderKind: 'litellm-qwen3-asr-flash-realtime',
        recover: vi.fn(async () => { throw new Error('offline'); }),
      });
      const session = createMobileVoiceControllerSession({
        credential: credential(), initialDraft: '', asr: cloud, onDeviceAsr: new EmptyTranscriptAsrProvider(), requestedAt: Date.now() - 1_200,
        refiner: null, startAudio: speech, onDraftChanged: vi.fn(),
      });
      await session.start();
      cloud.emit({ type: 'disconnected', at: 1 });
      await expect(session.stop({ stableWaitMs: 0 })).rejects.toThrow(mobileVoiceEmptyTranscriptError());
      expect(cloud.recover).toHaveBeenCalledOnce();
      expectOnly('MOBILE_VOICE_RESULT_LOST', 'empty_transcript', 'recognition');
      expect(sink.mock.calls[0][0].meta).toMatchObject({ retryCount: 1, engine: 'qwen', capturedAudioMs: 250 });
    });

    it('reports one recognition start failure by its error code', async () => {
      const asr = new GatedStartAsrProvider();
      asr.failStart(Object.assign(new Error('private words'), { code: 'UNAUTHENTICATED', status: 401 }));
      await expect(record(asr, quiet).start()).rejects.toThrow();
      expectOnly('MOBILE_VOICE_INPUT_FAILED', 'api_unauthenticated_401', 'asr');
    });

    it('reports a microphone that could not open', async () => {
      const session = record(new FakeAsrProvider(), async () => { throw new Error('private words timed out'); });
      await expect(session.start()).rejects.toThrow();
      expectOnly('MOBILE_VOICE_INPUT_FAILED', 'timeout', 'microphone');
    });

    it('reports one capture interruption even when the user stops afterwards', async () => {
      let interrupt: ((error: Error) => void) | undefined;
      const session = record(new FakeAsrProvider(), async (input) => {
        interrupt = input.onError;
        return speech(input);
      });
      await session.start();
      interrupt?.(new Error('Realtime voice input was interrupted by the system.'));
      await expect(session.stop()).rejects.toThrow();
      expectOnly('MOBILE_VOICE_INPUT_FAILED', 'system_interruption', 'microphone');
    });

    it('reports one failure when the microphone also stops after recognition broke', async () => {
      let interrupt: ((error: Error) => void) | undefined;
      const asr = new FakeAsrProvider();
      const session = record(asr, async (input) => {
        interrupt = input.onError;
        return speech(input);
      });
      await session.start();
      asr.emit({ type: 'disconnected', at: Date.now() });
      resetMobileHealthThrottle();
      interrupt?.(new Error('Realtime voice input was interrupted by the system.'));
      await expect(session.stop()).rejects.toThrow();
      expectOnly('MOBILE_VOICE_INPUT_FAILED', 'connection_interrupted', 'recognition');
    });

    it('separates a connection lost after text landed from one that lost everything said', async () => {
      const kept = new FakeAsrProvider();
      const session = record(kept, speech);
      await session.start();
      kept.emit({ type: 'disconnected', at: Date.now() });
      await expect(session.stop()).rejects.toThrow();
      expectOnly('MOBILE_VOICE_INPUT_FAILED', 'connection_interrupted', 'recognition');

      sink.mockClear();
      const lost = new FinalOnlyAsrProvider();
      await record(lost, speech).start();
      lost.emit({ type: 'disconnected', at: Date.now() });
      expectOnly('MOBILE_VOICE_RESULT_LOST', 'connection_interrupted', 'recognition');
    });

    it('reports speech that ended without any text', async () => {
      const session = record(new EmptyTranscriptAsrProvider(), speech);
      await session.start();
      await expect(session.stop({ stableWaitMs: 0 })).rejects.toThrow(mobileVoiceEmptyTranscriptError());
      expectOnly('MOBILE_VOICE_RESULT_LOST', 'empty_transcript', 'recognition');
    });

    it('reports speech captured before recognition failed to connect as lost', async () => {
      const asr = new GatedStartAsrProvider();
      const starting = record(asr, speech).start();
      await Promise.resolve();
      asr.failStart(new Error('private words: socket closed'));
      await expect(starting).rejects.toThrow();
      expectOnly('MOBILE_VOICE_RESULT_LOST', 'connection', 'asr');
    });

    it('stays silent for silence, cancellation and denied permission', async () => {
      const silent = record(new EmptyTranscriptAsrProvider(), quiet);
      await silent.start();
      await silent.stop();

      const cancelledAsr = new FinalOnlyAsrProvider();
      const cancelled = record(cancelledAsr, async (input) => {
        await speech(input);
        return async () => cancelledAsr.emit({ type: 'error', message: 'socket closed', at: Date.now() });
      });
      await cancelled.start();
      await cancelled.cancel();

      const connecting = new GatedStartAsrProvider();
      const abandoned = record(connecting, speech);
      const starting = abandoned.start();
      await Promise.resolve();
      await abandoned.cancel();
      connecting.failStart(new Error('socket closed'));
      await starting;

      const denied = record(new FakeAsrProvider(), async () => { throw new Error('Microphone permission denied'); });
      await expect(denied.start()).rejects.toThrow();
      expect(sink).not.toHaveBeenCalled();
    });
  });
});
