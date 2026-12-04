import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DesktopInput } from '@cindy/device-link';
import { resolveBundledNativePath } from '../paths.js';

const execFileAsync = promisify(execFile);

const MAX_INPUT_QUEUE_BYTES = 32_768;
const INPUT_ACK_TIMEOUT_MS = 10_000;
const INPUT_HEARTBEAT_MS = 2_000;
const INPUT_RELEASE_TIMEOUT_MS = 1_500;

export interface NativeInputDisplayBounds {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export function resolveNativeInputBinary(
  platform: NodeJS.Platform = process.platform,
): string | null {
  const envPath = process.env.CINDY_REMOTE_DAEMON_INPUT_BIN?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const fileName =
    platform === 'darwin'
      ? 'cindy-macos-desktop-input'
      : platform === 'win32'
        ? 'cindy-windows-desktop-input.exe'
        : platform === 'linux'
          ? 'cindy-linux-desktop-input'
          : null;
  if (!fileName) return null;

  const bundledPath = resolveBundledNativePath(fileName);
  if (bundledPath) return fs.existsSync(bundledPath) ? bundledPath : null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../dist/native', fileName),
    path.resolve(here, '../native', fileName),
    path.resolve(here, '../tools/remote-desktop', fileName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export interface NativeInputBridgeOptions {
  binaryPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Optional static CLI args when spawning the helper. */
  serveArgs?: string[];
  /** Optional per-display CLI args resolver (e.g. `['--x11', x, y, w, h]` or `['--gnome', connector]`). */
  resolveServeArgs?: (display: NativeInputDisplayBounds) => string[] | null;
  /** Optional CLI args resolver for `--check` (e.g. `['--x11', '--check']` on Linux). */
  resolveCheckArgs?: () => string[] | null;
  /**
   * Coordinate space expected by the native input helper:
   * - `'screen-points'` (macOS logical points, Windows physical virtual screen pixels)
   * - `'normalized'` (Linux `cindy-linux-desktop-input`, `[0, 1]`)
   */
  coordinateMode?: 'screen-points' | 'normalized';
  /** Optional transform for normalized coordinates (e.g. Hyprland multi-monitor logical layout). */
  mapNormalizedPoint?: (
    display: NativeInputDisplayBounds,
    x: number,
    y: number,
  ) => { x: number; y: number } | null;
  /** Resolve the active display bounds for coordinate mapping & validation. */
  resolveDisplay: (displayId: string) => Promise<NativeInputDisplayBounds | null>;
}

/**
 * Pure-Node, Electron-free native input & lock-screen bridge for Cindy Remote Daemon.
 * Speaks the exact stdio JSON-line contract implemented by Cindy's existing native helpers:
 *   - `cindy-macos-desktop-input` (`macos-input.swift`)
 *   - `cindy-windows-desktop-input.exe` (`windows-input`)
 *   - `cindy-linux-desktop-input` (`linux-input`)
 *
 * Wire contract:
 *   - `--check`       -> stdout `ready` | `permission` | `chosen-apps`
 *   - `--lock-state`  -> stdout `locked` | `unlocked`
 *   - `--lock-screen` -> stdout `locked` | `lock-failed <reason>`
 *   - stdin line:  `[{"kind":"move","x":...,"y":...}, ...]\n`
 *   - stdout line: `ok\n`
 */
export class NativeInputBridge {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly explicitBinaryPath?: string;
  private readonly serveArgs: string[];
  private readonly resolveServeArgs?: NativeInputBridgeOptions['resolveServeArgs'];
  private readonly resolveCheckArgs?: NativeInputBridgeOptions['resolveCheckArgs'];
  private readonly coordinateMode: 'screen-points' | 'normalized';
  private readonly mapNormalizedPoint?: NativeInputBridgeOptions['mapNormalizedPoint'];
  private readonly resolveDisplay: NativeInputBridgeOptions['resolveDisplay'];
  private child: ChildProcessWithoutNullStreams | null = null;
  private activeDisplay: NativeInputDisplayBounds | null = null;
  private generation = 0;
  private queuedBytes = 0;
  private writing: Promise<void> = Promise.resolve();
  private stopping: Promise<void> = Promise.resolve();
  private acknowledge: ((err?: Error) => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: NativeInputBridgeOptions) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.explicitBinaryPath = options.binaryPath;
    this.serveArgs = options.serveArgs ? [...options.serveArgs] : [];
    this.resolveServeArgs = options.resolveServeArgs;
    this.resolveCheckArgs = options.resolveCheckArgs;
    this.coordinateMode =
      options.coordinateMode ?? (this.platform === 'linux' ? 'normalized' : 'screen-points');
    this.mapNormalizedPoint = options.mapNormalizedPoint;
    this.resolveDisplay = options.resolveDisplay;
  }

  getBinaryPath(): string | null {
    if (this.explicitBinaryPath) {
      return fs.existsSync(this.explicitBinaryPath) ? this.explicitBinaryPath : null;
    }
    return resolveNativeInputBinary(this.platform);
  }

  async canControl(): Promise<boolean> {
    const bin = this.getBinaryPath();
    if (!bin) return false;
    if (this.platform === 'win32') return true;
    const checkArgs = this.resolveCheckArgs
      ? this.resolveCheckArgs()
      : this.platform === 'darwin'
        ? ['--check']
        : null;
    if (!checkArgs) return false;
    try {
      const { stdout } = await execFileAsync(bin, checkArgs, {
        env: this.env,
        timeout: 5000,
        maxBuffer: 1024,
      });
      return stdout.trim() === 'ready';
    } catch {
      return false;
    }
  }

  async readLockState(): Promise<'locked' | 'unlocked' | 'unavailable'> {
    const bin = this.getBinaryPath();
    if (!bin) return 'unavailable';
    try {
      const { stdout } = await execFileAsync(bin, ['--lock-state'], {
        timeout: 5000,
        maxBuffer: 1024,
      });
      const val = stdout.trim();
      return val === 'locked' || val === 'unlocked' ? val : 'unavailable';
    } catch {
      return 'unavailable';
    }
  }

  async lockScreen(isCurrent: () => boolean, signal: AbortSignal): Promise<void> {
    const bin = this.getBinaryPath();
    if (!bin) throw new Error('DESKTOP_LOCK_UNAVAILABLE');
    if (signal.aborted || !isCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
    let stdout = '';
    try {
      ({ stdout } = await execFileAsync(bin, ['--lock-screen'], {
        timeout: 7000,
        maxBuffer: 1024,
        signal,
      }));
    } catch (err) {
      stdout = String((err as { stdout?: unknown }).stdout ?? '');
    }
    if (stdout.trim() !== 'locked') {
      throw new Error('DESKTOP_LOCK_FAILED');
    }
  }

  async start(displayId: string, onFailure?: () => void): Promise<void> {
    this.stop();
    const generation = this.generation;
    await this.stopping;
    if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
    const bin = this.getBinaryPath();
    if (!bin) throw new Error('DESKTOP_INPUT_UNAVAILABLE');

    const display = await this.resolveDisplay(displayId);
    if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
    if (!display || display.id !== displayId || !Number.isFinite(display.x) || !Number.isFinite(display.y) ||
        !Number.isFinite(display.width) || display.width < 1 || !Number.isFinite(display.height) || display.height < 1) {
      throw new Error('DESKTOP_INPUT_UNAVAILABLE');
    }
    this.activeDisplay = display;
    const spawnArgs = this.resolveServeArgs ? this.resolveServeArgs(display) : this.serveArgs;
    if (!spawnArgs) {
      this.activeDisplay = null;
      throw new Error('DESKTOP_INPUT_UNAVAILABLE');
    }
    // Matches Desktop inputHost.ts: macos-input / windows-input take `[]` by default;
    // Linux helpers receive `--x11 <x> <y> <w> <h>` / `--gnome <connector>` / `[]` via `resolveServeArgs`.
    const child = spawn(bin, spawnArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.env,
      windowsHide: true,
    });
    this.child = child;
    const fail = () => {
      if (this.generation !== generation || this.child !== child) return;
      this.stop();
      onFailure?.();
    };
    child.stdin.on('error', fail);

    let buf = '';
    let seenReady = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (this.generation !== generation || this.child !== child) return;
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        // Consume the initial startup banner (`ready\n`) emitted by macos-input / windows-input
        // even if `inject()` already queued a write before the helper finished starting.
        if (!seenReady && line === 'ready') {
          seenReady = true;
          continue;
        }
        const ack = this.acknowledge;
        if (!ack) continue;
        this.acknowledge = null;
        if (line === 'ok') ack();
        else ack(new Error('DESKTOP_INPUT_UNAVAILABLE'));
      }
    });
    child.stderr.resume();
    child.on('error', fail);
    child.on('exit', fail);

