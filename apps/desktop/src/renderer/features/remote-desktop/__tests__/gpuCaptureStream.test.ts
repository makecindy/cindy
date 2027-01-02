// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  DESKTOP_GPU_CAPTURE_CANVAS,
  DESKTOP_GPU_CAPTURE_FRAME,
} from '../../../../shared/remoteDesktop';
import { gpuCaptureStream } from '../gpuCaptureStream';

const track = { stop: vi.fn() };
afterEach(() => {
  vi.useRealTimers();
  track.stop.mockReset();
  document.body.innerHTML = '';
});
function stubCanvasCapture() {
  Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
    configurable: true,
    value: () => ({ getTracks: () => [track] }),
  });
}
const canvas = () => document.getElementById(DESKTOP_GPU_CAPTURE_CANVAS);

it('repaints the existing GPU picture only while the original canvas is active', async () => {
  const requestFrame = vi.fn();
  const drawImage = vi.fn();
  const video = { ...track, requestFrame, readyState: 'live' };
  let live = true;
  Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
    configurable: true,
    value: () => ({ getTracks: () => [video], getVideoTracks: () => [video] }),
  });
  const result = await gpuCaptureStream(async () => {
    Object.defineProperty(canvas(), 'getContext', { value: () => ({ drawImage }) });
    canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
    return true;
  }, () => live);
  result.refresh();
  expect(drawImage).toHaveBeenCalledWith(canvas(), 0, 0, 1, 1, 0, 0, 1, 1);
  expect(requestFrame).toHaveBeenCalledOnce();
  live = false;
  result.refresh();
  live = true;
  video.readyState = 'ended';
  result.refresh();
  video.readyState = 'live';
  result.stop();
  result.refresh();
  expect(requestFrame).toHaveBeenCalledOnce();
});

it('resolves once the preload draws the first frame', async () => {
  stubCanvasCapture();
  const start = vi.fn(async () => {
    queueMicrotask(() => canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME)));
    return true;
  });
  const result = await gpuCaptureStream(start, () => true);
  expect(start).toHaveBeenCalledTimes(1);
  expect(canvas()).not.toBeNull();
  result.stop();
  expect(track.stop).toHaveBeenCalled();
  expect(canvas()).toBeNull();
});

it('stops only its own video after the shared stream changes tracks', async () => {
  const audio = { stop: vi.fn() };
  const next = { stop: vi.fn() };
  const tracks = [track];
  Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
    configurable: true,
    value: () => ({ getTracks: () => [...tracks], getVideoTracks: () => [tracks[0]] }),
  });
  const source = await gpuCaptureStream(async () => {
    canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
    return true;
  }, () => true);
  tracks.splice(0, 1, next, audio);
  source.stop();
  source.stop();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(audio.stop).not.toHaveBeenCalled();
  expect(next.stop).not.toHaveBeenCalled();
});

it('replaces a stale canvas from an earlier session', async () => {
  stubCanvasCapture();
  const stale = document.createElement('canvas');
  stale.id = DESKTOP_GPU_CAPTURE_CANVAS;
  document.body.appendChild(stale);
  const result = await gpuCaptureStream(
    async () => {
      queueMicrotask(() => canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME)));
      return true;
    },
    () => true,
  );
  expect(stale.isConnected).toBe(false);
  expect(document.querySelectorAll(`#${DESKTOP_GPU_CAPTURE_CANVAS}`)).toHaveLength(1);
  result.stop();
});

it('rejects and cleans up when main refuses or no frame arrives', async () => {
  stubCanvasCapture();
  await expect(
    gpuCaptureStream(
      async () => false,
      () => true,
    ),
  ).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
  expect(canvas()).toBeNull();
  vi.useFakeTimers();
  const waiting = gpuCaptureStream(
    async () => true,
    () => true,
    50,
  );
  const outcome = expect(waiting).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
  await vi.advanceTimersByTimeAsync(60);
  await outcome;
  expect(canvas()).toBeNull();
  expect(track.stop).toHaveBeenCalled();
});

it('rejects a stream whose session ended while starting', async () => {
  stubCanvasCapture();
  await expect(
    gpuCaptureStream(
      async () => {
        canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
        return true;
      },
      () => false,
    ),
  ).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
  expect(canvas()).toBeNull();
});

it('bounds native startup even if the first frame arrives before the IPC reply', async () => {
  vi.useFakeTimers();
  stubCanvasCapture();
  const result = gpuCaptureStream(() => {
    canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
    return new Promise<boolean>(() => {});
  }, () => true, 50);
  const outcome = expect(result).rejects.toThrow('DESKTOP_VIDEO_TIMEOUT');
  await vi.advanceTimersByTimeAsync(51);
  await outcome;
  expect(canvas()).toBeNull();
  expect(track.stop).toHaveBeenCalledOnce();
});

async function startStream() {
  stubCanvasCapture();
  return gpuCaptureStream(
    async () => {
      queueMicrotask(() => canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME)));
      return true;
    },
    () => true,
  );
}

it('waits for a fresh GPU frame across hold and resume during in-place display swap', async () => {
  const stream = await startStream();
  stream.hold();
  let resolved = false;
  const resuming = stream.resume(500).then((ok) => {
    resolved = true;
    return ok;
  });
  await Promise.resolve();
  expect(resolved).toBe(false);
  canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
  await expect(resuming).resolves.toBe(true);
  stream.stop();
});

it('accepts a frame drawn before resume only for the hold it belongs to', async () => {
  vi.useFakeTimers();
  const stream = await startStream();
  stream.hold();
  canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
  await expect(stream.resume()).resolves.toBe(true);
  stream.hold();
  const missing = stream.resume();
  vi.advanceTimersByTime(500);
  canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
  await expect(missing).resolves.toBe(false);
  await expect(stream.resume()).resolves.toBe(false);
  stream.stop();
});

it('cancels obsolete GPU waits without consuming the next display frame', async () => {
  vi.useFakeTimers();
  const stream = await startStream();
  stream.hold();
  const first = stream.resume();
  stream.hold();
  const second = stream.resume();
  await expect(first).resolves.toBe(false);
  const latest = stream.resume();
  canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
  await expect(second).resolves.toBe(false);
  await expect(latest).resolves.toBe(true);
  stream.hold();
  const stopped = stream.resume();
  stream.stop();
  await expect(stopped).resolves.toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('reports a failed display swap when only the previous GPU frame is available', async () => {
  vi.useFakeTimers();
  stubCanvasCapture();
  const stream = await gpuCaptureStream(async () => {
    canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
    return true;
  }, () => true);
  stream.hold();
  const stalled = stream.resume(120);
  await vi.advanceTimersByTimeAsync(120);
  await expect(stalled).resolves.toBe(false);

  stream.hold();
  canvas()!.dispatchEvent(new Event(DESKTOP_GPU_CAPTURE_FRAME));
  await expect(stream.resume(120)).resolves.toBe(true);
  stream.stop();
});
