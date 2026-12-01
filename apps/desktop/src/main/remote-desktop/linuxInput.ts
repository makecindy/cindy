import { app } from 'electron';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isWaylandDesktop } from './waylandCapture';
import { linuxX11Modes, type X11RandrOutput } from './linuxX11Modes';

const exec = promisify(execFile);
const binaryName = 'cindy-linux-desktop-input';
let building: Promise<string> | null = null;
export function resolveLinuxInputBinary(): Promise<string> {
  if (app.isPackaged)
    return Promise.resolve(path.join(process.resourcesPath, 'tools', 'remote-desktop', binaryName));
  if (building) return building;
  building = (async () => {
    const root = path.join(app.getAppPath(), 'native', 'remote-desktop', 'linux-input');
    const hash = createHash('sha256').update(process.arch);
    for (const name of [
      'main.c',
      'x11.h',
      'x11-text.h',
      'gnome.h',
      'build.mjs',
      'virtual-keyboard-unstable-v1.xml',
      'wlr-virtual-pointer-unstable-v1.xml',
    ])
      hash.update(await fs.readFile(path.join(root, name)));
    const output = path.join(
      app.getPath('userData'),
      'remote-desktop',
      'native',
      hash.digest('hex'),
    );
    const binary = path.join(output, binaryName);
    try {
      await fs.access(binary, fs.constants.X_OK);
      return binary;
    } catch {
      /* build this source */
    }
    await exec('node', [path.join(root, 'build.mjs'), output], {
      timeout: 60000,
      maxBuffer: 64000,
    });
    return binary;
  })().finally(() => {
    building = null;
  });
  return building;
}

export function isX11Desktop(platform: string = process.platform): boolean {
  return (
    platform === 'linux' && Boolean(process.env.DISPLAY) && !isWaylandDesktop(platform, process.env)
  );
}

/** Probe registry support without creating devices or injecting input.
 * `gnome` selects Mutter's RemoteDesktop API (the caller has verified a GNOME
 * Wayland session); the probe creates no session. */
export async function readLinuxDesktopInputSupport(gnome = false): Promise<boolean> {
  const x11 = isX11Desktop();
  if (
    !x11 &&
    !(gnome && isWaylandDesktop(process.platform, process.env)) &&
    (!isWaylandDesktop(process.platform, process.env) || !process.env.HYPRLAND_INSTANCE_SIGNATURE)
  )
    return false;
  try {
    const { stdout } = await exec(
      await resolveLinuxInputBinary(),
      x11 ? ['--x11', '--check'] : gnome ? ['--gnome', '--check'] : ['--check'],
      {
        timeout: 3000,
        maxBuffer: 1024,
      },
    );
    return stdout.trim() === 'ready';
  } catch {
    return false;
  }
}

export interface X11DisplayLike {
  id: number;
  scaleFactor: number;
  bounds: { x: number; y: number; width: number; height: number };
  label?: string;
}

export interface X11PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface X11RandrOutputBounds {
  name: string;
  primary?: boolean;
  bounds: X11PhysicalRect;
}

const MAX_RANDR_MATCH_DISPLAYS = 8;

function validX11PixelRect(rect: X11PhysicalRect): boolean {
  return (
    [rect.x, rect.y, rect.width, rect.height].every(
      (n) => Number.isSafeInteger(n) && n >= 0 && n <= 32767,
    ) &&
    rect.width > 0 &&
    rect.height > 0
  );
}

/** Synchronous fingerprint of Electron's display topology for O(N) layout-change detection. */
export function x11LayoutSignature(displays: readonly X11DisplayLike[]): string {
  return displays
    .map(
      (d) =>
        `${d.id}:${d.scaleFactor}:${d.bounds.x},${d.bounds.y},${d.bounds.width},${d.bounds.height}`,
    )
    .join('|');
}

