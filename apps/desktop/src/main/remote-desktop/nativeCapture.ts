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
import type { NativeCaptureFrame, NativeUnchangedFrame } from '../../shared/remoteDesktop';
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

const log = createLogger('remote-desktop:native-capture');
const exec = promisify(execFile);
const name = 'cindy-macos-desktop-capture';
// A running helper answers within this; a fresh one may still be starting capture.
const FRAME_MS = 3000;
// A failed helper (e.g. SCShareableContent while macOS switches login state)
// is restarted after a growing pause instead of on the caller's next frame.
const RESTART_BACKOFF_MS = [250, 500, 1000, 2000] as const;
// The macOS helper has a five-second bound for completing SCStream shutdown.
// Leave it time to finish an in-flight start and stop before forcing termination.
const CAPTURE_SHUTDOWN_MS = 6000;
function stopCaptureProcess(child: ChildProcessWithoutNullStreams): void {
  if (process.platform !== 'darwin') {
    child.stdin.destroy();
    child.kill();
    return;
  }
  if (child.exitCode != null || child.signalCode != null) return;
  const timer = setTimeout(() => child.kill('SIGKILL'), CAPTURE_SHUTDOWN_MS);
  timer.unref();
  const closed = () => {
    clearTimeout(timer);
    child.off('exit', closed);
    child.off('close', closed);
  };
  child.once('exit', closed);
  child.once('close', closed);
  // Discard any late frame while the helper processes EOF and stops its stream.
  child.stdout.resume();
  child.stdin.end();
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
      /* compile this source */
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

/**
 * 代输入 (macOS): one photo of just this window, from the same window-only
 * stream as the live view. Its own pixels only, whatever covers it; never the
 * display. Null when it cannot be taken. Nothing is written to disk.
 */
export async function photographMacWindow(
  displayId: string,
  windowId: number,
): Promise<Buffer | null> {
  if (process.platform !== 'darwin' || !/^[0-9]{1,10}$/.test(displayId)) return null;
  if (!Number.isSafeInteger(windowId) || windowId <= 0 || windowId > 0xffff_ffff) return null;
  const executable = await binary();
  return new Promise((resolve) => {
    // Physical pixels up to 2800 on the long side and a 3 MB frame keep small text and QR codes sharp.
    const child = spawn(
      executable,
      [displayId, 'cursor-overlay', '30', '0.9', '2800', '3000000', `window:${windowId}`],
      { stdio: 'pipe' },
    );
    let text = '';
    let done = false;
    const finish = (jpeg: Buffer | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stopCaptureProcess(child);
      resolve(jpeg);
    };
    const timer = setTimeout(() => finish(null), 5000);
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    child.on('error', () => finish(null));
    child.on('exit', () => finish(null));
    child.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString('ascii');
      if (text.length > 4_200_000) return finish(null);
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

/** The X root pixel rectangle of one Electron display, shared with XTest input
 * so pointer coordinates and cursor positions use the same mapping. Monitors
 * beyond the helper's buffer bound (`x11_geometry` in linux-capture/x11.h:
 * 8192 per side, 16777216 pixels), or mixed-DPI layouts without RandR outputs,
 * keep the existing Chromium capture instead of failing the connection. */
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
  // Distinguish transient RandR read errors (timeout, busy X server) from
  // definitive unsupported layouts (unmatched/ambiguous/oversized output):
  // transient read errors must not stay cached so the next frame retries.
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

/** One capture child for the current lease. No sockets, files, or frame history.
 * macOS/Linux use user-session children; Windows uses the authorized SYSTEM broker.
 * No adapter keeps frame history on disk.
 */
export class NativeDesktopCapture {
  // Demand encoding defers JPEG work until a frame is requested, so frames the
  // caller never pulls are never encoded.
  constructor(private readonly options: { encodeOnRequest?: boolean } = {}) {}

  // The macOS helper answers "unchanged" instead of resending a picture this
  // process already received. Keep that picture so callers that always need
  // pixels (relay viewers, recording) still get one, and track which version
  // the unchanged-aware caller has drawn.
  private lastJpeg = '';
  private lastCursor: RemoteDesktopCursorFrame['cursor'] = null;
  private pictureVersion = 0;
  private deliveredVersion = 0;
  private retryAt = 0;
  private failures = 0;
  /** Do not start a new helper for `ms`, e.g. while macOS finishes unlocking. */
  deferRestart(ms: number): void {
    this.retryAt = Math.max(this.retryAt, Date.now() + ms);
  }

  private excludedWindows = '';
  private confirmedExclusion = '';
  setExcludedWindows(ids: number[]): void {
    const next = ids.join(',');
    if (next === this.excludedWindows) return;
    this.stop();
    this.excludedWindows = next;
  }
  private onlyWindow = '';
  /** 代输入 live view (macOS): capture just this window; null returns to the whole display. */
  setWindow(id: number | null): void {
    const next =
      id && Number.isSafeInteger(id) && id > 0 && id <= 0xffff_ffff ? `window:${id}` : '';
    if (next === this.onlyWindow) return;
    this.stop();
    this.onlyWindow = next;
  }
  get privacyReady(): boolean {
    return !!this.excludedWindows && this.confirmedExclusion === this.excludedWindows;
  }
  async preparePrivacy(display: string, settings?: RemoteDesktopVideoSettings): Promise<void> {
    if (process.platform !== 'darwin' && !(process.platform === 'linux' && isX11Desktop())) return;
    this.stop();
    const frame = await this.frame(display, true, settings);
    if (!frame || !this.privacyReady) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  }
  private windows: WindowsDesktopConnection | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private display = '';
  private config = '';
  private generation = 0;
  private busy = false;
  private cancel: ((error?: Error) => void) | null = null;

  frame(
    display: string,
    overlay?: boolean,
    settings?: RemoteDesktopVideoSettings,
  ): Promise<string | RemoteDesktopCursorFrame | null>;
  /** For a caller that keeps the picture it drew: an unchanged picture comes
   * back as `{ unchanged: true }` unless `keyframe` asks for it again. */
  frame(
    display: string,
    overlay: boolean,
    settings: RemoteDesktopVideoSettings | undefined,
    request: { unchanged: true; keyframe?: boolean },
  ): Promise<string | NativeCaptureFrame | NativeUnchangedFrame | null>;
  async frame(
    display: string,
    overlay = false,
    settings?: RemoteDesktopVideoSettings,
    request?: { unchanged: true; keyframe?: boolean },
  ): Promise<string | NativeCaptureFrame | NativeUnchangedFrame | null> {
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
        const jpeg = (await this.windows.request('f')).trim();
        if (generation !== this.generation) return null;
        if (overlay) {
          return decodeWindowsCursorFrame(jpeg, selected.scaleFactor, (pixels, size) =>
            nativeImage.createFromBitmap(pixels, size).toPNG(),
          );
        }
        return generation === this.generation && jpeg.length <= 240000 && isStrictBase64Chars(jpeg)
          ? jpeg
          : null;
      } catch {
        if (generation === this.generation) this.stop();
        return null;
      } finally {
        if (generation === this.generation) this.busy = false;
      }
    }
    const config =
      overlay || process.platform === 'linux'
        ? [overlay, fps, settings?.quality ?? 'auto'].join(':')
        : '';
    if (this.child && this.config !== config) this.stop();
    const linux = process.platform === 'linux';
    // X11 displays keep Electron's numeric IDs; the helper reads root pixels.
    const x11 = linux && isX11Desktop() && /^[0-9]{1,20}$/.test(display);
    // GNOME monitors are recorded by their Mutter connector (gnomeDesktop.ts).
    const gnome = linux && GNOME_DISPLAY.test(display);
    if (
      linux
        ? !x11 &&
          !gnome &&
          display !== WAYLAND_DISPLAY_ID &&
          !/^hyprland:[A-Za-z0-9_.-]{1,80}$/.test(display)
        : process.platform !== 'darwin' || !/^[0-9]{1,10}$/.test(display)
    )
      return null;
    if (this.busy) return null;
    // A window view exists only as the macOS overlay stream; never widen it to the display.
    if (this.onlyWindow && (linux || !overlay)) return null;
    if (this.display && this.display !== display) this.stop();
    const restartDelay = this.child ? 0 : this.retryAt - Date.now();
    // An initial full-frame request (including a screenshot) waits through
    // unlock. Returning null here would reject the offer before its first frame.
    if (restartDelay > 0 && request && !request.keyframe) return null;
    this.busy = true;
    const generation = this.generation;
    try {
      if (restartDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, restartDelay));
        if (generation !== this.generation) return null;
      }
      const cold = !this.child;
      if (!this.child) {
        const x11Display = x11 ? await resolveX11CaptureDisplay(display) : null;
        if (x11 && !x11Display) return null;
        const gnomeOutput = gnome ? await gnomeMonitor(display) : null;
        const output =
          linux && !x11 && !gnome && display !== WAYLAND_DISPLAY_ID
            ? await linuxMonitor(display)
            : null;
        const executable = gnome ? await resolveGnomeCaptureBinary() : await binary();
        if (generation !== this.generation) return null;
        const quality = profile.jpegQuality;
        const args = linux
          ? [
              overlay ? 'cursor-overlay' : 'video',
              String(
                x11Display?.scale ??
                  gnomeOutput?.scale ??
                  output?.scale ??
                  screen.getAllDisplays()[0]?.scaleFactor ??
                  1,
              ),
              String(Math.round(quality * 100)),
              ...(x11Display
                ? [x11Display.output]
                : gnomeOutput
                  ? [display]
                  : output
                    ? [output.name]
                    : []),
            ]
          : overlay
            ? [
                display,
                this.options.encodeOnRequest ? 'cursor-overlay-demand' : 'cursor-overlay',
                String(fps),
                String(quality),
                String(profile.physicalMaxEdge),
                String(profile.maxFrameBytes),
              ]
            : [display];
        if (!linux && this.onlyWindow) args.push(this.onlyWindow);
        else if (!linux && this.excludedWindows) args.push(this.excludedWindows);
        // X11 rebuilds local-only windows from what lies beneath them (x11.h).
        else if (x11Display && this.excludedWindows) args.push(`exclude:${this.excludedWindows}`);
        const child = spawn(executable, args, { stdio: 'pipe' });
        this.child = child;
        this.display = display;
        this.config = config;
        child.stderr.resume();
        child.stdin.on('error', () => {
          if (this.child === child) this.stop();
        });
        child.on('error', () => {
          if (this.child === child) this.stop();
        });
        child.on('exit', (code) => {
          if (this.child !== child) return;
          log.warn(`Native capture helper exited code=${code}`);
          // ScreenCaptureKit can transiently fail while login state is changing.
          if (process.platform === 'darwin' && code === 5) {
            this.failures++;
            const pause =
              RESTART_BACKOFF_MS[Math.min(this.failures, RESTART_BACKOFF_MS.length) - 1];
            this.retryAt = Math.max(this.retryAt, Date.now() + pause);
          }
          this.cancel?.(
            new Error(
              code === 3 ? 'DESKTOP_SCREEN_PERMISSION_REQUIRED' : 'DESKTOP_VIDEO_UNAVAILABLE',
            ),
          );
          this.stop();
        });
      }
      const child = this.child;
      // macOS overlay frames follow the tier's byte budget; the base64 frame
      // plus the bounded cursor PNG and JSON keep the historical 1.5 MB margin.
      const frameBytes = overlay && !linux ? profile.maxFrameBytes : 1_000_000;
      const jpegLimit = Math.ceil(frameBytes / 3) * 4;
      const textLimit = jpegLimit + 166_664;
      return await new Promise<string | NativeCaptureFrame | NativeUnchangedFrame | null>(
        (resolve, reject) => {
          // Collect raw chunks and decode the line once: appending to one
          // multi-megabyte string re-copies it for every pipe chunk.
          const chunks: Buffer[] = [];
          let size = 0;
          const finish = (
            frame: string | NativeCaptureFrame | NativeUnchangedFrame | null,
            error?: Error,
          ) => {
            if (frame && generation === this.generation) {
              this.confirmedExclusion = this.excludedWindows;
              this.failures = 0;
            }
            clearTimeout(timer);
            child.stdout.off('data', receive);
            this.cancel = null;
            if (error) reject(error);
            else resolve(frame);
          };
          const receive = (chunk: Buffer) => {
            chunks.push(chunk);
            size += chunk.length;
            if (size > (overlay || linux ? textLimit : 240_001)) {
              this.stop();
              return;
            }
            if (chunk[chunk.length - 1] !== 0x0a) return;
            const text = Buffer.concat(chunks, size).toString('ascii');
            if (overlay) {
              try {
                const value = JSON.parse(text) as {
                  jpeg?: unknown;
                  cursor?: unknown;
                  same?: unknown;
                  change?: unknown;
                };
                const cursor =
                  value.same === true && value.cursor === undefined
                    ? this.lastCursor
                    : value.cursor;
                if (cursor !== null && !isRemoteDesktopCursor(cursor))
                  throw new Error('INVALID_CURSOR_FRAME');
                if (generation !== this.generation) return finish(null);
                this.lastCursor = cursor;
                if (value.same === true) {
                  // Only the macOS helper sends this, and only after a full picture.
                  if (!this.lastJpeg) throw new Error('INVALID_CURSOR_FRAME');
                  if (
                    request?.unchanged &&
                    !request.keyframe &&
                    this.deliveredVersion === this.pictureVersion
                  )
                    return finish({ unchanged: true, cursor });
                  if (request?.unchanged) this.deliveredVersion = this.pictureVersion;
                  return finish({ jpeg: this.lastJpeg, cursor });
                }
                if (
                  typeof value.jpeg !== 'string' ||
                  value.jpeg.length > jpegLimit ||
                  !isStrictBase64Chars(value.jpeg)
                )
                  throw new Error('INVALID_CURSOR_FRAME');
                // The helper measures change from the picture it sent before;
                // it only applies when this caller received that picture.
                const follows = this.deliveredVersion === this.pictureVersion;
                this.pictureVersion++;
                this.lastJpeg = process.platform === 'darwin' ? value.jpeg : '';
                if (!request?.unchanged) return finish({ jpeg: value.jpeg, cursor });
                this.deliveredVersion = this.pictureVersion;
                const change = value.change;
                return finish(
                  follows &&
                    typeof change === 'number' &&
                    Number.isFinite(change) &&
                    change >= 0 &&
                    change <= 1
                    ? { jpeg: value.jpeg, cursor, change }
                    : { jpeg: value.jpeg, cursor },
                );
              } catch {
                this.stop();
              }
              return;
            }
            const jpeg = text.slice(0, -1);
            if (!isStrictBase64Chars(jpeg)) {
              this.stop();
              return;
            }
            finish(generation === this.generation ? jpeg : null);
          };
          // Starting capture and the first cursor read can take seconds on a busy
          // or high-resolution Mac; only later frames use the steady-state bound.
          const waitMs = cold ? REMOTE_DESKTOP_OFFER_BUDGET.captureReadyMs : FRAME_MS;
          const timer = setTimeout(() => {
            if (generation === this.generation)
              log.warn(`Native capture produced no frame within ${waitMs}ms cold=${cold}`);
            this.stop();
          }, waitMs);
          this.cancel = (error) => finish(null, error);
          child.stdout.on('data', receive);
          child.stdin.write('f');
        },
      );
    } finally {
      // A cancelled old request must not reset a newer reader's backpressure.
      if (generation === this.generation) this.busy = false;
    }
  }

  stop(): void {
    clearX11CaptureDisplayCache();
    this.confirmedExclusion = '';
    this.generation++;
    this.windows?.close();
    this.windows = null;
    this.cancel?.();
    this.cancel = null;
    const child = this.child;
    this.child = null;
    this.display = '';
    this.busy = false;
    this.lastJpeg = '';
    this.lastCursor = null;
    this.pictureVersion = this.deliveredVersion = 0;
    if (child) {
      stopCaptureProcess(child);
    }
  }
}
