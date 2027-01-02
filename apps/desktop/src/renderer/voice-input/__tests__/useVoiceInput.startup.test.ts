// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { Schema } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PcmChunk } from '../WebMicAudioEngine';
import type { VoiceInputRendererEvent } from '@cindy/voice-input-core';

const mocks = vi.hoisted(() => ({
  translate: (key: string) => key,
  settings: {
    language: 'auto',
    refinementEnabled: false,
    refinementInstructions: '',
    dictionaryEntries: [],
    muteSystemAudio: true,
    fastActivationEnabled: false,
  },
  startEngine: vi.fn<() => Promise<void>>(),
  stopEngine: vi.fn(),
  drainEngine: vi.fn(),
  engines: [] as Array<{
    emit: (chunk: PcmChunk) => void;
    keepAlive: boolean;
    options: {
      keepAlive: boolean;
      onStateChange?: (event: string, details?: Record<string, unknown>) => void;
      onInterrupted?: (message: string) => void;
    };
  }>,
  prepareMicrophone: vi.fn(),
  releasePreparation: vi.fn(),
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  prewarmAudio: vi.fn().mockResolvedValue(undefined),
  promptExpired: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.translate }) }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: mocks.logDebug, info: mocks.logInfo, warn: mocks.logWarn }),
}));
vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn(), error: vi.fn() } }));
vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  useCodexSessionExpiredPrompt: () => mocks.promptExpired,
  isCodexSessionExpiredError: () => false,
}));
vi.mock('@/hooks/useVoiceInputSettings', () => ({
  useVoiceInputSettings: () => ({ settings: mocks.settings }),
  adviseAndRecordVoiceInputDictionaryLearning: vi.fn(),
}));
vi.mock('@/hooks/useVoiceInputHistory', () => ({
  getVoiceInputHistoryForRefinement: () => [],
  recordVoiceInputHistory: () => null,
  updateVoiceInputHistoryEntry: vi.fn(),
}));
vi.mock('@/hooks/useVoiceInputUsageStats', () => ({
  recordVoiceInputUsage: vi.fn(),
  recordVoiceInputRefinementUsage: vi.fn(),
}));
vi.mock('../workletUrl', () => ({ getVoiceInputWorkletUrl: () => '' }));
vi.mock('../audioContextPool', () => ({
  prewarmVoiceInputAudio: mocks.prewarmAudio,
}));
vi.mock('../WebMicAudioEngine', () => ({
  WebMicAudioEngine: class {
    emit = (_chunk: PcmChunk) => {};
    constructor(readonly options: { keepAlive: boolean }) {
      mocks.engines.push(this);
    }
    get keepAlive() {
      return this.options.keepAlive;
    }
    onPcm16k(callback: (chunk: PcmChunk) => void) {
      this.emit = callback;
    }
    start() {
      return mocks.startEngine();
    }
    async stop() {
      mocks.stopEngine();
    }
    async drainBufferedAudio() {
      await mocks.drainEngine(this.emit);
    }
  },
  currentPowerReleaseGeneration: () => 0,
  isMicrophonePermissionDeniedError: (e: Error) => e.name === 'NotAllowedError',
  isPowerReleaseCancellation: () => false,
  isSelectedMicrophoneUnavailableError: () => false,
  isMicrophoneDeviceUnavailableError: () => false,
  powerReleaseCancellation: () => new Error('cancelled'),
  disposeKeepAliveVoiceInputMicrophone: vi.fn().mockResolvedValue(undefined),
  prewarmVoiceInputBenchmarkFixture: vi.fn().mockResolvedValue(undefined),
  prewarmVoiceInputMicrophoneWithAutomaticFallback: vi.fn().mockResolvedValue(undefined),
  prepareVoiceInputMicrophone: mocks.prepareMicrophone,
}));

import { useVoiceInput } from '../useVoiceInput';
import { START_CUE_CAPTURE_WAIT_MS } from '../startCue';
import {
  createComposerLongPressVoiceGesture,
  COMPOSER_LONG_PRESS_VOICE_INPUT_MS,
} from '../composerLongPressGesture';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function chunk(index: number, amplitude = 512): PcmChunk {
  return {
    pcm16k: Int16Array.from({ length: 640 }, (_, i) => (i % 2 ? amplitude : -amplitude)).buffer,
    trace: {
      capturedAt: index * 40,
      convertedAt: index * 40,
      chunkIndex: index,
      sampleRate: 16000,
      durationMs: 40,
    },
  };
}

