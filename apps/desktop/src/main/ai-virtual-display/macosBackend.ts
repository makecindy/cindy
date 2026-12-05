import { app, screen } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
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
  type AiVirtualDisplayProbe,
  type AiVirtualDisplayRouteWindowOptions,
} from './types';
import { HelperRpcClient, type HelperRpcProcess } from './helperRpc';

const execFileAsync = promisify(execFile);

export type MacOsHelperProcess = HelperRpcProcess;

export interface MacOsAiVirtualDisplayDeps {
  platform?: NodeJS.Platform;
  isPackaged?: boolean;
  appPath?: () => string;
  resourcesPath?: () => string;
  userDataPath?: () => string;
  exec?: (file: string, args: string[], options?: { timeout?: number }) => Promise<{ stdout: string; stderr: string }>;
  spawnHelper?: (executable: string, args: string[]) => MacOsHelperProcess;
  getAllDisplays?: () => Array<{
    id: number;
    label?: string;
    bounds?: { x: number; y: number; width: number; height: number };
    size: { width: number; height: number };
    scaleFactor?: number;
  }>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  access?: (target: string) => Promise<void>;
  readFile?: (target: string) => Promise<Buffer>;
  mkdir?: (target: string) => Promise<void>;
  rename?: (from: string, to: string) => Promise<void>;
  arch?: string;
  pid?: number;
  helperReplyTimeoutMs?: number;
}

const HELPER_REPLY_TIMEOUT_MS = 8_000;
const ELECTRON_DISPLAY_SETTLE_ATTEMPTS = 40;
const ELECTRON_DISPLAY_SETTLE_INTERVAL_MS = 50;

export class MacOsAiVirtualDisplayBackend implements AiVirtualDisplayBackend {
  readonly platform = 'darwin' as const;

  private readonly deps: Required<MacOsAiVirtualDisplayDeps>;
  private binaryPromise: Promise<string> | undefined;
  private child: MacOsHelperProcess | null = null;
  private helperRpc: HelperRpcClient | null = null;
  private activeDisplay: AiVirtualDisplayInfo | null = null;
  private closing = false;

  constructor(deps: MacOsAiVirtualDisplayDeps = {}) {
    this.deps = {
      platform: deps.platform ?? process.platform,
      isPackaged: deps.isPackaged ?? app?.isPackaged ?? false,
      appPath: deps.appPath ?? (() => app?.getAppPath?.() ?? process.cwd()),
      resourcesPath: deps.resourcesPath ?? (() => process.resourcesPath ?? ''),
      userDataPath: deps.userDataPath ?? (() => app?.getPath?.('userData') ?? ''),
      exec: deps.exec ?? (async (file, args, options) => {
        const res = await execFileAsync(file, args, options);
        return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
      }),
      spawnHelper:
        deps.spawnHelper ??
        ((executable, args) =>
          spawn(executable, args, { stdio: 'pipe' }) as ChildProcessWithoutNullStreams),
      getAllDisplays: deps.getAllDisplays ?? (() => screen.getAllDisplays()),
      now: deps.now ?? (() => Date.now()),
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      access: deps.access ?? ((target) => fs.access(target)),
      readFile: deps.readFile ?? ((target) => fs.readFile(target)),
      mkdir: deps.mkdir ?? (async (target) => { await fs.mkdir(target, { recursive: true }); }),
      rename: deps.rename ?? ((from, to) => fs.rename(from, to)),
      arch: deps.arch ?? process.arch,
      pid: deps.pid ?? process.pid,
      helperReplyTimeoutMs: deps.helperReplyTimeoutMs ?? HELPER_REPLY_TIMEOUT_MS,
    };
  }

  getActiveDisplay(): AiVirtualDisplayInfo | null {
    return this.activeDisplay ? { ...this.activeDisplay, geometry: { ...this.activeDisplay.geometry } } : null;
  }

  private async resolveBinary(): Promise<string> {
    if (this.deps.platform !== 'darwin') {
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
        'macOS CoreGraphics virtual display backend is only available on macOS.',
      );
    }
    if (this.binaryPromise) return this.binaryPromise;

