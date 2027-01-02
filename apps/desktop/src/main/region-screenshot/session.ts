import {
  clipboard,
  nativeImage,
  screen,
  systemPreferences,
  type Display,
  type NativeImage,
  type WebContents,
} from 'electron';
import { randomUUID } from 'node:crypto';

import { createLogger } from '../logger';
import { getResolvedMainLocale } from '../i18n.desktop';
import { onScreenshotTranslationPreferenceChanged, readScreenshotTranslationPreference, writeScreenshotTranslationPreference } from './translationPreferences';
import { isScreenshotTranslationLanguage, resolveScreenshotTranslationLanguage, type ScreenshotTranslationLanguage } from '../../shared/screenshotTranslation';
import { acquireOverlayEscape } from '../overlayEscape';
import { throwIpcError } from '../utils/ipcValidate';
import { recordingControlsBounds, scrollCaptureLayout, scrollPreviewBounds, validRecordingBytes, type ScrollCaptureLayout, type RegionCaptureBegin, type RegionCaptureCapabilities, type RegionCaptureFrame, type RegionCaptureMode, type RegionRecordingFormat } from '../../shared/regionCapture';
import { captureLiveRegion, RegionVideoCapture } from './liveCapture';
import { crossDisplayPlan, cropCrossDisplayFrame } from './crossDisplay';
import { saveRegionRecording } from './save';
import { RecordingAudioHost } from './recordingAudio';
import { isRecordingAudioOptions, type RecordingAudioError } from '../../shared/recordingAudio';
import {
  displayUnion,
  intersectRegion,
  isRegionScreenshotAction,
  normalizeRegionSelection,
  regionChromeArea,
  regionSelectionToImageCrop,
  REGION_SCREENSHOT_CHANNEL,
  validateRegionBitmap,
  type RegionRect,
  type RegionScreenshotAction,
  type RegionScreenshotBegin,
  type CrossDisplayFrame,
  type RegionScreenshotBitmap,
  type RegionScreenshotComposeTarget,
  type RegionScreenshotWindow,
  type RegionScreenshotHit,
} from '../../shared/regionScreenshot';
import { hideScreenshotOverlay, showScreenshotOverlay, type OverlayPool, type OverlayWindow } from './overlays';
import { x11CoordinateMapping, type SnapshotHelper, type SnapshotWindow, type X11CoordinateMapping } from './snapshotHost';

export { x11CoordinateMapping, type X11CoordinateMapping };

const log = createLogger('region-screenshot:session');

const REVEAL_FALLBACK_MS = 1500;
const MAX_COLOR_TEXT = 64;
const MAX_CROSS_DISPLAY_EDIT_LENGTH = 8_388_608;

export interface DisplayCapture {
  display: Display;
  previewProfile?: Uint8Array<ArrayBuffer>;
  image: NativeImage;
}

export interface RegionScreenshotResult {
  translationLanguage?: ScreenshotTranslationLanguage;
  ownerScope?: string;
  composerTarget?: RegionScreenshotComposeTarget | null;
  action: RegionScreenshotAction;
  image: NativeImage;
  display: Display;
  selection: RegionRect;
}

interface Member {
  overlay: OverlayWindow;
  capture: DisplayCapture;
  painted: boolean;
}

export interface RegionScreenshotSessionDeps {
  pool: OverlayPool;
  captures: readonly DisplayCapture[];
  helper: SnapshotHelper;
  windows: readonly SnapshotWindow[];
  lastRegions: ReadonlyMap<number, RegionRect>;
  topInsets?: ReadonlyMap<number, number>;
  onBeforeResultClose?: (action: RegionScreenshotAction) => void;
  onResult: (result: RegionScreenshotResult) => void;
  openEditor?: (image: RegionScreenshotBitmap, display: Display, selection: RegionRect) => boolean;
  openRecording?: (bytes: Uint8Array<ArrayBuffer>, format: RegionRecordingFormat, display: Display) => boolean;
  onClosed: () => void;
  onRevealed?: () => void;
}

function toGlobalDip(
  [left, top, right, bottom]: SnapshotWindow['rect'],
  x11: X11CoordinateMapping | null,
): RegionRect {
  const rect = { x: left, y: top, width: right - left, height: bottom - top };
  if (process.platform === 'win32') return screen.screenToDipRect(null, rect);
  if (process.platform === 'linux' && x11) {
    return {
      x: left / x11.scale + x11.x,
      y: top / x11.scale + x11.y,
      width: rect.width / x11.scale,
      height: rect.height / x11.scale,
    };
  }
  return rect;
}

function toPhysicalPoint(
  point: { x: number; y: number },
  x11: X11CoordinateMapping | null,
): { x: number; y: number } {
  if (process.platform === 'win32') return screen.dipToScreenPoint(point);
  if (process.platform === 'linux' && x11) {
    return { x: (point.x - x11.x) * x11.scale, y: (point.y - x11.y) * x11.scale };
  }
  return point;
}

