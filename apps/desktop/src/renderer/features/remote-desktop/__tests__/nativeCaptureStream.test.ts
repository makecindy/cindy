// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeCaptureStream } from '../nativeCaptureStream';
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function setup() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const track = {
    readyState: 'live',
    stop: vi.fn(() => {
      track.readyState = 'ended';
    }),
  };
  const drawImage = vi.fn();
  const bitmap = { width: 1600, height: 1000, close: vi.fn() };
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage, clearRect: vi.fn() }),
    captureStream: vi.fn(() => ({ getTracks: () => [track], getVideoTracks: () => [track] })),
  };
  vi.spyOn(document, 'createElement').mockImplementation(
    (() => canvas) as unknown as typeof document.createElement,
  );
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => bitmap),
  );
  return { track, drawImage, bitmap, canvas };
}
function stubBase64Support(native: boolean) {
  const decode = globalThis.atob.bind(globalThis);
  const fromBase64 = (input: string) => {
    try {
      return Uint8Array.from(decode(input), (ch) => ch.charCodeAt(0));
    } catch {
      throw new SyntaxError('Invalid base64');
    }
  };
  class RuntimeBytes extends Uint8Array {}
  Object.defineProperty(RuntimeBytes, 'fromBase64', { value: native ? fromBase64 : undefined });
  vi.stubGlobal('Uint8Array', RuntimeBytes);
}
// Unit: the capture stream must deliver JPEG bytes above 0x7f unchanged on
// both runtimes. The scheduling tests use ASCII frames and ignore Blob contents.
it.each([true, false])('preserves JPEG bytes with native base64 support = %s', async (native) => {
  setup();
  const encoded = '/9j/2Q==';
  const expected = [255, 216, 255, 217];
  stubBase64Support(native);
  vi.stubGlobal('Blob', NodeBlob);
  const legacy = vi.spyOn(globalThis, 'atob');
  const owner = await nativeCaptureStream(
    async () => encoded,
    () => true,
    vi.fn(),
  );
  owner.stop();
  expect(legacy).toHaveBeenCalledTimes(native ? 0 : 1);
  const [blob] = vi.mocked(createImageBitmap).mock.calls[0];
  expect([...new Uint8Array(await (blob as Blob).arrayBuffer())]).toEqual(expected);
});
it('preserves the base64 error on startup and releases the stream after a corrupt later frame', async () => {
  const h = setup();
  stubBase64Support(true);
  const failed = vi.fn();
  const alive = () => true;
  await expect(nativeCaptureStream(async () => '!', alive, failed)).rejects.toMatchObject({
    name: 'InvalidCharacterError',
  });
  expect(h.canvas.captureStream).not.toHaveBeenCalled();
  const read = vi.fn().mockResolvedValueOnce('anBlZw==').mockResolvedValue('!');
  await nativeCaptureStream(read, alive, failed);
  await vi.advanceTimersByTimeAsync(67);
  expect(h.bitmap.close).toHaveBeenCalledOnce();
  expect(h.track.stop).toHaveBeenCalledOnce();
  expect(failed).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
it('subtracts capture/decode time from the interval without overlapping reads', async () => {
  const h = setup();
  const times: number[] = [];
  let active = 0,
    maximum = 0;
  const read = async () => {
    times.push(performance.now());
    maximum = Math.max(maximum, ++active);
    await new Promise((resolve) => setTimeout(resolve, 20));
    active--;
    return 'anBlZw==';
  };
  const pending = nativeCaptureStream(read, () => true, vi.fn(), undefined, 30);
  await vi.advanceTimersByTimeAsync(20);
  const owner = await pending;
  await vi.advanceTimersByTimeAsync(160);
  owner.stop();
  expect(maximum).toBe(1);
  expect(times.length).toBeGreaterThanOrEqual(5);
  expect(times[2] - times[1]).toBeLessThanOrEqual(34);
  expect(h.canvas.captureStream).toHaveBeenCalledWith(30);
  expect(h.track.stop).toHaveBeenCalled();
});
it('drops an in-flight decoded image after stop', async () => {
  const h = setup();
  const owner = await nativeCaptureStream(
    async () => 'anBlZw==',
    () => true,
    vi.fn(),
  );
  let finish!: (value: ImageBitmap) => void;
  vi.mocked(createImageBitmap).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(67);
  owner.stop();
  finish(h.bitmap);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.drawImage).toHaveBeenCalledOnce();
  expect(h.bitmap.close).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
it('clears the independent cursor when falling back to frames with a baked pointer', async () => {
  setup();
  const pointer = { visible: false };
  const read = vi
    .fn()
    .mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: pointer })
    .mockResolvedValue('anBlZw==');
  const cursor = vi.fn();
  const owner = await nativeCaptureStream(read, () => true, vi.fn(), cursor);
  expect(cursor).toHaveBeenLastCalledWith(pointer);
  await vi.advanceTimersByTimeAsync(67);
  expect(cursor).toHaveBeenLastCalledWith(null);
  owner.stop();
});
// Unit: a window-only or legacy frame has no usable dirty region. A caret and
// a scroll must select different encoder policies without reading the video canvas.
it('distinguishes caret and scrolling in JPEGs without native dirty regions', async () => {
  setup();
  let pixels = new Uint8ClampedArray(200 * 125 * 4);
  const copyTo = vi.fn(async (target: Uint8ClampedArray) => target.set(pixels));
  vi.stubGlobal(
    'ImageDecoder',
    class {
      async decode() {
        return { image: { codedWidth: 200, codedHeight: 125, copyTo, close() {} } };
      }
      close() {}
    },
  );
  const onMotion = vi.fn();
  const owner = await nativeCaptureStream(
    async () => 'anBlZw==',
    () => true,
    vi.fn(),
    undefined,
    30,
    onMotion,
  );
  await vi.advanceTimersByTimeAsync(900);
  expect(onMotion).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(300);
  expect(onMotion).toHaveBeenLastCalledWith(false);
  // A single pixel (caret, pulsing button) is not motion.
  pixels = pixels.slice();
  pixels.set([255, 255, 255, 255], 400);
  await vi.advanceTimersByTimeAsync(200);
  expect(onMotion).toHaveBeenCalledTimes(1);
  pixels = new Uint8ClampedArray(pixels.length).fill(200);
  // Pixels are sampled at most every 150 ms, not on every frame.
  await vi.advanceTimersByTimeAsync(200);
  expect(onMotion).toHaveBeenLastCalledWith(true);
  expect(copyTo.mock.calls.length).toBeLessThan(15);
  owner.stop();
});

// Unit: a still screen used to be decoded and drawn 30 times a second, and every
// frame read pixels back synchronously for motion. Unchanged frames now skip
// decode and drawing, the capture's changed share replaces pixel reads, and a
// cleared canvas asks for its picture again.
// Minimum input: one picture, then "unchanged" replies, a change share, a clear.
it('skips unchanged pictures, uses the reported change share and re-requests a cleared picture', async () => {
  const h = setup();
  const getImageData = vi.fn();
  h.canvas.getContext = () =>
    ({ drawImage: h.drawImage, clearRect: vi.fn(), getImageData }) as never;
  const pointer = { visible: true } as never;
  let next: unknown = { jpeg: 'anBlZw==', cursor: null, change: 1 };
  const read = vi.fn(async (_keyframe: boolean) => next as never);
  const cursor = vi.fn();
  const onMotion = vi.fn();
  const owner = await nativeCaptureStream(read, () => true, vi.fn(), cursor, 30, onMotion);
  expect(read).toHaveBeenLastCalledWith(true);
  expect(createImageBitmap).toHaveBeenCalledTimes(1);
  next = { unchanged: true, cursor: pointer };
  await vi.advanceTimersByTimeAsync(1200);
  expect(read).toHaveBeenLastCalledWith(false);
  expect(createImageBitmap).toHaveBeenCalledTimes(1);
  expect(cursor).toHaveBeenLastCalledWith(pointer);
  // Still after a quiet second, without reading a single pixel back.
  expect(onMotion).toHaveBeenLastCalledWith(false);
  expect(getImageData).not.toHaveBeenCalled();
  // A caret-sized change is not motion; a large one is.
  next = { jpeg: 'anBlZw==', cursor: null, change: 0.001 };
  await vi.advanceTimersByTimeAsync(34);
  expect(onMotion).toHaveBeenCalledTimes(1);
  next = { jpeg: 'anBlZw==', cursor: null, change: 0.3 };
  await vi.advanceTimersByTimeAsync(34);
  expect(onMotion).toHaveBeenLastCalledWith(true);
  expect(getImageData).not.toHaveBeenCalled();
  // After clearing, "unchanged" is not a picture: the next read asks for one.
  next = { unchanged: true, cursor: null };
  owner.clear();
  const drawn = h.drawImage.mock.calls.length;
  await vi.advanceTimersByTimeAsync(34);
  expect(read).toHaveBeenLastCalledWith(true);
  expect(h.drawImage).toHaveBeenCalledTimes(drawn);
  owner.stop();
});

// Unit: a still desktop used to repaint at 30 fps. Chromium needs a fresh
// canvas frame on first connection and PLI, even when the picture is still.
it('only repaints a still canvas on transport feedback and requires a real first picture', async () => {
  const h = setup();
  const same = { unchanged: true, cursor: null } as const;
  await expect(
    nativeCaptureStream(
      async () => same,
      () => true,
      vi.fn(),
    ),
  ).rejects.toThrow('DESKTOP_VIDEO_UNAVAILABLE');
  const stream = await nativeCaptureStream(
    async (keyframe) => (keyframe ? 'anBlZw==' : same),
    () => true,
    vi.fn(),
    undefined,
    30,
  );
  await vi.advanceTimersByTimeAsync(8000);
  expect(h.drawImage).toHaveBeenCalledTimes(1);
  stream.refresh();
  expect(h.drawImage).toHaveBeenCalledTimes(2);
  stream.setPaused(true);
  stream.refresh();
  expect(h.drawImage).toHaveBeenCalledTimes(2);
  expect(createImageBitmap).toHaveBeenCalledTimes(1);
  stream.stop();
});

// Unit: a hidden viewer only paused the encoder while capture kept pulling 30
// frames a second. Pausing stops reads without ending the stream (even past the
// five-second no-frame limit) and unpausing asks for a full picture.
it('stops reading while paused and asks for a full picture when unpaused', async () => {
  const h = setup();
  const read = vi.fn(async (_keyframe: boolean) => 'anBlZw==');
  const failed = vi.fn();
  const owner = await nativeCaptureStream(read, () => true, failed, undefined, 30);
  await vi.advanceTimersByTimeAsync(100);
  owner.setPaused(true);
  const reads = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(8000);
  expect(read).toHaveBeenCalledTimes(reads);
  expect(failed).not.toHaveBeenCalled();
  expect(h.track.stop).not.toHaveBeenCalled();
  owner.setPaused(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenLastCalledWith(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(read.mock.calls.length).toBeGreaterThan(reads + 2);
  expect(failed).not.toHaveBeenCalled();
  owner.stop();
});
it('resumes after a display swap by dropping the old frame but keeping the stream and picture', async () => {
  const h = setup();
  const clearRect = vi.fn();
  h.canvas.getContext = () => ({ drawImage: h.drawImage, clearRect });
  const owner = await nativeCaptureStream(
    async () => 'anBlZw==',
    () => true,
    vi.fn(),
  );
  let finish!: (value: ImageBitmap) => void;
  vi.mocked(createImageBitmap).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await vi.advanceTimersByTimeAsync(67);
  expect(owner.resume()).toBe(true);
  finish(h.bitmap);
  await vi.advanceTimersByTimeAsync(0);
  // Only the initial frame was drawn; the stale one is dropped, not cleared.
  expect(h.drawImage).toHaveBeenCalledOnce();
  expect(clearRect).not.toHaveBeenCalled();
  expect(h.track.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(67);
  expect(h.drawImage).toHaveBeenCalledTimes(2);
  owner.stop();
});
it('keeps a held stream through a display change slower than the no-frame limit', async () => {
  const h = setup();
  let frames = true;
  const failed = vi.fn();
  const owner = await nativeCaptureStream(
    async () => (frames ? 'anBlZw==' : null),
    () => true,
    failed,
  );
  owner.hold();
  frames = false;
  // Creating a virtual display can take up to 8 seconds.
  await vi.advanceTimersByTimeAsync(8000);
  expect(failed).not.toHaveBeenCalled();
  expect(h.track.stop).not.toHaveBeenCalled();
  expect(owner.resume()).toBe(true);
  frames = true;
  await vi.advanceTimersByTimeAsync(67);
  expect(h.drawImage).toHaveBeenCalledTimes(2);
  owner.stop();
});
it('still ends an unheld stream after five seconds without frames and refuses to resume', async () => {
  const h = setup();
  let frames = true;
  const failed = vi.fn();
  const owner = await nativeCaptureStream(
    async () => (frames ? 'anBlZw==' : null),
    () => true,
    failed,
  );
  frames = false;
  await vi.advanceTimersByTimeAsync(5200);
  expect(failed).toHaveBeenCalledOnce();
  expect(h.track.stop).toHaveBeenCalled();
  expect(owner.resume()).toBe(false);
});
