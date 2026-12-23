import { desktopCapturer, nativeImage, screen, type Display } from 'electron';
import { isLinuxX11SnapshotSupported, x11CoordinateMapping, type SnapshotHelper } from './snapshotHost';
import { NativeDesktopCapture } from '../remote-desktop/nativeCapture';
import { regionSelectionToImageCrop, type RegionRect, type RegionScreenshotBitmap } from '../../shared/regionScreenshot';
import type { RegionCaptureMode } from '../../shared/regionCapture';
import { enumerateDesktopSources } from '../remote-desktop/captureSource';
import type { DisplayCapture } from './session';
import { measureTraceOperation } from '../performance-trace/measure';

type NativePrecheckFallback = 'platform' | 'helper-missing' | 'color-space';
type ElectronFallbackReason = NativePrecheckFallback
  | 'native-frame-unavailable' | 'native-size-mismatch' | 'native-image-empty';
type ScreenshotFallbackReason = 'no-displays' | ElectronFallbackReason;

function captureProfileMode(display: Display): true | 'verify-sdr' | false {
  const space = display.colorSpace ?? '';
  if (![8, 10].includes(display.depthPerComponent) || !space.includes('matrix:RGB, range:FULL')
    || !space.includes('transfer:') || space.includes('transfer:INVALID')) return false;
  return (display.depthPerComponent === 8 && space.includes('primaries:BT709, transfer:SRGB,')) || 'verify-sdr';
}

export function nativeScreenshotPrecheck(
  displays: readonly Display[], helper?: SnapshotHelper,
): NativePrecheckFallback | undefined {
  if (process.platform !== 'win32') return 'platform';
  if (!helper) return 'helper-missing';
  if (!displays.some(captureProfileMode)) return 'color-space';
  return undefined;
}

export async function captureScreenshotDisplays(
  displays: readonly Display[],
  helper?: SnapshotHelper,
  onHelperReleased?: () => void,
): Promise<{
  captures: DisplayCapture[];
  backend: 'native' | 'electron' | 'mixed';
  fallbackReason?: ScreenshotFallbackReason;
}> {
  if (displays.length === 0) return { captures: [], backend: 'electron', fallbackReason: 'no-displays' };
  const precheck = nativeScreenshotPrecheck(displays, helper);
  let fallbackReason: ElectronFallbackReason | undefined = precheck;
  const byId = new Map<number, DisplayCapture>();
  if (!precheck && helper) {
    for (const display of displays) {
      const mode = captureProfileMode(display);
      if (!mode) { fallbackReason ??= 'color-space'; continue; }
      const rect = screen.dipToScreenRect(null, display.bounds);
      const frame = await measureTraceOperation('region-screenshot:native', () => helper.capture(rect, 32768, mode));
      if (!frame) { fallbackReason ??= 'native-frame-unavailable'; continue; }
      if (!frame.sdrFromHdr && !frame.icc && mode === 'verify-sdr') {
        fallbackReason ??= 'color-space';
        continue;
      }
      if (frame.width !== rect.width || frame.height !== rect.height) { fallbackReason ??= 'native-size-mismatch'; continue; }
      const image = nativeImage.createFromBitmap(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength), {
        width: frame.width, height: frame.height, scaleFactor: 1,
      });
      if (image.isEmpty()) { fallbackReason ??= 'native-image-empty'; continue; }
      byId.set(display.id, { display, image, previewProfile: frame.icc });
    }
    if (byId.size === displays.length) return { captures: [...byId.values()], backend: 'native' };
  }
  const reason: ElectronFallbackReason = fallbackReason ?? 'native-frame-unavailable';
  onHelperReleased?.();
  if (!precheck) await new Promise<void>((resolve) => setImmediate(resolve));
  const missing = displays.filter(display => !byId.has(display.id));
  const width = Math.max(...missing.map(d => Math.round(d.bounds.width * d.scaleFactor)));
  const height = Math.max(...missing.map(d => Math.round(d.bounds.height * d.scaleFactor)));
  const sources = await measureTraceOperation(`region-screenshot:electron:${reason}`, () =>
    enumerateDesktopSources(() => desktopCapturer.getSources({
      types: ['screen'], thumbnailSize: { width, height },
    }), 5000)).catch((error: unknown) => {
    if (!byId.size) throw error;
    return [];
  });
  const nativeCount = byId.size;
  for (const display of missing) {
    const source = sources.find(s => s.display_id === String(display.id))
      ?? (displays.length === 1 && sources.length === 1 ? sources[0] : undefined);
    if (source && !source.thumbnail.isEmpty()) byId.set(display.id, { display, image: source.thumbnail });
  }
  const captures = displays.flatMap(display => byId.get(display.id) ?? []);
  const backend = nativeCount === 0 ? 'electron' : captures.length === nativeCount ? 'native' : 'mixed';
  return { captures, backend, fallbackReason: reason };
}

function toPhysicalRegionRect(display: Display, selection: RegionRect): RegionRect | null {
  const globalRect = {
    ...selection,
    x: selection.x + display.bounds.x,
    y: selection.y + display.bounds.y,
  };
  if (process.platform === 'win32') {
    return screen.dipToScreenRect(null, globalRect);
  }
  if (process.platform === 'linux') {
    if (selection.width <= 0 || selection.height <= 0) return null;
    const x11 = x11CoordinateMapping(screen.getAllDisplays());
    if (!x11 || display.scaleFactor !== x11.scale) return null;
    const x = Math.round((globalRect.x - x11.x) * x11.scale);
    const y = Math.round((globalRect.y - x11.y) * x11.scale);
    const right = Math.round((globalRect.x + globalRect.width - x11.x) * x11.scale);
    const bottom = Math.round((globalRect.y + globalRect.height - x11.y) * x11.scale);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(right) ||
      !Number.isFinite(bottom) ||
      x < 0 ||
      y < 0
    ) {
      return null;
    }
    return {
      x,
      y,
      width: Math.max(1, right - x),
      height: Math.max(1, bottom - y),
    };
  }
  return null;
}

