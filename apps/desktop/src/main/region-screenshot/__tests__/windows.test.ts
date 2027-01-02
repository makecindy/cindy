import { EventEmitter } from 'node:events';
import type { BrowserWindow, Display, NativeImage } from 'electron';
import type { SnapshotHelper } from '../snapshotHost';
import type { RegionRect, RegionScreenshotBitmap } from '../../../shared/regionScreenshot';
import type { ScreenshotTranslationPreference } from '../../../shared/screenshotTranslation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  locale: 'en',
  translationPreference: 'ui' as ScreenshotTranslationPreference,
  ownerScope: 'owner-a:1',
  boundary: false,
  invalidations: new Set<() => void>(),
  switches: new Set<string>(),
  create: vi.fn(),
  focus: vi.fn(),
  screen: new (class {
    on = vi.fn();
    removeListener = vi.fn();
    getAllDisplays = vi.fn();
    getDisplayMatching = (bounds: unknown) => ({ workArea: bounds });
    getCursorScreenPoint = () => ({ x: 20, y: 20 });
    dipToScreenPoint = (point: unknown) => point;
    screenToDipRect = (_window: unknown, rect: unknown) => rect;
  })(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  register: vi.fn<(key: string, callback: () => void) => boolean>(() => true),
  unregister: vi.fn(),
  liveCapture: vi.fn(),
  saveRecording: vi.fn(async () => true),
  translationListeners: new Set<(value: ScreenshotTranslationPreference) => void>(),
  copyRecording: vi.fn<(bytes: Uint8Array, format: string, isCurrent: () => boolean) => Promise<void>>(async () => {}),
}));
vi.mock('electron', () => ({
  app: {
    focus: mocks.focus,
    commandLine: {
      hasSwitch: (flag: string) => mocks.switches.has(flag),
      appendSwitch: (flag: string) => { mocks.switches.add(flag); },
      removeSwitch: (flag: string) => { mocks.switches.delete(flag); },
    },
  },
  clipboard: { writeImage: vi.fn(), writeText: vi.fn() },
  screen: mocks.screen,
  nativeTheme: { shouldUseDarkColors: false },
  globalShortcut: { register: mocks.register, unregister: mocks.unregister },
  systemPreferences: { isTrustedAccessibilityClient: () => true },
  nativeImage: {
    createFromBitmap: (
      data: Buffer,
      options: { width: number; height: number; scaleFactor: number },
    ) => ({
      getSize: () => ({
        width: options.width / options.scaleFactor,
        height: options.height / options.scaleFactor,
      }),
      toBitmap: () => data,
      isEmpty: () => false,
    }),
  },
  Menu: { buildFromTemplate: vi.fn() },
  ipcMain: { on: (name: string, fn: (...args: unknown[]) => unknown) => mocks.handlers.set(name, fn), handle: (name: string, fn: (...args: unknown[]) => unknown) => mocks.handlers.set(name, fn) },
}));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => mocks.ownerScope,
  isAppSessionBoundaryPending: () => mocks.boundary,
  onAppSessionInvalidated: (listener: () => void) => {
    mocks.invalidations.add(listener);
    return () => { mocks.invalidations.delete(listener); };
  },
}));
vi.mock('../pageWindow', () => ({ createScreenshotPageWindow: mocks.create }));
vi.mock('../compose', () => ({ handOffScreenshotToTask: vi.fn() }));
vi.mock('../translationPreferences', () => ({
  readScreenshotTranslationPreference: () => mocks.translationPreference,
  onScreenshotTranslationPreferenceChanged: (listener: (value: ScreenshotTranslationPreference) => void) => {
    mocks.translationListeners.add(listener);
    return () => { mocks.translationListeners.delete(listener); };
  },
  writeScreenshotTranslationPreference: vi.fn(async (value: ScreenshotTranslationPreference) => {
    mocks.translationPreference = value;
    for (const listener of mocks.translationListeners) listener(value);
    return value;
  }),
}));
vi.mock('../save', () => ({ saveScreenshotImage: vi.fn(), saveRegionRecording: mocks.saveRecording }));
vi.mock('../recordingClipboard', () => ({ copyRegionRecording: mocks.copyRecording }));
vi.mock('../liveCapture', () => ({ captureLiveRegion: mocks.liveCapture, RegionVideoCapture: class { frame = mocks.liveCapture; stop() {} } }));
vi.mock('../../i18n.desktop', () => ({ getResolvedMainLocale: () => mocks.locale, t: (key: string) => key }));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }));
import { OverlayPool, hideScreenshotOverlay, showScreenshotOverlay } from '../overlays';
import { crossDisplayPlan } from '../crossDisplay';
import { RegionScreenshotSession } from '../session';
import { writeScreenshotTranslationPreference } from '../translationPreferences';
import { acquireOverlayEscape } from '../../overlayEscape';
import { closeAllPins, openPin, registerPinIpc } from '../pins';
import { ScreenshotEditor } from '../editor';
import { RecordingPreview } from '../recordingPreview';
import { RECORDING_PREVIEW_CHANNEL as R } from '../../../shared/regionCapture';
import { REGION_SCREENSHOT_EDITOR_CHANNEL as E, REGION_SCREENSHOT_PIN_CHANNEL as P } from '../../../shared/regionScreenshot';

let nextId = 0;
function fakeWindow() {
  let destroyed = false;
  let visible = false;
  const window = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      id: ++nextId,
      mainFrame: {},
      isDestroyed: () => destroyed,
      send: vi.fn(),
      sendInputEvent: vi.fn(),
    }),
    isFocused: vi.fn(() => false),
    isMinimized: () => false, isMaximized: () => false, isFullScreen: () => false,
    setTitle: vi.fn(),
    minimize: vi.fn(),
    show: vi.fn(() => { visible = true; window.emit('show'); }),
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    getMediaSourceId: () => 'window:999:0',
    setVisibleOnAllWorkspaces: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setHiddenInMissionControl: vi.fn(),
    setBounds: vi.fn(),
    setOpacity: vi.fn(),
    setIgnoreMouseEvents: vi.fn(),
    focus: vi.fn(),
    blur: vi.fn(),
    showInactive: vi.fn(() => {
      visible = true;
      window.emit('show');
    }),
    hide: vi.fn(() => {
      visible = false;
      window.emit('hide');
    }),
    destroy: vi.fn(() => {
      destroyed = true;
      window.emit('closed');
    }),
    close: vi.fn(() => window.destroy()),
  });
  return window;
}
const display = {
  id: 1,
  bounds: { x: 0, y: 0, width: 100, height: 100 },
  scaleFactor: 2,
} as Display;
const image = {
  getSize: () => ({ width: 2, height: 2 }),
  toBitmap: () => Buffer.alloc(16),
} as NativeImage;

