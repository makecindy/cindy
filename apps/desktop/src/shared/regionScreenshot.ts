import type { ScreenshotTranslationLanguage, ScreenshotTranslationPreference } from './screenshotTranslation';

export const REGION_SCREENSHOT_CHANNEL = {
  SET_TRANSLATION_LANGUAGE: 'region-screenshot:set-translation-language',
  TRANSLATION_LANGUAGE_CHANGED: 'region-screenshot:translation-language-changed',
  LOCALE_CHANGED: 'region-screenshot:locale-changed',
  SHELL_READY: 'region-screenshot:shell-ready',
  BEGIN: 'region-screenshot:begin',
  PAINTED: 'region-screenshot:painted',
  FOCUSED: 'region-screenshot:focused',
  CROSS_DISPLAY: 'region-screenshot:cross-display',
  CROSS_PREVIEW: 'region-screenshot:cross-preview',
  SELECTION_START: 'region-screenshot:selection-start',
  CLEAR: 'region-screenshot:clear',
  END: 'region-screenshot:end',
  ELEMENTS_AT: 'region-screenshot:elements-at',
  COPY_TEXT: 'region-screenshot:copy-text',
  EXPORT: 'region-screenshot:export',
  CANCEL: 'region-screenshot:cancel',
  ABANDON: 'region-screenshot:abandon',
} as const;

export const REGION_SCREENSHOT_EDITOR_CHANNEL = {
  SET_TRANSLATION_LANGUAGE: 'region-screenshot-editor:set-translation-language',
  TRANSLATION_LANGUAGE_CHANGED: 'region-screenshot-editor:translation-language-changed',
  LOCALE_CHANGED: 'region-screenshot-editor:locale-changed',
  READY: 'region-screenshot-editor:ready',
  BEGIN: 'region-screenshot-editor:begin',
  END: 'region-screenshot-editor:end',
  PAINTED: 'region-screenshot-editor:painted',
  CANCEL: 'region-screenshot-editor:cancel',
  MINIMIZE: 'region-screenshot-editor:minimize',
  EXPORT: 'region-screenshot-editor:export',
  ACTIVITY: 'region-screenshot-editor:activity',
  FAILED: 'region-screenshot-editor:failed',
} as const;

export const REGION_SCREENSHOT_PIN_CHANNEL = {
  SHELL_READY: 'region-screenshot-pin:shell-ready',
  INIT: 'region-screenshot-pin:init',
  PAINTED: 'region-screenshot-pin:painted',
  DRAG_START: 'region-screenshot-pin:drag-start',
  DRAG_MOVE: 'region-screenshot-pin:drag-move',
  ZOOM: 'region-screenshot-pin:zoom',
  OPACITY: 'region-screenshot-pin:opacity',
  MENU: 'region-screenshot-pin:menu',
  COMMAND: 'region-screenshot-pin:command',
  UNLOCK_HOVER: 'region-screenshot-pin:unlock-hover',
  STATE: 'region-screenshot-pin:state',
} as const;

export const REGION_SCREENSHOT_COMPOSE_CHANNEL = {
  WAKE: 'region-screenshot:compose-wake',
  TAKE: 'region-screenshot:compose-take',
  START: 'region-screenshot:compose-start',
} as const;

export interface RegionScreenshotComposeTarget {
  draftKey: string;
}

const COMPOSE_TARGET_MAX_LENGTH = 256;

export function parseRegionScreenshotComposeTarget(value: unknown): RegionScreenshotComposeTarget | null {
  if (!value || typeof value !== 'object') return null;
  const { draftKey } = value as Record<string, unknown>;
  if (typeof draftKey !== 'string' || !draftKey || draftKey.length > COMPOSE_TARGET_MAX_LENGTH) return null;
  return { draftKey };
}

export const REGION_SCREENSHOT_AI_ACTIONS = ['ask', 'attach', 'translate', 'explain', 'extract'] as const;
export type RegionScreenshotAiAction = (typeof REGION_SCREENSHOT_AI_ACTIONS)[number];
export type RegionScreenshotAction = 'copy' | 'save' | 'pin' | RegionScreenshotAiAction;

const ACTIONS: readonly string[] = ['copy', 'save', 'pin', ...REGION_SCREENSHOT_AI_ACTIONS];

export function isRegionScreenshotAction(value: unknown): value is RegionScreenshotAction {
  return typeof value === 'string' && ACTIONS.includes(value);
}

