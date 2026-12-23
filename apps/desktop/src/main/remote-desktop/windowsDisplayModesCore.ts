import { execFile } from 'node:child_process';
import type { RemoteDesktopDisplayMode } from '@cindy/device-link';

const MODE_ID_PATTERN = /^[0-9]{1,10}$/;
const DEVICE_NAME_PATTERN = /^\\\\\.\\[A-Za-z0-9_.-]{1,27}$/;
const MODE_ID_STRIDE = 100_000;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 240;
const MAX_DIMENSION = 16_384;
const MAX_MODES = 256;
const WAIT_ATTEMPTS = 100;
const WAIT_INTERVAL_MS = 50;
export const WINDOWS_DISPLAY_RECT_TOLERANCE = 2;

export interface WindowsDisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowsDisplayRestoreState {
  device: string;
  width: number;
  height: number;
  hz: number | null;
  bpp: number | null;
  orientation: number | null;
  displayFlags: number | null;
  fixedOutput: number | null;
}

export interface ParsedWindowsDisplayModes {
  device: string;
  restore: WindowsDisplayRestoreState;
  modes: RemoteDesktopDisplayMode[];
}

export type WindowsDisplayModesExec = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
) => Promise<{ stdout: string }>;

function defaultExec(
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { encoding: 'utf8', ...options }, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout ?? '') });
    });
    child.stdin?.on?.('error', () => {});
    child.stdin?.end?.();
  });
}

function isValidRect(rect: WindowsDisplayRect | null | undefined): rect is WindowsDisplayRect {
  return (
    Boolean(rect) &&
    Number.isSafeInteger(rect!.x) &&
    Number.isSafeInteger(rect!.y) &&
    Number.isSafeInteger(rect!.width) &&
    Number.isSafeInteger(rect!.height) &&
    Math.abs(rect!.x) <= 65_536 &&
    Math.abs(rect!.y) <= 65_536 &&
    rect!.width >= MIN_WIDTH &&
    rect!.width <= MAX_DIMENSION &&
    rect!.height >= MIN_HEIGHT &&
    rect!.height <= MAX_DIMENSION
  );
}

function parseOptionalU32(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff) {
    return value;
  }
  return undefined;
}

export function encodeWindowsModeId(width: number, height: number): string | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < MIN_WIDTH ||
    width > MAX_DIMENSION ||
    height < MIN_HEIGHT ||
    height > MAX_DIMENSION
  ) {
    return null;
  }
  return String(width * MODE_ID_STRIDE + height);
}

