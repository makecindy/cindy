// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FailedVoiceAudioAccumulator, type VoiceInputRendererEvent } from '@cindy/voice-input-core';
import type { PcmChunk } from '../WebMicAudioEngine';

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
  prompt: () => false,
  settings: { language: 'auto', refinementEnabled: false, refinementInstructions: '', dictionaryEntries: [], muteSystemAudio: true, fastActivationEnabled: false, playInteractionSound: false, shortcut: '' },
  capture: vi.fn(),
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t, i18n: { language: 'en-US' } }) }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: mocks.logDebug, info: mocks.logInfo, warn: mocks.logWarn }) }));
vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({ useCodexSessionExpiredPrompt: () => mocks.prompt, isCodexSessionExpiredError: () => false }));
vi.mock('@/hooks/useCodexAuth', () => ({ useCodexAuth: () => ({ state: { kind: 'disconnected' } }), isChatGptConnectionConnected: () => false }));
vi.mock('@/hooks/useVoiceInputSettings', () => ({ getVoiceInputSettings: () => mocks.settings, subscribeVoiceInputSettings: () => () => {}, adviseAndRecordVoiceInputDictionaryLearning: vi.fn() }));
vi.mock('@/hooks/useVoiceInputUsageStats', () => ({ recordVoiceInputUsage: vi.fn(), recordVoiceInputRefinementUsage: vi.fn() }));
vi.mock('../workletUrl', () => ({ getVoiceInputWorkletUrl: () => '' }));
vi.mock('../audioContextPool', () => ({ prewarmVoiceInputAudio: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../WebMicAudioEngine', () => ({ WebMicAudioEngine: class {}, disposeKeepAliveVoiceInputMicrophone: vi.fn().mockResolvedValue(undefined), isMicrophoneDeviceUnavailableError: () => false, isSelectedMicrophoneUnavailableError: () => false, prewarmVoiceInputBenchmarkFixture: vi.fn().mockResolvedValue(undefined), prewarmVoiceInputMicrophoneWithAutomaticFallback: vi.fn() }));
vi.mock('../captureSession', () => ({ startVoiceInputCaptureSession: mocks.capture }));
vi.mock('../startGuards', () => ({ requestRendererMicrophonePermission: vi.fn(), resolveVoiceInputStartGuards: async () => ({ ok: true, permission: { ok: true }, accessibility: { ok: true }, readiness: { ok: true } }) }));
vi.mock('../useVoiceInputOverlayDrag', () => ({ useVoiceInputOverlayDrag: () => ({}) }));
vi.mock('../VoiceInputMicWaveIcon', () => ({ VoiceInputMicWaveIcon: () => null }));

import { VoiceInputOverlay } from '../VoiceInputOverlay';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function draft(runId: string, text: string): VoiceInputRendererEvent {
  return { type: 'draft', runId, text, source: 'partial', segment: {
    id: `${runId}-segment`, source: 'mic', status: 'draft', text, updatedAt: 0,
  } };
}

function mount(options?: { platform?: string; supportsGlobalShortcut?: boolean; soundOnStart?: boolean }) {
  let command!: (value: { type: 'start' | 'submit' } | { type: 'cancel'; restorePasteTarget?: boolean }) => void;
  let receive!: (value: VoiceInputRendererEvent) => void;
  const engines: Array<{ stop: ReturnType<typeof vi.fn>; drainBufferedAudio: ReturnType<typeof vi.fn> }> = [];
  const captures: any[] = [];
  mocks.capture.mockImplementation(async (captureOptions) => {
    captures.push(captureOptions);
    const engine = { stop: vi.fn().mockResolvedValue(undefined), drainBufferedAudio: vi.fn().mockResolvedValue(undefined) };
    engines.push(engine);
    captureOptions.setEngine(engine);
    captureOptions.onCaptureReady?.();
    if (options?.soundOnStart !== false) captureOptions.onSoundDetected();
    return { ok: true, drainPendingChunks: vi.fn() };
  });
  let run = 0;
  const api = {
    supportsGlobalShortcut: options?.supportsGlobalShortcut ?? true,
    onGlobalOverlayCommand: vi.fn((listener) => { command = listener; return () => {}; }),
    onEvent: vi.fn((listener) => { receive = listener; return () => {}; }),
    onDictionaryLearningEvidence: vi.fn(() => () => {}),
    notifyGlobalOverlayReady: vi.fn(), prewarm: vi.fn().mockResolvedValue(undefined),
    getReadiness: vi.fn().mockResolvedValue({ ok: true }), showGlobalOverlay: vi.fn().mockResolvedValue({ ok: true }),
    start: vi.fn().mockImplementation(async () => ({ ok: true, runId: `run-${++run}` })),
    stop: vi.fn().mockResolvedValue({ ok: true }), cancel: vi.fn().mockResolvedValue({ ok: true }),
    closeGlobalOverlay: vi.fn().mockResolvedValue({ ok: true }),
    muteSystemAudio: vi.fn().mockResolvedValue({ ok: true }), restoreSystemAudio: vi.fn().mockResolvedValue({ ok: true }),
    appendAudio: vi.fn(), drainAudioQueue: vi.fn().mockResolvedValue({ ok: true }),
    pasteIntoFocusedTarget: vi.fn().mockResolvedValue({ ok: true }),
    recordOverlayHistory: vi.fn().mockResolvedValue(null),
    updateOverlayHistory: vi.fn().mockResolvedValue(undefined),
  };
  vi.stubGlobal('electronAPI', { platform: options?.platform ?? 'darwin', voiceInput: api });
  const view = render(<VoiceInputOverlay />);
  return {
    ...view,
    api,
    engines,
    captures,
    command: (type: 'start' | 'submit' | 'cancel', extra?: { restorePasteTarget?: boolean }) =>
      command(type === 'cancel' ? { type, ...extra } : { type }),
    receive: (event: VoiceInputRendererEvent) => receive(event),
  };
}

async function flushAsync(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function frame(index: number, options?: { startCueEchoWindow?: boolean }): PcmChunk {
  return {
    pcm16k: new Int16Array(640).buffer,
    trace: {
      capturedAt: index * 40,
      convertedAt: index * 40,
      chunkIndex: index,
      sampleRate: 16_000,
      durationMs: 40,
      ...(options?.startCueEchoWindow ? { startCueEchoWindow: true } : {}),
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.capture.mockReset();
  mocks.logDebug.mockClear();
  mocks.logInfo.mockClear();
  mocks.logWarn.mockClear();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('cached global overlay cancellation (#6656 / discussion_r4526952168)', () => {
  it('updates the history selected by Main even when refinement arrives before the record receipt', async () => {
    const h = mount();
    const record = deferred<{ id: string; ownerGeneration: number }>();
    h.api.recordOverlayHistory.mockReturnValueOnce(record.promise);
    await act(async () => h.command('start'));
    const segment = { id: 'segment-1', source: 'mic' as const, updatedAt: 0 };
    await act(async () => {
      h.receive({ type: 'submitted', runId: 'run-1', text: 'raw', segment: { ...segment, status: 'submitted', text: 'raw' } });
      h.receive({
        type: 'refined', runId: 'run-1', text: 'refined',
        segment: { ...segment, status: 'refined', text: 'refined', basedOnText: 'raw' },
        range: { id: 'range-1', segmentIds: [segment.id], startOffset: 0, endOffset: 3, userTouched: false },
      });
    });
    expect(h.api.recordOverlayHistory).toHaveBeenCalledExactlyOnceWith('raw');
    expect(h.api.updateOverlayHistory).not.toHaveBeenCalled();
    const receipt = { id: 'existing-row', ownerGeneration: 4 };
    await act(async () => record.resolve(receipt));
    expect(h.api.updateOverlayHistory).toHaveBeenCalledExactlyOnceWith(receipt, 'refined', 'raw');
  });

  it('hides on Escape before a queued provider stop/cancel settles', async () => {
    const h = mount();
    const stop = deferred<{ ok: true }>();
    const cancel = deferred<{ ok: true }>();
    h.api.stop.mockReturnValue(stop.promise);
    h.api.cancel.mockReturnValue(cancel.promise);
    await act(async () => h.command('start'));
    await act(async () => h.command('submit'));
    expect(h.api.stop).toHaveBeenCalledOnce();
    await act(async () => fireEvent.keyDown(window, { key: 'Escape' }));
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
    await act(async () => { stop.resolve({ ok: true }); cancel.resolve({ ok: true }); });
    expect(h.api.pasteIntoFocusedTarget).not.toHaveBeenCalled();
  });

  it('keeps a reopened recording isolated from old stop, audio restore and close acknowledgements', async () => {
    const h = mount();
    const stop = deferred<{ ok: true }>();
    const cancel = deferred<{ ok: true }>();
    const hidden = deferred<{ ok: true }>();
    const oldMute = deferred<{ ok: true }>();
    h.api.stop.mockReturnValueOnce(stop.promise);
    h.api.cancel.mockReturnValueOnce(cancel.promise);
    h.api.closeGlobalOverlay.mockReturnValueOnce(hidden.promise);
    h.api.muteSystemAudio.mockReturnValueOnce(oldMute.promise);
    await act(async () => h.command('start'));
    const oldRecording = h.api.start.mock.calls[0][0];
    await act(async () => h.command('submit'));
    await act(async () => h.command('cancel'));
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
    await act(async () => h.command('start'));
    expect(h.api.start).toHaveBeenCalledTimes(2);
    const newRecording = h.api.start.mock.calls[1][0];
    expect(oldRecording.recordingId).toEqual(expect.any(String));
    expect(newRecording.recordingId).not.toBe(oldRecording.recordingId);
    expect(h.api.muteSystemAudio).toHaveBeenLastCalledWith({ recordingId: newRecording.recordingId });
    await act(async () => { oldMute.resolve({ ok: true }); hidden.resolve({ ok: true }); stop.resolve({ ok: true }); cancel.resolve({ ok: true }); });
    await act(async () => {
      h.receive(draft('run-1', 'discarded old words'));
      h.receive({ type: 'state', runId: 'run-1', state: 'done' });
      h.receive(draft('run-2', 'new recording'));
    });
    expect(h.getByText('new recording')).toBeTruthy();
    expect(h.api.restoreSystemAudio.mock.calls.every(([owner]) => owner?.recordingId === oldRecording.recordingId)).toBe(true);
    await act(async () => {
      h.receive(draft('run-2', ''));
      h.receive({ type: 'error', runId: 'run-2', message: 'new recording failed' });
    });
    expect((h.getByRole('button', { name: 'voiceInputOverlay.retry' }) as HTMLButtonElement).disabled).toBe(false);
    expect(h.api.pasteIntoFocusedTarget).not.toHaveBeenCalled();
    expect(h.api.restoreSystemAudio).toHaveBeenLastCalledWith({ recordingId: newRecording.recordingId });
    await act(async () => h.command('cancel'));
    expect(h.api.restoreSystemAudio).toHaveBeenLastCalledWith({ recordingId: newRecording.recordingId });
  });

  it.each(['cancel', 'button', 'shortcut', 'retained', 'twice', 'late'] as const)('releases all audio mute owners after recognition error: %s', async kind => {
    const h = mount();
    const owners = new Set<string>();
    h.api.muteSystemAudio.mockImplementation(async ({ recordingId }: { recordingId: string }) => {
      owners.add(recordingId);
      return { ok: true };
    });
    h.api.restoreSystemAudio.mockImplementation(async ({ recordingId }: { recordingId: string }) => {
      owners.delete(recordingId);
      return { ok: true };
    });
    const pending = deferred<void>();
    if (kind === 'late') {
      h.api.muteSystemAudio.mockImplementationOnce(async ({ recordingId }: { recordingId: string }) => {
        await pending.promise;
        owners.add(recordingId);
        return { ok: true };
      });
    }
    await act(async () => h.command('start'));
    const first = h.api.start.mock.calls[0][0].recordingId;
    if (kind !== 'late') expect([...owners]).toEqual([first]);
    for (let run = 1; run <= (kind === 'twice' ? 2 : 1); run++) {
      const runId = 'run-' + run;
      await act(async () => {
        if (kind === 'retained') h.captures[0].onPcmCaptured(new Int16Array(4000).fill(2000).buffer);
        h.receive({ type: 'state', runId, state: 'error' });
        h.receive({ type: 'error', runId, message: 'provider failed' });
      });
      if (kind === 'cancel') break;
      await act(async () => {
        if (kind === 'shortcut') h.command('submit');
        else fireEvent.pointerDown(h.getByRole('button', {
          name: kind === 'retained' ? 'voiceInputOverlay.retryRecognition' : 'voiceInputOverlay.retry',
        }));
        await flushAsync();
      });
      expect(h.api.start).toHaveBeenCalledTimes(run + 1);
      const next = h.api.start.mock.calls[run][0].recordingId;
      expect(next).not.toBe(h.api.start.mock.calls[run - 1][0].recordingId);
      if (kind === 'late') {
        expect([...owners]).toEqual([next]);
        await act(async () => { pending.resolve(); await flushAsync(); });
      }
      expect.soft([...owners]).toEqual(kind === 'retained' ? [] : [next]);
    }
    await act(async () => { h.command('cancel'); await flushAsync(); });
    expect(h.api.closeGlobalOverlay).toHaveBeenCalled();
    expect(owners.size).toBe(0);
  });

  it('hides during pending startup without waiting for device shutdown', async () => {
    const h = mount();
    const start = deferred<{ ok: true; runId: string }>();
    const shutdown = deferred<void>();
    h.api.start.mockReturnValueOnce(start.promise);
    await act(async () => h.command('start'));
    h.engines[0].stop.mockReturnValueOnce(shutdown.promise);
    await act(async () => h.command('cancel'));
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
    await act(async () => { start.resolve({ ok: true, runId: 'late-start' }); shutdown.resolve(); });
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'late-start' });
    expect(h.api.pasteIntoFocusedTarget).not.toHaveBeenCalled();
  });

  it('closes and permits a fresh start even when provider cancellation rejects', async () => {
    const h = mount();
    const cancel = deferred<{ ok: true }>();
    h.api.cancel.mockReturnValueOnce(cancel.promise);
    await act(async () => h.command('start'));
    await act(async () => h.command('cancel'));
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
    await act(async () => cancel.reject(new Error('provider stop failed')));
    await act(async () => h.command('start'));
    expect(h.api.start).toHaveBeenCalledTimes(2);
  });

  it('does not close a new recording when an old startup failure show acknowledges late', async () => {
    const h = mount();
    const shown = deferred<{ ok: true }>();
    h.api.start.mockResolvedValueOnce({ ok: false, error: 'provider failed' });
    h.api.showGlobalOverlay.mockReturnValueOnce(shown.promise);
    await act(async () => h.command('start'));
    expect(h.api.showGlobalOverlay).toHaveBeenCalledOnce();
    await act(async () => h.command('cancel'));
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
    await act(async () => h.command('start'));
    expect(h.api.start).toHaveBeenCalledTimes(2);
    await act(async () => { shown.resolve({ ok: true }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
  });

  it('cancels a late-resolving ASR run immediately after cancel while microphone capture is still pending', async () => {
    const h = mount();
    const capture = deferred<{ ok: true; drainPendingChunks: () => void }>();
    const start = deferred<{ ok: true; runId: string }>();
    mocks.capture.mockImplementationOnce((options) => {
      const engine = { stop: vi.fn().mockResolvedValue(undefined), drainBufferedAudio: vi.fn().mockResolvedValue(undefined) };
      h.engines.push(engine);
      options.setEngine(engine);
      return capture.promise;
    });
    h.api.start.mockReturnValueOnce(start.promise);

    await act(async () => h.command('start'));
    await act(async () => h.command('cancel'));
    h.api.cancel.mockClear();

    await act(async () => { start.resolve({ ok: true, runId: 'overlay-late-run' }); });
    expect(h.api.cancel).toHaveBeenCalledExactlyOnceWith({ runId: 'overlay-late-run' });

    await act(async () => { capture.resolve({ ok: true, drainPendingChunks: vi.fn() }); });
    expect(h.api.cancel).toHaveBeenCalledTimes(1);
  });

  it('shows the clipboard-copied Ctrl+V prompt and auto-closes on Wayland clipboard fallback', async () => {
    const h = mount();
    h.api.pasteIntoFocusedTarget.mockResolvedValueOnce({
      ok: false,
      errorCode: 'copiedToClipboard',
      error: 'Copied to clipboard. Press Ctrl+V to paste.',
    });
    await act(async () => h.command('start'));
    await act(async () => {
      h.receive(draft('run-1', 'hello wayland'));
    });
    const submitPromise = act(async () => {
      h.command('submit');
      h.receive({ type: 'state', runId: 'run-1', state: 'done' });
    });
    await submitPromise;
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.api.showGlobalOverlay).toHaveBeenCalledOnce();
    expect(h.getByText('voiceInputOverlay.status.copiedToClipboard')).toBeTruthy();
    expect(h.getByText('voiceInputOverlay.pasteErrors.copiedToClipboard')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledTimes(2);
  });

  it('keeps Linux Wayland overlay open before paste so Electron fallback has focus, and leaves text with Copy button when clipboard is unconfirmed', async () => {
    const callOrder: string[] = [];
    const h = mount({ platform: 'linux', supportsGlobalShortcut: false });
    h.api.closeGlobalOverlay.mockImplementation(async (opts?: unknown) => {
      callOrder.push(`close:${JSON.stringify(opts ?? null)}`);
      return { ok: true };
    });
    h.api.pasteIntoFocusedTarget.mockImplementation(async () => {
      callOrder.push('paste');
      return {
        ok: false,
        errorCode: 'clipboardUnconfirmed',
        error: 'Could not confirm clipboard copy.',
      };
    });
    await act(async () => h.command('start'));
    await act(async () => {
      h.receive(draft('run-1', 'hello gnome'));
    });
    await act(async () => {
      h.command('submit');
      h.receive({ type: 'state', runId: 'run-1', state: 'done' });
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(callOrder).toEqual(['paste']);
    expect(h.getByText('voiceInputOverlay.status.clipboardUnconfirmed')).toBeTruthy();
    expect(h.getByText('voiceInputOverlay.pasteErrors.clipboardUnconfirmed')).toBeTruthy();
    expect(h.queryByText('voiceInputOverlay.status.copiedToClipboard')).toBeNull();
    expect(h.getByText('hello gnome')).toBeTruthy();
    expect(h.getByText('voiceInputOverlay.copy')).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(callOrder).toEqual(['paste']);
  });
});

describe('global overlay capture diagnostics', () => {
  it('logs stalled and ended capture events at warn with controlled fields and still shows the error', async () => {
    const h = mount();
    await act(async () => h.command('start'));
    const capture = h.captures.at(-1);
    act(() => {
      capture.onStateChange?.('audio_frame_stalled', {
        elapsedMs: 1600,
        contextState: 'suspended',
        tracks: [
          { label: 'Studio Display Microphone', enabled: true, muted: false, readyState: 'live', settings: { groupId: 'secret' } },
        ],
        error: 'raw error',
      });
    });
    expect(mocks.logWarn).toHaveBeenCalledWith('global microphone capture failed', {
      event: 'audio_frame_stalled',
      elapsedMs: 1600,
      contextState: 'suspended',
      tracks: [{ enabled: true, muted: false, readyState: 'live' }],
    });
    expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toMatch(/Studio Display Microphone|secret|raw error/);
    act(() => {
      capture.onStateChange?.('track_ended', {
        label: 'Studio Display Microphone',
        enabled: true,
        muted: false,
        readyState: 'ended',
      });
    });
    expect(mocks.logWarn).toHaveBeenLastCalledWith('global microphone capture failed', {
      event: 'track_ended',
      track: { enabled: true, muted: false, readyState: 'ended' },
    });
    expect(JSON.stringify(mocks.logWarn.mock.calls)).not.toContain('Studio Display Microphone');
    await act(async () => {
      capture.onInterrupted?.('Microphone input stopped unexpectedly. Please try again.');
      await flushAsync();
    });
    expect(h.getByRole('alert').textContent).toContain('Microphone input stopped unexpectedly. Please try again.');
  });
});

describe('global overlay silent recording prompt', () => {
  it('warns and shows the check-microphone prompt before closing after 3 seconds of silent frames', async () => {
    const h = mount({ soundOnStart: false });
    await act(async () => h.command('start'));
    const capture = h.captures.at(-1);
    act(() => {
      for (let i = 0; i < 10; i += 1) capture.appendAudioChunk(frame(i, { startCueEchoWindow: true }));
      for (let i = 0; i < 75; i += 1) capture.appendAudioChunk(frame(10 + i));
    });
    await act(async () => {
      h.command('submit');
      await flushAsync();
    });
    expect(mocks.logWarn).toHaveBeenCalledWith('global voice input stopped after long silence without recognition', {
      stage: 'stop',
      reason: 'long_silent_recording',
      silentAudioMs: 3000,
      promptShown: true,
    });
    expect(h.getByText('voiceInputOverlay.noSoundDetectedCheckMicrophone')).toBeTruthy();
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'run-1' });
    expect(h.api.restoreSystemAudio).toHaveBeenCalled();
    expect(h.api.closeGlobalOverlay).not.toHaveBeenCalled();
    expect(h.api.pasteIntoFocusedTarget).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
  });

  it('does not prompt after a short press and excludes start cue echo frames', async () => {
    const h = mount({ soundOnStart: false });
    await act(async () => h.command('start'));
    const capture = h.captures.at(-1);
    act(() => {
      for (let i = 0; i < 40; i += 1) capture.appendAudioChunk(frame(i));
      for (let i = 0; i < 100; i += 1) capture.appendAudioChunk(frame(40 + i, { startCueEchoWindow: true }));
    });
    await act(async () => {
      h.command('submit');
      await flushAsync();
    });
    expect(mocks.logWarn).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reason: 'long_silent_recording' }));
    expect(mocks.logInfo).toHaveBeenCalledWith(expect.any(String), {
      stage: 'stop',
      reason: 'silent_recording',
      silentAudioMs: 1600,
      promptShown: false,
    });
    expect(h.queryByText('voiceInputOverlay.noSoundDetectedCheckMicrophone')).toBeNull();
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
  });

  it('does not prompt when stopped before any frame arrives', async () => {
    const h = mount({ soundOnStart: false });
    await act(async () => h.command('start'));
    await act(async () => {
      h.command('submit');
      await flushAsync();
    });
    expect(mocks.logInfo).toHaveBeenCalledWith(expect.any(String), {
      stage: 'stop',
      reason: 'silent_recording',
      silentAudioMs: 0,
      promptShown: false,
    });
    expect(h.queryByText('voiceInputOverlay.noSoundDetectedCheckMicrophone')).toBeNull();
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
  });

  it('does not prompt when cancelled after long silence', async () => {
    const h = mount({ soundOnStart: false });
    await act(async () => h.command('start'));
    const capture = h.captures.at(-1);
    act(() => {
      for (let i = 0; i < 75; i += 1) capture.appendAudioChunk(frame(i));
    });
    await act(async () => {
      h.command('cancel');
      await flushAsync();
    });
    expect(mocks.logWarn).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reason: 'long_silent_recording' }));
    expect(h.queryByText('voiceInputOverlay.noSoundDetectedCheckMicrophone')).toBeNull();
    expect(h.api.closeGlobalOverlay).toHaveBeenCalledOnce();
  });

  it('does not prompt when sound arrives after long silence', async () => {
    const h = mount({ soundOnStart: false });
    await act(async () => h.command('start'));
    const capture = h.captures.at(-1);
    act(() => {
      for (let i = 0; i < 75; i += 1) capture.appendAudioChunk(frame(i));
      capture.onSoundDetected();
    });
    await act(async () => {
      h.command('submit');
      await flushAsync();
    });
    await act(async () => {
      h.receive({ type: 'state', runId: 'run-1', state: 'done' });
      await flushAsync();
    });
    expect(mocks.logWarn).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reason: 'long_silent_recording' }));
    expect(h.queryByText('voiceInputOverlay.noSoundDetectedCheckMicrophone')).toBeNull();
    expect(h.api.stop).toHaveBeenCalledOnce();
  });

  it('does not prompt when recognition text arrives after long silence', async () => {
    const h = mount({ soundOnStart: false });
    await act(async () => h.command('start'));
    const capture = h.captures.at(-1);
    act(() => {
      for (let i = 0; i < 75; i += 1) capture.appendAudioChunk(frame(i));
      h.receive(draft('run-1', 'late words'));
    });
    await act(async () => {
      h.command('submit');
      await flushAsync();
    });
    await act(async () => {
      h.receive({ type: 'state', runId: 'run-1', state: 'done' });
      await flushAsync();
    });
    expect(mocks.logWarn).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ reason: 'long_silent_recording' }));
    expect(h.queryByText('voiceInputOverlay.noSoundDetectedCheckMicrophone')).toBeNull();
    expect(h.api.pasteIntoFocusedTarget).toHaveBeenCalledOnce();
  });
});