export function isRegionScreenshotAiAction(value: unknown): value is RegionScreenshotAiAction {
  return (
    typeof value === 'string' && (REGION_SCREENSHOT_AI_ACTIONS as readonly string[]).includes(value)
  );
}

export const REGION_SCREENSHOT_PIN_COMMANDS = [
  'copy',
  'save',
  'close',
  'ask',
  'unlock',
  'zoom-reset',
] as const;
export type RegionScreenshotPinCommand = (typeof REGION_SCREENSHOT_PIN_COMMANDS)[number];

export interface RegionRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RegionSize {
  width: number;
  height: number;
}

export interface RegionPoint {
  x: number;
  y: number;
}

export interface RegionScreenshotBitmap {
  width: number;
  height: number;
  data: Uint8Array<ArrayBuffer>;
}

export interface RegionScreenshotWindow {
  id: number;
  rect: RegionRect;
  snapRects?: RegionRect[];
}

export interface RegionScreenshotHit {
  window: RegionScreenshotWindow | null;
  rects: RegionRect[];
  preferredRect?: RegionRect;
}

export interface CrossDisplayFrame extends RegionSize {
  tiles: { image: RegionScreenshotBitmap; destination: RegionRect; profile?: Uint8Array<ArrayBuffer> }[];
}

export type CrossDisplayUpdate =
  | { kind: 'preview'; rect: RegionRect }
  | { kind: 'select'; rect: RegionRect; data: string }
  | { kind: 'clear' | 'frame' }
  | { kind: 'edits'; data: string };

type CrossDisplayEdits = { data: string; offset: RegionPoint };
type CrossDisplaySelection = { rect: RegionRect; size: RegionSize; controls: boolean };

export type CrossDisplayPreview = { token: string } & (
  | (CrossDisplaySelection & { kind: 'preview'; local: boolean })
  | (CrossDisplaySelection & { kind: 'select'; local: true })
  | (CrossDisplaySelection & CrossDisplayEdits & { kind: 'select'; local: false })
  | (CrossDisplayEdits & { kind: 'edits' })
  | (CrossDisplayEdits & { kind: 'single'; rect: RegionRect })
);

export function displayUnion(bounds: RegionRect[]): RegionRect {
  const x = Math.min(...bounds.map(b => b.x));
  const y = Math.min(...bounds.map(b => b.y));
  return {
    x, y,
    width: Math.max(...bounds.map(b => b.x + b.width)) - x,
    height: Math.max(...bounds.map(b => b.y + b.height)) - y,
  };
}

export interface RegionScreenshotBegin {
  displayBounds?: RegionRect;
  desktopBounds?: RegionRect;
  previewProfile?: Uint8Array<ArrayBuffer>;
  translationPreference?: ScreenshotTranslationPreference;
  token: string;
  locale: string;
  viewport: RegionSize;
  scaleFactor: number;
  frame: RegionScreenshotBitmap;
  windows: RegionScreenshotWindow[];
  lastRegion: RegionRect | null;
  cursor: RegionPoint | null;
  safeArea: RegionRect;
}

export interface RegionScreenshotExport {
  translationLanguage?: ScreenshotTranslationLanguage;
  action: RegionScreenshotAction;
  selection: RegionRect;
  image: RegionScreenshotBitmap;
}

export interface RegionScreenshotPinInit {
  locale: string;
  image: RegionScreenshotBitmap;
}

export interface RegionScreenshotPinState {
  opacity: number;
  passThrough: boolean;
  zoom: number;
}

export interface RegionScreenshotComposeRequest {
  translationLanguage?: ScreenshotTranslationLanguage;
  id: string;
  ownerStamp: import('./dataOwnerPush').DataOwnerPushStamp;
  action: RegionScreenshotAiAction;
  target?: RegionScreenshotComposeTarget;
  url: string;
  filename: string;
  bytes: number;
  width: number;
  height: number;
}

export type RegionHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export const REGION_SCREENSHOT_MAX_SIDE = 32_768;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const validScale = (scale: number) => (scale > 0 && Number.isFinite(scale) ? scale : 1);

export function snapToPixelGrid(value: number, scale: number): number {
  const s = validScale(scale);
  return Math.round(value * s) / s;
}

