// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WakeWordDetection } from '../../../../../shared/wakeWordIpc';
import { WakeWordRuntime } from '../WakeWordRuntime';
import { sendVoiceCallCommand, useVoiceCallSlot } from '../voiceCallStore';

const wake = vi.hoisted(() => ({
  detected: null as ((detection: WakeWordDetection) => void) | null,
  capture: null as ((command: { enabled: boolean }) => void) | null,
  engines: [] as Array<{
    options: { onInterrupted?: () => void };
    stopped: boolean;
  }>,
  reportCaptureError: vi.fn(),
  reportTiming: vi.fn(),
}));

vi.mock('../voiceCallStore', () => ({
  sendVoiceCallCommand: vi.fn(async () => true),
  useVoiceCallSlot: vi.fn(() => null),
  useVoiceCallStatus: vi.fn(() => null),
  useVoiceCallSummary: vi.fn(() => ({ open: false, botName: null, deviceId: null, sessionId: null, callId: null })),
}));
vi.mock('../voiceConfiguration', () => ({
  readVoiceCallConfiguration: vi.fn(async () => ({ selection: { modelId: 'realtime' } })),
}));
vi.mock('@/hooks/useVoiceInputSettings', () => ({
  getVoiceInputSettings: () => ({ microphoneDeviceId: null }),
}));
vi.mock('@/voice-input/WebMicAudioEngine', () => ({
  WebMicAudioEngine: class {
    options: { onInterrupted?: () => void };
    stopped = false;
    constructor(options: { onInterrupted?: () => void }) {
      this.options = options;
      wake.engines.push(this);
    }
    onPcm16k() {}
    async start() {}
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
        <Route path="*" element={<><WakeWordRuntime /><LocationProbe /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  wake.detected = null;
  wake.capture = null;
  wake.engines.length = 0;
  wake.reportCaptureError.mockClear();
  wake.reportTiming.mockClear();
  vi.mocked(sendVoiceCallCommand).mockClear();
  vi.mocked(useVoiceCallSlot).mockReturnValue(null);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    wakeWord: {
      getStatus: async () => ({
        enabled: true,
        listening: false,
        supported: true,
        phraseCount: 1,
        unresolved: [],
        error: null,
      }),
      onStatus: () => () => undefined,
      onCapture: (callback: (command: { enabled: boolean }) => void) => {
        wake.capture = callback;
        return () => { wake.capture = null; };
      },
      onDetected: (callback: (detection: WakeWordDetection) => void) => {
        wake.detected = callback;
        return () => { wake.detected = null; };
      },
      sendAudio: vi.fn(),
      reportCaptureError: wake.reportCaptureError,
      reportTiming: wake.reportTiming,
    },
  };
});

describe('WakeWordRuntime', () => {
  it('opens the detected companion session and starts the call once the composer slot is ready', async () => {
    const view = renderRuntime();
    const detection: WakeWordDetection = {
      bot: { id: 'bot-1', name: '小明', kind: 'companion' },
      sessionId: 'session-1',
      phrase: 'hi 小明',
      detectedAt: 1000,
    };
    await act(async () => {
      wake.detected?.(detection);
    });
    expect(screen.getByTestId('path').textContent).toBe('/bots/bot-1/session/session-1');
    expect(sendVoiceCallCommand).not.toHaveBeenCalled();

    vi.mocked(useVoiceCallSlot).mockReturnValue({
      element: document.createElement('div'),
      openTask: () => undefined,
      blocked: false,
    });
    await act(async () => {
      view.rerender(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="*" element={<><WakeWordRuntime /><LocationProbe /></>} />
          </Routes>
        </MemoryRouter>,
      );
    });

    expect(sendVoiceCallCommand).toHaveBeenCalledWith({
      type: 'start',
      sessionId: 'session-1',
      bot: { id: 'bot-1', name: '小明', kind: 'companion' },
    });
    expect(wake.reportTiming).not.toHaveBeenCalled();
  });

  it('reports an interruption and restarts capture on the next enable command', async () => {
    renderRuntime();
    await act(async () => {
      wake.capture?.({ enabled: true });
    });
    expect(wake.engines).toHaveLength(1);

    await act(async () => {
      wake.engines[0].options.onInterrupted?.();
    });
    expect(wake.engines[0].stopped).toBe(true);
    expect(wake.reportCaptureError).toHaveBeenCalledWith('interrupted');

    await act(async () => {
      wake.capture?.({ enabled: true });
    });
    expect(wake.engines).toHaveLength(2);
  });
});
