import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ sharedTexture: {} }));
vi.mock('../windowsHost', () => ({ openWindowsGpuCapture: vi.fn() }));

import { GPU_CAPTURE_FLAG, WindowsGpuCapture, gpuCaptureEnabled } from '../gpuCapture';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const frame = (slot: number) => ({
  slot,
  handle: 100 + slot,
  width: 1920,
  height: 1080,
  presentUs: slot,
});
function session(frames: Array<ReturnType<typeof frame> | Error | null>) {
  const queue = [...frames];
  return {
    next: vi.fn(async () => {
      const item = queue.shift();
      if (item instanceof Error) throw item;
      if (item === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
      return item ?? null;
    }),
    release: vi.fn(),
    close: vi.fn(),
  };
}
const target = (destroyed = false) => ({ isDestroyed: () => destroyed }) as any;

it('defaults to Windows GPU capture unless explicitly disabled', () => {
  const platform = vi.spyOn(process, 'platform', 'get');
  platform.mockReturnValue('win32');
  expect(gpuCaptureEnabled({ [GPU_CAPTURE_FLAG]: '1' })).toBe(true);
  expect(gpuCaptureEnabled({})).toBe(true);
  expect(gpuCaptureEnabled({ [GPU_CAPTURE_FLAG]: '0' })).toBe(false);
  expect(gpuCaptureEnabled({ XDT_DISABLE_HARDWARE_ACCELERATION: '1' })).toBe(false);
  platform.mockReturnValue('darwin');
  expect(gpuCaptureEnabled({ [GPU_CAPTURE_FLAG]: '1' })).toBe(false);
});

it('delivers frames and returns each slot once every reference is released', async () => {
  const native = session([frame(0), frame(1)]);
  const releases: Array<() => void> = [];
  const deliver = vi.fn(async (_target: unknown, _frame: unknown, released: () => void) => {
    releases.push(released);
  });
  const capture = new WindowsGpuCapture({ open: async () => native, deliver });
  await capture.start(target(), { x: 10, y: 20 }, 2560, vi.fn());
  await vi.advanceTimersByTimeAsync(5);
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(native.release).not.toHaveBeenCalled();
  releases[1]!();
  releases[1]!();
  expect(native.release).toHaveBeenCalledTimes(1);
  expect(native.release).toHaveBeenCalledWith(1);
  capture.stop();
  expect(native.close).toHaveBeenCalledTimes(1);
  expect(capture.active).toBe(false);
});

it('opens the display under the given physical point with the profile edge', async () => {
  const open = vi.fn(async () => session([]));
  const capture = new WindowsGpuCapture({ open, deliver: vi.fn() });
  await capture.start(target(), { x: 1920, y: 1080 }, 1920, vi.fn());
  expect(open).toHaveBeenCalledWith({ x: 1920, y: 1080, maxEdge: 1920 });
  capture.stop();
});

it('stops and reports a native failure so the host can fall back', async () => {
  const native = session([frame(0), new Error('DESKTOP_GPU_CAPTURE_UNAVAILABLE:acquire')]);
  const failed = vi.fn();
  const capture = new WindowsGpuCapture({
    open: async () => native,
    deliver: vi.fn(async () => {}),
  });
  await capture.start(target(), { x: 0, y: 0 }, 0, failed);
  await vi.advanceTimersByTimeAsync(5);
  expect(failed).toHaveBeenCalledTimes(1);
  expect(native.close).toHaveBeenCalledTimes(1);
  expect(capture.active).toBe(false);
});

it('releases the slot when delivery fails', async () => {
  const native = session([frame(2)]);
  const failed = vi.fn();
  const capture = new WindowsGpuCapture({
    open: async () => native,
    deliver: vi.fn(async () => {
      throw new Error('transfer shared texture timed out');
    }),
  });
  await capture.start(target(), { x: 0, y: 0 }, 0, failed);
  await vi.advanceTimersByTimeAsync(5);
  expect(native.release).toHaveBeenCalledWith(2);
  expect(failed).toHaveBeenCalledTimes(1);
});

it('does not report a failure after an intentional stop', async () => {
  const native = session([]);
  const failed = vi.fn();
  const capture = new WindowsGpuCapture({ open: async () => native, deliver: vi.fn() });
  await capture.start(target(), { x: 0, y: 0 }, 0, failed);
  capture.stop();
  await vi.advanceTimersByTimeAsync(5);
  expect(failed).not.toHaveBeenCalled();
});

it('stops when the capture window is gone', async () => {
  const native = session([]);
  const failed = vi.fn();
  const capture = new WindowsGpuCapture({ open: async () => native, deliver: vi.fn() });
  await capture.start(target(true), { x: 0, y: 0 }, 0, failed);
  await vi.advanceTimersByTimeAsync(5);
  expect(failed).toHaveBeenCalledTimes(1);
  expect(native.close).toHaveBeenCalledTimes(1);
});

it('closes a session opened after stop without reviving the capture loop', async () => {
  const native = session([]);
  const capture = new WindowsGpuCapture({ open: async () => native, deliver: vi.fn() });
  const opening = capture.start(target(), { x: 0, y: 0 }, 0, vi.fn());
  capture.stop();
  await expect(opening).rejects.toThrow('DESKTOP_VIDEO_STOPPED');
  expect(native.close).toHaveBeenCalledOnce();
  expect(native.next).not.toHaveBeenCalled();
  expect(capture.active).toBe(false);
});

it('pauses polling and frame delivery while viewer is hidden and resumes cleanly', async () => {
  let slotSeq = 0;
  const native = {
    next: vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return frame(slotSeq++);
    }),
    release: vi.fn(),
    close: vi.fn(),
  };
  const deliver = vi.fn(async (_target: unknown, _frame: unknown, released: () => void) => {
    released();
  });
  const capture = new WindowsGpuCapture({ open: async () => native, deliver });
  await capture.start(target(), { x: 0, y: 0 }, 1920, vi.fn());
  await vi.advanceTimersByTimeAsync(12);
  expect(deliver).toHaveBeenCalledTimes(2);

  capture.setPaused(true);
  const callsWhenPaused = native.next.mock.calls.length;
  const deliveredWhenPaused = deliver.mock.calls.length;
  await vi.advanceTimersByTimeAsync(100);
  expect(native.next.mock.calls.length).toBe(callsWhenPaused);
  expect(deliver.mock.calls.length).toBe(deliveredWhenPaused);
  expect(capture.active).toBe(true);

  capture.setPaused(false);
  await vi.advanceTimersByTimeAsync(12);
  expect(deliver.mock.calls.length).toBeGreaterThan(deliveredWhenPaused);

  capture.stop();
  expect(native.close).toHaveBeenCalledOnce();
});

