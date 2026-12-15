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

function frame(width = 2560, height = 1440): Frame {
  return { displayWidth: width, displayHeight: height, close: vi.fn() };
}

function installProcessor() {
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

function mount(lowLatencyVideo: boolean) {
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

it('paints each decoded frame straight onto a desynchronized canvas laid over the video', async () => {
  const video = mount(true);
  await connect(video);
  const canvas = document.getElementById('video-fast') as HTMLCanvasElement;
  expect(canvas.previousElementSibling).toBe(video);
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
