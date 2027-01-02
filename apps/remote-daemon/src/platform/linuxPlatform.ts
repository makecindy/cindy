import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  isRemoteDesktopCursor,
  type RemoteDesktopCursor,
  type RemoteDesktopCursorFrame,
  type RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import { isStrictBase64Chars } from '@cindy/maker-shared';
import { resolveBundledNativePath } from '../paths.js';
import type {
  ExternalVideoSink,
  ResolveVideoSourceContext,
} from '../remoteDesktopService.js';
import { KDE_PORTAL_APP_ID, readKdeOutputs } from './linuxKde.js';
import type { NativeInputDisplayBounds } from './nativeInputBridge.js';

const execFileAsync = promisify(execFile);

export type LinuxSessionKind = 'gnome-wayland' | 'kde-wayland' | 'hyprland' | 'x11' | 'unsupported';

export interface LinuxNativeDisplay extends NativeInputDisplayBounds {
  sessionKind: Exclude<LinuxSessionKind, 'unsupported'>;
  scale: number;
  captureOutput: string;
  gnomeConnector?: string;
  portalArgs?: string[];
}

const VALID_OUTPUT_NAME = /^[A-Za-z0-9_.-]{1,80}$/;
const FRAME_COLD_TIMEOUT_MS = 8_000;
const FRAME_STEADY_TIMEOUT_MS = 3_000;
const MAX_CAPTURE_LINE_BYTES = 1_600_000;

export function isWaylandEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.WAYLAND_DISPLAY?.trim()) || env.XDG_SESSION_TYPE === 'wayland';
}

export function detectLinuxSessionKind(env: NodeJS.ProcessEnv = process.env): LinuxSessionKind {
  if (isWaylandEnv(env)) {
    if (env.HYPRLAND_INSTANCE_SIGNATURE?.trim()) return 'hyprland';
    const desktops = (env.XDG_CURRENT_DESKTOP ?? '')
      .split(':')
      .map((part) => part.trim().toUpperCase());
    if (desktops.includes('GNOME')) return 'gnome-wayland';
    if (desktops.includes('KDE')) return 'kde-wayland';
    return 'unsupported';
  }
  if (env.DISPLAY?.trim()) return 'x11';
  return 'unsupported';
}

export function linuxX11SocketPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (isWaylandEnv(env)) return null;
  const match = /^:([0-9]{1,5})(?:\.[0-9]{1,2})?$/.exec(env.DISPLAY ?? '');
  return match ? `/tmp/.X11-unix/X${Number(match[1])}` : null;
}

export function resolveLinuxCaptureBinary(): string | null {
  const envPath = process.env.CINDY_LINUX_CAPTURE_BIN?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  const fileName = 'cindy-linux-desktop-capture';
  const bundled = resolveBundledNativePath(fileName);
  if (bundled && fs.existsSync(bundled)) return bundled;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.resolve(here, '../../dist/native', fileName),
    path.resolve(here, '../native', fileName),
    path.resolve(here, '../tools/remote-desktop', fileName),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveLinuxGnomeCaptureBinary(): string | null {
  const envPath = process.env.CINDY_LINUX_GNOME_CAPTURE_BIN?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  const fileName = 'cindy-linux-gnome-capture';
  const bundled = resolveBundledNativePath(fileName);
  if (bundled && fs.existsSync(bundled)) return bundled;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.resolve(here, '../../dist/native', fileName),
    path.resolve(here, '../native', fileName),
    path.resolve(here, '../tools/remote-desktop', fileName),
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function parseLinuxGnomeMonitorsJson(raw: string): LinuxNativeDisplay[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value) || value.length > 32) return [];
  const displays: LinuxNativeDisplay[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    if (
      typeof m.id !== 'string' ||
      !VALID_OUTPUT_NAME.test(m.id) ||
      typeof m.name !== 'string' ||
      m.name.length > 256 ||
      typeof m.x !== 'number' ||
      typeof m.y !== 'number' ||
      typeof m.width !== 'number' ||
      typeof m.height !== 'number' ||
      ![m.x, m.y, m.width, m.height].every(Number.isSafeInteger) ||
      m.width < 1 ||
      m.width > 16_384 ||
      m.height < 1 ||
      m.height > 16_384 ||
      typeof m.scale !== 'number' ||
      !Number.isFinite(m.scale) ||
      m.scale < 0.25 ||
      m.scale > 8
    ) {
      continue;
    }
    const id = `gnome:${m.id}`;
    displays.push({
      id,
      name: m.name || m.id,
      x: m.x,
      y: m.y,
      width: m.width,
      height: m.height,
      scale: m.scale,
      sessionKind: 'gnome-wayland',
      captureOutput: id,
      gnomeConnector: m.id,
    });
  }
  return displays;
}

