// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceInputRendererEvent } from '@cindy/voice-input-core';

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  settings: {
    language: 'auto',
    refinementEnabled: true,
    refinementInstructions: '',
    dictionaryEntries: [],
    muteSystemAudio: false,
    fastActivationEnabled: false,
    playInteractionSound: false,
    shortcut: '',
  },
  capture: vi.fn(),
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t, i18n: { language: 'zh-CN' } }) }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: mocks.logDebug, info: mocks.logInfo, warn: mocks.logWarn }) }));
vi.mock('@/hooks/useCodexAuth', () => ({
  useCodexAuth: () => ({
    state: { kind: 'unauthenticated' },
    reconnectCredentialScope: undefined,
    recoveryCheck: 'idle',
    refresh: vi.fn(),
    triggerLogin: vi.fn(),
  }),
  isChatGptConnectionConnected: () => false,
  useOwnedCodexLogin: () => vi.fn(),
  verifyCodexAuthRecovery: vi.fn(),
}));
vi.mock('@/hooks/useVoiceInputSettings', () => ({
  getVoiceInputSettings: () => mocks.settings,
  subscribeVoiceInputSettings: () => () => {},
  adviseAndRecordVoiceInputDictionaryLearning: vi.fn(),
}));
vi.mock('@/hooks/useVoiceInputUsageStats', () => ({
  recordVoiceInputUsage: vi.fn(),
  recordVoiceInputRefinementUsage: vi.fn(),
}));
vi.mock('../workletUrl', () => ({ getVoiceInputWorkletUrl: () => '' }));
vi.mock('../audioContextPool', () => ({ prewarmVoiceInputAudio: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../WebMicAudioEngine', () => ({
  WebMicAudioEngine: class {},
  disposeKeepAliveVoiceInputMicrophone: vi.fn().mockResolvedValue(undefined),
  isMicrophoneDeviceUnavailableError: () => false,
  isSelectedMicrophoneUnavailableError: () => false,
  prewarmVoiceInputBenchmarkFixture: vi.fn().mockResolvedValue(undefined),
  prewarmVoiceInputMicrophoneWithAutomaticFallback: vi.fn(),
}));
vi.mock('../captureSession', () => ({ startVoiceInputCaptureSession: mocks.capture }));
vi.mock('../startGuards', () => ({
  requestRendererMicrophonePermission: vi.fn(),
  resolveVoiceInputStartGuards: async () => ({
    ok: true,
    permission: { ok: true },
    accessibility: { ok: true },
    readiness: { ok: true },
  }),
}));
vi.mock('../useVoiceInputOverlayDrag', () => ({ useVoiceInputOverlayDrag: () => ({}) }));
vi.mock('../VoiceInputMicWaveIcon', () => ({ VoiceInputMicWaveIcon: () => null }));

import { VoiceInputOverlay } from '../VoiceInputOverlay';

function submitted(runId: string, text: string): VoiceInputRendererEvent {
  return {
    type: 'submitted',
    runId,
    text,
    segment: {
      id: `${runId}-segment`,
      source: 'mic',
      status: 'submitted',
      text,
      updatedAt: 0,
    },
  };
}

