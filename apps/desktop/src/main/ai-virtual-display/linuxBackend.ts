import { app } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AiVirtualDisplayInfo,
  AiVirtualDisplayRouteResult,
} from '@cindy/device-link';
import { isAiVirtualDisplayErrorCode } from '@cindy/device-link';
import {
  AiVirtualDisplayError,
  type AiVirtualDisplayBackend,
  type AiVirtualDisplayCreateOptions,
  type AiVirtualDisplayLaunchEnv,
  type AiVirtualDisplayProbe,
  type AiVirtualDisplayRouteWindowOptions,
} from './types';

const execFileAsync = promisify(execFile);

export const LINUX_DEPENDENCY_MISSING_REASON =
  'No Linux virtual display backend found. Install Xvfb and xauth (e.g. `sudo apt install xvfb xauth` or `xorg-server-xvfb xorg-xauth`) or run inside a Hyprland session with `hyprctl` and `python3`.';

export const LINUX_XVFB_XAUTH_MISSING_REASON =
  'Xvfb was found, but `xauth` is missing. Install `xauth` (e.g. `sudo apt install xauth` or `xorg-xauth`) so the AI virtual display can isolate access with a per-display Xauthority cookie.';

export interface LinuxHelperProcess {
  stdin: NodeJS.WritableStream & { end(): void; on(event: string, listener: (...args: unknown[]) => void): unknown };
  stdout: NodeJS.ReadableStream & {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    off(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  };
  stderr?: { resume(): void };
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface LinuxAiVirtualDisplayDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isPackaged?: boolean;
  appPath?: () => string;
  resourcesPath?: () => string;
  findExecutable?: (name: string) => Promise<string | null>;
  isReadable?: (filePath: string) => Promise<boolean>;
  exists?: (filePath: string) => Promise<boolean>;
  mkdtemp?: (prefix: string) => Promise<string>;
  rm?: (target: string) => Promise<void>;
  writeFile?: (target: string, data: string, mode: number) => Promise<void>;
  exec?: (file: string, args: string[], options?: { timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>;
  spawnProcess?: (file: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => LinuxHelperProcess;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  randomHex?: (bytes: number) => string;
  x11SocketDir?: string;
  x11LockDir?: string;
}

const XVFB_DISPLAY_MIN = 99;
const XVFB_DISPLAY_MAX = 199;
const XVFB_READY_ATTEMPTS = 40;
const XVFB_READY_INTERVAL_MS = 50;
const HELPER_REPLY_TIMEOUT_MS = 8_000;

async function defaultFindExecutable(name: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const standardDirs = ['/usr/bin', '/usr/local/bin', '/bin'];
  const pathDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const dirs = [...new Set([...standardDirs, ...pathDirs])];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      await fs.access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

/**
 * Linux AI virtual display backend:
 *  1. Hyprland headless output (`linux-hyprland-headless`) when running under Hyprland
 *     with `hyprctl` and `python3`: independent extended headless monitor + silent
 *     window routing via `movetoworkspacesilent` + remote-desktop visibility.
 *  2. Managed Xvfb (`linux-xvfb`) on headless servers / X11 / other Wayland desktops
 *     when `Xvfb` is installed: allocates an isolated display `:NN` with per-instance
 *     Xauthority cookie (`-nolisten tcp`), never touching the user's physical display.
 *  3. Fail-closed with `VIRTUAL_DISPLAY_DEPENDENCY_MISSING` when neither backend is ready.
 */
export class LinuxAiVirtualDisplayBackend implements AiVirtualDisplayBackend {
  readonly platform = 'linux' as const;

  private readonly deps: Required<LinuxAiVirtualDisplayDeps>;
  private activeMode: 'hyprland' | 'xvfb' | null = null;
  private child: LinuxHelperProcess | null = null;
  private activeDisplay: AiVirtualDisplayInfo | null = null;
  private authDir: string | null = null;
  private authFile: string | null = null;
  private closing = false;
  private requestQueue: Promise<unknown> = Promise.resolve();

  constructor(deps: LinuxAiVirtualDisplayDeps = {}) {
    const env = deps.env ?? process.env;
    this.deps = {
      platform: deps.platform ?? process.platform,
      env,
      isPackaged: deps.isPackaged ?? app?.isPackaged ?? false,
      appPath: deps.appPath ?? (() => app?.getAppPath?.() ?? process.cwd()),
      resourcesPath: deps.resourcesPath ?? (() => process.resourcesPath ?? ''),
      findExecutable: deps.findExecutable ?? ((name) => defaultFindExecutable(name, env)),
      isReadable:
        deps.isReadable ??
        (async (filePath) => {
          try {
            await fs.access(filePath, fsConstants.R_OK);
            return true;
          } catch {
            return false;
          }
        }),
      exists:
        deps.exists ??
        (async (filePath) => {
          try {
            await fs.access(filePath);
            return true;
          } catch {
            return false;
          }
        }),
      mkdtemp: deps.mkdtemp ?? ((prefix) => fs.mkdtemp(prefix)),
      rm: deps.rm ?? ((target) => fs.rm(target, { recursive: true, force: true })),
      writeFile: deps.writeFile ?? ((target, data, mode) => fs.writeFile(target, data, { mode })),
      exec:
        deps.exec ??
        (async (file, args, options) => {
          const res = await execFileAsync(file, args, options);
          return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
        }),
      spawnProcess:
        deps.spawnProcess ??
        ((file, args, options) =>
          spawn(file, args, { stdio: 'pipe', env: options?.env }) as ChildProcessWithoutNullStreams),
      now: deps.now ?? (() => Date.now()),
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      randomHex: deps.randomHex ?? ((bytes) => randomBytes(bytes).toString('hex')),
      x11SocketDir: deps.x11SocketDir ?? '/tmp/.X11-unix',
      x11LockDir: deps.x11LockDir ?? '/tmp',
    };
  }

  private hyprlandScriptPath(): string {
    return this.deps.isPackaged
      ? path.join(this.deps.resourcesPath(), 'tools', 'remote-desktop', 'linux-ai-virtual-display.py')
      : path.join(this.deps.appPath(), 'native', 'remote-desktop', 'linux-ai-virtual-display.py');
  }

  getActiveDisplay(): AiVirtualDisplayInfo | null {
    return this.activeDisplay
      ? { ...this.activeDisplay, geometry: { ...this.activeDisplay.geometry } }
      : null;
  }

  /** Returns XAUTHORITY path for the active Xvfb display, if one was created. */
  getActiveXauthorityPath(): string | null {
    return this.authFile;
  }

  /** Returns host-local X11 DISPLAY + XAUTHORITY for launching managed apps onto Xvfb. */
  getLaunchDisplayEnv(): AiVirtualDisplayLaunchEnv | null {
    if (this.activeMode !== 'xvfb') return null;
    const display = this.activeDisplay?.x11Display;
    const xauthority = this.authFile;
    if (!display || !xauthority) return null;
    return { DISPLAY: display, XAUTHORITY: xauthority };
  }

  private async detectBackend(): Promise<
    | { kind: 'hyprland'; python: string; script: string }
    | { kind: 'xvfb'; xvfb: string; xauth: string }
    | { kind: 'missing-xauth' }
    | null
  > {
    if (this.deps.platform !== 'linux') return null;

    if (this.deps.env.HYPRLAND_INSTANCE_SIGNATURE) {
      const [hyprctl, python] = await Promise.all([
        this.deps.findExecutable('hyprctl'),
        this.deps.findExecutable('python3'),
      ]);
      const script = this.hyprlandScriptPath();
      if (hyprctl && python && (await this.deps.isReadable(script))) {
        return { kind: 'hyprland', python, script };
      }
    }

    const xvfb = await this.deps.findExecutable('Xvfb');
    if (xvfb) {
      const xauth = await this.deps.findExecutable('xauth');
      if (!xauth) return { kind: 'missing-xauth' };
      return { kind: 'xvfb', xvfb, xauth };
    }

    return null;
  }

  async probe(): Promise<AiVirtualDisplayProbe> {
    if (this.deps.platform !== 'linux') {
      return {
        supported: false,
        platform: 'other',
        backend: 'unsupported',
        unsupportedCode: 'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
        unsupportedReason: 'Linux virtual display backend only runs on Linux.',
        capabilities: {
          create: false,
          routeWindow: false,
          routeBrowser: false,
          remoteDesktopView: false,
          nonFocusStealing: false,
        },
      };
    }

    const detected = await this.detectBackend();
    if (!detected || detected.kind === 'missing-xauth') {
      return {
        supported: false,
        platform: 'linux',
        backend: 'unsupported',
        unsupportedCode: 'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
        unsupportedReason:
          detected?.kind === 'missing-xauth'
            ? LINUX_XVFB_XAUTH_MISSING_REASON
            : LINUX_DEPENDENCY_MISSING_REASON,
        capabilities: {
          create: false,
          routeWindow: false,
          routeBrowser: false,
          remoteDesktopView: false,
          nonFocusStealing: false,
        },
      };
    }

    if (detected.kind === 'hyprland') {
      return {
        supported: true,
        platform: 'linux',
        backend: 'linux-hyprland-headless',
        capabilities: {
          create: true,
          routeWindow: true,
          routeBrowser: true,
          remoteDesktopView: true,
          nonFocusStealing: true,
        },
      };
    }

    return {
      supported: true,
      platform: 'linux',
      backend: 'linux-xvfb',
      capabilities: {
        create: true,
        routeWindow: false,
        routeBrowser: true,
        remoteDesktopView: false,
        nonFocusStealing: true,
      },
    };
  }

  async create(
    options: AiVirtualDisplayCreateOptions,
    onUnexpectedExit: () => void,
  ): Promise<AiVirtualDisplayInfo> {
    if (this.activeDisplay && this.child) {
      return this.getActiveDisplay()!;
    }
    const detected = await this.detectBackend();
    if (!detected || detected.kind === 'missing-xauth') {
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
        detected?.kind === 'missing-xauth'
          ? LINUX_XVFB_XAUTH_MISSING_REASON
          : LINUX_DEPENDENCY_MISSING_REASON,
      );
    }
    if (detected.kind === 'hyprland') {
      return this.createHyprland(detected.python, detected.script, options, onUnexpectedExit);
    }
    return this.createXvfb(detected.xvfb, detected.xauth, options, onUnexpectedExit);
  }

  private sendHyprlandCommand(
    child: LinuxHelperProcess,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const run = async () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        let buffer = '';
        const cleanup = () => {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          child.off('exit', onExit);
          child.off('error', onExit);
        };
        const onExit = () => {
          cleanup();
          reject(
            new AiVirtualDisplayError(
              'VIRTUAL_DISPLAY_UNAVAILABLE',
              'Linux Hyprland AI virtual display helper exited unexpectedly.',
            ),
          );
        };
        const onData = (chunk: Buffer | string) => {
          buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
          if (buffer.length > 32_768) {
            onExit();
            return;
          }
          const nl = buffer.indexOf('\n');
          if (nl === -1) return;
          const line = buffer.slice(0, nl).trim();
          cleanup();
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            resolve(parsed);
          } catch {
            reject(
              new AiVirtualDisplayError(
                'VIRTUAL_DISPLAY_UNAVAILABLE',
                'Invalid reply from Linux Hyprland AI virtual display helper.',
              ),
            );
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new AiVirtualDisplayError(
              'VIRTUAL_DISPLAY_UNAVAILABLE',
              'Timed out waiting for Linux Hyprland AI virtual display helper.',
            ),
          );
        }, HELPER_REPLY_TIMEOUT_MS);
        child.stdout.on('data', onData);
        child.once('exit', onExit);
        child.once('error', onExit);
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      });

    const next = this.requestQueue.catch(() => undefined).then(run);
    this.requestQueue = next;
    return next;
  }