    // Keep macos-input's 5s stdin-silence `releaseAll()` watchdog alive while a session is active.
    this.heartbeatTimer = setInterval(() => {
      if (this.generation !== generation || this.child !== child) return;
      if (this.queuedBytes > 0) return;
      void this.inject([]);
    }, INPUT_HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  inject(events: DesktopInput[]): Promise<boolean> {
    const child = this.child;
    const display = this.activeDisplay;
    if (!child || child.stdin.destroyed || !display) return Promise.resolve(false);

    const spanX = display.width - 1;
    const spanY = display.height - 1;
    const mapped: DesktopInput[] = [];
    for (const ev of events) {
      if (ev.kind === 'move' || ev.kind === 'button') {
        const clampedX = Math.max(0, Math.min(1, ev.x));
        const clampedY = Math.max(0, Math.min(1, ev.y));
        if (this.coordinateMode === 'normalized') {
          const pt = this.mapNormalizedPoint
            ? this.mapNormalizedPoint(display, clampedX, clampedY)
            : { x: clampedX, y: clampedY };
          if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
            return Promise.resolve(false);
          }
          mapped.push({
            ...ev,
            x: Math.max(0, Math.min(1, pt.x)),
            y: Math.max(0, Math.min(1, pt.y)),
          });
        } else {
          mapped.push({
            ...ev,
            x: Math.round(display.x + clampedX * spanX),
            y: Math.round(display.y + clampedY * spanY),
          });
        }
      } else {
        mapped.push(ev);
      }
    }

    const line = `${JSON.stringify(mapped)}\n`;
    const bytes = Buffer.byteLength(line);
    if (this.queuedBytes + bytes > MAX_INPUT_QUEUE_BYTES) {
      return Promise.resolve(false);
    }
    this.queuedBytes += bytes;
    const generation = this.generation;

    const run = async (): Promise<boolean> => {
      if (generation !== this.generation || this.child !== child) return false;
      const prev = this.writing;
      let releaseMutex!: () => void;
      this.writing = new Promise<void>((resolve) => {
        releaseMutex = resolve;
      });
      await prev;
      try {
        if (generation !== this.generation || this.child !== child || child.stdin.destroyed) {
          return false;
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => finish(new Error('DESKTOP_INPUT_TIMEOUT')),
            INPUT_ACK_TIMEOUT_MS,
          );
          timer.unref?.();
          const finish = (err?: Error) => {
            clearTimeout(timer);
            if (this.acknowledge === finish) this.acknowledge = null;
            if (err) reject(err);
            else resolve();
          };
          this.acknowledge = finish;
          child.stdin.write(line, (err) => {
            if (err) finish(err);
          });
        });
        return generation === this.generation;
      } finally {
        releaseMutex();
      }
    };

    return run()
      .catch(() => false)
      .finally(() => {
        if (generation === this.generation) {
          this.queuedBytes = Math.max(0, this.queuedBytes - bytes);
        }
      });
  }

  async release(): Promise<void> {
    this.stop();
    await this.stopping;
  }

  stop(): void {
    this.generation += 1;
    this.activeDisplay = null;
    this.queuedBytes = 0;
    this.writing = Promise.resolve();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const ack = this.acknowledge;
    this.acknowledge = null;
    ack?.(new Error('DESKTOP_LEASE_EXPIRED'));
    const child = this.child;
    this.child = null;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      this.stopping = new Promise<void>((resolve) => {
        const deadline = setTimeout(() => child.kill(), INPUT_RELEASE_TIMEOUT_MS);
        deadline.unref();
        child.once('close', () => {
          clearTimeout(deadline);
          resolve();
        });
        if (!child.stdin.destroyed) child.stdin.end('[{"kind":"release"}]\n');
      });
    }
  }
}
