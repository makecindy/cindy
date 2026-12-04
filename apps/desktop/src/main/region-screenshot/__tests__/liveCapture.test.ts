import type { Display } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SnapshotHelper } from '../snapshotHost';
import { setTraceOperationObserver } from '../../performance-trace/measure';
import { projectTraceEvent } from '../../performance-trace/report';
import type { PerformanceTraceEvent } from '../../../shared/performanceTrace';

const mocks = vi.hoisted(() => ({ sources: vi.fn(), capture: vi.fn(), nativeOptions: vi.fn(), frame: vi.fn(), toPhysical: vi.fn(), allDisplays: vi.fn(), createBitmap: vi.fn(), pixels: null as Buffer | null }));
vi.mock('electron', () => ({
  desktopCapturer: { getSources: mocks.sources },
  nativeImage: { createFromBuffer: () => bitmap(200, 400), createFromBitmap: mocks.createBitmap },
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
    resize: (size: { width: number; height: number }) => bitmap(size.width, size.height),
    toBitmap: () => mocks.pixels ?? Buffer.alloc(width * height * 4),
  };
}
const helper = { capture: mocks.capture } as unknown as SnapshotHelper;
// Unit: exercise the real capture entry after a dead optional helper. The window
// suite mocks this module itself, so it cannot cover backend fallback or cancellation.
// Minimum failure: helper returns null, but Electron still offers the selected screen.
describe('live region capture recovery', () => {
  const events: PerformanceTraceEvent[] = [];
  beforeEach(() => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
    vi.clearAllMocks();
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

  // Screenshot performance reports lacked the fallback decision. Exercise real capture and report
  // projection together: fixed reasons survive, display metadata/pixels do not.
  // Existing backend tests could not distinguish color rejection from failure;
  // minimum inputs are one unsupported display or one null frame; tier: unit.
  // Standalone Vitest duration: 0.39s on Windows.
  function expectFallbackDiagnostic(reason: string) {
    const event = projectTraceEvent(events.at(-1), 0, Date.now());
    expect(event).toEqual({
      at: expect.any(Number), kind: 'ipc', label: `region-screenshot:electron:${reason}`, durationMs: expect.any(Number),
    });
  }

  // Unit: the first-frame path now prefers native capture. Existing live tests
  // do not cover display selection, HDR fallback, or physical-pixel dimensions.
  // Minimal inputs: two offset/DPI displays and one missing/wrong-size native frame.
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
  // Unit: a custom-calibrated SDR display beside an HDR screen previously lost
  // its ICC. A single-monitor P3 case cannot expose that routing error.
  // Windows can expose HDR10 as P3/sRGB to Chromium. Trust the frame's DXGI result.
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
  // Unit: a Dell P3 desktop faded on opening the overlay. The previous
  // fallback-only coverage never checked whether device RGB kept its profile.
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

  // Unit: avoiding a copy must not expose a larger backing buffer through IPC.
  // Electron's real native bitmap path is additionally covered by the benchmark.
  it('copies a sliced native buffer so only selection bytes can cross IPC', async () => {
    const bytes = 60 * 80 * 4;
    const backing = Buffer.alloc(bytes + 8, 99);
    mocks.pixels = backing.subarray(4, bytes + 4).fill(17);
    const frame = await captureLiveRegion(display, selection, 'scroll', helper);
    expect(frame.data.byteOffset).toBe(0);
    expect(frame.data.buffer.byteLength).toBe(bytes);
    expect(frame.data.every(value => value === 17)).toBe(true);
  });

  // Unit: only local Mac recording opts in, with the same crop and late-frame
  // rejection. The remote adapter tests cannot establish this caller boundary.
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

  // 依据：大项 A PR2 — Linux X11 录制与长截图复用 x11CoordinateMapping 将选区换算到 X11 根窗口
  // 物理像素（不依赖 Windows 专用 dipToScreenPoint），多屏统一缩放含负偏移原点时精确偏移，
  // 混合缩放时 fail-closed 跳过 helper，并在 helper 返回 null、停止录制或 Wayland 下安全降级。
  // 覆盖缺口：已有 liveCapture 测试只测 win32 与 darwin，未覆盖 Linux X11 统一/混合缩放坐标换算与降级。
  // 最小失败输入：Linux X11 负原点多屏（统一 2x vs 混合 1x+2x）调用 captureLiveRegion 与 RegionVideoCapture.frame。
  // tier: unit。
  it('maps Linux X11 snapshot helper frames via x11CoordinateMapping, fails closed on mixed DPI, and falls back on null or Wayland', async () => {
    vi.stubGlobal('process', Object.create(process, {
      platform: { value: 'linux' },
      env: { value: { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' } },
    }));
    const leftDisplay = { id: 2, bounds: { x: -100, y: 0, width: 100, height: 200 }, scaleFactor: 2 } as Display;
    mocks.allDisplays.mockReturnValue([leftDisplay, display]);
    const nativeFrame = { width: 60, height: 80, data: new Uint8Array(60 * 80 * 4).fill(55) };
    mocks.capture.mockResolvedValueOnce(nativeFrame).mockResolvedValueOnce(nativeFrame);

    // Primary display at x=0 with left monitor at x=-100 and uniform 2x scale:
    // global x=10 maps to X11 root pixel (10 - (-100)) * 2 = 220.
    const scrollFrame = await captureLiveRegion(display, selection, 'scroll', helper);
    expect(scrollFrame).toBe(nativeFrame);
    expect(mocks.capture).toHaveBeenNthCalledWith(1, { x: 220, y: 40, width: 60, height: 80 }, 32768);
    expect(mocks.sources).not.toHaveBeenCalled();

    const recording = new RegionVideoCapture(helper);
    const videoFrame = await recording.frame(display, selection, 'video');
    expect(videoFrame).toBe(nativeFrame);
    expect(mocks.capture).toHaveBeenNthCalledWith(2, { x: 220, y: 40, width: 60, height: 80 }, 1920);
    expect(mocks.frame).not.toHaveBeenCalled();

    // Mixed DPI (1x + 2x): fail closed — do not call X11 helper, fall back to per-display capture.
    mocks.capture.mockClear();
    mocks.allDisplays.mockReturnValue([{ ...leftDisplay, scaleFactor: 1 } as Display, display]);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const mixedVideo = await recording.frame(display, selection, 'video');
    expect([mixedVideo.width, mixedVideo.height]).toEqual([60, 80]);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.frame).toHaveBeenCalledOnce();
    const mixedScroll = await captureLiveRegion(display, selection, 'scroll', helper);
    expect([mixedScroll.width, mixedScroll.height]).toEqual([60, 80]);
    expect(mocks.capture).not.toHaveBeenCalled();
    expect(mocks.sources).toHaveBeenCalledOnce();

    // Helper returning null on uniform DPI falls back to NativeDesktopCapture / desktopCapturer.
    mocks.allDisplays.mockReturnValue([display]);
    mocks.frame.mockClear();
    mocks.sources.mockClear();
    mocks.capture.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    mocks.frame.mockResolvedValueOnce({ jpeg: 'anBlZw==', cursor: null });
    const fallbackVideo = await recording.frame(display, selection, 'gif');
    expect([fallbackVideo.width, fallbackVideo.height]).toEqual([60, 80]);
    expect(mocks.capture).toHaveBeenNthCalledWith(1, { x: 20, y: 40, width: 60, height: 80 }, 960);
    expect(mocks.frame).toHaveBeenCalledOnce();
    const fallbackScroll = await captureLiveRegion(display, selection, 'scroll', helper);
    expect([fallbackScroll.width, fallbackScroll.height]).toEqual([60, 80]);
    expect(mocks.sources).toHaveBeenCalledOnce();

    // Late helper frame arriving after stop() must be discarded.
    let resolveLate!: (value: typeof nativeFrame) => void;
    mocks.capture.mockReturnValueOnce(new Promise<typeof nativeFrame>(done => { resolveLate = done; }));
    const lateFrame = recording.frame(display, selection, 'video');
    recording.stop();
    resolveLate(nativeFrame);
    await expect(lateFrame).rejects.toThrow('Region capture unavailable');

    // Wayland must not call the X11 snapshot helper frame path.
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
});
