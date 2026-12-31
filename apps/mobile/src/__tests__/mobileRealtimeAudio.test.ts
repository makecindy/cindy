import { requireNativeModule } from 'expo-modules-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serializeMobileDebugRecord } from '@/debug/mobileDebugRecord';
import { startMobileRealtimeAudio } from '@/session/mobileRealtimeAudio';
import { createMobileVoiceControllerSession } from '@/session/mobileVoiceController';
import { logMobileVoice } from '@/session/mobileVoiceDiagnostics';

vi.mock('@/session/mobileVoiceDiagnostics', async importOriginal => ({
  ...await importOriginal<typeof import('@/session/mobileVoiceDiagnostics')>(),
  logMobileVoice: vi.fn(),
}));
vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: vi.fn(async () => null),
  setSecureItem: vi.fn(async () => undefined),
  deleteSecureItem: vi.fn(async () => undefined),
}));

vi.mock('expo-modules-core', () => ({
  EventEmitter: class {
    addListener() {
      return { remove: vi.fn() };
    }
  },
  UnavailabilityError: class extends Error {
    constructor(moduleName: string, propertyName: string) {
      super(`${moduleName}.${propertyName} is unavailable`);
      this.name = 'UnavailabilityError';
    }
  },
  requireNativeModule: vi.fn(() => {
    throw new Error('native module not linked');
  }),
}));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(requireNativeModule).mockReset();
  vi.mocked(requireNativeModule).mockImplementation(() => {
    throw new Error('native module not linked');
  });
  const { __testing } = await import('@/session/mobileRealtimeAudio');
  __testing.resetNativeBindingForTests();
});

function dictationCredential(): Parameters<typeof createMobileVoiceControllerSession>[0]['credential'] {
  return {
    temporary: true, credentialVersion: 1, issuedAt: '', syncedAt: '', storageVersion: 1,
    hostDeviceId: 'host', proxyBaseUrl: 'https://voice.example.test', proxyApiKey: '',
    asr: { provider: 'litellm-volcengine-sauc-asr', model: 'test', auth: 'api-key',
      mode: 'provider-native-websocket', pcmSampleRate: 16_000, protocolProfile: 'volcengine-sauc-duration' },
    refiner: { provider: 'managed', model: 'test', auth: 'api-key', transport: 'litellm-chat-completions',
      endpointPath: '/v1/chat/completions' },
  };
}