function toLocal(rect: RegionRect, display: Display): RegionRect {
  return { ...rect, x: rect.x - display.bounds.x, y: rect.y - display.bounds.y };
}

export class RegionScreenshotSession {
  readonly token = randomUUID();
  private readonly members = new Map<number, Member>();
  private closed = false;
  private releaseTranslationPreference: (() => void) | null = null;
  private handedToEditor = false;
  private exporting = false;
  private selectionOwner: Member | null = null;
  private crossSelection: ReturnType<typeof crossDisplayPlan> = null;
  private crossFrameOwner: Member | null = null;
  private videoCapture: RegionVideoCapture | null = null;
  private audioCapture: RecordingAudioHost | null = null;
  private recordingControls: RegionRect | null = null;
  private draggingControls = false;
  private live: { member: Member; selection: RegionRect; mode: RegionCaptureMode; sampling: boolean; lastSample: number; recordingStarted: boolean; editing: boolean; layout: ScrollCaptureLayout | null; autoScrollAvailable: boolean; automatic: boolean; target: SnapshotWindow | null; targetResolved: boolean; targetLookup: Promise<SnapshotWindow | null> | null; ignoring: boolean; previewHeight: number } | null = null;
  private scrollPointerTimer: ReturnType<typeof setInterval> | null = null;
  private revealTimer: ReturnType<typeof setTimeout> | null = null;
  private revealed = false;
  private releaseEscapeShortcut: (() => void) | null = null;
  private readonly onDisplaysChanged = () => {
    log.info('displays changed during screenshot, cancelling');
    this.close();
  };
  private readonly onDisplayMetricsChanged = (
    _event: Electron.Event,
    _display: Display,
    metrics: string[],
  ) => {
    if (metrics.some((metric) => ['bounds', 'scaleFactor', 'rotation'].includes(metric)))
      this.onDisplaysChanged();
  };

  private readonly x11: X11CoordinateMapping | null;
  private readonly windows: readonly SnapshotWindow[];

