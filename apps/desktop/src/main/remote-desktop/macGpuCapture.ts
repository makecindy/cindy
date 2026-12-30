import { isRemoteDesktopCursor, type RemoteDesktopCursor } from '@cindy/device-link';
import { app, sharedTexture, type WebContents } from 'electron';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { NativeTextureFrame, NativeUnchangedFrame } from '../../shared/remoteDesktop';
import { DESKTOP_MOTION } from '../../shared/remoteDesktopQuality';
import { createLogger } from '../logger';

const log = createLogger('remote-desktop:mac-gpu');
const requireNative = createRequire(import.meta.url);
const MAX_IN_FLIGHT = 3;
const SURFACE_DEADLINE_MS = 160;
const IDLE_FRAME_MS = 1000 / 15;
const STILL_SCREEN_WAIT_MS = 250;
const STILL_CURSOR_WAIT_MS = 34;

interface MacSurface {
  handle: Buffer;
  owner: object;
  width: number;
  height: number;
  change: number;
}
interface MacScreen {
  open(
    display: number,
    fps: number,
    edge: number,
    overlay: boolean,
    excluded: number[],
    onUserStopped?: () => void,
  ): object;
  next(session: object, keyframe: boolean, timeout: number, measure?: boolean): Promise<MacSurface | null>;
  release(owner: object): void;
  close(session: object): void;
}
export interface MacGpuOptions {
  target: WebContents;
  display: string;
  fps: number;
  edge: number;
  excluded: number[];
  cursorHelper?: string;
  adaptive?: boolean;
  current(): boolean;
  onUserStopped?: () => void;
}

export function macGpuCaptureEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = env.XDT_REMOTE_DESKTOP_MAC_GPU_CAPTURE;
  return process.platform === 'darwin' && (mode === '1' || (mode === undefined && process.arch === 'arm64')) &&
    env.XDT_DISABLE_HARDWARE_ACCELERATION !== '1' &&
    typeof sharedTexture?.importSharedTexture === 'function' && app.isHardwareAccelerationEnabled?.() !== false;
}

function loadMacScreen(): MacScreen {
  const base = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
  return requireNative(path.join(base, 'tools/remote-desktop/cindy-macos-gpu.node')) as MacScreen;
}

function openCursor(helper: string, display: string) {
  const child = spawn(helper, ['--cursor-only', display], { stdio: 'pipe' });
  let cursor: RemoteDesktopCursor | null = null;
  let pending = 0;
  let failed = false;
  let input = '';
  const fail = () => { failed = true; };
  child.on('error', fail);
  child.on('exit', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.stderr.resume();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (failed) return;
    input += chunk;
    if (input.length > 256 * 1024) return fail();
    if (!input.endsWith('\n')) return;
    try {
      if (input !== '\n') {
        const next: unknown = JSON.parse(input);
        if (next !== null && !isRemoteDesktopCursor(next)) return fail();
        cursor = next;
      }
      input = '';
      pending = 0;
    } catch { fail(); }
  });
  return {
    poll() {
      if (failed || (pending && performance.now() - pending > 3000))
        throw new Error('DESKTOP_GPU_CURSOR_UNAVAILABLE');
      if (!pending) {
        pending = performance.now();
        child.stdin.write('c');
      }
    },
    latest: () => cursor,
    stop() {
      child.stdin.end();
      if (child.exitCode !== null || child.signalCode !== null) return;
      const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    },
  };
}

export class MacGpuCapture {
  private readonly session: object;
  private readonly cursor?: ReturnType<typeof openCursor>;
  private closed = false;
  private first = true;
  private activeUntil = 0;
  private inputUntil = 0;
  private lastSentAt = -Infinity;
  private deferredChange?: number;
  private inFlight = 0;
  private wakeReader?: () => void;

  constructor(
    readonly options: MacGpuOptions,
    private readonly source: MacScreen = loadMacScreen(),
    private readonly textures = sharedTexture,
  ) {
    const { display, fps, edge, cursorHelper, excluded, onUserStopped } = options;
    this.session = onUserStopped
      ? source.open(Number(display), fps, edge, !!cursorHelper, excluded, () => {
          if (!this.closed) onUserStopped();
        })
      : source.open(Number(display), fps, edge, !!cursorHelper, excluded);
    try {
      if (cursorHelper) this.cursor = openCursor(cursorHelper, display);
    } catch (error) {
      source.close(this.session);
      throw error;
    }
  }

