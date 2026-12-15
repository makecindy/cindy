import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultVoiceInputSettings, type VoiceInputDataSnapshot } from '../../../shared/voiceInputData';
import * as mod from '../WebMicAudioEngine';
import * as pool from '../audioContextPool';

vi.mock('../audioContextPool', () => ({
  PCM16K_WORKLET_NAME: 'pcm16k-worklet',
  getSharedVoiceInputAudio: vi.fn(),
  invalidateSharedVoiceInputAudio: vi.fn(),
  prewarmVoiceInputAudio: vi.fn(),
}));

type PowerCallback = (payload: { reason: 'system_suspend' | 'screen_locked' }) => void;

const WORKLET_URL = 'https://app.local/pcm16k-worklet.js';
const IDLE_TTL_MS = 30 * 60 * 1000;

type FakeTrack = MediaStreamTrack & { stopped: boolean };

function createFakeTrack(): FakeTrack {
  const track = {
    label: 'keep-alive microphone',
    enabled: true,
    muted: false,
    readyState: 'live',
    stopped: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getSettings: () => ({ deviceId: 'default' }),
    stop: (): void => undefined,
  };
  track.stop = (): void => {
    track.stopped = true;
  };
  return track as unknown as FakeTrack;
}

describe('keep-alive microphone idle window', () => {
  let track: FakeTrack;
  let sink: { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; gain: { value: number } };
  let destination: object;
  let powerCallback: PowerCallback | undefined;
  let getUserMedia: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    track = createFakeTrack();
    powerCallback = undefined;
    getUserMedia = vi.fn(async () => ({
      getAudioTracks: () => [track],
      getTracks: () => [track],
    }));
    sink = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } };
    destination = { connect: vi.fn(), disconnect: vi.fn() };

    vi.stubGlobal('navigator', {
      mediaDevices: {
        enumerateDevices: vi.fn(async () => [{ kind: 'audioinput', deviceId: 'default' }]),
        getUserMedia,
        addEventListener: vi.fn(),
      },
    });
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
      electronAPI: {
        voiceInput: {
          onPowerStateChange: (callback: PowerCallback) => {
            powerCallback = callback;
            return () => undefined;
          },
        },
      },
    });
    vi.stubGlobal('AudioWorkletNode', vi.fn().mockImplementation(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      port: { close: vi.fn(), postMessage: vi.fn(), onmessage: null },
    })));

    vi.mocked(pool.prewarmVoiceInputAudio).mockResolvedValue({
      context: {
        currentTime: 0,
        state: 'running',
        destination,
        createGain: vi.fn(() => sink),
        createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        resume: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      } as unknown as AudioContext,
      workletReady: Promise.resolve(),
      workletUrl: WORKLET_URL,
    });
  });

  afterEach(async () => {
    powerCallback?.({ reason: 'screen_locked' });
    await mod.disposeVoiceInputAudioModuleForHmr();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('releases the warm microphone once the idle window elapses', async () => {
    mod.noteVoiceInputUse();
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    expect(track.stopped).toBe(false);

    await vi.advanceTimersByTimeAsync(IDLE_TTL_MS);

    expect(track.stopped).toBe(true);
  });

  it('terminates a direct processor before closing its port on stop', async () => {
    const engine = new mod.WebMicAudioEngine({ workletUrl: WORKLET_URL, keepAlive: false });
    await engine.start();
    const worklet = vi.mocked(AudioWorkletNode).mock.results[0].value as AudioWorkletNode;
    await engine.stop();
    await engine.stop();

    const messages = vi.mocked(worklet.port.postMessage).mock;
    const disposalIndex = messages.calls.findIndex(([message]) => message.type === 'dispose');
    expect(messages.calls.filter(([message]) => message.type === 'dispose')).toHaveLength(1);
    expect(messages.invocationCallOrder[disposalIndex]).toBeLessThan(
      vi.mocked(worklet.port.close).mock.invocationCallOrder[0],
    );
    expect(track.stopped).toBe(true);
  });

  it('reuses a paused keep-alive processor and only terminates it at final disposal', async () => {
    const first = new mod.WebMicAudioEngine({ workletUrl: WORKLET_URL, keepAlive: true });
    await first.start();
    const worklet = vi.mocked(AudioWorkletNode).mock.results[0].value as AudioWorkletNode;
    await first.stop();
    expect(worklet.port.postMessage).not.toHaveBeenCalledWith({ type: 'dispose' });

    const second = new mod.WebMicAudioEngine({ workletUrl: WORKLET_URL, keepAlive: true });
    await second.start();
    expect(AudioWorkletNode).toHaveBeenCalledTimes(1);
    expect(worklet.port.postMessage).toHaveBeenLastCalledWith({
      type: 'setActive', active: true, reset: true,
    });
    await second.stop();
    await mod.disposeKeepAliveVoiceInputMicrophone('test_final_dispose');

    const messages = vi.mocked(worklet.port.postMessage).mock;
    const disposalIndex = messages.calls.findIndex(([message]) => message.type === 'dispose');
    expect(disposalIndex).toBeGreaterThanOrEqual(0);
    expect(messages.invocationCallOrder[disposalIndex]).toBeLessThan(
      vi.mocked(worklet.port.close).mock.invocationCallOrder[0],
    );
    expect(track.stopped).toBe(true);
  });

  it('does not open the microphone for a mount-time prewarm before any dictation', async () => {
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });

    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('clears enable intent on a power release before the first capture', async () => {
    mod.noteVoiceInputUse();
    expect(powerCallback).toBeDefined();
    powerCallback?.({ reason: 'screen_locked' });
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it.each([0, 60 * 1000])('does not relight the microphone %i ms after the idle release', async (delay) => {
    mod.noteVoiceInputUse();
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    await vi.advanceTimersByTimeAsync(IDLE_TTL_MS);
    expect(track.stopped).toBe(true);
    getUserMedia.mockClear();

    await vi.advanceTimersByTimeAsync(delay);
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });

    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('keeps the original deadline when the session is rebuilt late in the window', async () => {
    mod.noteVoiceInputUse();
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    await vi.advanceTimersByTimeAsync(29 * 60 * 1000);

    await mod.disposeKeepAliveVoiceInputMicrophone('devicechange');
    track.stopped = false;
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(track.stopped).toBe(false);

    await vi.advanceTimersByTimeAsync(59 * 1000);
    expect(track.stopped).toBe(false);

    await vi.advanceTimersByTimeAsync(2 * 1000);
    expect(track.stopped).toBe(true);
  });

  it('refreshes the window when a direct capture recording ends', async () => {
    mod.noteVoiceInputUse();
    await vi.advanceTimersByTimeAsync(25 * 60 * 1000);

    const engine = new mod.WebMicAudioEngine({ workletUrl: WORKLET_URL, keepAlive: false });
    await engine.start();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await engine.stop();

    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });

    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('keeps an existing warm microphone until 30 minutes after a direct recording ends', async () => {
    mod.noteVoiceInputUse();
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);

    const directTrack = createFakeTrack();
    getUserMedia.mockImplementationOnce(async () => ({
      getAudioTracks: () => [directTrack],
      getTracks: () => [directTrack],
    }));
    const engine = new mod.WebMicAudioEngine({ workletUrl: WORKLET_URL, keepAlive: false });
    await engine.start();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await engine.stop();
    expect(directTrack.stopped).toBe(true);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(track.stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    expect(track.stopped).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('reopens the warm microphone from a later mount inside the use window', async () => {
    mod.noteVoiceInputUse();
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    await mod.disposeKeepAliveVoiceInputMicrophone('devicechange');
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });

    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('does not replace a recording still awaiting microphone permission after 60 seconds', async () => {
    mod.noteVoiceInputUse();
    let resolveStream: (value: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));
    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    void starting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    resolveStream({ getAudioTracks: () => [track], getTracks: () => [track] });
    await starting;
    expect(track.stopped).toBe(false);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    await engine.stop();
  });

  it('warms on an enable broadcast but not on repeated or newly mounted settings snapshots', async () => {
    const { subscribeVoiceInputSettings } = await import('../../hooks/useVoiceInputSettings');
    let settings = { ...getDefaultVoiceInputSettings('darwin'), fastActivationEnabled: false };
    const listeners = new Set<(snapshot: VoiceInputDataSnapshot) => void>();
    Object.assign(window.electronAPI.voiceInput, {
      getDataSnapshot: () => ({ settings, history: [] }),
      onDataChanged: (listener: (snapshot: VoiceInputDataSnapshot) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const warming: Promise<void>[] = [];
    const subscribe = () => subscribeVoiceInputSettings(() => {
      warming.push(mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL }));
    });
    const emit = async (enabled: boolean) => {
      settings = { ...settings, fastActivationEnabled: enabled };
      listeners.forEach((listener) => listener({ settings, history: [] } as VoiceInputDataSnapshot));
      await Promise.all(warming.splice(0));
    };
    let unsubscribe = subscribe();
    try {
      await emit(true);
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(IDLE_TTL_MS);
      expect(track.stopped).toBe(true);
      await emit(true);
      expect(getUserMedia).toHaveBeenCalledTimes(1);

      unsubscribe();
      unsubscribe = subscribe();
      await emit(true);
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      await emit(false);
      await emit(true);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it('does not extend the idle window when prewarm re-asserts keep-alive intent', async () => {
    mod.noteVoiceInputUse();
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });

    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    expect(track.stopped).toBe(false);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(track.stopped).toBe(true);
  });

  it('restarts the full window after real dictation ends', async () => {
    mod.noteVoiceInputUse();
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    await engine.start();
    await engine.stop();

    await vi.advanceTimersByTimeAsync(25 * 60 * 1000);
    expect(track.stopped).toBe(false);

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(track.stopped).toBe(true);
  });

  it('releases the microphone when the machine suspends or the screen locks', async () => {
    mod.noteVoiceInputUse();
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'screen_locked' });
    await vi.advanceTimersByTimeAsync(0);

    expect(track.stopped).toBe(true);
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('stops a stream that arrives after the session was released mid-startup', async () => {
    let resolveStream: (value: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));

    mod.noteVoiceInputUse();
    const prewarming = mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    await vi.advanceTimersByTimeAsync(0);
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'screen_locked' });
    await vi.advanceTimersByTimeAsync(0);

    resolveStream({ getAudioTracks: () => [track], getTracks: () => [track] });
    await prewarming;

    expect(track.stopped).toBe(true);
  });

  it('does not fall back to a cold stream when startup is cancelled by a power release', async () => {
    let resolveStream: (value: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'screen_locked' });
    await vi.advanceTimersByTimeAsync(0);
    resolveStream({ getAudioTracks: () => [track], getTracks: () => [track] });

    await expect(starting).rejects.toThrow(/disposed/i);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(track.stopped).toBe(true);
  });

  it('keeps an in-flight recording when the microphone config changes', async () => {
    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    await engine.start();
    expect(track.stopped).toBe(false);

    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL, deviceId: 'another-device' });

    expect(track.stopped).toBe(false);
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    await engine.stop();
    expect(track.stopped).toBe(true);
  });

  it('rejects startup when a release lands during context resume', async () => {
    let resolveResume: () => void = () => undefined;
    const pool = await import('../audioContextPool');
    vi.mocked(pool.prewarmVoiceInputAudio).mockResolvedValue({
      context: {
        currentTime: 0,
        state: 'suspended',
        destination,
        createGain: vi.fn(() => sink),
        createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        resume: vi.fn(() => new Promise<void>((resolve) => {
          resolveResume = () => resolve();
        })),
      } as unknown as AudioContext,
      workletReady: Promise.resolve(),
      workletUrl: WORKLET_URL,
    });

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'system_suspend' });
    await vi.advanceTimersByTimeAsync(0);
    resolveResume();

    await expect(starting).rejects.toThrow(/disposed/i);
    expect(track.stopped).toBe(true);
  });

  it.each(['cold', 'prewarming'])('releases the keep-alive stream before direct fallback after a %s startup times out', async (mode) => {
    vi.mocked(pool.prewarmVoiceInputAudio).mockResolvedValueOnce({
      context: {
        currentTime: 0,
        state: 'suspended',
        destination,
        createGain: vi.fn(() => sink),
        createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        resume: vi.fn(() => new Promise<void>(() => undefined)),
      } as unknown as AudioContext,
      workletReady: Promise.resolve(),
      workletUrl: WORKLET_URL,
    });
    const fallbackTrack = createFakeTrack();
    let keepAliveTrackStoppedAtFallback: boolean | undefined;
    getUserMedia.mockResolvedValueOnce({ getAudioTracks: () => [track], getTracks: () => [track] });
    getUserMedia.mockImplementationOnce(async () => {
      keepAliveTrackStoppedAtFallback = track.stopped;
      return { getAudioTracks: () => [fallbackTrack], getTracks: () => [fallbackTrack] };
    });
    if (mode === 'prewarming') {
      mod.prepareVoiceInputMicrophone({ workletUrl: WORKLET_URL, keepAlive: true });
      await vi.advanceTimersByTimeAsync(0);
    }

    const engine = new mod.WebMicAudioEngine({ workletUrl: WORKLET_URL, keepAlive: true });
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(3_000);
    await starting;

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(keepAliveTrackStoppedAtFallback).toBe(true);
    expect(fallbackTrack.stopped).toBe(false);
    await engine.stop();
    expect(fallbackTrack.stopped).toBe(true);

    const cancelPreparation = mod.prepareVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    expect(cancelPreparation).toBeTypeOf('function');
    cancelPreparation?.();
  });

  it('does not replace a session a recording is still starting on', async () => {
    let resolveStream: (value: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));

    mod.noteVoiceInputUse();
    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(0);

    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL, deviceId: 'another-device' });

    resolveStream({ getAudioTracks: () => [track], getTracks: () => [track] });
    await starting;

    expect(track.stopped).toBe(false);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('replaces a prewarm-only session when the config changes mid warm-up', async () => {
    let resolveStream: (value: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));

    mod.noteVoiceInputUse();
    const first = mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    await vi.advanceTimersByTimeAsync(0);

    const second = mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL, deviceId: 'default' });

    resolveStream({ getAudioTracks: () => [track], getTracks: () => [track] });
    await first;
    await second;

    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('reports cancellation when getUserMedia rejects after a release', async () => {
    let rejectStream: (error: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectStream = reject;
    }));

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'system_suspend' });
    await vi.advanceTimersByTimeAsync(0);

    rejectStream(Object.assign(new Error('The request is not allowed'), { name: 'AbortError' }));

    await expect(starting).rejects.toThrow(/disposed/i);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('interrupts an active recording when a power release disposes the session', async () => {
    const onInterrupted = vi.fn();
    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted,
    });
    await engine.start();

    powerCallback?.({ reason: 'system_suspend' });
    await vi.advanceTimersByTimeAsync(0);

    expect(onInterrupted).toHaveBeenCalledTimes(1);
    expect(track.stopped).toBe(true);
    await engine.stop();
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('reports cancellation when the shared context fails after a release', async () => {
    let rejectPool: (error: unknown) => void = () => undefined;
    const pool = await import('../audioContextPool');
    vi.mocked(pool.prewarmVoiceInputAudio).mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectPool = reject;
      }) as ReturnType<typeof pool.prewarmVoiceInputAudio>,
    );

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'screen_locked' });
    await vi.advanceTimersByTimeAsync(0);
    rejectPool(new Error('AudioContext unavailable'));

    await expect(starting).rejects.toThrow(/disposed/i);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('falls through to the cold path when a non-power release cancels startup', async () => {
    let resolveStream: (value: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(0);

    await mod.disposeKeepAliveVoiceInputMicrophone('setting_disabled');
    resolveStream({ getAudioTracks: () => [track], getTracks: () => [track] });

    await starting;
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('does not let a second recording steal the keep-alive session', async () => {
    const engineA = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    const engineB = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    await engineA.start();

    await engineB.start();

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(track.stopped).toBe(false);
  });

  it('opens an exact device without waiting for enumeration and still releases it on lock', async () => {
    const enumerate = vi.fn(() => new Promise(() => undefined));
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: enumerate, getUserMedia, addEventListener: vi.fn() } });
    const engine = new mod.WebMicAudioEngine({ workletUrl: WORKLET_URL, deviceId: 'specific-device' });
    await engine.start();
    expect(enumerate).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(getUserMedia.mock.calls[0][0].audio.deviceId).toEqual({ exact: 'specific-device' });
    powerCallback?.({ reason: 'screen_locked' });
    await vi.advanceTimersByTimeAsync(0);
    expect(track.stopped).toBe(true);
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it('does not report an error when a release hits a still-starting capture', async () => {
    let resolvePool: (value: unknown) => void = () => undefined;
    const pool = await import('../audioContextPool');
    vi.mocked(pool.prewarmVoiceInputAudio).mockReturnValue(
      new Promise((resolve) => {
        resolvePool = resolve as (value: unknown) => void;
      }) as ReturnType<typeof pool.prewarmVoiceInputAudio>,
    );
    const onInterrupted = vi.fn();

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: false,
      onInterrupted,
    });
    const starting = engine.start();
    const startingRejection = expect(starting).rejects.toThrow(/disposed/i);
    await vi.advanceTimersByTimeAsync(0);

    powerCallback?.({ reason: 'screen_locked' });
    await vi.advanceTimersByTimeAsync(0);

    expect(track.stopped).toBe(true);
    expect(onInterrupted).not.toHaveBeenCalled();

    resolvePool({
      context: {
        currentTime: 0,
        state: 'running',
        destination,
        createGain: vi.fn(() => sink),
        createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        resume: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      },
      workletReady: Promise.resolve(),
      workletUrl: WORKLET_URL,
    });
    await startingRejection;
  });

  it('can release a stream acquired before context warmup settles', async () => {
    let resolvePool: (value: unknown) => void = () => undefined;
    const pool = await import('../audioContextPool');
    vi.mocked(pool.prewarmVoiceInputAudio).mockReturnValue(
      new Promise((resolve) => {
        resolvePool = resolve as (value: unknown) => void;
      }) as ReturnType<typeof pool.prewarmVoiceInputAudio>,
    );

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: false,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    const settled = starting.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'system_suspend' });
    await vi.advanceTimersByTimeAsync(0);

    expect(track.stopped).toBe(true);

    resolvePool({
      context: {
        currentTime: 0,
        state: 'running',
        destination,
        createGain: vi.fn(() => sink),
        createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        resume: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      },
      workletReady: Promise.resolve(),
      workletUrl: WORKLET_URL,
    });
    await settled;
  });

  it('reports cancellation when direct getUserMedia rejects after a release', async () => {
    let rejectStream: (error: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectStream = reject;
    }));

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: false,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    const startingRejection = expect(starting).rejects.toThrow(/disposed/i);
    await vi.advanceTimersByTimeAsync(0);
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'system_suspend' });
    await vi.advanceTimersByTimeAsync(0);
    rejectStream(Object.assign(new Error('The request is not allowed'), { name: 'AbortError' }));

    await startingRejection;
  });

  it('stops the direct stream when a later startup step fails', async () => {
    const pool = await import('../audioContextPool');
    vi.mocked(pool.prewarmVoiceInputAudio).mockResolvedValue({
      context: {
        currentTime: 0,
        state: 'suspended',
        destination,
        createGain: vi.fn(() => sink),
        createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
        resume: vi.fn(async () => {
          throw new Error('resume failed');
        }),
      } as unknown as AudioContext,
      workletReady: Promise.resolve(),
      workletUrl: WORKLET_URL,
    });

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: false,
      onInterrupted: vi.fn(),
    });

    await expect(engine.start()).rejects.toThrow(/resume failed/i);
    expect(track.stopped).toBe(true);
  });

  it('aborts a direct startup interrupted by a power release', async () => {
    let resolveStream: (value: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: false,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    const startingRejection = expect(starting).rejects.toThrow(/disposed/i);
    await vi.advanceTimersByTimeAsync(0);
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'screen_locked' });
    await vi.advanceTimersByTimeAsync(0);
    resolveStream({ getAudioTracks: () => [track], getTracks: () => [track] });
    await vi.advanceTimersByTimeAsync(0);

    await startingRejection;
    expect(track.stopped).toBe(true);
  });

  it('stops a direct stream that arrives after an HMR swap', async () => {
    let resolveStream: (value: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: false,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    const startingRejection = expect(starting).rejects.toThrow(/disposed/i);
    await vi.advanceTimersByTimeAsync(0);

    await mod.disposeVoiceInputAudioModuleForHmr();
    resolveStream({ getAudioTracks: () => [track], getTracks: () => [track] });
    await vi.advanceTimersByTimeAsync(0);

    await startingRejection;
    expect(track.stopped).toBe(true);
  });

  it('releases a direct capture stream on a power event', async () => {
    const onInterrupted = vi.fn();
    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: false,
      onInterrupted,
    });
    await engine.start();
    expect(powerCallback).toBeDefined();

    powerCallback?.({ reason: 'system_suspend' });
    await vi.advanceTimersByTimeAsync(0);

    expect(onInterrupted).toHaveBeenCalled();
    expect(track.stopped).toBe(true);
  });

  it('shares one startup between concurrent callers', async () => {
    let resolveStream: (value: unknown) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveStream = resolve;
    }));

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    const starting = engine.start();
    await vi.advanceTimersByTimeAsync(0);
    const prewarming = mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });
    await vi.advanceTimersByTimeAsync(0);

    resolveStream({ getAudioTracks: () => [track], getTracks: () => [track] });
    await starting;
    await prewarming;

    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('keeps the audio output path detached while merely warm', async () => {
    await mod.prewarmVoiceInputMicrophone({ workletUrl: WORKLET_URL });

    expect(sink.connect).not.toHaveBeenCalled();

    const engine = new mod.WebMicAudioEngine({
      workletUrl: WORKLET_URL,
      keepAlive: true,
      onInterrupted: vi.fn(),
    });
    await engine.start();
    expect(sink.connect).toHaveBeenCalledWith(destination);

    await engine.stop();
    expect(sink.disconnect).toHaveBeenCalled();
  });
});
