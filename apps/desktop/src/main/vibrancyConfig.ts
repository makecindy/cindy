import type { BrowserWindow } from 'electron';
import { isHardwareAccelerationDisabled } from './gpuRenderingPolicy.js';
import { createLogger } from './logger.js';
import {
  CINDY_ACRYLIC_WINDOW_BACKING,
  isWindowsBackdropMaterial,
  type WindowsBackdropMaterial,
} from '../shared/windowBackdrop.js';

export type { WindowsBackdropMaterial } from '../shared/windowBackdrop.js';

const log = createLogger('vibrancyConfig');

export interface VibrancyConfig {
  vibrancy: string | null;
  backgroundColor: string;
  backgroundMaterial?: WindowsBackdropMaterial;
  desktopBlurRadius?: number;
  sidebarMaterial?: 'light' | 'dark';
}

export interface ResolveVibrancyConfigOptions {
  getSystemVersion?: () => string;
  wallpaperCovered?: boolean;
  desktopBlur?: number | null;
  gpuFallback?: boolean;
}

const wallpaperCoveredWindows = new WeakSet<BrowserWindow>();
const desktopBlurWindows = new WeakMap<BrowserWindow, number>();

export function setWindowDesktopBlur(win: BrowserWindow, blur: number | null): void {
  if (blur === null) desktopBlurWindows.delete(win);
  else desktopBlurWindows.set(win, blur);
}

export function setWindowWallpaperCovered(win: BrowserWindow, covered: boolean): void {
  if (covered) wallpaperCoveredWindows.add(win);
  else wallpaperCoveredWindows.delete(win);
}

export function resolveWindowVibrancyConfig(
  win: BrowserWindow,
  familyId: string,
  isDark: boolean,
  platform: string,
  options?: ResolveVibrancyConfigOptions,
): VibrancyConfig {
  return resolveVibrancyConfig(familyId, isDark, platform, {
    ...options,
    wallpaperCovered: wallpaperCoveredWindows.has(win),
    desktopBlur: desktopBlurWindows.get(win),
  });
}

function readWindowsSystemVersion(options?: ResolveVibrancyConfigOptions): string | null {
  try {
    if (options?.getSystemVersion) return options.getSystemVersion();
    const getSystemVersion = (process as NodeJS.Process & { getSystemVersion?: () => string })
      .getSystemVersion;
    return typeof getSystemVersion === 'function' ? getSystemVersion() : null;
  } catch {
    return null;
  }
}

function parseWindowsBuild(systemVersion: string | null): number | null {
  if (!systemVersion) return null;
  const parts = systemVersion.trim().split('.');
  if (parts.length < 3) return null;
  const build = Number.parseInt(parts[2] ?? '', 10);
  return Number.isFinite(build) ? build : null;
}

const WINDOWS_SYSTEM_BACKDROP_MIN_BUILD = 22621;

function supportsWindowsSystemBackdrop(options?: ResolveVibrancyConfigOptions): boolean {
  const build = parseWindowsBuild(readWindowsSystemVersion(options));
  return build !== null && build >= WINDOWS_SYSTEM_BACKDROP_MIN_BUILD;
}

const windowsTransparentWindows = new WeakSet<BrowserWindow>();

export function markWindowsTransparentWindow(win: BrowserWindow): void {
  windowsTransparentWindows.add(win);
}

export function isWindowsTransparentWindow(win: BrowserWindow): boolean {
  return windowsTransparentWindows.has(win);
}

export function needsWindowsTransparentWindow(config: VibrancyConfig): boolean {
  return config.backgroundMaterial === 'none' && config.backgroundColor === '#00000000';
}

export function resolveWindowsWindowTransparent(
  creationConfig: VibrancyConfig,
  rememberedNeed: boolean | undefined,
): boolean {
  return rememberedNeed === true || needsWindowsTransparentWindow(creationConfig);
}

export function fitWindowsBackdropToWindow(
  config: VibrancyConfig,
  windowIsTransparent: boolean,
  isDark: boolean,
  options?: ResolveVibrancyConfigOptions,
): VibrancyConfig {
  if (windowIsTransparent || !needsWindowsTransparentWindow(config)) return config;
  if (!supportsWindowsSystemBackdrop(options)) {
    return { ...config, backgroundColor: opaqueSurfaceColor(isDark) };
  }
  return { ...config, backgroundMaterial: 'acrylic' };
}

