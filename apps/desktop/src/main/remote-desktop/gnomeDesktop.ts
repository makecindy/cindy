import type { RemoteDesktopDisplayMode } from '@cindy/device-link';
import { app } from 'electron';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveLinuxCaptureBinary } from './linuxCapture';
import { isWaylandDesktop } from './waylandCapture';

/**
 * GNOME Shell on Wayland (Ubuntu's default session) through Mutter's own
 * ScreenCast/RemoteDesktop D-Bus APIs: unattended capture of one monitor with
 * cursor metadata, and keyboard/mouse control, without the portal picker.
 * GNOME shows its own screen-sharing/remote-control indicators meanwhile.
 * The existing remote-control opt-ins, peer checks and leases authorize each
 * connection, exactly as for Hyprland's native capture.
 */
const exec = promisify(execFile);
const binaryName = 'cindy-linux-gnome-capture';
export const GNOME_DISPLAY = /^gnome:[A-Za-z0-9_.-]{1,80}$/;

export interface GnomeMonitor {
  /** Mutter connector, e.g. `eDP-1`. Only helper-validated names reach arguments. */
  id: string;
  name: string;
  x: number;
  y: number;
  /** Logical size (desktop points). */
  width: number;
  height: number;
  /** Stream pixels per desktop point. */
  scale: number;
  primary: boolean;
}

export function isGnomeWaylandSession(env: Record<string, string | undefined> = process.env) {
  return (
    isWaylandDesktop(process.platform, env) &&
    !env.HYPRLAND_INSTANCE_SIGNATURE &&
    (env.XDG_CURRENT_DESKTOP ?? '').split(':').some((name) => name.toUpperCase() === 'GNOME')
  );
}

export async function resolveGnomeCaptureBinary(): Promise<string> {
  if (app.isPackaged)
    return path.join(process.resourcesPath, 'tools', 'remote-desktop', binaryName);
  // Development builds compile it next to the main capture helper.
  return path.join(path.dirname(await resolveLinuxCaptureBinary()), binaryName);
}

let ready = false;
let probing: Promise<boolean> | null = null;
/** Synchronous view of the last probe, for routing decisions made per frame. */
export function gnomeDesktopReady(): boolean {
  return ready && isGnomeWaylandSession();
}
/** Interfaces present, PipeWire and JPEG usable. Creates no session, so it
 * never shows GNOME's sharing indicator. A positive result is kept for the
 * run; a failed probe is retried by the next caller. */
export function readGnomeDesktopSupport(): Promise<boolean> {
  if (!isGnomeWaylandSession()) return Promise.resolve(false);
  if (ready) return Promise.resolve(true);
  probing ??= (async () => {
    try {
      const { stdout } = await exec(await resolveGnomeCaptureBinary(), ['--check'], {
        timeout: 3000,
        maxBuffer: 1024,
      });
      ready = stdout.trim() === 'ready';
    } catch {
      ready = false;
    }
    return ready;
  })().finally(() => {
    probing = null;
  });
  return probing;
}

export function parseGnomeMonitors(text: string): GnomeMonitor[] {
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value) || value.length > 32) throw new Error('DESKTOP_DISPLAY_MISSING');
  return value.filter(
    (m): m is GnomeMonitor =>
      !!m &&
      typeof m.id === 'string' &&
      /^[A-Za-z0-9_.-]{1,80}$/.test(m.id) &&
      typeof m.name === 'string' &&
      m.name.length <= 256 &&
      [m.x, m.y, m.width, m.height].every(Number.isSafeInteger) &&
      m.width > 0 &&
      m.height > 0 &&
      m.width <= 16384 &&
      m.height <= 16384 &&
      Number.isFinite(m.scale) &&
      m.scale >= 0.25 &&
      m.scale <= 8 &&
      typeof m.primary === 'boolean',
  );
}

export async function gnomeMonitors(): Promise<GnomeMonitor[]> {
  const { stdout } = await exec(await resolveGnomeCaptureBinary(), ['--monitors'], {
    timeout: 3000,
    maxBuffer: 64000,
  });
  return parseGnomeMonitors(stdout);
}