function pairSpatialConsistent(
  dA: X11DisplayLike,
  dB: X11DisplayLike,
  rA: X11PhysicalRect,
  rB: X11PhysicalRect,
): boolean {
  const dCenterAX = dA.bounds.x + dA.bounds.width / 2;
  const dCenterAY = dA.bounds.y + dA.bounds.height / 2;
  const dCenterBX = dB.bounds.x + dB.bounds.width / 2;
  const dCenterBY = dB.bounds.y + dB.bounds.height / 2;
  const rCenterAX = rA.x + rA.width / 2;
  const rCenterAY = rA.y + rA.height / 2;
  const rCenterBX = rB.x + rB.width / 2;
  const rCenterBY = rB.y + rB.height / 2;
  // Strictly separated in RandR => preserve directional order in DIP.
  if (rA.x + rA.width <= rB.x && !(dA.bounds.x < dB.bounds.x && dCenterAX < dCenterBX))
    return false;
  if (rB.x + rB.width <= rA.x && !(dB.bounds.x < dA.bounds.x && dCenterBX < dCenterAX))
    return false;
  if (rA.y + rA.height <= rB.y && !(dA.bounds.y < dB.bounds.y && dCenterAY < dCenterBY))
    return false;
  if (rB.y + rB.height <= rA.y && !(dB.bounds.y < dA.bounds.y && dCenterBY < dCenterAY))
    return false;
  // Conversely, strictly separated in DIP => preserve directional order in RandR.
  if (dA.bounds.x + dA.bounds.width <= dB.bounds.x && !(rA.x < rB.x && rCenterAX < rCenterBX))
    return false;
  if (dB.bounds.x + dB.bounds.width <= dA.bounds.x && !(rB.x < rA.x && rCenterBX < rCenterAX))
    return false;
  if (dA.bounds.y + dA.bounds.height <= dB.bounds.y && !(rA.y < rB.y && rCenterAY < rCenterBY))
    return false;
  if (dB.bounds.y + dB.bounds.height <= dA.bounds.y && !(rB.y < rA.y && rCenterBY < rCenterAY))
    return false;
  return true;
}

/** Unambiguously map an Electron display to its RandR physical root pixel rectangle.
 * Handles mixed-DPI multi-monitor setups by matching physical sizes, primary flag,
 * connector label (when present), and pairwise spatial ordering; fails closed if
 * zero or multiple distinct RandR rectangles could correspond to `displayId`. */
