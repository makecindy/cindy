import type { RegionPoint, RegionRect, RegionScreenshotBitmap } from './regionScreenshot';

export type RegionCaptureMode = 'scroll' | 'video' | 'gif';
export type RegionRecordingFormat = 'mp4' | 'gif';
export interface RegionCaptureCapabilities {
  autoScroll: boolean;
  keys: boolean;
}
export interface RegionCaptureBegin {
  mode: RegionCaptureMode;
  selection: RegionRect;
  first: RegionScreenshotBitmap;
  capabilities?: RegionCaptureCapabilities;
  scrollLayout?: ScrollCaptureLayout;
  recordingLayout?: { viewport: { width: number; height: number }; controls: RegionRect; area?: RegionRect };
}
export interface RecordingPreviewDocument {
  token: string;
  locale: string;
  bytes: Uint8Array<ArrayBuffer>;
  format: RegionRecordingFormat;
}
export const RECORDING_PREVIEW_CHANNEL = {
  READY: 'recording-preview:ready', BEGIN: 'recording-preview:begin', END: 'recording-preview:end',
  PAINTED: 'recording-preview:painted', FAILED: 'recording-preview:failed',
  CLOSE: 'recording-preview:close', MINIMIZE: 'recording-preview:minimize',
  SAVE: 'recording-preview:save', COPY: 'recording-preview:copy', ACTIVITY: 'recording-preview:activity',
} as const;
export interface RegionCaptureFrame {
  image: RegionScreenshotBitmap;
  cursor: RegionPoint | null;
  keys: string[] | null;
  autoScrolling?: boolean;
}
export interface ScrollCaptureLayout {
  viewport: { width: number; height: number };
  preview: RegionRect;
  auto: RegionRect;
  actions: RegionRect;
}
export const REGION_CAPTURE_CHANNEL = {
  START: 'region-screenshot:live-start',
  FRAME: 'region-screenshot:live-frame',
  SAVE: 'region-screenshot:live-save',
  EDIT: 'region-screenshot:live-edit',
  HOLD: 'region-screenshot:live-hold',
  AUTO_SCROLL: 'region-screenshot:auto-scroll',
  CONTROLS: 'region-screenshot:recording-controls',
  PREVIEW: 'region-screenshot:recording-preview',
  AUDIO_START: 'region-screenshot:audio-start',
  AUDIO_READ: 'region-screenshot:audio-read',
  AUDIO_STOP: 'region-screenshot:audio-stop',
} as const;
export const MAX_RECORDING_BYTES = 100 * 1024 * 1024;
export const MAX_RECORDING_MS = 5 * 60_000;

type Viewport = { width: number; height: number };

const wholeDisplay = (viewport: Viewport): RegionRect => ({ x: 0, y: 0, width: viewport.width, height: viewport.height });

export function recordingControlsBounds(selection: RegionRect, viewport: Viewport, expanded: boolean, point?: RegionPoint, area: RegionRect = wholeDisplay(viewport)): RegionRect | null {
  return controlsWithin(selection, area, expanded, point) ?? controlsWithin(selection, wholeDisplay(viewport), expanded, point);
}

export function recordingControlsTipSide(controls: RegionRect, selection: RegionRect): 'top' | 'bottom' | 'left' | 'right' {
  if (controls.y >= selection.y + selection.height) return 'bottom';
  if (controls.y + controls.height <= selection.y) return 'top';
  return controls.x >= selection.x + selection.width ? 'right' : 'left';
}

function controlsWithin(selection: RegionRect, area: RegionRect, expanded: boolean, point?: RegionPoint): RegionRect | null {
  const width = 460, height = expanded ? 336 : 72, gap = 8;
  const left = area.x + gap, top = area.y + gap, right = area.x + area.width - gap, bottom = area.y + area.height - gap;
  const selectionRight = selection.x + selection.width, selectionBottom = selection.y + selection.height;
  const spaces = [
    { x: left, y: selectionBottom + gap, width: right - left, height: bottom - selectionBottom - gap },
    { x: left, y: top, width: right - left, height: selection.y - gap - top },
    { x: selectionRight + gap, y: top, width: right - selectionRight - gap, height: bottom - top },
    { x: left, y: top, width: selection.x - gap - left, height: bottom - top },
  ];
  const candidates = spaces.filter((r) => r.width >= width && r.height >= height).map((r) => ({
    x: Math.round(Math.max(r.x, Math.min(r.x + r.width - width, point?.x ?? selectionRight - width))),
    y: Math.round(Math.max(r.y, Math.min(r.y + r.height - height, point?.y ?? (r.y > selection.y ? r.y : selection.y - height - gap)))),
    width, height,
  }));
  if (point) candidates.sort((a, b) => Math.hypot(a.x - point.x, a.y - point.y) - Math.hypot(b.x - point.x, b.y - point.y));
  return candidates[0] ?? null;
}

