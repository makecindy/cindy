import { app, type BrowserWindow } from 'electron';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getSystemErrorMap } from 'node:util';
import { isHardwareAccelerationDisabled } from './gpuRenderingPolicy';
import { createLogger } from './logger';
import type { VibrancyConfig } from './vibrancyConfig';

export interface MacWindowFullscreenInspection {
  styleMaskFullScreen: boolean;
  onActiveSpace: boolean;
  visible: boolean;
  spaceTypes: number[] | null;
  cgBounds: { x: number; y: number; width: number; height: number } | null;
  cgOnScreen: boolean | null;
}

export interface MacAwaySignal {
  writeFd: number;
  watchLock(handle: Buffer): boolean;
}

interface NativeDesktopBlur {
  openAwaySignal?(): MacAwaySignal | null;
  apply(handle: Buffer, radius: number): boolean;
  setSidebar(handle: Buffer, width: number, dark: boolean): boolean;
  watchOcclusion?(handle: Buffer, callback: (occluded: boolean) => void): (() => void) | null;
  inspectFullscreen?(handle: Buffer): MacWindowFullscreenInspection | null;
  configurePrivacyMask?(handle: Buffer, lowered: boolean): boolean;
}
const log = createLogger('macosDesktopBlur');
const requireNative = createRequire(__filename);
const nativeAwayErrorCodes = new Set([
  ...Array.from(getSystemErrorMap().values(), ([code]) => code),
  'ERR_DLOPEN_FAILED',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_ARG_VALUE',
  'ERR_OUT_OF_RANGE',
]);
let rawNative: NativeDesktopBlur | null | undefined;
function loadRawAddon(): NativeDesktopBlur | null {
  if (rawNative !== undefined) return rawNative;
  try {
    const base = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
    rawNative = requireNative(path.join(base, 'tools/desktop-blur/cindy-desktop-blur.node')) as NativeDesktopBlur;
  } catch {
    log.warn('Native desktop blur unavailable; retaining system material');
    rawNative = null;
  }
  return rawNative;
}
function load(): NativeDesktopBlur | null {
  if (isHardwareAccelerationDisabled() || process.env.XDT_DISABLE_DESKTOP_BLUR === '1') {
    return null;
  }
  return loadRawAddon();
}

export function watchMacWindowOcclusion(
  win: BrowserWindow,
  callback: (occluded: boolean) => void,
  getNative: () => NativeDesktopBlur | null = loadRawAddon,
  platform: NodeJS.Platform = process.platform,
): (() => void) | null {
  if (platform !== 'darwin' || win.isDestroyed()) return null;
  try {
    return getNative()?.watchOcclusion?.(win.getNativeWindowHandle(), callback) ?? null;
  } catch {
    log.warn('Native window occlusion unavailable; retaining page visibility handling');
    return null;
  }
}

export function inspectMacWindowFullscreen(
  win: BrowserWindow,
  getNative: () => NativeDesktopBlur | null = loadRawAddon,
  platform: NodeJS.Platform = process.platform,
): MacWindowFullscreenInspection | null {
  if (platform !== 'darwin' || win.isDestroyed()) return null;
  try {
    const inspect = getNative()?.inspectFullscreen;
    if (typeof inspect !== 'function') return null;
    return inspect(win.getNativeWindowHandle()) ?? null;
  } catch {
    return null;
  }
}

export function openMacAwaySignal(
  getNative: () => NativeDesktopBlur | null = loadRawAddon,
  platform: NodeJS.Platform = process.platform,
): MacAwaySignal | null {
  if (platform !== 'darwin') return null;
  const stage = 'openAwaySignal';
  let code = 'API_UNAVAILABLE';
  try {
    const native = getNative();
    if (!native) return null;
    if (typeof native.openAwaySignal === 'function') {
      const signal = native.openAwaySignal();
      if (signal) return signal;
      code = 'NO_SIGNAL';
    }
  } catch (error) {
    const nativeCode: unknown = error instanceof Error
      ? Object.getOwnPropertyDescriptor(error, 'code')?.value
      : undefined;
    code = typeof nativeCode === 'string' && nativeAwayErrorCodes.has(nativeCode)
      ? nativeCode
      : 'NATIVE_CALL_FAILED';
  }
  log.warn('Native away lock signal unavailable', { stage, code });
  return null;
}

export function configureMacPrivacyMask(
  win: BrowserWindow,
  lowered: boolean,
  getNative: () => NativeDesktopBlur | null = loadRawAddon,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin' || win.isDestroyed()) return false;
  try {
    const configure = getNative()?.configurePrivacyMask;
    if (typeof configure !== 'function') return false;
    return configure(win.getNativeWindowHandle(), lowered) === true;
  } catch {
    return false;
  }
}

