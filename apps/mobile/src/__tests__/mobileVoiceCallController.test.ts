import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  DL_VOICE_CALL_CHANNEL,
  type RemoteVoiceCallPushPayload,
} from '@cindy/device-link';
import { setStructuredDiagnosticSink } from '@/debug/structuredDiagnosticEvents';
import { encodeBytesToBase64, encodeWatchAudioFrame } from '@/watch-voice/protocol';
import { startWatchVoiceCallAudio, watchVoiceAudioBridge } from '@/watch-voice/watchAudioHandle';
import {
  MobileVoiceCallController,
  type MobileVoiceCallControllerDeps,
} from '@/voice-call/MobileVoiceCallController';
import type {
  MobileRealtimeAudioChunk,
  MobileVoiceCallAudioHandle,
} from '@/session/mobileRealtimeAudio';

type AudioCallbacks = {
  onChunk: (chunk: MobileRealtimeAudioChunk) => void;
  onError: (error: Error, recovery?: { canRetry: boolean; playbackFailed?: boolean }) => void;
  onPlaybackLevel: (event: { itemId: string; level: number; playedMs: number }) => void;
  onPlaybackFinished: (event: { itemId: string; playedMs: number }) => void;
};

function makeHarness(overrides: Partial<MobileVoiceCallControllerDeps> = {}) {
  const pushListeners = new Set<(deviceId: string, payload: RemoteVoiceCallPushPayload) => void>();
  const invokes: Array<{ deviceId: string; channel: string; args?: unknown[] }> = [];
  let audioCallbacks: AudioCallbacks | null = null;
  let audioStartCount = 0;

  const audioHandle: MobileVoiceCallAudioHandle = {
    stop: vi.fn(async () => undefined),
    enqueuePlayback: vi.fn(async () => true),
    stopPlayback: vi.fn(async () => ({ itemId: 'item-1', playedMs: 640 })),
    setCaptureMuted: vi.fn(async () => undefined),
    setAllowBackground: vi.fn(async () => undefined),
    playCue: vi.fn(async () => undefined),
  };

  const invokeImpl = vi.fn(async (deviceId: string, channel: string, args?: unknown[]) => {
    invokes.push({ deviceId, channel, args });
    const req = args?.[0] as { op?: string; muted?: boolean } | undefined;
    if (req?.op === 'start') {
      return {
        callId: 'call-1',
        inputGeneration: 1,
        modelName: 'Cindy Realtime',
        voice: 'marin',
        sampleRate: 16_000,
        playbackSampleRate: 24_000,
      };
    }
    if (req?.op === 'set-muted') {
      return { muted: Boolean(req.muted), inputGeneration: 2 };
    }
    return { ok: true };
  });

  const startAudioImpl = vi.fn(async (opts: Parameters<MobileVoiceCallControllerDeps['startAudio']>[0]) => {
    audioStartCount += 1;
    audioCallbacks = {
      onChunk: opts.onChunk,
      onError: opts.onError,
      onPlaybackLevel: opts.onPlaybackLevel,
      onPlaybackFinished: opts.onPlaybackFinished,
    };
    return audioHandle;
  });

  const deps: MobileVoiceCallControllerDeps = {
    deviceId: 'host-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
    locale: 'zh-CN',
    isAudioSupported: () => true,
    requestMicPermission: async () => 'granted',
    invoke: invokeImpl as MobileVoiceCallControllerDeps['invoke'],
    subscribePush: (listener) => {
      pushListeners.add(listener);
      return () => pushListeners.delete(listener);
    },
    startAudio: startAudioImpl,
    createCallId: () => 'call-1',
    pingIntervalMs: 15_000,
    micRecoveryDelayMs: 50,
    ...overrides,
  };

  const controller = new MobileVoiceCallController(deps);

  const emitPush = (payload: RemoteVoiceCallPushPayload, deviceId = 'host-1') => {
    for (const listener of pushListeners) listener(deviceId, payload);
  };

  return {
    controller,
    invokes,
    invokeImpl,
    startAudioImpl,
    audioHandle,
    emitPush,
    getAudioCallbacks: () => audioCallbacks,
    getAudioStartCount: () => audioStartCount,
  };
}

function makePcmChunk(byteLength: number): MobileRealtimeAudioChunk {
  const buf = new ArrayBuffer(byteLength);
  const view = new DataView(buf);
  for (let i = 0; i < byteLength; i += 2) {
    view.setInt16(i, 4000, true);
  }
  return {
    pcm16: buf,
    trace: {
      capturedAt: 0,
      convertedAt: 0,
      chunkIndex: 0,
      sampleRate: 16_000,
      durationMs: Math.round((byteLength / 2 / 16_000) * 1000),
    },
  };
}