export async function captureLiveRegion(display: Display, selection: RegionRect, mode: RegionCaptureMode, helper?: SnapshotHelper): Promise<RegionScreenshotBitmap> {
  if ((process.platform === 'win32' || isLinuxX11SnapshotSupported()) && helper) {
    const rect = toPhysicalRegionRect(display, selection);
    const edge = mode === 'scroll' ? 32768 : mode === 'gif' ? 960 : 1920;
    const image = rect
      ? (process.platform === 'linux' && mode === 'video'
        ? await helper.capture(rect, edge, false, { even: true })
        : await helper.capture(rect, edge))
      : null;
    if (image) return image;
  }
  const sources = await enumerateDesktopSources(() => desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(display.bounds.width * display.scaleFactor), height: Math.round(display.bounds.height * display.scaleFactor) },
  }), 5000);
  const source = sources.find((candidate) => candidate.display_id === String(display.id));
  if (!source || source.thumbnail.isEmpty()) throw new Error('Display capture unavailable');
  const mapping = regionSelectionToImageCrop(selection, display.bounds, source.thumbnail.getSize(), display.scaleFactor);
  if (!mapping) throw new Error('Invalid capture region');
  const maxSide = mode === 'gif' ? 960 : mode === 'video' ? 1920 : 32768;
  const ratio = Math.min(1, maxSide / Math.max(mapping.output.width, mapping.output.height));
  const output = ratio < 1
    ? { width: Math.max(1, Math.round(mapping.output.width * ratio)), height: Math.max(1, Math.round(mapping.output.height * ratio)) }
    : mapping.output;
  let image = source.thumbnail.crop(mapping.crop);
  if (image.getSize().width !== output.width || image.getSize().height !== output.height) image = image.resize(output);
  const size = image.getSize();
  const pixels = image.toBitmap();
  return { ...size, data: pixels.buffer instanceof ArrayBuffer && pixels.byteOffset === 0 && pixels.byteLength === pixels.buffer.byteLength ? new Uint8Array(pixels.buffer) : new Uint8Array(pixels) };
}

export class RegionVideoCapture {
  private native: NativeDesktopCapture | null = null;
  private generation = 0;
  private linuxOutputSize: { width: number; height: number } | null = null;
  private linuxFallback = false;
  constructor(private readonly helper: SnapshotHelper) {}

  async frame(display: Display, selection: RegionRect, mode: 'video' | 'gif'): Promise<RegionScreenshotBitmap> {
    const edge = mode === 'gif' ? 960 : 1920;
    const generation = this.generation;
    if (process.platform === 'win32') {
      const result = await captureLiveRegion(display, selection, mode, this.helper);
      if (generation !== this.generation) throw new Error('Region capture unavailable');
      return result;
    }
    if (!this.linuxFallback && isLinuxX11SnapshotSupported()) {
      const rect = toPhysicalRegionRect(display, selection);
      if (rect) {
        const nativeFrame = mode === 'video'
          ? await this.helper.capture(rect, edge, false, { even: true })
          : await this.helper.capture(rect, edge);
        if (generation !== this.generation) throw new Error('Region capture unavailable');
        if (nativeFrame && (!this.linuxOutputSize || (nativeFrame.width === this.linuxOutputSize.width && nativeFrame.height === this.linuxOutputSize.height))) {
          this.linuxOutputSize ??= { width: nativeFrame.width, height: nativeFrame.height };
          return nativeFrame;
        }
      }
      this.linuxFallback = true;
    }
    if (!this.native) {
      this.native = new NativeDesktopCapture({ encodeOnRequest: true });
    }
    const frame = await this.native.frame(String(display.id), true, { quality: 'hd', fps: 30, audio: false });
    if (generation !== this.generation || !frame || typeof frame === 'string') throw new Error('Region capture unavailable');
    const source = nativeImage.createFromBuffer(Buffer.from(frame.jpeg, 'base64'));
    const mapping = regionSelectionToImageCrop(selection, display.bounds, source.getSize(), display.scaleFactor);
    if (!mapping) throw new Error('Invalid capture region');
    const ratio = Math.min(1, edge / Math.max(mapping.output.width, mapping.output.height));
    const computed = { width: Math.max(1, Math.round(mapping.output.width * ratio)), height: Math.max(1, Math.round(mapping.output.height * ratio)) };
    const output = process.platform === 'linux' ? (this.linuxOutputSize ??= computed) : computed;
    let image = source.crop(mapping.crop);
    if (image.getSize().width !== output.width || image.getSize().height !== output.height) image = image.resize(output);
    const pixels = image.toBitmap();
    return { ...image.getSize(), data: pixels.buffer instanceof ArrayBuffer && pixels.byteOffset === 0 && pixels.byteLength === pixels.buffer.byteLength ? new Uint8Array(pixels.buffer) : new Uint8Array(pixels) };
  }

  stop(): void { this.generation++; this.native?.stop(); this.native = null; }
}