it('delivers an in-flight static-desktop frame on resume and delivers one first frame before pausing on restart', async () => {
  let resolveInFlight!: (value: ReturnType<typeof frame> | null) => void;
  const firstSession = {
    next: vi.fn()
      .mockResolvedValueOnce(frame(1))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInFlight = resolve; }))
      .mockImplementation(() => new Promise<null>(() => {})),
    release: vi.fn(),
    close: vi.fn(),
  };
  const secondSession = {
    next: vi.fn()
      .mockResolvedValueOnce(frame(9))
      .mockResolvedValueOnce(frame(10))
      .mockImplementation(() => new Promise<null>(() => {})),
    release: vi.fn(),
    close: vi.fn(),
  };
  let openCalls = 0;
  const delivered: number[] = [];
  const deliver = vi.fn(async (_target: unknown, deliveredFrame: { slot: number }, released: () => void) => {
    delivered.push(deliveredFrame.slot);
    released();
  });
  const capture = new WindowsGpuCapture({
    open: async () => (++openCalls === 1 ? firstSession : secondSession),
    deliver,
  });

  await capture.start(target(), { x: 0, y: 0 }, 1920, vi.fn());
  await vi.waitFor(() => expect(firstSession.next).toHaveBeenCalledTimes(2));
  expect(delivered).toEqual([1]);

  capture.setPaused(true);
  resolveInFlight(frame(42));
  await Promise.resolve();
  await Promise.resolve();
  expect(delivered).toEqual([1]);
  expect(firstSession.release).toHaveBeenCalledTimes(1);

  capture.setPaused(false);
  await vi.waitFor(() => expect(delivered).toEqual([1, 42]));
  expect(firstSession.release).toHaveBeenCalledWith(42);

  capture.setPaused(true);
  await capture.start(target(), { x: 0, y: 0 }, 1920, vi.fn());
  await vi.waitFor(() => expect(delivered).toEqual([1, 42, 9]));
  await Promise.resolve();
  expect(secondSession.next).toHaveBeenCalledTimes(1);
  expect(firstSession.close).toHaveBeenCalledOnce();

  capture.setPaused(false);
  await vi.waitFor(() => expect(delivered).toEqual([1, 42, 9, 10]));
  expect(secondSession.next).toHaveBeenCalledTimes(3);

  capture.stop();
  expect(secondSession.close).toHaveBeenCalledOnce();
});
