// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceInputRendererEvent } from '@cindy/voice-input-core';
import type { PcmChunk } from '@/voice-input/WebMicAudioEngine';

const mocks = vi.hoisted(() => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  startGuards: vi.fn(async () => ({
    ok: true as const,
    permission: { ok: true as const, status: 'granted' },
    readiness: { ok: true as const },
  })),
  startVoiceInputCaptureSession: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: mocks.logDebug, info: mocks.logInfo, warn: mocks.logWarn }),
}));
vi.mock('@/lib/toast', () => ({
  toast: { warning: mocks.toastWarning, error: mocks.toastError },
}));
vi.mock('@/voice-input/startGuards', () => ({
  resolveVoiceInputStartGuards: mocks.startGuards,
}));
vi.mock('@/voice-input/captureSession', () => ({
  startVoiceInputCaptureSession: mocks.startVoiceInputCaptureSession,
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

import { useAskUserDictation } from '../components/new-chat/useAskUserDictation';

type CaptureOptions = {
  appendAudioChunk: (chunk: PcmChunk) => void;
  onSoundDetected?: () => void;
};

type StartGuardsResult = Awaited<ReturnType<typeof mocks.startGuards>>;

type MountOptions = {
  drainBufferedAudio?: () => Promise<void>;
  engineStop?: () => Promise<void>;
  cancel?: (payload: { runId: string }) => Promise<unknown>;
  startGuards?: () => Promise<StartGuardsResult>;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function chunk(index: number, startCueEchoWindow = false): PcmChunk {
  return {
    pcm16k: new ArrayBuffer(0),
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

function mount(options: MountOptions = {}) {
  let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
  let captureOptions: CaptureOptions | undefined;
  if (options.startGuards) {
    mocks.startGuards.mockImplementationOnce(options.startGuards as never);
  }
  mocks.startVoiceInputCaptureSession.mockImplementationOnce(async (captureArg: CaptureOptions & {
    setEngine: (engine: unknown) => void;
  }) => {
    captureOptions = captureArg;
    captureArg.setEngine({
      drainBufferedAudio: options.drainBufferedAudio ?? (async () => undefined),
      stop: options.engineStop ?? (async () => undefined),
    });
    return { ok: true, drainPendingChunks: () => undefined };
  });
  const stop = vi.fn(async () => {
    queueMicrotask(() => onEvent?.({ type: 'state', runId: 'ask-run', state: 'done' }));
    return { ok: true };
  });
  const cancel = vi.fn(options.cancel ?? (async () => ({ ok: true })));
  const setText = vi.fn();
  window.electronAPI = {
    platform: 'darwin',
    voiceInput: {
      onEvent: (callback: typeof onEvent) => {
        onEvent = callback;
        return () => { onEvent = undefined; };
      },
      getDataSnapshot: () => ({
        settings: {
          shortcut: null,
          playInteractionSound: false,
          muteSystemAudio: false,
          refinementEnabled: false,
          language: 'auto',
          fastActivationEnabled: false,
          microphoneDeviceId: null,
          dictionaryEntries: [],
          refinementInstructions: '',
        },
      }),
      getHistoryForRefinement: () => [],
      start: async () => ({ ok: true, runId: 'ask-run' }),
      stop,
      cancel,
      appendAudio: vi.fn(),
      drainAudioQueue: async () => ({ ok: true }),
      muteSystemAudio: async () => ({ ok: true }),
      restoreSystemAudio: async () => ({ ok: true }),
      recordHistory: () => null,
      updateHistoryEntry: () => undefined,
    },
  } as unknown as typeof window.electronAPI;
  const hook = renderHook(() => useAskUserDictation({
    getText: () => '已有回答',
    setText,
    getSelection: () => ({ start: 4, end: 4 }),
    focus: vi.fn(),
  }));
  return {
    hook,
    setText,
    stop,
    cancel,
    capture: () => captureOptions!,
    emit: (event: VoiceInputRendererEvent) => {
      act(() => onEvent?.(event));
    },
  };
}

function appendSilence(h: ReturnType<typeof mount>, ms: number) {
  act(() => {
    for (let i = 0; i < 10; i += 1) h.capture().appendAudioChunk(chunk(i, true));
    for (let i = 0; i < ms / 40; i += 1) h.capture().appendAudioChunk(chunk(10 + i));
  });
}

beforeEach(() => {
  mocks.logDebug.mockClear();
  mocks.logInfo.mockClear();
  mocks.logWarn.mockClear();
  mocks.toastError.mockClear();
  mocks.toastWarning.mockClear();
  mocks.startGuards.mockClear();
  mocks.startVoiceInputCaptureSession.mockReset();
  mocks.startVoiceInputCaptureSession.mockImplementation(async (options: CaptureOptions & {
    setEngine: (engine: unknown) => void;
  }) => {
    options.setEngine({
      drainBufferedAudio: async () => undefined,
      stop: async () => undefined,
    });
    return { ok: true, drainPendingChunks: () => undefined };
  });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('ask-user dictation long silent recording', () => {
  it('prompts to check the microphone, cancels the silent run, and reports a failed stop after three seconds', async () => {
    const h = mount();
    await act(async () => { expect(h.hook.result.current.start()).toBe(true); });
    appendSilence(h, 9_000);
    let stopped: boolean | undefined;
    await act(async () => {
      void h.hook.result.current.stop().then((ok) => { stopped = ok; });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stopped).toBe(false);
    expect(h.hook.result.current.state).toBe('error');
    expect(h.hook.result.current.isBusy).toBe(false);
    expect(h.hook.result.current.lastError).toBe('voiceInputOverlay.noSoundDetectedCheckMicrophone');
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledWith('voiceInputOverlay.noSoundDetectedCheckMicrophone');
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.cancel).toHaveBeenCalledWith({ runId: 'ask-run' });
    expect(mocks.logWarn).toHaveBeenCalledWith(
      'ask-user voice input stopped after long silence without recognition',
      {
        stage: 'stop',
        reason: 'long_silent_recording',
        silentAudioMs: 9000,
        promptShown: true,
      },
    );
  });

  it('does not prompt after a short silent press and still stops the run normally', async () => {
    const h = mount();
    await act(async () => { expect(h.hook.result.current.start()).toBe(true); });
    appendSilence(h, 1_000);
    let stopped: boolean | undefined;
    await act(async () => {
      void h.hook.result.current.stop().then((ok) => { stopped = ok; });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stopped).toBe(true);
    expect(h.hook.result.current.state).toBe('done');
    expect(h.hook.result.current.lastError).toBeNull();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.stop).toHaveBeenCalledOnce();
    expect(mocks.logInfo).toHaveBeenCalledWith(
      'ask-user voice input stopped after short silence',
      {
        stage: 'stop',
        reason: 'silent_recording',
        silentAudioMs: 1000,
        promptShown: false,
      },
    );
  });

  it('does not prompt when sound arrived after long silence', async () => {
    const h = mount();
    await act(async () => { expect(h.hook.result.current.start()).toBe(true); });
    act(() => {
      for (let i = 0; i < 225; i += 1) h.capture().appendAudioChunk(chunk(i));
      h.capture().onSoundDetected?.();
    });
    let stopped: boolean | undefined;
    await act(async () => {
      void h.hook.result.current.stop().then((ok) => { stopped = ok; });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stopped).toBe(true);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.stop).toHaveBeenCalledOnce();
    expect(mocks.logWarn).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: 'long_silent_recording' }),
    );
  });

  it('does not prompt when recognition text arrived after long silence', async () => {
    const h = mount();
    await act(async () => { expect(h.hook.result.current.start()).toBe(true); });
    act(() => {
      for (let i = 0; i < 225; i += 1) h.capture().appendAudioChunk(chunk(i));
    });
    h.emit({
      type: 'draft',
      runId: 'ask-run',
      text: '回答',
      source: 'partial',
      segment: { id: 'seg', source: 'mic', status: 'draft', text: '回答', updatedAt: 0 },
    } as VoiceInputRendererEvent);
    let stopped: boolean | undefined;
    await act(async () => {
      void h.hook.result.current.stop().then((ok) => { stopped = ok; });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stopped).toBe(true);
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.stop).toHaveBeenCalledOnce();
  });

  it('keeps the real ASR error when it arrives while stopping a long silent recording', async () => {
    const drain = deferred<void>();
    const h = mount({ drainBufferedAudio: () => drain.promise });
    await act(async () => { expect(h.hook.result.current.start()).toBe(true); });
    appendSilence(h, 9_000);
    let stopping!: Promise<boolean>;
    await act(async () => { stopping = h.hook.result.current.stop(); });
    h.emit({ type: 'error', runId: 'ask-run', message: 'ASR failed during drain' });
    expect(h.hook.result.current.state).toBe('error');
    expect(h.hook.result.current.lastError).toBe('ASR failed during drain');
    await act(async () => {
      drain.resolve();
      expect(await stopping).toBe(false);
    });
    expect(h.hook.result.current.state).toBe('error');
    expect(h.hook.result.current.lastError).toBe('ASR failed during drain');
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledWith('ASR failed during drain');
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(mocks.logWarn).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: 'long_silent_recording' }),
    );
    expect(mocks.logInfo).not.toHaveBeenCalled();
  });

  it('keeps the terminal done result when it arrives while stopping a long silent recording', async () => {
    const drain = deferred<void>();
    const h = mount({ drainBufferedAudio: () => drain.promise });
    await act(async () => { expect(h.hook.result.current.start()).toBe(true); });
    appendSilence(h, 9_000);
    let stopping!: Promise<boolean>;
    await act(async () => { stopping = h.hook.result.current.stop(); });
    h.emit({ type: 'state', runId: 'ask-run', state: 'done' });
    expect(h.hook.result.current.state).toBe('done');
    await act(async () => {
      drain.resolve();
      expect(await stopping).toBe(true);
    });
    expect(h.hook.result.current.state).toBe('done');
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(mocks.logInfo).not.toHaveBeenCalled();
    expect(mocks.logWarn).not.toHaveBeenCalled();
  });

  it('does not log a silent stop when startup guards fail while stop is waiting for start', async () => {
    const guards = deferred<StartGuardsResult>();
    const h = mount({ startGuards: () => guards.promise });
    await act(async () => { expect(h.hook.result.current.start()).toBe(true); });
    let stopping!: Promise<boolean>;
    await act(async () => { stopping = h.hook.result.current.stop(); });
    await act(async () => {
      guards.resolve({
        ok: false,
        permission: { ok: false, status: 'denied', error: 'microphone denied' },
        readiness: { ok: true },
      } as unknown as StartGuardsResult);
      expect(await stopping).toBe(false);
    });
    expect(h.hook.result.current.state).toBe('error');
    expect(h.stop).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.logInfo).not.toHaveBeenCalled();
    expect(mocks.logWarn).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: 'long_silent_recording' }),
    );
  });

  it.each(['cancel', 'unmount'] as const)('ignores a late long silent cancel reply after %s', async (action) => {
    const cancelReply = deferred<{ ok: true }>();
    const cancelStarted = deferred<void>();
    const h = mount({
      cancel: () => {
        cancelStarted.resolve();
        return cancelReply.promise;
      },
    });
    await act(async () => { expect(h.hook.result.current.start()).toBe(true); });
    appendSilence(h, 9_000);
    let stopping!: Promise<boolean>;
    await act(async () => {
      stopping = h.hook.result.current.stop();
      await cancelStarted.promise;
    });
    if (action === 'cancel') {
      await act(async () => { await h.hook.result.current.cancel(); });
      expect(h.hook.result.current.state).toBe('idle');
    } else {
      h.hook.unmount();
    }
    await act(async () => {
      cancelReply.resolve({ ok: true });
      expect(await stopping).toBe(false);
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
    if (action === 'cancel') {
      expect(h.hook.result.current.state).toBe('idle');
      expect(h.hook.result.current.lastError).toBeNull();
    }
  });
});
