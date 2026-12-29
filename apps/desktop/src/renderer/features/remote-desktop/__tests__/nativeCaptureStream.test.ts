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
    requestFrame: vi.fn(),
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
it.each([true, false])('draws Mac textures on the outgoing track or recovers with a fresh JPEG (GPU %s)', async (works) => {
  const { canvas, bitmap, track } = setup();
  const remove = vi.fn();
  Object.assign(canvas, { remove });
  vi.spyOn(document.body, 'appendChild').mockImplementation((node) => node);
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const read = vi.fn()
    .mockResolvedValueOnce({ textureId: 'surface', width: 1665, height: 2560, pacedFps: 60, cursor: null })
    .mockResolvedValueOnce({ jpegBytes: new Uint8Array([1, 2]), cursor: null })
    .mockResolvedValue(null);
  const draw = vi.fn(() => works);
  const owner = await nativeCaptureStream(read, () => true, vi.fn(), undefined, 60, undefined, undefined, draw);
  expect(draw).toHaveBeenCalledWith('surface', expect.stringMatching(/^cindy-mac-texture-/));
  expect(owner.recentMacTexture).toBe(works);
  expect(read.mock.calls).toEqual(works ? [[true]] : [[true], [true]]);
  expect(createImageBitmap).toHaveBeenCalledTimes(works ? 0 : 1);
  expect(canvas.width).toBe(works ? 1666 : bitmap.width);
  expect(track.requestFrame).toHaveBeenCalledOnce();
  owner.stop();
  expect(remove).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
});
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
it('draws native binary JPEGs without converting to text and still updates the cursor', async () => {
  const { drawImage, bitmap } = setup();
  vi.stubGlobal('Blob', NodeBlob);
  const legacy = vi.spyOn(globalThis, 'atob');
  const cursor = vi.fn();
  const jpegBytes = new Uint8Array([255, 216, 10, 0, 191, 255, 217]);
  const read = vi.fn().mockResolvedValueOnce({ jpegBytes, cursor: null, change: 0.1 })
    .mockResolvedValue({ unchanged: true, cursor: null });
  const owner = await nativeCaptureStream(read, () => true, vi.fn(), cursor, 60);
  await vi.advanceTimersByTimeAsync(20);
  owner.stop();
  expect(legacy).not.toHaveBeenCalled();
  const [blob] = vi.mocked(createImageBitmap).mock.calls[0];
  expect(new Uint8Array(await (blob as Blob).arrayBuffer())).toEqual(jpegBytes);
  expect(drawImage).toHaveBeenCalledTimes(1);
  expect(bitmap.close).toHaveBeenCalledOnce();
  expect(cursor).toHaveBeenCalledTimes(2);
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
  expect(h.canvas.captureStream).toHaveBeenCalledWith(0);
  expect(h.track.requestFrame).toHaveBeenCalledTimes(times.length);
  expect(h.track.stop).toHaveBeenCalled();
});
it.each([60, 30, undefined])('only rearms matching Mac frame timers early (source %s)', async (pacedFps) => {
  setup();
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  const jpegBytes = new Uint8Array([255, 216, 255, 217]);
  const read = vi.fn()
    .mockResolvedValueOnce({ jpegBytes, cursor: null })
    .mockResolvedValueOnce({ jpegBytes, cursor: null, pacedFps })
    .mockResolvedValue({ unchanged: true, cursor: null });
  const owner = await nativeCaptureStream(read, () => true, vi.fn(), undefined, 60);
  await vi.advanceTimersByTimeAsync(20);
  expect(read).toHaveBeenCalledTimes(pacedFps === 60 ? 3 : 2);
  await vi.advanceTimersByTimeAsync(10);
  expect(read).toHaveBeenCalledTimes(pacedFps === 60 ? 3 : 2);
  owner.stop();
  expect(vi.getTimerCount()).toBe(0);
});
it.each(['resolve', 'reject'])('leaves replacement tracks live when a stopped read settles (%s)', async (end) => {
  const h = setup();
  const failed = vi.fn();
  const tracks = [h.track];
  const audio = { ...h.track, stop: vi.fn() };
  const next = { ...h.track, stop: vi.fn() };
  h.canvas.captureStream.mockReturnValue({ getTracks: () => [...tracks], getVideoTracks: () => [h.track] });
  let finish!: () => void;
  const read = vi.fn().mockResolvedValueOnce('anBlZw==').mockImplementationOnce(
    () => new Promise((resolve, reject) => {
      finish = () => end === 'resolve' ? resolve('anBlZw==') : reject(new Error('retired'));
    }),
  );
  const owner = await nativeCaptureStream(read, () => true, failed);
  await vi.advanceTimersByTimeAsync(67);
  tracks.push(audio);
  owner.stop();
  tracks.splice(0, 1, next);
  finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.track.stop).toHaveBeenCalledOnce();
  expect(audio.stop).not.toHaveBeenCalled();
  expect(next.stop).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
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
  pixels = pixels.slice();
  pixels.set([255, 255, 255, 255], 400);
  await vi.advanceTimersByTimeAsync(200);
  expect(onMotion).toHaveBeenCalledTimes(1);
  pixels = new Uint8ClampedArray(pixels.length).fill(200);
  await vi.advanceTimersByTimeAsync(200);
  expect(onMotion).toHaveBeenLastCalledWith(true);
  expect(copyTo.mock.calls.length).toBeLessThan(15);
  owner.stop();
});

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
  expect(onMotion).toHaveBeenLastCalledWith(false);
  expect(getImageData).not.toHaveBeenCalled();
  next = { jpeg: 'anBlZw==', cursor: null, change: 0.001 };
  await vi.advanceTimersByTimeAsync(34);
  expect(onMotion).toHaveBeenCalledTimes(1);
  next = { jpeg: 'anBlZw==', cursor: null, change: 0.3 };
  await vi.advanceTimersByTimeAsync(34);
  expect(onMotion).toHaveBeenLastCalledWith(true);
  expect(getImageData).not.toHaveBeenCalled();
  next = { unchanged: true, cursor: null };
  owner.clear();
  const drawn = h.drawImage.mock.calls.length;
  await vi.advanceTimersByTimeAsync(34);
  expect(read).toHaveBeenLastCalledWith(true);
  expect(h.drawImage).toHaveBeenCalledTimes(drawn);
  owner.stop();
});

