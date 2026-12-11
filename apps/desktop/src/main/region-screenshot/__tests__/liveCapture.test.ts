import type { Display } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SnapshotHelper } from '../snapshotHost';
import { setTraceOperationObserver } from '../../performance-trace/measure';
import { projectTraceEvent } from '../../performance-trace/report';
import type { PerformanceTraceEvent } from '../../../shared/performanceTrace';

const mocks = vi.hoisted(() => ({ sources: vi.fn(), capture: vi.fn(), nativeOptions: vi.fn(), frame: vi.fn(), toPhysical: vi.fn(), allDisplays: vi.fn(), createBitmap: vi.fn(), resize: vi.fn(), nativeSize: { width: 200, height: 400 }, pixels: null as Buffer | null }));
vi.mock('electron', () => ({
  desktopCapturer: { getSources: mocks.sources },
  nativeImage: { createFromBuffer: () => bitmap(mocks.nativeSize.width, mocks.nativeSize.height), createFromBitmap: mocks.createBitmap },
  screen: { dipToScreenRect: mocks.toPhysical, getAllDisplays: mocks.allDisplays },
}));
vi.mock('../../remote-desktop/nativeCapture', () => ({ NativeDesktopCapture: class {
  constructor(options: unknown) { mocks.nativeOptions(options); }
  frame = mocks.frame;
  stop() {}
} }));
import { captureLiveRegion, captureScreenshotDisplays, RegionVideoCapture } from '../liveCapture';

