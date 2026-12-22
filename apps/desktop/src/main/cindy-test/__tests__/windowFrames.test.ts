import { afterEach, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createWindowSampler } from '../windowFrames.js';

type Done = (error: unknown, painted: number) => void;

function fixture() {
  const controller = new AbortController();
  const current = vi.fn(() => true);
  const rect = vi.fn((_handle: number, bytes: Buffer) => {
    bytes.writeInt32LE(32, 8);
    bytes.writeInt32LE(24, 12);
    return 1;
  });
  const api = {
    thread: vi.fn((_handle: number, owner: Buffer) => {
      owner.writeUInt32LE(10);
      return 20;
    }),
    ancestor: vi.fn(() => 30),
    visible: vi.fn(() => 1),
    enabled: vi.fn(() => 1),
    iconic: vi.fn(() => 0),
    rect,
    bounds: vi.fn(() => -1),
    windowDC: vi.fn(() => 1),
    memoryDC: vi.fn(() => 2),
    bitmap: vi.fn(() => 3),
    select: vi.fn(() => 4),
    clear: vi.fn(() => 1),
    print: {
      async: vi.fn((_handle: number, _dc: number, _flags: number, done: Done) => done(null, 1)),
    },
    pixels: vi.fn((_dc, _bitmap, _start, height, bytes: Buffer) => {
      for (let index = 0; index < bytes.length; index += 4) {
        bytes[index + 2] = index % 128 < 64 ? 255 : 64;
      }
      return height;
    }),
    release: vi.fn(),
    deleteBitmap: vi.fn(),
    deleteDC: vi.fn(),
  };
  const load = vi.fn(() => api) as unknown as Parameters<typeof createWindowSampler>[3];
  const sample = createWindowSampler('30-10-20', controller.signal, current, load);
  return { sample, api, current, controller, load };
}

afterEach(() => vi.useRealTimers());

it('reads only the bound full window and scales its BGRX pixels to the CUA PNG dimensions', async () => {
  const { sample, api } = fixture();
  const image = await sample(16, 12);
  expect(api.print.async).toHaveBeenCalledWith(30, 2, 2, expect.any(Function));
  expect(api.windowDC).toHaveBeenCalledWith(30);
  expect(image).toBeInstanceOf(Buffer);
  expect(await sharp(image).metadata()).toMatchObject({ format: 'png', width: 16, height: 12 });
  const data = await sharp(image).raw().toBuffer();
  expect([...data.subarray(0, 3)]).toEqual([255, 0, 0]);
  expect(api.select).toHaveBeenLastCalledWith(2, 4);
  expect(api.deleteBitmap).toHaveBeenCalledWith(3);
  expect(api.deleteDC).toHaveBeenCalledWith(2);
  expect(api.release).toHaveBeenCalledWith(30, 1);
});

it('only crops an exact DWM frame within the source window', async () => {
  const { sample, api } = fixture();
  api.bounds.mockImplementation((_hwnd?: number, _style?: number, bytes?: Buffer) => {
    bytes!.writeInt32LE(4, 0);
    bytes!.writeInt32LE(28, 8);
    return 0;
  });
  const image = await sample(24, 24);
  expect(image).toBeInstanceOf(Buffer);
  expect(await sharp(image).metadata()).toMatchObject({ width: 24, height: 24 });
  expect(await sample(20, 7)).toBeUndefined();
  expect(api.windowDC).toHaveBeenCalledTimes(1);
});

it('refuses invalid identities and missing native bindings without capturing any pixels', async () => {
  const { api, current, controller, load } = fixture();
  for (const value of ['0-1-1', '30-10-20x', '30-11-20', '30-10-24', '32-10-20']) {
    expect(
      await createWindowSampler(value, controller.signal, current, load)(16, 12),
    ).toBeUndefined();
  }
  const unavailable = createWindowSampler('30-10-20', controller.signal, current, () => {
    throw new Error('unavailable');
  });
  expect(await unavailable(16, 12)).toBeUndefined();
  expect(api.windowDC).not.toHaveBeenCalled();
});

it.each(['aborted', 'stale', 'reused', 'minimized', 'resized', 'failed', 'blank'])(
  'discards a %s frame and releases native resources',
  async (reason) => {
    const { sample, api, controller, current } = fixture();
    api.print.async.mockImplementation((_handle, _dc, _flags, done) => {
      if (reason === 'aborted') controller.abort();
      if (reason === 'stale') current.mockReturnValue(false);
      if (reason === 'reused') api.thread.mockReturnValue(99);
      if (reason === 'minimized') api.iconic.mockReturnValue(1);
      if (reason === 'resized') api.rect.mockReturnValue(0);
      if (reason === 'blank') api.pixels.mockReturnValue(24);
      done(null, reason === 'failed' ? 0 : 1);
    });
    expect(await sample(32, 24)).toBeUndefined();
    expect(api.deleteBitmap).toHaveBeenCalledTimes(1);
    expect(api.deleteDC).toHaveBeenCalledTimes(1);
    expect(api.release).toHaveBeenCalledTimes(1);
  },
);

it('times out a stalled window and does not queue prints or free a DC still being painted', async () => {
  vi.useFakeTimers();
  const { sample, api } = fixture();
  let finish!: Done;
  api.print.async.mockImplementation((_handle, _dc, _flags, done) => {
    finish = done;
  });
  const task = sample(32, 24);
  await vi.advanceTimersByTimeAsync(501);
  expect(await task).toBeUndefined();
  expect(await sample(32, 24)).toBeUndefined();
  expect(api.print.async).toHaveBeenCalledTimes(1);
  expect(api.deleteDC).not.toHaveBeenCalled();
  finish(null, 0);
  await vi.advanceTimersByTimeAsync(1);
  expect(api.release).toHaveBeenCalledTimes(1);
});
