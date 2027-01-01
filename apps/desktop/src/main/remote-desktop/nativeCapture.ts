import {
  isRemoteDesktopCursor,
  REMOTE_DESKTOP_OFFER_BUDGET,
  type RemoteDesktopCursorFrame,
  type RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import { isStrictBase64Chars } from '@cindy/maker-shared';
import { app, nativeImage, screen } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NativeVideoFrame } from '../../shared/remoteDesktop';
import { MacCaptureReply, type CaptureMetadata } from './macCaptureReply';
import { MacGpuCapture, macGpuCaptureEnabled, type MacGpuOptions } from './macGpuCapture';
import { desktopVideoFramerate, desktopVideoProfile } from '../../shared/remoteDesktopQuality';
import { createLogger } from '../logger';
import { openWindowsDesktopConnection, type WindowsDesktopConnection } from './windowsHost';
import { decodeWindowsCursorFrame } from './windowsCursorFrame';

import { resolveLinuxCaptureBinary } from './linuxCapture';
import { WAYLAND_DISPLAY_ID } from './waylandCapture';
import { linuxMonitor } from './linuxDesktop';
import {
  isX11Desktop,
  resolveX11InputGeometry,
  x11InputGeometry,
  x11LayoutSignature,
  type X11DisplayLike,
  type X11RandrOutputBounds,
} from './linuxInput';
import { linuxX11Modes } from './linuxX11Modes';
import { GNOME_DISPLAY, gnomeMonitor, resolveGnomeCaptureBinary } from './gnomeDesktop';
import { KDE_DISPLAY, openKdeStream } from './kdeDesktop';

const log = createLogger('remote-desktop:native-capture');
const exec = promisify(execFile);
const name = 'cindy-macos-desktop-capture';
const FRAME_MS = 3000;
const RESTART_BACKOFF_MS = [250, 500, 1000, 2000] as const;
const CAPTURE_SHUTDOWN_MS = 6000;
const CAPTURE_DRAIN_FORCE_KILL_MS = 2500;
const CAPTURE_DRAIN_KILL_CONFIRM_MS = 1500;
const WINDOW_PHOTO_TIMEOUT_MS = 5000;
const WINDOW_PHOTO_TEXT_LIMIT = 4_200_000;
const MAC_GPU_RETRY_COOLDOWN_MS = 10_000;
const MAC_GPU_MAX_TRANSIENT_FAILURES = 3;
const TRANSIENT_MAC_GPU_ERRORS = new Set([
  'DESKTOP_GPU_FRAME_BACKLOG',
  'DESKTOP_GPU_TRANSFER_TIMEOUT',
  'DESKTOP_GPU_MISSING_FRAME',
  'DESKTOP_GPU_CURSOR_UNAVAILABLE',
]);

interface DrainingMacScProcess {
  exited: Promise<void>;
  forceKill: () => void;
}

const exitedChildren = new WeakSet<ChildProcessWithoutNullStreams>();
const childExitPromises = new WeakMap<ChildProcessWithoutNullStreams, Promise<void>>();
const macScDraining = new Set<DrainingMacScProcess>();
const activeMacScCaptures = new Set<NativeDesktopCapture>();
const firstActiveMacScCapture = (): NativeDesktopCapture | null =>
  activeMacScCaptures.values().next().value ?? null;
let macScQueue: Promise<void> = Promise.resolve();
let nextWindowPhotoId = 1;

function hasChildExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode != null || child.signalCode != null || exitedChildren.has(child);
}

function trackChildExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  const existing = childExitPromises.get(child);
  if (existing) return existing;
  if (hasChildExited(child)) {
    exitedChildren.add(child);
    const resolved = Promise.resolve();
    childExitPromises.set(child, resolved);
    return resolved;
  }
  const promise = new Promise<void>((resolve) => {
    const done = () => {
      exitedChildren.add(child);
      child.off('exit', done);
      child.off('close', done);
      child.off('error', done);
      resolve();
    };
    child.once('exit', done);
    child.once('close', done);
    child.once('error', done);
  });
  childExitPromises.set(child, promise);
  return promise;
}

function registerDrainingMacScProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
  const exited = trackChildExit(child);
  if (process.platform !== 'darwin' || hasChildExited(child)) return exited;
  const entry: DrainingMacScProcess = {
    exited,
    forceKill: () => {
      if (!hasChildExited(child)) child.kill('SIGKILL');
    },
  };
  macScDraining.add(entry);
  void exited.finally(() => {
    macScDraining.delete(entry);
  });
  return exited;
}

async function raceWithTimeout(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    work.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), ms);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return !timedOut;
}

async function drainMacScProcesses(): Promise<boolean> {
  while (macScDraining.size > 0) {
    const entries = Array.from(macScDraining);
    const exited = Promise.all(entries.map((entry) => entry.exited));
    if (await raceWithTimeout(exited, CAPTURE_DRAIN_FORCE_KILL_MS)) continue;
    for (const entry of entries) entry.forceKill();
    if (!(await raceWithTimeout(exited, CAPTURE_DRAIN_KILL_CONFIRM_MS))) return false;
  }
  return true;
}

