// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { VoiceInputRendererEvent } from '@cindy/voice-input-core';

import { useAskUserDictation } from '../components/new-chat/useAskUserDictation';
import { resolveVoiceInputStartGuards } from '@/voice-input/startGuards';
import { startVoiceInputCaptureSession } from '@/voice-input/captureSession';
import { playVoiceInputStartCue } from '@/voice-input/startCue';
import type { PcmChunk } from '@/voice-input/WebMicAudioEngine';
import { toast } from '@/lib/toast';
import { VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE } from '../../shared/voiceInputErrors';

vi.mock('@/voice-input/startGuards', () => ({
  resolveVoiceInputStartGuards: vi.fn(async () => ({
    ok: true,
    permission: { ok: true, status: 'granted' },
    readiness: { ok: true },
  })),
}));

vi.mock('@/voice-input/captureSession', () => ({
  startVoiceInputCaptureSession: vi.fn(async (options: { setEngine: (engine: unknown) => void }) => {
    options.setEngine({
      drainBufferedAudio: async () => undefined,
      stop: async () => undefined,
    });
    return { ok: true, drainPendingChunks: () => undefined };
  }),
}));

vi.mock('@/voice-input/startCue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/voice-input/startCue')>()),
  prepareVoiceInputCues: vi.fn(),
  playVoiceInputStartCue: vi.fn(async () => undefined),
  playVoiceInputEndCue: vi.fn(),
}));

vi.mock('@/voice-input/workletUrl', () => ({
  getVoiceInputWorkletUrl: () => '/worklet.js',
}));

type CaptureSessionOptionsStub = {
  appendAudioChunk: (chunk: PcmChunk) => void;
  onSoundDetected?: () => void;
  onStateChange?: (event: string, details?: Record<string, unknown>) => void;
};

const VOICE_INPUT_SETTINGS = {
  playInteractionSound: false,
  muteSystemAudio: false,
  refinementEnabled: false,
  dictionaryEntries: [],
  language: 'auto',
  refinementInstructions: '',
};

function makeSilentChunk(index: number, startCueEchoWindow = false): PcmChunk {
  return {
    pcm16k: new Int16Array(640).buffer,
    trace: {
      capturedAt: index * 40,
      convertedAt: index * 40,
      chunkIndex: index,
      sampleRate: 16_000,
      durationMs: 40,
      ...(startCueEchoWindow ? { startCueEchoWindow: true } : {}),
    },
  };
}

function appendSilentChunks(
  options: CaptureSessionOptionsStub,
  count: number,
  startCueEchoWindow = false,
): void {
  for (let index = 0; index < count; index += 1) {
    options.appendAudioChunk(makeSilentChunk(index, startCueEchoWindow));
  }
}

function queueCaptureSession(onOptions: (options: CaptureSessionOptionsStub) => void): void {
  vi.mocked(startVoiceInputCaptureSession).mockImplementationOnce(async (options) => {
    onOptions(options as unknown as CaptureSessionOptionsStub);
    options.setEngine({
      drainBufferedAudio: async () => undefined,
      stop: async () => undefined,
    } as never);
    return { ok: true, drainPendingChunks: () => undefined };
  });
}

function installVoiceInputApi(options: {
  start: Mock;
  stop?: Mock;
  cancel?: Mock;
  logToMain?: Mock;
  onEvent?: (callback: (event: VoiceInputRendererEvent) => void) => () => void;
}): void {
  window.electronAPI = {
    platform: 'darwin',
    logToMain: options.logToMain ?? vi.fn(),
    voiceInput: {
      onEvent: options.onEvent ?? (() => () => undefined),
      getDataSnapshot: () => ({ settings: VOICE_INPUT_SETTINGS }),
      getHistoryForRefinement: () => [],
      start: options.start,
      stop: options.stop ?? vi.fn(async () => ({ ok: true })),
      cancel: options.cancel ?? vi.fn(async () => ({ ok: true })),
      appendAudio: () => undefined,
      drainAudioQueue: async () => ({ ok: true }),
      muteSystemAudio: async () => ({ ok: true }),
      restoreSystemAudio: async () => ({ ok: true }),
    },
  } as unknown as typeof window.electronAPI;
}