describe('global overlay capture teardown after a recognition error', () => {
  const loudSecond = () => Int16Array.from({ length: 16_000 }, (_, i) => (i % 2 ? 512 : -512)).buffer;

  async function listen(options?: { text?: boolean }) {
    const h = mount();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await act(async () => { h.command('start'); await flushAsync(); });
    const recordingId: string = h.api.start.mock.calls[0]![0].recordingId;
    await act(async () => {
      h.captures[0].onPcmCaptured(loudSecond());
      if (options?.text !== false) h.receive(draft('run-1', 'words before the error'));
    });
    return { h, writeText, recordingId };
  }

  async function fail(h: ReturnType<typeof mount>, options?: { text?: boolean; runId?: string }) {
    const runId = options?.runId ?? 'run-1';
    await act(async () => {
      h.receive({ type: 'state', runId, state: 'error', outcome: 'failed' });
      h.receive({ type: 'error', runId, message: 'connection lost', transcriptKept: options?.text !== false });
      await flushAsync();
    });
  }

  const restoredIds = (h: ReturnType<typeof mount>): string[] =>
    h.api.restoreSystemAudio.mock.calls.map(([owner]) => owner?.recordingId);

  it('stops capture and restores system audio while keeping the recognized text', async () => {
    const append = vi.spyOn(FailedVoiceAudioAccumulator.prototype, 'append');
    const { h, recordingId } = await listen();
    expect(h.api.muteSystemAudio).toHaveBeenCalledExactlyOnceWith({ recordingId });
    await fail(h);

    expect(h.engines[0]!.stop).toHaveBeenCalledOnce();
    expect(restoredIds(h)).toEqual([recordingId]);
    expect((append.mock.contexts[0] as FailedVoiceAudioAccumulator).byteLength).toBe(0);
    expect(h.getByText('words before the error')).toBeTruthy();
    expect(h.getByText('voiceInputOverlay.copy')).toBeTruthy();
    append.mockRestore();
  });

  it('keeps the retry snapshot when nothing was recognized', async () => {
    const { h, recordingId } = await listen({ text: false });
    await fail(h, { text: false });

    expect(h.engines[0]!.stop).toHaveBeenCalledOnce();
    expect(restoredIds(h)).toEqual([recordingId]);
    expect(h.getByText('connection lost')).toBeTruthy();
    expect(h.getByRole('button', { name: 'voiceInputOverlay.retryRecognition' })).toBeTruthy();
  });

  it('stays released through copy, a long wait and a cancelled follow-up recording', async () => {
    const { h, writeText, recordingId } = await listen();
    await fail(h);
    expect(h.engines[0]!.stop).toHaveBeenCalledOnce();
    expect(restoredIds(h)).toEqual([recordingId]);

    await act(async () => { fireEvent.pointerDown(h.getByText('voiceInputOverlay.copy'), { button: 0 }); await flushAsync(); });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('words before the error');
    await act(async () => { await vi.advanceTimersByTimeAsync(610_000); });
    await act(async () => { h.command('start'); await flushAsync(); });
    const next: string = h.api.start.mock.calls[1]![0].recordingId;
    await act(async () => { h.command('cancel'); await flushAsync(); });

    expect(h.engines.map((engine) => engine.stop.mock.calls.length)).toEqual([1, 1]);
    expect(restoredIds(h)).toEqual([recordingId, next]);
  });

  it('does not let a slow teardown or a late error touch the next recording', async () => {
    const { h, recordingId } = await listen();
    const stopping = deferred<void>();
    h.engines[0]!.stop.mockReturnValueOnce(stopping.promise);
    await fail(h);
    expect(h.engines[0]!.stop).toHaveBeenCalledOnce();

    await act(async () => { h.command('start'); await flushAsync(); });
    await act(async () => { stopping.resolve(); await flushAsync(); });
    await fail(h, { runId: 'run-1' });
    await act(async () => { h.receive(draft('run-2', 'next words')); });

    expect(h.engines[1]!.stop).not.toHaveBeenCalled();
    expect(restoredIds(h)).toEqual([recordingId]);
    expect(h.getByText('next words')).toBeTruthy();
  });

  it('still shows the recognition error and copies the text when teardown fails', async () => {
    const { h, writeText, recordingId } = await listen();
    h.engines[0]!.stop.mockRejectedValueOnce(new Error('stop failed'));
    h.api.restoreSystemAudio.mockRejectedValueOnce(new Error('restore failed'));
    await fail(h);

    expect(h.engines[0]!.stop).toHaveBeenCalledOnce();
    expect(restoredIds(h)).toEqual([recordingId]);
    expect(h.getByText('voiceInputOverlay.transcriptKeptOverlay')).toBeTruthy();
    await act(async () => { fireEvent.pointerDown(h.getByText('voiceInputOverlay.copy'), { button: 0 }); await flushAsync(); });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('words before the error');
  });

  it.each([
    ['cancelled', 'cancel'],
    ['followed by a new recording', 'start'],
  ] as const)('restores the failed recording once when it is %s before its mute settles', async (_name, command) => {
    const h = mount();
    const muted = deferred<{ ok: true }>();
    h.api.muteSystemAudio.mockReturnValueOnce(muted.promise);
    await act(async () => { h.command('start'); await flushAsync(); });
    const recordingId: string = h.api.start.mock.calls[0]![0].recordingId;
    await act(async () => { h.receive(draft('run-1', 'words before the error')); });
    await fail(h);
    await act(async () => { h.command(command); await flushAsync(); });
    await act(async () => { muted.resolve({ ok: true }); await flushAsync(); });

    expect(restoredIds(h)).toEqual([recordingId]);
  });

  it('leaves capture to the stop flow when the error arrives while audio is draining', async () => {
    const h = mount();
    const draining = deferred<void>();
    await act(async () => { h.command('start'); await flushAsync(); });
    const recordingId: string = h.api.start.mock.calls[0]![0].recordingId;
    await act(async () => { h.receive(draft('run-1', 'words before the error')); });
    h.engines[0]!.drainBufferedAudio.mockReturnValueOnce(draining.promise);
    await act(async () => { h.command('submit'); await flushAsync(); });
    await fail(h);

    expect(h.engines[0]!.stop).not.toHaveBeenCalled();
    expect(restoredIds(h)).toEqual([]);

    await act(async () => { draining.resolve(); await flushAsync(); });

    expect(h.engines[0]!.stop).toHaveBeenCalledOnce();
    expect(restoredIds(h)).toEqual([recordingId]);
  });

  it.each([true, false])('keeps what the user can recover when the error arrives during submit (text %s)', async (text) => {
    const { h, recordingId } = await listen({ text });
    const stopping = deferred<{ ok: true }>();
    h.api.stop.mockReturnValueOnce(stopping.promise);
    await act(async () => { h.command('submit'); await flushAsync(); });
    expect(h.api.stop).toHaveBeenCalledOnce();
    await fail(h, { text });
    await act(async () => { stopping.resolve({ ok: true }); await flushAsync(); });

    expect(h.engines[0]!.stop).toHaveBeenCalledOnce();
    expect(restoredIds(h)).toEqual([recordingId]);
    expect(h.api.pasteIntoFocusedTarget).not.toHaveBeenCalled();
    expect(h.getByRole('button', { name: text ? 'voiceInputOverlay.copy' : 'voiceInputOverlay.retryRecognition' })).toBeTruthy();
  });
});