export function gnomeDisplay(m: GnomeMonitor) {
  return { id: `gnome:${m.id}`, name: m.name || m.id, width: m.width, height: m.height };
}

export async function gnomeMonitor(displayId: string): Promise<GnomeMonitor> {
  const monitor = GNOME_DISPLAY.test(displayId)
    ? (await gnomeMonitors()).find((m) => gnomeDisplay(m).id === displayId)
    : undefined;
  if (!monitor) throw new Error('DESKTOP_DISPLAY_MISSING');
  return monitor;
}

const DISPLAY_SCRIPT = 'linux-gnome-display.py';
const MUTTER_MODE_ID = /^[A-Za-z0-9_.@:+-]{1,128}$/;

export interface GnomeMonitorLayoutEntry {
  connector: string;
  x: number;
  y: number;
  scale: number;
}

export type GnomeDisplayModeEntry = RemoteDesktopDisplayMode & {
  mutterModeId: string;
  scale?: number;
  layout?: GnomeMonitorLayoutEntry[];
};

interface SavedGnomeLayoutSnapshot {
  mutterModeId: string;
  scale: number;
  positions: Record<string, [number, number]>;
}

const savedOriginalLayouts = new Map<string, SavedGnomeLayoutSnapshot>();

export function resolveGnomeDisplayScript(options?: {
  isPackaged?: boolean;
  resourcesPath?: string;
  appPath?: string;
}): string {
  const packaged = options?.isPackaged ?? app.isPackaged;
  return packaged
    ? path.join(options?.resourcesPath ?? process.resourcesPath, 'tools', 'remote-desktop', DISPLAY_SCRIPT)
    : path.join(options?.appPath ?? app.getAppPath(), 'native', 'remote-desktop', DISPLAY_SCRIPT);
}

function parseOptionalLayout(raw: unknown): GnomeMonitorLayoutEntry[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 32) return undefined;
  const entries: GnomeMonitorLayoutEntry[] = [];
  for (const item of raw) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof (item as { connector?: unknown }).connector !== 'string' ||
      !/^[A-Za-z0-9_.-]{1,80}$/.test((item as { connector: string }).connector) ||
      !Number.isSafeInteger((item as { x?: unknown }).x) ||
      !Number.isSafeInteger((item as { y?: unknown }).y) ||
      typeof (item as { scale?: unknown }).scale !== 'number' ||
      !Number.isFinite((item as { scale: number }).scale) ||
      (item as { scale: number }).scale < 0.25 ||
      (item as { scale: number }).scale > 8
    ) {
      return undefined;
    }
    const entry = item as GnomeMonitorLayoutEntry;
    entries.push({
      connector: entry.connector,
      x: entry.x,
      y: entry.y,
      scale: entry.scale,
    });
  }
  return entries.length > 0 ? entries : undefined;
}

export function parseGnomeModeEntries(connector: string, text: string): GnomeDisplayModeEntry[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
  if (!Array.isArray(value) || value.length > 256)
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  const entries: GnomeDisplayModeEntry[] = [];
  for (const item of value) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof (item as { modeId?: unknown }).modeId !== 'string' ||
      !MUTTER_MODE_ID.test((item as { modeId: string }).modeId) ||
      !Number.isInteger((item as { width?: unknown }).width) ||
      (item as { width: number }).width <= 0 ||
      (item as { width: number }).width > 16384 ||
      !Number.isInteger((item as { height?: unknown }).height) ||
      (item as { height: number }).height <= 0 ||
      (item as { height: number }).height > 16384 ||
      typeof (item as { current?: unknown }).current !== 'boolean' ||
      ((item as { native?: unknown }).native !== undefined &&
        typeof (item as { native?: unknown }).native !== 'boolean')
    )
      throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
    const mode = item as {
      modeId: string;
      width: number;
      height: number;
      current: boolean;
      native?: boolean;
      scale?: unknown;
      layout?: unknown;
    };
    const scale =
      typeof mode.scale === 'number' &&
      Number.isFinite(mode.scale) &&
      mode.scale >= 0.25 &&
      mode.scale <= 8
        ? mode.scale
        : undefined;
    const layout = parseOptionalLayout(mode.layout);
    entries.push({
      id: String(createHash('sha256').update(`${connector}:${mode.modeId}`).digest().readUInt32BE(0)),
      width: mode.width,
      height: mode.height,
      current: mode.current,
      ...(mode.native !== undefined ? { native: mode.native } : {}),
      mutterModeId: mode.modeId,
      ...(scale !== undefined ? { scale } : {}),
      ...(layout !== undefined ? { layout } : {}),
    });
  }
  return entries;
}