it.each([30, 60])('coalesces the last Mac GPU burst update at %i fps and stops after encoder progress', async (fps) => {
  const { canvas, track } = setup();
  Object.assign(canvas, { remove: vi.fn() });
  vi.spyOn(document.body, 'appendChild').mockImplementation((node) => node);
  vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '' });
  const encoded = vi.fn(async () => 4);
  const drawTexture = vi.fn(() => true);
  let remaining = 4;
  const stream = await nativeCaptureStream(
    async () => remaining-- > 0
      ? { textureId: String(remaining), width: 1920, height: 1080, pacedFps: fps, cursor: null }
      : { unchanged: true as const, cursor: null },
    () => true, vi.fn(), undefined, fps, undefined, encoded, drawTexture,
  );
  await vi.advanceTimersByTimeAsync(Math.round(1000 / fps) + 10);
  expect(drawTexture).toHaveBeenCalledTimes(4);
  expect(stream.recentMacTexture).toBe(true);
  expect(encoded).not.toHaveBeenCalled();
  expect(track.requestFrame).toHaveBeenCalledTimes(4);
  encoded.mockResolvedValueOnce(4).mockResolvedValue(5);
  await vi.advanceTimersByTimeAsync(500);
  expect(track.requestFrame).toHaveBeenCalledTimes(5);
  expect(encoded).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  expect(track.requestFrame).toHaveBeenCalledTimes(5);
  expect(stream.recentMacTexture).toBe(false);
  stream.stop();
});

it('skips stale Mac GPU refreshes during coalescing but still recovers the final texture', async () => {
  const { canvas, track } = setup();
  Object.assign(canvas, { remove: vi.fn() });
  vi.spyOn(document.body, 'appendChild').mockImplementation((node) => node);
  vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '' });
  const encoded = vi.fn(async () => 4);
  const texture = { width: 1920, height: 1080, pacedFps: 60, cursor: null };
  const quiet = { unchanged: true as const, cursor: null };
  const read = vi.fn()
    .mockResolvedValueOnce({ ...texture, textureId: 'first' })
    .mockResolvedValueOnce({ ...texture, textureId: 'second' })
    .mockResolvedValue({ ...quiet, coalescing: true });
  const stream = await nativeCaptureStream(
    read, () => true, vi.fn(), undefined, 60, undefined, encoded, () => true,
  );
  await vi.advanceTimersByTimeAsync(76);
  expect(track.requestFrame).toHaveBeenCalledTimes(2);
  expect(encoded).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({ ...texture, textureId: 'last' }).mockResolvedValue(quiet);
  encoded.mockResolvedValueOnce(4).mockResolvedValue(5);
  await vi.advanceTimersByTimeAsync(500);
  expect(track.requestFrame).toHaveBeenCalledTimes(4);
  expect(encoded).toHaveBeenCalledTimes(2);
  stream.stop();
});