function mount(options: { shouldApplyToEditor?: () => boolean } = {}) {
  const connection = deferred<{ ok: true; runId: string }>();
  const mute = deferred<{ ok: true }>();
  const permissionRequired = vi.fn();
  const api = {
    onEvent: vi.fn((_listener: (event: VoiceInputRendererEvent) => void) => vi.fn()),
    start: vi.fn(() => connection.promise),
    stop: vi.fn().mockResolvedValue({ ok: true }),
    cancel: vi.fn().mockResolvedValue({ ok: true }),
    prewarm: vi.fn().mockResolvedValue(undefined),
    muteSystemAudio: vi.fn(() => mute.promise),
    restoreSystemAudio: vi.fn().mockResolvedValue({ ok: true }),
    appendAudio: vi.fn(),
    drainAudioQueue: vi.fn().mockResolvedValue({ ok: true }),
    setDictationCapture: vi.fn<(payload: { captureId: string; active: boolean }) => Promise<void>>()
      .mockResolvedValue(undefined),
    setRendererMicrophonePermissionVerified: vi.fn().mockResolvedValue({ ok: true }),
    getMicrophonePermissionCached: vi.fn(() => ({ ok: false, status: 'unknown' })),
    getSystemPermissionsCached: vi.fn(() => ({ accessibility: { ok: true } })),
    getReadinessCached: vi.fn(() => ({ ok: true })),
    getReadiness: vi.fn().mockResolvedValue({ ok: true }),
  };
  vi.stubGlobal('electronAPI', { platform: 'darwin', voiceInput: api });
  const schema = new Schema({
    nodes: { doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {} },
  });
  let state = EditorState.create({ doc: schema.node('doc', null, [schema.node('paragraph')]) });
  const editor = {
    get state() { return state; },
    view: {
      get state() { return state; },
      dispatch: (transaction: Transaction) => { state = state.apply(transaction); },
    },
    isDestroyed: false,
    isEditable: true,
    commands: { focus: vi.fn() },
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as Editor;
  const hook = renderHook(() =>
    useVoiceInput(editor, false, undefined, { onMicrophonePermissionRequired: permissionRequired, ...options }),
  );
  return { ...hook, api, connection, mute, permissionRequired, editorText: () => state.doc.textContent };
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.settings.refinementEnabled = false;
  mocks.engines.length = 0;
  mocks.startEngine.mockReset().mockResolvedValue(undefined);
  mocks.stopEngine.mockReset();
  mocks.drainEngine.mockReset();
  mocks.promptExpired.mockReset();
  mocks.prewarmAudio.mockReset().mockResolvedValue(undefined);
  mocks.releasePreparation.mockReset();
  mocks.prepareMicrophone.mockReset().mockReturnValue(mocks.releasePreparation);
  mocks.logDebug.mockClear();
  mocks.logInfo.mockClear();
  mocks.logWarn.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('local voice capture independent of startup checks and cloud', () => {
  it('rejects Send when ASR fails in the post-start audio barrier', async () => {
    const h = mount();
    await act(async () => { h.mute.resolve({ ok: true }); h.result.current.start(); });
    act(() => mocks.engines[0].emit(chunk(0)));
    expect(h.api.start).toHaveBeenCalledOnce();
    const barrier = deferred<void>();
    h.api.drainAudioQueue.mockResolvedValueOnce({ ok: true }).mockImplementationOnce(async () => {
      await barrier.promise;
      return { ok: true };
    });
    const send = vi.fn(); const failed = vi.fn();
    let stopping!: Promise<void>;
    await act(async () => { stopping = h.result.current.stop({ waitForRefinement: true }).then(send, failed); });
    expect(h.api.drainAudioQueue).toHaveBeenCalledTimes(1);
    await act(async () => { h.connection.resolve({ ok: true, runId: 'post-start-error' }); });
    expect(h.api.drainAudioQueue).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      h.api.onEvent.mock.calls.at(-1)![0]({ type: 'error', runId: 'post-start-error', message: 'ASR failed after startup' });
      barrier.resolve();
      await stopping;
    });
    expect(h.result.current.state).toBe('error');
    expect(send).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledWith(new Error('ASR failed after startup'));
    expect(h.api.stop).not.toHaveBeenCalled();
  });

  it('rejects Send when readiness fails while stop waits for the pending start', async () => {
    const h = mount();
    const readiness = deferred<{ ok: false; error: string }>();
    h.api.getReadinessCached.mockReturnValue({ ok: false });
    h.api.getReadiness.mockReturnValue(readiness.promise);
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.result.current.start();
    });
    act(() => mocks.engines[0].emit(chunk(0)));
    expect(h.api.getReadiness).toHaveBeenCalledOnce();
    expect(h.api.start).not.toHaveBeenCalled();
    const send = vi.fn(); const failed = vi.fn();
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = h.result.current.stop({ waitForRefinement: true }).then(send, failed);
    });
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      readiness.resolve({ ok: false, error: 'readiness failed while sending' });
      await stopping;
    });
    expect(h.result.current.state).toBe('error');
    expect(send).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledWith(new Error('readiness failed while sending'));
    expect(h.api.start).not.toHaveBeenCalled();
    expect(h.api.stop).not.toHaveBeenCalled();
  });

  it.each(['worklet', 'audio queue'] as const)('rejects Send when ASR errors during %s drain', async barrier => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'error-during-drain' });
      h.result.current.start();
    });
    act(() => mocks.engines[0].emit(chunk(0)));
    const drain = deferred<void>();
    if (barrier === 'worklet') mocks.drainEngine.mockReturnValueOnce(drain.promise);
    else h.api.drainAudioQueue.mockImplementationOnce(async () => {
      await drain.promise;
      return { ok: true };
    });
    const send = vi.fn();
    const failed = vi.fn();
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = h.result.current.stop({ waitForRefinement: true }).then(send, failed);
    });
    expect(send).not.toHaveBeenCalled();
    expect(h.api.stop).not.toHaveBeenCalled();
    const receive = h.api.onEvent.mock.calls.at(-1)![0];
    await act(async () => {
      receive({ type: 'state', runId: 'error-during-drain', state: 'error' });
      receive({ type: 'error', runId: 'error-during-drain', message: 'ASR failed during drain' });
      drain.resolve();
      await stopping;
    });
    expect(h.result.current.state).toBe('error');
    expect(send).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledWith(new Error('ASR failed during drain'));
    expect(h.api.stop).not.toHaveBeenCalled();
  });

  it('keeps the send continuation waiting for refinement after the stop IPC', async () => {
    mocks.settings.refinementEnabled = true;
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'refining-stop' });
      h.result.current.start();
    });
    act(() => mocks.engines[0].emit(chunk(0)));
    expect(h.api.start).toHaveBeenCalledWith(expect.objectContaining({ refinementEnabled: true }));
    expect(h.result.current.state).toBe('listening');
    const receive = h.api.onEvent.mock.calls.at(-1)![0];
    h.api.stop.mockImplementation(async () => {
      receive({ type: 'state', runId: 'refining-stop', state: 'refining' });
      return { ok: true };
    });
    const send = vi.fn();
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = h.result.current.stop({ waitForRefinement: true }).then(send);
    });
    expect(h.api.stop).toHaveBeenCalledOnce();
    expect(h.result.current.state).toBe('refining');
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      receive({ type: 'state', runId: 'refining-stop', state: 'done' });
      await stopping;
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([false, true])('rejects stop-and-send after the current run errors (IPC ok: %s)', async ok => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'error-during-stop' });
      h.result.current.start();
    });
    act(() => mocks.engines[0].emit(chunk(0)));
    const receive = h.api.onEvent.mock.calls.at(-1)![0];
    h.api.stop.mockImplementation(async () => {
      receive({ type: 'state', runId: 'error-during-stop', state: 'error' });
      receive({ type: 'error', runId: 'error-during-stop', message: 'ASR stop failed' });
      return ok ? { ok: true } : { ok: false, error: 'ASR stop failed' };
    });
    const send = vi.fn();
    const failed = vi.fn();
    await act(async () => {
      await h.result.current.stop({ waitForRefinement: true }).then(send, failed);
    });
    expect(h.api.stop).toHaveBeenCalledOnce();
    expect(h.result.current.state).toBe('error');
    expect(send).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledWith(expect.any(Error));
  });

  it('ignores a failed stop reply after cancellation invalidates that generation', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'cancelled-stop' });
      h.result.current.start();
    });
    act(() => mocks.engines[0].emit(chunk(0)));
    const reply = deferred<{ ok: false; error: string }>();
    h.api.stop.mockReturnValue(reply.promise);
    const failed = vi.fn();
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = h.result.current.stop({ waitForRefinement: true }).catch(failed);
    });
    expect(h.api.stop).toHaveBeenCalledOnce();
    await act(async () => { await h.result.current.cancel(); });
    await act(async () => {
      reply.resolve({ ok: false, error: 'stale stop failure' });
      await stopping;
    });
    expect(failed).not.toHaveBeenCalled();
    expect(h.result.current.state).toBe('done');
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'cancelled-stop' });
  });

  it('finishes local cancellation and allows another recording when cancel IPC rejects', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'cancel-error' });
      h.result.current.start();
    });
    const receive = h.api.onEvent.mock.calls.at(-1)![0];
    h.api.cancel.mockRejectedValueOnce(new Error('ASR stop failed'));
    const failed = vi.fn();
    await act(async () => { await h.result.current.cancel().catch(failed); });
    act(() => receive({ type: 'state', runId: 'cancel-error', state: 'done' }));
    expect(failed).not.toHaveBeenCalled();
    expect(h.result.current.state).toBe('done');
    expect(h.result.current.isBusy).toBe(false);
    h.api.start.mockResolvedValueOnce({ ok: true, runId: 'next-recording' });
    await act(async () => { expect(h.result.current.start()).toBe(true); });
    expect(h.api.start).toHaveBeenCalledTimes(2);
    expect(h.result.current.state).toBe('listening');
    await act(async () => { await h.result.current.cancel(); });
  });

  it('cleans a failed rich-editor run without turning its error into a successful completion', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'failed-editor' });
      h.result.current.start();
    });
    const receive = h.api.onEvent.mock.calls.at(-1)![0];
    await act(async () => {
      receive({ type: 'state', runId: 'failed-editor', state: 'error' });
      receive({ type: 'error', runId: 'failed-editor', message: 'connection lost' });
    });
    expect(h.api.cancel).toHaveBeenCalledExactlyOnceWith({ runId: 'failed-editor' });
    act(() => receive({ type: 'state', runId: 'failed-editor', state: 'done' }));
    expect(h.result.current.state).toBe('error');
    expect(mocks.stopEngine).toHaveBeenCalled();
    h.unmount();
    expect(h.api.cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps an authorized microphone closed through a short composer click', async () => {
    const h = mount();
    h.api.getMicrophonePermissionCached.mockReturnValue({ ok: true, status: 'granted' });
    h.api.prewarm.mockClear();
    const gesture = createComposerLongPressVoiceGesture({
      getState: () => h.result.current.state,
      prepare: () => h.result.current.prepare(),
      start: () => h.result.current.start(),
      stop: () => h.result.current.stop(),
    });
    gesture.press({ x: 0, y: 0 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(COMPOSER_LONG_PRESS_VOICE_INPUT_MS - 1);
    });
    gesture.release();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(COMPOSER_LONG_PRESS_VOICE_INPUT_MS);
    });
    expect(h.api.prewarm).not.toHaveBeenCalled();
    expect(mocks.prepareMicrophone).not.toHaveBeenCalled();
    expect(mocks.startEngine).not.toHaveBeenCalled();
    expect(h.api.muteSystemAudio).not.toHaveBeenCalled();
    expect(h.result.current.state).toBe('idle');
    expect(h.api.start).not.toHaveBeenCalled();
    expect(mocks.engines).toHaveLength(0);
    gesture.dispose();
  });

  it('opens the microphone only after the composer hold threshold', async () => {
    const h = mount();
    h.api.getMicrophonePermissionCached.mockReturnValue({ ok: true, status: 'granted' });
    h.api.prewarm.mockClear();
    const gesture = createComposerLongPressVoiceGesture({
      getState: () => h.result.current.state,
      prepare: () => h.result.current.prepare(),
      start: () => h.result.current.start(),
      stop: () => h.result.current.stop(),
    });
    gesture.press({ x: 0, y: 0 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(COMPOSER_LONG_PRESS_VOICE_INPUT_MS - 1);
    });
    expect(h.api.prewarm).not.toHaveBeenCalled();
    expect(mocks.prepareMicrophone).not.toHaveBeenCalled();
    expect(mocks.startEngine).not.toHaveBeenCalled();
    expect(h.api.start).not.toHaveBeenCalled();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'held-composer' });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(h.api.prewarm).toHaveBeenCalledOnce();
    expect(mocks.startEngine).toHaveBeenCalledOnce();
    expect(mocks.engines[0].keepAlive).toBe(false);
    expect(h.result.current.state).toBe('listening');
    await act(async () => {
      gesture.release();
    });
    expect(mocks.stopEngine).toHaveBeenCalled();
    expect(h.result.current.state).toBe('done');
    gesture.dispose();
  });

  it('ends before the microphone produces its first frame and closes the late microphone', async () => {
    const h = mount();
    const device = deferred<void>();
    mocks.startEngine.mockReturnValue(device.promise);
    const endCue = vi.fn();
    let starting!: boolean;
    await act(async () => {
      starting = h.result.current.start();
    });
    await act(async () => {
      h.mute.resolve({ ok: true });
      await h.result.current.stop({ onReadyForEndCue: endCue });
    });
    expect(h.result.current.state).toBe('done');
    expect(endCue).toHaveBeenCalledOnce();
    expect(h.api.stop).not.toHaveBeenCalled();
    await act(async () => {
      device.resolve();
      h.connection.resolve({ ok: true, runId: 'late-mic' });
      await starting;
    });
    expect(mocks.stopEngine).toHaveBeenCalledTimes(2);
    expect(h.result.current.state).toBe('done');
  });

  it('keeps cloud-recognized text even when local PCM is below the silence threshold', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'quiet-text' });
      await h.result.current.start();
      mocks.engines[0].emit(chunk(0, 1));
    });
    act(() =>
      h.api.onEvent.mock.calls.at(-1)![0]({
        type: 'draft',
        runId: 'quiet-text',
        text: '很轻的一句话',
        source: 'partial',
        segment: {
          id: 'segment',
          source: 'mic',
          status: 'draft',
          text: '很轻的一句话',
          updatedAt: 0,
        },
      }),
    );
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = h.result.current.stop();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
      await stopping;
    });
    expect(h.api.stop).toHaveBeenCalledOnce();
    expect(h.api.cancel).not.toHaveBeenCalled();
  });

  it('finishes silent capture without waiting for a pending cloud connection, and cancels a late run', async () => {
    const h = mount();
    const endCue = vi.fn();
    let starting!: boolean;
    await act(async () => {
      starting = h.result.current.start();
    });
    act(() => mocks.engines[0].emit(chunk(0, 0)));
    await act(async () => {
      h.mute.resolve({ ok: true });
      await h.result.current.stop({ onReadyForEndCue: endCue, waitForRefinement: true });
    });
    expect(h.result.current.state).toBe('done');
    expect(h.api.stop).not.toHaveBeenCalled();
    expect(h.api.appendAudio).not.toHaveBeenCalled();
    expect(h.api.restoreSystemAudio).toHaveBeenCalled();
    expect(endCue).toHaveBeenCalledOnce();
    await act(async () => {
      h.connection.resolve({ ok: true, runId: 'late-silent' });
      await starting;
    });
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'late-silent' });
    expect(h.result.current.state).toBe('done');
  });

  it('skips ASR finalization for connected silence and resets detection for the next recording', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'run' });
      await h.result.current.start();
      mocks.engines[0].emit(chunk(0));
      await h.result.current.cancel();
      await h.result.current.start();
      mocks.engines[1].emit(chunk(0, 12));
      await h.result.current.stop();
    });
    expect(h.api.stop).not.toHaveBeenCalled();
    expect(h.api.cancel).toHaveBeenLastCalledWith({ runId: 'run' });
    expect(h.result.current.state).toBe('done');
  });

  it('prompts to check the microphone after nine seconds of sent silence stops without recognition', async () => {
    const h = mount();
    const endCue = vi.fn();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'long-silence' });
      await h.result.current.start();
      for (let i = 0; i < 225; i += 1) mocks.engines[0].emit(chunk(i, 0));
    });
    await act(async () => {
      await h.result.current.stop({ onReadyForEndCue: endCue });
    });
    expect(h.result.current.state).toBe('done');
    expect(h.result.current.lastError).toBe('voiceInputOverlay.noSoundDetectedCheckMicrophone');
    expect(h.api.stop).not.toHaveBeenCalled();
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'long-silence' });
    expect(h.api.restoreSystemAudio).toHaveBeenCalled();
    expect(endCue).toHaveBeenCalledOnce();
    expect(mocks.logWarn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        stage: 'stop',
        reason: 'long_silent_recording',
        silentAudioMs: 9000,
        promptShown: true,
      }),
    );
  });

  it('does not prompt to check the microphone after a short silent press', async () => {
    const h = mount();
    const endCue = vi.fn();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'short-silence' });
      await h.result.current.start();
      for (let i = 0; i < 25; i += 1) mocks.engines[0].emit(chunk(i, 0));
    });
    await act(async () => {
      await h.result.current.stop({ onReadyForEndCue: endCue });
    });
    expect(h.result.current.state).toBe('done');
    expect(h.result.current.lastError).toBeNull();
    expect(h.api.stop).not.toHaveBeenCalled();
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'short-silence' });
    expect(endCue).toHaveBeenCalledOnce();
    expect(mocks.logInfo).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        stage: 'stop',
        reason: 'silent_recording',
        silentAudioMs: 1000,
        promptShown: false,
      }),
    );
  });

  it('does not prompt to check the microphone when stopped before any frame arrives', async () => {
    const h = mount();
    const endCue = vi.fn();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'no-frames' });
      await h.result.current.start();
    });
    await act(async () => {
      await h.result.current.stop({ onReadyForEndCue: endCue });
    });
    expect(h.result.current.state).toBe('done');
    expect(h.result.current.lastError).toBeNull();
    expect(h.api.stop).not.toHaveBeenCalled();
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'no-frames' });
    expect(endCue).toHaveBeenCalledOnce();
  });

  it('does not prompt to check the microphone on an explicit cancel after long silence', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'cancelled-silence' });
      await h.result.current.start();
      for (let i = 0; i < 225; i += 1) mocks.engines[0].emit(chunk(i, 0));
    });
    await act(async () => {
      await h.result.current.cancel();
    });
    expect(h.result.current.state).toBe('done');
    expect(h.result.current.lastError).toBeNull();
    expect(h.api.stop).not.toHaveBeenCalled();
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'cancelled-silence' });
  });

  it('does not prompt to check the microphone when sound arrived after long silence', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'late-sound' });
      await h.result.current.start();
      for (let i = 0; i < 224; i += 1) mocks.engines[0].emit(chunk(i, 0));
      mocks.engines[0].emit(chunk(224, 512));
    });
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = h.result.current.stop();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
      await stopping;
    });
    expect(h.api.stop).toHaveBeenCalledOnce();
    expect(h.api.cancel).not.toHaveBeenCalled();
    expect(h.result.current.lastError).toBeNull();
  });

  it('does not prompt to check the microphone when recognition text arrived after long silence', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'late-text' });
      await h.result.current.start();
      for (let i = 0; i < 225; i += 1) mocks.engines[0].emit(chunk(i, 0));
    });
    act(() =>
      h.api.onEvent.mock.calls.at(-1)![0]({
        type: 'draft',
        runId: 'late-text',
        text: '你好',
        source: 'partial',
        segment: {
          id: 'segment',
          source: 'mic',
          status: 'draft',
          text: '你好',
          updatedAt: 0,
        },
      }),
    );
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = h.result.current.stop();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
      await stopping;
    });
    expect(h.api.stop).toHaveBeenCalledOnce();
    expect(h.api.cancel).not.toHaveBeenCalled();
    expect(h.result.current.lastError).toBeNull();
  });

  it('preserves quiet sound present only in the final drained sub-chunk', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'tail' });
      await h.result.current.start();
      mocks.engines[0].emit(chunk(0, 0));
    });
    mocks.drainEngine.mockImplementationOnce((emit: (frame: PcmChunk) => void) =>
      emit(chunk(1, 40)),
    );
    let stopping!: Promise<void>;
    await act(async () => {
      stopping = h.result.current.stop();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
      await stopping;
    });
    expect(h.api.stop).toHaveBeenCalledOnce();
    expect(h.api.cancel).not.toHaveBeenCalled();
    expect(h.api.appendAudio).toHaveBeenLastCalledWith(chunk(1, 40));
  });

  it('retains all 8 seconds while both cloud and system mute are pending; signals ready and plays the cue only after PCM', async () => {
    const h = mount();
    const cue = vi.fn();
    let starting!: boolean;
    await act(async () => {
      starting = h.result.current.start({ onStartFeedback: cue });
    });
    expect(mocks.startEngine).toHaveBeenCalledTimes(1);
    expect(cue).not.toHaveBeenCalled();
    expect(h.result.current.isCaptureReady).toBe(false);
    const frames = Array.from({ length: 200 }, (_, i) => chunk(i));
    await act(async () => {
      for (const frame of frames) mocks.engines[0].emit(frame);
    });
    expect(cue).toHaveBeenCalledTimes(1);
    expect(h.result.current.isCaptureReady).toBe(true);
    expect(h.api.appendAudio).not.toHaveBeenCalled();
    await act(async () => {
      h.connection.resolve({ ok: true, runId: 'run' });
      await starting;
    });
    expect(h.api.appendAudio.mock.calls.map(([frame]) => frame.pcm16k)).toEqual(frames.map((frame) => frame.pcm16k));
    expect(h.api.appendAudio.mock.calls.map(([frame]) => frame.trace.chunkIndex)).toEqual(frames.map((frame) => frame.trace.chunkIndex));
    act(() => mocks.engines[0].emit(chunk(200)));
    expect(h.api.appendAudio).toHaveBeenLastCalledWith({
      pcm16k: chunk(200).pcm16k,
      trace: expect.objectContaining(chunk(200).trace),
    });
    h.mute.resolve({ ok: true });
  });

  it('cancels before a late wake pause acknowledgement without opening the microphone', async () => {
    const h = mount();
    const pause = deferred<void>();
    const preflight = deferred<boolean>();
    h.api.setDictationCapture.mockReturnValueOnce(pause.promise);
    await act(async () => { h.result.current.start({ beforeStart: () => preflight.promise }); });
    const [{ captureId }] = h.api.setDictationCapture.mock.calls[0];
    expect(h.api.setDictationCapture).toHaveBeenCalledExactlyOnceWith({ captureId, active: true });
    expect(mocks.startEngine).not.toHaveBeenCalled();
    await act(async () => {
      h.mute.resolve({ ok: true });
      await h.result.current.cancel();
      pause.resolve();
      preflight.resolve(true);
    });
    expect(h.api.setDictationCapture).toHaveBeenCalledTimes(2);
    expect(h.api.setDictationCapture).toHaveBeenLastCalledWith({ captureId, active: false });
    expect(mocks.startEngine).not.toHaveBeenCalled();
    expect(h.api.start).not.toHaveBeenCalled();
  });

  it('stops capture and releases its pause even when draining fails', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.result.current.start();
      h.connection.resolve({ ok: true, runId: 'drain-error' });
    });
    const [{ captureId }] = h.api.setDictationCapture.mock.calls[0];
    mocks.drainEngine.mockRejectedValueOnce(new Error('drain failed'));
    await act(async () => { await expect(h.result.current.stop()).rejects.toThrow('drain failed'); });
    expect(mocks.stopEngine).toHaveBeenCalledOnce();
    expect(h.api.setDictationCapture).toHaveBeenLastCalledWith({ captureId, active: false });
    await act(async () => { await h.result.current.cancel(); });
    expect(h.api.setDictationCapture).toHaveBeenCalledTimes(2);
  });

  it('starts local capture before a slow preflight, and stops it if preflight declines', async () => {
    const h = mount();
    const preflight = deferred<boolean>();
    let starting!: boolean;
    await act(async () => {
      starting = h.result.current.start({ beforeStart: () => preflight.promise });
    });
    expect(mocks.startEngine).toHaveBeenCalledTimes(1);
    expect(h.api.start).not.toHaveBeenCalled();
    expect(h.api.muteSystemAudio).not.toHaveBeenCalled();
    await act(async () => {
      h.mute.resolve({ ok: true });
      preflight.resolve(false);
      await starting;
    });
    expect(mocks.stopEngine).toHaveBeenCalled();
    expect(h.result.current.isBusy).toBe(false);
    expect(h.api.start).not.toHaveBeenCalled();
  });

  it('holds feedback and mute for the microphone, but only up to the cap when it is slow', async () => {
    const h = mount();
    const device = deferred<void>();
    mocks.startEngine.mockReturnValue(device.promise);
    const cue = vi.fn();
    let starting!: boolean;
    await act(async () => {
      starting = h.result.current.start({ onStartFeedback: cue });
    });
    expect(mocks.startEngine).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(START_CUE_CAPTURE_WAIT_MS - 1);
    });
    expect(cue).not.toHaveBeenCalled();
    expect(h.api.muteSystemAudio).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(cue).toHaveBeenCalledTimes(1);
    expect(h.api.muteSystemAudio).toHaveBeenCalledTimes(1);
    expect(h.result.current.isCaptureReady).toBe(false);
    await act(async () => {
      device.resolve();
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'slow-microphone' });
      await starting;
      mocks.engines[0].emit(chunk(0));
    });
    expect(h.api.appendAudio).toHaveBeenCalledExactlyOnceWith({
      pcm16k: chunk(0).pcm16k,
      trace: expect.objectContaining({
        ...chunk(0).trace,
        startCueEchoWindow: true,
      }),
    });
    expect(cue).toHaveBeenCalledTimes(1);
  });

  it('retains PCM during the start cue and mutes only after playback finishes', async () => {
    const h = mount();
    const cue = deferred<void>();
    let starting!: boolean;
    await act(async () => {
      starting = h.result.current.start({ onStartFeedback: () => cue.promise });
    });
    await act(async () => {
      mocks.engines[0].emit(chunk(0));
    });
    expect(h.api.muteSystemAudio).not.toHaveBeenCalled();
    await act(async () => {
      mocks.engines[0].emit(chunk(1));
      cue.resolve();
    });
    expect(h.api.muteSystemAudio).toHaveBeenCalledOnce();
    await act(async () => {
      h.connection.resolve({ ok: true, runId: 'run' });
      h.mute.resolve({ ok: true });
      await starting;
    });
    expect(h.api.appendAudio.mock.calls.map(([frame]) => ({
      pcm16k: frame.pcm16k,
      chunkIndex: frame.trace.chunkIndex,
    }))).toEqual([
      { pcm16k: chunk(0).pcm16k, chunkIndex: 0 },
      { pcm16k: chunk(1).pcm16k, chunkIndex: 1 },
    ]);
    expect(h.api.appendAudio.mock.calls[1][0].trace.startCueEchoWindow).toBe(true);
  });

  it('closes a late microphone after cancellation, never plays the start cue and restores audio without waiting for the cap', async () => {
    const h = mount();
    const device = deferred<void>();
    mocks.startEngine.mockReturnValue(device.promise);
    const cue = vi.fn();
    let starting!: boolean;
    await act(async () => {
      starting = h.result.current.start({ onStartFeedback: cue });
    });
    await act(async () => {
      h.mute.resolve({ ok: true });
      await h.result.current.cancel();
    });
    await act(async () => {
      device.resolve();
      h.connection.resolve({ ok: true, runId: 'cancelled-run' });
      await starting;
      mocks.engines[0].emit(chunk(0));
    });
    expect(mocks.stopEngine).toHaveBeenCalledTimes(2);
    expect(cue).not.toHaveBeenCalled();
    expect(h.api.restoreSystemAudio).toHaveBeenCalledOnce();
    expect(h.api.appendAudio).not.toHaveBeenCalled();
    expect(h.result.current.isBusy).toBe(false);
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'cancelled-run' });
  });

  it('uses the capture permission failure for recovery without a second microphone open', async () => {
    const h = mount();
    mocks.startEngine.mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));
    await act(async () => {
      h.mute.resolve({ ok: true });
      await h.result.current.start();
    });
    expect(mocks.startEngine).toHaveBeenCalledTimes(1);
    expect(h.permissionRequired).toHaveBeenCalled();
    expect(h.api.setRendererMicrophonePermissionVerified).toHaveBeenCalledWith(false);
    expect(h.result.current.isCaptureReady).toBe(false);
    h.connection.resolve({ ok: true, runId: 'failed-capture' });
  });

  it('preserves buffered opening audio when Stop is pressed before cloud connects', async () => {
    const h = mount();
    let starting!: boolean;
    await act(async () => {
      starting = h.result.current.start();
    });
    const frames = Array.from({ length: 25 }, (_, i) => chunk(i));
    act(() => {
      for (const frame of frames) mocks.engines[0].emit(frame);
    });
    let stopping!: Promise<void>;
    await act(async () => {
      h.mute.resolve({ ok: true });
      stopping = h.result.current.stop();
    });
    expect(h.result.current.isCaptureReady).toBe(false);
    expect(h.api.stop).not.toHaveBeenCalled();
    await act(async () => {
      h.connection.resolve({ ok: true, runId: 'stopped-before-connect' });
      await starting;
      await vi.advanceTimersByTimeAsync(1100);
      await stopping;
    });
    expect(h.api.appendAudio.mock.calls.map(([frame]) => frame)).toEqual(frames);
    expect(h.api.stop).toHaveBeenCalledTimes(1);
    expect(h.api.appendAudio.mock.invocationCallOrder.at(-1)).toBeLessThan(
      h.api.stop.mock.invocationCallOrder[0],
    );
    expect(h.result.current.isBusy).toBe(false);
  });

  it('ignores the old connection after cancel and immediate restart', async () => {
    const h = mount();
    let oldStart!: boolean;
    await act(async () => {
      oldStart = h.result.current.start();
    });
    await act(async () => {
      h.mute.resolve({ ok: true });
      await h.result.current.cancel();
    });
    const nextConnection = deferred<{ ok: true; runId: string }>();
    h.api.start.mockReturnValue(nextConnection.promise);
    let nextStart!: boolean;
    await act(async () => {
      nextStart = h.result.current.start();
    });
    const stopCount = mocks.stopEngine.mock.calls.length;
    await act(async () => {
      h.connection.resolve({ ok: true, runId: 'old' });
      await oldStart;
      mocks.engines[1].emit(chunk(0));
    });
    expect(mocks.stopEngine).toHaveBeenCalledTimes(stopCount);
    expect(h.result.current.isCaptureReady).toBe(true);
    await act(async () => {
      nextConnection.resolve({ ok: true, runId: 'new' });
      await nextStart;
    });
    expect(h.api.appendAudio).toHaveBeenCalledExactlyOnceWith(chunk(0));
  });

  it('ignores a cancelled run finishing while the next microphone is already open', async () => {
    const h = mount();
    await act(async () => { h.result.current.start(); });
    await act(async () => {
      h.mute.resolve({ ok: true });
      await h.result.current.stop();
    });
    const nextConnection = deferred<{ ok: true; runId: string }>();
    h.api.start.mockReturnValue(nextConnection.promise);
    await act(async () => { h.result.current.start(); });
    const stopCount = mocks.stopEngine.mock.calls.length;
    await act(async () => {
      h.connection.resolve({ ok: true, runId: 'old' });
    });
    act(() => {
      h.api.onEvent.mock.calls.at(-1)![0]({ type: 'state', runId: 'old', state: 'done' });
    });
    expect(h.result.current.state).toBe('listening');
    expect(mocks.stopEngine).toHaveBeenCalledTimes(stopCount);
    await act(async () => { nextConnection.resolve({ ok: true, runId: 'new' }); });
    expect(h.result.current.state).toBe('listening');
    await act(async () => { await h.result.current.stop(); });
    expect(mocks.stopEngine).toHaveBeenCalledTimes(stopCount + 1);
    expect(h.result.current.state).toBe('done');
  });

  it('delivers an early auth event only after the matching start owns the run', async () => {
    const h = mount();
    await act(async () => { h.result.current.start(); });
    act(() => {
      h.api.onEvent.mock.calls.at(-1)![0]({
        type: 'auth-required', runId: 'current', provider: 'codex', reason: 'expired',
      });
    });
    expect(mocks.promptExpired).not.toHaveBeenCalled();
    await act(async () => { h.connection.resolve({ ok: true, runId: 'current' }); });
    expect(mocks.promptExpired).toHaveBeenCalledExactlyOnceWith('expired');
    await act(async () => {
      h.mute.resolve({ ok: true });
      await h.result.current.cancel();
    });
  });

  it('cleans up local capture when readiness IPC rejects', async () => {
    const h = mount();
    h.api.getReadinessCached.mockReturnValue({ ok: false });
    h.api.getReadiness.mockRejectedValue(new Error('IPC unavailable'));
    await act(async () => {
      h.mute.resolve({ ok: true });
      await h.result.current.start();
    });
    expect(mocks.stopEngine).toHaveBeenCalled();
    expect(h.result.current.isCaptureReady).toBe(false);
    expect(h.result.current.isBusy).toBe(false);
    expect(h.api.start).not.toHaveBeenCalled();
  });

  it('defers shared AudioContext prewarm on mount until voice input is prepared for both editor and textTarget', () => {
    const h = mount();
    expect(h.api.prewarm).toHaveBeenCalledOnce();
    expect(mocks.prewarmAudio).not.toHaveBeenCalled();

    h.result.current.prepare();
    expect(mocks.prewarmAudio).toHaveBeenCalledOnce();

    mocks.prewarmAudio.mockClear();
    h.api.prewarm.mockClear();
    const fieldHook = renderHook(() =>
      useVoiceInput(null, false, undefined, {
        textTarget: {
          getText: () => '',
          getSelection: () => ({ from: 0, to: 0 }),
          replace: () => ({ start: 0, end: 0 }),
          focus: () => {},
        },
      }),
    );
    expect(h.api.prewarm).toHaveBeenCalledOnce();
    expect(mocks.prewarmAudio).not.toHaveBeenCalled();

    fieldHook.result.current.prepare();
    expect(mocks.prewarmAudio).toHaveBeenCalledOnce();
    expect(h.api.prewarm).toHaveBeenCalledTimes(2);
  });

  it('cancels an already-started ASR run immediately when silent stop runs while capture is still starting', async () => {
    const capture = deferred<void>();
    mocks.startEngine.mockReturnValueOnce(capture.promise);
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'stalled-capture-run' });
      h.result.current.start();
    });
    expect(h.api.start).toHaveBeenCalledOnce();
    expect(h.api.cancel).not.toHaveBeenCalled();

    await act(async () => {
      await h.result.current.stop();
    });

    expect(h.api.cancel).toHaveBeenCalledExactlyOnceWith({ runId: 'stalled-capture-run' });
    expect(mocks.stopEngine).toHaveBeenCalled();

    await act(async () => {
      capture.resolve();
    });
    expect(h.api.cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels a late-resolving ASR run immediately after cancel without waiting for capture start', async () => {
    const capture = deferred<void>();
    mocks.startEngine.mockReturnValueOnce(capture.promise);
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.result.current.start();
    });
    expect(h.api.start).toHaveBeenCalledOnce();

    await act(async () => {
      await h.result.current.cancel();
    });
    expect(h.api.cancel).not.toHaveBeenCalled();

    await act(async () => {
      h.connection.resolve({ ok: true, runId: 'late-asr-run' });
    });
    expect(h.api.cancel).toHaveBeenCalledExactlyOnceWith({ runId: 'late-asr-run' });

    await act(async () => {
      capture.resolve();
    });
    expect(h.api.cancel).toHaveBeenCalledTimes(1);
  });

  it('cancels an already-started ASR run immediately on unmount while capture is still starting', async () => {
    const capture = deferred<void>();
    mocks.startEngine.mockReturnValueOnce(capture.promise);
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'unmount-stalled-run' });
      h.result.current.start();
    });
    expect(h.api.start).toHaveBeenCalledOnce();

    h.unmount();
    expect(h.api.cancel).toHaveBeenCalledExactlyOnceWith({ runId: 'unmount-stalled-run' });

    await act(async () => {
      capture.resolve();
    });
    expect(h.api.cancel).toHaveBeenCalledTimes(1);
  });

  it('logs capture failures at warn with controlled fields and still reports the interruption', async () => {
    const h = mount();
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'capture-failed-run' });
      h.result.current.start();
    });
    const callbacks = mocks.engines[0].options;
    act(() => {
      callbacks.onStateChange?.('audio_frame_stalled', {
        elapsedMs: 2250,
        contextState: 'suspended',
        tracks: [
          {
            label: 'USB headset',
            enabled: true,
            muted: false,
            readyState: 'live',
            settings: { deviceId: 'secret-device' },
          },
        ],
        error: 'raw error',
      });
    });
    expect(mocks.logWarn).toHaveBeenCalledWith('microphone capture failed', {
      event: 'audio_frame_stalled',
      elapsedMs: 2250,
      contextState: 'suspended',
      tracks: [{ enabled: true, muted: false, readyState: 'live' }],
    });
    expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toMatch(/USB headset|secret-device|raw error/);

    act(() => {
      callbacks.onStateChange?.('track_ended', {
        label: 'USB headset',
        enabled: false,
        muted: true,
        readyState: 'ended',
      });
    });
    expect(mocks.logWarn).toHaveBeenLastCalledWith('microphone capture failed', {
      event: 'track_ended',
      track: { enabled: false, muted: true, readyState: 'ended' },
    });
    expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toContain('USB headset');

    act(() => {
      callbacks.onStateChange?.('track_muted', {
        label: 'USB headset',
        enabled: true,
        muted: true,
        readyState: 'live',
      });
    });
    expect(mocks.logWarn).toHaveBeenCalledTimes(2);
    expect(mocks.logDebug).toHaveBeenCalledWith(
      'microphone engine',
      'track_muted',
      expect.objectContaining({ label: 'USB headset' }),
    );

    act(() => {
      callbacks.onStateChange?.('context_state_changed', { state: 'interrupted', sampleRate: 48000 });
    });
    expect(mocks.logWarn).toHaveBeenLastCalledWith('microphone capture failed', {
      event: 'context_state_changed',
      contextState: 'interrupted',
      sampleRate: 48000,
    });
    act(() => {
      callbacks.onStateChange?.('context_state_changed', { state: 'running', sampleRate: 48000 });
    });
    expect(mocks.logWarn).toHaveBeenCalledTimes(3);
    expect(mocks.logDebug).toHaveBeenLastCalledWith(
      'microphone engine',
      'context_state_changed',
      expect.objectContaining({ state: 'running' }),
    );

    await act(async () => {
      callbacks.onInterrupted?.('Microphone input stopped unexpectedly. Please try again.');
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(h.result.current.state).toBe('error');
    expect(h.result.current.lastError).toBe('Microphone input stopped unexpectedly. Please try again.');
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'capture-failed-run' });
  });
});

