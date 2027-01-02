// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { VoiceCallStatus } from '../../../../../shared/voiceConversation';
import type { WakeWordDetection } from '../../../../../shared/wakeWordIpc';
import { WakeWordRuntime } from '../WakeWordRuntime';
import { readVoiceCallConfiguration } from '../voiceConfiguration';
import {
  getVoiceCallStatus,
  sendVoiceCallCommand,
  useVoiceCallSlot,
  useVoiceCallStatus,
} from '../voiceCallStore';
import { toast } from '@/lib/toast';

const wake = vi.hoisted(() => ({
  detected: null as ((detection: WakeWordDetection) => void) | null,
  capture: null as ((command: { enabled: boolean; epoch: number }) => void) | null,
  triggerError: null as ((error: { botId: string; reason: 'no_target' | 'error' }) => void) | null,
  engines: [] as Array<{
    options: { deviceId?: string; onInterrupted?: () => void };
    stopped: boolean;
    resolveStart: (() => void) | null;
    rejectStart: ((error: Error) => void) | null;
    emitPcm: (pcm: ArrayBuffer) => void;
  }>,
  deferStart: false,
  settingsChanged: null as
    ((snapshot: { settings: { microphoneDeviceId: string | null } }) => void) | null,
  microphoneDeviceId: null as string | null,
  reportCaptureError: vi.fn(),
  reportTiming: vi.fn(),
  sendAudio: vi.fn(),
}));

vi.mock('../voiceCallStore', () => ({
  getVoiceCallStatus: vi.fn(() => null),
  sendVoiceCallCommand: vi.fn(async () => true),
  useVoiceCallSlot: vi.fn(() => null),
  useVoiceCallStatus: vi.fn(() => null),
  useVoiceCallSummary: vi.fn(() => ({
    open: false,
    botName: null,
    deviceId: null,
    sessionId: null,
    callId: null,
  })),
}));
vi.mock('../voiceConfiguration', () => ({
  readVoiceCallConfiguration: vi.fn(async () => ({ selection: { modelId: 'realtime' } })),
}));
vi.mock('@/hooks/useVoiceInputSettings', () => ({
  getVoiceInputSettings: () => ({ microphoneDeviceId: wake.microphoneDeviceId }),
  subscribeVoiceInputSettings: (
    callback: (settings: { microphoneDeviceId: string | null }) => void,
  ) => {
    wake.settingsChanged = (snapshot) => callback(snapshot.settings);
    return () => {
      wake.settingsChanged = null;
    };
  },
}));
vi.mock('@/voice-input/WebMicAudioEngine', () => ({
  WebMicAudioEngine: class {
    options: { deviceId?: string; onInterrupted?: () => void };
    stopped = false;
    resolveStart: (() => void) | null = null;
    rejectStart: ((error: Error) => void) | null = null;
    private pcmListener: ((chunk: { pcm16k: ArrayBuffer }) => void) | null = null;
    constructor(options: { deviceId?: string; onInterrupted?: () => void }) {
      this.options = options;
      wake.engines.push(this);
    }
    onPcm16k(listener: (chunk: { pcm16k: ArrayBuffer }) => void) {
      this.pcmListener = listener;
    }
    emitPcm(pcm: ArrayBuffer) {
      this.pcmListener?.({ pcm16k: pcm });
    }
    start() {
      if (!wake.deferStart) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        this.resolveStart = () => {
          this.resolveStart = null;
          this.rejectStart = null;
          resolve();
        };
        this.rejectStart = (error: Error) => {
          this.resolveStart = null;
          this.rejectStart = null;
          reject(error);
        };
      });
    }
    async stop() {
      this.stopped = true;
    }
  },
}));
vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn(), error: vi.fn(), success: vi.fn() } }));

function LocationProbe() {
  return <span data-testid="path">{useLocation().pathname}</span>;
}