describe('mobileRealtimeAudio', () => {
  it('replays a packet rejected after stop even when its event beat the native start receipt', async () => {
    let listener!: (event: unknown) => void;
    let finishStart!: () => void;
    const packet = { chunkIndex: 0, base64Pcm16: '6APoAw==', capturedAt: 10, sampleRate: 16000, durationMs: .125 };
    const native = {
      addListener: vi.fn((name: string, callback: (event: unknown) => void) => {
        if (name === 'onAudioChunk') listener = callback;
        return { remove: vi.fn() };
      }),
      start: vi.fn(() => new Promise<void>((resolve) => { finishStart = resolve; })),
      stopAndDrain: vi.fn(async () => [packet]),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const onChunk = vi.fn((chunk: { drained?: boolean }) => chunk.drained === true);
    const opening = startMobileRealtimeAudio({ onChunk });
    await vi.waitFor(() => expect(finishStart).toBeTypeOf('function'));
    listener(packet);
    finishStart();
    await (await opening)(20);
    expect(native.stopAndDrain).toHaveBeenCalledWith(-1, 20);
    expect(onChunk.mock.calls.map(([chunk]) => chunk.drained)).toEqual([undefined, true]);
  });

  it('drains only undelivered pre-stop packets, deduplicates the receipt, and ignores a previous capture', async () => {
    type Packet = { captureId: string; chunkIndex: number; base64Pcm16: string; capturedAt: number; sampleRate: number; durationMs: number };
    let listener!: (event: Packet) => void;
    let captureId = '';
    const packet = (index: number): Packet => ({
      captureId, chunkIndex: index, base64Pcm16: '6APoAw==',
      capturedAt: 10, sampleRate: 16000, durationMs: .125,
    });
    const native = {
      addListener: vi.fn((name: string, callback: (event: Packet) => void) => {
        if (name === 'onAudioChunk') listener = callback;
        return { remove: vi.fn() };
      }),
      start: vi.fn(async (options: { captureId: string }) => { captureId = options.captureId; }),
      stop: vi.fn(async () => undefined),
      stopAndDrain: vi.fn(async () => [packet(0), packet(1)]),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
    const onChunk = vi.fn();
    const stop = await startMobileRealtimeAudio({ onChunk });
    listener({ ...packet(0), captureId: 'previous' });
    listener(packet(0));
    await stop(20);
    expect(native.stopAndDrain).toHaveBeenCalledWith(0, 20);
    expect(native.stop).not.toHaveBeenCalled();
    expect(onChunk.mock.calls.map(([chunk]) => [chunk.trace.chunkIndex, chunk.drained])).toEqual([[0, undefined], [1, true]]);
    expect([...new Int16Array(onChunk.mock.calls[1][0].pcm16)]).toEqual([1000, 1000]);
    await stop();
    expect(native.stopAndDrain).toHaveBeenCalledOnce();
  });

  it('uses the recorder for end cues only when the native package supports it', async () => {
    const playDictationEndCue = vi.fn(async (): Promise<'played' | 'unowned' | 'skipped'> => 'played');
    const native: { playDictationEndCue?: typeof playDictationEndCue } = {};
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { requestNativeDictationEndCue } = await import('@/session/mobileRealtimeAudio');
    const wav = new Uint8Array([1, 2, 3]);
    const onDeclined = vi.fn();
    expect(requestNativeDictationEndCue(wav, onDeclined)).toBe(false);
    native.playDictationEndCue = playDictationEndCue;
    expect(requestNativeDictationEndCue(wav, onDeclined)).toBe(true);
    expect(playDictationEndCue).toHaveBeenCalledExactlyOnceWith(wav);
    await Promise.resolve();
    expect(onDeclined).not.toHaveBeenCalled();
    playDictationEndCue.mockResolvedValueOnce('unowned');
    expect(requestNativeDictationEndCue(wav, onDeclined)).toBe(true);
    await vi.waitFor(() => expect(onDeclined).toHaveBeenCalledTimes(1));
    playDictationEndCue.mockResolvedValueOnce('skipped');
    expect(requestNativeDictationEndCue(wav, onDeclined)).toBe(true);
    playDictationEndCue.mockRejectedValueOnce(new Error('recording session expired'));
    expect(requestNativeDictationEndCue(wav, onDeclined)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onDeclined).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent native prewarm calls and allows a later prewarm', async () => {
    let finish!: () => void;
    const native = { prewarm: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })) };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { prewarmMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
    prewarmMobileRealtimeAudio();
    prewarmMobileRealtimeAudio();
    expect(native.prewarm).toHaveBeenCalledOnce();
    finish();
    await Promise.resolve();
    await Promise.resolve();
    prewarmMobileRealtimeAudio();
    expect(native.prewarm).toHaveBeenCalledTimes(2);
    finish();
    await Promise.resolve();
    await Promise.resolve();
  });

  it.each([
    undefined,
    { inputPortTypes: ['MicrophoneBuiltIn'], inputSampleRate: 48000, inputChannels: 1 },
    { backend: 'android-native' as const, inputPortTypes: ['MicrophoneBuiltIn'], inputSampleRate: 16000, inputChannels: 1, ioBufferDurationMs: 10, sessionActivatedAt: 100, engineStartedAt: 105 },
  ])(
    'logs input metadata and supports installed modules without it: %j', async (input) => {
      const native = {
        addListener: vi.fn(() => ({ remove: vi.fn() })),
        start: vi.fn(async () => input),
        stop: vi.fn(async () => undefined),
      };
      vi.mocked(requireNativeModule).mockReturnValue(native);
      const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
      const stop = await startMobileRealtimeAudio({ onChunk: vi.fn() });
      expect(logMobileVoice).toHaveBeenLastCalledWith('debug', 'capture input', {
        backend: input?.backend ?? 'ios-native',
        inputPortTypes: input?.inputPortTypes ?? ['unknown'],
        inputSampleRate: input?.inputSampleRate,
        inputChannels: input?.inputChannels,
        ...(input?.ioBufferDurationMs === undefined ? {} : {
          ioBufferDurationMs: input.ioBufferDurationMs,
          sessionActivatedAt: input.sessionActivatedAt,
          engineStartedAt: input.engineStartedAt,
        }),
      });
      await stop();
    },
  );

  it('keeps route capabilities and zero startup timings in the diagnostic export without port identifiers', async () => {
    const native = {
      addListener: vi.fn(() => ({ remove: vi.fn() })),
      start: vi.fn(async () => ({
        backend: 'ios-native',
        inputPortTypes: ['BluetoothHFP'],
        routeInputs: [{ portType: 'BluetoothHFP', hasHardwareVoiceCallProcessing: false, isSpatialAudioEnabled: false, channelCount: 1,
          portName: 'unnamed-in-log', uid: 'private-port-uid' }],
        routeOutputs: [{ portType: 'BluetoothHFP' }],
        availableInputPortTypes: ['BluetoothHFP', 'MicrophoneBuiltIn'],
        beforeCategoryInputs: [],
        beforeCategoryOutputs: [{ portType: 'BluetoothA2DP', isSpatialAudioEnabled: false }],
        beforeActivationInputs: [{ portType: 'MicrophoneBuiltIn', channelCount: 1 }],
        beforeActivationOutputs: [{ portType: 'BluetoothA2DP' }],
        beforeActivationAvailableInputs: [{ portType: 'BluetoothHFP', hasHardwareVoiceCallProcessing: true,
          isSpatialAudioEnabled: false, channelCount: 1, uid: 'private-port-uid' }],
        setCategoryMs: 0,
        setActiveMs: 0,
        captureStartMs: 1163,
      })),
      stop: vi.fn(async () => undefined),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
    const stop = await startMobileRealtimeAudio({ onChunk: vi.fn() });
    const [, message, fields] = vi.mocked(logMobileVoice).mock.lastCall!;
    const serialized = serializeMobileDebugRecord('debug', 'voice', [message, fields]);
    expect(JSON.parse(serialized).args).toEqual(['capture input', expect.objectContaining({
      routeInputs: [{ portType: 'BluetoothHFP', hasHardwareVoiceCallProcessing: false, isSpatialAudioEnabled: false, channelCount: 1 }],
      routeOutputs: [{ portType: 'BluetoothHFP' }],
      availableInputPortTypes: ['BluetoothHFP', 'MicrophoneBuiltIn'],
      beforeCategoryInputs: [],
      beforeCategoryOutputs: [{ portType: 'BluetoothA2DP', isSpatialAudioEnabled: false }],
      beforeActivationInputs: [{ portType: 'MicrophoneBuiltIn', channelCount: 1 }],
      beforeActivationOutputs: [{ portType: 'BluetoothA2DP' }],
      beforeActivationAvailableInputs: [{ portType: 'BluetoothHFP', hasHardwareVoiceCallProcessing: true,
        isSpatialAudioEnabled: false, channelCount: 1 }],
      setCategoryMs: 0,
      setActiveMs: 0,
      captureStartMs: 1163,
    })]);
    expect(serialized).not.toContain('private-port-uid');
    expect(serialized).not.toContain('unnamed-in-log');
    await stop();
  });

  it('keeps recording and produces a transcript when startup diagnostics are malformed', async () => {
    let captureId = '';
    let receiveChunk!: (event: unknown) => void;
    const native = {
      addListener: vi.fn((name: string, listener: (event: unknown) => void) => {
        if (name === 'onAudioChunk') receiveChunk = listener;
        return { remove: vi.fn() };
      }),
      start: vi.fn(async (options: { captureId: string }) => {
        captureId = options.captureId;
        return { routeInputs: [null], routeOutputs: 'invalid' };
      }),
      stop: vi.fn(async () => undefined),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    let emit!: Parameters<import('@cindy/voice-input-core').AsrProvider['onEvent']>[0];
    const appendAudio = vi.fn();
    const session = createMobileVoiceControllerSession({
      credential: dictationCredential(),
      asr: {
        onEvent(listener) { emit = listener; },
        async start() { emit({ type: 'connected', at: Date.now() }); },
        appendAudio,
        async flushAudio() { emit({ type: 'stable', text: '音频已送达', at: Date.now() }); },
        async stop() {},
      },
      refiner: null,
      initialDraft: '',
      onDraftChanged: () => undefined,
    });
    await session.start();
    receiveChunk({ captureId, chunkIndex: 0, base64Pcm16: '6APoAw==', capturedAt: Date.now(),
      sampleRate: 16_000, durationMs: 0.125 });
    expect(appendAudio).toHaveBeenCalledOnce();
    await expect(session.stop()).resolves.toBe('音频已送达');
    expect(native.stop).toHaveBeenCalledOnce();
  });

  it('logs route changes for the current native capture without forwarding identifiers', async () => {
    let captureId = '';
    let receiveRouteChange!: (event: unknown) => void;
    const removeRouteListener = vi.fn();
    const native = {
      supportsRouteDiagnostics: () => true,
      addListener: vi.fn((name: string, listener: (event: unknown) => void) => {
        if (name === 'onCaptureRouteChange') {
          receiveRouteChange = listener;
          return { remove: removeRouteListener };
        }
        return { remove: vi.fn() };
      }),
      start: vi.fn(async (options: { captureId: string }) => { captureId = options.captureId; }),
      stop: vi.fn(async () => undefined),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
    const stop = await startMobileRealtimeAudio({ onChunk: vi.fn() });
    const fields = {
      reason: 4, previousInputPortTypes: ['MicrophoneBuiltIn'], previousOutputPortTypes: ['Speaker'],
      routeInputPortTypes: ['BluetoothHFP'], routeOutputPortTypes: ['BluetoothHFP'], afterSessionActivationMs: 42,
    };
    receiveRouteChange({ ...fields, captureId: 'old-capture' });
    receiveRouteChange({ ...fields, captureId, uid: 'private-port-uid' });
    expect(vi.mocked(logMobileVoice).mock.calls.filter(([, event]) => event === 'capture route changed'))
      .toEqual([['debug', 'capture route changed', fields]]);
    await stop();
    expect(removeRouteListener).toHaveBeenCalledOnce();
  });

  it.each([
    { initial: 'MicrophoneBuiltIn', next: 'BluetoothHFP', timing: 'after start', plays: true },
    { initial: 'BluetoothHFP', next: 'MicrophoneBuiltIn', timing: 'after start', plays: false },
    { initial: 'MicrophoneBuiltIn', next: 'CarAudio', timing: 'during start', plays: true },
    { initial: 'MicrophoneBuiltIn', next: 'CarAudio', timing: 'stale', plays: false },
    { initial: 'BluetoothHFP', next: 'MicrophoneBuiltIn', timing: 'queued', plays: true },
    { initial: 'MicrophoneBuiltIn', next: 'BluetoothHFP', timing: 'queued', plays: false },
    { initial: 'BluetoothHFP', next: 'MicrophoneBuiltIn', timing: 'legacy queued', plays: true },
    { initial: 'MicrophoneBuiltIn', next: 'BluetoothLE', timing: 'no notification', plays: true },
  ])('uses the current input before the first frame ($initial to $next, $timing)', async ({
    initial, next, timing, plays,
  }) => {
    let captureId = '';
    const listeners = new Map<string, (event: unknown) => void>();
    const changeRoute = () => listeners.get('onCaptureRouteChange')!({
      captureId: timing === 'stale' ? 'previous' : captureId, reason: 4,
      routeInputPortTypes: [next], routeOutputPortTypes: ['BluetoothHFP'],
    });
    const playDictationStartCue = vi.fn(async () => true);
    vi.mocked(requireNativeModule).mockReturnValue({
      supportsRouteDiagnostics: () => true,
      playDictationStartCue,
      addListener(name: string, listener: (event: unknown) => void) {
        listeners.set(name, listener);
        return { remove: vi.fn() };
      },
      async start(options: { captureId: string }) {
        captureId = options.captureId;
        if (timing === 'during start') changeRoute();
        return { inputPortTypes: [initial] };
      },
      stop: vi.fn(async () => undefined),
    });
    const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
    const onChunk = vi.fn<(chunk: import('@/session/mobileRealtimeAudio').MobileRealtimeAudioChunk) => void>();
    const stop = await startMobileRealtimeAudio({ enableStartCue: true, onChunk });
    if (timing !== 'during start' && timing !== 'no notification') changeRoute();
    listeners.get('onAudioChunk')!({
      ...(timing === 'legacy queued' ? {} : {
        startCueInputPortTypes: [timing === 'queued' || timing === 'stale' ? initial : next],
      }),
      captureId, chunkIndex: 0, base64Pcm16: '6APoAw==', capturedAt: 10, durationMs: .125, sampleRate: 16000,
    });
    await onChunk.mock.calls[0][0].playStartCue?.();
    await stop();
    expect(playDictationStartCue).toHaveBeenCalledTimes(plays ? 1 : 0);
  });

  it.each([
    { label: 'HFP/SCO', supported: true, enabled: true, info: { inputPortTypes: ['BluetoothHFP'] }, plays: true },
    { label: 'Bluetooth LE', supported: true, enabled: true, info: { inputPortTypes: ['BluetoothLE'] }, plays: true },
    { label: 'CarAudio', supported: true, enabled: true, info: { routeInputs: [{ portType: 'CarAudio' }] }, plays: true },
    { label: 'built-in despite available HFP', supported: true, enabled: true, info: {
      inputPortTypes: ['MicrophoneBuiltIn'], availableInputPortTypes: ['BluetoothHFP'],
    }, plays: false },
    { label: 'missing ports', supported: true, enabled: true, info: undefined, plays: false },
    { label: 'off', supported: true, enabled: false, info: { inputPortTypes: ['BluetoothHFP'] }, plays: false },
    { label: 'old native', supported: false, enabled: true, info: { inputPortTypes: ['BluetoothHFP'] }, plays: false },
  ])('only plays the cue for a supported active input: $label', async ({ supported, enabled, info, plays }) => {
    const playDictationStartCue = vi.fn(async () => true);
    let sendChunk!: (event: unknown) => void;
    let captureId = '';
    const native = {
      ...(supported ? { playDictationStartCue } : {}),
      addListener: vi.fn((event: string, listener: (event: unknown) => void) => {
        if (event === 'onAudioChunk') sendChunk = listener;
        return { remove: vi.fn() };
      }),
      start: vi.fn(async (options: { captureId: string }) => { captureId = options.captureId; return info; }),
      stop: vi.fn(async () => undefined),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
    const onChunk = vi.fn<(chunk: import('@/session/mobileRealtimeAudio').MobileRealtimeAudioChunk) => void>();
    const stop = await startMobileRealtimeAudio({ enableStartCue: enabled, onChunk });
    expect(native.start.mock.calls[0][0]).toEqual(expect.objectContaining({
      captureId, ...(supported && enabled ? { enableStartCue: true } : {}),
    }));
    sendChunk({ captureId, chunkIndex: 0, base64Pcm16: '6APoAw==', capturedAt: 10, durationMs: .125, sampleRate: 16000 });
    const cue = onChunk.mock.calls[0][0].playStartCue;
    if (plays) {
      expect(await cue?.()).toBe(true);
      expect(await cue?.()).toBe(false);
      expect(playDictationStartCue).toHaveBeenCalledExactlyOnceWith(captureId);
    } else {
      expect(cue).toBeUndefined();
      expect(playDictationStartCue).not.toHaveBeenCalled();
    }
    await stop();
    if (plays) expect(await cue?.()).toBe(false);
  });

  it.each([false, true])('delivers an early frame immediately and bounds the route wait (late=%s)', async late => {
    vi.useFakeTimers();
    try {
      let sendChunk!: (event: unknown) => void;
      let captureId = '';
      let revealRoute!: (value: { inputPortTypes: string[] }) => void;
      let startCalled!: () => void;
      const starting = new Promise<void>(resolve => { startCalled = resolve; });
      const playDictationStartCue = vi.fn(async () => true);
      const native = {
        addListener: vi.fn((event: string, listener: (event: unknown) => void) => {
          if (event === 'onAudioChunk') sendChunk = listener;
          return { remove: vi.fn() };
        }),
        start: vi.fn((options: { captureId: string }) => {
          captureId = options.captureId;
          return new Promise<{ inputPortTypes: string[] }>(resolve => {
            revealRoute = resolve;
            startCalled();
          });
        }),
        playDictationStartCue,
        stop: vi.fn(async () => undefined),
      };
      vi.mocked(requireNativeModule).mockReturnValue(native);
      const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
      const onChunk = vi.fn<(chunk: import('@/session/mobileRealtimeAudio').MobileRealtimeAudioChunk) => void>();
      const opening = startMobileRealtimeAudio({ enableStartCue: true, onChunk });
      await starting;
      sendChunk({ captureId, chunkIndex: 0, base64Pcm16: '6APoAw==', capturedAt: 10, durationMs: .125, sampleRate: 16000 });
      expect([...new Int16Array(onChunk.mock.calls[0][0].pcm16)]).toEqual([1000, 1000]);
      const onPlaybackRequested = vi.fn();
      const play = onChunk.mock.calls[0][0].playStartCue!(onPlaybackRequested);
      expect(playDictationStartCue).not.toHaveBeenCalled();
      if (late) {
        await vi.advanceTimersByTimeAsync(200);
        await expect(play).resolves.toBe(false);
      }
      revealRoute({ inputPortTypes: ['BluetoothHFP'] });
      const stop = await opening;
      await expect(play).resolves.toBe(!late);
      expect(playDictationStartCue).toHaveBeenCalledTimes(late ? 0 : 1);
      expect(onPlaybackRequested).toHaveBeenCalledTimes(late ? 0 : 1);
      await stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the recorder for an immediate retry and ignores late cleanup of the failed run', async () => {
    const draining = Promise.withResolvers<void>();
    const native = {
      addListener: vi.fn(() => ({ remove: vi.fn() })),
      start: vi.fn(async () => undefined),
      stop: vi.fn<() => Promise<void>>().mockReturnValueOnce(draining.promise).mockResolvedValue(undefined),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    let emit!: Parameters<import('@cindy/voice-input-core').AsrProvider['onEvent']>[0];
    const first = createMobileVoiceControllerSession({
      credential: dictationCredential(),
      asr: {
        onEvent(listener) { emit = listener; },
        async start() { emit({ type: 'connected', at: Date.now() }); },
        appendAudio: vi.fn(), flushAudio: vi.fn(async () => {}), stop: vi.fn(async () => {}),
      },
      refiner: null, initialDraft: '', onDraftChanged: vi.fn(),
    });
    vi.useFakeTimers();
    let retry: ReturnType<typeof startMobileRealtimeAudio> | undefined;
    try {
      await first.start();
      emit({ type: 'error', message: 'failed', at: Date.now() });
      retry = startMobileRealtimeAudio({ onChunk: vi.fn() });
      await vi.advanceTimersByTimeAsync(0);
      expect(native.start).toHaveBeenCalledOnce();
      draining.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(native.start).toHaveBeenCalledTimes(2);
      emit({ type: 'disconnected', at: Date.now() });
      await first.cancel();
      expect(native.stop).toHaveBeenCalledOnce();
    } finally {
      draining.resolve();
      await first.cancel();
      if (retry) await (await retry)();
      vi.useRealTimers();
    }
    expect(native.stop).toHaveBeenCalledTimes(2);
  });

  it('waits for the previous singleton recorder to finish starting and stopping before reuse', async () => {
    let finishStart!: () => void;
    let finishStop!: () => void;
    const native = {
      addListener: vi.fn(() => ({ remove: vi.fn() })),
      start: vi.fn(async (): Promise<void> => {})
        .mockImplementationOnce(() => new Promise<void>((resolve) => { finishStart = resolve; })),
      stop: vi.fn(async (): Promise<void> => {})
        .mockImplementationOnce(() => new Promise<void>((resolve) => { finishStop = resolve; })),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
    const first = startMobileRealtimeAudio({ onChunk: vi.fn() });
    await vi.waitFor(() => expect(finishStart).toBeTypeOf('function'));
    const second = startMobileRealtimeAudio({ onChunk: vi.fn() });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    const startsWhileStarting = native.start.mock.calls.length;
    const listenersWhileStarting = native.addListener.mock.calls.length;
    finishStart();
    const stopFirst = await first;
    const stopping = stopFirst();
    await vi.waitFor(() => expect(finishStop).toBeTypeOf('function'));
    const startsWhileStopping = native.start.mock.calls.length;
    finishStop();
    await stopping;
    const stopSecond = await second;
    await stopFirst();
    const stopsAfterOldCleanup = native.stop.mock.calls.length;
    await stopSecond();

    expect(startsWhileStarting).toBe(1);
    expect(listenersWhileStarting).toBe(2);
    expect(startsWhileStopping).toBe(1);
    expect(native.start).toHaveBeenCalledTimes(2);
    expect(stopsAfterOldCleanup).toBe(1);
    expect(native.stop).toHaveBeenCalledTimes(2);
  });

  it('aborts a queued capture without blocking subsequent captures or starting native audio', async () => {
    const native = {
      addListener: vi.fn(() => ({ remove: vi.fn() })),
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');

    const stopFirst = await startMobileRealtimeAudio({ onChunk: vi.fn() });
    const abortController = new AbortController();
    const abortedSecond = startMobileRealtimeAudio({
      onChunk: vi.fn(),
      signal: abortController.signal,
    });
    abortController.abort();
    await expect(abortedSecond).rejects.toThrow('aborted');

    const third = startMobileRealtimeAudio({ onChunk: vi.fn() });
    expect(native.start).toHaveBeenCalledTimes(1);
    await stopFirst();
    const stopThird = await third;
    expect(native.start).toHaveBeenCalledTimes(2);
    await stopThird();
    expect(native.stop).toHaveBeenCalledTimes(2);
  });

  it.each(['start', 'stop'] as const)('allows a new singleton recording after the previous %s rejects', async (failure) => {
    const native = {
      addListener: vi.fn(() => ({ remove: vi.fn() })),
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    native[failure].mockRejectedValueOnce(new Error('native failure'));
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
    const first = startMobileRealtimeAudio({ onChunk: vi.fn() });
    if (failure === 'start') await expect(first).rejects.toThrow('native failure');
    else await expect((await first)()).rejects.toThrow('native failure');
    const stop = await startMobileRealtimeAudio({ onChunk: vi.fn() });
    await stop();
    expect(native.start).toHaveBeenCalledTimes(2);
  });

  it.each(['subscribe', 'unsubscribe'] as const)('releases the singleton recorder after %s throws', async (failure) => {
    const remove = vi.fn();
    const native = {
      addListener: vi.fn(() => ({ remove })),
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    if (failure === 'subscribe') {
      native.addListener
        .mockImplementationOnce(() => ({ remove }))
        .mockImplementationOnce(() => { throw new Error('listener failure'); });
    } else {
      remove.mockImplementationOnce(() => { throw new Error('listener failure'); });
    }
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
    const first = startMobileRealtimeAudio({ onChunk: vi.fn() });
    if (failure === 'subscribe') await expect(first).rejects.toThrow('listener failure');
    else await expect((await first)()).rejects.toThrow('listener failure');
    expect(remove).toHaveBeenCalled();
    expect(native.stop).toHaveBeenCalledTimes(failure === 'subscribe' ? 0 : 1);
    const stop = await startMobileRealtimeAudio({ onChunk: vi.fn() });
    await stop();
  });

  it('decodes native PCM base64 payloads into ArrayBuffer chunks', async () => {
    const { __testing } = await import('@/session/mobileRealtimeAudio');

    const decoded = new Uint8Array(__testing.decodeBase64ToArrayBuffer('AQIDBA=='));

    expect(Array.from(decoded)).toEqual([1, 2, 3, 4]);
  });

  it('reports realtime audio as unavailable when the dev client has not linked the native module', async () => {
    const {
      __testing,
      isMobileRealtimeAudioAvailable,
      startMobileRealtimeAudio,
    } = await import('@/session/mobileRealtimeAudio');

    __testing.resetNativeBindingForTests();

    expect(isMobileRealtimeAudioAvailable()).toBe(false);
    await expect(startMobileRealtimeAudio({ onChunk: vi.fn() }))
      .rejects.toThrow('realtime microphone PCM capture');
  });

  it('hides voice UI when an Android build has no native PCM stream', async () => {
    const { shouldShowMobileVoiceUi } = await import('@/session/mobileRealtimeAudio');

    expect(shouldShowMobileVoiceUi('android')).toBe(false);
    expect(shouldShowMobileVoiceUi('ios')).toBe(true);
    expect(shouldShowMobileVoiceUi('web')).toBe(true);
  });

  it('streams and converts Android Expo AudioStream PCM into the ASR format', async () => {
    type StreamEvent = 'audioStreamBuffer' | 'audioStreamStatus';
    const listeners = new Map<StreamEvent, (event: never) => void>();
    const removedEvents: StreamEvent[] = [];
    const streamStart = vi.fn(async () => undefined);
    const streamStop = vi.fn();
    const streamRelease = vi.fn();
    let streamOptions: unknown;

    class MockExpoAudioStream {
      readonly id = 'android-pcm-stream';
      readonly sampleRate = 24_000;
      readonly channels = 2;
      readonly isStreaming = true;

      constructor(options: unknown) {
        streamOptions = options;
      }

      addListener(eventName: StreamEvent, listener: (event: never) => void) {
        listeners.set(eventName, listener);
        return {
          remove: () => {
            removedEvents.push(eventName);
            listeners.delete(eventName);
          },
        };
      }

      start = streamStart;
      stop = streamStop;
      release = streamRelease;
    }

    vi.mocked(requireNativeModule).mockImplementation((moduleName: string) => {
      if (moduleName === 'ExpoAudio') {
        return { AudioStream: MockExpoAudioStream };
      }
      throw new Error(`${moduleName} not linked`);
    });
    const {
      __testing,
      isMobileRealtimeAudioAvailable,
      shouldShowMobileVoiceUi,
      startMobileRealtimeAudio,
    } = await import('@/session/mobileRealtimeAudio');
    __testing.resetNativeBindingForTests();

    expect(isMobileRealtimeAudioAvailable()).toBe(true);
    expect(shouldShowMobileVoiceUi('android')).toBe(true);

    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(1_100)
      .mockReturnValueOnce(1_200)
      .mockReturnValueOnce(1_225)
      .mockReturnValue(1_300);
    const onChunk = vi.fn();
    const onError = vi.fn();
    const stopCapture = await startMobileRealtimeAudio({
      sampleRate: 12_000,
      onChunk,
      onError,
    });

    expect(streamOptions).toEqual({
      sampleRate: 12_000,
      channels: 1,
      encoding: 'int16',
    });
    expect(streamStart).toHaveBeenCalledTimes(1);

    const input = new ArrayBuffer(16);
    const inputView = new DataView(input);
    [
      1_000, 3_000,
      5_000, 7_000,
      9_000, 11_000,
      13_000, 15_000,
    ].forEach((sample, index) => inputView.setInt16(index * 2, sample, true));
    listeners.get('audioStreamBuffer')?.({
      data: input,
      sampleRate: 24_000,
      channels: 2,
      timestamp: 0.1,
    } as never);

    expect(onChunk).toHaveBeenCalledTimes(1);
    const chunk = onChunk.mock.calls[0]?.[0];
    expect(Array.from(new Int16Array(chunk.pcm16))).toEqual([2_000, 10_000]);
    expect(chunk.trace).toMatchObject({
      capturedAt: 1_200,
      convertedAt: 1_225,
      chunkIndex: 0,
      sampleRate: 12_000,
    });
    expect(chunk.trace.durationMs).toBeCloseTo(2 / 12_000 * 1_000);

    listeners.get('audioStreamStatus')?.({
      isStreaming: false,
    } as never);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(streamStop).toHaveBeenCalledTimes(1);
    expect(streamRelease).toHaveBeenCalledTimes(1);
    expect(removedEvents).toEqual(['audioStreamBuffer', 'audioStreamStatus']);

    await stopCapture();

    expect(streamStop).toHaveBeenCalledTimes(1);
    expect(streamRelease).toHaveBeenCalledTimes(1);
  });

  it('preserves non-integer resampling phase across native buffer boundaries', async () => {
    const { __testing } = await import('@/session/mobileRealtimeAudio');
    const convert = __testing.createExpoAudioPcm16Converter(16_000);

    const firstChunk = Int16Array.from(
      { length: 7 },
      (_, index) => index,
    );
    const secondChunk = Int16Array.from(
      { length: 7 },
      (_, index) => index + 7,
    );

    const firstOutput = new Int16Array(
      convert(firstChunk.buffer, 44_100, 1),
    );
    const secondOutput = new Int16Array(
      convert(secondChunk.buffer, 44_100, 1),
    );

    expect(Array.from(firstOutput)).toEqual([0, 2, 5]);
    expect(Array.from(secondOutput)).toEqual([8, 11, 13]);
    expect(firstOutput.length + secondOutput.length).toBe(
      Math.ceil(14 * 16_000 / 44_100),
    );
  });

  it('reuses an aligned mono PCM buffer when no conversion is needed', async () => {
    const { __testing } = await import('@/session/mobileRealtimeAudio');
    const input = new Int16Array([1, 2, 3]).buffer;

    expect(__testing.convertExpoAudioPcm16(input, 16_000, 1, 16_000))
      .toBe(input);
  });

  it('keeps the Android voice entry available to explicit E2E mock runs', async () => {
    vi.stubEnv('EXPO_PUBLIC_XDT_MOBILE_E2E_MOCK_AUDIO', '1');
    const { shouldShowMobileVoiceUi } = await import('@/session/mobileRealtimeAudio');

    expect(shouldShowMobileVoiceUi('android')).toBe(true);
  });

  it('distinguishes call configuration, first PCM, resumed PCM and a denied system resume', async () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const native = {
      start: vi.fn(async (options: { voiceProcessing?: boolean }) => ({
        sessionCategory: 'AVAudioSessionCategoryPlayAndRecord',
        sessionMode: options.voiceProcessing ? 'AVAudioSessionModeVoiceChat' : 'AVAudioSessionModeDefault',
        voiceProcessingActive: !!options.voiceProcessing,
        inputPortTypes: ['MicrophoneBuiltIn'], inputSampleRate: 48000, inputChannels: 1,
      })),
      stop: vi.fn(async () => undefined), enqueuePlayback: vi.fn(), stopPlayback: vi.fn(),
      addListener: (name: string, callback: (event: unknown) => void) => {
        listeners.set(name, callback);
        return { remove: () => listeners.delete(name) };
      },
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio, startMobileVoiceCallAudio } = await import('@/session/mobileRealtimeAudio');
    const stopDictation = await startMobileRealtimeAudio({ onChunk: vi.fn() });
    try {
      expect(logMobileVoice).toHaveBeenCalledWith('debug', 'capture input', expect.objectContaining({
        sessionMode: 'AVAudioSessionModeDefault', inputSampleRate: 48000,
      }));
    } finally {
      await stopDictation();
    }
    const onError = vi.fn();
    const onChunk = vi.fn();
    const audio = await startMobileVoiceCallAudio({ onError, onChunk });
    try {
      expect(logMobileVoice).toHaveBeenLastCalledWith('debug', 'voice call capture input', expect.objectContaining({
        sessionMode: 'AVAudioSessionModeVoiceChat', voiceProcessingActive: true, inputSampleRate: 48000,
      }));
      const packet = { chunkIndex: 0, base64Pcm16: '6APoAw==', capturedAt: 10, sampleRate: 16000, durationMs: .125 };
      listeners.get('onAudioChunk')!({ ...packet, captureId: 'previous' });
      expect(onChunk).not.toHaveBeenCalled();
      listeners.get('onAudioChunk')!(packet);
      expect(logMobileVoice).toHaveBeenLastCalledWith('debug', 'voice call first audio chunk', expect.objectContaining({ chunkIndex: 0 }));
      listeners.get('onAudioChunk')!({ ...packet, chunkIndex: 1, resumedAfterInterruption: true, interruptionReason: 0 });
      expect(onChunk).toHaveBeenCalledTimes(2);
      expect(logMobileVoice).toHaveBeenLastCalledWith('info', 'voice call capture resumed', expect.objectContaining({ interruptionReason: 0 }));
      listeners.get('onAudioError')!({ message: 'Realtime voice input was interrupted by the system.', interruptionOutcome: 'resume_denied', interruptionReason: 0 });
      expect(onError).toHaveBeenCalledWith(expect.any(Error), { canRetry: false });
      expect(logMobileVoice).toHaveBeenLastCalledWith('warn', 'voice call system interruption', expect.objectContaining({
        receivedAudio: true, interruptionReason: 0, outcome: 'resume_denied',
      }));
      listeners.get('onAudioError')!({ message: 'Realtime audio playback failed.', playbackFailed: true });
      expect(onError).toHaveBeenLastCalledWith(expect.any(Error), { canRetry: true, playbackFailed: true });
    } finally {
      await audio.stop();
    }
  });

  it('stops an aborted native call startup before allowing the next capture', async () => {
    const started = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const native = {
      start: vi.fn<() => Promise<void>>().mockResolvedValue(undefined).mockReturnValueOnce(started.promise),
      stop: vi.fn<() => Promise<void>>().mockResolvedValue(undefined).mockReturnValueOnce(stopped.promise),
      enqueuePlayback: vi.fn(async () => true),
      stopPlayback: vi.fn(async () => ({ itemId: null, playedMs: 0 })),
      addListener: vi.fn(() => ({ remove: vi.fn() })),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileVoiceCallAudio } = await import('@/session/mobileRealtimeAudio');
    const abort = new AbortController();
    const first = startMobileVoiceCallAudio({ signal: abort.signal, onChunk: vi.fn() });
    await Promise.resolve();
    expect(native.start).toHaveBeenCalledOnce();
    const next = startMobileVoiceCallAudio({ onChunk: vi.fn() });
    abort.abort();
    await vi.waitFor(() => expect(native.stop).toHaveBeenCalledOnce());
    for (const { value } of native.addListener.mock.results) expect(value.remove).toHaveBeenCalledOnce();
    expect(native.start).toHaveBeenCalledOnce();
    stopped.resolve();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const handle = await next;
    started.resolve();
    await Promise.resolve();
    expect(native.start).toHaveBeenCalledTimes(2);
    expect(native.stop).toHaveBeenCalledOnce();
    await handle.stop();
  });

  it('rechecks a queued voice call after prior capture releases and scopes allowBackground', async () => {
    const native = {
      start: vi.fn(async (_options?: unknown) => undefined),
      stop: vi.fn(async () => undefined),
      enqueuePlayback: vi.fn(async () => true),
      stopPlayback: vi.fn(async () => ({ itemId: null, playedMs: 0 })),
      addListener: vi.fn(() => ({ remove: vi.fn() })),
    };
    vi.mocked(requireNativeModule).mockReturnValue(native);
    const { startMobileRealtimeAudio, startMobileVoiceCallAudio } = await import(
      '@/session/mobileRealtimeAudio'
    );

    const stopDictation = await startMobileRealtimeAudio({ onChunk: () => {} });
    let stillActive = true;
    const queuedCall = startMobileVoiceCallAudio({
      allowBackground: true,
      canStart: () => stillActive,
      onChunk: () => {},
    });
    stillActive = false;
    await stopDictation();
    await expect(queuedCall).rejects.toThrow('call_ended');
    expect(native.start).toHaveBeenCalledTimes(1);

    const carPlayHandle = await startMobileVoiceCallAudio({
      allowBackground: true,
      onChunk: () => {},
    });
    await carPlayHandle.stop();
    expect(native.start.mock.calls[1]?.[0]).toMatchObject({
      voiceProcessing: true,
      allowBackground: true,
    });

    const phoneHandle = await startMobileVoiceCallAudio({ onChunk: () => {} });
    await phoneHandle.stop();
    expect(native.start.mock.calls[2]?.[0]).toMatchObject({ voiceProcessing: true });
    expect(native.start.mock.calls[2]?.[0]).not.toHaveProperty('allowBackground');
  });

  it.each([
    { caller: 'current', nativeRounds: true },
    { caller: 'current', nativeRounds: false },
    { caller: 'previous', nativeRounds: true },
    { caller: 'previous', nativeRounds: false },
  ])('keeps mute working across a reopen with a $caller caller and nativeRounds=$nativeRounds', async ({ caller, nativeRounds }) => {
    const current = caller === 'current';
    let onNativeChunk!: (event: unknown) => void;
    let native = { muted: false, round: 0 };
    const packet = (chunkIndex: number) => ({
      chunkIndex, base64Pcm16: '6APoAw==', capturedAt: 10, sampleRate: 16000, durationMs: .125,
      ...(nativeRounds ? { captureRound: native.round } : {}),
    });
    const start = vi.fn(async (options: { captureMuted?: boolean; captureRound?: number }) => {
      native = nativeRounds
        ? { muted: options.captureMuted ?? false, round: options.captureRound ?? 0 }
        : { muted: false, round: 0 };
      onNativeChunk(packet(0));
      return { inputPortTypes: [], ...(nativeRounds ? { captureRound: native.round } : {}) };
    });
    const setCaptureMuted = vi.fn(async (...args: [muted: boolean, round?: number]) => {
      if (args.length > (nativeRounds ? 2 : 1)) throw new Error('Received too many arguments.');
      const [muted, round = native.round + (muted === native.muted ? 0 : 1)] = args;
      native = { muted, round };
    });
    vi.mocked(requireNativeModule).mockReturnValue({
      start,
      setCaptureMuted,
      stop: vi.fn(async () => undefined),
      enqueuePlayback: vi.fn(async () => true),
      stopPlayback: vi.fn(async () => ({ itemId: null, playedMs: 0 })),
      addListener: vi.fn((name: string, callback: (event: unknown) => void) => {
        if (name === 'onAudioChunk') onNativeChunk = callback;
        return { remove: vi.fn() };
      }),
    });
    const { startMobileVoiceCallAudio } = await import('@/session/mobileRealtimeAudio');
    let wanted = { muted: false, round: 0 };
    const rounds: unknown[] = [];
    const open = () => startMobileVoiceCallAudio({
      ...(current ? { captureState: () => wanted } : {}),
      onChunk: (chunk) => { rounds.push('captureRound' in chunk ? chunk.captureRound : 'none'); },
    });
    const change = async (handle: Awaited<ReturnType<typeof open>>, muted: boolean) => {
      wanted = { muted, round: wanted.round + 1 };
      if (current) await handle.setCaptureMuted(muted, wanted.round);
      else await handle.setCaptureMuted(muted);
    };

    const first = await open();
    expect(first.captureRound).toBe(nativeRounds ? 0 : undefined);
    expect('captureRound' in first).toBe(nativeRounds);
    await change(first, true);
    await first.stop();
    const second = await open();
    if (!nativeRounds || !current) await second.setCaptureMuted(true);
    expect(native.muted).toBe(true);
    await change(second, false);
    onNativeChunk(packet(1));
    expect(native.muted).toBe(false);
    await second.stop();

    expect(start.mock.calls.map(([options]) => [options.captureMuted, options.captureRound])).toEqual(
      current ? [[false, 0], [true, 1]] : [[undefined, undefined], [undefined, undefined]],
    );
    expect(setCaptureMuted.mock.calls).toEqual(
      nativeRounds && current ? [[true, 1], [false, 2]] : [[true], [true], [false]],
    );
    expect(rounds).toEqual(nativeRounds ? (current ? [0, 1, 2] : [0, 0, 2]) : ['none', 'none', 'none']);
  });

  it('restarts native capture once when no first chunk arrives and stops mic cleanly if restart still produces no audio', async () => {
    vi.useFakeTimers();
    try {
      type Packet = { captureId: string; chunkIndex: number; base64Pcm16: string; capturedAt: number; sampleRate: number; durationMs: number };
      const activeListeners = new Map<string, (event: Packet) => void>();
      const startedIds: string[] = [];
      const native = {
        addListener: vi.fn((name: string, callback: (event: Packet) => void) => {
          activeListeners.set(name, callback);
          return { remove: vi.fn(() => { activeListeners.delete(name); }) };
        }),
        start: vi.fn(async (options: { captureId: string }) => {
          startedIds.push(options.captureId);
          return { backend: 'ios-native' as const, inputPortTypes: ['BluetoothHFP'], inputSampleRate: 24000, inputChannels: 1 };
        }),
        stop: vi.fn(async () => undefined),
      };
      vi.mocked(requireNativeModule).mockReturnValue(native);
      const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
      const onChunk = vi.fn();
      const onError = vi.fn();

      const stopFirst = await startMobileRealtimeAudio({ onChunk, onError });
      expect(startedIds).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_500);
      expect(native.stop).toHaveBeenCalledTimes(1);
      expect(native.start).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();

      activeListeners.get('onAudioChunk')?.({
        captureId: startedIds[1]!,
        chunkIndex: 0,
        base64Pcm16: '6APoAw==',
        capturedAt: 100,
        sampleRate: 16000,
        durationMs: 20,
      });
      expect(onChunk).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onError).not.toHaveBeenCalled();
      await stopFirst();

      native.stop.mockClear();
      native.start.mockClear();
      const stopSecond = await startMobileRealtimeAudio({ onChunk, onError });
      await vi.advanceTimersByTimeAsync(5_500);
      expect(native.stop).toHaveBeenCalledTimes(1);
      expect(native.start).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(3_500);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(native.stop).toHaveBeenCalledTimes(2);
      expect(activeListeners.size).toBe(0);

      const stopThird = await startMobileRealtimeAudio({ onChunk, onError });
      expect(native.start).toHaveBeenCalledTimes(3);
      await stopSecond();
      expect(native.stop).toHaveBeenCalledTimes(2);
      await stopThird();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still completes restart and guards the restarted capture when a late chunk arrives during recovery stop', async () => {
    vi.useFakeTimers();
    try {
      type Packet = { captureId: string; chunkIndex: number; base64Pcm16: string; capturedAt: number; sampleRate: number; durationMs: number };
      const activeListeners = new Map<string, (event: Packet) => void>();
      const startedIds: string[] = [];
      let finishRecoveryStop!: () => void;
      const native = {
        addListener: vi.fn((name: string, callback: (event: Packet) => void) => {
          activeListeners.set(name, callback);
          return { remove: vi.fn(() => { activeListeners.delete(name); }) };
        }),
        start: vi.fn(async (options: { captureId: string }) => {
          startedIds.push(options.captureId);
          return { backend: 'ios-native' as const, inputPortTypes: ['BluetoothHFP'], inputSampleRate: 24000, inputChannels: 1 };
        }),
        stop: vi.fn()
          .mockImplementationOnce(() => new Promise<void>((resolve) => { finishRecoveryStop = resolve; }))
          .mockResolvedValue(undefined),
      };
      vi.mocked(requireNativeModule).mockReturnValue(native);
      const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
      const onChunk = vi.fn();
      const onError = vi.fn();

      const stop = await startMobileRealtimeAudio({ onChunk, onError });
      await vi.advanceTimersByTimeAsync(5_500);
      expect(native.stop).toHaveBeenCalledTimes(1);
      expect(native.start).toHaveBeenCalledTimes(1);

      activeListeners.get('onAudioChunk')?.({
        captureId: startedIds[0]!,
        chunkIndex: 0,
        base64Pcm16: '6APoAw==',
        capturedAt: 100,
        sampleRate: 16000,
        durationMs: 20,
      });
      expect(onChunk).toHaveBeenCalledTimes(1);

      finishRecoveryStop();
      await Promise.resolve();
      await Promise.resolve();
      expect(native.start).toHaveBeenCalledTimes(2);
      expect(startedIds).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(3_500);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(native.stop).toHaveBeenCalledTimes(2);
      expect(activeListeners.size).toBe(0);
      await stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts an in-flight recovery restart when native reports an error or caller stops during recovery', async () => {
    vi.useFakeTimers();
    try {
      type ErrorEvent = { captureId?: string; message: string };
      const activeListeners = new Map<string, (event: ErrorEvent) => void>();
      const startedIds: string[] = [];
      let finishErrorRecoveryStop!: () => void;
      let finishCallerRecoveryStop!: () => void;
      const native = {
        addListener: vi.fn((name: string, callback: (event: ErrorEvent) => void) => {
          activeListeners.set(name, callback);
          return { remove: vi.fn(() => { activeListeners.delete(name); }) };
        }),
        start: vi.fn(async (options: { captureId: string }) => {
          startedIds.push(options.captureId);
          return { backend: 'ios-native' as const, inputPortTypes: ['BluetoothHFP'], inputSampleRate: 24000, inputChannels: 1 };
        }),
        stop: vi.fn()
          .mockImplementationOnce(() => new Promise<void>((resolve) => { finishErrorRecoveryStop = resolve; }))
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(() => new Promise<void>((resolve) => { finishCallerRecoveryStop = resolve; }))
          .mockResolvedValue(undefined),
      };
      vi.mocked(requireNativeModule).mockReturnValue(native);
      const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
      const onError = vi.fn();

      const stopFirst = await startMobileRealtimeAudio({ onChunk: vi.fn(), onError });
      await vi.advanceTimersByTimeAsync(5_500);
      expect(native.start).toHaveBeenCalledTimes(1);

      activeListeners.get('onAudioError')?.({
        captureId: startedIds[0]!,
        message: 'Realtime audio route configuration changed.',
      });
      expect(onError).toHaveBeenCalledTimes(1);
      finishErrorRecoveryStop();
      await Promise.resolve();
      await Promise.resolve();
      await stopFirst();
      expect(native.start).toHaveBeenCalledTimes(1);
      expect(activeListeners.size).toBe(0);

      onError.mockClear();
      const stopSecond = await startMobileRealtimeAudio({ onChunk: vi.fn(), onError });
      await vi.advanceTimersByTimeAsync(5_500);
      expect(native.start).toHaveBeenCalledTimes(2);

      const stoppingSecond = stopSecond();
      finishCallerRecoveryStop();
      await stoppingSecond;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(native.start).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops the restarted capture when an in-flight native error from the pre-restart captureId arrives during start', async () => {
    vi.useFakeTimers();
    try {
      type ErrorEvent = { captureId?: string; message: string };
      const activeListeners = new Map<string, (event: ErrorEvent) => void>();
      const startedIds: string[] = [];
      let finishRestartStart!: () => void;
      const native = {
        addListener: vi.fn((name: string, callback: (event: ErrorEvent) => void) => {
          activeListeners.set(name, callback);
          return { remove: vi.fn(() => { activeListeners.delete(name); }) };
        }),
        start: vi.fn()
          .mockImplementationOnce(async (options: { captureId: string }) => {
            startedIds.push(options.captureId);
            return { backend: 'ios-native' as const, inputPortTypes: ['BluetoothHFP'], inputSampleRate: 24000, inputChannels: 1 };
          })
          .mockImplementationOnce((options: { captureId: string }) => {
            startedIds.push(options.captureId);
            return new Promise((resolve) => {
              finishRestartStart = () => resolve({
                backend: 'ios-native' as const,
                inputPortTypes: ['BluetoothHFP'],
                inputSampleRate: 24000,
                inputChannels: 1,
              });
            });
          }),
        stop: vi.fn(async () => undefined),
      };
      vi.mocked(requireNativeModule).mockReturnValue(native);
      const { startMobileRealtimeAudio } = await import('@/session/mobileRealtimeAudio');
      const onError = vi.fn();

      const stop = await startMobileRealtimeAudio({ onChunk: vi.fn(), onError });
      await vi.advanceTimersByTimeAsync(5_500);
      expect(startedIds).toHaveLength(2);
      expect(native.stop).toHaveBeenCalledTimes(1);

      activeListeners.get('onAudioError')?.({
        captureId: 'foreign-session',
        message: 'stale error from previous session',
      });
      expect(onError).not.toHaveBeenCalled();

      activeListeners.get('onAudioError')?.({
        captureId: startedIds[0]!,
        message: 'Microphone capture produced no audio frames.',
      });
      expect(onError).toHaveBeenCalledTimes(1);

      finishRestartStart();
      await Promise.resolve();
      await Promise.resolve();
      await stop();
      expect(native.stop).toHaveBeenCalledTimes(2);
      expect(activeListeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