  noteActivity(): void {
    this.activeUntil = performance.now() + DESKTOP_MOTION.stillAfterMs;
    this.inputUntil = this.activeUntil;
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    this.wakeReader?.();
    this.source.close(this.session);
    this.cursor?.stop();
  }

  private waitForSurface(): Promise<void> {
    if (this.wakeReader) throw new Error('DESKTOP_GPU_CONCURRENT_READ');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.wakeReader = undefined;
        reject(new Error('DESKTOP_GPU_FRAME_BACKLOG'));
      }, SURFACE_DEADLINE_MS);
      this.wakeReader = () => {
        clearTimeout(timer);
        this.wakeReader = undefined;
        resolve();
      };
    });
  }

  async frame(keyframe: boolean): Promise<NativeTextureFrame | NativeUnchangedFrame | null> {
    const { target, fps, current } = this.options;
    if (this.closed || !current() || target.isDestroyed()) return null;
    if (this.inFlight >= MAX_IN_FLIGHT) {
      await this.waitForSurface();
      if (this.closed || !current() || target.isDestroyed()) return null;
    }
    this.cursor?.poll();
    const now = performance.now();
    const flush = this.deferredChange !== undefined &&
      (now < this.activeUntil || now - this.lastSentAt >= IDLE_FRAME_MS);
    const measure = this.options.adaptive && !this.first && !keyframe && now >= this.inputUntil;
    const still = measure && this.deferredChange === undefined && now >= this.activeUntil &&
      now - this.lastSentAt >= DESKTOP_MOTION.stillAfterMs;
    const idleWait = this.cursor ? STILL_CURSOR_WAIT_MS : STILL_SCREEN_WAIT_MS;
    const timeout = this.first ? 1500 : still ? idleWait : Math.ceil(1000 / fps);
    const frame = measure
      ? await this.source.next(this.session, flush, timeout, true)
      : await this.source.next(this.session, keyframe || flush, timeout);
    const cursor = this.cursor?.latest() ?? null;
    if (!frame) {
      if (this.first || keyframe || flush) throw new Error('DESKTOP_GPU_MISSING_FRAME');
      if (this.closed || !current()) return null;
      return this.deferredChange === undefined
        ? { unchanged: true, cursor }
        : { unchanged: true, cursor, coalescing: true };
    }
    this.inFlight++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.inFlight--;
      this.source.release(frame.owner);
      this.wakeReader?.();
    };
    if (this.closed || !current() || target.isDestroyed()) {
      release();
      return null;
    }
    const { width, height } = frame;
    const change = Math.max(frame.change, this.deferredChange ?? 0);
    const arrivedAt = performance.now();
    if (this.first || frame.change > DESKTOP_MOTION.changedShare)
      this.activeUntil = arrivedAt + DESKTOP_MOTION.stillAfterMs;
    if (this.options.adaptive && !keyframe && !flush && arrivedAt >= this.activeUntil &&
        arrivedAt - this.lastSentAt < IDLE_FRAME_MS && change <= DESKTOP_MOTION.changedShare) {
      this.deferredChange = change;
      release();
      return { unchanged: true, cursor, coalescing: true };
    }
    this.deferredChange = undefined;
    this.lastSentAt = arrivedAt;
    const textureId = randomUUID();
    let imported: Electron.SharedTextureImported;
    try {
      imported = this.textures.importSharedTexture({
        textureInfo: {
          codedSize: { width, height },
          pixelFormat: 'bgra',
          handle: { ioSurface: frame.handle },
          timestamp: Math.round(performance.now() * 1000),
          colorSpace: { primaries: 'bt709', matrix: 'rgb', transfer: 'srgb', range: 'full' },
        },
        allReferencesReleased: release,
      });
    } catch (error) {
      release();
      throw error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.textures.sendSharedTexture({ frame: target.mainFrame, importedSharedTexture: imported }, textureId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('DESKTOP_GPU_TRANSFER_TIMEOUT')), 750);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      imported.release();
    }
    if (this.closed || !current() || target.isDestroyed()) return null;
    if (this.first) log.info('Mac IOSurface delivered', { width, height, fps });
    this.first = false;
    return { textureId, width, height, change, cursor, pacedFps: fps };
  }
}