  constructor(private readonly deps: RegionScreenshotSessionDeps) {
    this.x11 = process.platform === 'linux' ? x11CoordinateMapping(screen.getAllDisplays()) : null;
    this.windows = process.platform === 'linux' && !this.x11 ? [] : deps.windows;
    if (process.platform === 'linux' && !this.x11 && deps.windows.length > 0) {
      log.info('mixed X11 display scaling, window snapping and auto scroll disabled');
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get hasEditor(): boolean { return this.handedToEditor; }

  setLocale(locale: string): void {
    if (this.closed) return;
    for (const { overlay } of this.members.values()) {
      if (!overlay.window.isDestroyed()) overlay.window.webContents.send(
        REGION_SCREENSHOT_CHANNEL.LOCALE_CHANGED, { token: this.token, locale });
    }
  }

  async open(): Promise<boolean> {
    this.releaseTranslationPreference = onScreenshotTranslationPreferenceChanged((preference) => {
      if (this.closed) return;
      for (const { overlay } of this.members.values()) {
        if (!overlay.window.isDestroyed()) overlay.window.webContents.send(
          REGION_SCREENSHOT_CHANNEL.TRANSLATION_LANGUAGE_CHANGED, { token: this.token, preference });
      }
    });
    screen.on('display-added', this.onDisplaysChanged);
    screen.on('display-removed', this.onDisplaysChanged);
    screen.on('display-metrics-changed', this.onDisplayMetricsChanged);
    const cursor = screen.getCursorScreenPoint();
    const prepared = await Promise.all(this.deps.captures.map(async (capture) => {
      if (this.closed) return null;
      const overlay = this.deps.pool.ensure(capture.display);
      if (!overlay || !(await this.deps.pool.waitForShell(overlay))) return null;
      return { overlay, capture };
    }));
    if (this.closed) return false;
    for (const member of prepared) {
      if (!member || member.overlay.window.isDestroyed()) continue;
      const { overlay, capture } = member;
      this.members.set(overlay.window.webContents.id, { overlay, capture, painted: false });
    }
    if (this.members.size === 0) {
      log.warn('no overlay became ready');
      this.close();
      return false;
    }
    for (const { overlay, capture } of this.members.values()) {
      const { window } = overlay;
      window.setOpacity(0);
      window.setBounds(capture.display.bounds, false);
      showScreenshotOverlay(window);
      window.setBounds(capture.display.bounds, false);
    }
    this.revealTimer = setTimeout(() => this.reveal(), REVEAL_FALLBACK_MS);
    this.holdEscape();
    for (const { overlay, capture } of this.members.values()) {
      overlay.window.webContents.send(
        REGION_SCREENSHOT_CHANNEL.BEGIN,
        this.beginPayload(capture, getResolvedMainLocale(), cursor),
      );
    }
    return true;
  }

  private holdEscape(): void {
    if (this.closed || this.releaseEscapeShortcut || this.live?.recordingStarted) return;
    try {
      this.releaseEscapeShortcut = acquireOverlayEscape(() => {
        const focused = [...this.members.values()].find(
          ({ overlay }) => !overlay.window.isDestroyed() && overlay.window.isFocused(),
        );
        if (!focused) {
          this.close();
          return;
        }
        focused.overlay.window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        focused.overlay.window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      }, 10);
    } catch (error) {
      log.warn('temporary Escape registration failed', { error });
    }
  }

  private beginPayload(
    capture: DisplayCapture,
    locale: string,
    cursor: Electron.Point,
  ): RegionScreenshotBegin {
    const { display, image } = capture;
    const local = { x: cursor.x - display.bounds.x, y: cursor.y - display.bounds.y };
    const cursorOnDisplay =
      local.x >= 0 &&
      local.y >= 0 &&
      local.x < display.bounds.width &&
      local.y < display.bounds.height;
    const size = image.getSize();
    const viewport = { width: display.bounds.width, height: display.bounds.height };
    const windows: RegionScreenshotWindow[] = [];
    this.windows.forEach((window, id) => {
      const rect = intersectRegion(toLocal(toGlobalDip(window.rect, this.x11), display), viewport);
      if (rect) windows.push({ id, rect,
        ...(window.snapRects ? { snapRects: window.snapRects
          .map((region) => intersectRegion(toLocal(toGlobalDip(region, this.x11), display), viewport))
          .filter((region): region is RegionRect => region !== null) } : {}),
      });
    });
    const bitmap = image.toBitmap();
    return {
      token: this.token,
      locale,
      translationPreference: readScreenshotTranslationPreference(),
      viewport,
      displayBounds: this.members.size > 1 ? display.bounds : undefined,
      desktopBounds: this.members.size > 1
        ? toLocal(displayUnion([...this.members.values()].map(m => m.capture.display.bounds)), display)
        : undefined,
      previewProfile: capture.previewProfile,
      scaleFactor: display.scaleFactor,
      frame: {
        width: size.width,
        height: size.height,
        data: new Uint8Array(
          bitmap.buffer,
          bitmap.byteOffset,
          bitmap.byteLength,
        ) as Uint8Array<ArrayBuffer>,
      },
      windows,
      lastRegion: this.deps.lastRegions.get(display.id) ?? null,
      cursor: cursorOnDisplay ? local : null,
      safeArea: this.chromeArea(display),
    };
  }

  private chromeArea(display: Display): RegionRect {
    return regionChromeArea(display.bounds, display.workArea ?? display.bounds, this.deps.topInsets?.get(display.id) ?? 0);
  }

  private member(
    sender: WebContents,
    frame: Electron.WebFrameMain | null,
    token: unknown,
  ): Member | null {
    if (this.closed || token !== this.token) return null;
    const member = this.members.get(sender.id);
    if (!member || member.overlay.window.isDestroyed()) return null;
    if (!frame || frame !== sender.mainFrame) return null;
    return member;
  }

  owns(overlay: OverlayWindow): boolean {
    return [...this.members.values()].some((m) => m.overlay === overlay);
  }

  painted(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown): void {
    const member = this.member(sender, frame, token);
    if (!member) return;
    member.painted = true;
    if (this.live?.editing && this.live.member === member) {
      member.overlay.window.setOpacity(1);
      member.overlay.window.focus();
      return;
    }
    if ([...this.members.values()].every((m) => m.painted)) this.reveal();
  }

  focused(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown): void {
    if (!this.member(sender, frame, token)) return;
  }

  selectionStarted(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown): void {
    const member = this.member(sender, frame, token);
    if (!member || this.live || this.exporting) return;
    this.selectOnly(member);
  }

  private selectOnly(member: Member): void {
    this.selectionOwner = member;
    this.crossSelection = null;
    this.crossFrameOwner = null;
    for (const other of this.members.values()) {
      if (other !== member && !other.overlay.window.isDestroyed()) {
        other.overlay.window.webContents.send(REGION_SCREENSHOT_CHANNEL.CLEAR);
      }
    }
  }

  crossDisplay(
    sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, update: unknown,
  ): boolean | CrossDisplayFrame {
    const member = this.member(sender, frame, token);
    if (!member || this.live || this.exporting || !this.revealed || !update || typeof update !== 'object') return false;
    const { kind, rect, data } = update as Record<string, unknown>;
    const current = this.crossSelection;
    const participant = current?.parts.some(part => part.capture === member.capture);
    if (member !== this.selectionOwner && !participant) return false;
    if (kind === 'frame') {
      if (!current || !participant) return false;
      try {
        const image = cropCrossDisplayFrame(current);
        if (!image) return false;
        this.crossFrameOwner = member;
        return image;
      } catch {
        log.warn('cross-display screenshot failed');
        return false;
      }
    }
    if ((kind === 'select' || kind === 'edits') &&
      (typeof data !== 'string' || !data.length || data.length > MAX_CROSS_DISPLAY_EDIT_LENGTH)) return false;
    const origin = member.capture.display.bounds;
    const editsFor = ({ display }: DisplayCapture) => ({
      data, offset: { x: origin.x - display.bounds.x, y: origin.y - display.bounds.y },
    });
    const members = [...this.members.values()].filter(m => m.painted && !m.overlay.window.isDestroyed());
    if (kind === 'edits') {
      if (!participant) return false;
      for (const { overlay, capture } of members) {
        if (capture === member.capture || !current?.parts.some(part => part.capture === capture)) continue;
        overlay.window.webContents.send(REGION_SCREENSHOT_CHANNEL.CROSS_PREVIEW, { token, kind, ...editsFor(capture) });
      }
      return true;
    }
    if (kind === 'clear') {
      this.selectOnly(member);
      return true;
    }
    if (kind !== 'preview' && kind !== 'select') return false;
    const plan = crossDisplayPlan(member.capture, members.map(m => m.capture), rect);
    if (!plan) return false;
    const primary = plan.parts.reduce((a, b) =>
      a.local.width * a.local.height >= b.local.width * b.local.height ? a : b);
    const transfer = kind === 'select' && !plan.parts.some(part => part.capture === member.capture);
    const owner = transfer ? members.find(m => m.capture === primary.capture) : member;
    if (!owner) return false;
    if (kind === 'select' && plan.parts.length === 1) {
      owner.overlay.window.webContents.send(REGION_SCREENSHOT_CHANNEL.CROSS_PREVIEW, {
        token, kind: 'single', rect: primary.local, ...editsFor(owner.capture),
      });
      this.selectOnly(owner);
      owner.overlay.window.focus();
      return true;
    }
    this.crossSelection = kind === 'select' ? plan : null;
    this.crossFrameOwner = null;
    this.selectionOwner = owner;
    for (const { overlay, capture } of members) {
      if (!plan.parts.some(part => part.capture === capture)) {
        if (capture !== member.capture) overlay.window.webContents.send(REGION_SCREENSHOT_CHANNEL.CLEAR);
        continue;
      }
      overlay.window.webContents.send(REGION_SCREENSHOT_CHANNEL.CROSS_PREVIEW, {
        token, kind, rect: toLocal(plan.rect, capture.display), size: plan.size,
        controls: primary.capture === capture, local: member.capture === capture,
        ...(kind === 'select' && member.capture !== capture && editsFor(capture)),
      });
    }
    if (transfer) {
      member.overlay.window.webContents.send(REGION_SCREENSHOT_CHANNEL.CLEAR);
      owner.overlay.window.focus();
    }
    return true;
  }

  private excludedOverlayIds(): number[] {
    if (process.platform !== 'darwin' && process.platform !== 'linux') return [];
    const ids: number[] = [];
    for (const { overlay } of this.members.values()) {
      if (overlay.window.isDestroyed()) continue;
      const fromMedia = Number(overlay.window.getMediaSourceId?.().split(':')[1]);
      if (Number.isSafeInteger(fromMedia) && fromMedia > 0) {
        ids.push(fromMedia);
        continue;
      }
      if (process.platform === 'linux') {
        const handle = overlay.window.getNativeWindowHandle?.();
        if (handle && handle.length >= 4) {
          const xid = handle.readUInt32LE(0);
          if (xid > 0) ids.push(xid);
        }
      }
    }
    return ids;
  }

  async elementsAt(
    sender: WebContents,
    frame: Electron.WebFrameMain | null,
    token: unknown,
    windowId: unknown,
    x: unknown,
    y: unknown,
  ): Promise<RegionScreenshotHit | null> {
    const member = this.member(sender, frame, token);
    if (!member || !Number.isInteger(windowId)) return null;
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x + y)) return null;
    if (!this.windows[windowId as number]) return null;
    const { display } = member.capture;
    if (x < 0 || y < 0 || x >= display.bounds.width || y >= display.bounds.height) return null;
    const global = { x: x + display.bounds.x, y: y + display.bounds.y };
    const point = toPhysicalPoint(global, this.x11);
    const excluded = this.excludedOverlayIds();
    const window = await this.deps.helper.windowAt(this.windows, point.x, point.y, excluded);
    if (this.closed) return null;
    if (!window) return { window: null, rects: [] };
    const hit = await this.deps.helper.elements(window, point.x, point.y);
    if (this.closed) return null;
    return {
      window: { id: this.windows.indexOf(window), rect: toLocal(toGlobalDip(window.rect, this.x11), display) },
      rects: hit.rects.map((rect) => toLocal(toGlobalDip(rect, this.x11), display)),
      ...(hit.preferredRect ? { preferredRect: toLocal(toGlobalDip(hit.preferredRect, this.x11), display) } : {}),
    };
  }