export function scrollCaptureLayout(selection: RegionRect, viewport: Viewport, area: RegionRect = wholeDisplay(viewport)): ScrollCaptureLayout | null {
  return scrollLayoutWithin(selection, viewport, area, true) ?? scrollLayoutWithin(selection, viewport, wholeDisplay(viewport), false);
}

function scrollLayoutWithin(selection: RegionRect, viewport: Viewport, area: RegionRect, preferred: boolean): ScrollCaptureLayout | null {
  if (area.width < 304) return null;
  const areaLeft = area.x, areaTop = area.y, areaRight = area.x + area.width, areaBottom = area.y + area.height;
  const gap = 12, minimumWidth = 208, preferredWidth = Math.min(640, Math.max(400, selection.width * 0.6));
  const right = selection.x + selection.width;
  const bottom = selection.y + selection.height;
  const rightSpace = areaRight - right - gap - 8;
  const leftSpace = selection.x - areaLeft - gap - 8;
  const useRight = rightSpace >= minimumWidth;
  const sideSpace = useRight ? rightSpace : leftSpace;
  const width = Math.min(preferredWidth, sideSpace >= minimumWidth ? sideSpace : preferredWidth);
  const sideX = sideSpace >= minimumWidth ? (useRight ? right + gap : selection.x - width - gap) : null;
  const below = areaBottom - bottom >= 52;
  const above = selection.y - areaTop >= 52;
  if (!below && !above) return null;
  const auto = { x: Math.max(areaLeft, Math.min(areaRight - 132, selection.x + (selection.width - 132) / 2)), y: below ? bottom + 8 : selection.y - 40, width: 132, height: 32 };
  const actions = { x: Math.max(areaLeft + 152, Math.min(areaRight - 152, right - 144)), y: auto.y, width: 144, height: 32 };
  auto.x = Math.max(areaLeft + 8, Math.min(auto.x, actions.x - auto.width - gap));
  if (sideX !== null) {
    const anchor = Math.min(areaBottom - 8, bottom);
    if (preferred && anchor - areaTop - 8 < 48) return null;
    return { viewport, auto, actions, preview: { x: sideX, y: areaTop + 8, width, height: anchor - areaTop - 8 } };
  }
  const available = below ? areaBottom - bottom - 56 : selection.y - areaTop - 56;
  const previewHeight = Math.min(220, available);
  if (previewHeight < 48) return null;
  const preview = { x: Math.max(areaLeft + 8, Math.min(areaRight - width - 8, right - width)), y: below ? bottom + 48 : selection.y - previewHeight - 48, width, height: previewHeight };
  return { viewport, auto, actions, preview };
}

export function scrollPreviewBounds(layout: ScrollCaptureLayout, visibleHeight: number): RegionRect {
  const height = Math.max(1, Math.min(layout.preview.height, visibleHeight));
  return { ...layout.preview, y: layout.preview.y + layout.preview.height - height, height };
}

const MP4_BRANDS = new Set([
  '3gp4', '3gp5', '3gp6', '3gp7', '3gp8', '3gp9', 'avc1', 'av01', 'dash',
  'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso8', 'iso9', 'isom', 'M4V ',
  'mmp4', 'MP4 ', 'mp41', 'mp42', 'MSNV',
]);
const NON_VIDEO_ISO_BRANDS = new Set(['qt  ', 'M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B ']);

function isValidMp4Bytes(raw: Uint8Array): boolean {
  if (raw.length < 16 || raw[4] !== 0x66 || raw[5] !== 0x74 || raw[6] !== 0x79 || raw[7] !== 0x70) return false;
  const declaredSize = (((raw[0] << 24) >>> 0) | (raw[1] << 16) | (raw[2] << 8) | raw[3]);
  if (declaredSize < 16 || declaredSize > raw.length || (declaredSize - 16) % 4 !== 0) return false;
  const brands = [String.fromCharCode(raw[8], raw[9], raw[10], raw[11])];
  for (let offset = 16; offset + 4 <= declaredSize; offset += 4) {
    brands.push(String.fromCharCode(raw[offset], raw[offset + 1], raw[offset + 2], raw[offset + 3]));
  }
  if (brands.some((brand) => NON_VIDEO_ISO_BRANDS.has(brand))) return false;
  return brands.some((brand) => MP4_BRANDS.has(brand));
}

export function validRecordingBytes(raw: unknown, format: unknown): raw is Uint8Array {
  if (!(raw instanceof Uint8Array) || raw.length < 16 || raw.length > MAX_RECORDING_BYTES) return false;
  if (format === 'gif') return String.fromCharCode(...raw.subarray(0, 6)) === 'GIF89a' && raw[raw.length - 1] === 0x3b;
  return format === 'mp4' && isValidMp4Bytes(raw);
}
