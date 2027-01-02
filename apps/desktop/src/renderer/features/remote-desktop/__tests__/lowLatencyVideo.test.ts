// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mountRemoteDesktopViewer } from '@cindy/maker-shared/remote-desktop-viewer';
import { DESKTOP_KEY_CODES, REMOTE_DESKTOP_NETWORK } from '@cindy/device-link';

type Frame = { displayWidth: number; displayHeight: number; close: ReturnType<typeof vi.fn> };

let input: { onmessage?: (event: { data: string }) => void };
let messages: Record<string, unknown>[];
let viewer: ReturnType<typeof mountRemoteDesktopViewer>;
let peer: { ontrack?: (event: unknown) => void };
let drawImage: ReturnType<typeof vi.fn>;
let contextOptions: unknown[];
let pushFrame: (frame: Frame) => void;
let cancel: ReturnType<typeof vi.fn>;
let copyStop: ReturnType<typeof vi.fn>;
let processorBufferSize: number | undefined;

function frame(width = 2560, height = 1440): Frame {
  return { displayWidth: width, displayHeight: height, close: vi.fn() };
}

function installProcessor() {
  processorBufferSize = undefined;
  const pending: Frame[] = [];
  let waiting: ((result: { value?: Frame; done: boolean }) => void) | null = null;
  cancel = vi.fn(async () => {
    waiting?.({ done: true });
    waiting = null;
  });
  pushFrame = (next) => {
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve({ value: next, done: false });
    } else pending.push(next);
  };
  vi.stubGlobal(
    'MediaStreamTrackProcessor',
    class {
      constructor(options: { maxBufferSize?: number }) {
        processorBufferSize = options.maxBufferSize;
      }
      readable = {
        getReader: () => ({
          read: () =>
            pending.length
              ? Promise.resolve({ value: pending.shift(), done: false })
              : new Promise((resolve) => {
                  waiting = resolve;
                }),
          cancel,
        }),
      };
    },
  );
}

function mount(lowLatencyVideo: boolean | 'after-idle') {
  document.body.innerHTML =
    '<div id="stage"><div id="bg"><canvas id="bg-canvas"></canvas></div><img id="image"><video id="video"></video><div id="cursor"><img id="cursor-image"></div></div><textarea id="keyboard-input"></textarea><div id="mouse-buttons"><button id="mouse-left"></button><button id="mouse-right"></button><button id="mouse-wheel"><span id="mouse-wheel-grip"></span></button></div>';
  const video = document.getElementById('video') as HTMLVideoElement;
  Object.defineProperties(video, {
    readyState: { value: 4, configurable: true },
    videoWidth: { value: 2560, configurable: true },
    videoHeight: { value: 1440, configurable: true },
  });
  viewer = mountRemoteDesktopViewer(document, (message) => messages.push(message), {
    desktop: true,
    lowLatencyVideo,
    net: REMOTE_DESKTOP_NETWORK,
    iceServers: [],
    keyCodes: DESKTOP_KEY_CODES,
  });
  return video;
}

async function connect(video: HTMLVideoElement) {
  viewer.receive({ type: 'init', epoch: 'lease', width: 2560, height: 1440 });
  const config = messages.findLast((message) => message.type === 'iceConfig')!;
  viewer.receive({ type: 'iceConfig', epoch: 'lease', attemptId: config.attemptId, iceServers: [] });
  await vi.advanceTimersByTimeAsync(0);
  copyStop = vi.fn();
  const track = { kind: 'video', clone: () => ({ kind: 'video', stop: copyStop }) };
  peer.ontrack!({ track, streams: [{ id: 'stream' }], receiver: {} });
  video.onplaying!(new Event('playing'));
  await vi.advanceTimersByTimeAsync(100);
}

beforeEach(() => {
  vi.useFakeTimers();
  messages = [];
  contextOptions = [];
  drawImage = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((
    _type: string,
    options?: unknown,
  ) => {
    contextOptions.push(options);
    return { setTransform: vi.fn(), clearRect: vi.fn(), drawImage };
  }) as unknown as HTMLCanvasElement['getContext']);
  vi.stubGlobal(
    'RTCPeerConnection',
    class {
      connectionState = 'connected';
      iceGatheringState = 'complete';
      localDescription = { sdp: 'offer' };
      ontrack?: (event: unknown) => void;
      close = vi.fn();
      constructor() {
        peer = this;
      }
      createDataChannel(label: string) {
        const channel = { readyState: 'connecting', bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
        if (label === 'input-v1') input = channel as typeof input;
        return channel;
      }
      addTransceiver() {}
      async getStats() {
        return new Map();
      }
      async createOffer() {
        return this.localDescription;
      }
      async setLocalDescription() {}
    },
  );
  installProcessor();
});