  copyText(
    sender: WebContents,
    frame: Electron.WebFrameMain | null,
    token: unknown,
    text: unknown,
  ) {
    if (!this.member(sender, frame, token)) return;
    if (typeof text !== 'string' || text.length === 0 || text.length > MAX_COLOR_TEXT) return;
    clipboard.writeText(text);
  }

  cancel(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown): void {
    if (this.member(sender, frame, token)) this.close();
  }

  private helperAvailable(): boolean {
    return typeof this.deps.helper.isAvailable === 'function' ? this.deps.helper.isAvailable() : true;
  }

  startLive(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, mode: unknown, rawSelection: unknown): RegionCaptureBegin | null {
    const member = this.member(sender, frame, token);
    if (!member || this.live || this.exporting || typeof mode !== 'string' || !['scroll', 'video', 'gif'].includes(mode)) return null;
    const { display, image } = member.capture;
    const selection = normalizeRegionSelection(rawSelection, display.bounds, display.scaleFactor);
    if (!selection || selection.width < 32 || selection.height < 32) return null;
    const area = this.chromeArea(display);
    const layout = mode === 'scroll' ? scrollCaptureLayout(selection, display.bounds, area) : null;
    const controls = mode === 'scroll' ? null : recordingControlsBounds(selection, display.bounds, false, undefined, area);
    if (!layout && !controls) return null;
    const size = image.getSize();
    const mapping = regionSelectionToImageCrop(selection, display.bounds, size, display.scaleFactor);
    if (!mapping) return null;
    const crop = image.crop(mapping.crop).resize(mapping.output);
    const croppedSize = crop.getSize();
    if (croppedSize.width * croppedSize.height > 32_000_000) return null;
    const helperReady = this.helperAvailable();
    const center = { x: display.bounds.x + selection.x + selection.width / 2, y: display.bounds.y + selection.y + selection.height / 2 };
    const physical = toPhysicalPoint(center, this.x11);
    const target = helperReady
      ? (this.windows.find(({ rect }) => physical.x >= rect[0] && physical.x < rect[2] && physical.y >= rect[1] && physical.y < rect[3]) ?? null)
      : null;
    const capabilities: RegionCaptureCapabilities = {
      autoScroll: mode === 'scroll' && helperReady && Boolean(target),
      keys: mode !== 'scroll' && helperReady,
    };
    this.live = { member, selection, mode: mode as RegionCaptureMode, sampling: false, lastSample: 0, recordingStarted: false, editing: false, layout, autoScrollAvailable: capabilities.autoScroll, automatic: false, target, targetResolved: process.platform !== 'darwin' && process.platform !== 'linux', targetLookup: null, ignoring: false, previewHeight: layout ? Math.min(layout.preview.height, Math.ceil(croppedSize.height * layout.preview.width / croppedSize.width)) : 0 };
    if (process.platform === 'linux' && capabilities.autoScroll) {
      const excluded = this.excludedOverlayIds();
      this.live.targetLookup = this.deps.helper.scrollTarget(
        this.windows,
        Math.round(physical.x),
        Math.round(physical.y),
        ...(excluded.length > 0 ? [excluded] : []),
      ).catch(() => null);
    }
    for (const other of this.members.values()) {
      if (other === member) continue;
      hideScreenshotOverlay(other.overlay.window);
    }
    this.recordingControls = controls;
    if (process.platform !== 'darwin') member.overlay.window.blur();
    this.updateScrollHitTest();
    this.scrollPointerTimer = setInterval(() => this.updateScrollHitTest(), 30);
    return { mode: mode as RegionCaptureMode, selection, first: { ...croppedSize, data: new Uint8Array(crop.toBitmap()) }, capabilities, ...(layout ? { scrollLayout: layout } : {}), ...(controls ? { recordingLayout: { viewport: display.bounds, controls, area } } : {}) };
  }