describe('system interruption while dictating', () => {
  const INTERRUPTED = 'Microphone input stopped unexpectedly. Please try again.';
  const RECOGNIZED = 'First point. Second point is';
  const segment = { id: 'segment', source: 'mic' as const, status: 'draft' as const, text: RECOGNIZED, updatedAt: 0 };

  async function listen(options?: Parameters<typeof mount>[0]) {
    const h = mount(options);
    await act(async () => {
      h.mute.resolve({ ok: true });
      h.connection.resolve({ ok: true, runId: 'interrupted-run' });
      h.result.current.start();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const receive = (event: VoiceInputRendererEvent) => act(() => h.api.onEvent.mock.calls.at(-1)![0](event));
    const interrupt = () => act(async () => {
      mocks.engines[0].options.onInterrupted?.(INTERRUPTED);
      await vi.advanceTimersByTimeAsync(0);
    });
    const recognize = () => receive({ type: 'draft', runId: 'interrupted-run', text: RECOGNIZED, segment, source: 'partial' });
    return { ...h, receive, recognize, interrupt };
  }

  it('keeps the recognized text in the composer without submitting or sending it', async () => {
    const h = await listen();
    h.recognize();
    await h.interrupt();
    expect(h.editorText()).toBe(RECOGNIZED);
    expect(h.result.current.state).toBe('error');
    expect(h.result.current.draftText).toBe('');
    expect(h.result.current.lastError).toBe('voiceInputOverlay.transcriptKept');
    expect(h.result.current.canRetryRecognition).toBe(false);
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'interrupted-run' });
    expect(h.api.stop).not.toHaveBeenCalled();
  });

  it('still discards the recognized text when the user cancels', async () => {
    const h = await listen();
    h.recognize();
    await act(async () => { await h.result.current.cancel(); });
    await h.interrupt();
    expect(h.editorText()).toBe('');
  });

  it('keeps the original notice when nothing was recognized', async () => {
    const h = await listen();
    await h.interrupt();
    expect(h.editorText()).toBe('');
    expect(h.result.current.lastError).toBe(INTERRUPTED);
  });

  it('does not write into a composer that no longer owns the recording', async () => {
    let owns = true;
    const h = await listen({ shouldApplyToEditor: () => owns });
    h.recognize();
    owns = false;
    await h.interrupt();
    expect(h.editorText()).toBe('');
    expect(h.result.current.lastError).toBe(INTERRUPTED);
  });

  it('does not insert already submitted text a second time', async () => {
    const h = await listen();
    h.recognize();
    h.receive({ type: 'submitted', runId: 'interrupted-run', text: RECOGNIZED, segment: { ...segment, status: 'submitted' } });
    await h.interrupt();
    expect(h.editorText()).toBe(RECOGNIZED);
  });
});