function renderRuntime() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route
          path="*"
          element={
            <>
              <WakeWordRuntime />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  wake.detected = null;
  wake.capture = null;
  wake.triggerError = null;
  wake.settingsChanged = null;
  wake.microphoneDeviceId = null;
  wake.engines.length = 0;
  wake.deferStart = false;
  wake.reportCaptureError.mockClear();
  wake.reportTiming.mockClear();
  wake.sendAudio.mockClear();
  vi.mocked(sendVoiceCallCommand).mockClear();
  vi.mocked(getVoiceCallStatus).mockReturnValue(null);
  vi.mocked(toast.warning).mockClear();
  vi.mocked(useVoiceCallSlot).mockReturnValue(null);
  vi.mocked(useVoiceCallStatus).mockReturnValue(null);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    wakeWord: {
      getStatus: async () => ({
        enabled: true,
        listening: false,
        epoch: 0,
        supported: true,
        phraseCount: 1,
        unresolved: [],
        error: null,
      }),
      onStatus: () => () => undefined,
      onCapture: (callback: (command: { enabled: boolean; epoch: number }) => void) => {
        wake.capture = callback;
        return () => {
          wake.capture = null;
        };
      },
      onDetected: (callback: (detection: WakeWordDetection) => void) => {
        wake.detected = callback;
        return () => {
          wake.detected = null;
        };
      },
      onTriggerError: (callback: (error: { botId: string; reason: 'no_target' | 'error' }) => void) => {
        wake.triggerError = callback;
        return () => {
          wake.triggerError = null;
        };
      },
      sendAudio: wake.sendAudio,
      reportCaptureError: wake.reportCaptureError,
      reportTiming: wake.reportTiming,
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
});

const readySlot = () => ({
  element: document.createElement('div'),
  openTask: () => undefined,
  blocked: false,
});

