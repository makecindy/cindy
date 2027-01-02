// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_NETWORK } from '@cindy/device-link';
import { DESKTOP_GPU_CAPTURE_FRAME } from '../../../../shared/remoteDesktop';
import { startDesktopCaptureHost } from '../captureHost';
import { gpuCaptureStream } from '../gpuCaptureStream';

vi.mock('../gpuCaptureStream', () => ({ gpuCaptureStream: vi.fn() }));
const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(gpuCaptureStream).mockReset();
});
const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
function media(label: string, audio = false) {
  const video = {
    kind: 'video',
    label,
    stop: vi.fn(),
    getSettings: () => ({ width: 1920, height: 1080 }),
  };
  const sound = { kind: 'audio', label, stop: vi.fn() };
  const tracks: Array<typeof video | typeof sound> = audio ? [video, sound] : [video];
  return {
    video,
    sound,
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    addTrack: (track: typeof sound) => tracks.push(track),
    removeTrack: (track: typeof sound) => tracks.splice(tracks.indexOf(track), 1),
  };
}
function setup(options: { gpu: 'ok' | 'fail'; audio?: boolean }) {
  const gpuMedia = media('gpu');
  const gpuStop = vi.fn();
  const gpuHold = vi.fn();
  const gpuResume = vi.fn(async () => true);
  const gpuRefresh = vi.fn();
  if (options.gpu === 'ok')
    vi.mocked(gpuCaptureStream).mockResolvedValue({
      stream: gpuMedia as any,
      stop: gpuStop,
      refresh: gpuRefresh,
      hold: gpuHold,
      resume: gpuResume,
    });
  else vi.mocked(gpuCaptureStream).mockRejectedValue(new Error('DESKTOP_VIDEO_TIMEOUT'));
  const display = media('display', options.audio === true);
  const capture = vi.fn(async () => display);
  vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia: capture } });
  const added: any[] = [];
  const videoSender = {
    track: null as any,
    replaceTrack: vi.fn(async (next: any) => {
      videoSender.track = next;
    }),
    getParameters: () => ({ encodings: [{}] }),
    setParameters: vi.fn(async () => {}),
  };
  let peer!: Peer;
  class Peer {
    constructor() { peer = this; }
    connectionState = 'new';
    onconnectionstatechange?: () => void;
    localDescription = { sdp: 'answer' };
    iceGatheringState = 'complete';
    signalingState = 'have-remote-offer';
    close = vi.fn();
    addTrack = vi.fn((track: any) => {
      added.push(track);
      if (track.kind === 'video') videoSender.track = track;
    });
    getSenders() {
      return [videoSender];
    }
    getTransceivers() {
      return [
        {
          receiver: { track: { kind: 'video' } },
          sender: videoSender,
          setCodecPreferences: vi.fn(),
        },
      ];
    }
    async setRemoteDescription() {}
    async setLocalDescription() {}
    async createAnswer() {
      return {};
    }
  }
  vi.stubGlobal('RTCPeerConnection', Peer);
  let command!: (value: any) => void;
  const api = {
    request: vi.fn(async () => ({ ok: true, result: { ok: true } })),
    stop: vi.fn(async () => {}),
    viewHeartbeat: vi.fn(async () => {}),
    input: vi.fn(async () => {}),
    gpuCapture: vi.fn(async () => true),
    stopGpuCapture: vi.fn(async () => {}),
    onCommand: (callback: typeof command) => {
      command = callback;
      return () => {};
    },
    registerHost: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
  };
  disposers.push(startDesktopCaptureHost(api as any));
  command({
    id: 'offer',
    op: 'offer',
    lease: 'lease',
    sdp: 'offer',
    attemptId: 'attempt',
    sourceId: 'screen:1',
    gpuCapture: true,
    settings: { audio: options.audio === true, fps: 30 },
  });
  return {
    api,
    capture,
    added,
    videoSender,
    gpuMedia,
    gpuStop,
    gpuHold,
    gpuResume,
    gpuRefresh,
    command,
    connection: (state: string) => {
      peer.connectionState = state;
      peer.onconnectionstatechange?.();
    },
    display,
    gpuFallback: () => command({ op: 'capture-reset', lease: 'lease', gpuFallback: true }),
  };
}

it.each(['failed', 'closed', 'disconnected'])('ends only the matching GPU pump after RTC becomes %s', async (state) => {
  vi.useFakeTimers();
  const h = setup({ gpu: 'ok' });
  await flush();
  h.connection(state);
  if (state === 'disconnected') {
    await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_NETWORK.disconnectedMs - 1);
    expect(h.api.stopGpuCapture).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(h.api.stopGpuCapture).toHaveBeenCalledExactlyOnceWith('lease', 'offer');
  expect(h.api.stop).not.toHaveBeenCalled();
});