async function isolatedPicture(fps: number, platform = 'MacIntel') {
  const h = setup();
  vi.stubGlobal('navigator', { platform, userAgent: '' });
  let changed = true;
  const encoded = vi.fn(async (): Promise<number | undefined> => 1);
  const stream = await nativeCaptureStream(
    async () => {
      if (!changed) return { unchanged: true, cursor: null } as const;
      changed = false;
      return 'anBlZw==';
    },
    () => true,
    vi.fn(),
    undefined,
    fps,
    undefined,
    encoded,
  );
  await vi.advanceTimersByTimeAsync(500);
  expect(h.track.requestFrame).toHaveBeenCalledOnce();
  expect(encoded).not.toHaveBeenCalled();
  const change = () => { changed = true; };
  return { ...h, stream, change, encoded };
}

it.each([30, 60])('recovers a lone Mac update at %i fps only while encoding stalls', async (fps) => {
  const { stream, change, encoded, track } = await isolatedPicture(fps);
  change();
  await vi.advanceTimersByTimeAsync(125);
  expect(encoded).toHaveBeenCalledWith(track);
  expect(track.requestFrame.mock.calls.length).toBeGreaterThan(2);
  encoded.mockResolvedValue(2);
  const requests = track.requestFrame.mock.calls.length;
  await vi.advanceTimersByTimeAsync(3000);
  expect(track.requestFrame).toHaveBeenCalledTimes(requests);
  expect(createImageBitmap).toHaveBeenCalledTimes(2);
  stream.stop();
});

it.each([30, 60])('checks an isolated Mac texture at %i fps while the next native read is blocked', async (fps) => {
  const { canvas, track } = setup();
  Object.assign(canvas, { remove: vi.fn() });
  vi.spyOn(document.body, 'appendChild').mockImplementation((node) => node);
  vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: '' });
  const texture = { width: 1920, height: 1080, pacedFps: fps, cursor: null };
  const quiet = { unchanged: true as const, cursor: null };
  const read = vi.fn().mockResolvedValueOnce({ ...texture, textureId: 'first' }).mockResolvedValue(quiet);
  const encoded = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(1).mockResolvedValue(2);
  const stream = await nativeCaptureStream(
    read, () => true, vi.fn(), undefined, fps, undefined, encoded, () => true,
  );
  await vi.advanceTimersByTimeAsync(500);
  let finish!: () => void;
  read.mockResolvedValueOnce({ ...texture, textureId: 'changed' })
    .mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(quiet);
    }));
  await vi.advanceTimersByTimeAsync(Math.ceil(1000 / fps) + 1);
  expect(finish).toBeDefined();
  expect(track.requestFrame).toHaveBeenCalledTimes(2);
  const reads = read.mock.calls.length;
  await vi.advanceTimersByTimeAsync(55);
  expect(track.requestFrame).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(300);
  expect(encoded).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenCalledTimes(reads);
  expect(track.requestFrame).toHaveBeenCalledTimes(3);
  finish();
  await vi.advanceTimersByTimeAsync(100);
  expect(encoded).toHaveBeenCalledTimes(3);
  stream.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([30, 60])('avoids repainting while WebRTC caches the pre-draw count at %i fps', async (fps) => {
  const { stream, change, encoded, track } = await isolatedPicture(fps);
  const sampledAt: number[] = [];
  encoded.mockImplementation(async () => {
    sampledAt.push(performance.now());
    return performance.now() - sampledAt[0] < 50 ? 7 : 8;
  });
  change();
  await vi.advanceTimersByTimeAsync(500);
  expect(track.requestFrame).toHaveBeenCalledTimes(2);
  expect(sampledAt).toHaveLength(2);
  expect(sampledAt[1] - sampledAt[0]).toBeLessThanOrEqual(60);
  stream.stop();
});

it('does not resend a Mac update that was encoded on its first attempt', async () => {
  const { stream, change, encoded, track } = await isolatedPicture(60);
  encoded.mockResolvedValueOnce(7).mockResolvedValue(8);
  change();
  await vi.advanceTimersByTimeAsync(1500);
  expect(encoded).toHaveBeenCalledTimes(2);
  expect(track.requestFrame).toHaveBeenCalledTimes(2);
  stream.stop();
});

