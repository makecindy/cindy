import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { startVoiceInputCaptureSession, type VoiceInputCapture } from '../captureSession';
import type { PcmChunk } from '../WebMicAudioEngine';

const engineStart = vi.fn<() => Promise<void>>();
const engineStop = vi.fn<() => Promise<void>>();
const pause = vi.fn<(payload: { captureId: string; active: boolean }) => Promise<void>>();
const devices: Array<{ deviceId?: string; onInterrupted: (reason: string) => void }> = [];
const emitters: Array<(chunk: PcmChunk) => void> = [];
let powerGeneration = 0;

vi.mock('../WebMicAudioEngine', () => ({
  WebMicAudioEngine: class {
    constructor(options: (typeof devices)[number]) {
      devices.push(options);
    }
    onPcm16k(callback: (chunk: PcmChunk) => void) {
      emitters.push(callback);
    }
    start() {
      return engineStart();
    }
    stop() {
      return engineStop();
    }
  },
  currentPowerReleaseGeneration: () => powerGeneration,
  isMicrophonePermissionDeniedError: (error: unknown) =>
    (error as { name?: string } | null)?.name === 'NotAllowedError',
  isPowerReleaseCancellation: (error: Error) => error.message === 'power release',
  isSelectedMicrophoneUnavailableError: (error: Error) => error.name === 'NotFoundError',
  powerReleaseCancellation: () => new Error('power release'),
}));

vi.mock('../audioProfile', () => ({
  createVoiceInputAudioProfile: () => ({}),
}));

let current: VoiceInputCapture | null;
const interrupted = vi.fn();
const samples = vi.fn();

function startSession(deviceId?: string) {
  return startVoiceInputCaptureSession({
    deviceId,
    label: 'test',
    workletUrl: 'blob:worklet',
    fastActivationEnabled: false,
    getRunId: () => null,
    setEngine: (capture) => {
      current = capture;
    },
    isCurrentEngine: (capture) => current === capture,
    onSamples: samples,
    appendAudioChunk: () => undefined,
    onInterrupted: interrupted,
    onStateChange: () => undefined,
    getFallbackMessage: () => 'fallback',
    onFallback: () => undefined,
    formatStartError: (error) => (error instanceof Error ? error.message : String(error)),
  });
}

function expectReleased() {
  const [{ captureId }] = pause.mock.calls[0];
  expect(captureId).toBeTruthy();
  expect(pause.mock.calls).toEqual([[{ captureId, active: true }], [{ captureId, active: false }]]);
}