export function parseWindowsDisplayModesOutput(raw: string): ParsedWindowsDisplayModes {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  const value = parsed as Record<string, unknown>;
  const device = value.device;
  if (typeof device !== 'string' || !DEVICE_NAME_PATTERN.test(device)) {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  const restoreRaw = value.restore;
  if (!restoreRaw || typeof restoreRaw !== 'object' || Array.isArray(restoreRaw)) {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  const r = restoreRaw as Record<string, unknown>;
  const width = r.width;
  const height = r.height;
  const hz = parseOptionalU32(r.hz);
  const bpp = parseOptionalU32(r.bpp);
  const orientation = parseOptionalU32(r.orientation);
  const displayFlags = parseOptionalU32(r.displayFlags);
  const fixedOutput = parseOptionalU32(r.fixedOutput);
  if (
    typeof width !== 'number' ||
    !Number.isInteger(width) ||
    width < MIN_WIDTH ||
    width > MAX_DIMENSION ||
    typeof height !== 'number' ||
    !Number.isInteger(height) ||
    height < MIN_HEIGHT ||
    height > MAX_DIMENSION ||
    hz === undefined ||
    bpp === undefined ||
    orientation === undefined ||
    displayFlags === undefined ||
    fixedOutput === undefined
  ) {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  const modesRaw = value.modes;
  if (!Array.isArray(modesRaw) || modesRaw.length < 2 || modesRaw.length > MAX_MODES) {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  const modes: RemoteDesktopDisplayMode[] = [];
  let currentCount = 0;
  for (const item of modesRaw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    }
    const mode = item as Record<string, unknown>;
    if (
      typeof mode.id !== 'string' ||
      !MODE_ID_PATTERN.test(mode.id) ||
      typeof mode.width !== 'number' ||
      !Number.isInteger(mode.width) ||
      mode.width < MIN_WIDTH ||
      mode.width > MAX_DIMENSION ||
      typeof mode.height !== 'number' ||
      !Number.isInteger(mode.height) ||
      mode.height < MIN_HEIGHT ||
      mode.height > MAX_DIMENSION ||
      typeof mode.current !== 'boolean' ||
      (mode.native !== undefined && typeof mode.native !== 'boolean')
    ) {
      throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    }
    if (mode.current) currentCount += 1;
    modes.push({
      id: mode.id,
      width: mode.width,
      height: mode.height,
      current: mode.current,
      ...(mode.native !== undefined ? { native: mode.native } : {}),
    });
  }
  if (currentCount !== 1) {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  return {
    device,
    restore: {
      device,
      width,
      height,
      hz,
      bpp,
      orientation,
      displayFlags,
      fixedOutput,
    },
    modes,
  };
}

function restoreArgs(saved: WindowsDisplayRestoreState): string[] {
  const opt = (value: number | null) => (value === null ? '-' : String(value));
  return [
    '--display-mode-restore',
    saved.device,
    String(saved.width),
    String(saved.height),
    opt(saved.hz),
    opt(saved.bpp),
    opt(saved.orientation),
    opt(saved.displayFlags),
    opt(saved.fixedOutput),
  ];
}

function sameWindowsDisplayRestoreState(
  left: WindowsDisplayRestoreState,
  right: WindowsDisplayRestoreState,
): boolean {
  return (
    left.device.toLowerCase() === right.device.toLowerCase() &&
    left.width === right.width &&
    left.height === right.height &&
    left.hz === right.hz &&
    left.bpp === right.bpp &&
    left.orientation === right.orientation &&
    left.displayFlags === right.displayFlags &&
    left.fixedOutput === right.fixedOutput
  );
}

export class WindowsDisplayModesManager {
  private readonly savedRestore = new Map<string, WindowsDisplayRestoreState>();
  private changing = false;

  constructor(
    private readonly resolveBinary: () => Promise<string | null> | string | null,
    private readonly run: WindowsDisplayModesExec = defaultExec,
  ) {}

  clearSaved(displayId: string): void {
    this.savedRestore.delete(displayId);
  }

  async available(): Promise<boolean> {
    try {
      const binary = await this.resolveBinary();
      if (!binary) return false;
      const { stdout } = await this.run(binary, ['--display-modes-available'], {
        timeout: 3_000,
        maxBuffer: 256,
        windowsHide: true,
      });
      return stdout.trim() === 'available';
    } catch {
      return false;
    }
  }

  private async readParsed(rect: WindowsDisplayRect): Promise<ParsedWindowsDisplayModes> {
    if (!isValidRect(rect)) throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    const binary = await this.resolveBinary();
    if (!binary) throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    let stdout: string;
    try {
      ({ stdout } = await this.run(
        binary,
        [
          '--display-modes',
          String(rect.x),
          String(rect.y),
          String(rect.width),
          String(rect.height),
        ],
        { timeout: 5_000, maxBuffer: 64_000, windowsHide: true },
      ));
    } catch {
      throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    }
    return parseWindowsDisplayModesOutput(stdout);
  }

  async read(displayId: string, rect: WindowsDisplayRect | null): Promise<RemoteDesktopDisplayMode[]> {
    if (!displayId || !rect) throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    const parsed = await this.readParsed(rect);
    return parsed.modes;
  }

  private async execChange(binary: string, args: string[]): Promise<void> {
    try {
      await this.run(binary, args, {
        timeout: 5_000,
        maxBuffer: 1024,
        windowsHide: true,
      });
    } catch {
      throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    }
  }

  async set(
    displayId: string,
    rect: WindowsDisplayRect | null,
    modeId: string,
    beforeChange: () => void,
    options: { restoringOriginal?: boolean; temporary?: boolean } = {},
  ): Promise<void> {
    if (!MODE_ID_PATTERN.test(modeId)) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    if (this.changing) throw new Error('DESKTOP_DISPLAY_BUSY');
    this.changing = true;
    try {
      const binary = await this.resolveBinary();
      if (!binary) throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
      let saved = this.savedRestore.get(displayId);

      if (options.restoringOriginal) {
        let parsed: ParsedWindowsDisplayModes | undefined;
        if (saved) {
          if (rect) {
            try {
              parsed = await this.readParsed(rect);
            } catch {
              parsed = undefined;
            }
          }
          if (parsed && saved.device.toLowerCase() !== parsed.device.toLowerCase()) {
            this.savedRestore.delete(displayId);
            throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
          }
          if (!parsed || encodeWindowsModeId(saved.width, saved.height) === modeId) {
            beforeChange();
            await this.execChange(binary, restoreArgs(saved));
            this.savedRestore.delete(displayId);
            return;
          }
          this.savedRestore.delete(displayId);
          saved = undefined;
        }
        if (!parsed) {
          if (!rect) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
          parsed = await this.readParsed(rect);
        }
        if (!parsed.modes.some((mode) => mode.id === modeId)) {
          throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
        }
        beforeChange();
        await this.execChange(binary, ['--display-mode', parsed.device, modeId]);
        this.savedRestore.delete(displayId);
        return;
      }

      if (!rect) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
      const parsed = await this.readParsed(rect);
      if (!parsed.modes.some((mode) => mode.id === modeId)) {
        throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
      }

      if (saved && saved.device.toLowerCase() !== parsed.device.toLowerCase()) {
        this.savedRestore.delete(displayId);
        saved = undefined;
      }

      const matchingSavedOriginal =
        saved &&
        saved.device.toLowerCase() === parsed.device.toLowerCase() &&
        encodeWindowsModeId(saved.width, saved.height) === modeId;

      if (options.temporary && !saved) {
        this.savedRestore.set(displayId, parsed.restore);
      }

      let changeIssued = false;
      try {
        beforeChange();
        changeIssued = true;
        if (matchingSavedOriginal && saved) {
          await this.execChange(binary, restoreArgs(saved));
        } else {
          await this.execChange(binary, ['--display-mode', parsed.device, modeId]);
        }
      } catch (error) {
        if (options.temporary && !saved && changeIssued) {
          try {
            const afterFailure = await this.readParsed(rect);
            if (
              afterFailure.device.toLowerCase() !== parsed.device.toLowerCase() ||
              sameWindowsDisplayRestoreState(afterFailure.restore, parsed.restore)
            ) {
              this.savedRestore.delete(displayId);
            }
          } catch {
          }
        } else if (options.temporary && !saved) {
          this.savedRestore.delete(displayId);
        }
        throw error;
      }
      if (!options.temporary) {
        this.savedRestore.delete(displayId);
      }
    } finally {
      this.changing = false;
    }
  }
}

export async function waitForWindowsDisplayRect(
  readRect: () => Promise<WindowsDisplayRect | null> | WindowsDisplayRect | null,
  expected: { width: number; height: number } | undefined,
  requireCurrent: () => void,
  options: { requirePresent?: boolean; attempts?: number; intervalMs?: number } = {},
): Promise<void> {
  const attempts = options.attempts ?? WAIT_ATTEMPTS;
  const intervalMs = options.intervalMs ?? WAIT_INTERVAL_MS;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    requireCurrent();
    const rect = await readRect();
    requireCurrent();
    if (!rect) {
      if (!options.requirePresent) return;
    } else if (
      !expected ||
      (Math.abs(rect.width - expected.width) <= WINDOWS_DISPLAY_RECT_TOLERANCE &&
        Math.abs(rect.height - expected.height) <= WINDOWS_DISPLAY_RECT_TOLERANCE)
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
}