export function normalizeRegionSelection(
  raw: unknown,
  viewport: RegionSize,
  scale = 1,
): RegionRect | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const values = [candidate.x, candidate.y, candidate.width, candidate.height];
  if (!values.every(isFiniteNumber)) return null;
  const [x, y, width, height] = values as number[];
  const s = validScale(scale);
  const left = Math.max(0, snapToPixelGrid(Math.min(x, x + width), s));
  const top = Math.max(0, snapToPixelGrid(Math.min(y, y + height), s));
  const right = Math.min(viewport.width, snapToPixelGrid(Math.max(x, x + width), s));
  const bottom = Math.min(viewport.height, snapToPixelGrid(Math.max(y, y + height), s));
  if ((right - left) * s < 1 - 1e-6 || (bottom - top) * s < 1 - 1e-6) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function regionSelectionToImageCrop(
  selection: RegionRect,
  displaySize: RegionSize,
  imageSize: RegionSize,
  scaleFactor: number,
): { crop: RegionRect; output: RegionSize } | null {
  if (displaySize.width <= 0 || displaySize.height <= 0) return null;
  if (imageSize.width <= 0 || imageSize.height <= 0) return null;
  const sx = imageSize.width / displaySize.width;
  const sy = imageSize.height / displaySize.height;
  const left = Math.max(0, Math.round(selection.x * sx));
  const top = Math.max(0, Math.round(selection.y * sy));
  const right = Math.min(imageSize.width, Math.round((selection.x + selection.width) * sx));
  const bottom = Math.min(imageSize.height, Math.round((selection.y + selection.height) * sy));
  if (right - left < 1 || bottom - top < 1) return null;
  const crop = { x: left, y: top, width: right - left, height: bottom - top };
  const scale = validScale(scaleFactor);
  const physical = {
    width: Math.max(1, Math.round(selection.width * scale)),
    height: Math.max(1, Math.round(selection.height * scale)),
  };
  const output =
    crop.width > physical.width || crop.height > physical.height
      ? physical
      : { width: crop.width, height: crop.height };
  return { crop, output };
}