async function flushAsync(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function mountOverlay() {
  let command!: (value: { type: 'start' | 'submit' } | { type: 'cancel'; restorePasteTarget?: boolean }) => void;
  let receive!: (value: VoiceInputRendererEvent) => void;
  mocks.capture.mockImplementation(async (captureOptions: {
    setEngine: (engine: { stop: () => Promise<void>; drainBufferedAudio: () => Promise<void> }) => void;
    onCaptureReady?: () => void;
    onSoundDetected?: () => void;
  }) => {
    const engine = {
      stop: vi.fn().mockResolvedValue(undefined),
      drainBufferedAudio: vi.fn().mockResolvedValue(undefined),
    };
    captureOptions.setEngine(engine);
    captureOptions.onCaptureReady?.();
    captureOptions.onSoundDetected?.();
    return { ok: true, drainPendingChunks: vi.fn() };
  });

  let run = 0;
  const api = {
    supportsGlobalShortcut: true,
    onGlobalOverlayCommand: vi.fn((listener: typeof command) => {
      command = listener;
      return () => {};
    }),
    onEvent: vi.fn((listener: typeof receive) => {
      receive = listener;
      return () => {};
    }),
    onDictionaryLearningEvidence: vi.fn(() => () => {}),
    notifyGlobalOverlayReady: vi.fn(),
    prewarm: vi.fn().mockResolvedValue(undefined),
    getReadiness: vi.fn().mockResolvedValue({ ok: true }),
    showGlobalOverlay: vi.fn().mockResolvedValue({ ok: true }),
    start: vi.fn().mockImplementation(async () => ({ ok: true, runId: `run-${++run}` })),
    stop: vi.fn().mockResolvedValue({ ok: true }),
    cancel: vi.fn().mockResolvedValue({ ok: true }),
    closeGlobalOverlay: vi.fn().mockResolvedValue({ ok: true }),
    muteSystemAudio: vi.fn().mockResolvedValue({ ok: true }),
    restoreSystemAudio: vi.fn().mockResolvedValue({ ok: true }),
    appendAudio: vi.fn(),
    drainAudioQueue: vi.fn().mockResolvedValue({ ok: true }),
    pasteIntoFocusedTarget: vi.fn().mockResolvedValue({ ok: true }),
    recordOverlayHistory: vi.fn().mockResolvedValue(null),
    updateOverlayHistory: vi.fn().mockResolvedValue(undefined),
  };
  const authGetState = vi.fn().mockResolvedValue({
    authenticated: false,
    errorReason: 'token_revoked',
    credentialScope: 'instance-isolated',
  });
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    voiceInput: api,
    maker: {
      auth: {
        getState: authGetState,
      },
    },
  });

  const view = render(<VoiceInputOverlay />);
  return {
    ...view,
    api,
    authGetState,
    command: (type: 'start' | 'submit' | 'cancel') => command({ type }),
    receive: (event: VoiceInputRendererEvent) => receive(event),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.capture.mockReset();
  mocks.logDebug.mockClear();
  mocks.logInfo.mockClear();
  mocks.logWarn.mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('VoiceInputOverlay with expired Codex refiner session', () => {
  it('pastes recognized text and closes even when auth-required flagged an expired Codex session, and does not stall on a second submit', async () => {
    const h = mountOverlay();
    await act(async () => {
      h.command('start');
      await flushAsync();
    });
    await act(async () => {
      h.receive({ type: 'auth-required', runId: 'run-1', provider: 'codex', reason: 'token_revoked' });
      await flushAsync();
    });
    await act(async () => {
      h.receive(submitted('run-1', '请把报告发给我'));
      await flushAsync();
    });
    await act(async () => {
      h.command('submit');
      await flushAsync();
      h.receive({ type: 'state', runId: 'run-1', state: 'done' });
      await flushAsync();
    });

    expect(h.authGetState).toHaveBeenCalledWith('codex');
    expect(h.api.pasteIntoFocusedTarget).toHaveBeenCalledExactlyOnceWith('请把报告发给我', '请把报告发给我');
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledExactlyOnceWith({ preservePasteTarget: true });

    await act(async () => {
      h.command('submit');
      await flushAsync();
    });

    expect(h.api.pasteIntoFocusedTarget).toHaveBeenCalledTimes(1);
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledTimes(2);
  });

  it('pastes recognized text when refinement is rejected due to an expired Codex session', async () => {
    const h = mountOverlay();
    await act(async () => {
      h.command('start');
      await flushAsync();
    });
    await act(async () => {
      h.receive(submitted('run-1', '今天下午三点开会'));
      await flushAsync();
    });
    await act(async () => {
      h.command('submit');
      await flushAsync();
      h.receive({
        type: 'timeline',
        runId: 'run-1',
        event: {
          type: 'refine_rejected',
          runId: 'run-1',
          at: 1,
          reason: 'token_revoked',
          basedOnText: '今天下午三点开会',
        },
      });
      await flushAsync();
      h.receive({ type: 'state', runId: 'run-1', state: 'done' });
      await flushAsync();
    });

    expect(h.api.pasteIntoFocusedTarget).toHaveBeenCalledExactlyOnceWith('今天下午三点开会', '今天下午三点开会');
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledExactlyOnceWith({ preservePasteTarget: true });
  });

  it('pastes recognized text normally when Codex authentication is valid', async () => {
    const h = mountOverlay();
    await act(async () => {
      h.command('start');
      await flushAsync();
    });
    await act(async () => {
      h.receive(submitted('run-1', '正常识别的文字'));
      await flushAsync();
    });
    await act(async () => {
      h.command('submit');
      await flushAsync();
      h.receive({ type: 'state', runId: 'run-1', state: 'done' });
      await flushAsync();
    });

    expect(h.authGetState).not.toHaveBeenCalled();
    expect(h.api.pasteIntoFocusedTarget).toHaveBeenCalledExactlyOnceWith('正常识别的文字', '正常识别的文字');
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledExactlyOnceWith({ preservePasteTarget: true });
  });

  it('does not paste or close when Codex auth is expired and no text was recognized', async () => {
    const h = mountOverlay();
    await act(async () => {
      h.command('start');
      await flushAsync();
    });
    await act(async () => {
      h.receive({ type: 'auth-required', runId: 'run-1', provider: 'codex', reason: 'token_revoked' });
      await flushAsync();
    });
    await act(async () => {
      h.command('submit');
      await flushAsync();
      h.receive({ type: 'state', runId: 'run-1', state: 'done' });
      await flushAsync();
    });

    expect(h.api.pasteIntoFocusedTarget).not.toHaveBeenCalled();
    expect(h.api.closeGlobalOverlay).not.toHaveBeenCalled();
  });
});