  updateRecordingControls(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, expanded: unknown, point: unknown, dragging: unknown): RegionRect | null {
    const member = this.member(sender, frame, token), live = this.live;
    if (!member || !live || live.member !== member || live.mode === 'scroll' || typeof expanded !== 'boolean' || typeof dragging !== 'boolean') return null;
    let position: { x: number; y: number } | undefined;
    if (point !== undefined) {
      if (!point || typeof point !== 'object') return null;
      const { x, y } = point as Record<string, unknown>;
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      position = { x, y };
    }
    const { display } = member.capture;
    const controls = recordingControlsBounds(live.selection, display.bounds, expanded, position, this.chromeArea(display));
    if (!controls) return null;
    this.recordingControls = controls;
    this.draggingControls = dragging;
    this.updateScrollHitTest();
    return controls;
  }

  previewRecording(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, bytes: unknown, format: unknown): boolean {
    const member = this.member(sender, frame, token), live = this.live;
    if (!member || !live || live.member !== member || this.exporting || live.mode === 'scroll') return false;
    const expected = live.mode === 'gif' ? 'gif' : 'mp4';
    if (format !== expected || !validRecordingBytes(bytes, format)) return false;
    const clip = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? new Uint8Array(bytes.buffer)
      : new Uint8Array(bytes);
    if (!this.deps.openRecording?.(clip, expected, member.capture.display)) return false;
    this.handedToEditor = true;
    this.close();
    return true;
  }