afterEach(() => {
  viewer?.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

async function idleViewer() {
  const video = mount('after-idle');
  const callbacks = new Map<number, (time: number, metadata: { rtpTimestamp?: number }) => void>();
  let id = 0;
  Object.assign(video, {
    requestVideoFrameCallback(callback: (time: number, metadata: { rtpTimestamp?: number }) => void) {
      callbacks.set(++id, callback);
      return id;
    },
    cancelVideoFrameCallback: (key: number) => callbacks.delete(key),
  });
  function present(rtpTimestamp?: number) {
    const current = [...callbacks.values()];
    callbacks.clear();
    for (const callback of current) callback(performance.now(), { rtpTimestamp });
  }
  async function decode(rtpTimestamp?: number, elapsed = 17, width = 2560, height = 1440) {
    await vi.advanceTimersByTimeAsync(elapsed);
    const next = { ...frame(width, height), metadata: () => ({ rtpTimestamp }) };
    pushFrame(next);
    await vi.advanceTimersByTimeAsync(0);
    expect(next.close).toHaveBeenCalledOnce();
  }
  await connect(video);
  present(1);
  await vi.advanceTimersByTimeAsync(40);
  await decode(1);
  return { video, canvas: document.getElementById('video-fast')!, callbacks, present, decode };
}

it('bridges repeated UHD presentation drops and returns on a matching video frame after the hold', async () => {
  const { video, canvas, callbacks, present, decode } = await idleViewer();
  let total = 0;
  let dropped = 0;
  const quality = vi.fn(() => ({ totalVideoFrames: total, droppedVideoFrames: dropped }));
  Object.assign(video, { getVideoPlaybackQuality: quality });
  const play = async (count: number) => {
    for (let i = 0; i < count; i++) await decode(++total, 20, 3840, 2160);
  };
  await play(1);
  dropped = 1;
  await play(100);
  expect(drawImage).not.toHaveBeenCalled();
  dropped = 3;
  await play(100);
  expect(canvas.style.display).toBe('block');
  expect(quality).toHaveBeenCalledTimes(3);
  await play(299);
  expect(callbacks.size).toBe(0);
  await play(1);
  expect(callbacks.size).toBe(1);
  present(total - 1);
  expect(canvas.style.display).toBe('block');
  await play(1);
  present(total);
  expect(canvas.style.display).toBe('none');
  dropped += 300;
  await play(101);
  expect(canvas.style.display).toBe('none');
});

it('does not switch on low frame rates, small displays or interrupted quality samples', async () => {
  const { video, canvas, decode } = await idleViewer();
  const quality = vi.fn()
    .mockReturnValueOnce({ totalVideoFrames: 0, droppedVideoFrames: 0 })
    .mockReturnValueOnce({ totalVideoFrames: 60, droppedVideoFrames: 5 })
    .mockReturnValueOnce({ totalVideoFrames: 240, droppedVideoFrames: 15 });
  Object.assign(video, { getVideoPlaybackQuality: quality });
  for (let i = 0; i <= 100; i++) await decode(i, 20);
  expect(quality).not.toHaveBeenCalled();
  for (let i = 0; i <= 20; i++) await decode(i, 100, 3840, 2160);
  expect(canvas.style.display).toBe('none');
  await decode(30, 20);
  await decode(31, 20, 3840, 2160);
  expect(quality).toHaveBeenCalledTimes(3);
  expect(drawImage).not.toHaveBeenCalled();
});

it('discards playback counters collected before the viewer was hidden', async () => {
  const { video, canvas, decode } = await idleViewer();
  const quality = vi.fn()
    .mockReturnValueOnce({ totalVideoFrames: 0, droppedVideoFrames: 0 })
    .mockReturnValueOnce({ totalVideoFrames: 120, droppedVideoFrames: 100 });
  Object.assign(video, { getVideoPlaybackQuality: quality });
  for (let i = 0; i < 100; i++) await decode(i, 20, 3840, 2160);
  viewer.receive({ type: 'statsVisibility', hidden: true });
  viewer.receive({ type: 'statsVisibility', hidden: false });
  await decode(100, 20, 3840, 2160);
  expect(quality).toHaveBeenCalledTimes(2);
  expect(canvas.style.display).toBe('none');
});

it('retains the idle bridge if playback quality is unavailable for the track', async () => {
  const { video, canvas, decode } = await idleViewer();
  const quality = vi.fn(() => { throw new Error('unavailable'); });
  Object.assign(video, { getVideoPlaybackQuality: quality });
  await decode(2, 20, 3840, 2160);
  await decode(3, 20, 3840, 2160);
  expect(quality).toHaveBeenCalledOnce();
  expect(canvas.style.display).toBe('none');
  await decode(4, 300, 3840, 2160);
  expect(canvas.style.display).toBe('block');
});

it('only paints after an idle gap and waits for the same frame before returning to video', async () => {
  const { video, canvas, callbacks, present, decode } = await idleViewer();
  await decode(2, 250);
  expect(drawImage).not.toHaveBeenCalled();
  expect(canvas.style.display).toBe('none');
  await decode(3, 251);
  expect(canvas.style.display).toBe('block');
  expect(video.style.visibility).toBe('hidden');
  for (let i = 4; i <= 7; i++) await decode(i);
  expect(callbacks.size).toBe(0);
  await decode(8);
  expect(callbacks.size).toBe(1);
  await decode(9);
  present(8);
  expect(canvas.style.display).toBe('block');
  await decode(10);
  present(10);
  expect(canvas.style.display).toBe('none');
  expect(video.style.visibility).not.toBe('hidden');
  const painted = drawImage.mock.calls.length;
  await decode(11);
  expect(drawImage).toHaveBeenCalledTimes(painted);
  await decode(0, 1000);
  expect(canvas.style.display).toBe('block');
  expect(drawImage).toHaveBeenCalledTimes(painted + 1);
});

it('abandons a pending handoff if motion stops and cancels it on disconnect', async () => {
  const { video, canvas, callbacks, present, decode } = await idleViewer();
  await decode(2, 300);
  for (let i = 3; i <= 7; i++) await decode(i);
  expect(callbacks.size).toBe(1);
  await decode(8, 500);
  present(8);
  expect(canvas.style.display).toBe('block');
  for (let i = 9; i <= 13; i++) await decode(i);
  expect(callbacks.size).toBe(1);
  viewer.dispose();
  expect(callbacks.size).toBe(0);
  expect(copyStop).toHaveBeenCalledOnce();
  expect(video.style.visibility).not.toBe('hidden');
});

it('retains the current canvas instead of an older video frame when disconnected after idle', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,YQ==');
  const { canvas, decode } = await idleViewer();
  await decode(2, 300);
  expect(canvas.style.display).toBe('block');
  viewer.receive({ type: 'stop', preserveFrame: true });
  expect(drawImage).toHaveBeenCalledWith(canvas, 0, 0, 1280, 720);
  expect(canvas.style.display).toBe('none');
});

it('leaves a video-only client playing when it cannot verify the handoff', async () => {
  const video = mount('after-idle');
  Object.defineProperty(video, 'requestVideoFrameCallback', { value: undefined });
  await connect(video);
  expect(copyStop).not.toHaveBeenCalled();
  expect(video.srcObject).toBeTruthy();
  expect(video.style.visibility).not.toBe('hidden');
  expect(document.getElementById('video-fast')!.style.display).toBe('none');
});

it.each(['decoded', 'presented'])('keeps video usable without %s RTP timestamps', async (phase) => {
  const { video, canvas, present, decode } = await idleViewer();
  await decode(phase === 'decoded' ? undefined : 2, 300);
  if (phase === 'presented') {
    for (let i = 3; i <= 7; i++) await decode(i);
    present();
  }
  expect(canvas.style.display).toBe('none');
  expect(video.style.visibility).not.toBe('hidden');
  expect(video.srcObject).toBeTruthy();
  expect(copyStop).toHaveBeenCalledOnce();
});

it('paints each decoded frame straight onto a desynchronized canvas laid over the video', async () => {
  const video = mount(true);
  await connect(video);
  const canvas = document.getElementById('video-fast') as HTMLCanvasElement;
  expect(canvas.previousElementSibling).toBe(video);
  expect(processorBufferSize).toBe(1);
  expect(contextOptions).toContainEqual({ desynchronized: true, alpha: false });
  expect(canvas.style.display).toBe('none');
  expect(video.style.visibility).not.toBe('hidden');
  const first = frame();
  pushFrame(first);
  await vi.advanceTimersByTimeAsync(0);
  expect(drawImage).toHaveBeenCalledWith(first, 0, 0, 2560, 1440);
  expect(first.close).toHaveBeenCalledOnce();
  expect([canvas.width, canvas.height]).toEqual([2560, 1440]);
  expect(canvas.style.display).toBe('block');
  expect(video.style.visibility).toBe('hidden');
  expect(video.style.display).toBe('block');
  expect(video.srcObject).toBeTruthy();
  expect(canvas.style.width).toBe(video.style.width);
  expect(canvas.style.left).toBe(video.style.left);
  const resized = frame(1920, 1080);
  pushFrame(resized);
  await vi.advanceTimersByTimeAsync(0);
  expect([canvas.width, canvas.height]).toEqual([1920, 1080]);
  expect(resized.close).toHaveBeenCalledOnce();
});

it('releases the copied track and hides the canvas when the stream closes', async () => {
  const video = mount(true);
  await connect(video);
  pushFrame(frame());
  await vi.advanceTimersByTimeAsync(0);
  const canvas = document.getElementById('video-fast') as HTMLCanvasElement;
  expect(canvas.style.display).toBe('block');
  viewer.dispose();
  await vi.advanceTimersByTimeAsync(0);
  expect(cancel).toHaveBeenCalledOnce();
  expect(copyStop).toHaveBeenCalledOnce();
  expect(canvas.style.display).toBe('none');
  expect(video.style.visibility).not.toBe('hidden');
  const late = frame();
  pushFrame(late);
  await vi.advanceTimersByTimeAsync(0);
  expect(drawImage).not.toHaveBeenCalledWith(late, 0, 0, 2560, 1440);
});

it.each(['draw', 'contextlost'])('returns to the playing video if the canvas fails (%s)', async (failure) => {
  const video = mount(true);
  await connect(video);
  const original = video.srcObject;
  pushFrame(frame());
  await vi.advanceTimersByTimeAsync(0);
  const canvas = document.getElementById('video-fast')!;
  expect(video.style.visibility).toBe('hidden');
  if (failure === 'draw') {
    drawImage.mockImplementationOnce(() => { throw new Error('draw failed'); });
    const failed = frame();
    pushFrame(failed);
    await vi.advanceTimersByTimeAsync(0);
    expect(failed.close).toHaveBeenCalledOnce();
  } else {
    canvas.dispatchEvent(new Event('contextlost'));
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(video.style.visibility).not.toBe('hidden');
  expect(video.style.display).toBe('block');
  expect(video.srcObject).toBe(original);
  expect(canvas.style.display).toBe('none');
  expect(copyStop).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});

it('keeps the plain video path when low-latency painting is off or unsupported', async () => {
  const video = mount(false);
  await connect(video);
  expect(document.getElementById('video-fast')).toBeNull();
  viewer.dispose();
  vi.stubGlobal('MediaStreamTrackProcessor', undefined);
  const unsupported = mount(true);
  await connect(unsupported);
  expect(document.getElementById('video-fast')).toBeNull();
  expect(copyStop).not.toHaveBeenCalled();
});

it('clips only the padding while preserving the input surface', async () => {
  const video = mount(true);
  await connect(video);
  const image = document.getElementById('image')!;
  const canvas = document.getElementById('video-fast')!;
  const stage = document.getElementById('stage')!;
  Object.defineProperties(stage, { clientWidth: { value: 1665 }, clientHeight: { value: 2560 } });
  const crop = (width: number) =>
    input.onmessage!({ data: JSON.stringify({ type: 'portraitCrop', width }) });
  crop(1665);
  expect(parseFloat(video.style.width)).toBeCloseTo((parseFloat(image.style.width) * 1668) / 1665);
  expect(canvas.style.clipPath).toBe(video.style.clipPath);
  expect(video.style.clipPath).toContain('inset');
  crop(0);
  expect(video.style.width).toBe(image.style.width);
  expect(canvas.style.clipPath).toBe('');
});

it('reveals a decoded static video frame when requestVideoFrameCallback stays idle', async () => {
  const video = mount('after-idle');
  const cancelFrame = vi.fn();
  Object.assign(video, {
    requestVideoFrameCallback: vi.fn(() => 42),
    cancelVideoFrameCallback: cancelFrame,
  });
  await connect(video);
  expect(messages.some((m) => m.type === 'streaming')).toBe(false);
  await vi.advanceTimersByTimeAsync(350);
  expect(cancelFrame).toHaveBeenCalledWith(42);
  expect(messages.some((m) => m.type === 'videoFrameReady')).toBe(true);
  expect(messages.some((m) => m.type === 'streaming')).toBe(true);
});
