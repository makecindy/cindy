/**
 * Test value:
 * - Entry point & observable behavior: MobileVoiceCallController driving the full-duplex
 *   companion realtime voice call protocol over Device-Link and Agent-Net (`device-link:voice:call`
 *   + `device-link:voice:call:event`) and the native audio bridge.
 * - Rules/bugs covered: cold-update native binary capability degradation (`unsupported_native`),
 *   older Desktop host degradation (`CHANNEL_NOT_ALLOWED` -> `unsupported_host`), 1-in-flight
 *   uplink PCM coalescing, barge-in truncation with `playedMs`, auto-reconnect cues & uplink gating,
 *   mid-call mic recovery (2 attempts), AskUser question routing, local exit/farewell countdown,
 *   local voiceprint speaker gate notice, and background/host-disconnect teardown.
 * - Tier: unit (pure controller with injected fake native audio & transport).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DL_VOICE_CALL_CHANNEL,
  type RemoteVoiceCallPushPayload,
} from '@cindy/device-link';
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
  onError: (error: Error, recovery?: { canRetry: boolean }) => void;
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

  const startAudioImpl = vi.fn(async (opts: AudioCallbacks & { sampleRate: number; playbackSampleRate: number }) => {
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

    // Two 1,280-byte chunks coalesce to 2,560 bytes (~80ms) before flushing one uplink frame.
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

    // Downlink audio chunk transitions preparing -> speaking -> listening on playback finish.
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

    // A follow-up response starting on the server while item-1 is still playing must NOT
    // clobber the active 'speaking' phase with 'thinking'.
    h.emitPush({
      callId: 'call-1',
      event: { type: 'realtime-thinking' },
    });
    expect(h.controller.getSnapshot().phase).toBe('speaking');

    // Interrupt sends playedMs returned by native stopPlayback.
    await h.controller.interrupt();
    expect(h.controller.getSnapshot().phase).toBe('listening');
    expect(h.invokes.at(-1)?.args?.[0]).toEqual({
      op: 'interrupt',
      callId: 'call-1',
      position: { itemId: 'item-1', playedMs: 640 },
    });

    // Mute blocks uplink and advances inputGeneration from Desktop reply.
    await h.controller.toggleMute();
    expect(h.controller.getSnapshot().muted).toBe(true);
    expect(h.audioHandle.setCaptureMuted).toHaveBeenCalledWith(true);
    h.getAudioCallbacks()!.onChunk(makePcmChunk(2560));
    await Promise.resolve();
    expect(h.invokes.filter((i) => (i.args?.[0] as { op?: string })?.op === 'audio')).toHaveLength(1);

    // Keepalive ping fires every 15s.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.invokes.some((i) => (i.args?.[0] as { op?: string })?.op === 'ping')).toBe(true);

    // End stops hardware and notifies Desktop.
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

    // Uplink suppressed while reconnecting.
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

    // Third stall exhausts recovery budget.
    h.getAudioCallbacks()!.onError(new Error('capture_stalled'));
    await Promise.resolve();
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: 'error',
      error: 'microphone',
    });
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

    // Utterance while question is pending routes to the question card.
    h.emitPush({
      callId: 'call-1',
      event: { type: 'utterance', id: 'u-1', text: '选第一个方案' },
    });
    expect(receivedQuestions).toEqual(['选第一个方案']);

    questionPending = false;
    h.controller.refreshQuestion();

    // Farewell starts 5s countdown, cancelled when user speaks again.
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

    // Explicit exit command ends immediately.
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

    // Reconnect from paused, then simulate host disconnect.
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

    // Unmuting stays muted until Desktop finishes waking from realtimeStandby; duplicate taps coalesce.
    const unmutePromise = h.controller.toggleMute();
    const duplicatePromise = h.controller.toggleMute();
    await Promise.resolve();
    expect(setMutedFalseCount).toBe(1);
    expect(h.controller.getSnapshot().muted).toBe(true);
    expect(h.audioHandle.setCaptureMuted).not.toHaveBeenCalled();

    // Audio arriving while Desktop is still waking must NOT be uploaded.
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

    // Subsequent audio carries the updated inputGeneration (3) returned by Desktop wake.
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

    // Listening PCM chunks should not spam level snapshot updates while the phone screen is locked.
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(100);
      h.getAudioCallbacks()!.onChunk(makePcmChunk(640));
    }
    expect(listener).not.toHaveBeenCalled();

    // First playback level still transitions phase -> 'speaking', subsequent ticks stay silent.
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-bg', level: 0.6, playedMs: 120 });
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'speaking', level: 0 });
    expect(listener).toHaveBeenCalledTimes(1);

    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-bg', level: 0.8, playedMs: 240 });
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-bg', level: 0.3, playedMs: 360 });
    expect(listener).toHaveBeenCalledTimes(1);

    // Unlocking the phone resumes live level updates immediately.
    emitLevel = true;
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'item-bg', level: 0.75, playedMs: 480 });
    expect(h.controller.getSnapshot()).toMatchObject({ phase: 'speaking', level: 0.75 });
    expect(listener).toHaveBeenCalledTimes(2);
    await h.controller.end();
  });

  it('starts ordinary local sessions without botId, classifies v1 invalid_request as unsupported_host, and handles speech mode finishUtterance', async () => {
    // Ordinary local session in speech mode: omits botId on start and supports finishUtterance.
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

    // Host-driven realtime-interrupt in speech mode stops local playback without echoing interrupt back.
    h.getAudioCallbacks()!.onPlaybackLevel({ itemId: 'sp-1', level: 0.5, playedMs: 120 });
    h.emitPush({ callId: 'call-1', event: { type: 'realtime-interrupt', throughResponse: 1 } });
    await Promise.resolve();
    expect(h.audioHandle.stopPlayback).toHaveBeenCalled();
    expect(
      invokeSpeech.mock.calls.some(([, , a]) => (a?.[0] as { op?: string })?.op === 'interrupt'),
    ).toBe(false);

    // finishUtterance sends op: 'finish-utterance'.
    await h.controller.finishUtterance();
    expect(
      invokeSpeech.mock.calls.some(([, , a]) => (a?.[0] as { op?: string })?.op === 'finish-utterance'),
    ).toBe(true);
    await h.controller.end();

    // Older Desktop v1 host returning invalid_request for ordinary session classifies as unsupported_host.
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
    // 1. Default enabled on new host: native playCue('connected') runs first (zero mic reopen),
    //    then play-opening-greeting invokes strictly after the post-chime delay.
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

    // 2. Host playInteractionSound: false suppresses all cues and triggers greeting immediately (0ms).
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

    // 3. VoiceOver/TalkBack active on phone (shouldPlayOpeningGreeting: false): keeps entry chime, suppresses spoken greeting.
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

    // 4. User speaks before post-chime delay expires -> cancels opening greeting cleanly.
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

    // 5. Older Desktop host omitting openingGreeting/playInteractionSound: plays cue by default and sends zero play-opening-greeting RPCs.
    const olderHost = makeHarness();
    await olderHost.controller.start();
    vi.advanceTimersByTime(500);
    expect(olderHost.audioHandle.playCue).toHaveBeenCalledWith('connected');
    expect(
      olderHost.invokes.some((i) => (i.args?.[0] as { op?: string })?.op === 'play-opening-greeting'),
    ).toBe(false);
    await olderHost.controller.end();
  });
});
