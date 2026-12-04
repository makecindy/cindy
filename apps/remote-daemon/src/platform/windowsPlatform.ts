import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  isRemoteDesktopCursor,
  type RemoteDesktopCursorFrame,
  type RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import { isStrictBase64Chars } from '@cindy/maker-shared';
import {
  resolveDefaultNativeMediaBinary,
  type NativeVideoSource,
} from '../media/nativeMediaClient.js';
import type { ResolveVideoSourceContext } from '../remoteDesktopService.js';
import type { NativeInputDisplayBounds } from './nativeInputBridge.js';

const execFileAsync = promisify(execFile);

export interface WindowsNativeDisplay extends NativeInputDisplayBounds {
  scaleFactor: number;
  primary: boolean;
}

const VALID_WIN_DISPLAY_ID = /^[A-Za-z0-9:._-]{1,64}$/;

/**
 * Strictly parse and validate physical Windows monitor bounds emitted by
 * `cindy-remote-media.exe --list-displays` (PerMonitorV2 `EnumDisplayMonitors`).
 * Rejects missing, non-finite, or zero/negative dimensions — never guesses 1920x1080.
 */
export function parseWindowsDisplaysJson(raw: string): WindowsNativeDisplay[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed) || parsed.length > 32) return [];
  const displays: WindowsNativeDisplay[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const d = item as Record<string, unknown>;
    if (
      typeof d.id !== 'string' ||
      !VALID_WIN_DISPLAY_ID.test(d.id) ||
      typeof d.name !== 'string' ||
      d.name.length === 0 ||
      d.name.length > 128 ||
      typeof d.x !== 'number' ||
      typeof d.y !== 'number' ||
      typeof d.width !== 'number' ||
      typeof d.height !== 'number' ||
      !Number.isSafeInteger(d.x) ||
      !Number.isSafeInteger(d.y) ||
      !Number.isSafeInteger(d.width) ||
      !Number.isSafeInteger(d.height) ||
      Math.abs(d.x) > 65_536 ||
      Math.abs(d.y) > 65_536 ||
      d.width < 1 ||
      d.width > 16_384 ||
      d.height < 1 ||
      d.height > 16_384
    ) {
      continue;
    }
    const scaleFactor =
      typeof d.scaleFactor === 'number' &&
      Number.isFinite(d.scaleFactor) &&
      d.scaleFactor >= 0.25 &&
      d.scaleFactor <= 8
        ? d.scaleFactor
        : 1;
    displays.push({
      id: d.id,
      name: d.name,
      x: d.x,
      y: d.y,
      width: d.width,
      height: d.height,
      scaleFactor,
      primary: d.primary === true,
    });
  }
  return displays;
}

export async function probeWindowsDisplays(
  mediaBinaryPath: string = resolveDefaultNativeMediaBinary(),
): Promise<WindowsNativeDisplay[]> {
  if (!mediaBinaryPath) return [];
  try {
    const { stdout } = await execFileAsync(mediaBinaryPath, ['--list-displays'], {
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    });
    return parseWindowsDisplaysJson(stdout);
  } catch {
    return [];
  }
}

export function buildWindowsVideoSource(
  display: WindowsNativeDisplay,
  settings?: RemoteDesktopVideoSettings,
  context?: ResolveVideoSourceContext,
): Extract<NativeVideoSource, { kind: 'windows-display' }> {
  const fps = settings?.fps === 60 ? 60 : 30;
  const maxEdge = settings?.quality === 'saver' ? 1600 : 2560;
  return {
    kind: 'windows-display',
    x: display.x,
    y: display.y,
    width: display.width,
    height: display.height,
    scaleFactor: display.scaleFactor,
    fps,
    maxEdge,
    cursorOverlay: context?.cursorOverlay === true,
  };
}

export async function readWindowsSnapshot(
  mediaBinaryPath: string,
  display: WindowsNativeDisplay,
  cursorOverlay = false,
  quality = 70,
): Promise<string | RemoteDesktopCursorFrame | null> {
  if (!mediaBinaryPath) return null;
  const args = [
    '--snapshot',
    String(display.x),
    String(display.y),
    String(display.width),
    String(display.height),
    '--scale',
    String(display.scaleFactor),
    '--quality',
    String(Math.max(25, Math.min(95, Math.round(quality)))),
    ...(cursorOverlay ? ['--cursor-overlay'] : []),
  ];
  try {
    const { stdout } = await execFileAsync(mediaBinaryPath, args, {
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    const line = stdout.trim();
    if (!line) return null;
    if (cursorOverlay) {
      const parsed = JSON.parse(line) as { jpeg?: unknown; cursor?: unknown };
      if (
        typeof parsed.jpeg !== 'string' ||
        parsed.jpeg.length === 0 ||
        parsed.jpeg.length > 1_400_000 ||
        !isStrictBase64Chars(parsed.jpeg)
      ) {
        return null;
      }
      const cursor =
        parsed.cursor !== null && isRemoteDesktopCursor(parsed.cursor) ? parsed.cursor : null;
      return { jpeg: parsed.jpeg, cursor };
    }
    return line.length <= 1_400_000 && isStrictBase64Chars(line) ? line : null;
  } catch {
    return null;
  }
}