export function parseHyprlandMonitorsJson(raw: string): LinuxNativeDisplay[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value) || value.length > 32) return [];
  const displays: LinuxNativeDisplay[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    if (
      typeof m.name !== 'string' ||
      !VALID_OUTPUT_NAME.test(m.name) ||
      typeof m.width !== 'number' ||
      typeof m.height !== 'number' ||
      typeof m.x !== 'number' ||
      typeof m.y !== 'number' ||
      typeof m.transform !== 'number' ||
      ![m.width, m.height, m.x, m.y, m.transform].every(Number.isSafeInteger) ||
      m.width < 1 ||
      m.width > 16_384 ||
      m.height < 1 ||
      m.height > 16_384 ||
      m.transform < 0 ||
      m.transform > 7 ||
      typeof m.scale !== 'number' ||
      !Number.isFinite(m.scale) ||
      m.scale < 0.25 ||
      m.scale > 8
    ) {
      continue;
    }
    const rotated = m.transform % 2 === 1;
    const logicalWidth = Math.round((rotated ? m.height : m.width) / m.scale);
    const logicalHeight = Math.round((rotated ? m.width : m.height) / m.scale);
    if (logicalWidth < 1 || logicalHeight < 1) continue;
    displays.push({
      id: `hyprland:${m.name}`,
      name: m.name,
      x: m.x,
      y: m.y,
      width: logicalWidth,
      height: logicalHeight,
      scale: m.scale,
      sessionKind: 'hyprland',
      captureOutput: m.name,
    });
  }
  return displays;
}

export function computeHyprlandInputPoint(
  displays: readonly LinuxNativeDisplay[],
  displayId: string,
  normX: number,
  normY: number,
): { x: number; y: number } | null {
  if (displays.length === 0) return null;
  const selected = displays.find((d) => d.id === displayId);
  if (!selected) return null;
  const left = Math.min(...displays.map((d) => d.x));
  const top = Math.min(...displays.map((d) => d.y));
  const totalWidth = Math.max(...displays.map((d) => d.x + d.width)) - left;
  const totalHeight = Math.max(...displays.map((d) => d.y + d.height)) - top;
  if (totalWidth < 1 || totalHeight < 1) return null;
  const clampedX = Math.max(0, Math.min(1, normX));
  const clampedY = Math.max(0, Math.min(1, normY));
  return {
    x: Math.max(0, Math.min(1, (selected.x - left + clampedX * (selected.width - 1)) / totalWidth)),
    y: Math.max(0, Math.min(1, (selected.y - top + clampedY * (selected.height - 1)) / totalHeight)),
  };
}