describe('useAskUserDictation', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('explains a missing local model without starting recognition', async () => {
    const readiness = { ok: false, auth: 'local', failureReason: 'local-asr-model-unavailable', error: VOICE_INPUT_LOCAL_MODEL_UNAVAILABLE_MESSAGE };
    vi.mocked(resolveVoiceInputStartGuards).mockResolvedValueOnce({
      ok: false, failed: 'readiness', permission: { ok: true, status: 'granted' }, readiness,
    } as unknown as Awaited<ReturnType<typeof resolveVoiceInputStartGuards>>);
    const start = vi.fn();
    installVoiceInputApi({ start });
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'toast');
    const { result } = renderHook(() => useAskUserDictation({
      getText: () => '', setText: vi.fn(), getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    await act(async () => { result.current.start(); });
    await waitFor(() => expect(toastError).toHaveBeenCalledExactlyOnceWith('voiceInputOverlay.localModelUnavailable'));
    toastError.mockRestore();
    expect(start).not.toHaveBeenCalled();
  });

  it('keeps the original custom service setup error', async () => {
    const rawMessage = '请配置 WebSocket URL、模型、协议和 API key';
    vi.mocked(resolveVoiceInputStartGuards).mockResolvedValueOnce({
      ok: false, failed: 'readiness', permission: { ok: true, status: 'granted' },
      readiness: { ok: false, auth: 'api-key', failureReason: 'custom-asr-config-missing', error: rawMessage },
    } as unknown as Awaited<ReturnType<typeof resolveVoiceInputStartGuards>>);
    installVoiceInputApi({ start: vi.fn() });
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'toast');
    const { result } = renderHook(() => useAskUserDictation({
      getText: () => '', setText: vi.fn(), getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    await act(async () => { result.current.start(); });
    await waitFor(() => expect(toastError).toHaveBeenCalledExactlyOnceWith(rawMessage));
    toastError.mockRestore();
  });

  it.each(['cancel', 'unmount'] as const)('captures before readiness and ignores a late service start after %s', async (action) => {
    let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
    let check!: (value: Awaited<ReturnType<typeof resolveVoiceInputStartGuards>>) => void;
    vi.mocked(resolveVoiceInputStartGuards).mockImplementationOnce(() => new Promise((resolve) => { check = resolve; }));
    let connected!: (value: { ok: true; runId: string }) => void;
    const cancel = vi.fn(async () => ({ ok: true }));
    const start = vi.fn(() => new Promise((resolve) => { connected = resolve; }));
    const setText = vi.fn();
    window.electronAPI = {
      platform: 'darwin',
      voiceInput: {
        onEvent: (callback: typeof onEvent) => { onEvent = callback; return () => { onEvent = undefined; }; },
        getDataSnapshot: () => ({ settings: { playInteractionSound: false, muteSystemAudio: false, refinementEnabled: false, dictionaryEntries: [], language: 'auto', refinementInstructions: '' } }),
        getHistoryForRefinement: () => [],
        start, cancel, drainAudioQueue: async () => ({ ok: true }),
      },
    } as unknown as typeof window.electronAPI;
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '已有回答', setText,
      getSelection: () => ({ start: 2, end: 2 }), focus: () => {},
    }));
    act(() => { hook.result.current.start(); });
    expect(startVoiceInputCaptureSession).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    await act(async () => { check({ ok: true, permission: { ok: true, status: 'granted' }, readiness: { ok: true } } as Awaited<ReturnType<typeof resolveVoiceInputStartGuards>>); });
    expect(start).toHaveBeenCalledOnce();
    act(() => onEvent?.({ type: 'draft', runId: 'late-run', text: '未提交语音', source: 'partial' } as VoiceInputRendererEvent));
    expect(hook.result.current.liveText).toBeNull();
    let stopped: boolean | undefined;
    await act(async () => { void hook.result.current.stop().then((ok) => { stopped = ok; }); });
    expect(stopped).toBeUndefined();
    if (action === 'cancel') {
      await act(async () => { await hook.result.current.cancel(); });
      expect(hook.result.current.isBusy).toBe(false);
      expect(hook.result.current.liveText).toBeNull();
    } else {
      hook.unmount();
    }
    await act(async () => {});
    expect(stopped).toBe(false);
    await act(async () => { connected({ ok: true, runId: 'late-run' }); });
    act(() => onEvent?.({ type: 'submitted', runId: 'late-run', text: '迟到的结果' } as VoiceInputRendererEvent));
    expect(cancel).toHaveBeenCalledWith({ runId: 'late-run' });
    expect(setText).not.toHaveBeenCalled();
    hook.unmount();
  });

  it('filters old terminal events during startup and retains the matching early draft', async () => {
    let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
    let connected!: (value: { ok: true; runId: string }) => void;
    const setText = vi.fn();
    window.electronAPI = {
      platform: 'darwin',
      voiceInput: {
        onEvent: (callback: typeof onEvent) => { onEvent = callback; return () => { onEvent = undefined; }; },
        getDataSnapshot: () => ({ settings: { playInteractionSound: false, muteSystemAudio: false, refinementEnabled: false, dictionaryEntries: [], language: 'auto', refinementInstructions: '' } }),
        getHistoryForRefinement: () => [],
        start: () => new Promise((resolve) => { connected = resolve; }),
        cancel: async () => ({ ok: true }), drainAudioQueue: async () => ({ ok: true }),
      },
    } as unknown as typeof window.electronAPI;
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '已有', setText,
      getSelection: () => ({ start: 2, end: 2 }), focus: () => {},
    }));
    await act(async () => { hook.result.current.start(); });
    act(() => {
      onEvent?.({ type: 'state', runId: 'old', state: 'done' });
      onEvent?.({ type: 'draft', runId: 'new', text: '新回答', source: 'partial' } as VoiceInputRendererEvent);
    });
    expect(hook.result.current.state).toBe('listening');
    expect(hook.result.current.liveText).toBeNull();
    await act(async () => { connected({ ok: true, runId: 'new' }); });
    expect(hook.result.current.state).toBe('listening');
    expect(hook.result.current.liveText).toBe('已有新回答');
    await act(async () => { await hook.result.current.cancel(); });
    expect(hook.result.current.isBusy).toBe(false);
    hook.unmount();
  });

  it.each(['success', 'failure', 'reject'] as const)('keeps the stop lock through cancellation and ignores a late %s', async (outcome) => {
    let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
    let settleStop!: (value: { ok: true } | { ok: false; error: string }) => void;
    let rejectStop!: (error: Error) => void;
    let run = 0;
    const start = vi.fn(async () => ({ ok: true, runId: `run-${++run}` }));
    const stop = vi.fn(() => new Promise<{ ok: true } | { ok: false; error: string }>((resolve, reject) => {
      settleStop = resolve;
      rejectStop = reject;
    }));
    const setText = vi.fn();
    window.electronAPI = {
      platform: 'darwin',
      voiceInput: {
        onEvent: (callback: typeof onEvent) => { onEvent = callback; return () => { onEvent = undefined; }; },
        getDataSnapshot: () => ({ settings: { playInteractionSound: false, muteSystemAudio: false, refinementEnabled: false, dictionaryEntries: [], language: 'auto', refinementInstructions: '' } }),
        getHistoryForRefinement: () => [],
        start, stop, cancel: async () => ({ ok: true }), drainAudioQueue: async () => ({ ok: true }),
      },
    } as unknown as typeof window.electronAPI;
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '已有', setText,
      getSelection: () => ({ start: 2, end: 2 }), focus: () => {},
    }));
    await act(async () => { expect(hook.result.current.start()).toBe(true); });
    let stopping!: Promise<boolean>;
    await act(async () => { stopping = hook.result.current.stop(); });
    expect(stop).toHaveBeenCalledOnce();
    await act(async () => { await hook.result.current.cancel(); });
    expect(hook.result.current.isBusy).toBe(false);
    act(() => { expect(hook.result.current.start()).toBe(false); });
    expect(start).toHaveBeenCalledOnce();
    await act(async () => {
      if (outcome === 'reject') rejectStop(new Error('old stop failed'));
      else settleStop(outcome === 'success' ? { ok: true } : { ok: false, error: 'old stop failed' });
      expect(await stopping).toBe(false);
    });
    expect(hook.result.current.state).toBe('idle');
    expect(hook.result.current.lastError).toBeNull();
    await act(async () => { expect(hook.result.current.start()).toBe(true); });
    expect(start).toHaveBeenCalledTimes(2);
    act(() => onEvent?.({ type: 'state', runId: 'run-1', state: 'error' } as VoiceInputRendererEvent));
    expect(hook.result.current.state).toBe('listening');
    act(() => onEvent?.({ type: 'draft', runId: 'run-2', text: '新回答', source: 'partial' } as VoiceInputRendererEvent));
    expect(hook.result.current.liveText).toBe('已有新回答');
    expect(setText).not.toHaveBeenCalled();
    hook.unmount();
  });

  it.each(['done', 'error'] as const)('keeps the final text and reports terminal %s to the submitter', async (terminal) => {
    let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
    let text = '已有';
    const setText = vi.fn((value: string) => { text = value; });
    window.electronAPI = {
      platform: 'darwin',
      voiceInput: {
        onEvent: (callback: typeof onEvent) => {
          onEvent = callback;
          return () => { onEvent = undefined; };
        },
        getDataSnapshot: () => ({ settings: { shortcut: null, playInteractionSound: false, muteSystemAudio: false, refinementEnabled: false, language: 'auto', fastActivationEnabled: false, microphoneDeviceId: null, dictionaryEntries: [], refinementInstructions: '' } }),
        start: async () => ({ ok: true, runId: 'run-1' }),
        stop: async () => ({ ok: true }),
        cancel: async () => ({ ok: true }),
        appendAudio: () => undefined,
        drainAudioQueue: async () => ({ ok: true }),
        muteSystemAudio: async () => ({ ok: true }),
        restoreSystemAudio: async () => ({ ok: true }),
        recordHistory: () => 'hist-1',
        updateHistoryEntry: () => undefined,
        getHistoryForRefinement: () => [],
      },
    } as unknown as typeof window.electronAPI;

    const hook = renderHook(() => useAskUserDictation({
      getText: () => text,
      setText,
      getSelection: () => ({ start: text.length, end: text.length }),
      focus: () => undefined,
    }));

    act(() => expect(hook.result.current.start()).toBe(true));
    await waitFor(() => expect(onEvent).toBeTypeOf('function'));
    act(() => onEvent?.({
      type: 'draft',
      runId: 'run-1',
      text: '补充',
      source: 'partial',
      segment: { id: 'seg-1', text: '补充', source: 'partial', status: 'partial', updatedAt: 1 },
    } as unknown as VoiceInputRendererEvent));
    await waitFor(() => expect(hook.result.current.liveText).toBe('已有补充'));

    act(() => onEvent?.({
      type: 'submitted',
      runId: 'run-1',
      text: '补充',
      segment: { id: 'seg-1', text: '补充', basedOnText: '补充', source: 'stable', status: 'final', updatedAt: 2 },
    } as unknown as VoiceInputRendererEvent));
    await waitFor(() => expect(setText).toHaveBeenCalledWith('已有补充'));

    let completed = false;
    let stopping!: Promise<boolean>;
    await act(async () => {
      stopping = hook.result.current.stop().then((ok) => { completed = true; return ok; });
    });
    expect(completed).toBe(false);
    expect(hook.result.current.state).toBe('submitting');
    act(() => onEvent?.({ type: 'state', runId: 'run-1', state: 'listening' } as VoiceInputRendererEvent));
    expect(hook.result.current.state).toBe('submitting');

    act(() => onEvent?.({
      type: 'refinement-preview',
      runId: 'run-1',
      text: '补',
      segment: { id: 'seg-1', text: '补', basedOnText: '补充', source: 'mic', status: 'draft', updatedAt: 3 },
      range: { id: 'range-1', segmentIds: ['seg-1'], startOffset: 2, endOffset: 4, userTouched: false },
    }));
    expect(hook.result.current.liveText).toBe('已有补充');
    expect(text).toBe('已有补充');

    act(() => onEvent?.({
      type: 'refined',
      runId: 'run-1',
      text: '补充说明',
      segment: { id: 'seg-1', text: '补充说明', basedOnText: '补充', source: 'stable', status: 'final', updatedAt: 3 },
      range: { segmentIds: ['seg-1'], start: 2, end: 4 },
    } as unknown as VoiceInputRendererEvent));
    await waitFor(() => expect(text).toBe('已有补充说明'));
    expect(completed).toBe(false);
    act(() => onEvent?.({ type: 'state', runId: 'run-1', state: terminal } as VoiceInputRendererEvent));
    await expect(stopping).resolves.toBe(terminal === 'done');
    expect(text).toBe('已有补充说明');
  });

  it('plays the start cue and mutes only once capture is retaining audio', async () => {
    let captureReady!: () => void;
    vi.mocked(startVoiceInputCaptureSession).mockImplementationOnce(async (options) => {
      options.setEngine({ drainBufferedAudio: async () => undefined, stop: async () => undefined } as never);
      captureReady = () => options.onCaptureReady?.();
      return { ok: true, drainPendingChunks: () => undefined };
    });
    const muteSystemAudio = vi.fn(async () => ({ ok: true }));
    window.electronAPI = {
      platform: 'darwin',
      voiceInput: {
        onEvent: () => () => undefined,
        getDataSnapshot: () => ({ settings: { playInteractionSound: true, muteSystemAudio: true, refinementEnabled: false, dictionaryEntries: [], language: 'auto', refinementInstructions: '' } }),
        getHistoryForRefinement: () => [],
        start: async () => ({ ok: true, runId: 'run-1' }),
        cancel: async () => ({ ok: true }),
        drainAudioQueue: async () => ({ ok: true }),
        muteSystemAudio,
        restoreSystemAudio: async () => ({ ok: true }),
      },
    } as unknown as typeof window.electronAPI;
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '', setText: () => undefined,
      getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    await act(async () => { expect(hook.result.current.start()).toBe(true); });
    expect(playVoiceInputStartCue).not.toHaveBeenCalled();
    expect(muteSystemAudio).not.toHaveBeenCalled();
    await act(async () => { captureReady(); });
    expect(playVoiceInputStartCue).toHaveBeenCalledOnce();
    expect(muteSystemAudio).toHaveBeenCalledOnce();
    await act(async () => { await hook.result.current.cancel(); });
    hook.unmount();
  });

  it('cancels an already-started ASR run immediately when cancel runs while capture is still pending', async () => {
    let resolveCapture!: (value: { ok: true; drainPendingChunks: () => void }) => void;
    vi.mocked(startVoiceInputCaptureSession).mockImplementationOnce((options) => {
      options.setEngine({ drainBufferedAudio: async () => undefined, stop: async () => undefined } as never);
      return new Promise((resolve) => { resolveCapture = resolve; });
    });
    const cancel = vi.fn(async () => ({ ok: true }));
    window.electronAPI = {
      platform: 'darwin',
      voiceInput: {
        onEvent: () => () => undefined,
        getDataSnapshot: () => ({ settings: { playInteractionSound: false, muteSystemAudio: false, refinementEnabled: false, dictionaryEntries: [], language: 'auto', refinementInstructions: '' } }),
        getHistoryForRefinement: () => [],
        start: async () => ({ ok: true, runId: 'ask-stalled-run' }),
        cancel,
        drainAudioQueue: async () => ({ ok: true }),
        muteSystemAudio: async () => ({ ok: true }),
        restoreSystemAudio: async () => ({ ok: true }),
      },
    } as unknown as typeof window.electronAPI;
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '', setText: () => undefined,
      getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    await act(async () => { expect(hook.result.current.start()).toBe(true); });
    expect(cancel).not.toHaveBeenCalled();

    await act(async () => { await hook.result.current.cancel(); });
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ runId: 'ask-stalled-run' });

    await act(async () => { resolveCapture({ ok: true, drainPendingChunks: () => undefined }); });
    expect(cancel).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('prompts to check the microphone after stopping a long silent dictation', async () => {
    let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
    let captureOptions: CaptureSessionOptionsStub | undefined;
    vi.mocked(startVoiceInputCaptureSession).mockImplementationOnce(async (options) => {
      captureOptions = options as unknown as CaptureSessionOptionsStub;
      options.setEngine({ drainBufferedAudio: async () => undefined, stop: async () => undefined } as never);
      return { ok: true, drainPendingChunks: () => undefined };
    });
    const appendAudio = vi.fn();
    const start = vi.fn(async () => ({ ok: true, runId: 'ask-silent-run' }));
    const stop = vi.fn(async () => {
      onEvent?.({ type: 'state', runId: 'ask-silent-run', state: 'done' } as VoiceInputRendererEvent);
      return { ok: true };
    });
    const cancel = vi.fn(async () => ({ ok: true }));
    window.electronAPI = {
      platform: 'darwin',
      voiceInput: {
        onEvent: (callback: typeof onEvent) => { onEvent = callback; return () => { onEvent = undefined; }; },
        getDataSnapshot: () => ({ settings: { playInteractionSound: false, muteSystemAudio: false, refinementEnabled: false, dictionaryEntries: [], language: 'auto', refinementInstructions: '' } }),
        getHistoryForRefinement: () => [],
        start, stop, cancel, appendAudio, drainAudioQueue: async () => ({ ok: true }),
      },
    } as unknown as typeof window.electronAPI;
    const toastError = vi.spyOn(toast, 'error');
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '', setText: () => undefined,
      getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    try {
      await act(async () => { expect(hook.result.current.start()).toBe(true); });
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(captureOptions).toBeDefined();
      act(() => {
        for (let i = 0; i < 75; i += 1) {
          captureOptions!.appendAudioChunk({
            pcm16k: new Int16Array(640).buffer,
            trace: {
              capturedAt: i * 40,
              convertedAt: i * 40,
              chunkIndex: i,
              sampleRate: 16_000,
              durationMs: 40,
            },
          });
        }
      });
      expect(appendAudio).toHaveBeenCalledTimes(75);
      let stopped: boolean | undefined;
      await act(async () => {
        stopped = await hook.result.current.stop();
      });
      expect(stop).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledWith({ runId: 'ask-silent-run' });
      expect(hook.result.current.lastError).toBe('voiceInputOverlay.noSoundDetectedCheckMicrophone');
      expect(toastError).toHaveBeenCalledWith('voiceInputOverlay.noSoundDetectedCheckMicrophone');
      expect(stopped).toBe(false);
    } finally {
      toastError.mockRestore();
      hook.unmount();
    }
  });

  it('keeps a real ASR failure that arrives while stopping a long silent dictation', async () => {
    let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
    let captureOptions: CaptureSessionOptionsStub | undefined;
    let releaseDrain!: () => void;
    const drain = new Promise<void>((resolve) => { releaseDrain = resolve; });
    vi.mocked(startVoiceInputCaptureSession).mockImplementationOnce(async (options) => {
      captureOptions = options as unknown as CaptureSessionOptionsStub;
      options.setEngine({
        drainBufferedAudio: () => drain,
        stop: async () => undefined,
      } as never);
      return { ok: true, drainPendingChunks: () => undefined };
    });
    const logToMain = vi.fn();
    const start = vi.fn(async () => ({ ok: true, runId: 'ask-error-run' }));
    const stop = vi.fn(async () => ({ ok: true }));
    const cancel = vi.fn(async () => ({ ok: true }));
    installVoiceInputApi({
      start,
      stop,
      cancel,
      logToMain,
      onEvent: (callback) => { onEvent = callback; return () => { onEvent = undefined; }; },
    });
    const toastError = vi.spyOn(toast, 'error');
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '', setText: () => undefined,
      getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    try {
      await act(async () => { expect(hook.result.current.start()).toBe(true); });
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(captureOptions).toBeDefined();
      act(() => { appendSilentChunks(captureOptions!, 75); });
      let stopping!: Promise<boolean>;
      act(() => { stopping = hook.result.current.stop(); });
      act(() => {
        onEvent?.({ type: 'state', runId: 'ask-error-run', state: 'error' } as VoiceInputRendererEvent);
      });
      await act(async () => {
        releaseDrain();
        expect(await stopping).toBe(false);
      });
      expect(toastError).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(JSON.stringify(logToMain.mock.calls)).not.toContain('long_silent_recording');
      act(() => {
        onEvent?.({ type: 'error', runId: 'ask-error-run', message: 'ASR failed during drain' } as VoiceInputRendererEvent);
      });
      expect(hook.result.current.state).toBe('error');
      expect(hook.result.current.lastError).toBe('ASR failed during drain');
      expect(toastError).toHaveBeenCalledExactlyOnceWith('ASR failed during drain');
      expect(cancel).toHaveBeenCalledExactlyOnceWith({ runId: 'ask-error-run' });
    } finally {
      toastError.mockRestore();
      hook.unmount();
    }
  });

  it('logs sanitized microphone capture diagnostics', async () => {
    let captureOptions: CaptureSessionOptionsStub | undefined;
    queueCaptureSession((options) => { captureOptions = options; });
    const logToMain = vi.fn();
    const start = vi.fn(async () => ({ ok: true, runId: 'ask-diagnostic-run' }));
    installVoiceInputApi({ start, logToMain });
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '', setText: () => undefined,
      getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    try {
      await act(async () => { expect(hook.result.current.start()).toBe(true); });
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(captureOptions).toBeDefined();
      act(() => {
        captureOptions!.onStateChange?.('audio_frame_stalled', {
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
      expect(logToMain).toHaveBeenCalledWith(
        'warn',
        'ask-user-dictation',
        'ask-user microphone capture failed {"event":"audio_frame_stalled","elapsedMs":2250,"contextState":"suspended","tracks":[{"enabled":true,"muted":false,"readyState":"live"}]}',
      );
      expect(JSON.stringify(logToMain.mock.calls)).not.toMatch(/USB headset|secret-device|raw error/);
      act(() => {
        captureOptions!.onStateChange?.('track_ended', {
          label: 'USB headset',
          enabled: false,
          muted: true,
          readyState: 'ended',
        });
      });
      expect(logToMain).toHaveBeenLastCalledWith(
        'warn',
        'ask-user-dictation',
        'ask-user microphone capture failed {"event":"track_ended","track":{"enabled":false,"muted":true,"readyState":"ended"}}',
      );
      expect(JSON.stringify(logToMain.mock.calls)).not.toContain('USB headset');
    } finally {
      await act(async () => { await hook.result.current.cancel(); });
      hook.unmount();
    }
  });

  it('keeps microphone names and device identifiers out of debug engine logs', async () => {
    let captureOptions: CaptureSessionOptionsStub | undefined;
    queueCaptureSession((options) => { captureOptions = options; });
    const logToMain = vi.fn();
    const start = vi.fn(async () => ({ ok: true, runId: 'ask-debug-run' }));
    installVoiceInputApi({ start, logToMain });
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '', setText: () => undefined,
      getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    try {
      await act(async () => { expect(hook.result.current.start()).toBe(true); });
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      act(() => {
        captureOptions!.onStateChange?.('stream_started', {
          label: 'USB headset',
          sampleRate: 48_000,
          echoCancellation: true,
          settings: { deviceId: 'secret-device', groupId: 'secret-group', sampleRate: 48_000 },
        });
      });
      const debugCalls = logToMain.mock.calls.filter(([level]) => level === 'debug');
      expect(debugCalls).toHaveLength(1);
      expect(JSON.stringify(debugCalls)).toContain('stream_started');
      expect(JSON.stringify(debugCalls)).toContain('48000');
      expect(JSON.stringify(debugCalls)).not.toMatch(/label|deviceId|groupId|USB headset|secret-device|secret-group/);
    } finally {
      await act(async () => { await hook.result.current.cancel(); });
      hook.unmount();
    }
  });

  it.each([
    {
      name: 'a short silent recording',
      send: (capture: CaptureSessionOptionsStub) => {
        appendSilentChunks(capture, 25);
      },
    },
    {
      name: 'start cue echo frames',
      send: (capture: CaptureSessionOptionsStub) => {
        appendSilentChunks(capture, 75, true);
        appendSilentChunks(capture, 74);
      },
    },
    {
      name: 'sound detected after long silence',
      send: (capture: CaptureSessionOptionsStub) => {
        appendSilentChunks(capture, 75);
        capture.onSoundDetected?.();
      },
    },
  ])('does not prompt after $name', async ({ send }) => {
    let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
    let captureOptions: CaptureSessionOptionsStub | undefined;
    queueCaptureSession((options) => { captureOptions = options; });
    const logToMain = vi.fn();
    const start = vi.fn(async () => ({ ok: true, runId: 'ask-silence-run' }));
    const stop = vi.fn(async () => {
      onEvent?.({ type: 'state', runId: 'ask-silence-run', state: 'done' } as VoiceInputRendererEvent);
      return { ok: true };
    });
    const cancel = vi.fn(async () => ({ ok: true }));
    installVoiceInputApi({
      start,
      stop,
      cancel,
      logToMain,
      onEvent: (callback) => { onEvent = callback; return () => { onEvent = undefined; }; },
    });
    const toastError = vi.spyOn(toast, 'error');
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '', setText: () => undefined,
      getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    try {
      await act(async () => { expect(hook.result.current.start()).toBe(true); });
      await waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(captureOptions).toBeDefined();
      act(() => { send(captureOptions!); });
      let stopped: boolean | undefined;
      await act(async () => { stopped = await hook.result.current.stop(); });
      expect(stopped).toBe(true);
      expect(stop).toHaveBeenCalledOnce();
      expect(cancel).not.toHaveBeenCalled();
      expect(hook.result.current.state).toBe('done');
      expect(hook.result.current.lastError).toBeNull();
      expect(toastError).not.toHaveBeenCalled();
      expect(JSON.stringify(logToMain.mock.calls)).not.toContain('long_silent_recording');
    } finally {
      toastError.mockRestore();
      hook.unmount();
    }
  });

  it.each(['cancel', 'unmount'] as const)(
    'ignores a late long-silence stop result after %s',
    async (action) => {
      let captureOptions: CaptureSessionOptionsStub | undefined;
      queueCaptureSession((options) => { captureOptions = options; });
      let resolveCancel!: (value: { ok: true }) => void;
      const cancel = vi.fn()
        .mockImplementationOnce(() => new Promise<{ ok: true }>((resolve) => { resolveCancel = resolve; }))
        .mockResolvedValue({ ok: true });
      const stop = vi.fn(async () => ({ ok: true }));
      const start = vi.fn(async () => ({ ok: true, runId: 'ask-race-run' }));
      installVoiceInputApi({ start, stop, cancel });
      const toastError = vi.spyOn(toast, 'error');
      const hook = renderHook(() => useAskUserDictation({
        getText: () => '', setText: () => undefined,
        getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
      }));
      try {
        await act(async () => { expect(hook.result.current.start()).toBe(true); });
        await waitFor(() => expect(start).toHaveBeenCalledOnce());
        expect(captureOptions).toBeDefined();
        act(() => { appendSilentChunks(captureOptions!, 75); });
        let stopping!: Promise<boolean>;
        act(() => { stopping = hook.result.current.stop(); });
        await waitFor(() => expect(cancel).toHaveBeenCalledExactlyOnceWith({ runId: 'ask-race-run' }));
        await act(async () => {
          if (action === 'cancel') await hook.result.current.cancel();
          else hook.unmount();
        });
        if (action === 'cancel') {
          expect(hook.result.current.state).toBe('idle');
          expect(hook.result.current.lastError).toBeNull();
        }
        expect(toastError).not.toHaveBeenCalled();
        await act(async () => {
          resolveCancel({ ok: true });
          expect(await stopping).toBe(false);
        });
        if (action === 'cancel') {
          expect(hook.result.current.state).toBe('idle');
          expect(hook.result.current.lastError).toBeNull();
        }
        expect(toastError).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
      } finally {
        toastError.mockRestore();
        if (action === 'cancel') hook.unmount();
      }
    },
  );

  it('resets silence tracking for later recordings in the same instance', async () => {
    let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
    const captures: CaptureSessionOptionsStub[] = [];
    for (let index = 0; index < 3; index += 1) {
      queueCaptureSession((options) => { captures.push(options); });
    }
    let runNumber = 0;
    const start = vi.fn(async () => ({ ok: true, runId: `ask-run-${(runNumber += 1)}` }));
    const stop = vi.fn(async () => {
      onEvent?.({ type: 'state', runId: `ask-run-${runNumber}`, state: 'done' } as VoiceInputRendererEvent);
      return { ok: true };
    });
    const cancel = vi.fn(async () => ({ ok: true }));
    installVoiceInputApi({
      start,
      stop,
      cancel,
      onEvent: (callback) => { onEvent = callback; return () => { onEvent = undefined; }; },
    });
    const toastError = vi.spyOn(toast, 'error');
    const hook = renderHook(() => useAskUserDictation({
      getText: () => '', setText: () => undefined,
      getSelection: () => ({ start: 0, end: 0 }), focus: () => {},
    }));
    try {
      await act(async () => { expect(hook.result.current.start()).toBe(true); });
      await waitFor(() => expect(start).toHaveBeenCalledTimes(1));
      act(() => { appendSilentChunks(captures[0], 75); });
      let firstStopped: boolean | undefined;
      await act(async () => { firstStopped = await hook.result.current.stop(); });
      expect(firstStopped).toBe(false);
      expect(cancel).toHaveBeenCalledExactlyOnceWith({ runId: 'ask-run-1' });
      expect(hook.result.current.lastError).toBe('voiceInputOverlay.noSoundDetectedCheckMicrophone');
      expect(toastError).toHaveBeenCalledTimes(1);

      await act(async () => { expect(hook.result.current.start()).toBe(true); });
      await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      expect(hook.result.current.state).toBe('listening');
      expect(hook.result.current.lastError).toBeNull();
      act(() => { appendSilentChunks(captures[1], 25); });
      let secondStopped: boolean | undefined;
      await act(async () => { secondStopped = await hook.result.current.stop(); });
      expect(secondStopped).toBe(true);
      expect(stop).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(hook.result.current.state).toBe('done');
      expect(hook.result.current.lastError).toBeNull();
      expect(toastError).toHaveBeenCalledTimes(1);

      await act(async () => { expect(hook.result.current.start()).toBe(true); });
      await waitFor(() => expect(start).toHaveBeenCalledTimes(3));
      act(() => { appendSilentChunks(captures[2], 75); });
      let thirdStopped: boolean | undefined;
      await act(async () => { thirdStopped = await hook.result.current.stop(); });
      expect(thirdStopped).toBe(false);
      expect(cancel).toHaveBeenCalledTimes(2);
      expect(cancel).toHaveBeenLastCalledWith({ runId: 'ask-run-3' });
      expect(hook.result.current.lastError).toBe('voiceInputOverlay.noSoundDetectedCheckMicrophone');
      expect(toastError).toHaveBeenCalledTimes(2);
    } finally {
      toastError.mockRestore();
      hook.unmount();
    }
  });
});
