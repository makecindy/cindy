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

function mount() {
  let onEvent: ((event: VoiceInputRendererEvent) => void) | undefined;
  let captureOptions: CaptureOptions | undefined;
  mocks.startVoiceInputCaptureSession.mockImplementationOnce(async (options: CaptureOptions & {
    setEngine: (engine: unknown) => void;
  }) => {
    captureOptions = options;
    options.setEngine({
      drainBufferedAudio: async () => undefined,
      stop: async () => undefined,
    });
    return { ok: true, drainPendingChunks: () => undefined };
  });
  const stop = vi.fn(async () => {
    queueMicrotask(() => onEvent?.({ type: 'state', runId: 'ask-run', state: 'done' }));
    return { ok: true };
  });
  const cancel = vi.fn(async () => ({ ok: true }));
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
  it('prompts to check the microphone and cancels the silent run after three seconds', async () => {
    const h = mount();
    await act(async () => { expect(h.hook.result.current.start()).toBe(true); });
    await act(async () => {
      for (let i = 0; i < 10; i += 1) h.capture().appendAudioChunk(chunk(i, true));
      for (let i = 0; i < 225; i += 1) h.capture().appendAudioChunk(chunk(10 + i));
    });
    let stopped: boolean | undefined;
    await act(async () => {
      void h.hook.result.current.stop().then((ok) => { stopped = ok; });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stopped).toBe(true);
    expect(h.hook.result.current.state).toBe('done');
    expect(h.hook.result.current.lastError).toBe('voiceInputOverlay.noSoundDetectedCheckMicrophone');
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
    await act(async () => {
      for (let i = 0; i < 10; i += 1) h.capture().appendAudioChunk(chunk(i, true));
      for (let i = 0; i < 25; i += 1) h.capture().appendAudioChunk(chunk(10 + i));
    });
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
      'silent recording ended without ASR finalization',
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
    await act(async () => {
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
    await act(async () => {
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
});