async function readGnomeModeEntries(displayId: string): Promise<{
  connector: string;
  entries: GnomeDisplayModeEntry[];
}> {
  if (!GNOME_DISPLAY.test(displayId)) throw new Error('DESKTOP_DISPLAY_MISSING');
  const connector = displayId.slice('gnome:'.length);
  const { stdout } = await exec(
    '/usr/bin/python3',
    ['-I', '-u', resolveGnomeDisplayScript(), '--modes', connector],
    { timeout: 3000, maxBuffer: 128_000 },
  );
  return { connector, entries: parseGnomeModeEntries(connector, stdout) };
}

export async function readGnomeDisplayModes(
  displayId: string,
): Promise<RemoteDesktopDisplayMode[]> {
  const { entries } = await readGnomeModeEntries(displayId);
  return entries.map(({ id, width, height, current, native }) => ({
    id,
    width,
    height,
    current,
    ...(native !== undefined ? { native } : {}),
  }));
}

export async function setGnomeDisplayMode(
  displayId: string,
  modeId: string,
  beforeChange: () => void,
  options?: { restoringOriginal?: boolean; temporary?: boolean },
): Promise<void> {
  if (!/^[0-9]{1,10}$/.test(modeId)) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
  const { connector, entries } = await readGnomeModeEntries(displayId);
  const selected = entries.find((entry) => entry.id === modeId);
  if (!selected) throw new Error('DESKTOP_DISPLAY_MODE_MISSING');

  const restoringOriginal = options?.restoringOriginal === true;
  const temporary = options?.temporary === true;

  let pendingSnapshot: SavedGnomeLayoutSnapshot | null = null;
  if (temporary && !restoringOriginal && !savedOriginalLayouts.has(connector)) {
    const current = entries.find((entry) => entry.current);
    if (current && current.scale !== undefined) {
      const positions: Record<string, [number, number]> = {};
      for (const item of current.layout ?? []) {
        positions[item.connector] = [item.x, item.y];
      }
      pendingSnapshot = {
        mutterModeId: current.mutterModeId,
        scale: current.scale,
        positions,
      };
    }
  }

  const saved = restoringOriginal ? savedOriginalLayouts.get(connector) : undefined;
  const restoreArg =
    saved && saved.mutterModeId === selected.mutterModeId
      ? JSON.stringify({ scale: saved.scale, positions: saved.positions })
      : null;

  beforeChange();
  const args = [
    '-I',
    '-u',
    resolveGnomeDisplayScript(),
    '--set-mode',
    connector,
    selected.mutterModeId,
    ...(restoreArg ? ['--restore-layout', restoreArg] : []),
  ];
  const { stdout } = await exec('/usr/bin/python3', args, { timeout: 5000, maxBuffer: 1024 });
  if (stdout.trim() !== 'ok') throw new Error('DESKTOP_DISPLAY_MODE_MISSING');

  if (restoringOriginal || !temporary) {
    savedOriginalLayouts.delete(connector);
  } else if (pendingSnapshot && !savedOriginalLayouts.has(connector)) {
    savedOriginalLayouts.set(connector, pendingSnapshot);
  }
}

export async function waitForGnomeDisplay(
  displayId: string,
  expected: { width: number; height: number } | undefined,
  current: () => void,
): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt++) {
    current();
    const monitor = await gnomeMonitor(displayId);
    current();
    if (!expected || (monitor.width === expected.width && monitor.height === expected.height))
      return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
}
