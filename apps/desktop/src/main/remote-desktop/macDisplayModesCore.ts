import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { RemoteDesktopDisplay, RemoteDesktopDisplayMode } from '@cindy/device-link';

const execFileAsync = promisify(execFile);

export type MacDisplayModesExec = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string }>;

const VALID_MAC_DISPLAY_ID = /^[0-9]{1,10}$/;
const VALID_MAC_MODE_ID = /^[0-9]{1,10}$/;
const MAX_MAC_MODES = 256;
const MAX_MAC_DIMENSION = 16_384;

function isValidMacDisplayId(displayId: string): boolean {
  if (!VALID_MAC_DISPLAY_ID.test(displayId)) return false;
  const value = Number(displayId);
  return Number.isSafeInteger(value) && value > 0 && value <= 0xffff_ffff;
}

function isValidMacModeId(modeId: string): boolean {
  if (!VALID_MAC_MODE_ID.test(modeId)) return false;
  const value = Number(modeId);
  return Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

export function parseMacDisplayModesJson(stdout: string): RemoteDesktopDisplayMode[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_MAC_MODES) {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  const modes = parsed as RemoteDesktopDisplayMode[];
  if (
    !modes.every(
      (mode) =>
        typeof mode?.id === 'string' &&
        isValidMacModeId(mode.id) &&
        Number.isSafeInteger(mode.width) &&
        mode.width > 0 &&
        mode.width <= MAX_MAC_DIMENSION &&
        Number.isSafeInteger(mode.height) &&
        mode.height > 0 &&
        mode.height <= MAX_MAC_DIMENSION &&
        typeof mode.current === 'boolean' &&
        (mode.native === undefined || typeof mode.native === 'boolean'),
    )
  ) {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  return modes;
}

export async function waitForMacDisplaySize(
  listDisplays: () => Promise<RemoteDesktopDisplay[]>,
  displayId: string,
  expected: { width: number; height: number } | undefined,
  requireCurrent: () => void,
  options: { requirePresent?: boolean; attempts?: number; delayMs?: number } = {},
): Promise<RemoteDesktopDisplay> {
  const attempts = options.attempts ?? 100;
  const delayMs = options.delayMs ?? 50;
  for (let attempt = 0; attempt < attempts; attempt++) {
    requireCurrent();
    const displays = await listDisplays();
    requireCurrent();
    const display = displays.find((item) => item.id === displayId);
    if (!display) {
      if (!options.requirePresent) {
        return {
          id: displayId,
          name: 'Display',
          width: expected?.width ?? 0,
          height: expected?.height ?? 0,
        };
      }
    } else if (!expected || (display.width === expected.width && display.height === expected.height)) {
      return display;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
}

export class MacDisplayModesManager {
  private changing = false;

  constructor(
    private readonly resolveBinary: () => Promise<string | null> | string | null,
    private readonly exec: MacDisplayModesExec = execFileAsync,
  ) {}

  async available(): Promise<boolean> {
    try {
      return Boolean(await this.resolveBinary());
    } catch {
      return false;
    }
  }

  async read(displayId: string): Promise<RemoteDesktopDisplayMode[]> {
    if (!isValidMacDisplayId(displayId)) throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    const binary = await this.resolveBinary();
    if (!binary) throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    try {
      const { stdout } = await this.exec(binary, ['--display-modes', displayId], {
        timeout: 5000,
        maxBuffer: 64 * 1024,
      });
      return parseMacDisplayModesJson(stdout);
    } catch {
      throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    }
  }

  async set(
    displayId: string,
    modeId: string,
    beforeChange: () => void,
    options: { restoringOriginal?: boolean } = {},
  ): Promise<void> {
    if (this.changing) throw new Error('DESKTOP_DISPLAY_BUSY');
    this.changing = true;
    try {
      if (!isValidMacDisplayId(displayId) || !isValidMacModeId(modeId)) {
        throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
      }
      if (!options.restoringOriginal) {
        const modes = await this.read(displayId);
        if (!modes.some((mode) => mode.id === modeId)) {
          throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
        }
      }
      const binary = await this.resolveBinary();
      if (!binary) throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
      beforeChange();
      try {
        await this.exec(binary, ['--display-mode', displayId, modeId], {
          timeout: 5000,
          maxBuffer: 1024,
        });
      } catch {
        throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
      }
    } finally {
      this.changing = false;
    }
  }
}