    this.binaryPromise = (async () => {
      if (this.deps.isPackaged) {
        const bundled = path.join(
          this.deps.resourcesPath(),
          'tools',
          'remote-desktop',
          'cindy-ai-virtual-display',
        );
        try {
          await this.deps.access(bundled);
        } catch {
          throw new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
            'Bundled macOS AI virtual display helper is not present in this build.',
          );
        }
        await this.probeBinary(bundled);
        return bundled;
      }

      const source = path.join(
        this.deps.appPath(),
        'native',
        'remote-desktop',
        'macos-ai-virtual-display.m',
      );
      let sourceBytes: Buffer;
      try {
        sourceBytes = await this.deps.readFile(source);
      } catch {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
          'macOS AI virtual display helper source is missing.',
        );
      }
      const digest = createHash('sha256')
        .update(sourceBytes)
        .update(this.deps.arch)
        .digest('hex');
      const directory = path.join(
        this.deps.userDataPath(),
        'remote-desktop',
        'native',
        'ai-virtual-display',
        digest,
      );
      const target = path.join(directory, 'cindy-ai-virtual-display');

      let exists = false;
      try {
        await this.deps.access(target);
        exists = true;
      } catch {
        exists = false;
      }

      if (!exists) {
        await this.deps.mkdir(directory);
        const temporary = `${target}.${this.deps.pid}.tmp`;
        try {
          await this.deps.exec(
            'clang',
            [
              '-fobjc-arc',
              '-framework',
              'Foundation',
              '-framework',
              'CoreGraphics',
              '-framework',
              'ApplicationServices',
              source,
              '-o',
              temporary,
            ],
            { timeout: 60_000 },
          );
          await this.deps.rename(temporary, target);
        } catch {
          throw new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_DEPENDENCY_MISSING',
            'Failed to compile macOS AI virtual display helper. Ensure Xcode Command Line Tools (clang) are installed.',
          );
        }
      }

      await this.probeBinary(target);
      return target;
    })().catch((err) => {
      this.binaryPromise = undefined;
      if (err instanceof AiVirtualDisplayError) throw err;
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_UNAVAILABLE',
        'CoreGraphics virtual display SPI is unavailable on this macOS version.',
      );
    });

    return this.binaryPromise;
  }

  private async probeBinary(executable: string): Promise<void> {
    try {
      const { stdout } = await this.deps.exec(executable, ['--probe'], { timeout: 5_000 });
      const parsed = JSON.parse(stdout.trim()) as { available?: unknown };
      if (parsed.available !== true) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          'CoreGraphics CGVirtualDisplay SPI is not available on this macOS version.',
        );
      }
    } catch (err) {
      if (err instanceof AiVirtualDisplayError) throw err;
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_UNAVAILABLE',
        'CoreGraphics CGVirtualDisplay SPI probe failed on this macOS host.',
      );
    }
  }

  async probe(): Promise<AiVirtualDisplayProbe> {
    try {
      await this.resolveBinary();
      return {
        supported: true,
        platform: 'darwin',
        backend: 'macos-cg-virtual-display',
        capabilities: {
          create: true,
          routeWindow: true,
          routeBrowser: true,
          remoteDesktopView: true,
          nonFocusStealing: true,
        },
      };
    } catch (err) {
      const code =
        err instanceof AiVirtualDisplayError ? err.errorCode : 'VIRTUAL_DISPLAY_UNAVAILABLE';
      const reason =
        err instanceof Error
          ? err.message
          : 'CoreGraphics virtual display SPI is unavailable on this Mac.';
      return {
        supported: false,
        platform: 'darwin',
        backend: 'macos-cg-virtual-display',
        unsupportedCode: code,
        unsupportedReason: reason,
        capabilities: {
          create: false,
          routeWindow: false,
          routeBrowser: false,
          remoteDesktopView: false,
          nonFocusStealing: false,
        },
      };
    }
  }

  async create(
    options: AiVirtualDisplayCreateOptions,
    onUnexpectedExit: () => void,
    assertAuthorized?: () => void,
  ): Promise<AiVirtualDisplayInfo> {
    assertAuthorized?.();
    if (this.activeDisplay && this.child && this.helperRpc) {
      return this.getActiveDisplay()!;
    }
    const executable = await this.resolveBinary();
    assertAuthorized?.();
    const child = this.deps.spawnHelper(executable, []);
    const rpc = new HelperRpcClient(
      child,
      'macOS AI virtual display helper',
      this.deps.helperReplyTimeoutMs,
    );
    this.closing = false;
    this.child = child;
    this.helperRpc = rpc;
    child.stderr?.resume();

    let exitedEarly = false;
    const handleExit = () => {
      exitedEarly = true;
      const wasActive = this.child === child;
      if (wasActive) {
        this.child = null;
        this.helperRpc = null;
        this.activeDisplay = null;
      }
      rpc.dispose();
      if (!this.closing && wasActive) {
        onUnexpectedExit();
      }
    };
    child.on('error', handleExit);
    child.on('exit', handleExit);
    child.stdin.on('error', handleExit);

    try {
      const reply = await rpc.send({
        op: 'create',
        width: options.width,
        height: options.height,
        label: options.label,
      });
      assertAuthorized?.();
      if (exitedEarly || this.closing || this.child !== child || this.helperRpc !== rpc) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          'macOS AI virtual display closed while initializing.',
        );
      }
      if (reply.ok !== true || typeof reply.id !== 'number' || !Number.isSafeInteger(reply.id) || reply.id <= 0) {
        const code = isAiVirtualDisplayErrorCode(reply.error)
          ? reply.error
          : 'VIRTUAL_DISPLAY_UNAVAILABLE';
        const reason = typeof reply.reason === 'string' ? reply.reason : '';
        const message =
          reason === 'SCREEN_LOCKED'
            ? 'macOS screen is locked; unlock the Mac before starting the AI virtual display.'
            : reason === 'SESSION_NOT_ON_CONSOLE' || reason === 'SESSION_LOGIN_INCOMPLETE' || reason === 'NO_GUI_SESSION'
              ? 'macOS GUI console session is not active; unlock or sign in on the console before starting the AI virtual display.'
              : reason === 'NO_ACTIVE_DISPLAY'
                ? 'No active macOS display is available (display may be asleep or locked).'
                : 'Failed to create macOS AI virtual display.';
        throw new AiVirtualDisplayError(code, message);
      }

      const displayNumericId = reply.id;
      let settled = this.findElectronDisplay(displayNumericId);
      for (let i = 0; !settled && i < ELECTRON_DISPLAY_SETTLE_ATTEMPTS; i++) {
        assertAuthorized?.();
        if (exitedEarly || this.closing || this.child !== child || this.helperRpc !== rpc) {
          throw new AiVirtualDisplayError(
            'VIRTUAL_DISPLAY_UNAVAILABLE',
            'macOS AI virtual display closed while initializing.',
          );
        }
        await this.deps.sleep(ELECTRON_DISPLAY_SETTLE_INTERVAL_MS);
        settled = this.findElectronDisplay(displayNumericId);
      }
      assertAuthorized?.();
      // Synchronous post-await liveness check: if the helper exited during the
      // final Electron settle wait, fail closed and never publish a dead display.
      if (exitedEarly || this.closing || this.child !== child || this.helperRpc !== rpc) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          'macOS AI virtual display exited before becoming active.',
        );
      }

      const geometry = {
        x: settled?.bounds?.x ?? (typeof reply.x === 'number' ? reply.x : 0),
        y: settled?.bounds?.y ?? (typeof reply.y === 'number' ? reply.y : 0),
        width: settled?.size.width ?? (typeof reply.width === 'number' ? reply.width : options.width),
        height: settled?.size.height ?? (typeof reply.height === 'number' ? reply.height : options.height),
        scaleFactor:
          settled?.scaleFactor ?? (typeof reply.scaleFactor === 'number' && reply.scaleFactor > 0 ? reply.scaleFactor : 1),
      };

      const idStr = String(displayNumericId);
      const info: AiVirtualDisplayInfo = {
        displayId: idStr,
        label: settled?.label || options.label,
        backend: 'macos-cg-virtual-display',
        geometry,
        createdAt: this.deps.now(),
        remoteDesktopDisplayId: idStr,
      };
      assertAuthorized?.();
      if (exitedEarly || this.closing || this.child !== child || this.helperRpc !== rpc) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_UNAVAILABLE',
          'macOS AI virtual display exited before becoming active.',
        );
      }
      this.activeDisplay = info;
      return this.getActiveDisplay()!;
    } catch (error) {
      await this.destroy();
      throw error;
    }
  }

  private findElectronDisplay(displayId: number) {
    try {
      return this.deps.getAllDisplays().find((d) => d.id === displayId);
    } catch {
      return undefined;
    }
  }

  async routeWindow(options: AiVirtualDisplayRouteWindowOptions): Promise<AiVirtualDisplayRouteResult> {
    const rpc = this.helperRpc;
    const active = this.activeDisplay;
    if (!rpc || !this.child || !active) {
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_NOT_ACTIVE',
        'Start the AI virtual display before moving a window onto it.',
      );
    }
    if (!options.pid) {
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_INVALID_PARAMS',
        'Moving a window on macOS requires a target process pid.',
      );
    }
    let parsedWindowId: number | undefined;
    if (options.windowId !== undefined) {
      const match = /^(?:cg:)?([1-9]\d{0,9})$/.exec(options.windowId.trim());
      const numeric = match ? Number(match[1]) : Number.NaN;
      if (!Number.isSafeInteger(numeric) || numeric <= 0 || numeric > 0xffff_ffff) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_INVALID_PARAMS',
          'macOS windowId must be a positive numeric CGWindowID (for example "12345" or "cg:12345").',
        );
      }
      parsedWindowId = numeric;
    }
    const reply = await rpc.send({
      op: 'move-window',
      pid: options.pid,
      ...(parsedWindowId !== undefined ? { windowId: parsedWindowId } : {}),
      ...(options.title ? { title: options.title } : {}),
    });
    if (reply.ok !== true) {
      const code = isAiVirtualDisplayErrorCode(reply.error)
        ? reply.error
        : 'VIRTUAL_DISPLAY_ROUTE_FAILED';
      const reason = typeof reply.reason === 'string' ? reply.reason : '';
      const message =
        code === 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED'
          ? 'Accessibility permission is required on macOS to move windows onto the AI virtual display.'
          : code === 'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND'
            ? 'Could not find a matching window for the specified target.'
            : reason === 'SCREEN_LOCKED'
              ? 'macOS screen is locked; unlock the Mac before routing windows onto the AI virtual display.'
              : reason === 'SESSION_NOT_ON_CONSOLE' || reason === 'SESSION_LOGIN_INCOMPLETE' || reason === 'NO_GUI_SESSION'
                ? 'macOS GUI console session is not active.'
                : reason === 'NO_ACTIVE_DISPLAY' || reason === 'DISPLAY_INACTIVE'
                  ? 'macOS AI virtual display is not active (display may be asleep or locked).'
                  : 'Failed to move window onto the AI virtual display.';
      throw new AiVirtualDisplayError(code, message);
    }
    return {
      moved: true,
      target: 'window',
      displayId: active.displayId,
      focusPreserved: reply.focusPreserved !== false,
    };
  }

  async destroy(): Promise<void> {
    const child = this.child;
    const rpc = this.helperRpc;
    this.closing = true;
    this.child = null;
    this.helperRpc = null;
    this.activeDisplay = null;
    rpc?.dispose();
    if (!child) return;

    await new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        clearTimeout(exitTimer);
        resolve();
      };
      child.once('exit', done);
      child.once('error', done);
      try {
        child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          done();
        }
      }, 1500);
      killTimer.unref();
      const exitTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore already-exited helper.
        }
        done();
      }, 3000);
      exitTimer.unref();
    });
  }
}