function matchX11RandrBounds(
  displays: readonly X11DisplayLike[],
  displayId: string,
  outputs: readonly X11RandrOutputBounds[],
  primaryDisplayId?: number,
): X11PhysicalRect {
  const targetIndex = displays.findIndex((d) => String(d.id) === displayId);
  if (targetIndex < 0) throw new Error('DESKTOP_DISPLAY_MISSING');
  if (
    displays.length === 0 ||
    displays.length > MAX_RANDR_MATCH_DISPLAYS ||
    displays.some(
      (d) =>
        !Number.isFinite(d.scaleFactor) ||
        d.scaleFactor <= 0 ||
        !Number.isFinite(d.bounds.x) ||
        !Number.isFinite(d.bounds.y) ||
        !Number.isFinite(d.bounds.width) ||
        !Number.isFinite(d.bounds.height) ||
        d.bounds.width <= 0 ||
        d.bounds.height <= 0,
    )
  )
    throw new Error('DESKTOP_INPUT_UNSUPPORTED');

  // Group mirrored outputs sharing identical root pixel rectangles.
  const grouped = new Map<
    string,
    { key: string; bounds: X11PhysicalRect; primary: boolean; names: string[] }
  >();
  for (const output of outputs) {
    if (!validX11PixelRect(output.bounds)) continue;
    const key = `${output.bounds.x},${output.bounds.y},${output.bounds.width},${output.bounds.height}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.primary ||= output.primary === true;
      existing.names.push(output.name);
    } else {
      grouped.set(key, {
        key,
        bounds: output.bounds,
        primary: output.primary === true,
        names: [output.name],
      });
    }
  }
  const uniqueOutputs = [...grouped.values()];
  if (uniqueOutputs.length !== displays.length) throw new Error('DESKTOP_INPUT_UNSUPPORTED');

  const hasSinglePrimary =
    primaryDisplayId !== undefined &&
    displays.some((d) => d.id === primaryDisplayId) &&
    uniqueOutputs.filter((o) => o.primary).length === 1;

  const candidates = displays.map((d) => {
    const labelMatches =
      d.label && uniqueOutputs.filter((o) => o.names.includes(d.label!)).length === 1
        ? d.label
        : null;
    const list: number[] = [];
    for (let i = 0; i < uniqueOutputs.length; i++) {
      const o = uniqueOutputs[i];
      if (labelMatches && !o.names.includes(labelMatches)) continue;
      const widthDip = o.bounds.width / d.scaleFactor;
      const heightDip = o.bounds.height / d.scaleFactor;
      if (Math.abs(widthDip - d.bounds.width) > 1 || Math.abs(heightDip - d.bounds.height) > 1)
        continue;
      list.push(i);
    }
    return list;
  });
  if (candidates.some((list) => list.length === 0)) throw new Error('DESKTOP_INPUT_UNSUPPORTED');

  const used = new Array<boolean>(uniqueOutputs.length).fill(false);
  const assignment = new Array<number>(displays.length).fill(-1);
  const allMatches = new Map<string, X11PhysicalRect>();
  const primaryMatches = new Map<string, X11PhysicalRect>();

  const search = (index: number): void => {
    if (allMatches.size > 1 && (!hasSinglePrimary || primaryMatches.size > 1)) return;
    if (index === displays.length) {
      const chosen = uniqueOutputs[assignment[targetIndex]];
      allMatches.set(chosen.key, chosen.bounds);
      if (
        hasSinglePrimary &&
        displays.every((d, i) => (d.id === primaryDisplayId) === uniqueOutputs[assignment[i]].primary)
      ) {
        primaryMatches.set(chosen.key, chosen.bounds);
      }
      return;
    }
    for (const outIdx of candidates[index]) {
      if (used[outIdx]) continue;
      let ok = true;
      for (let prev = 0; prev < index; prev++) {
        if (
          !pairSpatialConsistent(
            displays[prev],
            displays[index],
            uniqueOutputs[assignment[prev]].bounds,
            uniqueOutputs[outIdx].bounds,
          )
        ) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      used[outIdx] = true;
      assignment[index] = outIdx;
      search(index + 1);
      used[outIdx] = false;
      if (allMatches.size > 1 && (!hasSinglePrimary || primaryMatches.size > 1)) return;
    }
  };
  search(0);

  const chosen =
    allMatches.size === 1
      ? [...allMatches.values()][0]
      : primaryMatches.size === 1
        ? [...primaryMatches.values()][0]
        : null;
  if (!chosen) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
  return chosen;
}

/** X11 pixel rectangle of an Electron display in the X root window.
 * When `randrOutputs` is supplied, matches against exact RandR physical CRTC
 * coordinates (supporting mixed-DPI multi-monitor setups). Without RandR
 * outputs, uniform scaling uses Electron's DIP bounds directly and mixed
 * scaling remains fail-closed. */
export function x11PhysicalBounds(
  displays: readonly X11DisplayLike[],
  displayId: string,
  randrOutputs?: readonly X11RandrOutputBounds[],
  primaryDisplayId?: number,
): X11PhysicalRect {
  if (randrOutputs) return matchX11RandrBounds(displays, displayId, randrOutputs, primaryDisplayId);
  const display = displays.find((d) => String(d.id) === displayId);
  if (!display) throw new Error('DESKTOP_DISPLAY_MISSING');
  const scale = display.scaleFactor;
  if (!Number.isFinite(scale) || scale <= 0 || displays.some((d) => d.scaleFactor !== scale))
    throw new Error('DESKTOP_INPUT_UNSUPPORTED');
  const x = Math.min(...displays.map((d) => d.bounds.x));
  const y = Math.min(...displays.map((d) => d.bounds.y));
  const rect = {
    x: Math.round((display.bounds.x - x) * scale),
    y: Math.round((display.bounds.y - y) * scale),
    width: Math.round(display.bounds.width * scale),
    height: Math.round(display.bounds.height * scale),
  };
  if (!validX11PixelRect(rect)) throw new Error('DESKTOP_DISPLAY_MISSING');
  return rect;
}

/** Resolve an X11 display's physical root pixel bounds. Uniform-scale layouts
 * compute directly without spawning a subprocess; mixed-DPI multi-monitor
 * layouts query RandR physical CRTC bounds instead of rejecting outright. */
export async function resolveX11PhysicalBounds(
  displays: readonly X11DisplayLike[],
  displayId: string,
  options: {
    primaryDisplayId?: number;
    readOutputs?: () => Promise<readonly (X11RandrOutput | X11RandrOutputBounds)[]>;
  } = {},
): Promise<X11PhysicalRect> {
  const display = displays.find((d) => String(d.id) === displayId);
  if (!display) throw new Error('DESKTOP_DISPLAY_MISSING');
  const scale = display.scaleFactor;
  if (!Number.isFinite(scale) || scale <= 0) throw new Error('DESKTOP_INPUT_UNSUPPORTED');
  if (!displays.some((d) => d.scaleFactor !== scale)) return x11PhysicalBounds(displays, displayId);
  let outputs: readonly (X11RandrOutput | X11RandrOutputBounds)[];
  try {
    outputs = await (options.readOutputs ?? (() => linuxX11Modes.readOutputs()))();
  } catch {
    throw new Error('DESKTOP_INPUT_UNSUPPORTED');
  }
  return x11PhysicalBounds(displays, displayId, outputs, options.primaryDisplayId);
}

export function x11InputGeometry(
  displays: readonly X11DisplayLike[],
  displayId: string,
  randrOutputs?: readonly X11RandrOutputBounds[],
  primaryDisplayId?: number,
): string[] {
  const { x, y, width, height } = x11PhysicalBounds(
    displays,
    displayId,
    randrOutputs,
    primaryDisplayId,
  );
  return [String(x), String(y), String(width), String(height)];
}

export async function resolveX11InputGeometry(
  displays: readonly X11DisplayLike[],
  displayId: string,
  options?: Parameters<typeof resolveX11PhysicalBounds>[2],
): Promise<string[]> {
  const { x, y, width, height } = await resolveX11PhysicalBounds(displays, displayId, options);
  return [String(x), String(y), String(width), String(height)];
}