async function withMacScGate<T>(work: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const previous = macScQueue;
  macScQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

function stopCaptureProcess(
  child: ChildProcessWithoutNullStreams,
  trackMacSc = false,
): Promise<void> {
  const exited = trackMacSc ? registerDrainingMacScProcess(child) : trackChildExit(child);
  if (process.platform !== 'darwin') {
    child.stdin.destroy();
    child.kill();
    return exited;
  }
  if (hasChildExited(child)) return exited;
  const timer = setTimeout(() => {
    if (!hasChildExited(child)) child.kill('SIGKILL');
  }, CAPTURE_SHUTDOWN_MS);
  timer.unref();
  void exited.finally(() => {
    clearTimeout(timer);
  });
  child.stdout.resume();
  child.stdin.end();
  return exited;
}
let building: Promise<string> | null = null;
async function binary(): Promise<string> {
  if (process.platform === 'linux') return resolveLinuxCaptureBinary();
  if (app.isPackaged) return path.join(process.resourcesPath, 'tools', 'remote-desktop', name);
  if (building) return building;
  building = (async () => {
    const source = path.join(app.getAppPath(), 'native', 'remote-desktop', 'macos-capture.m');
    const hash = createHash('sha256')
      .update(await fs.readFile(source))
      .update(process.arch)
      .digest('hex');
    const directory = path.join(app.getPath('userData'), 'remote-desktop', 'native', hash);
    const output = path.join(directory, name);
    try {
      await fs.access(output);
      return output;
    } catch {
    }
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${output}.${process.pid}.tmp`;
    try {
      await exec(
        'xcrun',
        [
          'clang',
          source,
          '-fobjc-arc',
          '-fblocks',
          '-O2',
          '-framework',
          'Foundation',
          '-framework',
          'AppKit',
          '-framework',
          'CoreGraphics',
          '-framework',
          'CoreImage',
          '-framework',
          'IOSurface',
          '-framework',
          'ImageIO',
          '-framework',
          'IOKit',
          '-weak_framework',
          'ScreenCaptureKit',
          '-framework',
          'CoreAudio',
          '-framework',
          'CoreMedia',
          '-framework',
          'CoreVideo',
          '-o',
          temporary,
        ],
        { timeout: 120_000 },
      );
      await fs.rename(temporary, output);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return output;
  })().finally(() => {
    building = null;
  });
  return building;
}

let captureServiceProbe: Promise<boolean> | undefined;
let captureServiceRetryAt = 0;

export function macCaptureServicesReady(): Promise<boolean> {
  if (process.platform !== 'darwin') return Promise.resolve(true);
  if (captureServiceProbe) return captureServiceProbe;
  if (performance.now() < captureServiceRetryAt) return Promise.resolve(false);
  captureServiceProbe = binary()
    .then((helper) =>
      exec(helper, ['--check-coreaudio'], { timeout: 1200, killSignal: 'SIGKILL' }),
    )
    .then(() => true)
    .catch(() => {
      captureServiceRetryAt = performance.now() + 5000;
      log.warn('macOS capture services unavailable, skipping Chromium screen enumeration');
      return false;
    })
    .finally(() => {
      captureServiceProbe = undefined;
    });
  return captureServiceProbe;
}

async function photographMacWindowStandalone(
  executable: string,
  displayId: string,
  windowId: number,
): Promise<Buffer | null> {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(
      executable,
      [displayId, 'cursor-overlay', '30', '0.9', '2800', '3000000', `window:${windowId}`],
      { stdio: 'pipe' },
    );
  } catch {
    return null;
  }
  const exited = trackChildExit(child);
  return new Promise((resolve) => {
    let text = '';
    let done = false;
    const finish = (jpeg: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stopCaptureProcess(child, true);
      resolve(jpeg);
    };
    void exited.finally(() => finish(null));
    const timer = setTimeout(() => finish(null), WINDOW_PHOTO_TIMEOUT_MS);
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString('ascii');
      if (text.length > WINDOW_PHOTO_TEXT_LIMIT) return finish(null);
      const end = text.indexOf('\n');
      if (end < 0) return;
      try {
        const frame = JSON.parse(text.slice(0, end)) as { jpeg?: unknown };
        const jpeg =
          typeof frame.jpeg === 'string' && isStrictBase64Chars(frame.jpeg) ? frame.jpeg : '';
        finish(jpeg ? Buffer.from(jpeg, 'base64') : null);
      } catch {
        finish(null);
      }
    });
    child.stdin.write('f');
  });
}

async function runMacWindowPhoto(
  displayId: string,
  windowId: number,
  allowRetry: boolean,
): Promise<Buffer | null> {
  const existingActive = firstActiveMacScCapture();
  if (existingActive) {
    const reused = await existingActive.captureWindowPhoto(windowId);
    if (reused !== 'retry') return reused;
    if (!allowRetry) return null;
    return runMacWindowPhoto(displayId, windowId, false);
  }
  let fallbackToActive: NativeDesktopCapture | null = null;
  const result = await withMacScGate(async () => {
    if (firstActiveMacScCapture()) {
      fallbackToActive = firstActiveMacScCapture();
      return null;
    }
    const executable = await binary();
    if (firstActiveMacScCapture()) {
      fallbackToActive = firstActiveMacScCapture();
      return null;
    }
    if (!(await drainMacScProcesses())) return null;
    if (firstActiveMacScCapture()) {
      fallbackToActive = firstActiveMacScCapture();
      return null;
    }
    return photographMacWindowStandalone(executable, displayId, windowId);
  });
  if (!fallbackToActive) return result;
  const reused = await (fallbackToActive as NativeDesktopCapture).captureWindowPhoto(windowId);
  if (reused !== 'retry') return reused;
  if (!allowRetry) return null;
  return runMacWindowPhoto(displayId, windowId, false);
}

export async function photographMacWindow(
  displayId: string,
  windowId: number,
): Promise<Buffer | null> {
  if (process.platform !== 'darwin' || !/^[0-9]{1,10}$/.test(displayId)) return null;
  if (!Number.isSafeInteger(windowId) || windowId <= 0 || windowId > 0xffff_ffff) return null;
  return runMacWindowPhoto(displayId, windowId, true);
}

function formatX11CaptureDisplay(
  displays: readonly { id: number; scaleFactor: number }[],
  display: string,
  geometry: readonly string[],
): { output: string; scale: number } | null {
  const [, , width, height] = geometry.map(Number);
  if (width > 8192 || height > 8192 || width * height > 16_777_216) return null;
  const scale = displays.find((item) => String(item.id) === display)?.scaleFactor ?? 1;
  return { output: `x11:${geometry.join(',')}`, scale };
}

export function x11CaptureDisplay(
  display: string,
  randrOutputs?: readonly X11RandrOutputBounds[],
): { output: string; scale: number } | null {
  try {
    const displays = screen.getAllDisplays();
    const geometry = x11InputGeometry(
      displays,
      display,
      randrOutputs,
      screen.getPrimaryDisplay?.()?.id,
    );
    return formatX11CaptureDisplay(displays, display, geometry);
  } catch {
    return null;
  }
}

type CachedX11CaptureLayout = {
  signature: string;
  results: Map<string, Promise<{ output: string; scale: number } | null>>;
};
let cachedX11CaptureLayout: CachedX11CaptureLayout | null = null;

function x11CaptureLayoutKey(
  displays: readonly (X11DisplayLike & { rotation?: number })[],
  primaryDisplayId?: number,
): string {
  const extra = displays.map((d) => `${d.rotation ?? 0}:${d.label ?? ''}`).join('\0');
  return `${process.env.DISPLAY ?? ''}|${primaryDisplayId ?? ''}|${x11LayoutSignature(displays)}|${extra}`;
}

export function clearX11CaptureDisplayCache(): void {
  cachedX11CaptureLayout = null;
}

export async function resolveX11CaptureDisplay(
  display: string,
): Promise<{ output: string; scale: number } | null> {
  let displays: ReturnType<typeof screen.getAllDisplays>;
  let primaryDisplayId: number | undefined;
  try {
    displays = screen.getAllDisplays();
    primaryDisplayId = screen.getPrimaryDisplay?.()?.id;
  } catch {
    return null;
  }
  const signature = x11CaptureLayoutKey(displays, primaryDisplayId);
  if (cachedX11CaptureLayout?.signature !== signature) {
    cachedX11CaptureLayout = { signature, results: new Map() };
  }
  const cache = cachedX11CaptureLayout;
  const existing = cache.results.get(display);
  if (existing) return existing;
  let pending: Promise<{ output: string; scale: number } | null> | undefined;
  let transientFailure = false;
  pending = (async () => {
    try {
      const geometry = await resolveX11InputGeometry(displays, display, {
        primaryDisplayId,
        readOutputs: async () => {
          try {
            return await linuxX11Modes.readOutputs();
          } catch (error) {
            transientFailure = true;
            throw error;
          }
        },
      });
      return formatX11CaptureDisplay(displays, display, geometry);
    } catch {
      return null;
    } finally {
      try {
        const afterDisplays = screen.getAllDisplays();
        const afterSignature = x11CaptureLayoutKey(
          afterDisplays,
          screen.getPrimaryDisplay?.()?.id,
        );
        const layoutChanged = afterSignature !== signature;
        if ((transientFailure || layoutChanged) && pending && cache.results.get(display) === pending) {
          cache.results.delete(display);
          if (layoutChanged && cachedX11CaptureLayout === cache) cachedX11CaptureLayout = null;
        }
      } catch {
        if (pending && cache.results.get(display) === pending) cache.results.delete(display);
        if (cachedX11CaptureLayout === cache) cachedX11CaptureLayout = null;
      }
    }
  })();
  cache.results.set(display, pending);
  return pending;
}

type VideoRequest = {
  unchanged: true;
  keyframe?: boolean;
  texture?: Pick<MacGpuOptions, 'target' | 'current'>;
};

export class NativeDesktopCapture {
  constructor(
    private readonly options: { encodeOnRequest?: boolean; onUserStopped?: () => void } = {},
  ) {}

  private lastJpeg: string | Uint8Array<ArrayBuffer> = '';
  private binarySupported = false;
  private lastCursor: RemoteDesktopCursorFrame['cursor'] = null;
  private pictureVersion = 0;
  private deliveredVersion = 0;
  private retryAt = 0;
  private failures = 0;
  deferRestart(ms: number): void {
    this.retryAt = Math.max(this.retryAt, Date.now() + ms);
  }

  private excludedWindows = '';
  private confirmedExclusion = '';
  setExcludedWindows(ids: number[]): void {
    const unique: number[] = [];
    const seen = new Set<number>();
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id <= 0 || id > 0xffff_ffff || seen.has(id)) continue;
      seen.add(id);
      unique.push(id);
    }
    const next = unique.join(',');
    if (next === this.excludedWindows) return;
    this.stop();
    this.excludedWindows = next;
  }
  private onlyWindow: number | null = null;
  setWindow(id: number | null): void {
    if (id === this.onlyWindow) return;
    this.stop();
    this.onlyWindow = id;
  }
  get privacyReady(): boolean {
    return !!this.excludedWindows && this.confirmedExclusion === this.excludedWindows;
  }
  async preparePrivacy(
    display: string,
    settings?: RemoteDesktopVideoSettings,
    overlay = true,
  ): Promise<void> {
    if (process.platform !== 'darwin' && !(process.platform === 'linux' && isX11Desktop())) return;
    const excluded = this.excludedWindows;
    this.stop();
    const prep = Symbol();
    this.preparing = prep;
    const attempt = async (): Promise<void> => {
      const frame = await this.frame(display, overlay, settings);
      if (!frame || !this.privacyReady) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    };
    try {
      try {
        await attempt();
      } catch (error) {
        if (
          process.platform !== 'darwin' ||
          !(error instanceof Error) ||
          error.message !== 'DESKTOP_VIDEO_UNAVAILABLE' ||
          this.preparing !== prep ||
          !excluded ||
          this.excludedWindows !== excluded
        ) {
          throw error;
        }
        await attempt();
      }
    } finally {
      if (this.preparing === prep) this.preparing = null;
    }
  }
  private windows: WindowsDesktopConnection | null = null;
  private macGpu: MacGpuCapture | null = null;
  private macGpuFailed = false;
  private macGpuRetryAt = 0;
  private macGpuTransientFailures = 0;
  private macGpuIdle?: ReturnType<typeof setTimeout>;
  private closeMacGpu(): void {
    clearTimeout(this.macGpuIdle);
    this.macGpuIdle = undefined;
    this.macGpu?.stop();
    this.macGpu = null;
    this.confirmedExclusion = '';
  }
  noteInput(): void {
    this.macGpu?.noteActivity();
  }
  private child: ChildProcessWithoutNullStreams | null = null;
  private childUsesMacSc = false;
  private stoppedChildren = new WeakSet<ChildProcessWithoutNullStreams>();
  private macGpuUserStopped = false;
  private preparing: symbol | null = null;
  private display = '';
  private config = '';
  private generation = 0;
  private busy = false;
  private cancel: ((error?: Error) => void) | null = null;
  private stdoutBuffer = '';
  private frameLineLimit = 0;
  private onFrame: {
    receive: (data: string | Buffer) => void;
    binaryReply?: MacCaptureReply;
  } | null = null;
  private onStdoutData: ((chunk: Buffer) => void) | null = null;
  private photoWaiters = new Map<
    number,
    { resolve: (value: Buffer | null | 'retry') => void; timer: ReturnType<typeof setTimeout> }
  >();

  captureWindowPhoto(windowId: number): Promise<Buffer | null | 'retry'> {
    const child = this.child;
    if (
      process.platform !== 'darwin' ||
      !child ||
      !this.childUsesMacSc ||
      hasChildExited(child) ||
      !child.stdin.writable ||
      child.stdin.writableEnded
    ) {
      return Promise.resolve('retry');
    }
    const reqId = nextWindowPhotoId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.photoWaiters.get(reqId);
        if (!entry) return;
        this.photoWaiters.delete(reqId);
        resolve(null);
      }, WINDOW_PHOTO_TIMEOUT_MS);
      timer.unref?.();
      this.photoWaiters.set(reqId, { resolve, timer });
      try {
        child.stdin.write(`w ${reqId} ${windowId}\n`);
      } catch {
        clearTimeout(timer);
        this.photoWaiters.delete(reqId);
        resolve('retry');
      }
    });
  }

  private handlePhotoLine(line: string): void {
    if (line.length > WINDOW_PHOTO_TEXT_LIMIT) {
      const match = line.slice(0, 48).match(/^\{"photo":(\d+),/);
      const id = match ? Number(match[1]) : Number.NaN;
      const waiter = Number.isSafeInteger(id) ? this.photoWaiters.get(id) : undefined;
      if (waiter) {
        this.photoWaiters.delete(id);
        clearTimeout(waiter.timer);
        waiter.resolve(null);
      }
      return;
    }
    try {
      const value = JSON.parse(line) as { photo?: unknown; jpeg?: unknown };
      if (typeof value.photo !== 'number' || !Number.isSafeInteger(value.photo)) return;
      const waiter = this.photoWaiters.get(value.photo);
      if (!waiter) return;
      this.photoWaiters.delete(value.photo);
      clearTimeout(waiter.timer);
      const jpeg =
        typeof value.jpeg === 'string' && isStrictBase64Chars(value.jpeg) ? value.jpeg : '';
      waiter.resolve(jpeg ? Buffer.from(jpeg, 'base64') : null);
    } catch {
    }
  }

  private clearPhotoWaiters(result: null | 'retry'): void {
    if (!this.photoWaiters.size) return;
    const waiters = Array.from(this.photoWaiters.values());
    this.photoWaiters.clear();
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(result);
    }
  }

  frame(
    display: string,
    overlay?: boolean,
    settings?: RemoteDesktopVideoSettings,
  ): Promise<string | RemoteDesktopCursorFrame | null>;
  frame(
    display: string,
    overlay: boolean,
    settings: RemoteDesktopVideoSettings | undefined,
    request: VideoRequest,
  ): Promise<NativeVideoFrame>;
  async frame(
    display: string,
    overlay = false,
    settings?: RemoteDesktopVideoSettings,
    request?: VideoRequest,
  ): Promise<NativeVideoFrame> {
    const windowId = this.onlyWindow;
    if (
      windowId !== null &&
      (process.platform !== 'darwin' ||
        !overlay ||
        !Number.isSafeInteger(windowId) ||
        windowId <= 0 ||
        windowId > 0xffff_ffff)
    ) return null;
    const profile = desktopVideoProfile(settings);
    const fps = desktopVideoFramerate(settings);
    if (process.platform === 'win32') {
      if (this.busy) return null;
      const config = overlay ? 'overlay:' + profile.windowsBitrate : '';
      if (this.windows && (this.display !== display || this.config !== config)) this.stop();
      const selected = screen.getAllDisplays().find((item) => String(item.id) === display);
      if (!selected) return null;
      this.busy = true;
      const generation = this.generation;
      try {
        if (!this.windows) {
          const bounds = screen.dipToScreenRect(null, selected.bounds);
          const connection = await openWindowsDesktopConnection({
            mode: 'capture',
            rect: [bounds.x, bounds.y, bounds.width, bounds.height],
            ...(overlay ? { cursorOverlay: true, bitrate: profile.windowsBitrate } : {}),
          });
          if (generation !== this.generation) {
            connection.close();
            return null;
          }
          this.windows = connection;
          this.display = display;
          this.config = config;
        }
        const raw = (await this.windows.request('f')).trim();
        if (generation !== this.generation) return null;
        if (overlay) {
          const decoded = decodeWindowsCursorFrame(raw, selected.scaleFactor, (pixels, size) =>
            nativeImage.createFromBitmap(pixels, size).toPNG(),
          );
          if (typeof decoded === 'string') return decoded;
          if ('unchanged' in decoded) {
            if (!this.lastJpeg || typeof this.lastJpeg !== 'string')
              throw new Error('INVALID_CURSOR_FRAME');
            if (
              request?.unchanged &&
              !request.keyframe &&
              this.deliveredVersion === this.pictureVersion
            )
              return decoded;
            if (request?.unchanged) this.deliveredVersion = this.pictureVersion;
            return { jpeg: this.lastJpeg, cursor: decoded.cursor };
          }
          const follows = this.deliveredVersion === this.pictureVersion;
          this.pictureVersion++;
          this.lastJpeg = decoded.jpeg;
          if (!request?.unchanged) return { jpeg: decoded.jpeg, cursor: decoded.cursor };
          this.deliveredVersion = this.pictureVersion;
          return follows && typeof decoded.change === 'number'
            ? decoded
            : { jpeg: decoded.jpeg, cursor: decoded.cursor };
        }
        return generation === this.generation && raw.length <= 240000 && isStrictBase64Chars(raw)
          ? raw
          : null;
      } catch (error) {
        log.warn('Windows native capture failed', {
          display,
          overlay,
          error: error instanceof Error ? error.message : String(error),
        });
        if (generation === this.generation) this.stop();
        return null;
      } finally {
        if (generation === this.generation) this.busy = false;
      }
    }
    const config = [overlay, fps, settings?.quality ?? 'auto'].join(':');
    if ((this.child || this.macGpu) && this.config !== config) this.stop();
    const linux = process.platform === 'linux';
    const x11 = linux && isX11Desktop() && /^[0-9]{1,20}$/.test(display);
    const gnome = linux && GNOME_DISPLAY.test(display);
    const kde = linux && KDE_DISPLAY.test(display);
    if (
      linux
        ? !x11 &&
          !gnome &&
          !kde &&
          display !== WAYLAND_DISPLAY_ID &&
          !/^hyprland:[A-Za-z0-9_.-]{1,80}$/.test(display)
        : process.platform !== 'darwin' || !/^[0-9]{1,10}$/.test(display)
    )
      return null;
    if (this.busy) return null;
    if (this.display && this.display !== display) this.stop();
    if (this.macGpu && request && (!request.texture || request.texture.target !== this.macGpu.options.target))
      this.stop();
    const macGpuAvailable = !this.macGpuFailed && Date.now() >= this.macGpuRetryAt;
    const texture = !this.onlyWindow && macGpuAvailable && request?.texture && macGpuCaptureEnabled()
      ? request.texture : undefined;
    if (texture && this.child && !this.macGpu) {
      const transientFailures = this.macGpuTransientFailures;
      this.stop();
      this.macGpuTransientFailures = transientFailures;
    }
    const restartDelay = this.child ? 0 : this.retryAt - Date.now();
    if (restartDelay > 0 && request && !request.keyframe) return null;
    this.busy = true;
    const generation = this.generation;
    try {
      if (restartDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, restartDelay));
        if (generation !== this.generation) return null;
      }
      if (texture) {
        try {
          if (!this.macGpu) {
            const cursorHelper = overlay ? await binary() : undefined;
            if (this.generation !== generation || !texture.current()) return null;
            this.display = display;
            this.config = config;
            this.macGpuUserStopped = false;
            const notifyGpuUserStopped = () => {
              if (this.generation !== generation || this.macGpuUserStopped) return;
              this.macGpuUserStopped = true;
              this.closeMacGpu();
              this.options.onUserStopped?.();
            };
            this.macGpu = new MacGpuCapture({
              ...texture, display, fps, cursorHelper, edge: profile.physicalMaxEdge,
              adaptive: (settings?.quality ?? 'auto') === 'auto',
              excluded: this.excludedWindows ? this.excludedWindows.split(',').map(Number) : [],
              onUserStopped: notifyGpuUserStopped,
            });
            this.macGpuIdle = setTimeout(() => this.closeMacGpu(), 5000);
            this.macGpuIdle.unref?.();
          }
          this.macGpuIdle?.refresh();
          const frame = await this.macGpu.frame(request?.keyframe === true);
          if (generation !== this.generation || !texture.current()) return null;
          if (frame && 'textureId' in frame) {
            this.confirmedExclusion = this.excludedWindows;
            this.macGpuTransientFailures = 0;
            this.macGpuRetryAt = 0;
          }
          return frame;
        } catch (error) {
          if (generation !== this.generation) return null;
          if (error instanceof Error && error.message === 'DESKTOP_STOPPED') {
            this.closeMacGpu();
            if (!this.macGpuUserStopped) {
              this.macGpuUserStopped = true;
              this.options.onUserStopped?.();
            }
            throw error;
          }
          if (!texture.current()) return null;
          this.closeMacGpu();
          const reason = error instanceof Error ? error.message : 'screen unavailable';
          if (error instanceof Error && TRANSIENT_MAC_GPU_ERRORS.has(error.message)) {
            this.macGpuTransientFailures++;
            if (this.macGpuTransientFailures < MAC_GPU_MAX_TRANSIENT_FAILURES) {
              this.macGpuRetryAt = Date.now() + MAC_GPU_RETRY_COOLDOWN_MS;
              log.warn('Mac GPU capture temporarily falling back to native JPEG', {
                reason,
                attempt: this.macGpuTransientFailures,
                retryInMs: MAC_GPU_RETRY_COOLDOWN_MS,
              });
            } else {
              this.macGpuFailed = true;
              log.warn('Mac GPU capture falling back to native JPEG', {
                reason,
                attempts: this.macGpuTransientFailures,
              });
            }
          } else {
            this.macGpuFailed = true;
            log.warn('Mac GPU capture falling back to native JPEG', { reason });
          }
        }
      }
      const cold = !this.child;
      if (!this.child) {
        const usesMacSc = !linux && Boolean(windowId || this.excludedWindows);
        const startChild = async (): Promise<ChildProcessWithoutNullStreams | null> => {
          if (generation !== this.generation) return null;
          const x11Display = x11 ? await resolveX11CaptureDisplay(display) : null;
          if (x11 && !x11Display) return null;
          const gnomeOutput = gnome ? await gnomeMonitor(display) : null;
          const output =
            linux && !x11 && !gnome && !kde && display !== WAYLAND_DISPLAY_ID
              ? await linuxMonitor(display)
              : null;
          const executable = gnome || kde ? await resolveGnomeCaptureBinary() : await binary();
          if (generation !== this.generation) return null;
          const kdeStream = kde ? await openKdeStream(display, this.options.onUserStopped) : null;
          if (generation !== this.generation) {
            kdeStream?.release();
            return null;
          }
          if (usesMacSc) {
            if (!(await drainMacScProcesses())) throw new Error('DESKTOP_CAPTURE_DRAIN_TIMEOUT');
            if (generation !== this.generation) return null;
          }
          const quality = profile.jpegQuality;
          const args = linux
            ? [
                overlay ? 'cursor-overlay' : 'video',
                String(
                  x11Display?.scale ??
                    gnomeOutput?.scale ??
                    kdeStream?.scale ??
                    output?.scale ??
                    screen.getAllDisplays()[0]?.scaleFactor ??
                    1,
                ),
                String(Math.round(quality * 100)),
                ...(x11Display
                  ? [x11Display.output]
                  : gnomeOutput
                    ? [display]
                    : kdeStream
                      ? [kdeStream.source]
                      : output
                        ? [output.name]
                        : []),
              ]
            : [
                display,
                overlay
                  ? this.options.encodeOnRequest
                    ? 'cursor-overlay-demand'
                    : 'cursor-overlay'
                  : this.options.encodeOnRequest
                    ? 'video-demand'
                    : 'video',
                String(fps),
                String(quality),
                String(profile.physicalMaxEdge),
                String(profile.maxFrameBytes),
              ];
          if (windowId !== null) args.push(`window:${windowId}`);
          else if (!linux && this.excludedWindows) args.push(this.excludedWindows);
          else if (x11Display && this.excludedWindows) args.push(`exclude:${this.excludedWindows}`);
          const child = spawn(executable, args, { stdio: 'pipe' });
          trackChildExit(child);
          if (kdeStream) {
            child.once('exit', kdeStream.release);
            child.once('error', kdeStream.release);
          }
          this.child = child;
          this.childUsesMacSc = usesMacSc;
          this.stdoutBuffer = '';
          this.frameLineLimit = 0;
          this.onFrame = null;
          if (usesMacSc) activeMacScCaptures.add(this);
          this.display = display;
          this.config = config;
          return child;
        };
        const child = usesMacSc ? await withMacScGate(startChild) : await startChild();
        if (!child) return null;
        child.stderr.resume();
        const onStdoutData = (chunk: Buffer) => {
          while (this.child === child && chunk.length) {
            const remaining = this.onFrame?.binaryReply?.remainingBytes ?? 0;
            if (remaining > 0) {
              const size = Math.min(remaining, chunk.length);
              this.onFrame?.receive(chunk.subarray(0, size));
              chunk = chunk.subarray(size);
              continue;
            }
            const end = chunk.indexOf(0x0a);
            this.stdoutBuffer += (end < 0 ? chunk : chunk.subarray(0, end)).toString('ascii');
            const photo = this.stdoutBuffer.startsWith('{"photo":');
            if (end < 0) {
              const limit = photo ? WINDOW_PHOTO_TEXT_LIMIT : this.frameLineLimit;
              if (this.stdoutBuffer.length > limit) this.teardown(false);
              return;
            }
            const line = this.stdoutBuffer;
            this.stdoutBuffer = '';
            chunk = chunk.subarray(end + 1);
            if (photo) {
              this.handlePhotoLine(line);
            } else if (line.length + 1 > this.frameLineLimit) {
              this.teardown(false);
              return;
            } else {
              this.onFrame?.receive(line);
            }
          }
        };
        this.onStdoutData = onStdoutData;
        child.stdout.on('data', onStdoutData);
        child.stdin.on('error', () => {
          if (this.child === child) this.teardown(false);
        });
        child.on('error', () => {
          if (this.child === child) this.teardown(false);
        });
        child.on('exit', (code) => {
          const userStopped = (process.platform === 'darwin' || gnome) && code === 6;
          if (this.child !== child) {
            if (userStopped && !this.stoppedChildren.has(child)) {
              this.options.onUserStopped?.();
            }
            return;
          }
          log.warn(`Native capture helper exited code=${code}`);
          if (process.platform === 'darwin' && code === 5) {
            this.failures++;
            const pause =
              RESTART_BACKOFF_MS[Math.min(this.failures, RESTART_BACKOFF_MS.length) - 1];
            this.retryAt = Math.max(this.retryAt, Date.now() + pause);
          }
          this.cancel?.(
            new Error(
              userStopped
                ? 'DESKTOP_STOPPED'
                : code === 3
                  ? 'DESKTOP_SCREEN_PERMISSION_REQUIRED'
                  : 'DESKTOP_VIDEO_UNAVAILABLE',
            ),
          );
          this.teardown(true);
          if (userStopped) this.options.onUserStopped?.();
        });
      }
      const child = this.child;
      if (!child) return null;
      const frameBytes = !linux ? profile.maxFrameBytes : 1_000_000;
      const jpegLimit = Math.ceil(frameBytes / 3) * 4;
      const textLimit = jpegLimit + 166_664;
      this.frameLineLimit = textLimit;
      const binaryReply =
        this.binarySupported && request?.unchanged ? new MacCaptureReply(frameBytes) : undefined;
      return await new Promise<NativeVideoFrame>(
        (resolve, reject) => {
          const finish = (frame: NativeVideoFrame, error?: Error) => {
            if (frame && generation === this.generation) {
              this.confirmedExclusion = this.excludedWindows;
              this.failures = 0;
            }
            clearTimeout(timer);
            if (this.onFrame?.receive === receive) this.onFrame = null;
            this.cancel = null;
            if (error) reject(error);
            else resolve(frame);
          };
          const receive = (data: string | Buffer) => {
            const text = typeof data === 'string' ? data : '';
            if (overlay || !linux) {
              try {
                const value: CaptureMetadata | undefined =
                  binaryReply
                    ? binaryReply.push(typeof data === 'string' ? Buffer.from(data + '\n') : data)
                    : JSON.parse(text);
                if (!value) {
                  if (binaryReply) return;
                  throw new Error('INVALID_CURSOR_FRAME');
                }
                const cursor = !overlay
                  ? null
                  : value.same === true && value.cursor === undefined
                    ? this.lastCursor
                    : value.cursor;
                if (cursor !== null && !isRemoteDesktopCursor(cursor))
                  throw new Error('INVALID_CURSOR_FRAME');
                if (generation !== this.generation) return finish(null);
                this.lastCursor = cursor;
                if (value.same === true) {
                  if (!this.lastJpeg) throw new Error('INVALID_CURSOR_FRAME');
                  if (
                    request?.unchanged &&
                    !request.keyframe &&
                    this.deliveredVersion === this.pictureVersion
                  )
                    return finish({ unchanged: true, cursor });
                  if (request?.unchanged) {
                    this.deliveredVersion = this.pictureVersion;
                    return finish(
                      typeof this.lastJpeg === 'string'
                        ? { jpeg: this.lastJpeg, cursor }
                        : { jpegBytes: this.lastJpeg, cursor },
                    );
                  }
                  const jpeg =
                    typeof this.lastJpeg === 'string'
                      ? this.lastJpeg
                      : Buffer.from(this.lastJpeg.buffer).toString('base64');
                  return finish(overlay ? { jpeg, cursor } : jpeg);
                }
                const jpeg = value.jpeg;
                if (
                  !(jpeg instanceof Uint8Array) &&
                  (typeof jpeg !== 'string' || jpeg.length > jpegLimit || !isStrictBase64Chars(jpeg))
                )
                  throw new Error('INVALID_CURSOR_FRAME');
                if (
                  value.binary === true &&
                  process.platform === 'darwin' &&
                  this.options.encodeOnRequest
                )
                  this.binarySupported = true;
                const follows = this.deliveredVersion === this.pictureVersion;
                this.pictureVersion++;
                this.lastJpeg = process.platform === 'darwin' ? jpeg : '';
                if (!request?.unchanged && typeof jpeg === 'string')
                  return finish(overlay ? { jpeg, cursor } : jpeg);
                this.deliveredVersion = this.pictureVersion;
                const change = value.change;
                const picture =
                  typeof jpeg === 'string'
                    ? { jpeg, cursor }
                    : {
                        jpegBytes: jpeg,
                        cursor,
                        ...(value.pacedFps === fps ? { pacedFps: fps } : {}),
                      };
                return finish(
                  follows &&
                    typeof change === 'number' &&
                    Number.isFinite(change) &&
                    change >= 0 &&
                    change <= 1
                    ? { ...picture, change }
                    : picture,
                );
              } catch {
                this.stop();
              }
              return;
            }
            if (!isStrictBase64Chars(text)) {
              this.stop();
              return;
            }
            finish(generation === this.generation ? text : null);
          };
          const waitMs = cold ? REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs : FRAME_MS;
          const timer = setTimeout(() => {
            if (generation === this.generation)
              log.warn(`Native capture produced no frame within ${waitMs}ms cold=${cold}`);
            this.stop();
          }, waitMs);
          this.cancel = (error) => finish(null, error);
          this.onFrame = { receive, binaryReply };
          child.stdin.write(binaryReply ? 'b' : 'f');
        },
      );
    } finally {
      if (generation === this.generation) this.busy = false;
    }
  }

  private teardown(preservePreparing: boolean): void {
    clearX11CaptureDisplayCache();
    if (!preservePreparing) this.preparing = null;
    this.generation++;
    this.closeMacGpu();
    this.macGpuFailed = false;
    this.macGpuRetryAt = 0;
    this.macGpuTransientFailures = 0;
    this.windows?.close();
    this.windows = null;
    this.cancel?.();
    this.cancel = null;
    this.onFrame = null;
    this.stdoutBuffer = '';
    this.frameLineLimit = 0;
    const child = this.child;
    const usedMacSc = this.childUsesMacSc;
    const onStdoutData = this.onStdoutData;
    this.child = null;
    this.childUsesMacSc = false;
    this.onStdoutData = null;
    activeMacScCaptures.delete(this);
    this.display = '';
    this.busy = false;
    this.lastJpeg = '';
    this.binarySupported = false;
    this.lastCursor = null;
    this.pictureVersion = this.deliveredVersion = 0;
    this.clearPhotoWaiters('retry');
    if (child) {
      if (onStdoutData) child.stdout.off('data', onStdoutData);
      stopCaptureProcess(child, usedMacSc);
    }
  }

  stop(): void {
    if (this.child) this.stoppedChildren.add(this.child);
    this.teardown(false);
  }
}