function opaqueSurfaceColor(isDark: boolean): string {
  return isDark ? '#1f1f1e' : '#f8f8f6';
}

const macTransparentWindows = new WeakSet<BrowserWindow>();

export function markMacTransparentWindow(win: BrowserWindow): void {
  macTransparentWindows.add(win);
}

export function isMacTransparentWindow(win: BrowserWindow): boolean {
  return macTransparentWindows.has(win);
}

export function needsMacTransparentWindow(config: VibrancyConfig): boolean {
  return (
    config.desktopBlurRadius !== undefined ||
    (config.vibrancy === null && config.backgroundColor === '#00000000')
  );
}

export function resolveMacWindowTransparent(
  creationConfig: VibrancyConfig,
  rememberedNeed: boolean | undefined,
): boolean {
  return rememberedNeed === true || needsMacTransparentWindow(creationConfig);
}

export function fitMacBackdropToWindow(
  config: VibrancyConfig,
  windowIsTransparent: boolean,
): VibrancyConfig {
  if (windowIsTransparent || !needsMacTransparentWindow(config)) return config;
  const fitted: VibrancyConfig = {
    vibrancy: config.vibrancy ?? 'under-window',
    backgroundColor: config.backgroundColor,
  };
  if (config.backgroundMaterial !== undefined) {
    fitted.backgroundMaterial = config.backgroundMaterial;
  }
  return fitted;
}

function resolveBackdropMaterial(): WindowsBackdropMaterial {
  const raw = process.env.XDT_BACKDROP_MATERIAL;
  if (!raw) return 'acrylic';
  if (isWindowsBackdropMaterial(raw)) return raw;
  log.warn(`Invalid XDT_BACKDROP_MATERIAL '${raw}', falling back to acrylic.`);
  return 'acrylic';
}

function resolveWindowsBackdropColor(material: WindowsBackdropMaterial, isDark: boolean): string {
  if (material !== 'acrylic') return '#00000000';
  return isDark ? CINDY_ACRYLIC_WINDOW_BACKING.dark : CINDY_ACRYLIC_WINDOW_BACKING.light;
}

export function resolveVibrancyConfig(
  familyId: string,
  isDark: boolean,
  platform: string,
  options?: ResolveVibrancyConfigOptions,
): VibrancyConfig {
  const opaqueBg = opaqueSurfaceColor(isDark);
  const gpuFallback = options?.gpuFallback ?? isHardwareAccelerationDisabled();
  if (gpuFallback) {
    return {
      vibrancy: null,
      backgroundColor: opaqueBg,
      ...(platform === 'win32' ? { backgroundMaterial: 'none' as const } : {}),
    };
  }
  if (!options?.wallpaperCovered && typeof options?.desktopBlur === 'number') {
    return {
      vibrancy: platform === 'darwin' && options.desktopBlur ? 'under-window' : null,
      backgroundColor: '#00000000',
      ...(platform === 'darwin' ? { desktopBlurRadius: options.desktopBlur } : {}),
      ...(platform === 'darwin' && familyId === 'cindy'
        ? { sidebarMaterial: isDark ? 'dark' as const : 'light' as const } : {}),
      ...(platform === 'win32' ? {
        backgroundMaterial: options.desktopBlur && supportsWindowsSystemBackdrop(options)
          ? 'acrylic' : 'none',
      } : {}),
    };
  }
  const isCindy = familyId === 'cindy' && !options?.wallpaperCovered;
  if (platform === 'darwin') {
    const material = process.env.XDT_VIBRANCY_MATERIAL || 'hud';
    return {
      vibrancy: isCindy && material !== 'none' ? material : null,
      backgroundColor: isCindy ? '#00000000' : opaqueBg,
    };
  }
  if (platform === 'win32') {
    if (isCindy && supportsWindowsSystemBackdrop(options)) {
      const backgroundMaterial = resolveBackdropMaterial();
      return {
        vibrancy: null,
        backgroundColor: resolveWindowsBackdropColor(backgroundMaterial, isDark),
        backgroundMaterial,
      };
    }
    return { vibrancy: null, backgroundColor: opaqueBg, backgroundMaterial: 'none' };
  }
  return { vibrancy: null, backgroundColor: opaqueBg };
}
