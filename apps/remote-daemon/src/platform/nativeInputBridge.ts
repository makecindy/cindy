import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DesktopInput, RemoteDesktopDisplay } from '@cindy/device-link';
import { resolveBundledNativePath } from '../paths.js';

const execFileAsync = promisify(execFile);

const MAX_INPUT_QUEUE_BYTES = 32_768;
const INPUT_ACK_TIMEOUT_MS = 10_000;
const INPUT_HEARTBEAT_MS = 2_000;
const INPUT_RELEASE_TIMEOUT_MS = 1_500;

export interface NativeInputDisplayBounds {
  id: string;
  name: string;
  x?: number;
  y?: number;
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
  /** Optional extra CLI args when spawning the helper (e.g. `['--x11']` or `['--gnome']` on Linux). */
  serveArgs?: string[];
  /** Resolve the active display logical bounds for normalizing `[0..1]` coordinates to screen points. */
  resolveDisplay?: (displayId: string) => Promise<NativeInputDisplayBounds | RemoteDesktopDisplay | null>;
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
  private readonly explicitBinaryPath?: string;
  private readonly serveArgs: string[];
  private readonly resolveDisplay?: (
    displayId: string,
  ) => Promise<NativeInputDisplayBounds | RemoteDesktopDisplay | null>;
  private child: ChildProcessWithoutNullStreams | null = null;
  private activeDisplay: NativeInputDisplayBounds | null = null;
  private generation = 0;
  private queuedBytes = 0;
  private writing: Promise<void> = Promise.resolve();
  private stopping: Promise<void> = Promise.resolve();
  private acknowledge: ((err?: Error) => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: NativeInputBridgeOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.explicitBinaryPath = options.binaryPath;
    this.serveArgs = options.serveArgs ? [...options.serveArgs] : [];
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
    if (this.platform !== 'darwin') return true;
    try {
      const { stdout } = await execFileAsync(bin, ['--check'], {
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

  async start(displayId: string): Promise<void> {
    this.stop();
    const generation = this.generation;
    await this.stopping;
    if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
    const bin = this.getBinaryPath();
    if (!bin) throw new Error('DESKTOP_INPUT_UNAVAILABLE');

    const display = this.resolveDisplay ? await this.resolveDisplay(displayId) : {
      id: displayId,
      name: displayId,
      width: 1920,
      height: 1080,
    };

    if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
    if (!display) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
    this.activeDisplay = display;
    // Matches Desktop inputHost.ts: macos-input / windows-input take `[]` by default;
    // Linux helpers receive `--x11` / `--gnome` via `serveArgs`.
    const child = spawn(bin, this.serveArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    child.stdin.on('error', () => {
      if (this.child === child) this.stop();
    });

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
    child.on('error', () => {
      if (this.child === child) this.stop();
    });
    child.on('exit', () => {
      if (this.child === child) this.stop();
    });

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
    if (!child || child.stdin.destroyed) return Promise.resolve(false);

    const originX = this.activeDisplay?.x ?? 0;
    const originY = this.activeDisplay?.y ?? 0;
    const spanX = Math.max(0, (this.activeDisplay?.width ?? 1920) - 1);
    const spanY = Math.max(0, (this.activeDisplay?.height ?? 1080) - 1);
    const mapped = events.map((ev) => {
      if (ev.kind === 'move' || ev.kind === 'button') {
        return {
          ...ev,
          x: Math.round(originX + Math.max(0, Math.min(1, ev.x)) * spanX),
          y: Math.round(originY + Math.max(0, Math.min(1, ev.y)) * spanY),
        };
      }
      return ev;
    });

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