describe('screenshot window lifecycle', () => {
  let pool: OverlayPool;
  let windows: ReturnType<typeof fakeWindow>[];
  beforeEach(() => {
    mocks.locale = 'en';
    mocks.translationPreference = 'ui';
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.switches.clear();
    mocks.ownerScope = 'owner-a:1';
    mocks.boundary = false;
    windows = [];
    mocks.create.mockImplementation(() => {
      const window = fakeWindow();
      windows.push(window);
      return window;
    });
    mocks.screen.getAllDisplays.mockReturnValue([display]);
    pool = new OverlayPool();
  });
  afterEach(() => {
    mocks.translationListeners.clear();
    pool.destroyAll();
    closeAllPins();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('returns the corrected window in display coordinates and drops a query after the session closes', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
    const monitor = { ...display, bounds: { x: -100, y: 100, width: 100, height: 100 } } as Display;
    const overlay = pool.ensure(monitor)!;
    const owner = overlay.window.webContents;
    pool.markShellReady(owner, owner.mainFrame);
    const captured = [
      { handle: 1, pid: 1, rect: [-100, 100, 0, 200] as [number, number, number, number], snapRects: [[-100, 120, 0, 200] as [number, number, number, number]] },
      { handle: 2, pid: 2, rect: [-90, 110, -10, 190] as [number, number, number, number] },
    ];
    const hit = vi.fn(async () => captured[1]);
    const elements = vi.fn(async () => ({ rects: [[-80, 120, -50, 150]], preferredRect: [-80, 120, -50, 150] }));
    const session = new RegionScreenshotSession({ pool, captures: [{ display: monitor, image }], helper: { windowAt: hit, elements } as unknown as SnapshotHelper, windows: captured, lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn() });
    await session.open();
    const begin = vi.mocked(owner.send).mock.calls.find(([name]) => name === 'region-screenshot:begin')![1];
    expect(begin.windows[0].snapRects).toEqual([{ x: 0, y: 20, width: 100, height: 80 }]);
    await expect(session.elementsAt(owner, owner.mainFrame, session.token, 0, 25, 25)).resolves.toEqual({
      window: { id: 1, rect: { x: 10, y: 10, width: 80, height: 80 } },
      rects: [{ x: 20, y: 20, width: 30, height: 30 }],
      preferredRect: { x: 20, y: 20, width: 30, height: 30 },
    });
    expect(hit).toHaveBeenCalledWith(captured, -75, 125, [999]);
    expect(elements).toHaveBeenCalledWith(captured[1], -75, 125);
    hit.mockClear();
    await expect(session.elementsAt(owner, owner.mainFrame, 'old-token', 0, 25, 25)).resolves.toBeNull();
    await expect(session.elementsAt(owner, owner.mainFrame, session.token, 0, 125, 25)).resolves.toBeNull();
    expect(hit).not.toHaveBeenCalled();
    const pending = session.elementsAt(owner, owner.mainFrame, session.token, 0, 25, 25);
    session.cancel(owner, owner.mainFrame, session.token);
    await expect(pending).resolves.toBeNull();
    expect(elements).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['win32', false, false],
    ['win32', false, true],
    ['win32', true, false],
    ['darwin', false, false],
  ] as const)('scopes screenshot animations on %s (existing=%s, throws=%s)', (platform, existing, throws) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
    const flag = 'wm-window-animations-disabled';
    if (existing) mocks.switches.add(flag);
    for (const changeVisibility of [showScreenshotOverlay, hideScreenshotOverlay]) {
      let disabledDuringChange: boolean | undefined;
      const change = () => {
        disabledDuringChange = mocks.switches.has(flag);
        if (throws) throw new Error('window destroyed');
      };
      const window = { showInactive: change, hide: change } as BrowserWindow;
      if (throws) expect(() => changeVisibility(window)).toThrow('window destroyed');
      else changeVisibility(window);
      expect(disabledDuringChange).toBe(platform === 'win32');
      expect(mocks.switches.has(flag)).toBe(existing);
    }
  });

  it('gives macOS overlays a notch- and Dock-free chrome area for the toolbar and live controls', async () => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
    const notched = { ...display, bounds: { x: 0, y: 0, width: 1470, height: 956 }, workArea: { x: 0, y: 24, width: 1470, height: 862 }, scaleFactor: 1 } as Display;
    mocks.screen.getAllDisplays.mockReturnValue([notched]);
    const overlay = pool.ensure(notched)!;
    const owner = overlay.window.webContents;
    pool.markShellReady(owner, owner.mainFrame);
    const cropped = { getSize: () => ({ width: 400, height: 300 }), toBitmap: () => Buffer.alloc(400 * 300 * 4), resize: () => cropped };
    const source = { getSize: () => ({ width: 1470, height: 956 }), toBitmap: () => Buffer.alloc(1470 * 956 * 4), crop: () => cropped } as unknown as NativeImage;
    const helper = {} as SnapshotHelper;
    const session = new RegionScreenshotSession({ pool, captures: [{ display: notched, image: source }], helper, windows: [], lastRegions: new Map(), topInsets: new Map([[notched.id, 32]]), onClosed: vi.fn(), onResult: vi.fn() });
    await session.open();
    const begin = vi.mocked(owner.send).mock.calls.find(([name]) => name === 'region-screenshot:begin')![1];
    expect(begin.safeArea).toEqual({ x: 0, y: 32, width: 1470, height: 854 });
    session.painted(owner, owner.mainFrame, session.token);
    const selected = { x: 200, y: 300, width: 700, height: 530 };
    const live = session.startLive(owner, owner.mainFrame, session.token, 'video', selected)!;
    const controls = live.recordingLayout!.controls;
    expect(controls.y).toBeGreaterThanOrEqual(32);
    expect(controls.y + controls.height).toBeLessThanOrEqual(886);
    session.close();
  });

  it('rejects foreign live requests, drops late pixels after cancellation, and never starts key sampling by default', async () => {
    const largeDisplay = { ...display, bounds: { x: 0, y: 0, width: 1280, height: 900 }, scaleFactor: 1 };
    mocks.screen.getAllDisplays.mockReturnValue([largeDisplay]);
    const overlay = pool.ensure(largeDisplay)!;
    const owner = overlay.window.webContents;
    pool.markShellReady(owner, owner.mainFrame);
    const cropped = { getSize: () => ({ width: 400, height: 300 }), toBitmap: () => Buffer.alloc(400 * 300 * 4), resize: () => cropped };
    const source = { getSize: () => ({ width: 1280, height: 900 }), toBitmap: () => Buffer.alloc(1280 * 900 * 4), crop: () => cropped } as unknown as NativeImage;
    const keys = vi.fn(async () => ['Ctrl', 'C']);
    const session = new RegionScreenshotSession({ pool, captures: [{ display: largeDisplay, image: source }], helper: { keys } as unknown as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn() });
    await session.open();
    session.painted(owner, owner.mainFrame, session.token);
    const selected = { x: 0, y: 0, width: 400, height: 300 };
    expect(session.startLive(owner, {} as Electron.WebFrameMain, session.token, 'video', selected)).toBeNull();
    expect(session.startLive(owner, owner.mainFrame, 'stale', 'video', selected)).toBeNull();
    expect(session.startLive(owner, owner.mainFrame, session.token, 'video', selected)?.mode).toBe('video');
    let resolve!: (value: unknown) => void;
    mocks.liveCapture.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const pending = session.liveFrame(owner, owner.mainFrame, session.token, false);
    expect(await session.liveFrame(owner, owner.mainFrame, session.token, true)).toBeNull();
    session.close();
    resolve({ width: 400, height: 300, data: new Uint8Array(400 * 300 * 4) });
    expect(await pending).toBeNull();
    expect(keys).not.toHaveBeenCalled();
    expect(await session.liveFrame(owner, owner.mainFrame, session.token, true)).toBeNull();
    expect(mocks.liveCapture).toHaveBeenCalledTimes(1);
  });

  it('hands the long image to a separate editor and retires the capture overlays', async () => {
    const largeDisplay = { ...display, bounds: { x: 0, y: 0, width: 1280, height: 900 }, scaleFactor: 1 };
    mocks.screen.getAllDisplays.mockReturnValue([largeDisplay]);
    const overlay = pool.ensure(largeDisplay)!;
    const owner = overlay.window.webContents;
    pool.markShellReady(owner, owner.mainFrame);
    const crop = { getSize: () => ({ width: 400, height: 300 }), toBitmap: () => Buffer.alloc(400 * 300 * 4), resize: () => crop };
    const source = { getSize: () => ({ width: 1280, height: 900 }), toBitmap: () => Buffer.alloc(1280 * 900 * 4), crop: () => crop } as unknown as NativeImage;
    const result = vi.fn();
    const openEditor = vi.fn<(image: RegionScreenshotBitmap, display: Display, selection: RegionRect) => boolean>(() => true);
    const session = new RegionScreenshotSession({ pool, captures: [{ display: largeDisplay, image: source }], helper: {} as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: result, openEditor });
    await session.open();
    session.painted(owner, owner.mainFrame, session.token);
    const selection = { x: 0, y: 0, width: 400, height: 300 };
    session.startLive(owner, owner.mainFrame, session.token, 'scroll', selection);
    expect(windows[0].setBounds).toHaveBeenLastCalledWith(largeDisplay.bounds, false);
    expect(windows[0].setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
    const long = { width: 400, height: 1500, data: new Uint8Array(400 * 1500 * 4) };
    expect(session.restoreEditor(owner, owner.mainFrame, 'stale', long)).toBe(false);
    expect(session.restoreEditor(owner, {} as Electron.WebFrameMain, session.token, long)).toBe(false);
    expect(session.restoreEditor(owner, owner.mainFrame, session.token, { ...long, data: new Uint8Array(4) })).toBe(false);
    expect(openEditor).not.toHaveBeenCalled();
    openEditor.mockReturnValueOnce(false);
    expect(session.restoreEditor(owner, owner.mainFrame, session.token, long)).toBe(false);
    expect(session.isClosed).toBe(false);
    expect(session.restoreEditor(owner, owner.mainFrame, session.token, long)).toBe(true);
    const handedOff = openEditor.mock.calls.at(-1)!;
    expect({ width: handedOff[0].width, height: handedOff[0].height }).toEqual({ width: long.width, height: long.height });
    expect(handedOff[0].data).toBe(long.data);
    expect(handedOff[1]).toBe(largeDisplay);
    expect(handedOff[2]).toEqual(selection);
    expect(session.isClosed).toBe(true);
    expect(session.hasEditor).toBe(true);
    expect(windows[0].isVisible()).toBe(false);
    expect(await session.liveFrame(owner, owner.mainFrame, session.token, false)).toBeNull();
    expect(result).not.toHaveBeenCalled();
  });

  it.each(['darwin', 'win32'])('confines automatic scrolling to the owner on %s and stops pending input', async (platform) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
    const largeDisplay = { ...display, bounds: { x: 0, y: 0, width: 1280, height: 900 }, scaleFactor: 1 };
    mocks.screen.getAllDisplays.mockReturnValue([largeDisplay]);
    const overlay = pool.ensure(largeDisplay)!;
    const owner = overlay.window.webContents;
    pool.markShellReady(owner, owner.mainFrame);
    const bitmap = { width: 400, height: 300, data: new Uint8Array(400 * 300 * 4) };
    const crop = { getSize: () => ({ width: 400, height: 300 }), toBitmap: () => Buffer.from(bitmap.data), resize: () => crop };
    const source = { getSize: () => ({ width: 1280, height: 900 }), toBitmap: () => Buffer.alloc(1280 * 900 * 4), crop: () => crop } as unknown as NativeImage;
    const scroll = vi.fn(async () => true);
    const target = { handle: 99, pid: 1, rect: [0, 0, 1280, 900] as [number, number, number, number] };
    const scrollTarget = vi.fn(async () => target);
    const candidates = platform === 'darwin' ? [{ ...target, handle: 98, pid: 2 }, target] : [target];
    const session = new RegionScreenshotSession({ pool, captures: [{ display: largeDisplay, image: source }], helper: { scroll, scrollTarget } as unknown as SnapshotHelper, windows: candidates, lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn() });
    await session.open();
    session.painted(owner, owner.mainFrame, session.token);
    session.startLive(owner, owner.mainFrame, session.token, 'scroll', { x: 100, y: 100, width: 400, height: 300 });
    expect(session.autoScroll(owner, owner.mainFrame, 'stale', true)).toBe(false);
    expect(session.autoScroll(owner, {} as Electron.WebFrameMain, session.token, true)).toBe(false);
    expect(session.autoScroll(owner, owner.mainFrame, session.token, true)).toBe(true);
    if (platform === 'darwin') {
      let resolveTarget!: (value: typeof target) => void;
      scrollTarget.mockImplementationOnce(() => new Promise(done => { resolveTarget = done; }));
      mocks.liveCapture.mockResolvedValueOnce(bitmap);
      const resolving = session.liveFrame(owner, owner.mainFrame, session.token, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.autoScroll(owner, owner.mainFrame, session.token, false)).toBe(true);
      resolveTarget(target);
      expect((await resolving)?.autoScrolling).toBe(false);
      expect(scroll).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(session.autoScroll(owner, owner.mainFrame, session.token, true)).toBe(true);
    }
    mocks.liveCapture.mockResolvedValueOnce(bitmap);
    expect((await session.liveFrame(owner, owner.mainFrame, session.token, false))?.autoScrolling).toBe(true);
    expect(scroll).toHaveBeenCalledExactlyOnceWith(target, 300, 250, -60);
    await vi.advanceTimersByTimeAsync(200);
    let resolve!: (value: unknown) => void;
    mocks.liveCapture.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const pending = session.liveFrame(owner, owner.mainFrame, session.token, false);
    session.holdCapture(owner, owner.mainFrame, session.token);
    resolve(bitmap);
    expect((await pending)?.autoScrolling).toBe(false);
    expect(scroll).toHaveBeenCalledTimes(1);
    session.close();
    expect(session.autoScroll(owner, owner.mainFrame, session.token, true)).toBe(false);
    expect(windows[0].setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
  });

  it('gates live capture capabilities and auto-scroll hit area by snapshot helper availability', async () => {
    const largeDisplay = { ...display, bounds: { x: 0, y: 0, width: 1280, height: 900 }, scaleFactor: 1 };
    mocks.screen.getAllDisplays.mockReturnValue([largeDisplay]);
    const overlay = pool.ensure(largeDisplay)!;
    const owner = overlay.window.webContents;
    pool.markShellReady(owner, owner.mainFrame);
    const bitmap = { width: 400, height: 300, data: new Uint8Array(400 * 300 * 4) };
    const crop = { getSize: () => ({ width: 400, height: 300 }), toBitmap: () => Buffer.from(bitmap.data), resize: () => crop };
    const source = { getSize: () => ({ width: 1280, height: 900 }), toBitmap: () => Buffer.alloc(1280 * 900 * 4), crop: () => crop } as unknown as NativeImage;
    const keys = vi.fn(async () => ['Ctrl']);
    const target = { handle: 99, pid: 1, rect: [0, 0, 1280, 900] as [number, number, number, number] };
    const unavailableHelper = {
      isAvailable: () => false,
      scroll: vi.fn(async () => true),
      scrollTarget: vi.fn(async () => target),
      keys,
    } as unknown as SnapshotHelper;

    const scrollSession = new RegionScreenshotSession({
      pool,
      captures: [{ display: largeDisplay, image: source }],
      helper: unavailableHelper,
      windows: [target],
      lastRegions: new Map(),
      onClosed: vi.fn(),
      onResult: vi.fn(),
    });
    try {
      await scrollSession.open();
      scrollSession.painted(owner, owner.mainFrame, scrollSession.token);
      const cursorSpy = vi.spyOn(mocks.screen, 'getCursorScreenPoint').mockReturnValue({ x: 0, y: 0 });
      const begin = scrollSession.startLive(owner, owner.mainFrame, scrollSession.token, 'scroll', { x: 100, y: 100, width: 400, height: 300 });
      expect(begin?.capabilities).toEqual({ autoScroll: false, keys: false });
      expect(scrollSession.autoScroll(owner, owner.mainFrame, scrollSession.token, true)).toBe(false);
      const autoRect = begin!.scrollLayout!.auto;
      const actionsRect = begin!.scrollLayout!.actions;
      cursorSpy.mockReturnValue({ x: autoRect.x + 1, y: autoRect.y + 1 });
      await vi.advanceTimersByTimeAsync(35);
      expect(windows[0].setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
      cursorSpy.mockReturnValue({ x: actionsRect.x + 1, y: actionsRect.y + 1 });
      await vi.advanceTimersByTimeAsync(35);
      expect(windows[0].setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
    } finally {
      scrollSession.close();
    }

    const videoSession = new RegionScreenshotSession({
      pool,
      captures: [{ display: largeDisplay, image: source }],
      helper: unavailableHelper,
      windows: [target],
      lastRegions: new Map(),
      onClosed: vi.fn(),
      onResult: vi.fn(),
    });
    try {
      await videoSession.open();
      videoSession.painted(owner, owner.mainFrame, videoSession.token);
      const begin = videoSession.startLive(owner, owner.mainFrame, videoSession.token, 'video', { x: 100, y: 100, width: 400, height: 300 });
      expect(begin?.capabilities).toEqual({ autoScroll: false, keys: false });
      mocks.liveCapture.mockResolvedValueOnce(bitmap);
      const frame = await videoSession.liveFrame(owner, owner.mainFrame, videoSession.token, true);
      expect(frame?.keys).toBeNull();
      expect(keys).not.toHaveBeenCalled();
    } finally {
      videoSession.close();
    }

    const availableSession = new RegionScreenshotSession({
      pool,
      captures: [{ display: largeDisplay, image: source }],
      helper: { ...unavailableHelper, isAvailable: () => true } as unknown as SnapshotHelper,
      windows: [target],
      lastRegions: new Map(),
      onClosed: vi.fn(),
      onResult: vi.fn(),
    });
    try {
      await availableSession.open();
      availableSession.painted(owner, owner.mainFrame, availableSession.token);
      const begin = availableSession.startLive(owner, owner.mainFrame, availableSession.token, 'scroll', { x: 100, y: 100, width: 400, height: 300 });
      expect(begin?.capabilities).toEqual({ autoScroll: true, keys: false });
    } finally {
      availableSession.close();
    }
  });

  it.each(['video', 'gif', 'scroll'] as const)('keeps the macOS capture panel continuously visible when starting %s', async (mode) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }));
    const largeDisplay = { ...display, bounds: { x: 0, y: 0, width: 1280, height: 900 }, scaleFactor: 1 };
    mocks.screen.getAllDisplays.mockReturnValue([largeDisplay]);
    const overlay = pool.ensure(largeDisplay)!;
    const owner = overlay.window.webContents;
    pool.markShellReady(owner, owner.mainFrame);
    const crop = { getSize: () => ({ width: 400, height: 300 }), toBitmap: () => Buffer.alloc(400 * 300 * 4), resize: () => crop };
    const source = { getSize: () => ({ width: 1280, height: 900 }), toBitmap: () => Buffer.alloc(1280 * 900 * 4), crop: () => crop } as unknown as NativeImage;
    const session = new RegionScreenshotSession({ pool, captures: [{ display: largeDisplay, image: source }], helper: {} as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn() });
    try {
      await session.open();
      session.painted(owner, owner.mainFrame, session.token);
      const win = windows[0], visibility: string[] = [];
      win.on('hide', () => visibility.push('hide'));
      win.on('show', () => visibility.push('show'));
      win.blur.mockImplementation(() => { win.hide(); win.showInactive(); });
      win.setBounds.mockClear();
      expect(session.startLive(owner, owner.mainFrame, session.token, mode, { x: 100, y: 100, width: 400, height: 300 })).not.toBeNull();
      expect(visibility).toEqual([]);
      expect(win.isVisible()).toBe(true);
      expect(win.setBounds).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it('keeps a finished recording available after a cancelled save and confines export to its chosen format', async () => {
    const largeDisplay = { ...display, bounds: { x: 0, y: 0, width: 1280, height: 900 }, scaleFactor: 1 };
    mocks.screen.getAllDisplays.mockReturnValue([largeDisplay]);
    const overlay = pool.ensure(largeDisplay)!;
    const owner = overlay.window.webContents;
    pool.markShellReady(owner, owner.mainFrame);
    const crop = { getSize: () => ({ width: 400, height: 300 }), toBitmap: () => Buffer.alloc(400 * 300 * 4), resize: () => crop };
    const source = { getSize: () => ({ width: 1280, height: 900 }), toBitmap: () => Buffer.alloc(1280 * 900 * 4), crop: () => crop } as unknown as NativeImage;
    const openRecording = vi.fn(() => false);
    const session = new RegionScreenshotSession({ pool, captures: [{ display: largeDisplay, image: source }], helper: {} as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn(), openRecording });
    await session.open();
    session.painted(owner, owner.mainFrame, session.token);
    session.startLive(owner, owner.mainFrame, session.token, 'video', { x: 0, y: 0, width: 400, height: 300 });
    const clip = new Uint8Array(24); new DataView(clip.buffer).setUint32(0, 24); clip.set(Buffer.from('ftypisom'), 4); clip.set(Buffer.from('iso2mp41'), 16);
    expect(session.updateRecordingControls(owner, {} as Electron.WebFrameMain, session.token, false, undefined, false)).toBeNull();
    expect(session.updateRecordingControls(owner, owner.mainFrame, session.token, false, { x: NaN, y: 0 }, false)).toBeNull();
    const moved = session.updateRecordingControls(owner, owner.mainFrame, session.token, false, { x: 0, y: 0 }, true)!;
    expect(moved.x >= 400 || moved.y >= 300).toBe(true);
    expect(windows[0].setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
    session.updateRecordingControls(owner, owner.mainFrame, session.token, false, moved, false);
    expect(windows[0].setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
    expect(session.previewRecording(owner, owner.mainFrame, 'stale', clip, 'mp4')).toBe(false);
    expect(session.previewRecording(owner, owner.mainFrame, session.token, clip, 'gif')).toBe(false);
    expect(session.previewRecording(owner, owner.mainFrame, session.token, clip, 'mp4')).toBe(false);
    expect(session.isClosed).toBe(false);
    expect(await session.saveRecording(owner, owner.mainFrame, session.token, clip, 'gif')).toBe(false);
    expect(mocks.saveRecording).not.toHaveBeenCalled();
    mocks.saveRecording.mockResolvedValueOnce(false);
    expect(await session.saveRecording(owner, owner.mainFrame, session.token, clip, 'mp4')).toBe(false);
    expect(session.isClosed).toBe(false);
    expect(await session.saveRecording(owner, owner.mainFrame, session.token, clip, 'mp4')).toBe(true);
    openRecording.mockReturnValue(true);
    expect(session.previewRecording(owner, owner.mainFrame, session.token, clip, 'mp4')).toBe(true);
    expect(session.isClosed).toBe(true);
    expect(session.hasEditor).toBe(true);
  });

  it.each(['darwin', 'win32'] as const)('activates clip preview only when presenting it on %s', (platform) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
    const preview = new RecordingPreview();
    const clip = new Uint8Array(24); new DataView(clip.buffer).setUint32(0, 24); clip.set(Buffer.from('ftypisom'), 4); clip.set(Buffer.from('iso2mp41'), 16);
    preview.registerIpc(); preview.prewarm();
    const win = windows[0], event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const signal = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!(event, ...args);
    try {
      signal(R.READY);
      expect(preview.open(clip, 'mp4', display)).toBe(true);
      const doc = win.webContents.send.mock.calls.find(([name]) => name === R.BEGIN)![1];
      signal(R.PAINTED, 'stale');
      expect(mocks.focus).not.toHaveBeenCalled();
      expect(win.focus).not.toHaveBeenCalled();
      signal(R.PAINTED, doc.token);
      expect(win.isVisible()).toBe(true);
      expect(win.focus).toHaveBeenCalledOnce();
      if (platform === 'darwin') {
        expect(mocks.focus).toHaveBeenCalledExactlyOnceWith({ steal: true });
        expect(mocks.focus.mock.invocationCallOrder[0]).toBeLessThan(win.focus.mock.invocationCallOrder[0]);
      } else {
        expect(mocks.focus).not.toHaveBeenCalled();
      }
    } finally { preview.dispose(); }
  });

  it('prewarms clip playback, validates its document owner and retains bytes after cancelling save', async () => {
    const preview = new RecordingPreview();
    const clip = new Uint8Array(24); new DataView(clip.buffer).setUint32(0, 24); clip.set(Buffer.from('ftypisom'), 4); clip.set(Buffer.from('iso2mp41'), 16);
    preview.registerIpc(); preview.prewarm();
    const win = windows[0], event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const signal = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!(event, ...args);
    try {
      expect(win.isVisible()).toBe(false);
      signal(R.READY);
      expect(preview.open(clip, 'mp4', display)).toBe(true);
      const first = win.webContents.send.mock.calls.find(([name]) => name === R.BEGIN)![1];
      expect(win.isVisible()).toBe(false);
      mocks.handlers.get(R.PAINTED)!({ ...event, senderFrame: {} }, first.token);
      expect(win.isVisible()).toBe(false);
      signal(R.PAINTED, first.token);
      expect(win.isVisible()).toBe(true);
      expect(await mocks.handlers.get(R.SAVE)!({ ...event, sender: {} }, first.token)).toBe(false);
      expect(await signal(R.SAVE, 'stale')).toBe(false);
      expect(mocks.saveRecording).not.toHaveBeenCalled();
      mocks.saveRecording.mockResolvedValueOnce(false);
      expect(await signal(R.SAVE, first.token)).toBe(false);
      expect(win.isVisible()).toBe(true);
      expect(await signal(R.SAVE, first.token)).toBe(true);
      expect(mocks.saveRecording).toHaveBeenLastCalledWith(clip, 'mp4', expect.any(Function));
      expect(await mocks.handlers.get(R.COPY)!({ ...event, sender: {} }, first.token)).toBe(false);
      expect(await mocks.handlers.get(R.COPY)!({ ...event, senderFrame: {} }, first.token)).toBe(false);
      expect(await signal(R.COPY, 'stale')).toBe(false);
      expect(mocks.copyRecording).not.toHaveBeenCalled();
      mocks.copyRecording.mockRejectedValueOnce(new Error('clipboard busy'));
      expect(await signal(R.COPY, first.token)).toBe(false);
      expect(win.isVisible()).toBe(true);
      expect(await signal(R.COPY, first.token)).toBe(true);
      expect(mocks.copyRecording).toHaveBeenLastCalledWith(clip, 'mp4', expect.any(Function));
      const stillCurrent = mocks.copyRecording.mock.calls.at(-1)![2] as () => boolean;
      expect(stillCurrent()).toBe(true);
      signal(R.CLOSE, first.token);
      expect(stillCurrent()).toBe(false);
      expect(win.isVisible()).toBe(false);
      expect(win.webContents.send).toHaveBeenCalledWith(R.END);
      expect(preview.open(clip, 'mp4', display)).toBe(true);
      const next = win.webContents.send.mock.calls.filter(([name]) => name === R.BEGIN).at(-1)![1];
      signal(R.PAINTED, first.token);
      expect(win.isVisible()).toBe(false);
      signal(R.PAINTED, next.token);
      expect(win.isVisible()).toBe(true);
      expect(windows).toHaveLength(1);
    } finally { preview.dispose(); }
  });

  it.each([R.SAVE, R.COPY])('invalidates recording previews and pending %s on an owner boundary', async channel => {
    const preview = new RecordingPreview();
    const clip = new Uint8Array(24); new DataView(clip.buffer).setUint32(0, 24); clip.set(Buffer.from('ftypisom'), 4); clip.set(Buffer.from('iso2mp41'), 16);
    preview.registerIpc(); preview.prewarm();
    const win = windows[0], event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const signal = (name: string, ...args: unknown[]) => mocks.handlers.get(name)!(event, ...args);
    try {
      signal(R.READY);
      expect(preview.open(clip, 'mp4', display, 'old-owner')).toBe(false);
      mocks.boundary = true;
      expect(preview.open(clip, 'mp4', display)).toBe(false);
      mocks.boundary = false;
      expect(preview.open(clip, 'mp4', display)).toBe(true);
      const doc = win.webContents.send.mock.calls.find(([name]) => name === R.BEGIN)![1];
      signal(R.PAINTED, doc.token);
      let finish!: () => void;
      let isCurrent!: () => boolean;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      if (channel === R.COPY) mocks.copyRecording.mockImplementationOnce(async (_bytes, _format, current) => {
        isCurrent = current;
        await pending;
        if (!current()) throw new Error('cancelled');
      });
      else mocks.saveRecording.mockImplementationOnce(async (...args: unknown[]) => {
        isCurrent = args[2] as () => boolean;
        await pending;
        return isCurrent();
      });
      const exported = signal(channel, doc.token);
      expect(isCurrent()).toBe(true);
      for (const invalidate of mocks.invalidations) invalidate();
      mocks.ownerScope = 'owner-b:2';
      expect(win.isDestroyed()).toBe(true);
      expect(isCurrent()).toBe(false);
      finish();
      expect(await exported).toBe(false);
      expect(await signal(channel, doc.token)).toBe(false);
      expect(preview.open(clip, 'mp4', display, 'owner-a:1')).toBe(false);
      expect(preview.open(clip, 'mp4', display)).toBe(true);
    } finally { preview.dispose(); }
    expect(mocks.invalidations.size).toBe(0);
  });

  it('reuses a used overlay but waits for the new frame and rejects the previous token', async () => {
    let active: RegionScreenshotSession;
    const revealed = vi.fn();
    pool.setGoneHandler((overlay) => { if (active?.owns(overlay)) active.close(); });
    const run = async (paint = true) => {
      const overlay = pool.ensure(display)!;
      const contents = overlay.window.webContents;
      pool.markShellReady(contents, contents.mainFrame);
      active = new RegionScreenshotSession({ pool, captures: [{ display, image }], helper: {} as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn(), onRevealed: revealed });
      await active.open();
      if (paint) active.painted(contents, contents.mainFrame, active.token);
      return windows.find((window) => window.webContents.id === contents.id)!;
    };
    const first = await run();
    const previousToken = active!.token;
    const contents = first.webContents as unknown as Electron.WebContents;
    expect(active!.export(contents, contents.mainFrame, active!.token, {
      action: 'copy', selection: { x: 0, y: 0, width: 2, height: 2 },
      image: { width: 4, height: 4, data: new Uint8Array(64) },
    })).toBe(true);
    expect(first.isVisible()).toBe(false);
    expect(first.isDestroyed()).toBe(false);
    expect(pool.forContents(contents)?.window).toBe(first);
    expect(first.webContents.send).toHaveBeenLastCalledWith('region-screenshot:end');
    expect(first.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    const second = await run(false);
    expect(second).toBe(first);
    expect(first.setOpacity).toHaveBeenLastCalledWith(0);
    active!.painted(contents, contents.mainFrame, previousToken);
    expect(first.setOpacity).toHaveBeenLastCalledWith(0);
    active!.painted(contents, contents.mainFrame, active!.token);
    active!.painted(contents, contents.mainFrame, active!.token);
    expect(first.setOpacity).toHaveBeenLastCalledWith(1);
    expect(revealed).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.isDestroyed()).toBe(false);
    expect(first.showInactive).toHaveBeenCalledTimes(2);
    expect(active!.isClosed).toBe(false);
    expect(second.isVisible()).toBe(true);
    expect(pool.forContents(second.webContents as unknown as Electron.WebContents)?.window.webContents.id).toBe(second.webContents.id);
    active!.close();
    pool.destroyAll();
    expect(second.isDestroyed()).toBe(true);
  });

  it('prewarms an editor, waits for each image, reuses its window and rejects stale or foreign exports', async () => {
    const result = vi.fn();
    const editor = new ScreenshotEditor(result);
    editor.registerIpc();
    editor.prewarm();
    const win = windows[0];
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const bitmap = { width: 4, height: 80, data: new Uint8Array(1280) };
    const selection = { x: 1, y: 2, width: 4, height: 8 };
    const signal = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!(event, ...args);
    try {
      expect(win.isVisible()).toBe(false);
      signal(E.READY);
      expect(editor.open(bitmap, display, selection)).toBe(true);
      const first = win.webContents.send.mock.calls.find(([name]) => name === E.BEGIN)![1];
      expect(win.isVisible()).toBe(false);
      mocks.handlers.get(E.PAINTED)!({ ...event, senderFrame: {} }, first.token);
      expect(win.isVisible()).toBe(false);
      signal(E.PAINTED, first.token);
      expect(win.isVisible()).toBe(true);
      mocks.handlers.get(E.MINIMIZE)!({ ...event, sender: {} }, first.token);
      mocks.handlers.get(E.MINIMIZE)!({ ...event, senderFrame: {} }, first.token);
      signal(E.MINIMIZE, 'stale');
      expect(win.minimize).not.toHaveBeenCalled();
      signal(E.MINIMIZE, first.token);
      expect(win.minimize).toHaveBeenCalledOnce();
      expect(editor.open(bitmap, display, selection)).toBe(false);
      signal(E.CANCEL, first.token);
      expect(win.isVisible()).toBe(false);
      expect(win.isDestroyed()).toBe(false);
      expect(win.webContents.send).toHaveBeenCalledWith(E.END);
      expect(editor.open(bitmap, display, selection)).toBe(true);
      const second = win.webContents.send.mock.calls.filter(([name]) => name === E.BEGIN).at(-1)![1];
      expect(second.token).not.toBe(first.token);
      signal(E.PAINTED, first.token);
      expect(win.isVisible()).toBe(false);
      signal(E.PAINTED, second.token);
      expect(win.isVisible()).toBe(true);
      vi.mocked(writeScreenshotTranslationPreference).mockClear();
      expect(await signal(E.SET_TRANSLATION_LANGUAGE, first.token, 'fr')).toBe(false);
      expect(await mocks.handlers.get(E.SET_TRANSLATION_LANGUAGE)!({ ...event, senderFrame: {} }, second.token, 'fr')).toBe(false);
      expect(writeScreenshotTranslationPreference).not.toHaveBeenCalled();
      expect(await signal(E.SET_TRANSLATION_LANGUAGE, second.token, 'fr')).toBe(true);
      expect(writeScreenshotTranslationPreference).toHaveBeenCalledWith('fr');
      const payload = { action: 'translate', image: bitmap, translationLanguage: 'fr' };
      expect(signal(E.EXPORT, first.token, payload)).toBe(false);
      expect(mocks.handlers.get(E.EXPORT)!({ ...event, sender: {} }, second.token, payload)).toBe(false);
      expect(signal(E.EXPORT, second.token, { ...payload, image: { ...bitmap, height: 8 } })).toBe(false);
      expect(signal(E.EXPORT, second.token, { ...payload, translationLanguage: 'invalid' })).toBe(false);
      expect(signal(E.EXPORT, second.token, payload)).toBe(true);
      expect(result).toHaveBeenCalledOnce();
      expect(result.mock.calls[0][0].translationLanguage).toBe('fr');
      expect(result.mock.calls[0][0].image.getSize()).toEqual({ width: 4, height: 80 });
      expect(result.mock.calls[0][0].selection).toEqual(selection);
      expect(windows).toHaveLength(1);
      expect(win.isVisible()).toBe(false);
    } finally { editor.dispose(); }
    expect(win.isDestroyed()).toBe(true);
  });

  it('recovers an editor rendering failure once and releases a document after repeated crashes', () => {
    const editor = new ScreenshotEditor(vi.fn());
    editor.registerIpc();
    const bitmap = { width: 2, height: 2, data: new Uint8Array(16) };
    const selection = { x: 0, y: 0, width: 2, height: 2 };
    const ready = (win: ReturnType<typeof fakeWindow>) => {
      const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
      mocks.handlers.get(E.READY)!(event);
      const payload = win.webContents.send.mock.calls.find(([name]) => name === E.BEGIN)![1];
      mocks.handlers.get(E.PAINTED)!(event, payload.token);
      return event;
    };
    try {
      expect(editor.open(bitmap, display, selection)).toBe(true);
      const first = ready(windows[0]);
      mocks.handlers.get(E.FAILED)!(first);
      expect(windows[0].isDestroyed()).toBe(true);
      expect(windows).toHaveLength(2);
      ready(windows[1]);
      expect(windows[1].isVisible()).toBe(true);
      windows[1].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
      expect(windows[1].isDestroyed()).toBe(true);
      expect(windows).toHaveLength(2);
      expect(editor.open(bitmap, display, selection)).toBe(true);
      ready(windows[2]);
      expect(windows[2].isVisible()).toBe(true);
    } finally { editor.dispose(); }
  });

  it.each(['darwin', 'win32'] as const)('creates only on demand without showing or transforming the Dock identity, reuses the shell, and marks only the macOS panel transient so it rejoins every Space (%s)', (platform) => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
    expect(windows).toHaveLength(0);
    pool.ensure(display);
    pool.ensure(display);
    expect(windows).toHaveLength(1);
    expect(windows[0].showInactive).not.toHaveBeenCalled();
    expect(windows[0].setVisibleOnAllWorkspaces).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ skipTransformProcessType: true }),
    );
    if (platform === 'darwin') expect(windows[0].setHiddenInMissionControl).toHaveBeenCalledWith(true);
    else expect(windows[0].setHiddenInMissionControl).not.toHaveBeenCalled();
  });

  it('closes an unresponsive overlay and bounds repeated failures', () => {
    const gone = vi.fn();
    pool.setGoneHandler(gone);
    for (let i = 0; i < 4; i++) {
      pool.ensure(display);
      windows[i].emit('unresponsive');
      expect(windows[i].isDestroyed()).toBe(true);
    }
    expect(gone).toHaveBeenCalledTimes(4);
    expect(pool.ensure(display)).toBeNull();
  });

  it('accepts readiness only from the shell main frame and abandons unpainted screens', async () => {
    const overlay = pool.ensure(display)!;
    const contents = overlay.window.webContents;
    pool.markShellReady(contents, {} as Electron.WebFrameMain);
    expect(overlay.shellReady).toBe(false);
    pool.markShellReady(contents, contents.mainFrame);
    const closed = vi.fn();
    const session = new RegionScreenshotSession({
      pool,
      captures: [{ display, image }],
      helper: {} as SnapshotHelper,
      windows: [],
      lastRegions: new Map(),
      onClosed: closed,
      onResult: vi.fn(),
    });
    await session.open();
    expect(windows[0].setOpacity).not.toHaveBeenCalledWith(1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(session.isClosed).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(windows[0].isVisible()).toBe(false);
  });

  it('maps a selection across stacked monitors and limits large outputs before allocating any pixels', () => {
    const lower = { display: { ...display, bounds: { x: 0, y: 0, width: 4000, height: 3000 } }, image };
    const upper = { display: { ...display, id: 2, bounds: { ...lower.display.bounds, y: -3000 } }, image };
    const rect = { x: 50, y: -20, width: 120, height: 120 };
    expect(crossDisplayPlan(lower, [lower, upper], rect)?.rect).toEqual(rect);
    expect(crossDisplayPlan(lower, [lower], rect)).toBeNull();
    expect(crossDisplayPlan(lower, [lower, upper], { ...rect, y: 20 })).toBeNull();
    const large = crossDisplayPlan(lower, [lower, upper], { x: 0, y: -3000, width: 3999, height: 5999 })!;
    expect(large.size.width * large.size.height).toBeLessThanOrEqual(32_000_000);
    expect(large.size.width / large.size.height).toBeCloseTo(3999 / 5999, 3);
  });

  it('keeps pointer capture on the first screen until a move to the other two screens is committed', async () => {
    const displays = [0, 100, 200].map((x, i) => ({
      ...display, id: i + 1, scaleFactor: 1, bounds: { ...display.bounds, x },
    }));
    const captures = displays.map(screen => ({
      display: screen,
      image: {
        getSize: () => ({ width: 100, height: 100 }),
        toBitmap: () => Buffer.alloc(100 * 100 * 4),
        crop: vi.fn(({ width, height }: RegionRect) => ({ toBitmap: () => Buffer.alloc(width * height * 4) })),
      } as unknown as NativeImage,
    }));
    const [first, middle, last] = displays.map(screen => pool.ensure(screen)!.window.webContents);
    for (const sender of [first, middle, last]) pool.markShellReady(sender, sender.mainFrame);
    const session = new RegionScreenshotSession({
      pool, captures, helper: {} as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn(),
    });
    await session.open();
    const token = session.token;
    for (const sender of [first, middle, last]) session.painted(sender, sender.mainFrame, token);
    session.selectionStarted(first, first.mainFrame, token);
    const rect = { x: 150, y: 20, width: 80, height: 40 };
    const data = '{"annotations":[{"kind":"mosaic","from":{"x":160,"y":30},"to":{"x":180,"y":45}}]}';
    const select = { kind: 'select', rect, data };
    const frame = { kind: 'frame' };
    expect(session.crossDisplay(last, last.mainFrame, token, select)).toBe(false);
    expect(session.crossDisplay(first, first.mainFrame, token, { kind: 'preview', rect })).toBe(true);
    expect(first.send).not.toHaveBeenCalledWith('region-screenshot:clear');
    expect(middle.send).toHaveBeenLastCalledWith('region-screenshot:cross-preview', expect.objectContaining({
      kind: 'preview', rect: { ...rect, x: 50 }, controls: true, local: false,
    }));
    expect(session.crossDisplay(middle, middle.mainFrame, token, frame)).toBe(false);
    expect(session.crossDisplay(first, first.mainFrame, token, { ...select, data: undefined })).toBe(false);
    expect(session.crossDisplay(first, first.mainFrame, token, { ...select, data: 'x'.repeat(8_388_609) })).toBe(false);
    expect(first.send).not.toHaveBeenCalledWith('region-screenshot:clear');
    expect(session.crossDisplay(first, first.mainFrame, token, select)).toBe(true);
    expect(first.send).toHaveBeenLastCalledWith('region-screenshot:clear');
    expect(windows[1].focus).toHaveBeenCalledOnce();
    for (const [target, x] of [[middle, -100], [last, -200]] as const) {
      expect(target.send).toHaveBeenLastCalledWith('region-screenshot:cross-preview', expect.objectContaining({
        kind: 'select', rect: { ...rect, x: rect.x + x }, controls: target === middle, local: false, data, offset: { x, y: 0 },
      }));
      expect(vi.mocked(target.send).mock.invocationCallOrder.at(-1)).toBeLessThan(vi.mocked(first.send).mock.invocationCallOrder.at(-1)!);
    }
    expect(session.crossDisplay(first, first.mainFrame, token, { kind: 'clear' })).toBe(false);
    expect(session.crossDisplay(first, first.mainFrame, token, frame)).toBe(false);
    expect(session.crossDisplay(middle, middle.mainFrame, token, frame)).toMatchObject({
      width: 80, height: 40, tiles: [
        { destination: { x: 0, y: 0, width: 50, height: 40 } },
        { destination: { x: 50, y: 0, width: 30, height: 40 } },
      ],
    });
    expect(captures[0].image.crop).not.toHaveBeenCalled();
    session.close();
  });

  it('keeps both overlays editable, validates the participant and crops only on an explicit export', async () => {
    const left = { ...display, id: 2, scaleFactor: 1, bounds: { ...display.bounds, x: -100, y: 10 } };
    const source = (side: number, color: number) => ({
      getSize: () => ({ width: side, height: side }),
      toBitmap: () => Buffer.alloc(side * side * 4),
      crop: vi.fn(({ width, height }: RegionRect) => ({ toBitmap: () => Buffer.alloc(width * height * 4, color) })),
    });
    const a = source(200, 1), b = source(100, 2);
    const first = pool.ensure(display)!.window.webContents;
    const other = pool.ensure(left)!.window.webContents;
    for (const sender of [first, other]) pool.markShellReady(sender, sender.mainFrame);
    const openEditor = vi.fn(() => false);
    const onResult = vi.fn();
    const session = new RegionScreenshotSession({
      pool, captures: [{ display, image: a as unknown as NativeImage }, { display: left, image: b as unknown as NativeImage }],
      helper: {} as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult, openEditor,
    });
    await session.open();
    const token = session.token;
    for (const sender of [first, other]) session.painted(sender, sender.mainFrame, token);
    const rect = { x: -30, y: 5, width: 55, height: 35 };
    const size = { width: 110, height: 70 };
    const select = { kind: 'select', rect, data: '{"tool":"pen"}' };
    const frame = { kind: 'frame' };
    session.selectionStarted(first, first.mainFrame, token);
    expect(session.crossDisplay(first, first.mainFrame, 'stale', select)).toBe(false);
    expect(session.crossDisplay(first, other.mainFrame, token, select)).toBe(false);
    expect(session.crossDisplay(other, other.mainFrame, token, select)).toBe(false);
    expect(session.crossDisplay(first, first.mainFrame, token, { ...select, rect: { ...rect, x: NaN } })).toBe(false);
    expect(session.crossDisplay(first, first.mainFrame, token, { kind: 'preview', rect })).toBe(true);
    expect(first.send).toHaveBeenLastCalledWith('region-screenshot:cross-preview', { token, rect, size, kind: 'preview', controls: false, local: true });
    expect(other.send).toHaveBeenLastCalledWith('region-screenshot:cross-preview', {
      token, rect: { ...rect, x: 70, y: -5 }, size, kind: 'preview', controls: true, local: false,
    });
    expect(session.crossDisplay(first, first.mainFrame, token, frame)).toBe(false);
    expect(session.crossDisplay(first, first.mainFrame, token, select)).toBe(true);
    expect(session.isClosed).toBe(false);
    expect(session.hasEditor).toBe(false);
    expect(openEditor).not.toHaveBeenCalled();
    const edits = { kind: 'edits', data: '{"tool":"pen"}' };
    expect(session.crossDisplay(other, other.mainFrame, token, edits)).toBe(true);
    expect(first.send).toHaveBeenLastCalledWith('region-screenshot:cross-preview', { token, ...edits, offset: { x: -100, y: 10 } });
    const shrink = { x: 110, y: 5, width: 15, height: 20 };
    expect(session.crossDisplay(other, other.mainFrame, token, { kind: 'preview', rect: shrink })).toBe(true);
    expect(session.crossDisplay(other, other.mainFrame, token, { ...select, rect: shrink })).toBe(true);
    expect(first.send).toHaveBeenLastCalledWith('region-screenshot:cross-preview', {
      token, kind: 'single', rect: { ...shrink, x: 10, y: 15 }, data: select.data, offset: { x: -100, y: 10 },
    });
    expect(other.send).toHaveBeenLastCalledWith('region-screenshot:clear');
    expect(session.crossDisplay(other, other.mainFrame, token, edits)).toBe(false);
    expect(session.crossDisplay(first, first.mainFrame, token, select)).toBe(true);
    expect(session.crossDisplay(other, other.mainFrame, token, { kind: 'clear' })).toBe(true);
    expect(first.send).toHaveBeenLastCalledWith('region-screenshot:clear');
    expect(session.crossDisplay(first, first.mainFrame, token, frame)).toBe(false);
    session.selectionStarted(first, first.mainFrame, token);
    expect(session.crossDisplay(first, first.mainFrame, token, select)).toBe(true);
    expect(a.crop).not.toHaveBeenCalled();
    expect(b.crop).not.toHaveBeenCalled();
    expect(session.crossDisplay(other, other.mainFrame, token, frame)).toEqual({ ...size, tiles: [
      expect.objectContaining({ destination: { x: 60, y: 0, width: 50, height: 70 } }),
      expect.objectContaining({ destination: { x: 0, y: 10, width: 60, height: 60 } }),
    ] });
    expect(a.crop).toHaveBeenCalledExactlyOnceWith({ x: 0, y: 10, width: 50, height: 70 });
    expect(b.crop).toHaveBeenCalledExactlyOnceWith({ x: 70, y: 0, width: 30, height: 30 });
    const payload = { action: 'copy', selection: rect, image: { ...size, data: new Uint8Array(110 * 70 * 4) } };
    expect(session.export(first, first.mainFrame, token, payload)).toBe(false);
    expect(session.export(other, other.mainFrame, token, { ...payload, image: { width: 1, height: 1, data: new Uint8Array(4) } })).toBe(false);
    expect(session.export(other, other.mainFrame, token, payload)).toBe(true);
    expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ display: left, selection: { ...rect, x: 70, y: -5 } }));
    expect(session.isClosed).toBe(true);
    expect(session.crossDisplay(first, first.mainFrame, token, frame)).toBe(false);
  });

  it('keeps both displays hidden until their startup geometry is established', async () => {
    const second = { ...display, id: display.id + 1, bounds: { ...display.bounds, x: display.bounds.width } };
    const firstOverlay = pool.ensure(display)!;
    const secondOverlay = pool.ensure(second)!;
    const first = firstOverlay.window.webContents;
    const other = secondOverlay.window.webContents;
    pool.markShellReady(first, first.mainFrame);
    const session = new RegionScreenshotSession({ pool, captures: [{ display, image }, { display: second, image }], helper: {} as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn() });
    for (const [index, owner] of [first, other].entries()) {
      windows[index].webContents.send.mockImplementation((channel: string) => {
        if (channel === 'region-screenshot:begin') session.painted(owner, owner.mainFrame, session.token);
      });
    }
    const opening = session.open();
    try {
      await Promise.resolve();
      expect(windows[0].setOpacity).not.toHaveBeenCalledWith(1);
      pool.markShellReady(other, other.mainFrame);
      await opening;
      for (const [index, screen] of [display, second].entries()) {
        expect(windows[index].setBounds).toHaveBeenLastCalledWith(screen.bounds, false);
        expect(windows[index].setOpacity).toHaveBeenLastCalledWith(1);
      }
    } finally {
      pool.markShellReady(other, other.mainFrame);
      await opening;
      session.close();
    }
  });

  it.each([false, true])('prepares cold displays together (cancel=%s)', async (cancel) => {
    const second = { ...display, id: display.id + 1 };
    const session = new RegionScreenshotSession({ pool, captures: [{ display, image }, { display: second, image }], helper: {} as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn() });
    const opening = session.open();
    try {
      expect(windows).toHaveLength(2);
      const owner = pool.ensure(second)!.window.webContents;
      pool.markShellReady(owner, owner.mainFrame);
      if (cancel) session.close();
      await vi.advanceTimersByTimeAsync(4000);
      expect(await opening).toBe(!cancel);
      const begins = windows[1].webContents.send.mock.calls.filter(([channel]) => channel === 'region-screenshot:begin');
      expect(begins).toHaveLength(cancel ? 0 : 1);
      if (!cancel) {
        session.painted(owner, owner.mainFrame, session.token);
        expect(windows[1].setOpacity).toHaveBeenLastCalledWith(1);
      }
    } finally {
      session.close();
      await vi.advanceTimersByTimeAsync(8000);
      await opening;
    }
  });

  it('keeps screenshots on workArea changes but closes on scale changes', async () => {
    const overlay = pool.ensure(display)!;
    pool.markShellReady(overlay.window.webContents, overlay.window.webContents.mainFrame);
    const session = new RegionScreenshotSession({
      pool,
      captures: [{ display, image }],
      helper: {} as SnapshotHelper,
      windows: [],
      lastRegions: new Map(),
      onClosed: vi.fn(),
      onResult: vi.fn(),
    });
    await session.open();
    const change = mocks.screen.on.mock.calls.find(
      ([name]) => name === 'display-metrics-changed',
    )![1];
    change({}, display, ['workArea']);
    expect(session.isClosed).toBe(false);
    change({}, display, ['scaleFactor']);
    expect(session.isClosed).toBe(true);
  });

  it('binds translation preferences and exports to the active screenshot', async () => {
    const overlay = pool.ensure(display)!;
    const contents = overlay.window.webContents;
    pool.markShellReady(contents, contents.mainFrame);
    const result = vi.fn();
    const session = new RegionScreenshotSession({ pool, captures: [{ display, image }], helper: {} as SnapshotHelper,
      windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: result });
    await session.open();
    vi.mocked(writeScreenshotTranslationPreference).mockClear();
    expect(await session.setTranslationLanguage(contents, contents.mainFrame, 'stale', 'fr')).toBe(false);
    expect(await session.setTranslationLanguage(contents, {} as Electron.WebFrameMain, session.token, 'fr')).toBe(false);
    expect(writeScreenshotTranslationPreference).not.toHaveBeenCalled();
    expect(await session.setTranslationLanguage(contents, contents.mainFrame, session.token, 'fr')).toBe(true);
    const payload = { action: 'translate', translationLanguage: 'fr', selection: { x: 0, y: 0, width: 2, height: 2 }, image: { width: 4, height: 4, data: new Uint8Array(64) } };
    expect(session.export(contents, contents.mainFrame, session.token, { ...payload, translationLanguage: 'invalid' })).toBe(false);
    expect(session.export(contents, contents.mainFrame, session.token, payload)).toBe(true);
    expect(result).toHaveBeenCalledWith(expect.objectContaining({ action: 'translate', translationLanguage: 'fr' }));
  });

  it.each(['ui', 'fr'] as const)('resolves %s against the current Main locale at export', async (preference) => {
    mocks.translationPreference = preference;
    const editorResult = vi.fn();
    const editor = new ScreenshotEditor(editorResult);
    editor.registerIpc();
    const bitmap = { width: 4, height: 4, data: new Uint8Array(64) };
    const selection = { x: 0, y: 0, width: 2, height: 2 };
    const captureResult = vi.fn();
    const session = new RegionScreenshotSession({ pool, captures: [{ display, image }], helper: {} as SnapshotHelper,
      windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: captureResult });
    try {
      expect(editor.open(bitmap, display, selection)).toBe(true);
      const win = windows[0];
      const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
      mocks.handlers.get(E.READY)!(event);
      const begin = win.webContents.send.mock.calls.find(([name]) => name === E.BEGIN)![1];
      expect(begin.locale).toBe('en');
      const overlay = pool.ensure(display)!;
      const contents = overlay.window.webContents;
      pool.markShellReady(contents, contents.mainFrame);
      await session.open();
      mocks.locale = 'ja';
      editor.setLocale('ja');
      session.setLocale('ja');
      expect(win.webContents.send).toHaveBeenCalledWith('region-screenshot-editor:locale-changed', { token: begin.token, locale: 'ja' });
      expect(contents.send).toHaveBeenCalledWith('region-screenshot:locale-changed', { token: session.token, locale: 'ja' });
      expect(begin.locale).toBe('ja');
      const payload = { action: 'translate', image: bitmap, selection, translationLanguage: preference === 'ui' ? 'en' : 'fr' };
      expect(mocks.handlers.get(E.EXPORT)!(event, begin.token, payload)).toBe(true);
      expect(session.export(contents, contents.mainFrame, session.token, payload)).toBe(true);
      mocks.locale = 'ko';
      for (const result of [editorResult, captureResult]) {
        expect(result).toHaveBeenCalledWith(expect.objectContaining({ translationLanguage: preference === 'ui' ? 'ja' : 'fr' }));
      }
      win.webContents.send.mockClear();
      vi.mocked(contents.send).mockClear();
      editor.setLocale('ko');
      session.setLocale('ko');
      expect(win.webContents.send).not.toHaveBeenCalledWith('region-screenshot-editor:locale-changed', expect.anything());
      expect(contents.send).not.toHaveBeenCalled();
    } finally { session.close(); editor.dispose(); }
  });

  it('broadcasts saved translation preferences only to the active screenshot members', async () => {
    const other = { ...display, id: display.id + 1 };
    const overlays = [display, other].map(d => pool.ensure(d)!);
    for (const overlay of overlays) pool.markShellReady(overlay.window.webContents, overlay.window.webContents.mainFrame);
    const session = new RegionScreenshotSession({ pool, captures: [display, other].map(d => ({ display: d, image })),
      helper: {} as SnapshotHelper, windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn() });
    await session.open();
    const contents = overlays[0].window.webContents;
    for (const overlay of overlays) vi.mocked(overlay.window.webContents.send).mockClear();
    await session.setTranslationLanguage(contents, contents.mainFrame, session.token, 'fr');
    for (const overlay of overlays) expect(overlay.window.webContents.send).toHaveBeenCalledWith(
      'region-screenshot:translation-language-changed', { token: session.token, preference: 'fr' });
    let finish!: (value: 'fr') => void;
    vi.mocked(writeScreenshotTranslationPreference).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = session.setTranslationLanguage(contents, contents.mainFrame, session.token, 'fr');
    session.close();
    for (const overlay of overlays) vi.mocked(overlay.window.webContents.send).mockClear();
    finish('fr');
    expect(await pending).toBe(false);
    for (const overlay of overlays) expect(overlay.window.webContents.send).not.toHaveBeenCalled();
  });

  it('synchronizes translation targets between an existing editor and a later capture', async () => {
    const editor = new ScreenshotEditor(vi.fn());
    editor.registerIpc();
    editor.prewarm();
    const win = windows[0];
    const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
    const signal = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!(event, ...args);
    signal(E.READY);
    editor.open({ width: 4, height: 4, data: new Uint8Array(64) }, display, { x: 0, y: 0, width: 2, height: 2 });
    const document = win.webContents.send.mock.calls.find(([name]) => name === E.BEGIN)![1];
    const overlay = pool.ensure(display)!;
    const contents = overlay.window.webContents;
    pool.markShellReady(contents, contents.mainFrame);
    const session = new RegionScreenshotSession({ pool, captures: [{ display, image }], helper: {} as SnapshotHelper,
      windows: [], lastRegions: new Map(), onClosed: vi.fn(), onResult: vi.fn() });
    try {
      await session.open();
      await session.setTranslationLanguage(contents, contents.mainFrame, session.token, 'fr');
      expect(win.webContents.send).toHaveBeenCalledWith('region-screenshot-editor:translation-language-changed',
        { token: document.token, preference: 'fr' });
      signal(E.READY);
      expect(win.webContents.send.mock.calls.filter(([name]) => name === E.BEGIN).at(-1)![1].translationPreference).toBe('fr');
      await signal(E.SET_TRANSLATION_LANGUAGE, document.token, 'de');
      expect(contents.send).toHaveBeenCalledWith('region-screenshot:translation-language-changed',
        { token: session.token, preference: 'de' });
      session.close();
      vi.mocked(contents.send).mockClear();
      await signal(E.SET_TRANSLATION_LANGUAGE, document.token, 'ui');
      expect(contents.send).not.toHaveBeenCalled();
      signal(E.CANCEL, document.token);
      win.webContents.send.mockClear();
      await writeScreenshotTranslationPreference('fr');
      expect(win.webContents.send).not.toHaveBeenCalled();
    } finally { session.close(); editor.dispose(); }
  });

  it('sends pin pixel dimensions matching an exported 2x screenshot and only displays after painting', async () => {
    registerPinIpc();
    const overlay = pool.ensure(display)!;
    const contents = overlay.window.webContents;
    pool.markShellReady(contents, contents.mainFrame);
    const session = new RegionScreenshotSession({
      pool,
      captures: [{ display, image }],
      helper: {} as SnapshotHelper,
      windows: [],
      lastRegions: new Map(),
      onClosed: vi.fn(),
      onResult: ({ image: result }) => openPin(result, { x: 0, y: 0, width: 2, height: 2 }),
    });
    await session.open();
    expect(
      session.export(contents, contents.mainFrame, session.token, {
        action: 'pin',
        selection: { x: 0, y: 0, width: 2, height: 2 },
        image: { width: 4, height: 4, data: new Uint8Array(64) },
      }),
    ).toBe(true);
    const window = windows[1];
    const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
    mocks.handlers.get(P.SHELL_READY)!(event);
    const init = window.webContents.send.mock.calls.find(([name]) => name === P.INIT)![1];
    expect(init.image.width * init.image.height * 4).toBe(init.image.data.byteLength);
    expect(window.isVisible()).toBe(false);
    mocks.handlers.get(P.PAINTED)!(event);
    expect(window.isVisible()).toBe(true);
  });

  it('pins a tall bitmap at its own aspect ratio without altering its pixels', () => {
    const screenSpy = vi.spyOn(mocks.screen, 'getDisplayMatching').mockReturnValue({
      workArea: { x: -800, y: 0, width: 800, height: 600 },
    });
    try {
      registerPinIpc();
      const pixels = Buffer.alloc(200 * 800 * 4);
      openPin({ getSize: () => ({ width: 200, height: 800 }), toBitmap: () => pixels } as NativeImage,
        { x: -200, y: 400, width: 200, height: 100 });
      const window = windows.at(-1)!;
      const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame };
      mocks.handlers.get(P.SHELL_READY)!(event);
      const init = window.webContents.send.mock.calls.find(([name]) => name === P.INIT)![1];
      expect({ width: init.image.width, height: init.image.height, bytes: init.image.data.byteLength })
        .toEqual({ width: 200, height: 800, bytes: pixels.byteLength });
      mocks.handlers.get(P.PAINTED)!(event);
      expect(window.setBounds).toHaveBeenCalledWith({ x: -200, y: 0, width: 150, height: 600 }, false);
    } finally { screenSpy.mockRestore(); }
  });

  it('destroys a pin that never paints instead of showing a black window', async () => {
    openPin(image, { x: 0, y: 0, width: 2, height: 2 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(windows[0].isDestroyed()).toBe(true);
    expect(windows[0].showInactive).not.toHaveBeenCalled();
  });

  it('shares Escape without unregistering voice cancellation when a screenshot closes', () => {
    const voice = vi.fn();
    const releaseVoice = acquireOverlayEscape(voice)!;
    const screenshot = vi.fn(() => releaseScreenshot());
    const releaseScreenshot = acquireOverlayEscape(screenshot, 10)!;
    const escape = mocks.register.mock.calls[0][1] as () => void;
    escape();
    expect(screenshot).toHaveBeenCalledTimes(1);
    expect(voice).not.toHaveBeenCalled();
    expect(mocks.unregister).not.toHaveBeenCalled();
    escape();
    expect(voice).toHaveBeenCalledTimes(1);
    releaseVoice();
    releaseScreenshot();
    expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith('Escape');
  });

  it('contains synchronous window creation failures on first use', () => {
    mocks.create.mockImplementation(() => {
      throw new Error('window unavailable');
    });
    expect(() => pool.ensure(display)).not.toThrow();
    expect(pool.ensure(display)).toBeNull();
  });

  it('forwards Escape to the focused editor without handing it to voice input', async () => {
    const voice = vi.fn();
    const releaseVoice = acquireOverlayEscape(voice)!;
    const overlay = pool.ensure(display)!;
    const contents = overlay.window.webContents;
    pool.markShellReady(contents, contents.mainFrame);
    const session = new RegionScreenshotSession({
      pool,
      captures: [{ display, image }],
      helper: {} as SnapshotHelper,
      windows: [],
      lastRegions: new Map(),
      onClosed: vi.fn(),
      onResult: vi.fn(),
    });
    await session.open();
    windows[0].isFocused.mockReturnValue(true);
    session.focused(contents, contents.mainFrame, session.token);
    const escape = mocks.register.mock.calls[0][1];
    escape();
    expect(windows[0].webContents.sendInputEvent).toHaveBeenCalledWith({
      type: 'keyDown',
      keyCode: 'Escape',
    });
    expect(session.isClosed).toBe(false);
    expect(voice).not.toHaveBeenCalled();
    session.close();
    escape();
    expect(voice).toHaveBeenCalledTimes(1);
    releaseVoice();
  });

  it.each(['video', 'gif'] as const)('keeps global Escape during %s countdown and releases it once recording starts', async (mode) => {
    const largeDisplay = { ...display, bounds: { x: 0, y: 0, width: 1280, height: 900 }, scaleFactor: 1 };
    mocks.screen.getAllDisplays.mockReturnValue([largeDisplay]);
    const crop = { getSize: () => ({ width: 400, height: 300 }), toBitmap: () => Buffer.alloc(400 * 300 * 4), resize: () => crop };
    const source = { getSize: () => ({ width: 1280, height: 900 }), toBitmap: () => Buffer.alloc(1280 * 900 * 4), crop: () => crop } as unknown as NativeImage;
    const selected = { x: 0, y: 0, width: 400, height: 300 };

    const countdownOverlay = pool.ensure(largeDisplay)!;
    const countdownOwner = countdownOverlay.window.webContents;
    pool.markShellReady(countdownOwner, countdownOwner.mainFrame);
    const countdownSession = new RegionScreenshotSession({
      pool,
      captures: [{ display: largeDisplay, image: source }],
      helper: {} as SnapshotHelper,
      windows: [],
      lastRegions: new Map(),
      onClosed: vi.fn(),
      onResult: vi.fn(),
    });
    await countdownSession.open();
    countdownSession.painted(countdownOwner, countdownOwner.mainFrame, countdownSession.token);
    expect(countdownSession.startLive(countdownOwner, countdownOwner.mainFrame, countdownSession.token, mode, selected)).not.toBeNull();
    expect(mocks.unregister).not.toHaveBeenCalled();
    const countdownEscape = mocks.register.mock.calls.at(-1)![1] as () => void;
    countdownEscape();
    expect(countdownSession.isClosed).toBe(true);
    expect(mocks.unregister).toHaveBeenCalledTimes(1);

    mocks.register.mockClear();
    mocks.unregister.mockClear();
    const voice = vi.fn();
    const releaseVoice = acquireOverlayEscape(voice)!;
    const recordingSession = new RegionScreenshotSession({
      pool,
      captures: [{ display: largeDisplay, image: source }],
      helper: {} as SnapshotHelper,
      windows: [],
      lastRegions: new Map(),
      onClosed: vi.fn(),
      onResult: vi.fn(),
    });
    try {
      await recordingSession.open();
      recordingSession.painted(countdownOwner, countdownOwner.mainFrame, recordingSession.token);
      expect(recordingSession.startLive(countdownOwner, countdownOwner.mainFrame, recordingSession.token, mode, selected)).not.toBeNull();
      mocks.liveCapture.mockResolvedValueOnce({ width: 400, height: 300, data: new Uint8Array(400 * 300 * 4) });
      expect(await recordingSession.liveFrame(countdownOwner, countdownOwner.mainFrame, recordingSession.token, false)).not.toBeNull();

      const sharedEscape = mocks.register.mock.calls[0][1] as () => void;
      sharedEscape();
      expect(recordingSession.isClosed).toBe(false);
      expect(voice).toHaveBeenCalledTimes(1);
      releaseVoice();
      expect(mocks.unregister).toHaveBeenCalledExactlyOnceWith('Escape');

      mocks.register.mockClear();
      const clip = mode === 'gif'
        ? new Uint8Array([...Buffer.from('GIF89a'), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x3b])
        : (() => {
            const bytes = new Uint8Array(24);
            new DataView(bytes.buffer).setUint32(0, 24);
            bytes.set(Buffer.from('ftypisom'), 4);
            bytes.set(Buffer.from('iso2mp41'), 16);
            return bytes;
          })();
      mocks.saveRecording.mockResolvedValueOnce(false);
      expect(await recordingSession.saveRecording(countdownOwner, countdownOwner.mainFrame, recordingSession.token, clip, mode === 'gif' ? 'gif' : 'mp4')).toBe(false);
      expect(mocks.register).not.toHaveBeenCalled();
      expect(recordingSession.isClosed).toBe(false);
    } finally {
      recordingSession.close();
      releaseVoice();
    }
  });

  it('converts Linux X11 physical window coordinates and excludes overlays on hit-test and scroll', async () => {
    vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'linux' }));
    const scaledDisplay = {
      id: 10,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
      scaleFactor: 2,
    } as unknown as Electron.Display;
    const dipToScreenPoint = mocks.screen.dipToScreenPoint;
    delete (mocks.screen as unknown as Record<string, unknown>).dipToScreenPoint;
    mocks.screen.getAllDisplays.mockReturnValue([scaledDisplay]);
    const capturedWindow = { handle: 500, pid: 1234, rect: [200, 100, 600, 500] as [number, number, number, number] };
    const helper = {
      windowAt: vi.fn(async () => capturedWindow),
      elements: vi.fn(async () => ({ rects: [] })),
      scrollTarget: vi.fn(async () => capturedWindow),
      scroll: vi.fn(async () => true),
      keys: vi.fn(async () => []),
      dispose: vi.fn(),
    } as unknown as SnapshotHelper;
    try {
      const overlay = pool.ensure(scaledDisplay)!;
      const contents = overlay.window.webContents;
      pool.markShellReady(contents, contents.mainFrame);
      const bigImage = {
        getSize: () => ({ width: 1600, height: 1200 }),
        toBitmap: () => Buffer.alloc(1600 * 1200 * 4),
        crop: () => ({
          resize: () => ({
            getSize: () => ({ width: 200, height: 200 }),
            toBitmap: () => Buffer.alloc(200 * 200 * 4),
          }),
        }),
      } as unknown as NativeImage;
      const session = new RegionScreenshotSession({
        pool,
        captures: [{ display: scaledDisplay, image: bigImage }],
        helper,
        windows: [capturedWindow],
        lastRegions: new Map(),
        onClosed: vi.fn(),
        onResult: vi.fn(),
      });
      await session.open();
      const begin = vi.mocked(contents.send).mock.calls.find(([ch]) => ch === 'region-screenshot:begin')![1];
      expect(begin.windows).toEqual([{ id: 0, rect: { x: 100, y: 50, width: 200, height: 200 } }]);

      const hit = await session.elementsAt(contents, contents.mainFrame, session.token, 0, 150, 100);
      expect(helper.windowAt).toHaveBeenCalledWith([capturedWindow], 300, 200, [999]);
      expect(hit?.window).toEqual({ id: 0, rect: { x: 100, y: 50, width: 200, height: 200 } });

      const live = session.startLive(contents, contents.mainFrame, session.token, 'scroll', {
        x: 100,
        y: 50,
        width: 200,
        height: 200,
      });
      expect(live).not.toBeNull();
      expect(session.autoScroll(contents, contents.mainFrame, session.token, true)).toBe(true);
      await session.liveFrame(contents, contents.mainFrame, session.token, false);
      expect(helper.scrollTarget).toHaveBeenCalledWith([capturedWindow], 400, 300, [999]);
      expect(helper.scroll).toHaveBeenCalledWith(capturedWindow, 400, 300, -40, [999]);
      session.close();
    } finally {
      vi.unstubAllGlobals();
      mocks.screen.dipToScreenPoint = dipToScreenPoint;
    }
  });

  it('binds the Linux X11 input owner at scroll start, through input-shape holes', async () => {
    vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'linux' }));
    const display = {
      id: 13,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
      scaleFactor: 1,
    } as unknown as Electron.Display;
    mocks.screen.getAllDisplays.mockReturnValue([display]);
    const frontWindow = { handle: 600, pid: 4321, rect: [100, 50, 300, 250] as [number, number, number, number] };
    const backWindow = { handle: 500, pid: 1234, rect: [0, 0, 800, 600] as [number, number, number, number] };
    const helper = {
      scrollTarget: vi.fn(async () => backWindow),
      scroll: vi.fn(async () => true),
      dispose: vi.fn(),
    } as unknown as SnapshotHelper;
    try {
      const overlay = pool.ensure(display)!;
      const contents = overlay.window.webContents;
      pool.markShellReady(contents, contents.mainFrame);
      const bigImage = {
        getSize: () => ({ width: 800, height: 600 }),
        toBitmap: () => Buffer.alloc(800 * 600 * 4),
        crop: () => ({
          resize: () => ({
            getSize: () => ({ width: 200, height: 200 }),
            toBitmap: () => Buffer.alloc(200 * 200 * 4),
          }),
        }),
      } as unknown as NativeImage;
      const session = new RegionScreenshotSession({
        pool,
        captures: [{ display, image: bigImage }],
        helper,
        windows: [frontWindow, backWindow],
        lastRegions: new Map(),
        onClosed: vi.fn(),
        onResult: vi.fn(),
      });
      await session.open();
      expect(session.startLive(contents, contents.mainFrame, session.token, 'scroll', { x: 100, y: 50, width: 200, height: 200 })).not.toBeNull();
      expect(helper.scrollTarget).toHaveBeenCalledTimes(1);
      expect(session.autoScroll(contents, contents.mainFrame, session.token, true)).toBe(true);
      const frame = await session.liveFrame(contents, contents.mainFrame, session.token, false);
      expect(helper.scrollTarget).toHaveBeenCalledTimes(1);
      expect(helper.scroll).toHaveBeenCalledWith(backWindow, 200, 150, -40, [999]);
      expect(frame?.autoScrolling).toBe(true);
      session.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('disables Linux X11 window snapping and auto scroll when display scaling is mixed', async () => {
    vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'linux' }));
    const primary = {
      id: 11,
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
      scaleFactor: 1,
    } as unknown as Electron.Display;
    const secondary = { ...primary, id: 12, bounds: { x: 800, y: 0, width: 800, height: 600 }, scaleFactor: 2 } as unknown as Electron.Display;
    mocks.screen.getAllDisplays.mockReturnValue([primary, secondary]);
    const capturedWindow = { handle: 500, pid: 1234, rect: [200, 100, 600, 500] as [number, number, number, number] };
    const helper = { windowAt: vi.fn(async () => capturedWindow), dispose: vi.fn() } as unknown as SnapshotHelper;
    try {
      const overlay = pool.ensure(primary)!;
      const contents = overlay.window.webContents;
      pool.markShellReady(contents, contents.mainFrame);
      const session = new RegionScreenshotSession({
        pool,
        captures: [{ display: primary, image }],
        helper,
        windows: [capturedWindow],
        lastRegions: new Map(),
        onClosed: vi.fn(),
        onResult: vi.fn(),
      });
      await session.open();
      const begin = vi.mocked(contents.send).mock.calls.find(([ch]) => ch === 'region-screenshot:begin')![1];
      expect(begin.windows).toEqual([]);
      expect(await session.elementsAt(contents, contents.mainFrame, session.token, 0, 300, 200)).toBeNull();
      expect(helper.windowAt).not.toHaveBeenCalled();
      session.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('invokes onBeforeResultClose before hiding the overlay or editor window on export', async () => {
    const order: string[] = [];
    const overlay = pool.ensure(display)!;
    const overlayContents = overlay.window.webContents;
    pool.markShellReady(overlayContents, overlayContents.mainFrame);
    const session = new RegionScreenshotSession({
      pool,
      captures: [{ display, image }],
      helper: {} as SnapshotHelper,
      windows: [],
      lastRegions: new Map(),
      onBeforeResultClose: (action) => {
        order.push(`session:before:${action}:${overlay.window.isVisible()}`);
      },
      onClosed: () => {
        order.push(`session:closed:${overlay.window.isVisible()}`);
      },
      onResult: ({ action }) => {
        order.push(`session:result:${action}`);
      },
    });
    await session.open();
    session.painted(overlayContents, overlayContents.mainFrame, session.token);
    expect(session.export(overlayContents, overlayContents.mainFrame, session.token, {
      action: 'attach',
      selection: { x: 1, y: 2, width: 2, height: 2 },
      image: { width: 2, height: 2, data: new Uint8Array(16) },
    })).toBe(true);
    expect(order).toEqual([
      'session:before:attach:true',
      'session:closed:false',
      'session:result:attach',
    ]);

    const editorOrder: string[] = [];
    const editor = new ScreenshotEditor(
      ({ action }) => {
        editorOrder.push(`editor:result:${action}`);
      },
      (action, scope, target) => {
        editorOrder.push(`editor:before:${action}:${scope}:${target?.draftKey ?? ''}:${editorWin.isVisible()}`);
      },
    );
    editor.registerIpc();
    editor.prewarm();
    const editorWin = windows.at(-1)!;
    const event = { sender: editorWin.webContents, senderFrame: editorWin.webContents.mainFrame };
    const signal = (channel: string, ...args: unknown[]) => mocks.handlers.get(channel)!(event, ...args);
    const bitmap = { width: 2, height: 2, data: new Uint8Array(16) };
    try {
      signal(E.READY);
      expect(editor.open(bitmap, display, { x: 1, y: 2, width: 2, height: 2 }, 'owner-a:1', { draftKey: 'task-win' })).toBe(true);
      const token = editorWin.webContents.send.mock.calls.find(([name]) => name === E.BEGIN)![1].token;
      signal(E.PAINTED, token);
      expect(await signal(E.EXPORT, token, { action: 'attach', image: bitmap })).toBe(true);
      expect(editorWin.isVisible()).toBe(false);
      expect(editorOrder).toEqual([
        'editor:before:attach:owner-a:1:task-win:true',
        'editor:result:attach',
      ]);
    } finally {
      editor.dispose();
    }
  });
});
