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