const rerenderRuntime = (view: ReturnType<typeof renderRuntime>) =>
  view.rerender(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route
          path="*"
          element={
            <>
              <WakeWordRuntime />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );

const detection: WakeWordDetection = {
  bot: { id: 'bot-1', name: '小明', kind: 'companion' },
  sessionId: 'session-1',
  phrase: 'hi 小明',
  detectedAt: 1000,
  epoch: 1,
};

const makeCallStatus = (
  phase: VoiceCallStatus['state']['phase'],
  overrides: Partial<VoiceCallStatus> = {},
): VoiceCallStatus => ({
  open: true,
  bot: detection.bot,
  sessionId: detection.sessionId,
  callId: 'call-1',
  state: {
    phase,
    transcript: '',
    unsent: '',
    level: 0,
    error: null,
    muted: false,
    microphonePending: false,
    microphoneError: false,
    speakerFiltered: false,
    exitCountdown: null,
  },
  loading: false,
  blocked: false,
  configurationError: false,
  questionPending: false,
  questionElsewhere: false,
  ...overrides,
});

describe('WakeWordRuntime', () => {
  it('shows a no-target warning when the main process reports a trigger failure', async () => {
    renderRuntime();
    await act(async () => {
      wake.triggerError?.({ botId: 'bot-1', reason: 'no_target' });
    });
    expect(toast.warning).toHaveBeenCalledWith('bots.wakeWord.errors.noTarget');
  });

  it('opens the detected companion session and starts the call once the composer slot is ready', async () => {
    const view = renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    expect(screen.getByTestId('path').textContent).toBe('/bots/bot-1/session/session-1');
    expect(sendVoiceCallCommand).not.toHaveBeenCalled();

    vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
    await act(async () => {
      rerenderRuntime(view);
    });

    expect(sendVoiceCallCommand).toHaveBeenCalledWith({
      type: 'start',
      sessionId: 'session-1',
      bot: { id: 'bot-1', name: '小明', kind: 'companion' },
      wakeEpoch: 1,
    });
    expect(wake.reportTiming).not.toHaveBeenCalled();
  });

  it('reports an interruption and restarts capture on the next enable command', async () => {
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    expect(wake.engines).toHaveLength(1);

    await act(async () => {
      wake.engines[0].options.onInterrupted?.();
    });
    expect(wake.engines[0].stopped).toBe(true);
    expect(wake.reportCaptureError).toHaveBeenCalledWith('interrupted', 1);

    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    expect(wake.engines).toHaveLength(2);
  });

  it('tags a microphone start failure with the active capture epoch', async () => {
    wake.deferStart = true;
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 5 });
    });
    expect(wake.engines).toHaveLength(1);

    await act(async () => {
      wake.engines[0].rejectStart?.(new Error('denied'));
      await Promise.resolve();
    });
    expect(wake.reportCaptureError).toHaveBeenCalledWith('denied', 5);
  });

  it('restarts capture on the newly selected microphone', async () => {
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    expect(wake.engines).toHaveLength(1);
    expect(wake.engines[0].options.deviceId).toBeUndefined();

    await act(async () => {
      wake.microphoneDeviceId = 'mic-2';
      wake.settingsChanged?.({ settings: { microphoneDeviceId: 'mic-2' } });
    });
    expect(wake.engines[0].stopped).toBe(true);
    expect(wake.engines).toHaveLength(2);
    expect(wake.engines[1].options.deviceId).toBe('mic-2');

    await act(async () => {
      wake.settingsChanged?.({ settings: { microphoneDeviceId: 'mic-2' } });
    });
    expect(wake.engines).toHaveLength(2);
  });

  it('starts capture on the changed microphone only once capture is enabled', async () => {
    renderRuntime();
    await act(async () => {
      wake.microphoneDeviceId = 'mic-2';
      wake.settingsChanged?.({ settings: { microphoneDeviceId: 'mic-2' } });
    });
    expect(wake.engines).toHaveLength(0);

    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    expect(wake.engines).toHaveLength(1);
    expect(wake.engines[0].options.deviceId).toBe('mic-2');
  });

  it('tags audio with the latest capture epoch and stops sending while disabled', async () => {
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 7 });
    });
    expect(wake.engines).toHaveLength(1);

    const first = new ArrayBuffer(4);
    wake.engines[0].emitPcm(first);
    expect(wake.sendAudio).toHaveBeenCalledWith(first, 7);

    await act(async () => {
      wake.capture?.({ enabled: false, epoch: 8 });
    });
    const stale = new ArrayBuffer(4);
    wake.engines[0].emitPcm(stale);
    expect(wake.sendAudio).toHaveBeenCalledTimes(1);

    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 9 });
    });
    wake.engines[0].emitPcm(stale);
    expect(wake.sendAudio).toHaveBeenCalledTimes(1);
    const fresh = new ArrayBuffer(4);
    wake.engines[1].emitPcm(fresh);
    expect(wake.sendAudio).toHaveBeenLastCalledWith(fresh, 9);
  });

  it('restores an active listener with the capture epoch from status', async () => {
    (window as unknown as { electronAPI: { wakeWord: { getStatus: () => Promise<unknown> } } })
      .electronAPI.wakeWord.getStatus = async () => ({
        enabled: true,
        listening: true,
        epoch: 7,
        supported: true,
        phraseCount: 1,
        unresolved: [],
        error: null,
      });
    renderRuntime();
    await act(async () => {
      await Promise.resolve();
    });
    expect(wake.engines).toHaveLength(1);

    const chunk = new ArrayBuffer(4);
    wake.engines[0].emitPcm(chunk);
    expect(wake.sendAudio).toHaveBeenCalledWith(chunk, 7);
  });

  it('ignores a mount-time status snapshot superseded by a capture command', async () => {
    let resolveStatus: ((status: unknown) => void) | undefined;
    (window as unknown as { electronAPI: { wakeWord: { getStatus: () => Promise<unknown> } } })
      .electronAPI.wakeWord.getStatus = () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        });
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: false, epoch: 4 });
    });
    await act(async () => {
      resolveStatus?.({
        enabled: true,
        listening: true,
        epoch: 3,
        supported: true,
        phraseCount: 1,
        unresolved: [],
        error: null,
      });
      await Promise.resolve();
    });
    expect(wake.engines).toHaveLength(0);
  });

  it('keeps the capture command epoch when a late status snapshot is older', async () => {
    let resolveStatus: ((status: unknown) => void) | undefined;
    (window as unknown as { electronAPI: { wakeWord: { getStatus: () => Promise<unknown> } } })
      .electronAPI.wakeWord.getStatus = () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        });
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 4 });
    });
    expect(wake.engines).toHaveLength(1);
    await act(async () => {
      resolveStatus?.({
        enabled: true,
        listening: true,
        epoch: 3,
        supported: true,
        phraseCount: 1,
        unresolved: [],
        error: null,
      });
      await Promise.resolve();
    });
    expect(wake.engines).toHaveLength(1);
    const chunk = new ArrayBuffer(4);
    wake.engines[0].emitPcm(chunk);
    expect(wake.sendAudio).toHaveBeenCalledWith(chunk, 4);
  });

  it('stops an in-flight microphone start when capture is disabled', async () => {
    wake.deferStart = true;
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    expect(wake.engines).toHaveLength(1);
    expect(wake.engines[0].stopped).toBe(false);

    await act(async () => {
      wake.capture?.({ enabled: false, epoch: 2 });
    });
    expect(wake.engines[0].stopped).toBe(true);

    await act(async () => {
      wake.engines[0].resolveStart?.();
      await Promise.resolve();
    });
    expect(wake.engines[0].stopped).toBe(true);
    expect(wake.reportCaptureError).not.toHaveBeenCalled();

    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    expect(wake.engines).toHaveLength(1);
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 2 });
    });
    expect(wake.engines).toHaveLength(2);
    await act(async () => {
      wake.engines[1].resolveStart?.();
      await Promise.resolve();
    });
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 2 });
    });
    expect(wake.engines).toHaveLength(2);
  });

  it('restarts capture when an enabled command advances the capture epoch', async () => {
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    expect(wake.engines).toHaveLength(1);

    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 2 });
    });
    expect(wake.engines[0].stopped).toBe(true);
    expect(wake.engines).toHaveLength(2);

    const chunk = new ArrayBuffer(4);
    wake.engines[1].emitPcm(chunk);
    expect(wake.sendAudio).toHaveBeenLastCalledWith(chunk, 2);
  });

  it('stops an in-flight microphone start when the selected microphone changes', async () => {
    wake.deferStart = true;
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    expect(wake.engines).toHaveLength(1);

    await act(async () => {
      wake.microphoneDeviceId = 'mic-2';
      wake.settingsChanged?.({ settings: { microphoneDeviceId: 'mic-2' } });
    });
    expect(wake.engines[0].stopped).toBe(true);
    expect(wake.engines).toHaveLength(2);
    expect(wake.engines[1].options.deviceId).toBe('mic-2');

    await act(async () => {
      wake.engines[0].resolveStart?.();
      await Promise.resolve();
    });
    expect(wake.engines[0].stopped).toBe(true);
    expect(wake.engines[1].stopped).toBe(false);
  });

  it('stops capture on a disabled capture command and tags audio with its epoch', async () => {
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 12 });
    });
    expect(wake.engines).toHaveLength(1);
    const first = new ArrayBuffer(4);
    wake.engines[0].emitPcm(first);
    expect(wake.sendAudio).toHaveBeenCalledWith(first, 12);

    await act(async () => {
      wake.capture?.({ enabled: false, epoch: 13 });
    });
    expect(wake.engines[0].stopped).toBe(true);
    const second = new ArrayBuffer(4);
    wake.engines[0].emitPcm(second);
    expect(wake.sendAudio).toHaveBeenCalledTimes(1);
  });

  it('cancels a timed-out wake attempt before it starts a call', async () => {
    vi.useFakeTimers();
    let resolveConfiguration:
      ((value: Awaited<ReturnType<typeof readVoiceCallConfiguration>>) => void) | undefined;
    vi.mocked(readVoiceCallConfiguration).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveConfiguration = resolve;
      }),
    );
    const view = renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
    await act(async () => {
      rerenderRuntime(view);
    });
    await act(async () => {
      vi.advanceTimersByTime(8000);
    });
    await act(async () => {
      resolveConfiguration?.({
        selection: {
          mode: 'realtime',
          providerId: 'xd',
          modelId: 'realtime',
          voice: 'v',
          protocol: 'openai-realtime',
        },
        sentencePlayback: true,
        openingGreeting: true,
      });
      await Promise.resolve();
    });
    expect(sendVoiceCallCommand).not.toHaveBeenCalled();
  });

  it('cancels a pending wake attempt when the runtime unmounts', async () => {
    let resolveConfiguration:
      ((value: Awaited<ReturnType<typeof readVoiceCallConfiguration>>) => void) | undefined;
    vi.mocked(readVoiceCallConfiguration).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveConfiguration = resolve;
      }),
    );
    const view = renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
    await act(async () => {
      rerenderRuntime(view);
    });
    await act(async () => {
      view.unmount();
    });
    await act(async () => {
      resolveConfiguration?.({
        selection: {
          mode: 'realtime',
          providerId: 'xd',
          modelId: 'realtime',
          voice: 'v',
          protocol: 'openai-realtime',
        },
        sentencePlayback: true,
        openingGreeting: true,
      });
      await Promise.resolve();
    });
    expect(sendVoiceCallCommand).not.toHaveBeenCalled();
  });

  it('cancels a queued wake attempt when capture is disabled before configuration resolves', async () => {
    let resolveConfiguration:
      ((value: Awaited<ReturnType<typeof readVoiceCallConfiguration>>) => void) | undefined;
    vi.mocked(readVoiceCallConfiguration).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveConfiguration = resolve;
      }),
    );
    const view = renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
    await act(async () => {
      rerenderRuntime(view);
    });
    await act(async () => {
      wake.capture?.({ enabled: false, epoch: 2 });
    });
    await act(async () => {
      resolveConfiguration?.({
        selection: {
          mode: 'realtime',
          providerId: 'xd',
          modelId: 'realtime',
          voice: 'v',
          protocol: 'openai-realtime',
        },
        sentencePlayback: true,
        openingGreeting: true,
      });
      await Promise.resolve();
    });
    expect(sendVoiceCallCommand).not.toHaveBeenCalled();
  });

  it('reports the awakened call timing only for the matched call', async () => {
    const view = renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
    await act(async () => {
      rerenderRuntime(view);
    });
    expect(sendVoiceCallCommand).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.mocked(useVoiceCallStatus).mockReturnValue(makeCallStatus('connecting'));
      rerenderRuntime(view);
    });
    expect(wake.reportTiming).not.toHaveBeenCalled();

    await act(async () => {
      vi.mocked(useVoiceCallStatus).mockReturnValue(makeCallStatus('listening'));
      rerenderRuntime(view);
    });
    expect(wake.reportTiming).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: detection.sessionId, connectedAt: expect.any(Number) }),
    );
  });

  it('discards the pending wake timing when the awakened call fails', async () => {
    const view = renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
    await act(async () => {
      rerenderRuntime(view);
    });
    await act(async () => {
      vi.mocked(useVoiceCallStatus).mockReturnValue(makeCallStatus('error'));
      rerenderRuntime(view);
    });
    expect(wake.reportTiming).toHaveBeenCalledTimes(1);
    expect(wake.reportTiming).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: detection.sessionId, startAccepted: true }),
    );
    expect(wake.reportTiming.mock.calls[0][0].connectedAt).toBeUndefined();
  });

  it('discards the pending wake timing once the awakened call closes', async () => {
    const view = renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
    await act(async () => {
      rerenderRuntime(view);
    });
    await act(async () => {
      vi.mocked(useVoiceCallStatus).mockReturnValue(makeCallStatus('connecting'));
      rerenderRuntime(view);
    });
    expect(wake.reportTiming).not.toHaveBeenCalled();

    await act(async () => {
      vi.mocked(useVoiceCallStatus).mockReturnValue(makeCallStatus('connecting', { open: false }));
      rerenderRuntime(view);
    });
    expect(wake.reportTiming).toHaveBeenCalledTimes(1);
    expect(wake.reportTiming.mock.calls[0][0].connectedAt).toBeUndefined();

    await act(async () => {
      vi.mocked(useVoiceCallStatus).mockReturnValue(makeCallStatus('listening'));
      rerenderRuntime(view);
    });
    expect(wake.reportTiming).toHaveBeenCalledTimes(1);
  });

  it('does not attribute an unrelated call to the awakened companion', async () => {
    const view = renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
    await act(async () => {
      rerenderRuntime(view);
    });
    await act(async () => {
      vi.mocked(useVoiceCallStatus).mockReturnValue(
        makeCallStatus('listening', {
          bot: { id: 'bot-2', name: '小红', kind: 'companion' },
          sessionId: 'session-2',
          callId: 'call-2',
        }),
      );
      rerenderRuntime(view);
    });
    expect(wake.reportTiming).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: detection.sessionId, startAccepted: true }),
    );
    expect(wake.reportTiming.mock.calls[0][0].connectedAt).toBeUndefined();
  });

  it('warns instead of switching when another active call is not sleeping', async () => {
    vi.mocked(useVoiceCallStatus).mockReturnValue(makeCallStatus('listening'));
    vi.mocked(getVoiceCallStatus).mockReturnValue(makeCallStatus('listening'));
    renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    expect(toast.warning).toHaveBeenCalledWith('bots.wakeWord.errors.busy');
    expect(sendVoiceCallCommand).not.toHaveBeenCalled();
    expect(screen.getByTestId('path').textContent).toBe('/');
  });

  it('resumes the same companion call when it is sleeping', async () => {
    const sleeping = makeCallStatus('sleeping');
    vi.mocked(useVoiceCallStatus).mockReturnValue(sleeping);
    vi.mocked(getVoiceCallStatus).mockReturnValue(sleeping);
    const view = renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
      wake.detected?.(detection);
    });
    expect(screen.getByTestId('path').textContent).toBe('/bots/bot-1/session/session-1');
    expect(sendVoiceCallCommand).toHaveBeenCalledTimes(1);
    expect(sendVoiceCallCommand).toHaveBeenCalledWith({
      type: 'resume',
      sessionId: 'session-1',
      wakeEpoch: 1,
    });
    expect(sendVoiceCallCommand).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'start' }),
    );

    await act(async () => {
      vi.mocked(useVoiceCallStatus).mockReturnValue(makeCallStatus('listening'));
      rerenderRuntime(view);
    });
    expect(wake.reportTiming).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: detection.sessionId,
        connectedAt: expect.any(Number),
      }),
    );
  });

  it('does not resume a sleeping call when wake capture is disabled before the resume runs', async () => {
    const sleeping = makeCallStatus('sleeping');
    vi.mocked(useVoiceCallStatus).mockReturnValue(sleeping);
    vi.mocked(getVoiceCallStatus).mockReturnValue(sleeping);
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    await act(async () => {
      wake.detected?.(detection);
      wake.capture?.({ enabled: false, epoch: 2 });
    });
    expect(sendVoiceCallCommand).not.toHaveBeenCalled();
  });

  it('resumes a sleeping call only for a detection from the current capture epoch', async () => {
    const sleeping = makeCallStatus('sleeping');
    vi.mocked(useVoiceCallStatus).mockReturnValue(sleeping);
    vi.mocked(getVoiceCallStatus).mockReturnValue(sleeping);
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 5 });
    });
    await act(async () => {
      wake.detected?.(detection);
    });
    expect(sendVoiceCallCommand).not.toHaveBeenCalled();
  });

  it('keeps the sleeping call when a refreshed capture epoch makes the pending resume obsolete', async () => {
    const sleeping = makeCallStatus('sleeping');
    vi.mocked(useVoiceCallStatus).mockReturnValue(sleeping);
    vi.mocked(getVoiceCallStatus).mockReturnValue(sleeping);
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 1 });
    });
    vi.mocked(sendVoiceCallCommand).mockResolvedValueOnce(false);
    await act(async () => {
      wake.detected?.(detection);
    });
    await act(async () => {
      wake.capture?.({ enabled: true, epoch: 2 });
      await Promise.resolve();
    });
    expect(sendVoiceCallCommand).toHaveBeenCalledExactlyOnceWith({
      type: 'resume',
      sessionId: 'session-1',
      wakeEpoch: 1,
    });
    expect(vi.mocked(sendVoiceCallCommand).mock.calls.map((call) => call[0].type)).not.toContain('end');
    expect(vi.mocked(sendVoiceCallCommand).mock.calls.map((call) => call[0].type)).not.toContain('start');
  });

  describe('wake handoff', () => {
    const sleeping = makeCallStatus('sleeping', {
      bot: { id: 'bot-2', name: '小红', kind: 'companion' },
      sessionId: 'session-2',
      callId: 'call-2',
    });
    const closing = { ...sleeping, open: false };
    const publish = (status: VoiceCallStatus | null) => {
      vi.mocked(useVoiceCallStatus).mockReturnValue(status);
      vi.mocked(getVoiceCallStatus).mockReturnValue(status);
    };
    const beginHandoff = async () => {
      vi.useFakeTimers();
      publish(sleeping);
      vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
      const view = renderRuntime();
      await act(async () => {
        wake.capture?.({ enabled: true, epoch: 1 });
        wake.detected?.(detection);
      });
      return async (status: VoiceCallStatus | null) => {
        publish(status);
        await act(async () => { rerenderRuntime(view); });
      };
    };

    it.each(['1', '3'])('waits for release when another detection targets bot-%s during teardown', async (id) => {
      const update = await beginHandoff();
      await update(closing);
      const latest = {
        ...detection,
        bot: { ...detection.bot, id: `bot-${id}` },
        sessionId: `session-${id}`,
        detectedAt: 5000,
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4000);
        wake.detected?.(latest);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(8500); });
      expect(sendVoiceCallCommand).toHaveBeenCalledExactlyOnceWith({
        type: 'end', sessionId: sleeping.sessionId, wakeEpoch: 1,
      });
      expect(toast.warning).not.toHaveBeenCalled();
      await update(null);
      await update(null);
      expect(sendVoiceCallCommand).toHaveBeenCalledTimes(2);
      expect(sendVoiceCallCommand).toHaveBeenLastCalledWith({
        type: 'start', sessionId: latest.sessionId, bot: latest.bot, wakeEpoch: 1,
      });
    });

    it('does not bypass teardown after a capture restart or revive the target after timeout', async () => {
      const update = await beginHandoff();
      await update(closing);
      await act(async () => {
        wake.capture?.({ enabled: false, epoch: 2 });
        wake.capture?.({ enabled: true, epoch: 3 });
        wake.detected?.({ ...detection, epoch: 3 });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
      await update(null);
      expect(sendVoiceCallCommand).toHaveBeenCalledTimes(1);
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith('bots.wakeWord.errors.noTarget');
    });

    it('drops a queued switch when the sleeping companion is woken instead', async () => {
      const update = await beginHandoff();
      await act(async () => {
        wake.detected?.({ ...detection, bot: sleeping.bot, sessionId: sleeping.sessionId });
      });
      await update(null);
      expect(vi.mocked(sendVoiceCallCommand).mock.calls.map(([command]) => command.type)).toEqual(['end', 'resume']);
    });

    it.each([true, false])('rechecks the host after configuration resolves (configured=%s)', async (configured) => {
      vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
      vi.mocked(readVoiceCallConfiguration).mockImplementationOnce(async () => {
        publish(closing);
        return {
          selection: configured
            ? { mode: 'realtime', providerId: 'xd', modelId: 'realtime', voice: 'v', protocol: 'openai-realtime' }
            : null,
          sentencePlayback: true,
          openingGreeting: true,
        };
      });
      renderRuntime();
      await act(async () => { wake.detected?.(detection); });
      expect(sendVoiceCallCommand).not.toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
    });
  });

  it('ends a sleeping call for another companion and starts the detected one after it closes', async () => {
    vi.useFakeTimers();
    const otherSleeping = makeCallStatus('sleeping', {
      bot: { id: 'bot-2', name: '小红', kind: 'companion' },
      sessionId: 'session-2',
      callId: 'call-2',
    });
    vi.mocked(useVoiceCallStatus).mockReturnValue(otherSleeping);
    vi.mocked(getVoiceCallStatus).mockReturnValue(otherSleeping);
    const view = renderRuntime();
    await act(async () => {
      wake.detected?.(detection);
    });
    expect(sendVoiceCallCommand).toHaveBeenCalledExactlyOnceWith({
      type: 'end',
      sessionId: 'session-2',
      wakeEpoch: 1,
    });

    vi.mocked(useVoiceCallSlot).mockReturnValue(readySlot());
    await act(async () => {
      rerenderRuntime(view);
    });
    expect(sendVoiceCallCommand).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'start' }),
    );

    const closing = makeCallStatus('sleeping', { open: false, sessionId: 'session-2' });
    vi.mocked(useVoiceCallStatus).mockReturnValue(closing);
    vi.mocked(getVoiceCallStatus).mockReturnValue(closing);
    await act(async () => { rerenderRuntime(view); });
    await act(async () => { await vi.advanceTimersByTimeAsync(4500); });
    expect(sendVoiceCallCommand).toHaveBeenCalledTimes(1);
    vi.mocked(useVoiceCallStatus).mockReturnValue(null);
    vi.mocked(getVoiceCallStatus).mockReturnValue(null);
    await act(async () => {
      rerenderRuntime(view);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(vi.mocked(sendVoiceCallCommand).mock.calls.map((call) => call[0].type)).toEqual(['end', 'start']);
    expect(sendVoiceCallCommand).toHaveBeenLastCalledWith({
      type: 'start',
      sessionId: 'session-1',
      bot: { id: 'bot-1', name: '小明', kind: 'companion' },
      wakeEpoch: 1,
    });
  });
});