describe('system interruption while dictating', () => {
  const INTERRUPTED = 'Microphone input stopped unexpectedly. Please try again.';

  async function listen() {
    const h = mount();
    await act(async () => { h.command('start'); await flushAsync(); });
    const interrupt = () => act(async () => {
      h.captures.at(-1).onInterrupted?.(INTERRUPTED);
      await vi.advanceTimersByTimeAsync(10_000);
    });
    return { ...h, interrupt };
  }

  it('keeps the recognized text on screen and in history without pasting or auto-closing', async () => {
    const h = await listen();
    act(() => h.receive(draft('run-1', 'words before the lock')));
    await h.interrupt();
    expect(h.container.textContent).toContain('words before the lock');
    expect(h.api.recordOverlayHistory).toHaveBeenCalledExactlyOnceWith('words before the lock');
    expect(h.api.pasteIntoFocusedTarget).not.toHaveBeenCalled();
    expect(h.api.cancel).toHaveBeenCalledWith({ runId: 'run-1' });
    expect(h.api.closeGlobalOverlay).not.toHaveBeenCalled();
  });

  it('releases the recorded audio while the kept text stays copyable', async () => {
    const append = vi.spyOn(FailedVoiceAudioAccumulator.prototype, 'append');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const h = await listen();
    h.captures.at(-1).onPcmCaptured(new ArrayBuffer(32_000));
    const recording = append.mock.contexts[0] as FailedVoiceAudioAccumulator;
    expect(recording.byteLength).toBe(32_000);
    act(() => h.receive(draft('run-1', 'words before the lock')));
    await h.interrupt();
    expect(recording.byteLength).toBe(0);
    await act(async () => { fireEvent.pointerDown(h.getByText('voiceInputOverlay.copy'), { button: 0 }); await flushAsync(); });
    expect(writeText).toHaveBeenCalledExactlyOnceWith('words before the lock');
    expect(h.api.recordOverlayHistory).toHaveBeenCalledExactlyOnceWith('words before the lock');
    expect(h.api.pasteIntoFocusedTarget).not.toHaveBeenCalled();
    append.mockRestore();
  });

  it('still closes after the notice when nothing was recognized', async () => {
    const h = await listen();
    await h.interrupt();
    expect(h.api.recordOverlayHistory).not.toHaveBeenCalled();
    expect(h.api.closeGlobalOverlay).toHaveBeenCalled();
  });

  it('still discards the recognized text when the user cancels', async () => {
    const h = await listen();
    act(() => h.receive(draft('run-1', 'words before the lock')));
    await act(async () => { h.command('cancel'); await flushAsync(); });
    await h.interrupt();
    expect(h.api.recordOverlayHistory).not.toHaveBeenCalled();
    expect(h.api.pasteIntoFocusedTarget).not.toHaveBeenCalled();
  });

  it('forwards restorePasteTarget false on chord cancel while keeping default focus restore on plain cancel', async () => {
    const chord = await listen();
    await act(async () => { chord.command('cancel', { restorePasteTarget: false }); await flushAsync(); });
    expect(chord.api.closeGlobalOverlay).toHaveBeenCalledExactlyOnceWith({ restorePasteTarget: false });
    chord.unmount();

    const manual = await listen();
    await act(async () => { manual.command('cancel'); await flushAsync(); });
    expect(manual.api.closeGlobalOverlay).toHaveBeenCalledExactlyOnceWith(undefined);
  });
});