describe('MobileVoiceCallController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('degrades cleanly with unsupported_native when running on an older native binary', async () => {
    const h = makeHarness({ isAudioSupported: () => false });
    await h.controller.start();
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'unsupported_native',
    });
    expect(h.invokes).toHaveLength(0);
  });

  it('classifies CHANNEL_NOT_ALLOWED from an older Desktop host as unsupported_host', async () => {
    const err = Object.assign(new Error('CHANNEL_NOT_ALLOWED'), { code: 'CHANNEL_NOT_ALLOWED' });
    const h = makeHarness({
      invoke: vi.fn(async () => {
        throw err;
      }),
    });
    await h.controller.start();
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'unsupported_host',
    });
  });

  it.each([
    [new DeviceLinkError('NOT_CONNECTED', 'device-link client is not ready'), 'host_offline'],
    [new DeviceLinkError('LINK_NOT_OPEN', 'link closed during pre-send recovery'), 'host_offline'],
    [new Error('VOICE_CALL_UNAVAILABLE: Voice call service is not ready'), 'unsupported_host'],
    [new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'), 'connection'],
    [new Error('VOICE_CALL_FAILED: realtime_unavailable'), 'connection'],
  ])('explains a refused start: %s', async (refusal, error) => {
    const h = makeHarness({ invoke: vi.fn(async () => { throw refusal; }) });
    await h.controller.start();
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'error', error });
  });

  it('points to the voice model when the computer cannot stream its audio format', async () => {
    const h = makeHarness();
    await h.controller.start();
    h.emitPush({ callId: 'call-1', event: { type: 'error', text: 'speech_format_unsupported' } });
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'error', error: 'model_unavailable' });
  });

  it('keeps a live call through a heartbeat that finds the link briefly closed', async () => {
    const h = makeHarness();
    await h.controller.start();
    for (const code of ['NOT_CONNECTED', 'LINK_NOT_OPEN'] as const) {
      h.invokeImpl.mockRejectedValueOnce(new DeviceLinkError(code, 'link changed'));
      await vi.advanceTimersByTimeAsync(15_000);
    }
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', error: null });
    await h.controller.end();
  });

  it.each([1, 29, 31, 46])('keeps one heartbeat across a %i second audio startup', async (seconds) => {
    const h = makeHarness();
    const audio = Promise.withResolvers<MobileVoiceCallAudioHandle>();
    h.startAudioImpl.mockReturnValueOnce(audio.promise);
    const start = h.controller.start();
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    expect(h.controller.getSnapshot().phase).toBe('microphone');
    expect(h.audioHandle.playCue).not.toHaveBeenCalled();
    const pings = () => h.invokes.filter(({ args }) => (args?.[0] as { op: string }).op === 'ping');
    expect(pings()).toHaveLength(Math.floor(seconds / 15));
    audio.resolve(h.audioHandle);
    await start;
    expect(h.controller.getSnapshot().phase).toBe('listening');
    expect(h.audioHandle.playCue).toHaveBeenCalledExactlyOnceWith('connected');
    await vi.advanceTimersByTimeAsync((76 - seconds) * 1000);
    expect(pings().map(({ args }) => args?.[0])).toEqual(
      Array(5).fill({ op: 'ping', callId: 'call-1' }),
    );
    await h.controller.end();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds speaker setup and native capture together and retires a late handle', async () => {
    const gate = Promise.withResolvers<undefined>();
    const audio = Promise.withResolvers<MobileVoiceCallAudioHandle>();
    const h = makeHarness({ createSpeakerGate: () => gate.promise });
    h.startAudioImpl.mockReturnValueOnce(audio.promise);
    const settled = vi.fn();
    void h.controller.start().then(settled);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(h.startAudioImpl).not.toHaveBeenCalled();
    expect(h.invokes.map(({ args }) => (args?.[0] as { op: string }).op)).toEqual(['start', 'ping', 'ping']);
    gate.resolve(undefined);
    await vi.advanceTimersByTimeAsync(28_999);
    expect(h.controller.getSnapshot().phase).toBe('microphone');
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'error', error: 'microphone' });
    expect(h.invokes.at(-1)?.args).toEqual([{ op: 'end', callId: 'call-1' }]);
    expect(vi.getTimerCount()).toBe(0);
    const callbacks = h.startAudioImpl.mock.calls[0]![0];
    expect(callbacks.signal?.aborted).toBe(true);
    expect(callbacks.canStart?.()).toBe(false);
    callbacks.onChunk(makePcmChunk(2560));
    callbacks.onError(new Error('late error'));
    audio.resolve(h.audioHandle);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    expect(h.audioHandle.playCue).not.toHaveBeenCalled();
    expect(h.controller.getSnapshot().error).toBe('microphone');
    expect(h.invokes.at(-1)?.args).toEqual([{ op: 'end', callId: 'call-1' }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not announce a late capture if the desktop rejects a startup heartbeat', async () => {
    const h = makeHarness();
    const audio = Promise.withResolvers<MobileVoiceCallAudioHandle>();
    h.startAudioImpl.mockReturnValueOnce(audio.promise);
    const start = h.controller.start();
    await vi.advanceTimersByTimeAsync(14_999);
    h.invokeImpl.mockRejectedValueOnce(new Error('call_ended'));
    await vi.advanceTimersByTimeAsync(1);
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'error', error: 'connection' });
    await start;
    audio.resolve(h.audioHandle);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    expect(h.audioHandle.playCue).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a late speaker gate after cancellation without ending the replacement call', async () => {
    const gate = { begin: vi.fn(), push: vi.fn(), finish: vi.fn(), abort: vi.fn() };
    const pending = Promise.withResolvers<typeof gate>();
    const h = makeHarness({
      createSpeakerGate: vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined),
      createCallId: vi.fn().mockReturnValueOnce('first').mockReturnValue('next'),
    });
    const settled = vi.fn();
    void h.controller.start().then(settled);
    await vi.advanceTimersByTimeAsync(16_000);
    await h.controller.end();
    expect(settled).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await h.controller.start();
    pending.resolve(gate);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(gate.abort).toHaveBeenCalledOnce();
    expect(gate.begin).not.toHaveBeenCalled();
    expect(h.startAudioImpl).toHaveBeenCalledOnce();
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', callId: 'next' });
    expect(h.invokes.filter(({ args }) => (args?.[0] as { op: string }).op === 'end')
      .map(({ args }) => args?.[0])).toEqual([{ op: 'end', callId: 'first' }]);
    await h.controller.end();
  });

  it('runs full-duplex start, coalesced uplink audio, downlink playback, barge-in, mute, and end', async () => {
    const h = makeHarness();
    await h.controller.start();

    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'listening',
      callId: 'call-1',
      modelName: 'Cindy Realtime',
      voice: 'marin',
    });
    expect(h.audioHandle.playCue).toHaveBeenCalledWith('connected');
    expect(h.invokes[0]).toEqual({
      deviceId: 'host-1',
      channel: DL_VOICE_CALL_CHANNEL,
      args: [{ op: 'start', callId: 'call-1', botId: 'bot-1', sessionId: 'sess-1', locale: 'zh-CN' }],
    });

    h.getAudioCallbacks()!.onChunk(makePcmChunk(1280));
    expect(h.invokes.filter((i) => (i.args?.[0] as { op?: string })?.op === 'audio')).toHaveLength(0);
    h.getAudioCallbacks()!.onChunk(makePcmChunk(1280));
    await Promise.resolve();
    const audioInvokes = h.invokes.filter((i) => (i.args?.[0] as { op?: string })?.op === 'audio');
    expect(audioInvokes).toHaveLength(1);
    expect(audioInvokes[0]?.args?.[0]).toMatchObject({
      op: 'audio',
      callId: 'call-1',
      inputGeneration: 1,
    });

    h.emitPush({
      callId: 'call-1',
      event: {
        type: 'realtime-audio-chunk',
        itemId: 'item-1',
        seq: 1,
        pcmBase64: 'AAAA',
        sampleRate: 24_000,
        done: false,
      },
    });
    expect(h.controller.getSnapshot().phase).toBe('preparing');
    expect(h.audioHandle.enqueuePlayback).toHaveBeenCalledWith('item-1', 'AAAA', 24_000, false);

    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-1', level: 0.7, playedMs: 320 });
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'speaking', level: 0.7 });

    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-thinking' },
    });
    expect(h.controller.getSnapshot().phase).toBe('speaking');

    await h.controller.interrupt();
    expect(h.controller.getSnapshot().phase).toBe('listening');
    expect(h.invokes.at(-1)?.args?.[0]).toEqual({
      op: 'interrupt',
      callId: 'call-1',
      position: { itemId: 'item-1', playedMs: 640 },
    });

    await h.controller.toggleMute();
    expect(h.controller.getSnapshot().muted).toBe(true);
    expect(h.audioHandle.setCaptureMuted).toHaveBeenCalledWith(true);
    h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
    await Promise.resolve();
    expect(h.invokes.filter((i) => (i.args?.[0] as { op?: string })?.op === 'audio')).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.invokes.some((i) => (i.args?.[0] as { op?: string })?.op === 'ping')).toBe(true);

    await h.controller.end();
    expect(h.controller.getSnapshot().phase).toBe('idle');
    expect(h.audioHandle.stop).toHaveBeenCalled();
    expect(h.invokes.at(-1)?.args?.[0]).toEqual({ op: 'end', callId: 'call-1' });
  });

  it('reports the played position when the desktop announces a realtime interruption', async () => {
    const h = makeHarness();
    await h.controller.start();
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-1', level: 0.7, playedMs: 320 });
    h.emitPush({ callId: 'call-1', event: { type: 'realtime-interrupt', throughResponse: 2 } });
    await vi.waitFor(() => expect(h.invokes.some((entry) => (entry.args?.[0] as { op?: string })?.op === 'interrupt')).toBe(true));
    expect(h.invokes.at(-1)?.args?.[0]).toEqual({
      op: 'interrupt', callId: 'call-1', throughResponse: 2,
      position: { itemId: 'item-1', playedMs: 640 },
    });
    await h.controller.end();
  });

  it('plays reconnect cues, suppresses uplink while reconnecting, and recovers on reconnected', async () => {
    const h = makeHarness();
    await h.controller.start();
    (h.audioHandle.playCue as ReturnType<typeof vi.fn>).mockClear();

    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-reconnecting', attempt: 1, maxAttempts: 3 },
    });
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'connecting',
      reconnecting: { attempt: 1, maxAttempts: 3 },
    });
    expect(h.audioHandle.playCue).toHaveBeenCalledWith('disconnect');
    expect(h.audioHandle.stopPlayback).toHaveBeenCalled();

    h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
    await Promise.resolve();
    expect(h.invokes.filter((i) => (i.args?.[0] as { op?: string })?.op === 'audio')).toHaveLength(0);

    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-reconnected' },
    });
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'listening',
      reconnecting: null,
    });
    expect(h.audioHandle.playCue).toHaveBeenCalledWith('reconnected');
  });

  it.each([1, 3])('releases a capture after %i errors before the start receipt and recovers once', async (count) => {
    const h = makeHarness();
    h.startAudioImpl.mockImplementationOnce(async ({ onError }) => {
      const error = new Error('Realtime audio route configuration changed.');
      for (let index = 0; index < count; index++) onError(error);
      return h.audioHandle;
    });
    await h.controller.start();
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    expect(h.controller.getSnapshot().phase).toBe('microphone');
    expect(h.audioHandle.playCue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60);
    expect(h.startAudioImpl).toHaveBeenCalledTimes(2);
    h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
    await Promise.resolve();
    expect(h.invokes.map(({ args }) => (args?.[0] as { op: string }).op)).toContain('audio');
    expect(h.controller.getSnapshot().phase).toBe('listening');
  });

  it('cancels a pending restart when its handle fails during background setup', async () => {
    const h = makeHarness();
    await h.controller.start();
    h.controller.setAllowBackground(true);
    const healthy = { ...h.audioHandle, stop: vi.fn(async () => undefined) };
    h.startAudioImpl.mockResolvedValueOnce({
      ...h.audioHandle,
      setAllowBackground: () => new Promise(() => {}),
    }).mockResolvedValueOnce(healthy);
    h.getAudioCallbacks()!.onError(new Error('capture_stalled'));
    await vi.advanceTimersByTimeAsync(50);
    const first = h.startAudioImpl.mock.calls[1]![0];
    first.onError(new Error('capture_stalled'));
    await vi.advanceTimersByTimeAsync(50);
    expect(first.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', error: null });
    expect(healthy.stop).not.toHaveBeenCalled();
    await h.controller.end();
    expect(healthy.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['end', 'pauseForBackground'] as const)('aborts a pending restart on %s', async (leave) => {
    const h = makeHarness();
    await h.controller.start();
    h.startAudioImpl.mockReturnValueOnce(new Promise(() => {}));
    h.getAudioCallbacks()!.onError(new Error('capture_stalled'));
    await vi.advanceTimersByTimeAsync(50);
    await h.controller[leave]();
    expect(h.startAudioImpl.mock.calls[1]![0].signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops a late handle after timeout and ignores its callbacks during a successful retry', async () => {
    const h = makeHarness();
    await h.controller.start();
    let complete!: (handle: MobileVoiceCallAudioHandle) => void;
    h.startAudioImpl.mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    h.getAudioCallbacks()!.onError(new Error('capture_stalled'));
    await vi.advanceTimersByTimeAsync(60_100);
    const expired = h.startAudioImpl.mock.calls[1]![0];
    expect(expired.signal?.aborted).toBe(true);
    expect(expired.canStart?.()).toBe(false);
    const late = { ...h.audioHandle, stop: vi.fn(async () => undefined) };
    complete(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.stop).toHaveBeenCalledOnce();
    expired.onError(new Error('interrupted'), { canRetry: false });
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', error: null });
    await h.controller.end();
  });

  it('fails after two hung microphone recovery starts instead of waiting forever', async () => {
    const h = makeHarness();
    await h.controller.start();
    h.startAudioImpl.mockReturnValue(new Promise(() => {}));
    h.getAudioCallbacks()!.onError(new Error('capture_stalled'));
    await vi.advanceTimersByTimeAsync(60_099);
    expect(h.startAudioImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2);
    expect(h.startAudioImpl).toHaveBeenCalledTimes(3);
    expect(h.controller.getSnapshot().phase).toBe('listening');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.startAudioImpl).toHaveBeenCalledTimes(3);
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'error', error: 'microphone' });
    expect(h.invokes.filter(({ args }) => (args?.[0] as { op: string }).op === 'end')
      .map(({ args }) => args?.[0])).toEqual([{ op: 'end', callId: 'call-1' }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('respects a system interruption with no permission to resume capture', async () => {
    const h = makeHarness();
    await h.controller.start();
    h.getAudioCallbacks()!.onError(new Error('interrupted'), { canRetry: false });
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.getAudioStartCount()).toBe(1);
    expect(h.invokes.map(({ args }) => (args?.[0] as { op: string }).op)).toContain('end');
    expect(h.controller.getSnapshot().error).toBe('microphone');
  });

  it('recovers from mid-call microphone stalls up to 2 times before failing', async () => {
    const h = makeHarness();
    await h.controller.start();
    expect(h.getAudioStartCount()).toBe(1);

    h.getAudioCallbacks()!.onError(new Error('capture_stalled'));
    await vi.advanceTimersByTimeAsync(60);
    expect(h.getAudioStartCount()).toBe(2);
    expect(h.controller.getSnapshot().phase).toBe('listening');

    h.getAudioCallbacks()!.onError(new Error('capture_stalled'));
    await vi.advanceTimersByTimeAsync(60);
    expect(h.getAudioStartCount()).toBe(3);

    h.getAudioCallbacks()!.onError(new Error('capture_stalled'));
    await Promise.resolve();
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'microphone',
    });
  });

  describe('capture lost while muted', () => {
    const configChanged = () => new Error('Realtime audio route configuration changed.');
    const ops = (h: ReturnType<typeof makeHarness>) =>
      h.invokes.map(({ args }) => (args?.[0] as { op: string }).op);

    it('stays stopped while muted and reopens capture once after unmute', async () => {
      const h = makeHarness();
      await h.controller.start();
      await h.controller.toggleMute();
      const lost = h.getAudioCallbacks()!;
      for (let index = 0; index < 4; index++) lost.onError(configChanged());
      lost.onChunk(makePcmChunk(2560));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.getAudioStartCount()).toBe(1);
      expect(ops(h)).not.toContain('audio');
      expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', muted: true, error: null });

      await h.controller.toggleMute();
      expect(h.audioHandle.setCaptureMuted).not.toHaveBeenCalledWith(false);
      expect(h.audioHandle.stop).toHaveBeenCalledOnce();
      lost.onError(configChanged());
      lost.onChunk(makePcmChunk(2560));
      await vi.advanceTimersByTimeAsync(60);
      lost.onError(configChanged());
      lost.onChunk(makePcmChunk(2560));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.getAudioStartCount()).toBe(2);
      expect(h.audioHandle.stop).toHaveBeenCalledOnce();
      expect(ops(h)).not.toContain('audio');
      h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
      await Promise.resolve();
      expect(ops(h)).toContain('audio');
      expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', muted: false, error: null });
    });

    it('defers recovery across repeated muting without spending an attempt on a skipped start', async () => {
      const h = makeHarness();
      await h.controller.start();
      await h.controller.toggleMute();
      h.getAudioCallbacks()!.onError(configChanged());
      for (let index = 0; index < 4; index++) {
        await h.controller.toggleMute();
        await vi.advanceTimersByTimeAsync(20);
        await h.controller.toggleMute();
        await vi.advanceTimersByTimeAsync(1_000);
        expect(h.getAudioStartCount()).toBe(1);
      }
      await h.controller.toggleMute();
      await vi.advanceTimersByTimeAsync(60);
      expect(h.getAudioStartCount()).toBe(2);
      expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', muted: false, error: null });
    });

    it('keeps the existing limit when capture is lost under every mute', async () => {
      const h = makeHarness();
      await h.controller.start();
      for (let index = 0; index < 3; index++) {
        await h.controller.toggleMute();
        h.getAudioCallbacks()!.onError(configChanged());
        await h.controller.toggleMute();
        await vi.advanceTimersByTimeAsync(60);
      }
      expect(h.getAudioStartCount()).toBe(3);
      expect(h.controller.getSnapshot()).toMatchObject({ phase: 'error', error: 'microphone' });
      expect(ops(h).filter((op) => op === 'end')).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('recovers a loss reported while the unmute request is still pending', async () => {
      const h = makeHarness();
      await h.controller.start();
      await h.controller.toggleMute();
      const accepted = Promise.withResolvers<{ ok: boolean }>();
      h.invokeImpl.mockReturnValueOnce(accepted.promise);
      const unmute = h.controller.toggleMute();
      h.getAudioCallbacks()!.onError(configChanged());
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.getAudioStartCount()).toBe(1);
      accepted.resolve({ ok: true });
      await unmute;
      await vi.advanceTimersByTimeAsync(60);
      expect(h.getAudioStartCount()).toBe(2);
    });

    it.each([false, true])('handles a loss during a reopen when unmuted before its receipt=%s', async (unmuteFirst) => {
      const h = makeHarness();
      await h.controller.start();
      const reopened = Promise.withResolvers<MobileVoiceCallAudioHandle>();
      let reopening!: AudioCallbacks;
      h.startAudioImpl.mockImplementationOnce((opts) => {
        reopening = opts;
        return reopened.promise;
      });
      h.getAudioCallbacks()!.onError(configChanged());
      await vi.advanceTimersByTimeAsync(60);
      await h.controller.toggleMute();
      reopening.onError(configChanged());
      if (unmuteFirst) await h.controller.toggleMute();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.startAudioImpl).toHaveBeenCalledTimes(2);
      reopened.resolve({ ...h.audioHandle, stop: vi.fn(async () => undefined) });
      await vi.advanceTimersByTimeAsync(1_000);
      if (!unmuteFirst) {
        expect(h.startAudioImpl).toHaveBeenCalledTimes(2);
        await h.controller.toggleMute();
        await vi.advanceTimersByTimeAsync(60);
      }
      expect(h.startAudioImpl).toHaveBeenCalledTimes(3);
      expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', muted: false, error: null });
    });

    it('refuses a queued reopen that is muted before native capture starts', async () => {
      const h = makeHarness();
      await h.controller.start();
      const released = Promise.withResolvers<void>();
      const nativeStart = vi.fn();
      h.startAudioImpl.mockImplementationOnce(async ({ canStart }) => {
        await released.promise;
        if (!canStart?.()) throw new Error('call_ended');
        nativeStart();
        return h.audioHandle;
      });
      h.getAudioCallbacks()!.onError(configChanged());
      await vi.advanceTimersByTimeAsync(60);
      await h.controller.toggleMute();
      released.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(nativeStart).not.toHaveBeenCalled();
      expect(h.startAudioImpl).toHaveBeenCalledTimes(2);
      await h.controller.toggleMute();
      await vi.advanceTimersByTimeAsync(60);
      expect(h.startAudioImpl).toHaveBeenCalledTimes(3);
      expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', muted: false, error: null });
    });

    it.each(['end', 'pauseForBackground'] as const)('drops the deferred recovery on %s and isolates the next call', async (leave) => {
      const h = makeHarness();
      await h.controller.start();
      await h.controller.toggleMute();
      const lost = h.getAudioCallbacks()!;
      lost.onError(configChanged());
      await h.controller[leave]();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.getAudioStartCount()).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      await h.controller.start();
      await h.controller.toggleMute();
      lost.onError(configChanged());
      await h.controller.toggleMute();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.getAudioStartCount()).toBe(2);
      expect(h.audioHandle.setCaptureMuted).toHaveBeenLastCalledWith(false);
    });
  });

  describe('mute boundary', () => {
    const MUTED = 111;
    const LIVE = 222;
    type SetMuted = (muted: boolean, round?: number) => Promise<void>;

    function makeCaptureHarness(options: {
      rounds?: boolean;
      setMuted?: SetMuted;
      opening?: () => Promise<void> | undefined;
      hostUnmute?: () => Promise<unknown>;
    } = {}) {
      const gateInput: number[] = [];
      const captures: Array<{
        initial: { muted: boolean; round: number } | undefined;
        setMuted: ReturnType<typeof vi.fn<SetMuted>>;
        emit(marker: number, durationMs: number, round?: number): void;
        lose(playbackFailed?: boolean): void;
      }> = [];
      const h = makeHarness({
        createSpeakerGate: async () => {
          let release!: (pcm: ArrayBuffer) => void;
          return {
            begin: (emit) => { release = emit; },
            push: (pcm) => {
              gateInput.push(...new Int16Array(pcm));
              release(pcm);
            },
            finish: async () => undefined,
            abort: () => undefined,
          };
        },
      });
      const invoke = h.invokeImpl.getMockImplementation()!;
      h.invokeImpl.mockImplementation(async (deviceId, channel, args) => {
        const request = args?.[0] as { op?: string; muted?: boolean };
        const result = await invoke(deviceId, channel, args);
        return request.op === 'set-muted' && request.muted === false && options.hostUnmute
          ? await options.hostUnmute() as typeof result
          : result;
      });
      h.startAudioImpl.mockImplementation(async (audio) => {
        const initial = (audio as { captureState?: () => { muted: boolean; round: number } }).captureState?.();
        const nativeRound = initial?.round ?? 0;
        const setMuted = vi.fn<SetMuted>(options.setMuted ?? (async () => undefined));
        captures.push({
          initial,
          setMuted,
          emit: (marker, durationMs, round = nativeRound) => {
            const chunk = makePcmChunk(durationMs * 32);
            new Int16Array(chunk.pcm16).fill(marker);
            audio.onChunk({ ...chunk, ...(options.rounds === false ? {} : { captureRound: round }) });
          },
          lose: (playbackFailed = false) => audio.onError(
            new Error('Realtime audio playback failed.'),
            { canRetry: true, playbackFailed },
          ),
        });
        await options.opening?.();
        return {
          ...h.audioHandle,
          setCaptureMuted: setMuted,
          ...(options.rounds === false ? {} : { captureRound: nativeRound }),
        };
      });
      const sent = () => h.invokes.flatMap(({ args }) => {
        const request = args?.[0] as { op: string; pcmBase64?: string };
        if (request.op !== 'audio') return [];
        const bytes = Uint8Array.from(Buffer.from(request.pcmBase64!, 'base64'));
        return [...new Int16Array(bytes.buffer)];
      });
      const expectOnlyLive = async (durationMs: number) => {
        await vi.advanceTimersByTimeAsync(1);
        const live = Array.from({ length: durationMs * 16 }, () => LIVE);
        expect(gateInput).toEqual(live);
        expect(sent()).toEqual(live);
      };
      return { ...h, captures, gateInput, sent, expectOnlyLive };
    }

    it('drops a late packet from the muted round and keeps the first words after unmute', async () => {
      const h = makeCaptureHarness();
      await h.controller.start();
      await h.controller.toggleMute();
      await h.controller.toggleMute();
      const capture = h.captures[0]!;
      for (const round of [0, 1]) capture.emit(MUTED, 40, round);
      capture.emit(LIVE, 40, 2);
      capture.emit(MUTED, 40, 1);
      capture.emit(LIVE, 40, 2);
      await h.expectOnlyLive(80);
      expect(capture.setMuted.mock.calls).toEqual([[true, 1], [false, 2]]);
    });

    it('separates a full mute cycle that happens while capture is reopening', async () => {
      let finishOpening: (() => void) | undefined;
      let hold = false;
      const h = makeCaptureHarness({
        opening: () => hold ? new Promise<void>((resolve) => { finishOpening = resolve; }) : undefined,
      });
      await h.controller.start();
      hold = true;
      h.captures[0]!.lose();
      await vi.advanceTimersByTimeAsync(60);
      const capture = h.captures[1]!;
      await h.controller.toggleMute();
      capture.emit(MUTED, 80);
      await h.controller.toggleMute();
      capture.emit(MUTED, 80);
      finishOpening!();
      await vi.advanceTimersByTimeAsync(1);
      capture.emit(MUTED, 80);
      capture.emit(LIVE, 80, 2);
      await h.expectOnlyLive(80);
      expect(capture.initial).toEqual({ muted: false, round: 0 });
      expect(capture.setMuted.mock.calls).toEqual([[false, 2]]);
      expect(h.captures).toHaveLength(2);
    });

    it('opens a replacement capture muted and aligns it when unmute lands before its receipt', async () => {
      let finishOpening: (() => void) | undefined;
      let hold = false;
      const h = makeCaptureHarness({
        opening: () => hold ? new Promise<void>((resolve) => { finishOpening = resolve; }) : undefined,
      });
      await h.controller.start();
      await h.controller.toggleMute();
      hold = true;
      h.captures[0]!.lose(true);
      await vi.advanceTimersByTimeAsync(60);
      const capture = h.captures[1]!;
      expect(capture.initial).toEqual({ muted: true, round: 1 });
      await h.controller.toggleMute();
      capture.emit(MUTED, 80);
      finishOpening!();
      await vi.advanceTimersByTimeAsync(1);
      capture.emit(LIVE, 80, 2);
      await h.expectOnlyLive(80);
      expect(capture.setMuted.mock.calls).toEqual([[false, 2]]);
    });

    it('stays muted when the computer refuses to unmute', async () => {
      const h = makeCaptureHarness({ hostUnmute: async () => { throw new Error('refused'); } });
      await h.controller.start();
      await h.controller.toggleMute();
      await h.controller.toggleMute();
      const capture = h.captures[0]!;
      for (const round of [0, 1, 2]) capture.emit(MUTED, 80, round);
      await h.expectOnlyLive(0);
      expect(h.controller.getSnapshot().muted).toBe(true);
      expect(capture.setMuted.mock.calls).toEqual([[true, 1]]);
    });

    it('shows the open microphone before native capture is asked to resume', async () => {
      const shown: boolean[] = [];
      const h = makeCaptureHarness({
        setMuted: async () => { shown.push(h.controller.getSnapshot().muted); },
      });
      await h.controller.start();
      await h.controller.toggleMute();
      await h.controller.toggleMute();
      expect(shown).toEqual([true, false]);
    });

    it.each(['rejected', 'silent'])('reopens capture once when unmuting it is %s', async (outcome) => {
      let settleLate: (() => void) | undefined;
      const h = makeCaptureHarness({
        setMuted: (muted) => {
          if (muted) return Promise.resolve();
          if (outcome === 'rejected') return Promise.reject(new Error('mute refused'));
          return new Promise<void>((resolve) => { settleLate = resolve; });
        },
      });
      await h.controller.start();
      await h.controller.toggleMute();
      const unmuting = h.controller.toggleMute();
      await vi.advanceTimersByTimeAsync(outcome === 'silent' ? 5_060 : 60);
      await unmuting;
      expect(h.captures).toHaveLength(2);
      settleLate?.();
      h.captures[0]!.emit(MUTED, 80, 2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.captures).toHaveLength(2);
      expect(h.captures[1]!.initial).toEqual({ muted: false, round: 2 });
      expect(h.captures[1]!.setMuted).not.toHaveBeenCalled();
      h.captures[1]!.emit(LIVE, 80);
      await h.expectOnlyLive(80);
      expect(h.controller.getSnapshot()).toMatchObject({ phase: 'listening', muted: false, error: null });
    });

    it('reports the microphone once repeated unmute failures use up recovery', async () => {
      const h = makeCaptureHarness({
        setMuted: (muted) => muted ? Promise.resolve() : Promise.reject(new Error('mute refused')),
      });
      await h.controller.start();
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await h.controller.toggleMute();
        await h.controller.toggleMute();
        await vi.advanceTimersByTimeAsync(60);
      }
      expect(h.captures).toHaveLength(3);
      expect(h.controller.getSnapshot().error).toBe('microphone');
    });

    it('keeps a failed mute private and reopens capture on unmute', async () => {
      const h = makeCaptureHarness({ setMuted: () => Promise.reject(new Error('mute refused')) });
      await h.controller.start();
      await h.controller.toggleMute();
      h.captures[0]!.emit(MUTED, 80, 0);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.captures).toHaveLength(1);
      await h.controller.toggleMute();
      h.captures[0]!.emit(MUTED, 80, 0);
      await vi.advanceTimersByTimeAsync(60);
      expect(h.captures).toHaveLength(2);
      expect(h.captures[1]!.initial).toEqual({ muted: false, round: 2 });
      h.captures[1]!.emit(LIVE, 80);
      await h.expectOnlyLive(80);
    });

    it('lets the user mute again while native capture is still resuming', async () => {
      let resume!: () => void;
      const h = makeCaptureHarness({
        setMuted: (muted) => muted ? Promise.resolve() : new Promise<void>((resolve) => { resume = resolve; }),
      });
      await h.controller.start();
      await h.controller.toggleMute();
      const unmuting = h.controller.toggleMute();
      await vi.advanceTimersByTimeAsync(1);
      await h.controller.toggleMute();
      resume();
      await unmuting;
      h.captures[0]!.emit(MUTED, 80, 2);
      h.captures[0]!.emit(MUTED, 80, 3);
      await vi.advanceTimersByTimeAsync(10_000);
      await h.expectOnlyLive(0);
      expect(h.controller.getSnapshot().muted).toBe(true);
      expect(h.captures).toHaveLength(1);
      expect(h.captures[0]!.setMuted.mock.calls).toEqual([[true, 1], [false, 2], [true, 3]]);
    });

    it('asks native once per round when opening and unmuting align together', async () => {
      let finishBackground!: () => void;
      const h = makeCaptureHarness();
      h.controller.setAllowBackground(true);
      vi.mocked(h.audioHandle.setAllowBackground!).mockImplementation(
        () => new Promise<void>((resolve) => { finishBackground = resolve; }),
      );
      const invoke = h.invokeImpl.getMockImplementation()!;
      h.invokeImpl.mockImplementation(async (deviceId, channel, args) => {
        const result = await invoke(deviceId, channel, args);
        if ((args?.[0] as { op?: string }).op === 'start') h.controller.setAllowBackground(true);
        return result;
      });
      const starting = h.controller.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.captures).toHaveLength(1);
      await h.controller.toggleMute();
      await h.controller.toggleMute();
      finishBackground();
      await starting;
      expect(h.captures[0]!.setMuted.mock.calls).toEqual([[true, 1], [false, 2]]);
      h.captures[0]!.emit(LIVE, 80, 2);
      await h.expectOnlyLive(80);
    });

    it.each(['older phone build', 'watch', 'harmony'])('stays muted until capture without rounds resumes on %s', async (source) => {
      const h = makeCaptureHarness({ rounds: false });
      const calls: unknown[][] = [];
      let resume!: () => void;
      const holdResume = (apply: (muted: boolean) => Promise<void>): SetMuted => async (...args) => {
        calls.push(args);
        await apply(args[0]);
        if (!args[0]) await new Promise<void>((resolve) => { resume = resolve; });
      };
      let emit!: (marker: number, durationMs: number) => void;
      if (source === 'watch') {
        watchVoiceAudioBridge.bindTransport({
          sendEvent: async () => true,
          sendAudioFrame: async () => true,
          isReachable: () => true,
          getNegotiatedCodec: () => 'pcm16',
          getActiveCallId: () => null,
        });
        h.startAudioImpl.mockImplementation(async (audio) => {
          const handle = await startWatchVoiceCallAudio(audio);
          return { ...handle, setCaptureMuted: holdResume(handle.setCaptureMuted) };
        });
        emit = (marker, durationMs) => {
          const payload = new Uint8Array(new Int16Array(durationMs * 16).fill(marker).buffer);
          watchVoiceAudioBridge.handleUplinkFrameBase64(encodeBytesToBase64(encodeWatchAudioFrame({
            direction: 'uplink', codec: 'pcm16', flags: 0, sampleRate: 16_000, seq: 0, generation: 0, timestampMs: 0, itemId: '', payload,
          })));
        };
      } else {
        h.startAudioImpl.mockImplementation(async (audio) => {
          emit = (marker, durationMs) => {
            const chunk = makePcmChunk(durationMs * 32);
            new Int16Array(chunk.pcm16).fill(marker);
            audio.onChunk(source === 'harmony' ? { ...chunk, timestampSource: 'delivery' } : chunk);
          };
          const { setAllowBackground, ...harmonyHandle } = h.audioHandle;
          return {
            ...harmonyHandle,
            ...(source === 'harmony' ? {} : { setAllowBackground }),
            setCaptureMuted: holdResume(async () => undefined),
          };
        });
      }
      try {
        await h.controller.start();
        await h.controller.toggleMute();
        const unmuting = h.controller.toggleMute();
        await vi.advanceTimersByTimeAsync(1);
        emit(MUTED, 80);
        await h.expectOnlyLive(0);
        expect(h.controller.getSnapshot().muted).toBe(true);
        resume();
        await unmuting;
        expect(h.controller.getSnapshot().muted).toBe(false);
        emit(LIVE, 80);
        await h.expectOnlyLive(80);
        expect(calls).toEqual([[true], [false]]);
      } finally {
        watchVoiceAudioBridge.resetForTests();
      }
    });

    it('ignores capture without rounds that resumes after its call was replaced', async () => {
      let resume!: () => void;
      const h = makeCaptureHarness({
        rounds: false,
        setMuted: (muted) => muted ? Promise.resolve() : new Promise<void>((resolve) => { resume = resolve; }),
      });
      await h.controller.start();
      await h.controller.toggleMute();
      const unmuting = h.controller.toggleMute();
      await vi.advanceTimersByTimeAsync(1);
      await h.controller.end();
      await h.controller.start();
      await h.controller.toggleMute();
      resume();
      await unmuting;
      h.captures[1]!.emit(MUTED, 80);
      await h.expectOnlyLive(0);
      expect(h.controller.getSnapshot().muted).toBe(true);
    });

    it.each([true, false])('reopens capture without rounds when unmute lands before its receipt=%s', async (early) => {
      let finishOpening: (() => void) | undefined;
      let hold = false;
      const h = makeCaptureHarness({
        rounds: false,
        opening: () => hold ? new Promise<void>((resolve) => { finishOpening = resolve; }) : undefined,
      });
      await h.controller.start();
      await h.controller.toggleMute();
      hold = true;
      h.captures[0]!.lose(true);
      await vi.advanceTimersByTimeAsync(60);
      const capture = h.captures[1]!;
      capture.emit(MUTED, 80);
      if (early) await h.controller.toggleMute();
      finishOpening!();
      await vi.advanceTimersByTimeAsync(1);
      if (!early) {
        capture.emit(MUTED, 80);
        await h.controller.toggleMute();
      }
      capture.emit(LIVE, 80);
      await h.expectOnlyLive(80);
      expect(capture.setMuted.mock.calls).toEqual(early ? [] : [[true], [false]]);
      expect(h.controller.getSnapshot().muted).toBe(false);
    });

    it('keeps capture without rounds on the one-argument path', async () => {
      const h = makeCaptureHarness({ rounds: false });
      await h.controller.start();
      await h.controller.toggleMute();
      await h.controller.toggleMute();
      h.captures[0]!.emit(LIVE, 80);
      await h.expectOnlyLive(80);
      expect(h.captures[0]!.setMuted.mock.calls).toEqual([[true], [false]]);
      h.captures[0]!.lose();
      await vi.advanceTimersByTimeAsync(60);
      h.captures[1]!.emit(LIVE, 80);
      await h.expectOnlyLive(160);
      expect(h.captures[1]!.setMuted).not.toHaveBeenCalled();
    });
  });

  it.each([false, true])('recovers failed playback while muted=%s without retaining the active item', async (muted) => {
    const h = makeHarness();
    await h.controller.start();
    if (muted) await h.controller.toggleMute();
    const playbackEvent = {
      type: 'realtime-audio-chunk' as const,
      itemId: 'item-1',
      seq: 1,
      pcmBase64: 'AAAA',
      sampleRate: 24_000,
      done: true,
    };
    h.emitPush({ callId: 'call-1', event: playbackEvent });
    expect(h.controller.getSnapshot().phase).toBe('preparing');
    h.getAudioCallbacks()!.onError(new Error('Realtime audio playback failed.'), { canRetry: true, playbackFailed: true });
    expect(h.audioHandle.stop).toHaveBeenCalledOnce();
    expect(h.controller.getSnapshot().phase).toBe('listening');
    h.emitPush({ callId: 'call-1', event: playbackEvent });
    expect(h.controller.getSnapshot().phase).toBe('listening');
    await vi.advanceTimersByTimeAsync(60);
    expect(h.getAudioStartCount()).toBe(2);
    expect(h.controller.getSnapshot().muted).toBe(muted);
    if (muted) expect(h.audioHandle.setCaptureMuted).toHaveBeenLastCalledWith(true);
    h.emitPush({ callId: 'call-1', event: { type: 'realtime-thinking' } });
    expect(h.controller.getSnapshot().phase).toBe('thinking');
  });

  it('handles explicit exit commands, cancellable 5s farewell countdown, and AskUser questions', async () => {
    const onAutoEnd = vi.fn();
    const receivedQuestions: string[] = [];
    let questionPending = true;
    const h = makeHarness({
      onAutoEnd,
      isQuestionPending: () => questionPending,
      getQuestionTarget: () => ({ receive: (text) => receivedQuestions.push(text) }),
    });
    await h.controller.start();
    expect(h.invokes.some((i) => (i.args?.[0] as { op?: string })?.op === 'set-question')).toBe(true);

    h.emitPush({
      callId: 'call-1',
      event: { type: 'utterance', id: 'u-1', text: '选第一个方案' },
    });
    expect(receivedQuestions).toEqual(['选第一个方案']);

    questionPending = false;
    h.controller.refreshQuestion();

    h.emitPush({
      callId: 'call-1',
      event: { type: 'utterance', id: 'u-2', text: '好的拜拜' },
    });
    expect(h.controller.getSnapshot().exitCountdown).toEqual({
      reason: 'farewell',
      secondsRemaining: 5,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.controller.getSnapshot().exitCountdown?.secondsRemaining).toBe(3);

    h.emitPush({
      callId: 'call-1',
      event: { type: 'draft', text: '等等还有一个问题' },
    });
    expect(h.controller.getSnapshot().exitCountdown).toBeNull();

    h.emitPush({
      callId: 'call-1',
      event: { type: 'utterance', id: 'u-3', text: '结束语音' },
    });
    await vi.runAllTimersAsync();
    expect(h.controller.getSnapshot().phase).toBe('idle');
    expect(onAutoEnd).toHaveBeenCalledTimes(1);
  });

  it('pauses cleanly on background and reports host_offline on host disconnect', async () => {
    const h = makeHarness();
    await h.controller.start();

    await h.controller.pauseForBackground();
    expect(h.controller.getSnapshot().phase).toBe('paused');
    expect(h.audioHandle.stop).toHaveBeenCalled();

    await h.controller.start();
    expect(h.controller.getSnapshot().phase).toBe('listening');
    h.controller.handleHostDisconnected();
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'host_offline',
    });
  });

  it('waits for Desktop standby wake on unmute before opening capture and stamps fresh inputGeneration', async () => {
    let resolveUnmute!: (value: { muted: boolean; inputGeneration: number }) => void;
    let setMutedFalseCount = 0;
    const h = makeHarness({
      invoke: vi.fn(async (_deviceId: string, _channel: string, args?: unknown[]) => {
        const req = args?.[0] as { op?: string; muted?: boolean } | undefined;
        if (req?.op === 'start') {
          return {
            callId: 'call-1',
            inputGeneration: 1,
            modelName: 'Cindy Realtime',
            voice: 'marin',
            sampleRate: 16_000,
            playbackSampleRate: 24_000,
          };
        }
        if (req?.op === 'set-muted' && req.muted === true) {
          return { muted: true, inputGeneration: 2 };
        }
        if (req?.op === 'set-muted' && req.muted === false) {
          setMutedFalseCount += 1;
          return new Promise((resolve) => {
            resolveUnmute = resolve;
          });
        }
        return { ok: true };
      }) as MobileVoiceCallControllerDeps['invoke'],
    });
    await h.controller.start();
    await h.controller.toggleMute();
    expect(h.controller.getSnapshot().muted).toBe(true);
    (h.audioHandle.setCaptureMuted as ReturnType<typeof vi.fn>).mockClear();

    const unmutePromise = h.controller.toggleMute();
    const duplicatePromise = h.controller.toggleMute();
    await Promise.resolve();
    expect(setMutedFalseCount).toBe(1);
    expect(h.controller.getSnapshot().muted).toBe(true);
    expect(h.audioHandle.setCaptureMuted).not.toHaveBeenCalled();

    h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
    await Promise.resolve();
    expect(
      (h.invokeImpl as ReturnType<typeof vi.fn>).mock.calls.filter(
        ([, , a]) => (a?.[0] as { op?: string })?.op === 'audio',
      ),
    ).toHaveLength(0);

    resolveUnmute({ muted: false, inputGeneration: 3 });
    await Promise.all([unmutePromise, duplicatePromise]);
    expect(h.controller.getSnapshot().muted).toBe(false);
    expect(h.audioHandle.setCaptureMuted).toHaveBeenCalledWith(false);

    h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
    await Promise.resolve();
    const audioCalls = (h.controller as unknown as { deps: MobileVoiceCallControllerDeps }).deps.invoke as ReturnType<typeof vi.fn>;
    const lastAudio = audioCalls.mock.calls.find(([, , a]) => (a?.[0] as { op?: string })?.op === 'audio');
    expect(lastAudio?.[2]?.[0]).toMatchObject({ op: 'audio', inputGeneration: 3 });
    await h.controller.end();
  });

  it('suppresses high-frequency level snapshots while shouldEmitLevel is false without breaking phase or barge-in', async () => {
    let emitLevel = false;
    const h = makeHarness({ shouldEmitLevel: () => emitLevel });
    await h.controller.start();
    const listener = vi.fn();
    h.controller.subscribe(listener);

    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(100);
      h.getAudioCallbacks()!.onChunk(makePcmChunk(640));
    }
    expect(listener).not.toHaveBeenCalled();

    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-bg', level: 0.6, playedMs: 120 });
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'speaking', level: 0 });
    expect(listener).toHaveBeenCalledTimes(1);

    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-bg', level: 0.8, playedMs: 240 });
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-bg', level: 0.3, playedMs: 360 });
    expect(listener).toHaveBeenCalledTimes(1);

    emitLevel = true;
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-bg', level: 0.75, playedMs: 480 });
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'speaking', level: 0.75 });
    expect(listener).toHaveBeenCalledTimes(2);
    await h.controller.end();
  });

  it('starts ordinary local sessions without botId, classifies v1 invalid_request as unsupported_host, and handles speech mode finishUtterance', async () => {
    const invokeSpeech = vi.fn(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op?: string } | undefined;
      if (req?.op === 'start') {
        return {
          callId: 'call-speech',
          mode: 'speech',
          inputGeneration: 1,
          modelName: 'GPT-4o Mini TTS',
          voice: 'alloy',
          sampleRate: 16_000,
          playbackSampleRate: 24_000,
        };
      }
      return { ok: true };
    });
    const h = makeHarness({
      botId: undefined,
      invoke: invokeSpeech as unknown as MobileVoiceCallControllerDeps['invoke'],
    });
    await h.controller.start();
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'listening',
      mode: 'speech',
      modelName: 'GPT-4o Mini TTS',
    });
    const startReq = invokeSpeech.mock.calls[0]?.[2]?.[0] as Record<string, unknown>;
    expect(startReq.op).toBe('start');
    expect('botId' in startReq).toBe(false);

    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'sp-1', level: 0.5, playedMs: 120 });
    h.emitPush({ callId: 'call-1', event: { type: 'realtime-interrupt', throughResponse: 1 } });
    await Promise.resolve();
    expect(h.audioHandle.stopPlayback).toHaveBeenCalled();
    expect(
      invokeSpeech.mock.calls.some(([, , a]) => (a?.[0] as { op?: string })?.op === 'interrupt'),
    ).toBe(false);

    await h.controller.finishUtterance();
    expect(
      invokeSpeech.mock.calls.some(([, , a]) => (a?.[0] as { op?: string })?.op === 'finish-utterance'),
    ).toBe(true);
    await h.controller.end();

    const legacy = makeHarness({
      botId: undefined,
      invoke: vi.fn(async () => {
        throw new Error('invalid_request');
      }),
    });
    await legacy.controller.start();
    expect(legacy.controller.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'unsupported_host',
    });
  });

  it('orders native entry chime before opening greeting, respects playInteractionSound & screen-reader suppression, and degrades on older hosts', async () => {
    const invokeNew = vi.fn(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op?: string } | undefined;
      if (req?.op === 'start') {
        return {
          callId: 'call-1',
          inputGeneration: 1,
          mode: 'realtime',
          protocol: 'openai-realtime',
          modelName: 'Cindy Realtime',
          voice: 'marin',
          playInteractionSound: true,
          openingGreeting: true,
        };
      }
      return { ok: true };
    });
    const h = makeHarness({
      invoke: invokeNew as unknown as MobileVoiceCallControllerDeps['invoke'],
      openingGreetingDelayMs: 180,
    });
    await h.controller.start();
    expect(h.getAudioStartCount()).toBe(1);
    expect(h.audioHandle.playCue).toHaveBeenCalledExactlyOnceWith('connected');
    expect(
      invokeNew.mock.calls.some(([, , a]) => (a?.[0] as { op?: string })?.op === 'play-opening-greeting'),
    ).toBe(false);

    vi.advanceTimersByTime(179);
    expect(
      invokeNew.mock.calls.some(([, , a]) => (a?.[0] as { op?: string })?.op === 'play-opening-greeting'),
    ).toBe(false);

    vi.advanceTimersByTime(1);
    expect(
      invokeNew.mock.calls.filter(([, , a]) => (a?.[0] as { op?: string })?.op === 'play-opening-greeting'),
    ).toHaveLength(1);
    expect(h.getAudioStartCount()).toBe(1);
    await h.controller.end();

    const invokeMutedCue = vi.fn(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op?: string } | undefined;
      if (req?.op === 'start') {
        return {
          callId: 'call-1',
          inputGeneration: 1,
          mode: 'realtime',
          protocol: 'openai-realtime',
          modelName: 'Cindy Realtime',
          voice: 'marin',
          playInteractionSound: false,
          openingGreeting: true,
        };
      }
      return { ok: true };
    });
    const noCue = makeHarness({
      invoke: invokeMutedCue as unknown as MobileVoiceCallControllerDeps['invoke'],
      openingGreetingDelayMs: 180,
    });
    await noCue.controller.start();
    expect(noCue.audioHandle.playCue).not.toHaveBeenCalled();
    expect(
      invokeMutedCue.mock.calls.filter(([, , a]) => (a?.[0] as { op?: string })?.op === 'play-opening-greeting'),
    ).toHaveLength(1);
    await noCue.controller.end();

    invokeNew.mockClear();
    const screenReader = makeHarness({
      invoke: invokeNew as unknown as MobileVoiceCallControllerDeps['invoke'],
      shouldPlayOpeningGreeting: () => false,
      openingGreetingDelayMs: 180,
    });
    await screenReader.controller.start();
    vi.advanceTimersByTime(500);
    expect(screenReader.audioHandle.playCue).toHaveBeenCalledWith('connected');
    expect(
      invokeNew.mock.calls.some(([, , a]) => (a?.[0] as { op?: string })?.op === 'play-opening-greeting'),
    ).toBe(false);
    await screenReader.controller.end();

    invokeNew.mockClear();
    const earlySpeech = makeHarness({
      invoke: invokeNew as unknown as MobileVoiceCallControllerDeps['invoke'],
      openingGreetingDelayMs: 180,
    });
    await earlySpeech.controller.start();
    earlySpeech.emitPush({ callId: 'call-1', event: { type: 'realtime-input-start', itemId: 'u1' } });
    vi.advanceTimersByTime(500);
    expect(
      invokeNew.mock.calls.some(([, , a]) => (a?.[0] as { op?: string })?.op === 'play-opening-greeting'),
    ).toBe(false);
    await earlySpeech.controller.end();

    const olderHost = makeHarness();
    await olderHost.controller.start();
    vi.advanceTimersByTime(500);
    expect(olderHost.audioHandle.playCue).toHaveBeenCalledWith('connected');
    expect(
      olderHost.invokes.some((i) => (i.args?.[0] as { op?: string })?.op === 'play-opening-greeting'),
    ).toBe(false);
    await olderHost.controller.end();
  });

  it('throttles playback level bursts and skips silence no-ops while tracking played position and zero settle', async () => {
    const h = makeHarness();
    await h.controller.start();
    const listener = vi.fn();
    h.controller.subscribe(listener);

    const silentChunk: MobileRealtimeAudioChunk = {
      pcm16: new ArrayBuffer(640),
      trace: { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16_000, durationMs: 20 },
    };
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(100);
      h.getAudioCallbacks()!.onChunk(silentChunk);
    }
    expect(listener).not.toHaveBeenCalled();

    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(100);
      h.getAudioCallbacks()!.onChunk(makePcmChunk(640));
    }
    expect(listener).toHaveBeenCalledTimes(1);

    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-1', level: 0.5, playedMs: 100 });
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'speaking', level: 0.5 });
    expect(listener).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(20);
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-1', level: 0.8, playedMs: 220 });
    expect(h.controller.getSnapshot().level).toBe(0.5);
    expect(listener).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(45);
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-1', level: 0.51, playedMs: 265 });
    expect(listener).toHaveBeenCalledTimes(2);

    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-1', level: 0.85, playedMs: 310 });
    expect(h.controller.getSnapshot().level).toBe(0.85);
    expect(listener).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(10);
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-1', level: 0, playedMs: 320 });
    expect(h.controller.getSnapshot().level).toBe(0);
    expect(listener).toHaveBeenCalledTimes(4);

    vi.mocked(h.audioHandle.stopPlayback).mockResolvedValueOnce(null as unknown as { itemId: string; playedMs: number });
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-2', level: 0.6, playedMs: 420 });
    vi.advanceTimersByTime(10);
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-2', level: 0.9, playedMs: 520 });
    await h.controller.interrupt();
    const interruptCall = h.invokes.find((i) => (i.args?.[0] as { op?: string })?.op === 'interrupt');
    expect(interruptCall?.args?.[0]).toMatchObject({
      op: 'interrupt',
      position: { itemId: 'item-2', playedMs: 520 },
    });
    await h.controller.end();
  });

  describe('dropped call diagnostics', () => {
    const sink = vi.fn();

    beforeEach(() => {
      sink.mockClear();
      setStructuredDiagnosticSink(sink);
    });

    afterEach(() => {
      setStructuredDiagnosticSink(null);
    });

    it('reports a call that broke down once, with how long it had lasted', async () => {
      const h = makeHarness();
      await h.controller.start();
      await vi.advanceTimersByTimeAsync(65_000);
      h.emitPush({ callId: 'call-1', event: { type: 'error', text: 'private words' } });
      h.controller.handleHostDisconnected();
      expect(sink).toHaveBeenCalledOnce();
      expect(sink.mock.calls[0]?.[0]).toMatchObject({
        code: 'MOBILE_VOICE_CALL_DROPPED',
        meta: { action: 'connection', phase: 'listening', durationMs: 65_000 },
      });
      expect(JSON.stringify(sink.mock.calls)).not.toMatch(/private words|call-1|host-1|bot-1|sess-1/);
    });

    const configChanged = () => new Error('Realtime audio route configuration changed.');
    const droppedMeta = () => {
      expect(sink).toHaveBeenCalledOnce();
      return sink.mock.calls[0]?.[0].meta;
    };

    it('reports the timeout and preserves the original interruption after two hung restarts', async () => {
      const h = makeHarness();
      await h.controller.start();
      h.startAudioImpl.mockReturnValue(new Promise(() => {}));
      h.getAudioCallbacks()!.onError(new Error('Realtime microphone capture was interrupted.'));
      await vi.advanceTimersByTimeAsync(120_100);
      expect(droppedMeta()).toMatchObject({
        stage: 'recovery_exhausted', reason: 'timeout', source: 'capture_interrupted',
      });
    });

    it('names the first and last failure once microphone recovery runs out', async () => {
      const h = makeHarness();
      await h.controller.start();
      h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
      h.getAudioCallbacks()!.onError(configChanged());
      await vi.advanceTimersByTimeAsync(60);
      h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
      h.startAudioImpl.mockRejectedValueOnce(new Error('Failed to configure audio session: private words'));
      h.getAudioCallbacks()!.onError(new Error('Realtime audio playback failed.'));
      await vi.advanceTimersByTimeAsync(60);
      expect(droppedMeta()).toEqual({
        action: 'microphone', phase: 'listening', durationMs: expect.any(Number), stage: 'recovery_exhausted',
        reason: 'audio_session_failed', source: 'engine_configuration_changed', capturedAudioMs: 0,
      });
      expect(JSON.stringify(sink.mock.calls)).not.toContain('private words');
    });

    it('counts only the audio the last capture delivered, muted or not', async () => {
      const h = makeHarness();
      await h.controller.start();
      h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
      await h.controller.toggleMute();
      h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
      h.getAudioCallbacks()!.onError(new Error('Realtime voice input was interrupted by the system.'), { canRetry: false });
      expect(droppedMeta()).toMatchObject({
        stage: 'not_resumable', reason: 'system_interruption', source: 'system_interruption', capturedAudioMs: 160,
      });
    });

    it('tells a rejected first start from a start that never settles', async () => {
      const rejected = makeHarness();
      rejected.startAudioImpl.mockRejectedValueOnce(new Error('Failed to start realtime audio engine: private words'));
      await rejected.controller.start();
      expect(droppedMeta()).toMatchObject({
        phase: 'microphone', stage: 'start_failed', reason: 'audio_engine_failed', capturedAudioMs: 0,
      });

      sink.mockClear();
      const hung = makeHarness();
      hung.startAudioImpl.mockReturnValueOnce(new Promise(() => {}));
      void hung.controller.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(droppedMeta()).toEqual({
        action: 'microphone', phase: 'microphone', durationMs: 60_000, stage: 'startup_timeout', capturedAudioMs: 0,
      });
    });

    it('starts a fresh failure series after capture stayed healthy', async () => {
      const h = makeHarness();
      await h.controller.start();
      h.getAudioCallbacks()!.onError(new Error('Realtime audio playback failed.'), { canRetry: true, playbackFailed: true });
      await vi.advanceTimersByTimeAsync(60);
      h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
      await vi.advanceTimersByTimeAsync(10_000);
      h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
      h.getAudioCallbacks()!.onError(new Error('Realtime voice input was interrupted by the system.'), { canRetry: false });
      expect(droppedMeta()).toMatchObject({ stage: 'not_resumable', reason: 'system_interruption', source: 'system_interruption' });
    });

    it.each([
      ['', 'unspecified'],
      ['quota', 'quota'],
      ['send', 'send'],
      ['socket_close_1011', 'socket_close_1011'],
      ['native_idle_timeout', 'native_idle_timeout'],
      ['private words', 'other'],
    ])('names why the computer dropped the call: %j', async (text, reason) => {
      const h = makeHarness();
      await h.controller.start();
      h.emitPush({ callId: 'call-1', event: { type: 'realtime-thinking' } });
      h.emitPush({ callId: 'call-1', event: { type: 'error', text } });
      expect(droppedMeta()).toEqual({
        action: 'connection', phase: 'thinking', durationMs: 0, stage: 'host_error', reason,
      });
    });

    it.each([
      ['quota', 'quota', 'connection', 'recognition_failed'],
      ['send', 'send', 'connection', 'recognition_failed'],
      ['speech_format_unsupported', 'speech_format_unsupported', 'connection', 'recognition_failed'],
      ['', 'quota', 'connection', 'other'],
      ['', '', 'connection', 'unspecified'],
      ['quota', 'recognition_failed', 'connection', 'recognition_failed'],
      ['quota', 'send', 'connection', 'send'],
      ['quota', 'speech_format_unsupported', 'model_unavailable', 'speech_format_unsupported'],
    ])('never takes dictated words for a failure reason: heard %j, got %j', async (draft, text, action, reason) => {
      const h = makeHarness();
      h.invokeImpl.mockResolvedValueOnce({
        callId: 'call-1', inputGeneration: 1, mode: 'speech', modelName: 'TTS', voice: 'coral',
      } as never);
      await h.controller.start();
      h.emitPush({ callId: 'call-1', event: { type: 'draft', text: draft } });
      h.emitPush({ callId: 'call-1', event: { type: 'error', text } });
      expect(droppedMeta()).toEqual({
        action, phase: 'listening', durationMs: 0, stage: 'host_error', reason,
      });
      expect(h.controller.getSnapshot().error).toBe(action);
    });

    it('reads a refused start by its own rules after an earlier speech call', async () => {
      const h = makeHarness();
      h.invokeImpl.mockResolvedValueOnce({
        callId: 'call-1', inputGeneration: 1, mode: 'speech', modelName: 'TTS', voice: 'coral',
      } as never);
      await h.controller.start();
      h.emitPush({ callId: 'call-1', event: { type: 'error', text: 'speech' } });
      await vi.advanceTimersByTimeAsync(60_000);
      sink.mockClear();

      let refuse!: (error: Error) => void;
      h.invokeImpl.mockImplementationOnce(() => new Promise<never>((_, reject) => { refuse = reject; }));
      const starting = h.controller.start();
      await vi.advanceTimersByTimeAsync(0);
      h.emitPush({ callId: 'call-1', event: { type: 'error', text: 'quota' } });
      refuse(new Error('VOICE_CALL_FAILED: realtime_unavailable'));
      await starting;
      expect(sink).toHaveBeenCalledTimes(1);
      expect(droppedMeta()).toEqual({
        action: 'connection', phase: 'connecting', durationMs: 0, stage: 'host_error', reason: 'quota',
      });
    });

    it.each([
      [new DeviceLinkError('REMOTE_DISABLED', 'busy'), 'listening'],
      [new DeviceLinkError('ACCESS_REVOKED', 'invalid_session'), 'listening'],
      [new Error('VOICE_CALL_UNAVAILABLE: voice_call_unavailable'), 'listening'],
      [new DeviceLinkError('REMOTE_DISABLED', 'private words'), 'error'],
      [new DeviceLinkError('ACCESS_REVOKED', 'private words'), 'error'],
      [new DeviceLinkError('REMOTE_DISABLED', 'VOICE_CALL_ENDED: busy'), 'error'],
    ])('hangs up mid-call on the same refusals as before: %s', async (refusal, phase) => {
      const pinged = makeHarness();
      await pinged.controller.start();
      pinged.invokeImpl.mockRejectedValueOnce(refusal);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(pinged.controller.getSnapshot().phase).toBe(phase);

      const spoken = makeHarness();
      await spoken.controller.start();
      spoken.invokeImpl.mockRejectedValueOnce(refusal);
      spoken.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
      await vi.advanceTimersByTimeAsync(0);
      expect(spoken.controller.getSnapshot().phase).toBe(phase);

      const unmuted = makeHarness();
      await unmuted.controller.start();
      await unmuted.controller.toggleMute();
      unmuted.invokeImpl.mockRejectedValueOnce(refusal);
      await unmuted.controller.toggleMute();
      expect(unmuted.controller.getSnapshot().phase).toBe(phase);
      for (const h of [pinged, spoken, unmuted]) await h.controller.end();
    });

    it.each([
      [new Error('VOICE_QUOTA_EXCEEDED: quota_exceeded'), 'connection', 'quota'],
      [new Error('INVALID_PARAMS: invalid_request'), 'connection', 'invalid_request'],
      [new Error('VOICE_CALL_FAILED: private words'), 'connection', 'voice_call_failed'],
      [new DeviceLinkError('INVOKE_TIMEOUT', 'private words'), 'connection', 'invoke_timeout'],
      [new DeviceLinkError('NOT_CONNECTED', 'private words'), 'host_offline', 'not_connected'],
      [new Error('private words'), 'connection', 'other'],
    ])('names why a start was refused: %s', async (refusal, action, reason) => {
      const h = makeHarness({ invoke: vi.fn(async () => { throw refusal; }) });
      await h.controller.start();
      expect(droppedMeta()).toEqual({
        action, phase: 'connecting', durationMs: 0, stage: 'start_rejected', reason,
      });
    });

    it('tells a call the computer closed from one it no longer knows', async () => {
      const closed = makeHarness({ invoke: vi.fn(() => new Promise<never>(() => {})) });
      void closed.controller.start();
      await vi.advanceTimersByTimeAsync(0);
      closed.emitPush({ callId: 'call-1', event: { type: 'ended' } });
      expect(droppedMeta()).toEqual({
        action: 'connection', phase: 'connecting', durationMs: 0, stage: 'host_ended',
      });

      await vi.advanceTimersByTimeAsync(60_000);
      sink.mockClear();
      const gone = makeHarness();
      await gone.controller.start();
      gone.invokeImpl.mockRejectedValueOnce(new Error('VOICE_CALL_ENDED: call_ended'));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(droppedMeta()).toEqual({
        action: 'connection', phase: 'listening', durationMs: 15_000, stage: 'request_rejected', reason: 'call_ended',
      });
    });

    it('adds no microphone fields when the connection ended the call', async () => {
      const h = makeHarness();
      await h.controller.start();
      h.getAudioCallbacks()!.onError(configChanged());
      h.controller.handleHostDisconnected();
      expect(droppedMeta()).toEqual({ action: 'host_offline', phase: 'listening', durationMs: 0 });
    });

    it('separates a call lost while reconnecting from one that never connected', async () => {
      const h = makeHarness();
      await h.controller.start();
      h.emitPush({ callId: 'call-1', event: { type: 'realtime-reconnecting', attempt: 1, maxAttempts: 3 } });
      h.controller.handleHostDisconnected();
      expect(sink.mock.calls[0]?.[0].meta).toMatchObject({ action: 'host_offline', phase: 'reconnecting' });

      await vi.advanceTimersByTimeAsync(60_000);
      const offline = makeHarness({ invoke: vi.fn(async () => { throw new Error('DEVICE_OFFLINE'); }) });
      await offline.controller.start();
      expect(sink).toHaveBeenCalledTimes(2);
      expect(sink.mock.calls[1]?.[0].meta).toMatchObject({ action: 'host_offline', phase: 'connecting' });
    });

    it('stays silent when the user hangs up, leaves the app or denies the microphone', async () => {
      const ended = makeHarness();
      await ended.controller.start();
      await ended.controller.end();
      ended.controller.handleHostDisconnected();

      const paused = makeHarness();
      await paused.controller.start();
      await paused.controller.pauseForBackground();
      paused.controller.handleHostDisconnected();
      expect(paused.controller.getSnapshot()).toMatchObject({ phase: 'error', error: 'host_offline' });

      await makeHarness({ requestMicPermission: async () => 'denied' }).controller.start();
      await makeHarness({ isAudioSupported: () => false }).controller.start();
      expect(sink).not.toHaveBeenCalled();
    });
  });

  it('tracks serverModel from start and realtime-model push events and clears it on disconnect transitions', async () => {
    const h = makeHarness();
    h.invokeImpl.mockImplementationOnce(async (deviceId: string, channel: string, args?: unknown[]) => {
      h.invokes.push({ deviceId, channel, args });
      return {
        callId: 'call-1',
        inputGeneration: 1,
        modelName: 'Cindy Realtime',
        serverModel: 'gpt-realtime-2-2026-09-01',
        voice: 'marin',
        sampleRate: 16_000,
        playbackSampleRate: 24_000,
      };
    });

    await h.controller.start();
    expect(h.controller.getSnapshot().serverModel).toBe('gpt-realtime-2-2026-09-01');

    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-01' },
    });
    expect(h.controller.getSnapshot().serverModel).toBe('gpt-realtime-2-2026-10-01');

    h.emitPush({ callId: 'call-1', event: { type: 'realtime-model' } });
    expect(h.controller.getSnapshot().serverModel).toBeUndefined();

    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-02' },
    });
    expect(h.controller.getSnapshot().serverModel).toBe('gpt-realtime-2-2026-10-02');

    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-reconnecting', attempt: 1, maxAttempts: 3 },
    });
    expect(h.controller.getSnapshot().serverModel).toBeUndefined();

    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-03' },
    });
    expect(h.controller.getSnapshot().serverModel).toBe('gpt-realtime-2-2026-10-03');

    await h.controller.pauseForBackground();
    expect(h.controller.getSnapshot().serverModel).toBeUndefined();

    await h.controller.start();
    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-model', serverModel: 'gpt-realtime-2-2026-10-04' },
    });
    expect(h.controller.getSnapshot().serverModel).toBe('gpt-realtime-2-2026-10-04');

    await h.controller.end();
    expect(h.controller.getSnapshot().serverModel).toBeUndefined();
  });

  it('ignores blank or oversized serverModel values', async () => {
    const h = makeHarness();
    h.invokeImpl.mockImplementationOnce(async (deviceId: string, channel: string, args?: unknown[]) => {
      h.invokes.push({ deviceId, channel, args });
      return {
        callId: 'call-1',
        inputGeneration: 1,
        modelName: 'Cindy Realtime',
        serverModel: '   ',
        voice: 'marin',
        sampleRate: 16_000,
        playbackSampleRate: 24_000,
      };
    });

    await h.controller.start();
    expect(h.controller.getSnapshot().serverModel).toBeUndefined();

    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-model', serverModel: 'a'.repeat(129) },
    });
    expect(h.controller.getSnapshot().serverModel).toBeUndefined();
  });
});