it('streams the GPU capture without display capture when audio is off', async () => {
  const h = setup({ gpu: 'ok' });
  await flush();
  expect(gpuCaptureStream).toHaveBeenCalledTimes(1);
  await vi.mocked(gpuCaptureStream).mock.calls[0]![0]();
  expect(h.api.gpuCapture).toHaveBeenCalledWith('lease');
  expect(h.capture).not.toHaveBeenCalled();
  expect(h.added).toContain(h.gpuMedia.video);
});

it('keeps display capture audio next to the GPU video', async () => {
  const h = setup({ gpu: 'ok', audio: true });
  await flush();
  expect(h.capture).toHaveBeenCalledTimes(1);
  expect(h.display.video.stop).toHaveBeenCalled();
  expect(h.added).toEqual(expect.arrayContaining([h.gpuMedia.video, h.display.sound]));
});

it('falls back to display capture when the GPU capture cannot start', async () => {
  const h = setup({ gpu: 'fail' });
  await flush();
  expect(h.capture).toHaveBeenCalledTimes(1);
  expect(h.added).toContain(h.display.video);
  expect(h.added).not.toContain(h.gpuMedia.video);
});

it('switches a live GPU stream to display capture on a fallback command', async () => {
  const h = setup({ gpu: 'ok' });
  await flush();
  expect(h.videoSender.track).toBe(h.gpuMedia.video);
  h.gpuFallback();
  await flush();
  expect(h.capture).toHaveBeenCalledTimes(1);
  expect(h.videoSender.replaceTrack).toHaveBeenCalledWith(h.display.video);
  expect(h.gpuStop).toHaveBeenCalledTimes(1);
  h.gpuFallback();
  await flush();
  expect(h.capture).toHaveBeenCalledTimes(1);
});

it('handles display-hold and display-swap on both GPU and getDisplayMedia capture paths', async () => {
  const h = setup({ gpu: 'ok' });
  await flush();
  h.command({ id: 'hold-1', op: 'display-hold', lease: 'lease' });
  expect(h.gpuHold).toHaveBeenCalledTimes(1);
  h.command({ id: 'swap-gpu', op: 'display-swap', lease: 'lease', gpuCapture: true });
  await flush();
  expect(h.gpuResume).toHaveBeenCalledExactlyOnceWith();
  expect(h.gpuRefresh).toHaveBeenCalledTimes(1);
  expect(h.api.reply).toHaveBeenCalledWith('swap-gpu', true);

  h.gpuFallback();
  await flush();
  const nextMedia = media('display-2');
  h.capture.mockResolvedValueOnce(nextMedia);
  h.command({ id: 'swap-media', op: 'display-swap', lease: 'lease', sourceId: 'screen:2' });
  await flush();
  expect(h.videoSender.replaceTrack).toHaveBeenLastCalledWith(nextMedia.video);
  expect(h.api.reply).toHaveBeenCalledWith('swap-media', true);
});

it('replies negatively without refreshing when the GPU swap fails', async () => {
  const h = setup({ gpu: 'ok' });
  await flush();
  h.gpuResume.mockRejectedValueOnce(new Error('DESKTOP_VIDEO_STOPPED'));
  h.command({ id: 'hold', op: 'display-hold', lease: 'lease' });
  h.command({ id: 'failed', op: 'display-swap', lease: 'lease', gpuCapture: true });
  await flush();
  expect(h.api.reply).toHaveBeenCalledWith('failed', false);
  expect(h.gpuRefresh).not.toHaveBeenCalled();
});

it('keeps a slow GPU swap but reports a missing frame to the reconnect path', async () => {
  vi.useFakeTimers();
  const real = await vi.importActual<typeof import('../gpuCaptureStream')>('../gpuCaptureStream');
  vi.mocked(gpuCaptureStream).mockImplementationOnce(real.gpuCaptureStream);
  const canvas = document.createElement('canvas');
  const drawImage = vi.fn();
  Object.defineProperties(canvas, {
    captureStream: { value: () => media('gpu') },
    getContext: { value: () => ({ drawImage }) },
  });
  const elements: { createElement(tag: 'canvas'): HTMLCanvasElement } = document;
  const create = vi.spyOn(elements, 'createElement').mockReturnValueOnce(canvas);
  const h = setup({ gpu: 'ok' });
  await flush();
  create.mockRestore();
  const draw = () => canvas.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
  draw();
  await flush();
  const swap = (id: string) => {
    h.command({ id: 'hold', op: 'display-hold', lease: 'lease' });
    h.command({ id, op: 'display-swap', lease: 'lease', gpuCapture: true });
  };
  swap('slow');
  await vi.advanceTimersByTimeAsync(200);
  expect(h.api.reply).not.toHaveBeenCalledWith('slow', expect.anything());
  draw();
  await flush();
  expect(h.api.reply).toHaveBeenCalledWith('slow', true);
  expect(drawImage).toHaveBeenCalledOnce();
  swap('missing');
  await vi.advanceTimersByTimeAsync(500);
  expect(h.api.reply).toHaveBeenCalledWith('missing', false);
  expect(drawImage).toHaveBeenCalledOnce();
  expect(h.capture).not.toHaveBeenCalled();
});