const display = { id: 1, bounds: { x: 0, y: 0, width: 100, height: 200 }, scaleFactor: 2 } as Display;
const selection = { x: 10, y: 20, width: 30, height: 40 };
const crop = vi.fn();
function bitmap(width: number, height: number) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    crop: (rect: { width: number; height: number }) => { crop(rect); return bitmap(rect.width, rect.height); },
    resize: (size: { width: number; height: number }) => { mocks.resize(size); return bitmap(size.width, size.height); },
    toBitmap: () => mocks.pixels ?? Buffer.alloc(width * height * 4),
  };
}
const helper = { capture: mocks.capture } as unknown as SnapshotHelper;
describe('live region capture recovery', () => {
  const events: PerformanceTraceEvent[] = [];
  beforeEach(() => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    vi.clearAllMocks();
    mocks.capture.mockReset();
    mocks.frame.mockReset();
    mocks.nativeSize = { width: 200, height: 400 };
    mocks.pixels = null;
    mocks.toPhysical.mockImplementation((_window, rect) => rect);
    mocks.allDisplays.mockReturnValue([display]);
    mocks.createBitmap.mockImplementation((_pixels, size) => bitmap(size.width, size.height));
    mocks.capture.mockResolvedValue(null);
    mocks.sources.mockResolvedValue([{ display_id: '1', thumbnail: bitmap(200, 400) }]);
    events.length = 0;
    setTraceOperationObserver(event => events.push(event));
  });
  afterEach(() => {
    setTraceOperationObserver(null);
    vi.unstubAllGlobals();
  });

  function expectFallbackDiagnostic(reason: string) {
    const event = projectTraceEvent(events.at(-1), 0, Date.now());
    expect(event).toEqual({
      at: expect.any(Number), kind: 'ipc', label: `region-screenshot:electron:${reason}`, durationMs: expect.any(Number),
    });
  }

  const sdr = { ...display, depthPerComponent: 8, colorSpace: '{primaries:BT709, transfer:SRGB, matrix:RGB, range:FULL}' };
  it('captures SDR displays at physical resolution without enumerating Electron sources', async () => {
    const second = { ...sdr, id: 2, bounds: { x: -100, y: 0, width: 100, height: 200 }, scaleFactor: 1 };
    mocks.toPhysical.mockImplementation((_window, rect) => rect.x === 0 ? { ...rect, width: 200, height: 400 } : rect);
    mocks.capture.mockImplementation(async rect => ({ width: rect.width, height: rect.height, data: new Uint8Array(rect.width * rect.height * 4).fill(77) }));
    const result = await captureScreenshotDisplays([sdr, second], helper);
    expect(result.backend).toBe('native');
    expect(result.fallbackReason).toBeUndefined();
    expect(result.captures.map(c => [c.display.id, c.image.getSize()])).toEqual([
      [1, { width: 200, height: 400 }], [2, { width: 100, height: 200 }],
    ]);
    expect(mocks.capture.mock.calls).toEqual([
      [{ x: 0, y: 0, width: 200, height: 400 }, 32768, true],
      [{ x: -100, y: 0, width: 100, height: 200 }, 32768, true],
    ]);
    expect(mocks.createBitmap.mock.calls[0][0][0]).toBe(77);
    expect(mocks.createBitmap.mock.calls[0][1].scaleFactor).toBe(1);
    expect(mocks.sources).not.toHaveBeenCalled();
  });
  it.each([null, { width: 1, height: 1, data: new Uint8Array(4) }])('recaptures just the display whose native pixels are unavailable or wrong-sized (%j)', async badFrame => {
    mocks.capture.mockResolvedValueOnce({ width: 100, height: 200, data: new Uint8Array(80000) }).mockResolvedValueOnce(badFrame);
    const second = { ...sdr, id: 2 };
    const electronFirst = bitmap(200, 400), electronSecond = bitmap(300, 600);
    mocks.sources.mockResolvedValueOnce([{ display_id: '2', thumbnail: electronSecond }, { display_id: '1', thumbnail: electronFirst }]);
    const result = await captureScreenshotDisplays([sdr, second], helper);
    expect(result.backend).toBe('mixed');
    const reason = badFrame ? 'native-size-mismatch' : 'native-frame-unavailable';
    expect(result.fallbackReason).toBe(reason);
    expectFallbackDiagnostic(reason);
    expect(result.captures.map(c => c.image)).toEqual([mocks.createBitmap.mock.results[0].value, electronSecond]);
  });
  it.each([['BT2020', 'PQ'], ['P3', 'SRGB']])('keeps the SDR ICC and the HDR desktop rendition (%s/%s)', async (primaries, transfer) => {
    const custom = { ...sdr, colorSpace: '{primaries:CUSTOM, transfer:custom curve, matrix:RGB, range:FULL}' };
    const hdr = { ...sdr, id: 2, depthPerComponent: 10, colorSpace: `{primaries:${primaries}, transfer:${transfer}, matrix:RGB, range:FULL}` };
    const icc = Uint8Array.of(42);
    const frame = { width: 100, height: 200, data: new Uint8Array(80000) };
    mocks.capture.mockResolvedValueOnce({ ...frame, sdrFromHdr: true }).mockResolvedValueOnce({ ...frame, icc });
    const result = await captureScreenshotDisplays([hdr, custom], helper);
    expect(result).toMatchObject({ backend: 'native', captures: [{ display: hdr, previewProfile: undefined }, { display: custom, previewProfile: icc }] });
    expect(mocks.capture.mock.calls).toEqual([[hdr.bounds, 32768, 'verify-sdr'], [custom.bounds, 32768, 'verify-sdr']]);
  });
  it.each([8, 10])('pairs SDR P3 device pixels with their monitor profile at %i bpc', async depthPerComponent => {
    const monitor = { ...sdr, depthPerComponent, colorSpace: '{primaries:P3, transfer:SRGB, matrix:RGB, range:FULL}' };
    const frame = { width: 100, height: 200, data: new Uint8Array(80000) };
    const icc = Uint8Array.of(42);
    mocks.capture.mockResolvedValueOnce({ ...frame, icc }).mockResolvedValueOnce(frame);
    expect(await captureScreenshotDisplays([monitor], helper)).toMatchObject({ backend: 'native', captures: [{ previewProfile: icc }] });
    expect(await captureScreenshotDisplays([monitor], helper)).toMatchObject({ backend: 'electron', fallbackReason: 'color-space' });
  });
  it.each([
    ['darwin', sdr],
    ['win32', { ...sdr, depthPerComponent: 10, colorSpace: '{primaries:BT2020, transfer:INVALID, matrix:RGB, range:FULL}' }],
    ['win32', { ...sdr, colorSpace: undefined }],
  ] as const)('preserves Electron capture for unsupported color/platform (%s, %j)', async (platform, monitor) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
    const reason = platform === 'darwin' ? 'platform' : 'color-space';
    expect(await captureScreenshotDisplays([monitor as Display], helper)).toMatchObject({ backend: 'electron', fallbackReason: reason });
    expectFallbackDiagnostic(reason);
    expect(mocks.capture).not.toHaveBeenCalled();
  });
  it('never guesses a missing source on a multi-display desktop', async () => {
    const result = await captureScreenshotDisplays([display, { ...display, id: 2 }]);
    expect(result.captures.map(c => c.display.id)).toEqual([1]);
    expect(result.fallbackReason).toBe('helper-missing');
    expectFallbackDiagnostic('helper-missing');
  });
  it('retains Electron recovery and a diagnostic when native bitmap conversion returns an empty image', async () => {
    mocks.capture.mockResolvedValueOnce({ width: 100, height: 200, data: new Uint8Array(80000) });
    mocks.createBitmap.mockReturnValueOnce({ isEmpty: () => true });
    const result = await captureScreenshotDisplays([sdr], helper);
    expect(result).toMatchObject({ backend: 'electron', fallbackReason: 'native-image-empty', captures: [{ display: sdr }] });
    expectFallbackDiagnostic('native-image-empty');
  });
  it.each(['scroll', 'video', 'gif'] as const)('recovers %s capture and only returns the selected pixels', async mode => {
    const recording = new RegionVideoCapture(helper);
    const frame = mode === 'scroll'
      ? await captureLiveRegion(display, selection, mode, helper)
      : await recording.frame(display, selection, mode);
    expect({ width: frame.width, height: frame.height, bytes: frame.data.byteLength })
      .toEqual({ width: 60, height: 80, bytes: 60 * 80 * 4 });
    expect(crop).toHaveBeenCalledWith({ x: 20, y: 40, width: 60, height: 80 });
    recording.stop();
  });
  it('never substitutes another display and can recover on the next request', async () => {
    mocks.sources.mockResolvedValueOnce([{ display_id: '2', thumbnail: bitmap(200, 400) }]);
    await expect(captureLiveRegion(display, selection, 'scroll', helper)).rejects.toThrow('Display capture unavailable');
    await expect(captureLiveRegion(display, selection, 'scroll', helper)).resolves.toMatchObject({ width: 60, height: 80 });
  });
  it('drops a Windows frame completed after recording stops', async () => {
    let resolve!: (value: null) => void;
    mocks.capture.mockReturnValueOnce(new Promise<null>(done => { resolve = done; }));
    const recording = new RegionVideoCapture(helper);
    const frame = recording.frame(display, selection, 'video');
    recording.stop();
    resolve(null);
    await expect(frame).rejects.toThrow('Region capture unavailable');
  });

  it('copies a sliced native buffer so only selection bytes can cross IPC', async () => {
    const bytes = 60 * 80 * 4;
    const backing = Buffer.alloc(bytes + 8, 99);
    mocks.pixels = backing.subarray(4, bytes + 4).fill(17);
    const frame = await captureLiveRegion(display, selection, 'scroll', helper);
    expect(frame.data.byteOffset).toBe(0);
    expect(frame.data.buffer.byteLength).toBe(bytes);
    expect(frame.data.every(value => value === 17)).toBe(true);
  });

  it('uses on-request Mac frames and still discards a frame after stopping', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
    mocks.frame.mockResolvedValue({ jpeg: 'anBlZw==', cursor: null });
    const recording = new RegionVideoCapture(helper);
    const frame = await recording.frame(display, selection, 'gif');
    expect(mocks.nativeOptions).toHaveBeenCalledWith({ encodeOnRequest: true });
    expect([frame.width, frame.height, frame.data.byteLength]).toEqual([60, 80, 60 * 80 * 4]);
    expect(crop).toHaveBeenCalledWith({ x: 20, y: 40, width: 60, height: 80 });
    let finish!: (value: { jpeg: string; cursor: null }) => void;
    mocks.frame.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = recording.frame(display, selection, 'gif');
    recording.stop();
    finish({ jpeg: 'anBlZw==', cursor: null });
    await expect(pending).rejects.toThrow('Region capture unavailable');
  });

  it('maps Linux X11 snapshot helper frames via x11CoordinateMapping, enforces even video sizing, fails closed on mixed DPI, and falls back on null or Wayland', async () => {
    vi.stubGlobal('process', Object.create(process, {
      platform: { value: 'linux' },
      env: { value: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' } },
    }));
    const leftDisplay = { id: 2, bounds: { x: -100, y: 0, width: 100, height: 200 }, scaleFactor: 2 } as Display;
    mocks.allDisplays.mockReturnValue([leftDisplay, display]);
    const nativeFrame = { width: 60, height: 80, data: new Uint8Array(60 * 80 * 4).fill(55) };
    mocks.capture.mockResolvedValueOnce(nativeFrame).mockResolvedValueOnce(nativeFrame);

    const scrollFrame = await captureLiveRegion(display, selection, 'scroll', helper);
    expect(scrollFrame).toBe(nativeFrame);
    expect(mocks.capture).toHaveBeenNthCalledWith(1, { x: 220, y: 40, width: 60, height: 80 }, 32768);
    expect(mocks.sources).not.toHaveBeenCalled();

    const recording = new RegionVideoCapture(helper);
    const videoFrame = await recording.frame(display, selection, 'video');
    expect(videoFrame).toBe(nativeFrame);
    expect(mocks.capture).toHaveBeenNthCalledWith(2, { x: 220, y: 40, width: 60, height: 80 }, 1920, false, { even: true });
    expect(mocks.frame).not.toHaveBeenCalled();
    recording.stop();

    mocks.capture.mockClear();
    mocks.allDisplays.mockReturnValue([{ ...leftDisplay, scaleFactor: 1 } as Display, display]);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const mixedRecording = new RegionVideoCapture(helper);
    const mixedVideo = await mixedRecording.frame(display, selection, 'video');
    expect([mixedVideo.width, mixedVideo.height]).toEqual([60, 80]);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.frame).toHaveBeenCalledOnce();
    mixedRecording.stop();
    const mixedScroll = await captureLiveRegion(display, selection, 'scroll', helper);
    expect([mixedScroll.width, mixedScroll.height]).toEqual([60, 80]);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.sources).toHaveBeenCalledOnce();

    mocks.allDisplays.mockReturnValue([display]);
    mocks.frame.mockClear();
    mocks.sources.mockClear();
    mocks.capture.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const fallbackRecording = new RegionVideoCapture(helper);
    const fallbackVideo = await fallbackRecording.frame(display, selection, 'gif');
    expect([fallbackVideo.width, fallbackVideo.height]).toEqual([60, 80]);
    expect(mocks.capture).toHaveBeenNthCalledWith(1, { x: 20, y: 40, width: 60, height: 80 }, 960);
    expect(mocks.frame).toHaveBeenCalledOnce();
    fallbackRecording.stop();
    const fallbackScroll = await captureLiveRegion(display, selection, 'scroll', helper);
    expect([fallbackScroll.width, fallbackScroll.height]).toEqual([60, 80]);
    expect(mocks.sources).toHaveBeenCalledOnce();

    let resolveLate!: (value: typeof nativeFrame) => void;
    mocks.capture.mockReturnValueOnce(new Promise<typeof nativeFrame>(done => { resolveLate = done; }));
    const lateRecording = new RegionVideoCapture(helper);
    const lateFrame = lateRecording.frame(display, selection, 'video');
    lateRecording.stop();
    resolveLate(nativeFrame);
    await expect(lateFrame).rejects.toThrow('Region capture unavailable');

    mocks.capture.mockClear();
    mocks.frame.mockClear();
    vi.stubGlobal('process', Object.create(process, {
      platform: { value: 'linux' },
      env: { value: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' } },
    }));
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const waylandRec = new RegionVideoCapture(helper);
    await waylandRec.frame(display, selection, 'video');
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.frame).toHaveBeenCalledOnce();
    waylandRec.stop();
  });

  it.each(['video', 'gif'] as const)('locks Linux %s dimensions and stays on fallback after mid-recording helper failure', async mode => {
    vi.stubGlobal('process', Object.create(process, {
      platform: { value: 'linux' },
      env: { value: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' } },
    }));
    mocks.nativeSize = { width: 100, height: 200 };
    const nativeFrame = { width: 60, height: 80, data: new Uint8Array(60 * 80 * 4).fill(33) };
    const recording = new RegionVideoCapture(helper);

    mocks.capture.mockResolvedValueOnce(nativeFrame);
    const first = await recording.frame(display, selection, mode);
    expect([first.width, first.height]).toEqual([60, 80]);

    mocks.capture.mockResolvedValueOnce(null);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const afterFailure = await recording.frame(display, selection, mode);
    expect([afterFailure.width, afterFailure.height, afterFailure.data.byteLength]).toEqual([60, 80, 60 * 80 * 4]);
    expect(mocks.resize).toHaveBeenCalledWith({ width: 60, height: 80 });

    mocks.capture.mockResolvedValue(nativeFrame);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const subsequent = await recording.frame(display, selection, mode);
    expect([subsequent.width, subsequent.height, subsequent.data.byteLength]).toEqual([60, 80, 60 * 80 * 4]);
    expect(mocks.capture).toHaveBeenCalledTimes(2);
    expect(mocks.frame).toHaveBeenCalledTimes(2);
    recording.stop();
  });

  it('preserves locked Linux dimensions across pause/resume and determines fresh dimensions for a new recording', async () => {
    vi.stubGlobal('process', Object.create(process, {
      platform: { value: 'linux' },
      env: { value: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' } },
    }));
    mocks.nativeSize = { width: 100, height: 200 };
    const firstSize = { width: 60, height: 80, data: new Uint8Array(60 * 80 * 4).fill(21) };
    const recording = new RegionVideoCapture(helper);

    mocks.capture.mockResolvedValueOnce(firstSize);
    expect(await recording.frame(display, selection, 'video')).toBe(firstSize);

    let cancelInFlight!: (value: null) => void;
    mocks.capture.mockReturnValueOnce(new Promise<null>(done => { cancelInFlight = done; }));
    const inFlight = recording.frame(display, selection, 'video');
    recording.stop();
    cancelInFlight(null);
    await expect(inFlight).rejects.toThrow('Region capture unavailable');

    mocks.capture.mockResolvedValueOnce(firstSize);
    expect(await recording.frame(display, selection, 'video')).toBe(firstSize);

    mocks.capture.mockResolvedValueOnce(null);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const fallenBack = await recording.frame(display, selection, 'video');
    expect([fallenBack.width, fallenBack.height]).toEqual([60, 80]);

    recording.stop();
    mocks.capture.mockResolvedValue(firstSize);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const afterResume = await recording.frame(display, selection, 'video');
    expect([afterResume.width, afterResume.height]).toEqual([60, 80]);
    expect(mocks.capture).toHaveBeenCalledTimes(4);
    expect(mocks.frame).toHaveBeenCalledTimes(2);
    recording.stop();

    const nextSelection = { x: 0, y: 0, width: 20, height: 25 };
    const nextNativeFrame = { width: 40, height: 50, data: new Uint8Array(40 * 50 * 4).fill(44) };
    const nextRecording = new RegionVideoCapture(helper);
    mocks.capture.mockResolvedValueOnce(nextNativeFrame);
    const nextFirst = await nextRecording.frame(display, nextSelection, 'video');
    expect([nextFirst.width, nextFirst.height]).toEqual([40, 50]);

    mocks.capture.mockResolvedValueOnce(null);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const nextFallback = await nextRecording.frame(display, nextSelection, 'video');
    expect([nextFallback.width, nextFallback.height]).toEqual([40, 50]);
    expect(mocks.capture).toHaveBeenCalledTimes(6);
    nextRecording.stop();

    const initialFallback = new RegionVideoCapture(helper);
    mocks.capture.mockResolvedValueOnce(null);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null }).mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const fallbackFirst = await initialFallback.frame(display, selection, 'gif');
    const fallbackSecond = await initialFallback.frame(display, selection, 'gif');
    expect([fallbackFirst.width, fallbackFirst.height]).toEqual([30, 40]);
    expect([fallbackSecond.width, fallbackSecond.height]).toEqual([30, 40]);
    expect(mocks.capture).toHaveBeenCalledTimes(7);
    initialFallback.stop();
  });
});