export function parseXrandrOutputs(report: string): LinuxNativeDisplay[] {
  const rawOutputs: Array<{
    name: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }> = [];

  for (const line of report.split(/\r?\n/)) {
    if (!/^\S/.test(line)) continue;
    const connected =
      /^([\w.-]+) connected (?:primary )?(\d+)x(\d+)([+-]\d+)([+-]\d+)(?: |\()/.exec(line);
    if (!connected) continue;
    const [, name, wStr, hStr, xStr, yStr] = connected;
    if (!VALID_OUTPUT_NAME.test(name)) continue;
    const width = Number(wStr);
    const height = Number(hStr);
    const x = Number(xStr);
    const y = Number(yStr);
    if (
      ![x, y, width, height].every(Number.isSafeInteger) ||
      width < 1 ||
      height < 1 ||
      width > 8192 ||
      height > 8192 ||
      width * height > 16_777_216
    ) {
      continue;
    }
    rawOutputs.push({ name, x, y, width, height });
  }

  if (rawOutputs.length === 0) {
    const screenMatch = /^Screen 0:.*?\bcurrent\s+(\d+)\s*x\s*(\d+)\b/m.exec(report);
    if (screenMatch) {
      const width = Number(screenMatch[1]);
      const height = Number(screenMatch[2]);
      if (
        Number.isSafeInteger(width) &&
        Number.isSafeInteger(height) &&
        width >= 1 &&
        height >= 1 &&
        width <= 8192 &&
        height <= 8192 &&
        width * height <= 16_777_216
      ) {
        rawOutputs.push({ name: 'screen0', x: 0, y: 0, width, height });
      }
    }
  }

  if (rawOutputs.length === 0) return [];
  const minX = Math.min(...rawOutputs.map((o) => o.x));
  const minY = Math.min(...rawOutputs.map((o) => o.y));

  const displays: LinuxNativeDisplay[] = [];
  for (const o of rawOutputs) {
    const normX = o.x - minX;
    const normY = o.y - minY;
    if (
      normX < 0 ||
      normY < 0 ||
      normX > 32_767 ||
      normY > 32_767 ||
      o.width > 32_767 ||
      o.height > 32_767
    ) {
      continue;
    }
    displays.push({
      id: `x11:${o.name}`,
      name: o.name,
      x: normX,
      y: normY,
      width: o.width,
      height: o.height,
      scale: 1,
      sessionKind: 'x11',
      captureOutput: `x11:${normX},${normY},${o.width},${o.height}`,
    });
  }
  return displays;
}

export async function probeLinuxDisplays(
  env: NodeJS.ProcessEnv = process.env,
  kdeApprovalFile?: string,
): Promise<LinuxNativeDisplay[]> {
  const session = detectLinuxSessionKind(env);
  if (session === 'kde-wayland') {
    if (!kdeApprovalFile) return [];
    const outputs = await readKdeOutputs(env).catch(() => []);
    return outputs.map((output) => ({
      ...output,
      id: `kde:${output.name}`,
      scale: 1,
      sessionKind: 'kde-wayland',
      captureOutput: 'portal',
      portalArgs: [KDE_PORTAL_APP_ID, kdeApprovalFile, `${output.x},${output.y}`],
    }));
  }

  if (session === 'gnome-wayland') {
    const gnomeBin = resolveLinuxGnomeCaptureBinary();
    if (!gnomeBin) return [];
    try {
      const { stdout } = await execFileAsync(gnomeBin, ['--monitors'], {
        env,
        timeout: 3_000,
        maxBuffer: 64 * 1024,
      });
      return parseLinuxGnomeMonitorsJson(stdout);
    } catch {
      return [];
    }
  }

  if (session === 'hyprland') {
    try {
      const { stdout } = await execFileAsync('/usr/bin/hyprctl', ['-j', 'monitors'], {
        env,
        timeout: 2_500,
        maxBuffer: 128 * 1024,
      });
      return parseHyprlandMonitorsJson(stdout);
    } catch {
      return [];
    }
  }

  if (session === 'x11') {
    const socket = linuxX11SocketPath(env);
    if (!socket) return [];
    try {
      const st = await fsPromises.stat(socket);
      if (!st.isSocket()) return [];
    } catch {
      return [];
    }
    const xrandrBin = fs.existsSync('/usr/bin/xrandr') ? '/usr/bin/xrandr' : 'xrandr';
    try {
      const { stdout } = await execFileAsync(xrandrBin, ['--current'], {
        env,
        timeout: 2_500,
        maxBuffer: 256 * 1024,
      });
      return parseXrandrOutputs(stdout);
    } catch {
      return [];
    }
  }

  return [];
}

export function buildLinuxInputCheckArgs(session: LinuxSessionKind): string[] | null {
  if (session === 'x11') return ['--x11', '--check'];
  if (session === 'gnome-wayland') return ['--gnome', '--check'];
  if (session === 'hyprland') return ['--check'];
  return null;
}

export function buildLinuxInputServeArgs(display: LinuxNativeDisplay): string[] | null {
  if (display.sessionKind === 'x11') {
    return [
      '--x11',
      String(display.x),
      String(display.y),
      String(display.width),
      String(display.height),
    ];
  }
  if (display.sessionKind === 'gnome-wayland') {
    if (!display.gnomeConnector || !VALID_OUTPUT_NAME.test(display.gnomeConnector)) return null;
    return ['--gnome', display.gnomeConnector];
  }
  if (display.sessionKind === 'kde-wayland') {
    return display.portalArgs ? ['--portal', ...display.portalArgs] : null;
  }
  if (display.sessionKind === 'hyprland') {
    return [];
  }
  return null;
}

export function buildLinuxCaptureSpawnSpec(
  display: LinuxNativeDisplay,
  options: {
    cursorOverlay?: boolean;
    quality?: number;
    captureBinaryPath?: string | null;
    gnomeCaptureBinaryPath?: string | null;
  } = {},
): { executable: string; args: string[] } | null {
  const kde = display.sessionKind === 'kde-wayland';
  const executable =
    kde || display.sessionKind === 'gnome-wayland'
      ? (options.gnomeCaptureBinaryPath ?? resolveLinuxGnomeCaptureBinary())
      : (options.captureBinaryPath ?? resolveLinuxCaptureBinary());
  if (!executable || !fs.existsSync(executable)) return null;

  const mode = options.cursorOverlay && !kde ? 'cursor-overlay' : 'video';
  const quality = Math.max(25, Math.min(95, Math.round(options.quality ?? 70)));
  const scale = Number.isFinite(display.scale) && display.scale >= 0.25 && display.scale <= 8
    ? display.scale
    : 1;
  return {
    executable,
    args: [mode, String(scale), String(quality), display.captureOutput, ...(display.portalArgs ?? [])],
  };
}

export class LinuxCaptureSession {
  private readonly env: NodeJS.ProcessEnv;
  private readonly captureBinaryPath?: string | null;
  private readonly gnomeCaptureBinaryPath?: string | null;

  private child: ChildProcessWithoutNullStreams | null = null;
  private activeKey = '';
  private generation = 0;
  private inFlight = false;
  private cancelPending: ((err?: Error) => void) | null = null;

  private lastJpeg = '';
  private lastPushedJpeg = '';
  private lastCursor: RemoteDesktopCursor | null = null;
  private lastPushedCursor: RemoteDesktopCursor | null | undefined = undefined;
  private lastCursorJson = '';

  private pumpLease: string | null = null;
  private pumpGeneration = 0;
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private pumpStep: (() => Promise<void>) | null = null;
  private pumpStepping = false;
  private pumpDrainUnsub: (() => void) | null = null;
  private pumpHidden = false;
  private pumpBackground = false;
  private pumpForceKeyframe = true;
  private pumpStopLease: ResolveVideoSourceContext['stopLease'];

  constructor(options: {
    env?: NodeJS.ProcessEnv;
    captureBinaryPath?: string | null;
    gnomeCaptureBinaryPath?: string | null;
  } = {}) {
    this.env = options.env ?? process.env;
    this.captureBinaryPath = options.captureBinaryPath;
    this.gnomeCaptureBinaryPath = options.gnomeCaptureBinaryPath;
  }

  private jpegQualityFor(settings?: RemoteDesktopVideoSettings): number {
    if (settings?.quality === 'saver') return 55;
    if (settings?.quality === 'hd') return 85;
    return 70;
  }

  private targetFpsFor(settings?: RemoteDesktopVideoSettings): number {
    const base = settings?.fps === 60 ? 30 : 24;
    return this.pumpBackground ? Math.min(base, 12) : base;
  }

  async readFrame(
    display: LinuxNativeDisplay,
    cursorOverlay = false,
    settings?: RemoteDesktopVideoSettings,
  ): Promise<string | RemoteDesktopCursorFrame | null> {
    if (this.inFlight) return null;
    const kde = display.sessionKind === 'kde-wayland';
    if (kde) cursorOverlay = false;
    const spec = buildLinuxCaptureSpawnSpec(display, {
      cursorOverlay,
      quality: this.jpegQualityFor(settings),
      captureBinaryPath: this.captureBinaryPath,
      gnomeCaptureBinaryPath: this.gnomeCaptureBinaryPath,
    });
    if (!spec) return null;

    const key = `${spec.executable}\0${spec.args.join('\0')}`;
    if (this.child && this.activeKey !== key) {
      this.stopChild();
    }

    const generation = this.generation;
    this.inFlight = true;
    try {
      const cold = !this.child;
      if (!this.child) {
        const child = spawn(spec.executable, spec.args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: this.env,
        });
        this.child = child;
        this.activeKey = key;
        child.stderr.resume();
        child.stdin.on('error', () => {
          if (this.child === child) this.stopChild();
        });
        child.on('error', () => {
          if (this.child === child) this.stopChild();
        });
        child.on('exit', (code) => {
          if (this.child === child) {
            const userStopped = code === 6 || code === 3;
            const stopLease = kde && (userStopped || this.lastJpeg) ? this.pumpStopLease : undefined;
            this.cancelPending?.(new Error('LINUX_CAPTURE_EXITED'));
            this.stopChild();
            stopLease?.(userStopped);
          }
        });
      }

      const child = this.child;
      if (!child || child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed) {
        return null;
      }

      const rawLine = await new Promise<string | null>((resolve) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const finish = (line: string | null) => {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          if (this.cancelPending === cancel) this.cancelPending = null;
          resolve(line);
        };
        const cancel = () => finish(null);
        const onData = (chunk: Buffer) => {
          chunks.push(chunk);
          total += chunk.length;
          if (total > MAX_CAPTURE_LINE_BYTES) {
            this.stopChild();
            finish(null);
            return;
          }
          const nlIdx = chunk.indexOf(0x0a);
          if (nlIdx < 0) return;
          const combined = Buffer.concat(chunks, total).toString('ascii');
          const end = combined.indexOf('\n');
          finish(end >= 0 ? combined.slice(0, end).trim() : null);
        };
        const timer = setTimeout(() => {
          this.stopChild();
          finish(null);
        }, cold ? FRAME_COLD_TIMEOUT_MS : FRAME_STEADY_TIMEOUT_MS);
        timer.unref?.();
        this.cancelPending = cancel;
        child.stdout.on('data', onData);
        child.stdin.write('f');
      });

      if (!rawLine || generation !== this.generation) return null;
      return this.decodeLine(rawLine, cursorOverlay);
    } finally {
      if (generation === this.generation) {
        this.inFlight = false;
      }
    }
  }

  private decodeLine(
    line: string,
    cursorOverlay: boolean,
  ): string | RemoteDesktopCursorFrame | null {
    if (!cursorOverlay) {
      if (!line || line.length > 1_400_000 || !isStrictBase64Chars(line)) return null;
      this.lastJpeg = line;
      return line;
    }
    let parsed: { jpeg?: unknown; cursor?: unknown; same?: unknown };
    try {
      parsed = JSON.parse(line) as { jpeg?: unknown; cursor?: unknown; same?: unknown };
    } catch {
      return null;
    }
    const cursor =
      parsed.same === true && parsed.cursor === undefined
        ? this.lastCursor
        : parsed.cursor !== null && isRemoteDesktopCursor(parsed.cursor)
          ? parsed.cursor
          : null;
    this.lastCursor = cursor;
    if (parsed.same === true) {
      if (!this.lastJpeg) return null;
      return { jpeg: this.lastJpeg, cursor };
    }
    if (
      typeof parsed.jpeg !== 'string' ||
      parsed.jpeg.length === 0 ||
      parsed.jpeg.length > 1_400_000 ||
      !isStrictBase64Chars(parsed.jpeg)
    ) {
      return null;
    }
    this.lastJpeg = parsed.jpeg;
    return { jpeg: parsed.jpeg, cursor };
  }

  startPump(
    lease: string,
    display: LinuxNativeDisplay,
    sink: ExternalVideoSink,
    settings?: RemoteDesktopVideoSettings,
    context?: ResolveVideoSourceContext,
  ): void {
    this.stop();
    this.pumpLease = lease;
    this.pumpHidden = false;
    this.pumpBackground = false;
    this.pumpForceKeyframe = true;
    this.pumpStopLease = context?.stopLease;
    this.lastPushedJpeg = '';
    this.lastPushedCursor = undefined;
    this.lastCursorJson = '';

    const cursorOverlay = context?.cursorOverlay === true;
    const pumpGeneration = this.pumpGeneration;
    const isCurrentPump = () => this.pumpLease === lease && this.pumpGeneration === pumpGeneration;
    let waitingForDrain = false;

    const step = async () => {
      if (!isCurrentPump() || this.pumpHidden || this.pumpStepping) return;
      this.pumpStepping = true;
      try {
        const fps = this.targetFpsFor(settings);
        const durationMs = Math.max(16, Math.round(1000 / fps));

        if (sink.canAcceptVideoUpdate && !sink.canAcceptVideoUpdate()) {
          waitingForDrain = true;
          this.scheduleNext(step, sink.onVideoDrain ? Math.max(durationMs, 100) : Math.min(durationMs, 33));
          return;
        }
        waitingForDrain = false;

        const startedAt = Date.now();
        const frame = await this.readFrame(display, cursorOverlay, settings).catch(() => null);
        if (!isCurrentPump() || this.pumpHidden) return;

        if (frame) {
          const jpeg = typeof frame === 'string' ? frame : frame.jpeg;
          const cursor = typeof frame === 'string' ? undefined : frame.cursor;
          const frameChanged = this.pumpForceKeyframe || jpeg !== this.lastPushedJpeg;

          if (frameChanged) {
            if (sink.pushJpegFrame(lease, jpeg, durationMs, cursor)) {
              this.pumpForceKeyframe = false;
              this.lastPushedJpeg = jpeg;
              this.lastPushedCursor = cursor;
              this.lastCursorJson = cursor !== undefined ? JSON.stringify(cursor) : '';
            }
          } else if (cursor !== undefined && cursor !== this.lastPushedCursor) {
            const cursorJson = JSON.stringify(cursor);
            if (cursorJson !== this.lastCursorJson) {
              if (sink.updateCursor(lease, cursor)) {
                this.lastPushedCursor = cursor;
                this.lastCursorJson = cursorJson;
              }
            } else {
              this.lastPushedCursor = cursor;
            }
          }
        }

        const elapsed = Date.now() - startedAt;
        if (!isCurrentPump() || this.pumpHidden) return;
        const delay = frame ? Math.max(4, durationMs - elapsed) : 250;
        this.scheduleNext(step, delay);
      } finally {
        if (isCurrentPump()) this.pumpStepping = false;
      }
    };

    this.pumpStep = step;
    if (sink.onVideoDrain) {
      this.pumpDrainUnsub = sink.onVideoDrain(() => {
        if (!waitingForDrain || !isCurrentPump() || this.pumpHidden) return;
        waitingForDrain = false;
        this.scheduleNext(step, 0);
      });
    }

    void step();
  }

  private scheduleNext(fn: () => Promise<void>, delayMs: number): void {
    if (this.pumpLease === null) return;
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      void fn();
    }, delayMs);
    this.pumpTimer.unref?.();
  }

  setHidden(lease: string, hidden: boolean): void {
    if (this.pumpLease !== lease) return;
    const wasHidden = this.pumpHidden;
    this.pumpHidden = hidden;
    if (hidden) {
      if (this.pumpTimer) {
        clearTimeout(this.pumpTimer);
        this.pumpTimer = null;
      }
      return;
    }
    this.pumpForceKeyframe = true;
    if (wasHidden && this.pumpStep && !this.pumpStepping && !this.pumpTimer) {
      this.scheduleNext(this.pumpStep, 0);
    }
  }

  setBackground(lease: string, background: boolean): void {
    if (this.pumpLease !== lease) return;
    this.pumpBackground = background;
  }

  requestKeyframe(lease: string): void {
    if (this.pumpLease !== lease) return;
    this.pumpForceKeyframe = true;
  }

  private stopChild(): void {
    this.generation += 1;
    this.lastJpeg = '';
    this.lastCursor = null;
    this.inFlight = false;
    this.cancelPending?.();
    this.cancelPending = null;
    const child = this.child;
    this.child = null;
    this.activeKey = '';
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.stdin.destroy();
      } catch {
      }
      try {
        child.kill('SIGTERM');
      } catch {
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
          }
        }
      }, 3_000);
      killTimer.unref?.();
      const clearKillTimer = () => {
        clearTimeout(killTimer);
        child.off('exit', clearKillTimer);
        child.off('error', clearKillTimer);
      };
      child.once('exit', clearKillTimer);
      child.once('error', clearKillTimer);
    }
  }

  stop(lease?: string): void {
    if (lease && this.pumpLease && this.pumpLease !== lease) return;
    this.pumpGeneration += 1;
    this.pumpLease = null;
    this.pumpStopLease = undefined;
    this.pumpStep = null;
    this.pumpStepping = false;
    this.pumpDrainUnsub?.();
    this.pumpDrainUnsub = null;
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
    this.lastPushedJpeg = '';
    this.lastPushedCursor = undefined;
    this.lastCursorJson = '';
    this.stopChild();
  }
}