describe('startVoiceInputCaptureSession', () => {
  let setRendererMicrophonePermissionVerified: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    devices.length = emitters.length = powerGeneration = 0;
    current = null;
    interrupted.mockClear();
    samples.mockClear();
    engineStart.mockReset().mockResolvedValue(undefined);
    engineStop.mockReset().mockResolvedValue(undefined);
    pause.mockReset().mockResolvedValue(undefined);
    setRendererMicrophonePermissionVerified = vi.fn(async () => ({ ok: true as const }));
    vi.stubGlobal('window', {
      electronAPI: {
        voiceInput: { setRendererMicrophonePermissionVerified, setDictationCapture: pause },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports permissionDenied and invalidates the cached permission when getUserMedia is not allowed', async () => {
    engineStart.mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));

    const result = await startSession();

    expect(result).toMatchObject({ ok: false, permissionDenied: true, error: 'Permission denied' });
    expect(setRendererMicrophonePermissionVerified).toHaveBeenCalledWith(false);
    expectReleased();
  });

  it('leaves other capture failures on the generic error path', async () => {
    engineStart.mockRejectedValue(new DOMException('Device busy', 'NotReadableError'));

    const result = await startSession();

    expect(result).toMatchObject({ ok: false, error: 'Device busy' });
    expect((result as { permissionDenied?: boolean }).permissionDenied).toBeUndefined();
    expect(setRendererMicrophonePermissionVerified).not.toHaveBeenCalled();
    expectReleased();
  });

  it('does not open the microphone when registration fails', async () => {
    pause.mockRejectedValueOnce(new Error('registration failed'));
    await expect(startSession()).resolves.toMatchObject({
      ok: false,
      error: 'registration failed',
    });
    expect(engineStart).not.toHaveBeenCalled();
    expect(current).toBeNull();
    expectReleased();
  });

  it('cancels if power is released before registration returns', async () => {
    const ack = Promise.withResolvers<void>();
    pause.mockReturnValueOnce(ack.promise);
    const starting = startSession();
    powerGeneration++;
    ack.resolve();
    await expect(starting).resolves.toMatchObject({ ok: false, cancelled: true });
    expect(engineStart).not.toHaveBeenCalled();
    expectReleased();
  });

  it('keeps the same pause across fallback and ignores the previous device', async () => {
    engineStart.mockRejectedValueOnce(new DOMException('missing', 'NotFoundError'));
    const starting = startSession('preferred');
    const capture = current!;
    await expect(starting).resolves.toMatchObject({ ok: true });
    expect(current).toBe(capture);
    expect(devices.map((device) => device.deviceId)).toEqual(['preferred', undefined]);
    expect(pause).toHaveBeenCalledExactlyOnceWith({ captureId: expect.any(String), active: true });
    const chunk: PcmChunk = {
      pcm16k: new Int16Array(640).buffer,
      trace: { capturedAt: 0, convertedAt: 0, chunkIndex: 0, sampleRate: 16000, durationMs: 40 },
    };
    emitters[0](chunk);
    devices[0].onInterrupted('old');
    expect(samples).not.toHaveBeenCalled();
    expect(interrupted).not.toHaveBeenCalled();
    emitters[1](chunk);
    devices[1].onInterrupted('new');
    expect(samples).toHaveBeenCalledExactlyOnceWith(chunk.pcm16k);
    expect(interrupted).toHaveBeenCalledExactlyOnceWith('new');
    await Promise.all([capture.stop(), capture.stop()]);
    emitters[1](chunk);
    expect(samples).toHaveBeenCalledOnce();
    expect(engineStop).toHaveBeenCalledTimes(2);
    expectReleased();
  });

  it.each(['cancel', 'power'])(
    'does not reopen a device after %s during fallback',
    async (reason) => {
      const entered = Promise.withResolvers<void>();
      const stopped = Promise.withResolvers<void>();
      engineStart.mockRejectedValueOnce(new DOMException('missing', 'NotFoundError'));
      engineStop.mockImplementationOnce(() => {
        entered.resolve();
        return stopped.promise;
      });
      const starting = startSession('preferred');
      await entered.promise;
      devices[0].onInterrupted('retired');
      expect(interrupted).not.toHaveBeenCalled();
      const cancellation = reason === 'cancel' ? current!.stop() : undefined;
      if (reason === 'power') powerGeneration++;
      expect(pause).toHaveBeenCalledOnce();
      stopped.resolve();
      await cancellation;
      await expect(starting).resolves.toMatchObject({ ok: false, cancelled: true });
      expect(engineStart).toHaveBeenCalledOnce();
      expect(engineStop).toHaveBeenCalledOnce();
      expectReleased();
    },
  );

  it('releases the pause if the automatic device also fails', async () => {
    engineStart
      .mockRejectedValueOnce(new DOMException('missing', 'NotFoundError'))
      .mockRejectedValueOnce(new Error('automatic device failed'));
    await expect(startSession('preferred')).resolves.toMatchObject({
      ok: false,
      error: 'automatic device failed',
    });
    expect(engineStart).toHaveBeenCalledTimes(2);
    expect(current).toBeNull();
    expectReleased();
  });

  it('keeps the pause until the device stops and tolerates a lost release reply', async () => {
    await expect(startSession()).resolves.toMatchObject({ ok: true });
    const stopped = Promise.withResolvers<void>();
    engineStop.mockReturnValueOnce(stopped.promise);
    pause.mockRejectedValueOnce(new Error('window closed'));
    const stopping = current!.stop();
    expect(pause).toHaveBeenCalledOnce();
    stopped.resolve();
    await expect(stopping).resolves.toBeUndefined();
    expectReleased();
  });

  it('releases the pause even when stopping the device fails', async () => {
    await expect(startSession()).resolves.toMatchObject({ ok: true });
    engineStop.mockRejectedValueOnce(new Error('stop failed'));
    await expect(current!.stop()).rejects.toThrow('stop failed');
    expectReleased();
  });
});