export function validateRegionBitmap(
  raw: unknown,
  max: RegionSize,
): RegionScreenshotBitmap | null {
  if (!raw || typeof raw !== 'object') return null;
  const { width, height, data } = raw as Record<string, unknown>;
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  const w = width as number;
  const h = height as number;
  if (w < 1 || h < 1 || w > max.width || h > max.height) return null;
  if (w > REGION_SCREENSHOT_MAX_SIDE || h > REGION_SCREENSHOT_MAX_SIDE) return null;
  if (!(data instanceof Uint8Array) || data.byteLength !== w * h * 4) return null;
  return { width: w, height: h, data: data as Uint8Array<ArrayBuffer> };
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

export function rectFromDrag(
  anchor: RegionPoint,
  point: RegionPoint,
  viewport: RegionSize,
  square = false,
): RegionRect {
  let x = clamp(point.x, 0, viewport.width);
  let y = clamp(point.y, 0, viewport.height);
  if (square) {
    const dirX = x >= anchor.x ? 1 : -1;
    const dirY = y >= anchor.y ? 1 : -1;
    const room = Math.min(
      dirX > 0 ? viewport.width - anchor.x : anchor.x,
      dirY > 0 ? viewport.height - anchor.y : anchor.y,
    );
    const side = Math.min(Math.max(Math.abs(x - anchor.x), Math.abs(y - anchor.y)), room);
    x = anchor.x + dirX * side;
    y = anchor.y + dirY * side;
  }
  return {
    x: Math.min(anchor.x, x),
    y: Math.min(anchor.y, y),
    width: Math.abs(x - anchor.x),
    height: Math.abs(y - anchor.y),
  };
}

export function resizeRegion(
  start: RegionRect,
  handle: RegionHandle,
  point: RegionPoint,
  viewport: RegionSize,
  square = false,
): RegionRect {
  const px = clamp(point.x, 0, viewport.width);
  const py = clamp(point.y, 0, viewport.height);
  if (square && handle.length === 2) {
    const anchor = {
      x: handle.includes('w') ? start.x + start.width : start.x,
      y: handle.includes('n') ? start.y + start.height : start.y,
    };
    return rectFromDrag(anchor, { x: px, y: py }, viewport, true);
  }
  let left = start.x;
  let top = start.y;
  let right = start.x + start.width;
  let bottom = start.y + start.height;
  if (handle.includes('w')) left = px;
  if (handle.includes('e')) right = px;
  if (handle.includes('n')) top = py;
  if (handle.includes('s')) bottom = py;
  return {
    x: Math.min(left, right),
    y: Math.min(top, bottom),
    width: Math.abs(right - left),
    height: Math.abs(bottom - top),
  };
}

export function moveRegion(
  rect: RegionRect,
  dx: number,
  dy: number,
  viewport: RegionSize,
): RegionRect {
  return {
    ...rect,
    x: clamp(rect.x + dx, 0, Math.max(0, viewport.width - rect.width)),
    y: clamp(rect.y + dy, 0, Math.max(0, viewport.height - rect.height)),
  };
}

export type RegionArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

export function isRegionArrowKey(key: string): key is RegionArrowKey {
  return key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown';
}

export function nudgeRegion(
  rect: RegionRect,
  key: RegionArrowKey,
  step: number,
  viewport: RegionSize,
  resize = false,
): RegionRect {
  const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
  const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
  if (!resize) return moveRegion(rect, dx, dy, viewport);
  return {
    ...rect,
    width: clamp(rect.width + dx, step, viewport.width - rect.x),
    height: clamp(rect.height + dy, step, viewport.height - rect.y),
  };
}

export function regionHandleAt(
  rect: RegionRect,
  point: RegionPoint,
  tolerance: number,
): RegionHandle | null {
  const { x, y } = point;
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  if (x < rect.x - tolerance || x > right + tolerance) return null;
  if (y < rect.y - tolerance || y > bottom + tolerance) return null;
  const near = (value: number, edge: number) => Math.abs(value - edge) <= tolerance;
  const vertical = near(y, rect.y) ? 'n' : near(y, bottom) ? 's' : '';
  const horizontal = near(x, rect.x) ? 'w' : near(x, right) ? 'e' : '';
  const handle = `${vertical}${horizontal}`;
  return handle ? (handle as RegionHandle) : null;
}

export function rectContains(rect: RegionRect, point: RegionPoint): boolean {
  return (
    point.x >= rect.x &&
    point.x < rect.x + rect.width &&
    point.y >= rect.y &&
    point.y < rect.y + rect.height
  );
}

const MIN_CHROME_AREA = 320;

export function regionChromeArea(bounds: RegionRect, workArea: RegionRect, topInset = 0): RegionRect {
  const whole = { x: 0, y: 0, width: bounds.width, height: bounds.height };
  const values = [bounds.x, bounds.y, bounds.width, bounds.height, workArea.x, workArea.y, workArea.width, workArea.height, topInset];
  if (!values.every(isFiniteNumber)) return whole;
  const left = clamp(workArea.x - bounds.x, 0, bounds.width);
  const right = clamp(workArea.x + workArea.width - bounds.x, 0, bounds.width);
  const top = clamp(Math.max(workArea.y - bounds.y, topInset), 0, bounds.height);
  const bottom = clamp(workArea.y + workArea.height - bounds.y, 0, bounds.height);
  if (right - left < MIN_CHROME_AREA || bottom - top < MIN_CHROME_AREA) return whole;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function clampIntoArea(point: RegionPoint, size: RegionSize, area: RegionRect): RegionPoint {
  return {
    x: Math.max(area.x, Math.min(point.x, area.x + area.width - size.width)),
    y: Math.max(area.y, Math.min(point.y, area.y + area.height - size.height)),
  };
}

export function intersectRegion(rect: RegionRect, viewport: RegionSize): RegionRect | null {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(viewport.width, rect.x + rect.width);
  const bottom = Math.min(viewport.height, rect.y + rect.height);
  if (right - left < 1 || bottom - top < 1) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function sameRegion(a: RegionRect, b: RegionRect): boolean {
  return (
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

export function topWindowAt(
  windows: readonly RegionScreenshotWindow[],
  point: RegionPoint,
): RegionScreenshotWindow | null {
  return windows.find((window) => rectContains(window.rect, point)) ?? null;
}

export function snapCandidates(
  point: RegionPoint,
  window: RegionScreenshotWindow | null,
  elements: readonly RegionRect[],
  viewport: RegionSize,
): RegionRect[] {
  const result: RegionRect[] = [];
  const push = (rect: RegionRect) => {
    const clipped = intersectRegion(rect, viewport);
    if (!clipped || !rectContains(clipped, point)) return;
    if (result.some((existing) => sameRegion(existing, clipped))) return;
    const last = result[result.length - 1];
    if (last && clipped.width * clipped.height < last.width * last.height) return;
    result.push(clipped);
  };
  for (const rect of elements) push(rect);
  if (window) push(window.rect);
  push({ x: 0, y: 0, width: viewport.width, height: viewport.height });
  return result;
}