const activeWindows = new WeakSet<BrowserWindow>();
const appliedRadii = new WeakMap<BrowserWindow, number>();
const backgroundColors = new WeakMap<BrowserWindow, string>();
const materials = new WeakMap<BrowserWindow, string | null>();
const warnedWindows = new WeakSet<BrowserWindow>();
const sidebarWidths = new WeakMap<BrowserWindow, number>();
const backdropConfigs = new WeakMap<BrowserWindow, VibrancyConfig>();
const activeSidebars = new WeakMap<BrowserWindow, { width: number; dark: boolean }>();
const sidebarNeedsSync = new WeakSet<BrowserWindow>();

function setMaterial(win: BrowserWindow, material: string | null): void {
  if (materials.has(win) && materials.get(win) === material) return;
  win.setVibrancy(material as 'under-window' | null);
  materials.set(win, material);
  if (activeSidebars.has(win)) sidebarNeedsSync.add(win);
}

function syncSidebar(win: BrowserWindow, getNative: () => NativeDesktopBlur | null): void {
  const config = backdropConfigs.get(win);
  const material = config?.sidebarMaterial;
  const radiusFailed = config?.desktopBlurRadius !== undefined && !appliedRadii.has(win);
  const cssWidth = material && !radiusFailed ? sidebarWidths.get(win) ?? 0 : 0;
  if (!cssWidth && !activeSidebars.has(win)) return;
  const width = Math.min(cssWidth * win.webContents.getZoomFactor(), win.getContentBounds().width, 16384);
  const dark = material === 'dark';
  try {
    if (width > 0) {
      setMaterial(win, 'hud');
      const previous = activeSidebars.get(win);
      if (previous?.width === width && previous.dark === dark && !sidebarNeedsSync.has(win)) return;
    } else if (config?.desktopBlurRadius !== undefined && !radiusFailed) setMaterial(win, null);
    if (getNative()?.setSidebar(win.getNativeWindowHandle(), width, dark)) {
      if (width > 0) activeSidebars.set(win, { width, dark });
      else activeSidebars.delete(win);
      sidebarNeedsSync.delete(win);
      return;
    }
  } catch { }
  if (width > 0) setMaterial(win, null);
  if (!warnedWindows.has(win)) {
    warnedWindows.add(win);
    log.warn('Sidebar material unavailable; retaining sidebar tint');
  }
}

export function setMacSidebarWidth(
  win: BrowserWindow,
  rawWidth: unknown,
  getNative: () => NativeDesktopBlur | null = load,
): void {
  if (win.isDestroyed() || typeof rawWidth !== 'number' || !Number.isFinite(rawWidth)
    || rawWidth < 0 || rawWidth > 16384) return;
  sidebarWidths.set(win, rawWidth);
  syncSidebar(win, getNative);
}

export function refreshMacSidebarGeometry(
  win: BrowserWindow,
  getNative: () => NativeDesktopBlur | null = load,
): void {
  if (!win.isDestroyed()) syncSidebar(win, getNative);
}

export function applyMacWindowBackdrop(
  win: BrowserWindow,
  config: VibrancyConfig,
  getNative: () => NativeDesktopBlur | null = load,
): void {
  if (win.isDestroyed()) return;
  if (backgroundColors.get(win) !== config.backgroundColor) {
    win.setBackgroundColor(config.backgroundColor);
    backgroundColors.set(win, config.backgroundColor);
    appliedRadii.delete(win);
    if (activeSidebars.has(win)) sidebarNeedsSync.add(win);
  }
  backdropConfigs.set(win, config);
  applyBackdrop(win, config, getNative);
  syncSidebar(win, getNative);
}

function applyBackdrop(
  win: BrowserWindow,
  config: VibrancyConfig,
  getNative: () => NativeDesktopBlur | null,
): void {
  const radius = config.desktopBlurRadius;
  if (radius === undefined && activeSidebars.has(win)) setMaterial(win, null);
  if (radius === undefined && !activeWindows.has(win)) {
    setMaterial(win, config.vibrancy);
    return;
  }
  if (radius !== undefined && appliedRadii.get(win) === radius) return;
  if (!activeSidebars.has(win)) setMaterial(win, null);
  try {
    if (getNative()?.apply(win.getNativeWindowHandle(), radius ?? 0)) {
      if (radius !== undefined) {
        activeWindows.add(win);
        appliedRadii.set(win, radius);
      }
      else {
        activeWindows.delete(win);
        appliedRadii.delete(win);
        setMaterial(win, config.vibrancy);
      }
      return;
    }
  } catch {
  }
  appliedRadii.delete(win);
  if (!warnedWindows.has(win)) {
    warnedWindows.add(win);
    log.warn('Desktop blur radius could not be applied; retaining system material');
  }
  setMaterial(win, config.vibrancy);
}
