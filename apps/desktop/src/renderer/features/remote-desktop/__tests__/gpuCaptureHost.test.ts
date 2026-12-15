// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { startDesktopCaptureHost } from '../captureHost';
import { gpuCaptureStream } from '../gpuCaptureStream';

vi.mock('../gpuCaptureStream', () => ({ gpuCaptureStream: vi.fn() }));
const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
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
  if (options.gpu === 'ok')
    vi.mocked(gpuCaptureStream).mockResolvedValue({ stream: gpuMedia as any, stop: gpuStop, refresh: vi.fn() });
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
  class Peer {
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
    display,
    gpuFallback: () => command({ op: 'capture-reset', lease: 'lease', gpuFallback: true }),
  };
}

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
