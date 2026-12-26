import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUDIO_WORKLET_LOAD_TIMEOUT_MS,
  AudioWorkletLoadTimeoutError,
  disposeSharedVoiceInputAudio,
  getSharedVoiceInputAudio,
  prewarmVoiceInputAudio,
} from '../audioContextPool';
import {
  VoiceInputStartCancelledError,
  WebMicAudioEngine,
  disposeKeepAliveVoiceInputMicrophone,
  type PcmChunk,
} from '../WebMicAudioEngine';

type FakeTrack = MediaStreamTrack & {
  stopped: boolean;
  listeners: Record<string, Array<() => void>>;
};

type FakeScriptProcessor = {
  bufferSize: number;
  onaudioprocess: ((event: { inputBuffer: { sampleRate: number; getChannelData: (ch: number) => Float32Array } }) => void) | null;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};

type FakeAudioContext = {
  state: AudioContextState;
  sampleRate: number;
  currentTime: number;
  onstatechange: (() => void) | null;
  destination: { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> };
  audioWorklet: { addModule: ReturnType<typeof vi.fn> };
  createGain: ReturnType<typeof vi.fn>;
  createMediaStreamSource: ReturnType<typeof vi.fn>;
  createScriptProcessor: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  suspend: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

function createFakeTrack(): FakeTrack {
  return {
    label: 'Built-in Microphone',
    enabled: true,
    muted: false,
    readyState: 'live',
    stopped: false,
    listeners: {},
    addEventListener(event: string, listener: () => void) {
      this.listeners[event] ??= [];
      this.listeners[event].push(listener);
    },
    removeEventListener(event: string, listener: () => void) {
      this.listeners[event] = (this.listeners[event] ?? []).filter((item) => item !== listener);
    },
    getSettings() {
      return { deviceId: 'default', sampleRate: 48000 };
    },
    stop() {
      this.stopped = true;
    },
  } as FakeTrack;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('audioContextPool timeout eviction and WebMicAudioEngine fallback / cancellation', () => {
  const createdContexts: FakeAudioContext[] = [];
  const createdProcessors: FakeScriptProcessor[] = [];
  let addModuleFactory: (index: number) => Promise<void>;
  let track: FakeTrack;
  let getUserMedia: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    createdContexts.length = 0;
    createdProcessors.length = 0;
    addModuleFactory = () => new Promise<void>(() => undefined);
    track = createFakeTrack();
    getUserMedia = vi.fn(async () => {
      const capturedTrack = track;
      return {
        getAudioTracks: () => [capturedTrack],
        getTracks: () => [capturedTrack],
      };
    });

    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => []),
        addEventListener: vi.fn(),
      },
    });
    vi.stubGlobal('window', {
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      setInterval: globalThis.setInterval,
      clearInterval: globalThis.clearInterval,
    });
    vi.stubGlobal('AudioContext', vi.fn().mockImplementation(() => {
      const index = createdContexts.length;
      const ctx: FakeAudioContext = {
        state: 'running',
        sampleRate: 48_000,
        currentTime: 0,
        onstatechange: null,
        destination: { connect: vi.fn(), disconnect: vi.fn() },
        audioWorklet: {
          addModule: vi.fn(() => addModuleFactory(index)),
        },
        createGain: vi.fn(() => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        createMediaStreamSource: vi.fn(() => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        createScriptProcessor: vi.fn((bufferSize: number) => {
          const processor: FakeScriptProcessor = {
            bufferSize,
            onaudioprocess: null,
            connect: vi.fn(),
            disconnect: vi.fn(),
          };
          createdProcessors.push(processor);
          return processor;
        }),
        resume: vi.fn(async () => {
          ctx.state = 'running';
        }),
        suspend: vi.fn(async () => {
          ctx.state = 'suspended';
        }),
        close: vi.fn(async () => {
          ctx.state = 'closed';
        }),
      };
      createdContexts.push(ctx);
      return ctx;
    }));
    vi.stubGlobal('AudioWorkletNode', vi.fn().mockImplementation(() => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      port: {
        close: vi.fn(),
        postMessage: vi.fn(),
        onmessage: null,
      },
    })));
  });

  afterEach(async () => {
    await disposeKeepAliveVoiceInputMicrophone('test_cleanup');
    await disposeSharedVoiceInputAudio();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('evicts and closes a wedged shared AudioContext on addModule timeout so a later prewarm recovers', async () => {
    const stalled = prewarmVoiceInputAudio('http://localhost/pcm16k-worklet.js');
    const rejection = expect(stalled).rejects.toBeInstanceOf(AudioWorkletLoadTimeoutError);

    expect(getSharedVoiceInputAudio()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(AUDIO_WORKLET_LOAD_TIMEOUT_MS);
    await rejection;

    expect(getSharedVoiceInputAudio()).toBeNull();
    expect(createdContexts).toHaveLength(1);
    expect(createdContexts[0].close).toHaveBeenCalledOnce();

    addModuleFactory = () => Promise.resolve();
    const recovered = await prewarmVoiceInputAudio('http://localhost/pcm16k-worklet.js');
    expect(recovered.context).toBe(createdContexts[1]);
    expect(getSharedVoiceInputAudio()).toBe(recovered);
  });

  it('falls back to ScriptProcessorNode and emits PCM when AudioWorklet prewarm times out', async () => {
    const events: string[] = [];
    const chunks: PcmChunk[] = [];
    const engine = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js',
      chunkMs: 40,
      onStateChange: (event) => events.push(event),
    });
    engine.onPcm16k((chunk) => chunks.push(chunk));

    const startPromise = engine.start();
    await vi.advanceTimersByTimeAsync(AUDIO_WORKLET_LOAD_TIMEOUT_MS);
    await startPromise;

    expect(events).toContain('audio_worklet_prewarm_timeout');
    expect(events).toContain('audio_worklet_fallback');
    expect(events).toContain('script_processor_ready');
    expect(createdContexts).toHaveLength(2);
    expect(createdContexts[1].audioWorklet.addModule).not.toHaveBeenCalled();
    expect(createdProcessors).toHaveLength(1);

    createdProcessors[0].onaudioprocess?.({
      inputBuffer: {
        sampleRate: 48_000,
        getChannelData: () => new Float32Array(2048).fill(0.25),
      },
    });
    expect(chunks.length).toBeGreaterThan(0);
    expect(new Int16Array(chunks[0].pcm16k).some((sample) => sample !== 0)).toBe(true);

    await engine.stop();
    expect(track.stopped).toBe(true);
  });

  it('falls back from keep-alive to ScriptProcessorNode without paying a second prewarm timeout', async () => {
    const events: string[] = [];
    const engine = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js',
      keepAlive: true,
      chunkMs: 40,
      onStateChange: (event) => events.push(event),
    });

    const startPromise = engine.start();
    await vi.advanceTimersByTimeAsync(AUDIO_WORKLET_LOAD_TIMEOUT_MS);
    await startPromise;

    expect(events).toContain('keep_alive_unavailable');
    expect(events).toContain('script_processor_ready');
    expect(createdContexts).toHaveLength(2);
    expect(createdContexts[1].audioWorklet.addModule).not.toHaveBeenCalled();

    await engine.stop();
  });

  it('aborts a direct start immediately on stop() while AudioWorklet load is stalled', async () => {
    const workletGate = deferred<void>();
    const streamStarted = deferred<void>();
    addModuleFactory = () => workletGate.promise;
    const events: string[] = [];
    const engine = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js',
      onStateChange: (event) => {
        events.push(event);
        if (event === 'stream_started') streamStarted.resolve();
      },
    });

    const startPromise = engine.start();
    const cancellation = expect(startPromise).rejects.toBeInstanceOf(VoiceInputStartCancelledError);

    await streamStarted.promise;
    expect(events).toContain('stream_started');

    await engine.stop();
    await cancellation;
    expect(track.stopped).toBe(true);

    workletGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).not.toContain('shared_audio_context_used');
    expect(events).not.toContain('context_created');
    expect(createdProcessors).toHaveLength(0);
  });

  it('aborts a pending getUserMedia start on stop() and disposes the late MediaStream track', async () => {
    const streamGate = deferred<{ getAudioTracks: () => FakeTrack[]; getTracks: () => FakeTrack[] }>();
    getUserMedia.mockReturnValueOnce(streamGate.promise);
    const engine = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js',
    });

    const startPromise = engine.start();
    const cancellation = expect(startPromise).rejects.toBeInstanceOf(VoiceInputStartCancelledError);

    await engine.stop();
    await cancellation;
    expect(track.stopped).toBe(false);

    streamGate.resolve({
      getAudioTracks: () => [track],
      getTracks: () => [track],
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(track.stopped).toBe(true);
  });

  it('times out a stalled direct connectProcessor addModule and falls back to ScriptProcessorNode', async () => {
    addModuleFactory = (index) =>
      index === 0 ? Promise.reject(new Error('transient prewarm failure')) : new Promise<void>(() => undefined);
    const events: string[] = [];
    const engine = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js',
      onStateChange: (event) => events.push(event),
    });

    const startPromise = engine.start();
    await vi.advanceTimersByTimeAsync(AUDIO_WORKLET_LOAD_TIMEOUT_MS);
    await startPromise;

    expect(createdContexts).toHaveLength(2);
    expect(createdContexts[1].audioWorklet.addModule).toHaveBeenCalledOnce();
    expect(events).toContain('audio_worklet_fallback');
    expect(events).toContain('script_processor_ready');

    await engine.stop();
  });

  it('suspends a freshly prewarmed shared AudioContext once worklet load completes without re-suspending an active one', async () => {
    addModuleFactory = () => Promise.resolve();
    const shared = await prewarmVoiceInputAudio('http://localhost/pcm16k-worklet.js');

    expect(createdContexts).toHaveLength(1);
    expect(createdContexts[0].suspend).toHaveBeenCalledTimes(1);
    expect(shared.context.state).toBe('suspended');

    await shared.context.resume();
    expect(shared.context.state).toBe('running');

    const reused = await prewarmVoiceInputAudio('http://localhost/pcm16k-worklet.js');
    expect(reused).toBe(shared);
    expect(createdContexts[0].suspend).toHaveBeenCalledTimes(1);
    expect(reused.context.state).toBe('running');
  });

  it('resumes the prewarmed shared AudioContext for direct capture and suspends it back to idle on stop', async () => {
    addModuleFactory = () => Promise.resolve();
    await prewarmVoiceInputAudio('http://localhost/pcm16k-worklet.js');
    expect(createdContexts[0].state).toBe('suspended');

    const engine = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js',
      keepAlive: false,
    });
    await engine.start();
    expect(createdContexts[0].resume).toHaveBeenCalledTimes(1);
    expect(createdContexts[0].state).toBe('running');

    await engine.stop();
    expect(createdContexts[0].close).not.toHaveBeenCalled();
    expect(createdContexts[0].suspend).toHaveBeenCalledTimes(2);
    expect(createdContexts[0].state).toBe('suspended');
  });

  it('suspends the shared AudioContext when keep-alive capture stops and resumes it on the next recording', async () => {
    addModuleFactory = () => Promise.resolve();
    await prewarmVoiceInputAudio('http://localhost/pcm16k-worklet.js');
    expect(createdContexts[0].state).toBe('suspended');

    const first = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js',
      keepAlive: true,
    });
    await first.start();
    expect(createdContexts[0].state).toBe('running');

    await first.stop();
    expect(createdContexts[0].state).toBe('suspended');

    const second = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js',
      keepAlive: true,
    });
    await second.start();
    expect(createdContexts[0].resume).toHaveBeenCalledTimes(2);
    expect(createdContexts[0].state).toBe('running');

    await second.stop();
    expect(createdContexts[0].state).toBe('suspended');
  });

  it.each([false, true])('rebuilds the audio graph after a frame stall (keepAlive=%s)', async (keepAlive) => {
    addModuleFactory = () => Promise.resolve();
    const onInterrupted = vi.fn();
    const first = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js', keepAlive, onInterrupted,
    });
    await first.start();
    const failedContext = createdContexts[0];
    const failedTrack = track;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(onInterrupted).toHaveBeenCalledExactlyOnceWith(
      'Microphone input stopped unexpectedly. Please try again.',
    );
    await first.stop();
    expect(failedTrack.stopped).toBe(true);
    expect(failedContext.close).toHaveBeenCalledTimes(1);
    expect(getSharedVoiceInputAudio()).toBeNull();

    track = createFakeTrack();
    const second = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js', keepAlive,
    });
    const captured: PcmChunk[] = [];
    second.onPcm16k((chunk) => captured.push(chunk));
    await second.start();
    expect(createdContexts).toHaveLength(2);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    const worklet = vi.mocked(AudioWorkletNode).mock.results.at(-1)!.value as AudioWorkletNode;
    worklet.port.onmessage?.({ data: {
      type: 'pcm16k', pcm16k: new Int16Array([12, 24]).buffer, trace: { sampleRate: 16_000 },
    } } as MessageEvent);
    expect(captured).toHaveLength(1);
    expect(createdContexts[1].state).toBe('running');
    await second.stop();
    expect(createdContexts[1].close).not.toHaveBeenCalled();
  });

  it('keeps another recording on the retired context alive until its owner stops', async () => {
    addModuleFactory = () => Promise.resolve();
    const first = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js' });
    const second = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js' });
    await first.start();
    await second.start();
    const shared = createdContexts[0];
    const secondWorklet = vi.mocked(AudioWorkletNode).mock.results[1].value as AudioWorkletNode;
    const secondPcm = vi.fn();
    second.onPcm16k(secondPcm);
    for (let i = 0; i < 3; i += 1) {
      secondWorklet.port.onmessage?.({ data: {
        type: 'pcm16k', pcm16k: new Int16Array([12, 24]).buffer, trace: { sampleRate: 16_000 },
      } } as MessageEvent);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await first.stop();
    expect(getSharedVoiceInputAudio()).toBeNull();
    expect(shared.close).not.toHaveBeenCalled();
    expect(shared.state).toBe('running');
    expect(secondPcm).toHaveBeenCalledTimes(3);
    const replacement = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js' });
    await replacement.start();
    expect(createdContexts).toHaveLength(2);
    await second.stop();
    expect(shared.close).toHaveBeenCalledTimes(1);
    expect(getSharedVoiceInputAudio()?.context).toBe(createdContexts[1]);
    await replacement.stop();
    expect(shared.close).toHaveBeenCalledTimes(1);
    expect(getSharedVoiceInputAudio()?.context).toBe(createdContexts[1]);
    expect(createdContexts[1].close).not.toHaveBeenCalled();
  });

  it('keeps an active keep-alive recording when a stalled direct fallback retries', async () => {
    addModuleFactory = () => Promise.resolve();
    const active = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js', keepAlive: true });
    const fallbackInterrupted = vi.fn();
    const activePcm = vi.fn();
    active.onPcm16k(activePcm);
    await active.start();
    const activeTrack = track;
    const activeWorklet = vi.mocked(AudioWorkletNode).mock.results[0].value as AudioWorkletNode;
    track = createFakeTrack();
    const fallback = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js', keepAlive: true, onInterrupted: fallbackInterrupted,
    });
    await fallback.start();
    const emitActivePcm = () => activeWorklet.port.onmessage?.({ data: {
      type: 'pcm16k', pcm16k: new Int16Array([12, 24]).buffer, trace: { sampleRate: 16_000 },
    } } as MessageEvent);
    for (let i = 0; i < 3; i += 1) {
      emitActivePcm();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(fallbackInterrupted).toHaveBeenCalledTimes(1);
    await fallback.stop();
    expect(activeTrack.stopped).toBe(false);
    track = createFakeTrack();
    const retry = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js', keepAlive: true });
    await retry.start();
    expect(activeTrack.stopped).toBe(false);
    const beforeRetry = activePcm.mock.calls.length;
    emitActivePcm();
    expect(activePcm).toHaveBeenCalledTimes(beforeRetry + 1);
    expect(createdContexts[0].close).not.toHaveBeenCalled();
    await retry.stop();
    expect(createdContexts[1].state).toBe('suspended');
    await active.stop();
    expect(activeTrack.stopped).toBe(true);
    expect(createdContexts[0].close).toHaveBeenCalledTimes(1);
    expect(createdContexts[1].close).not.toHaveBeenCalled();
  });

  it('does not block a retry on a failed audio context close that never settles', async () => {
    addModuleFactory = () => Promise.resolve();
    const first = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js' });
    await first.start();
    createdContexts[0].close.mockImplementation(() => new Promise<void>(() => undefined));
    await vi.advanceTimersByTimeAsync(3_000);
    await first.stop();
    expect(createdContexts[0].close).toHaveBeenCalledTimes(1);
    expect(getSharedVoiceInputAudio()).toBeNull();
    const retry = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js' });
    await retry.start();
    expect(createdContexts).toHaveLength(2);
    expect(createdContexts[1].state).toBe('running');
    await retry.stop();
  });

  it.each([false, true])('closes unrelated failed retry contexts during a healthy recording (keepAlive=%s)', async (keepAlive) => {
    addModuleFactory = () => Promise.resolve();
    const activeInterrupted = vi.fn();
    const active = new WebMicAudioEngine({
      workletUrl: 'http://localhost/pcm16k-worklet.js', keepAlive, onInterrupted: activeInterrupted,
    });
    await active.start();
    const activeTrack = track;
    const activeWorklet = vi.mocked(AudioWorkletNode).mock.results[0].value as AudioWorkletNode;
    try {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        track = createFakeTrack();
        const retry = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js', keepAlive: true });
        await retry.start();
        for (let tick = 0; tick < 3; tick += 1) {
          activeWorklet.port.onmessage?.({ data: {
            type: 'pcm16k', pcm16k: new Int16Array([12, 24]).buffer, trace: { sampleRate: 16_000 },
          } } as MessageEvent);
          await vi.advanceTimersByTimeAsync(1_000);
        }
        await retry.stop();
        expect(activeInterrupted).not.toHaveBeenCalled();
        expect(activeTrack.stopped).toBe(false);
        expect(createdContexts[0].close).not.toHaveBeenCalled();
        for (const unused of createdContexts.slice(1)) {
          expect(unused.close).toHaveBeenCalledTimes(1);
          expect(unused.state).toBe('closed');
        }
      }
    } finally {
      await active.stop();
    }
    expect(createdContexts[0].close).toHaveBeenCalledTimes(1);
  });

  it('retains a retired context reserved by a pending direct microphone request', async () => {
    addModuleFactory = () => Promise.resolve();
    const active = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js' });
    await active.start();
    const pendingStream = deferred<MediaStream>();
    getUserMedia.mockImplementationOnce(() => pendingStream.promise);
    const pending = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js' });
    const starting = pending.start();
    await vi.advanceTimersByTimeAsync(3_000);
    await active.stop();
    expect(createdContexts[0].close).not.toHaveBeenCalled();
    const pendingTrack = createFakeTrack();
    pendingStream.resolve({
      getAudioTracks: () => [pendingTrack], getTracks: () => [pendingTrack],
    } as unknown as MediaStream);
    await starting;
    expect(createdContexts[0].state).toBe('running');
    await pending.stop();
    expect(createdContexts[0].close).toHaveBeenCalledTimes(1);
  });

  it('does not suspend an invalidated warm context again while disposing its old session', async () => {
    addModuleFactory = () => Promise.resolve();
    const warm = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js', keepAlive: true });
    await warm.start();
    await warm.stop();
    track = createFakeTrack();
    const direct = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js' });
    await direct.start();
    const failed = createdContexts[0];
    const blockedSuspend = deferred<void>();
    failed.close.mockImplementation(() => new Promise<void>(() => undefined));
    failed.suspend.mockClear().mockImplementation(() => blockedSuspend.promise);
    await vi.advanceTimersByTimeAsync(3_000);
    await direct.stop();
    track = createFakeTrack();
    const retry = new WebMicAudioEngine({ workletUrl: 'http://localhost/pcm16k-worklet.js', keepAlive: true });
    const starting = retry.start();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(failed.suspend).not.toHaveBeenCalled();
      expect(createdContexts).toHaveLength(2);
      await starting;
      expect(createdContexts[1].state).toBe('running');
    } finally {
      blockedSuspend.resolve();
      await starting;
      await retry.stop();
    }
  });

});