it('bounds retries for a suppressed Mac update and leaves other platforms unchanged', async () => {
  const mac = await isolatedPicture(60);
  mac.change();
  await vi.advanceTimersByTimeAsync(3000);
  expect(mac.track.requestFrame).toHaveBeenCalledTimes(8);
  mac.stream.stop();
  const other = await isolatedPicture(60, 'Win32');
  other.change();
  await vi.advanceTimersByTimeAsync(3000);
  expect(other.encoded).not.toHaveBeenCalled();
  expect(other.track.requestFrame).toHaveBeenCalledTimes(2);
  other.stream.stop();
});

it.each(['hold', 'clear', 'pause', 'stop', 'replace'] as const)(
  'discards a pending Mac encoder check on %s',
  async (action) => {
    const { stream, change, encoded, track } = await isolatedPicture(60);
    let finish!: (frames: number) => void;
    encoded.mockResolvedValueOnce(1).mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    change();
    await vi.advanceTimersByTimeAsync(78);
    expect(encoded).toHaveBeenCalledTimes(2);
    if (action === 'pause') stream.setPaused(true);
    else if (action === 'replace') {
      encoded.mockResolvedValueOnce(1).mockResolvedValue(2);
      change();
      await vi.advanceTimersByTimeAsync(18);
      expect(track.requestFrame).toHaveBeenCalledTimes(3);
    } else stream[action]();
    const requests = track.requestFrame.mock.calls.length;
    finish(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(track.requestFrame).toHaveBeenCalledTimes(requests);
    stream.stop();
  },
);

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
it('reports changed encoder dimensions only after drawing a new display size', async () => {
  const h = setup();
  const resize = vi.fn();
  const owner = await nativeCaptureStream(
    async () => 'anBlZw==', () => true, vi.fn(), vi.fn(), 30, undefined, undefined, undefined, resize,
  );
  expect(owner.size).toEqual({ width: 1600, height: 1000 });
  expect(resize).not.toHaveBeenCalled();
  owner.hold();
  Object.assign(h.bitmap, { width: 3840, height: 2160 });
  expect(owner.resume()).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(resize).toHaveBeenCalledOnce();
  expect(owner.size).toEqual({ width: 3840, height: 2160 });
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

it.each([
  [1662, 2560],
  [1917, 1247],
  [2560, 1654],
  [2560, 1662],
  [2560, 1665],
  [1665, 2560],
  [1728, 1117],
])('preserves Mac pixels at %i x %i and pads only odd edges', async (width, height) => {
  const h = setup();
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  Object.assign(h.bitmap, { width, height });
  const owner = await nativeCaptureStream(async () => 'anBlZw==', () => true, vi.fn());
  expect(h.canvas).toMatchObject({
    width: Math.ceil(width / 2) * 2,
    height: Math.ceil(height / 2) * 2,
  });
  expect(h.drawImage).toHaveBeenCalledExactlyOnceWith(h.bitmap, 0, 0);
  Object.assign(h.bitmap, { width: 1920, height: 1080 });
  await vi.advanceTimersByTimeAsync(67);
  expect(h.canvas).toMatchObject({ width: 1920, height: 1080 });
  expect(h.drawImage).toHaveBeenLastCalledWith(h.bitmap, 0, 0);
  owner.stop();
});

it.each(['Win32', 'Linux x86_64'])('leaves %s native capture dimensions untouched', async (platform) => {
  const h = setup();
  vi.stubGlobal('navigator', { platform });
  Object.assign(h.bitmap, { width: 2560, height: 1665 });
  const owner = await nativeCaptureStream(async () => 'anBlZw==', () => true, vi.fn());
  expect(h.canvas).toMatchObject({ width: 2560, height: 1665 });
  expect(h.drawImage).toHaveBeenCalledExactlyOnceWith(h.bitmap, 0, 0);
  owner.stop();
});

it('pads Mac portrait video only for crop-aware viewers and resets on rotation', async () => {
  const h = setup();
  vi.stubGlobal('navigator', { platform: 'MacIntel' });
  Object.assign(h.bitmap, { width: 1665, height: 2560 });
  const owner = await nativeCaptureStream(async () => 'anBlZw==', () => true, vi.fn());
  expect(h.canvas.width).toBe(1666);
  const notify = vi.fn();
  owner.setPortraitCrop!(notify);
  await vi.advanceTimersByTimeAsync(67);
  expect(h.canvas.width).toBe(1668);
  expect(notify).toHaveBeenCalledWith(1665);
  expect(h.drawImage).toHaveBeenLastCalledWith(h.bitmap, 0, 0);
  Object.assign(h.bitmap, { width: 2560, height: 1662 });
  await vi.advanceTimersByTimeAsync(67);
  expect(notify).toHaveBeenLastCalledWith(0);
  expect(h.canvas).toMatchObject({ width: 2560, height: 1662 });
  owner.stop();
});