  private updateScrollHitTest(): void {
    const live = this.live;
    if (!live || (!live.layout && !this.recordingControls) || live.editing || live.sampling || this.closed) return;
    const point = screen.getCursorScreenPoint();
    const { bounds } = live.member.capture.display;
    const x = point.x - bounds.x, y = point.y - bounds.y;
    const areas = live.layout
      ? [scrollPreviewBounds(live.layout, live.previewHeight), ...(live.autoScrollAvailable ? [live.layout.auto] : []), live.layout.actions]
      : [this.recordingControls!];
    const interactive = this.draggingControls || areas.some((r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
    if (live.ignoring === !interactive) return;
    live.ignoring = !interactive;
    live.member.overlay.window.setIgnoreMouseEvents(!interactive, { forward: true });
  }

  autoScroll(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, enabled: unknown): boolean | 'accessibility' {
    const member = this.member(sender, frame, token);
    const live = this.live;
    if (!member || !live || live.member !== member || live.mode !== 'scroll' || live.editing || this.exporting || typeof enabled !== 'boolean') return false;
    if (enabled && (!live.autoScrollAvailable || !live.target || !this.helperAvailable())) return false;
    if (enabled && process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) {
      systemPreferences.isTrustedAccessibilityClient(true);
      return 'accessibility';
    }
    live.automatic = enabled;
    return true;
  }

  private stopScrolling(): void {
    if (this.scrollPointerTimer) clearInterval(this.scrollPointerTimer);
    this.scrollPointerTimer = null;
    if (this.live) {
      this.live.automatic = false;
      if (!this.live.member.overlay.window.isDestroyed()) this.live.member.overlay.window.setIgnoreMouseEvents(false);
    }
  }

  async liveFrame(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, showKeys: unknown, previewHeight?: unknown): Promise<RegionCaptureFrame | null> {
    const member = this.member(sender, frame, token);
    const live = this.live;
    if (!member || !live || live.member !== member || live.editing || live.sampling || this.exporting || Date.now() - live.lastSample < (live.mode === 'video' ? 25 : 80)) return null;
    if (live.layout && typeof previewHeight === 'number' && Number.isFinite(previewHeight)) live.previewHeight = Math.max(1, Math.min(live.layout.preview.height, Math.ceil(previewHeight)));
    live.sampling = true;
    live.lastSample = Date.now();
    if (live.mode !== 'scroll') {
      live.recordingStarted = true;
      this.releaseEscape();
    }
    try {
      const [image, keys] = await Promise.all([
        live.mode === 'scroll'
          ? captureLiveRegion(member.capture.display, live.selection, live.mode, this.deps.helper)
          : (this.videoCapture ??= new RegionVideoCapture(this.deps.helper)).frame(member.capture.display, live.selection, live.mode),
        showKeys === true && live.mode !== 'scroll'
          ? (this.helperAvailable() ? this.deps.helper.keys() : Promise.resolve(null))
          : Promise.resolve([]),
      ]);
      if (this.closed || this.live !== live || live.editing) return null;
      if (live.automatic && live.target) {
        const { display } = member.capture;
        const center = { x: display.bounds.x + live.selection.x + live.selection.width / 2, y: display.bounds.y + live.selection.y + live.selection.height / 2 };
        const point = toPhysicalPoint(center, this.x11);
        const excluded = process.platform === 'linux' ? this.excludedOverlayIds() : [];
        member.overlay.window.setIgnoreMouseEvents(true, { forward: true });
        live.ignoring = true;
        if (!live.targetResolved) {
          const target = await (live.targetLookup ?? this.deps.helper.scrollTarget(
            this.windows,
            Math.round(point.x),
            Math.round(point.y),
            ...(excluded.length > 0 ? [excluded] : []),
          ));
          if (this.closed || this.live !== live || live.editing) return null;
          if (target) {
            live.target = target;
            live.targetResolved = true;
          } else {
            live.automatic = false;
          }
        }
        if (live.automatic) {
          const ok = await this.deps.helper.scroll(
            live.target,
            Math.round(point.x),
            Math.round(point.y),
            -Math.max(1, Math.min(120, Math.floor(live.selection.height / 5))),
            ...(excluded.length > 0 ? [excluded] : []),
          );
          if (this.closed || this.live !== live || live.editing) return null;
          if (!ok) live.automatic = false;
        }
        this.updateScrollHitTest();
      }
      const point = screen.getCursorScreenPoint();
      const x = point.x - member.capture.display.bounds.x - live.selection.x;
      const y = point.y - member.capture.display.bounds.y - live.selection.y;
      return { image, keys, autoScrolling: live.automatic, cursor: x >= 0 && y >= 0 && x < live.selection.width && y < live.selection.height ? { x: x * image.width / live.selection.width, y: y * image.height / live.selection.height } : null };
    } catch {
      throwIpcError('INTERNAL', 'Screen capture failed');
    } finally { live.sampling = false; this.updateScrollHitTest(); }
  }

  restoreEditor(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, rawImage: unknown): boolean {
    const member = this.member(sender, frame, token);
    if (!member || !this.live || this.live.member !== member || this.live.mode !== 'scroll' || this.live.editing || this.exporting) return false;
    const image = validateRegionBitmap(rawImage, {
      width: Math.ceil(this.live.selection.width * member.capture.display.scaleFactor) + 2,
      height: 32768,
    });
    if (!image || image.width * image.height > 32_000_000) return false;
    if (!this.deps.openEditor?.(image, member.capture.display, this.live.selection)) return false;
    this.handedToEditor = true;
    this.close();
    return true;
  }

  holdCapture(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown): void {
    const member = this.member(sender, frame, token);
    if (member && this.live?.member === member) {
      this.live.automatic = false;
      this.videoCapture?.stop();
    }
  }

  async startAudio(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, options: unknown): Promise<RecordingAudioError | null> {
    const member = this.member(sender, frame, token);
    if (!member || this.live?.member !== member || this.live.mode !== 'video') return throwIpcError('PERMISSION_DENIED', 'Invalid recording');
    if (!isRecordingAudioOptions(options)) return throwIpcError('INVALID_ARGUMENT', 'Invalid audio options');
    this.audioCapture?.stop(); this.audioCapture = null;
    if (!options.system && !options.microphone) return null;
    const audio = new RecordingAudioHost(options, member.capture.display.id);
    this.audioCapture = audio;
    try {
      await audio.start();
      if (this.closed || this.audioCapture !== audio) { audio.stop(); return 'audioFailed'; }
      return null;
    } catch (error) {
      audio.stop();
      if (this.audioCapture === audio) this.audioCapture = null;
      return error instanceof Error && (error.message === 'systemAudioFailed' || error.message === 'microphoneFailed') ? error.message : 'audioFailed';
    }
  }

  readAudio(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown): Uint8Array {
    const member = this.member(sender, frame, token);
    if (!member || this.live?.member !== member || this.live.mode !== 'video' || !this.audioCapture) return throwIpcError('PERMISSION_DENIED', 'Invalid recording');
    return this.audioCapture.read();
  }

  stopAudio(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown): void {
    const member = this.member(sender, frame, token);
    if (!member || this.live?.member !== member) return;
    this.audioCapture?.stop(); this.audioCapture = null;
  }

  async saveRecording(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, bytes: unknown, format: unknown): Promise<boolean> {
    const member = this.member(sender, frame, token);
    if (!member || !this.live || this.live.member !== member || this.exporting) return false;
    const expected = this.live.mode === 'gif' ? 'gif' : this.live.mode === 'video' ? 'mp4' : null;
    if (!expected || format !== expected || !validRecordingBytes(bytes, format)) return false;
    this.exporting = true;
    this.releaseEscape();
    try { return await saveRegionRecording(bytes, expected); }
    finally { this.exporting = false; this.holdEscape(); }
  }

  abandon(sender: WebContents, frame: Electron.WebFrameMain | null): void {
    if (this.closed || !frame || frame !== sender.mainFrame) return;
    if (!this.members.has(sender.id)) return;
    log.warn('overlay lost its session state, closing screenshot');
    this.close();
  }

  async setTranslationLanguage(sender: WebContents, frame: Electron.WebFrameMain | null, token: unknown, value: unknown): Promise<boolean> {
    if (!this.member(sender, frame, token) || this.exporting) return false;
    await writeScreenshotTranslationPreference(value);
    if (!this.member(sender, frame, token) || this.exporting) return false;
    return true;
  }

  export(
    sender: WebContents,
    frame: Electron.WebFrameMain | null,
    token: unknown,
    raw: unknown,
  ): boolean {
    const member = this.member(sender, frame, token);
    if (!member || this.exporting || !raw || typeof raw !== 'object') return false;
    const { action, selection: rawSelection, image: rawImage, translationLanguage } = raw as Record<string, unknown>;
    if (!isRegionScreenshotAction(action)) return false;
    if (translationLanguage !== undefined && !isScreenshotTranslationLanguage(translationLanguage)) return false;
    const { display } = member.capture;
    const { width, height } = display.bounds;
    const cross = this.crossSelection;
    if (cross && this.crossFrameOwner !== member) return false;
    const selection = cross ? toLocal(cross.rect, display) : normalizeRegionSelection(
      rawSelection,
      { width, height },
      display.scaleFactor,
    );
    if (!selection) return false;
    const frameSize = member.capture.image.getSize();
    const limit = {
      width: Math.ceil(Math.max(width * display.scaleFactor, frameSize.width)) + 2,
      height: Math.ceil(Math.max(height * display.scaleFactor, frameSize.height)) + 2,
    };
    const isLong = this.live?.mode === 'scroll' && this.live.member === member;
    const bitmap = validateRegionBitmap(rawImage, cross?.size ?? (isLong ? { width: limit.width, height: 32768 } : limit));
    if (!bitmap || (cross && (bitmap.width !== cross.size.width || bitmap.height !== cross.size.height))) return false;
    if (bitmap.width * bitmap.height > 32_000_000) return false;
    const image = nativeImage.createFromBitmap(
      Buffer.from(bitmap.data.buffer, bitmap.data.byteOffset, bitmap.data.byteLength),
      { width: bitmap.width, height: bitmap.height, scaleFactor: 1 },
    );
    if (image.isEmpty()) return false;
    const target = action === 'translate'
      ? resolveScreenshotTranslationLanguage(readScreenshotTranslationPreference(), getResolvedMainLocale()) : undefined;
    this.exporting = true;
    log.info('screenshot exported', { action, width: bitmap.width, height: bitmap.height });
    this.deps.onBeforeResultClose?.(action);
    this.close();
    this.deps.onResult({ action, image, display, selection, ...(target ? { translationLanguage: target } : {}) });
    return true;
  }

  private reveal(): void {
    if (this.closed || this.revealed) return;
    this.revealed = true;
    if (this.revealTimer) {
      clearTimeout(this.revealTimer);
      this.revealTimer = null;
    }
    for (const [id, member] of [...this.members]) {
      if (member.painted) continue;
      log.warn('overlay did not paint in time; hiding it', {
        displayId: member.capture.display.id,
      });
      if (!member.overlay.window.isDestroyed()) {
        member.overlay.window.webContents.send(REGION_SCREENSHOT_CHANNEL.END);
      }
      this.deps.pool.retire(member.overlay);
      this.members.delete(id);
    }
    if (this.members.size === 0) {
      this.close();
      return;
    }
    const cursor = screen.getCursorScreenPoint();
    let target: Member | null = null;
    for (const member of this.members.values()) {
      const { window } = member.overlay;
      if (window.isDestroyed()) continue;
      window.setOpacity(1);
      const { bounds } = member.capture.display;
      if (
        cursor.x >= bounds.x &&
        cursor.x < bounds.x + bounds.width &&
        cursor.y >= bounds.y &&
        cursor.y < bounds.y + bounds.height
      ) {
        target = member;
      }
    }
    const window = (target ?? [...this.members.values()][0])?.overlay.window;
    if (!window || window.isDestroyed()) return;
    window.focus();
    this.deps.onRevealed?.();
  }

  private releaseEscape(): void {
    this.releaseEscapeShortcut?.();
    this.releaseEscapeShortcut = null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.releaseTranslationPreference?.();
    this.releaseTranslationPreference = null;
    this.stopScrolling();
    this.videoCapture?.stop();
    this.videoCapture = null;
    this.audioCapture?.stop();
    this.audioCapture = null;
    this.live = null;
    if (this.revealTimer) clearTimeout(this.revealTimer);
    this.releaseEscape();
    screen.removeListener('display-added', this.onDisplaysChanged);
    screen.removeListener('display-removed', this.onDisplaysChanged);
    screen.removeListener('display-metrics-changed', this.onDisplayMetricsChanged);
    for (const { overlay } of this.members.values()) {
      const { window } = overlay;
      if (!window.isDestroyed()) window.webContents.send(REGION_SCREENSHOT_CHANNEL.END);
      this.deps.pool.release(overlay);
    }
    this.selectionOwner = null;
    this.crossSelection = null;
    this.crossFrameOwner = null;
    this.members.clear();
    this.deps.onClosed();
  }
}