  private async createHyprland(
    python: string,
    script: string,
    options: AiVirtualDisplayCreateOptions,
    onUnexpectedExit: () => void,
  ): Promise<AiVirtualDisplayInfo> {
    const child = this.deps.spawnProcess(python, ['-I', '-u', script], { env: this.deps.env });
    this.closing = false;
    this.child = child;
    this.activeMode = 'hyprland';
    child.stderr?.resume();

    const handleExit = () => {
      const wasActive = this.child === child;
      if (wasActive) {
        this.child = null;
        this.activeDisplay = null;
        this.activeMode = null;
      }
      if (!this.closing && wasActive) onUnexpectedExit();
    };
    child.on('error', handleExit);
    child.on('exit', handleExit);
    child.stdin.on('error', handleExit);

    try {
      const reply = await this.sendHyprlandCommand(child, {
        op: 'create',
        width: options.width,
        height: options.height,
      });
      if (reply.ok !== true || typeof reply.id !== 'string' || !reply.id.startsWith('hyprland:')) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          'Failed to create Hyprland headless display.',
        );
      }
      const info: AiVirtualDisplayInfo = {
        displayId: reply.id,
        label: options.label,
        backend: 'linux-hyprland-headless',
        geometry: {
          x: typeof reply.x === 'number' ? reply.x : 0,
          y: typeof reply.y === 'number' ? reply.y : 0,
          width: typeof reply.width === 'number' ? reply.width : options.width,
          height: typeof reply.height === 'number' ? reply.height : options.height,
          scaleFactor: typeof reply.scaleFactor === 'number' && reply.scaleFactor > 0 ? reply.scaleFactor : 1,
        },
        createdAt: this.deps.now(),
        remoteDesktopDisplayId: reply.id,
      };
      this.activeDisplay = info;
      return this.getActiveDisplay()!;
    } catch (error) {
      await this.destroy();
      throw error;
    }
  }

  private async allocateFreeX11DisplayNumber(): Promise<number> {
    for (let num = XVFB_DISPLAY_MIN; num <= XVFB_DISPLAY_MAX; num++) {
      const socketPath = path.join(this.deps.x11SocketDir, `X${num}`);
      const lockPath = path.join(this.deps.x11LockDir, `.X${num}-lock`);
      const [hasSocket, hasLock] = await Promise.all([
        this.deps.exists(socketPath),
        this.deps.exists(lockPath),
      ]);
      if (!hasSocket && !hasLock) return num;
    }
    throw new AiVirtualDisplayError(
      'VIRTUAL_DISPLAY_UNAVAILABLE',
      'No free X11 display numbers available in range :99-:199 for Xvfb.',
    );
  }

  private async createXvfb(
    xvfbBin: string,
    xauthBin: string,
    options: AiVirtualDisplayCreateOptions,
    onUnexpectedExit: () => void,
  ): Promise<AiVirtualDisplayInfo> {
    const displayNum = await this.allocateFreeX11DisplayNumber();
    const displayStr = `:${displayNum}`;
    const socketPath = path.join(this.deps.x11SocketDir, `X${displayNum}`);

    let authDir: string | null = null;
    let authFile: string | null = null;
    try {
      authDir = await this.deps.mkdtemp(path.join(os.tmpdir(), 'cindy-xvfb-'));
      authFile = path.join(authDir, 'Xauthority');
      await this.deps.writeFile(authFile, '', 0o600);
      const cookie = this.deps.randomHex(16);
      await this.deps.exec(xauthBin, ['-f', authFile, 'add', displayStr, '.', cookie], {
        timeout: 5_000,
        env: this.deps.env,
      });
    } catch {
      if (authDir) await this.deps.rm(authDir).catch(() => undefined);
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_UNAVAILABLE',
        `Failed to create Xauthority cookie for Xvfb display ${displayStr}. Refusing to start an unauthenticated X11 display.`,
      );
    }

    const args = [
      displayStr,
      '-screen',
      '0',
      `${options.width}x${options.height}x24`,
      '-nolisten',
      'tcp',
      '-noreset',
      '-auth',
      authFile,
    ];

    const child = this.deps.spawnProcess(xvfbBin, args, { env: this.deps.env });
    this.closing = false;
    this.child = child;
    this.activeMode = 'xvfb';
    this.authDir = authDir;
    this.authFile = authFile;
    child.stderr?.resume();

    let exitedEarly = false;
    const handleExit = () => {
      exitedEarly = true;
      const wasActive = this.child === child;
      const dirToClean = wasActive ? this.authDir : null;
      if (wasActive) {
        this.child = null;
        this.activeDisplay = null;
        this.activeMode = null;
        this.authDir = null;
        this.authFile = null;
      }
      if (dirToClean) void this.deps.rm(dirToClean).catch(() => undefined);
      if (!this.closing && wasActive) onUnexpectedExit();
    };
    child.on('error', handleExit);
    child.on('exit', handleExit);

    try {
      let ready = false;
      for (let i = 0; i < XVFB_READY_ATTEMPTS; i++) {
        if (exitedEarly || this.closing || this.child !== child) {
          throw new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_UNAVAILABLE',
            `Xvfb failed to start on ${displayStr}.`,
          );
        }
        if (await this.deps.exists(socketPath)) {
          ready = true;
          break;
        }
        await this.deps.sleep(XVFB_READY_INTERVAL_MS);
      }
      if (!ready) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          `Timed out waiting for Xvfb socket ${socketPath} to become ready.`,
        );
      }

      const info: AiVirtualDisplayInfo = {
        displayId: `xvfb:${displayStr}`,
        label: options.label,
        backend: 'linux-xvfb',
        geometry: {
          x: 0,
          y: 0,
          width: options.width,
          height: options.height,
          scaleFactor: 1,
        },
        createdAt: this.deps.now(),
        x11Display: displayStr,
      };
      this.activeDisplay = info;
      return this.getActiveDisplay()!;
    } catch (error) {
      await this.destroy();
      throw error;
    }
  }

  async routeWindow(options: AiVirtualDisplayRouteWindowOptions): Promise<AiVirtualDisplayRouteResult> {
    const active = this.activeDisplay;
    if (!active || !this.child) {
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_NOT_ACTIVE',
        'Start the AI virtual display before moving a window onto it.',
      );
    }
    if (this.activeMode === 'hyprland') {
      const reply = await this.sendHyprlandCommand(this.child, {
        op: 'move-window',
        ...(options.pid ? { pid: options.pid } : {}),
        ...(options.windowId ? { windowId: options.windowId } : {}),
        ...(options.title ? { title: options.title } : {}),
      });
      if (reply.ok !== true) {
        const code = isAiVirtualDisplayErrorCode(reply.error)
          ? reply.error
          : 'VIRTUAL_DISPLAY_ROUTE_FAILED';
        throw new AiVirtualDisplayError(
          code,
          code === 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND'
            ? 'Could not find a matching Hyprland window.'
            : 'Failed to move window silently onto the Hyprland AI virtual display.',
        );
      }
      return {
        moved: true,
        target: 'window',
        displayId: active.displayId,
        focusPreserved: true,
      };
    }

    // Xvfb runs an isolated X11 server; existing windows on another X server cannot be reparented live.
    throw new AiVirtualDisplayError(
      'VIRTUAL_DISPLAY_ROUTE_FAILED',
      `Xvfb runs an isolated X11 server (${active.x11Display}). Launch target apps or Browser Use with DISPLAY=${active.x11Display} instead of moving an already-open physical-screen window.`,
    );
  }

  async destroy(): Promise<void> {
    const child = this.child;
    const mode = this.activeMode;
    const authDir = this.authDir;
    this.closing = true;
    this.child = null;
    this.activeDisplay = null;
    this.activeMode = null;
    this.authDir = null;
    this.authFile = null;

    if (child) {
      await new Promise<void>((resolve) => {
        let doneFlag = false;
        const done = () => {
          if (doneFlag) return;
          doneFlag = true;
          clearTimeout(killTimer);
          clearTimeout(exitTimer);
          resolve();
        };
        child.once('exit', done);
        child.once('error', done);
        try {
          if (mode === 'hyprland') {
            child.stdin.end();
          } else {
            child.kill('SIGTERM');
          }
        } catch {
          done();
          return;
        }
        const killTimer = setTimeout(() => {
          try {
            child.kill(mode === 'hyprland' ? 'SIGTERM' : 'SIGKILL');
          } catch {
            done();
          }
        }, 1500);
        killTimer.unref();
        const exitTimer = setTimeout(done, 3000);
        exitTimer.unref();
      });
    }

    if (authDir) {
      await this.deps.rm(authDir).catch(() => undefined);
    }
  }
}
