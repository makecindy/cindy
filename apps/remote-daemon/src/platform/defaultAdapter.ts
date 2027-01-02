import { dropCoordinates, resolveDropFolder } from '../../../desktop/src/main/remote-desktop/desktopDropTargetCore.js';
import {
  MacDisplayModesManager,
  waitForMacDisplaySize,
} from '../../../desktop/src/main/remote-desktop/macDisplayModesCore.js';
import {
  createMacViewerDisplayCore,
  probeMacViewerDisplayBinary,
} from '../../../desktop/src/main/remote-desktop/macViewerDisplayCore.js';
import { resolveExplorerView } from '../../../desktop/src/main/remote-desktop/windowsExplorerFiles.js';
import {
  WindowsDisplayModesManager,
  waitForWindowsDisplayRect,
} from '../../../desktop/src/main/remote-desktop/windowsDisplayModesCore.js';
import { createWindowsClipboard } from './windowsClipboard.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { REMOTE_DESKTOP_MAX_FRAME_BYTES } from '@cindy/device-link';
import { desktopVideoProfile } from '../../../desktop/src/shared/remoteDesktopQuality.js';
import type {
  DesktopIceServer,
  DesktopInput,
  RemoteDesktopCursor,
  RemoteDesktopCursorFrame,
  RemoteDesktopLease,
  RemoteDesktopVideoSettings,
} from '@cindy/device-link';
import {
  resolveDefaultNativeMediaBinary,
  type NativeVideoSource,
} from '../media/nativeMediaClient.js';
import { resolveBundledNativePath } from '../paths.js';
import type {
  ExternalVideoSink,
  PlatformDesktopAdapter,
  ResolveVideoSourceContext,
} from '../remoteDesktopService.js';
import { KdePortalAccess } from './linuxKde.js';
import {
  buildLinuxCaptureSpawnSpec,
  buildLinuxInputCheckArgs,
  buildLinuxInputServeArgs,
  computeHyprlandInputPoint,
  detectLinuxSessionKind,
  LinuxCaptureSession,
  probeLinuxDisplays,
  resolveLinuxCaptureBinary,
  resolveLinuxGnomeCaptureBinary,
  type LinuxNativeDisplay,
} from './linuxPlatform.js';
import { createWindowsDiagnosticLog } from './windowsDiagnostics.js';
import { WindowsHostMute } from './windowsMute.js';
import { createWindowsMuteLog } from './windowsMuteDiagnostics.js';
import { WindowsSessionPrivacy, windowsPrivacyStartEnabled } from './windowsPrivacy.js';
import { NativeInputBridge, type NativeInputDisplayBounds } from './nativeInputBridge.js';
import {
  buildWindowsVideoSource,
  probeWindowsDisplays,
  readWindowsSnapshot,
  type WindowsNativeDisplay,
} from './windowsPlatform.js';

const execFileAsync = promisify(execFile);
const WINDOWS_LOCK_STATE_TIMEOUT_MS = 1000;
const WINDOWS_SERVICE_STATUS_TIMEOUT_MS = 1500;

export function resolveMacOsH264CaptureBinary(): string | null {
  if (process.platform !== 'darwin') return null;
  const envPath = process.env.CINDY_MACOS_H264_CAPTURE_BIN?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  const bundledPath = resolveBundledNativePath('cindy-macos-h264-capture');
  if (bundledPath) return fs.existsSync(bundledPath) ? bundledPath : null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../dist/native/cindy-macos-h264-capture'),
    path.resolve(here, '../native/cindy-macos-h264-capture'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveMacViewerDisplayBinary(): string | null {
  if (process.platform !== 'darwin') return null;
  const envPath = process.env.CINDY_MACOS_VIEWER_DISPLAY_BIN?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  const bundledPath = resolveBundledNativePath('cindy-viewer-display');
  if (bundledPath) return fs.existsSync(bundledPath) ? bundledPath : null;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../dist/native/cindy-viewer-display'),
    path.resolve(here, '../native/cindy-viewer-display'),
    path.resolve(here, '../tools/remote-desktop/cindy-viewer-display'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function probeNativeMediaSystemAudio(mediaBinaryPath: string | null): Promise<boolean> {
  if (!mediaBinaryPath || !fs.existsSync(mediaBinaryPath)) return false;
  try {
    const { stdout } = await execFileAsync(mediaBinaryPath, ['--version'], {
      timeout: 3000,
      maxBuffer: 16 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout) as { features?: unknown };
    return Array.isArray(parsed?.features) && parsed.features.includes('systemAudio');
  } catch {
    return false;
  }
}

async function probeWindowsMediaSystemAudio(mediaBinaryPath: string | null): Promise<boolean> {
  if (!mediaBinaryPath || !fs.existsSync(mediaBinaryPath)) return false;
  try {
    const { stdout } = await execFileAsync(mediaBinaryPath, ['--check-audio'], {
      timeout: 3000,
      maxBuffer: 4096,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout) as { available?: unknown };
    return parsed?.available === true;
  } catch {
    return false;
  }
}

async function probeMacCaptureSystemAudio(captureBinaryPath: string | null): Promise<boolean> {
  if (!captureBinaryPath || !fs.existsSync(captureBinaryPath)) return false;
  try {
    await execFileAsync(captureBinaryPath, ['--supports-audio'], {
      timeout: 3000,
      maxBuffer: 1024,
    });
    return true;
  } catch {
    return false;
  }
}

export function resolveNativePlatformCaptureBinary(
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform === 'darwin') return resolveMacOsH264CaptureBinary();
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (platform === 'win32') {
    const envPath = process.env.CINDY_WINDOWS_HOST_BIN?.trim();
    if (envPath && fs.existsSync(envPath)) return envPath;
    const bundledPath = resolveBundledNativePath('cindy-windows-desktop-host.exe');
    if (bundledPath && fs.existsSync(bundledPath)) return bundledPath;
    for (const candidate of [
      path.resolve(here, '../../dist/native/cindy-windows-desktop-host.exe'),
      path.resolve(here, '../native/cindy-windows-desktop-host.exe'),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    const mediaBin = resolveDefaultNativeMediaBinary();
    return mediaBin && fs.existsSync(mediaBin) ? mediaBin : null;
  }
  if (platform === 'linux') {
    if (['gnome-wayland', 'kde-wayland'].includes(detectLinuxSessionKind())) {
      return resolveLinuxGnomeCaptureBinary() ?? resolveLinuxCaptureBinary();
    }
    return resolveLinuxCaptureBinary();
  }
  return null;
}

export class StaticFrameCache {
  private lastJpeg = '';
  private lastCursor: RemoteDesktopCursor | null = null;

  reset(): void {
    this.lastJpeg = '';
    this.lastCursor = null;
  }

  resolve(raw: {
    same?: boolean;
    jpeg?: string;
    cursor?: RemoteDesktopCursor | null;
  }): RemoteDesktopCursorFrame | null {
    const cursor =
      raw.same === true && raw.cursor === undefined
        ? this.lastCursor
        : (raw.cursor ?? null);
    if (raw.same === true) {
      if (!this.lastJpeg) return null;
      this.lastCursor = cursor;
      return { jpeg: this.lastJpeg, cursor };
    }
    if (typeof raw.jpeg !== 'string' || raw.jpeg.length === 0) return null;
    this.lastJpeg = raw.jpeg;
    this.lastCursor = cursor;
    return { jpeg: raw.jpeg, cursor };
  }
}

async function probeMacDisplays(executable: string | null): Promise<NativeInputDisplayBounds[]> {
  if (!executable) return [];
  try {
    const { stdout } = await execFileAsync(executable, ['--list-displays'], {
      timeout: 4000,
      maxBuffer: 64 * 1024,
    });
    const displays = JSON.parse(stdout) as NativeInputDisplayBounds[];
    return displays.filter((display) => (
      typeof display?.id === 'string' && /^\d+$/.test(display.id) &&
      typeof display.name === 'string' &&
      Number.isFinite(display.x) && Number.isFinite(display.y) &&
      Number.isFinite(display.width) && display.width > 0 &&
      Number.isFinite(display.height) && display.height > 0
    ));
  } catch {
    return [];
  }
}

async function readMacSnapshot(executable: string | null, displayId: string, signal?: AbortSignal): Promise<string | null> {
  if (!executable || !/^[1-9][0-9]{0,9}$/.test(displayId) || Number(displayId) > 0xffff_ffff) return null;
  try {
    const { stdout: jpeg } = await execFileAsync(executable, ['--snapshot', displayId], {
      signal,
      encoding: 'buffer',
      timeout: 4000,
      maxBuffer: REMOTE_DESKTOP_MAX_FRAME_BYTES,
    });
    const end = jpeg.length - 2;
    if (end < 2 || jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(end) !== 0xffd9) return null;
    return jpeg.toString('base64');
  } catch {
    return null;
  }
}

function createMacDisplayAwakeGuard(resolveBinary: () => string | null) {
  let child: ChildProcess | null = null;
  return {
    set(awake: boolean): void {
      if (awake) {
        if (child && child.exitCode === null && child.signalCode === null) return;
        const binary = resolveBinary();
        if (!binary) return;
        let proc: ChildProcess;
        try {
          proc = spawn(binary, ['--keep-awake'], {
            stdio: ['pipe', 'ignore', 'ignore'],
          });
        } catch {
          return;
        }
        child = proc;
        proc.stdin?.on('error', () => {});
        const clear = () => {
          if (child === proc) child = null;
        };
        proc.on('error', clear);
        proc.on('exit', clear);
        return;
      }
      const proc = child;
      child = null;
      if (!proc) return;
      try {
        proc.stdin?.end();
      } catch {
      }
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill('SIGTERM');
        } catch {
        }
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill('SIGKILL');
            } catch {
            }
          }
        }, 2000);
        killTimer.unref?.();
        const clearKillTimer = () => clearTimeout(killTimer);
        proc.once('exit', clearKillTimer);
        proc.once('error', clearKillTimer);
      }
    },
  };
}

export function buildMacOsH264CaptureArgs(
  displayId: string,
  settings?: RemoteDesktopVideoSettings,
  context?: ResolveVideoSourceContext,
): string[] {
  const fps = settings?.fps === 60 ? 60 : 30;
  const bitrate =
    settings?.quality === 'saver'
      ? 1_800_000
      : settings?.quality === 'hd'
        ? 8_000_000
        : 4_000_000;
  const maxEdge = settings?.quality === 'saver' ? 1600 : desktopVideoProfile(settings).captureMaxEdge;
  const args = [displayId, String(fps), String(bitrate), String(maxEdge)];
  if (context?.cursorOverlay) {
    args.push('--cursor-overlay');
  }
  if (settings?.audio === true && context?.systemAudio === true) {
    args.push('--audio');
  }
  if (typeof context?.postUnlockDelayMs === 'number' && context.postUnlockDelayMs > 0) {
    args.push('--post-unlock-delay-ms', String(Math.round(context.postUnlockDelayMs)));
  }
  return args;
}

export interface DefaultPlatformAdapterOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  synthetic?: boolean;
  iceServers?: DesktopIceServer[];
  onInput?: (events: DesktopInput[]) => void;
  inputBinaryPath?: string;
  logsDir?: string;
  stateDir?: string;
  mediaBinaryPath?: string;
  macCaptureBinaryPath?: string;
  macViewerDisplayBinaryPath?: string;
  linuxCaptureBinaryPath?: string;
  linuxGnomeCaptureBinaryPath?: string;
  windowsHostBinaryPath?: string;
  windowsDesktopInstallDir?: string;
  readLockState?: () => Promise<'locked' | 'unlocked' | 'unavailable'>;
  lockScreenServiceReady?: () => Promise<boolean>;
  probeDisplaysOverride?: () => Promise<
    Array<NativeInputDisplayBounds | WindowsNativeDisplay | LinuxNativeDisplay>
  >;
}

export function createDefaultPlatformAdapter(
  options: DefaultPlatformAdapterOptions = {},
): PlatformDesktopAdapter {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (options.synthetic) {
    return {
      platform,
      async listDisplays() {
        return [{ id: 'synthetic-1', name: 'Synthetic Display', width: 640, height: 360 }];
      },
      async canControl() {
        return true;
      },
      injectInput(events) {
        options.onInput?.(events);
      },
      async resolveVideoSource(_lease, settings) {
        return {
          kind: 'synthetic',
          width: 640,
          height: 360,
          fps: settings?.fps === 60 ? 30 : (settings?.fps ?? 15),
        };
      },
      async loadIceServers() {
        return options.iceServers ?? [];
      },
    };
  }

  const mediaBinaryPath = options.mediaBinaryPath ?? resolveDefaultNativeMediaBinary();
  const resolveMacCapture = () => options.macCaptureBinaryPath ?? resolveMacOsH264CaptureBinary();
  const macDisplayAwake = platform === 'darwin' ? createMacDisplayAwakeGuard(resolveMacCapture) : null;
  const kde = platform === 'linux' && detectLinuxSessionKind(env) === 'kde-wayland' ? new KdePortalAccess(env) : null;
  let lastLinuxDisplays: LinuxNativeDisplay[] = [];
  let lastWindowsDisplays: WindowsNativeDisplay[] = [];

  const resolveDisplays = async (): Promise<
    Array<NativeInputDisplayBounds | WindowsNativeDisplay | LinuxNativeDisplay>
  > => {
    if (options.probeDisplaysOverride) {
      const list = await options.probeDisplaysOverride();
      if (platform === 'linux') lastLinuxDisplays = list as LinuxNativeDisplay[];
      if (platform === 'win32') lastWindowsDisplays = list as WindowsNativeDisplay[];
      return list;
    }
    if (platform === 'darwin') return probeMacDisplays(resolveMacCapture());
    if (platform === 'win32') {
      lastWindowsDisplays = await probeWindowsDisplays(mediaBinaryPath);
      return lastWindowsDisplays;
    }
    if (platform === 'linux') {
      lastLinuxDisplays = await probeLinuxDisplays(env, options.stateDir && path.join(options.stateDir, 'kde-approval'));
      return lastLinuxDisplays;
    }
    return [];
  };

  const linuxCaptureSessions = new Map<string, LinuxCaptureSession>();
  const getOrCreateLinuxCaptureSession = (key: string): LinuxCaptureSession => {
    let session = linuxCaptureSessions.get(key);
    if (!session) {
      session = new LinuxCaptureSession({
        env,
        captureBinaryPath: options.linuxCaptureBinaryPath,
        gnomeCaptureBinaryPath: options.linuxGnomeCaptureBinaryPath,
      });
      linuxCaptureSessions.set(key, session);
    }
    return session;
  };
  const linuxInputs = new Map<string, NativeInputBridge>();
  const linuxLeaseDisplays = new Map<string, string>();
  const createNativeInput = () =>
    new NativeInputBridge({
      platform,
      env,
      binaryPath: options.inputBinaryPath,
      reportEditableFailure: platform === 'win32' && options.logsDir
        ? createWindowsDiagnosticLog(options.logsDir, 'editableClick')
        : undefined,
      coordinateMode: platform === 'linux' ? 'normalized' : 'screen-points',
      ...(platform === 'linux'
        ? {
            resolveCheckArgs: () => buildLinuxInputCheckArgs(detectLinuxSessionKind(env)),
            resolveServeArgs: (display) => {
              const linuxDisplay = display as LinuxNativeDisplay;
              return linuxDisplay.sessionKind ? buildLinuxInputServeArgs(linuxDisplay) : null;
            },
            mapNormalizedPoint: (display, x, y) => {
              const linuxDisplay = display as LinuxNativeDisplay;
              if (linuxDisplay.sessionKind === 'hyprland') {
                return computeHyprlandInputPoint(lastLinuxDisplays, display.id, x, y);
              }
              return { x, y };
            },
          }
        : {}),
      resolveDisplay: async (displayId) => {
        const displays = await resolveDisplays();
        return displays.find((display) => display.id === displayId) ?? null;
      },
    });
  const nativeInput = createNativeInput();
  let lastLinuxInputDisplayId: string | null = null;
  const resolveWindowsHostBinary = (): string | null => {
    if (platform !== 'win32') return null;
    if (options.windowsHostBinaryPath && fs.existsSync(options.windowsHostBinaryPath)) {
      return options.windowsHostBinaryPath;
    }
    const envPath = (env.CINDY_WINDOWS_HOST_BIN ?? process.env.CINDY_WINDOWS_HOST_BIN)?.trim();
    if (envPath && fs.existsSync(envPath)) return envPath;
    if (options.windowsDesktopInstallDir) {
      const desktopPath = path.join(
        options.windowsDesktopInstallDir,
        'resources',
        'tools',
        'remote-desktop',
        'cindy-windows-desktop-host.exe',
      );
      if (fs.existsSync(desktopPath)) return desktopPath;
    }
    const bundledPath = resolveBundledNativePath('cindy-windows-desktop-host.exe');
    if (bundledPath && fs.existsSync(bundledPath)) return bundledPath;
    const here = path.dirname(fileURLToPath(import.meta.url));
    for (const candidate of [
      path.resolve(here, '../../dist/native/cindy-windows-desktop-host.exe'),
      path.resolve(here, '../native/cindy-windows-desktop-host.exe'),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  };
  const readWindowsLockState = async (): Promise<'locked' | 'unlocked' | 'unavailable'> => {
    if (options.readLockState) return options.readLockState();
    if (platform !== 'win32') return 'unavailable';
    return nativeInput.readLockState(WINDOWS_LOCK_STATE_TIMEOUT_MS);
  };
  const lockScreenServiceReady = async (): Promise<boolean> => {
    if (options.lockScreenServiceReady) return options.lockScreenServiceReady();
    if (platform !== 'win32') return false;
    const binary = resolveWindowsHostBinary();
    if (!binary) return false;
    try {
      const { stdout } = await execFileAsync(binary, ['--status'], {
        timeout: WINDOWS_SERVICE_STATUS_TIMEOUT_MS,
        maxBuffer: 1024,
        windowsHide: true,
      });
      return stdout.trim().split(/\s+/)[0] === 'ready';
    } catch {
      return false;
    }
  };
  const windowsCaptureBlocked = async (): Promise<boolean> => {
    if (platform !== 'win32') return false;
    if ((await readWindowsLockState()) !== 'locked') return false;
    return !(await lockScreenServiceReady());
  };

  const clipboardBinary = platform === 'win32' && !options.onInput ? nativeInput.getBinaryPath() : null;
  const listPublicDisplays = async () =>
    (await resolveDisplays()).map(({ id, name, width, height }) => ({
      id,
      name,
      width,
      height,
    }));
  const macModes =
    platform === 'darwin' && !options.onInput
      ? new MacDisplayModesManager(() => nativeInput.getBinaryPath())
      : null;
  const resolveMacViewerDisplay = () =>
    options.macViewerDisplayBinaryPath ?? resolveMacViewerDisplayBinary();
  let verifiedMacViewerDisplay: Promise<string | null> | undefined;
  const resolveVerifiedMacViewerDisplay = (): Promise<string | null> => {
    if (verifiedMacViewerDisplay) return verifiedMacViewerDisplay;
    verifiedMacViewerDisplay = (async () => {
      const binary = resolveMacViewerDisplay();
      if (!binary || !fs.existsSync(binary)) return null;
      return (await probeMacViewerDisplayBinary(binary)) ? binary : null;
    })().then((result) => {
      if (!result) verifiedMacViewerDisplay = undefined;
      return result;
    });
    return verifiedMacViewerDisplay;
  };
  let verifiedStaticSystemAudio: Promise<boolean> | undefined;
  const resolveStaticSystemAudio = (): Promise<boolean> => {
    if (verifiedStaticSystemAudio) return verifiedStaticSystemAudio;
    verifiedStaticSystemAudio = (async () => {
      if (platform !== 'darwin' && platform !== 'win32') return false;
      const mediaReady = await probeNativeMediaSystemAudio(mediaBinaryPath);
      if (!mediaReady) return false;
      if (platform === 'darwin') {
        return probeMacCaptureSystemAudio(resolveMacCapture());
      }
      return true;
    })().then((available) => {
      if (!available) verifiedStaticSystemAudio = undefined;
      return available;
    });
    return verifiedStaticSystemAudio;
  };
  const resolveSystemAudioAvailable = async (): Promise<boolean> => {
    if (!(await resolveStaticSystemAudio())) return false;
    if (platform === 'win32') {
      return probeWindowsMediaSystemAudio(mediaBinaryPath);
    }
    return true;
  };
  const windowsModes =
    platform === 'win32' && !options.onInput
      ? new WindowsDisplayModesManager(() => nativeInput.getBinaryPath())
      : null;
  const findWindowsDisplay = async (displayId: string): Promise<WindowsNativeDisplay | null> => {
    const displays = (await resolveDisplays()) as WindowsNativeDisplay[];
    return displays.find((item) => item.id === displayId) ?? null;
  };
  return {
    platform,
    ...(macDisplayAwake
      ? {
          setDisplayAwake: (awake: boolean) => macDisplayAwake.set(awake),
        }
      : {}),
    ...(platform === 'darwin' || platform === 'win32'
      ? {
          systemAudioAvailable: () => resolveSystemAudioAvailable(),
        }
      : {}),
    ...(macModes
      ? {
          displayModesAvailable: () => macModes.available(),
          displayModes: (displayId: string) => macModes.read(displayId),
          displayPresent: async (displayId: string) =>
            (await resolveDisplays()).some((item) => item.id === displayId),
          setDisplayMode: async (displayId, modeId, beforeChange, expected) => {
            await macModes.set(displayId, modeId, beforeChange);
            if (expected) {
              await waitForMacDisplaySize(listPublicDisplays, displayId, expected, beforeChange, {
                requirePresent: true,
              });
            }
          },
          restoreDisplayMode: async (displayId, modeId, beforeChange, expected) => {
            await macModes.set(displayId, modeId, beforeChange, { restoringOriginal: true });
            await waitForMacDisplaySize(listPublicDisplays, displayId, expected, beforeChange);
          },
          viewerDisplayAvailable: async () => Boolean(await resolveVerifiedMacViewerDisplay()),
          createViewerDisplay: async (sourceDisplayId, isCurrent, onFailure) => {
            const executable = await resolveVerifiedMacViewerDisplay();
            if (!executable) throw new Error('DESKTOP_VIEWER_DISPLAY_UNAVAILABLE');
            return createMacViewerDisplayCore({
              executable,
              sourceDisplayId,
              listDisplays: listPublicDisplays,
              isCurrent,
              onFailure,
            });
          },
        }
      : {}),
    ...(windowsModes
      ? {
          displayModesAvailable: () => windowsModes.available(),
          displayModes: async (displayId: string) =>
            windowsModes.read(displayId, await findWindowsDisplay(displayId)),
          displayPresent: async (displayId: string) => {
            const present = (await findWindowsDisplay(displayId)) !== null;
            if (!present) windowsModes.clearSaved(displayId);
            return present;
          },
          setDisplayMode: async (displayId, modeId, beforeChange, expected) => {
            await windowsModes.set(
              displayId,
              await findWindowsDisplay(displayId),
              modeId,
              beforeChange,
              { temporary: Boolean(expected) },
            );
            if (expected) {
              await waitForWindowsDisplayRect(
                () => findWindowsDisplay(displayId),
                expected,
                beforeChange,
                { requirePresent: true },
              );
            }
          },
          restoreDisplayMode: async (displayId, modeId, beforeChange, expected) => {
            await windowsModes.set(
              displayId,
              await findWindowsDisplay(displayId),
              modeId,
              beforeChange,
              { restoringOriginal: true },
            );
            await waitForWindowsDisplayRect(
              () => findWindowsDisplay(displayId),
              expected,
              beforeChange,
            );
            windowsModes.clearSaved(displayId);
          },
        }
      : {}),
    ...(platform === 'win32'
      ? {
          hostMute: new WindowsHostMute(
            () => nativeInput.getBinaryPath(),
            undefined,
            options.logsDir ? createWindowsMuteLog(options.logsDir) : undefined,
          ),
        }
      : {}),
    ...(platform === 'win32' && !options.onInput && windowsPrivacyStartEnabled(env)
      ? { privacy: new WindowsSessionPrivacy(() => nativeInput.getBinaryPath()) }
      : {}),
    ...(clipboardBinary ? {
      clipboard: createWindowsClipboard(
        clipboardBinary, events => nativeInput.inject(events), undefined, undefined, undefined,
        options.logsDir ? createWindowsDiagnosticLog(options.logsDir, 'clipboard') : undefined,
      ),
    } : {}),
    ...(platform === 'win32'
      ? {
          readLockState: readWindowsLockState,
          lockScreenServiceReady,
        }
      : {}),
    canCapture: async () => {
      if (platform === 'darwin') {
        const binary = resolveMacCapture();
        if (!binary) return false;
        return execFileAsync(binary, ['--check'], { timeout: 5000 }).then(() => true, () => false);
      }
      if (platform === 'win32') {
        if (!mediaBinaryPath || !fs.existsSync(mediaBinaryPath)) return false;
        if ((await resolveDisplays()).length === 0) return false;
        return !(await windowsCaptureBlocked());
      }
      if (platform === 'linux') {
        const displays = (await resolveDisplays()) as LinuxNativeDisplay[];
        return displays.some((display) =>
          Boolean(
            buildLinuxCaptureSpawnSpec(display, {
              captureBinaryPath: options.linuxCaptureBinaryPath,
              gnomeCaptureBinaryPath: options.linuxGnomeCaptureBinaryPath,
            }),
          ),
        );
      }
      return false;
    },
    async listDisplays() {
      return (await resolveDisplays()).map(({ id, name, width, height }) => ({
        id,
        name,
        width,
        height,
      }));
    },
    async dropFolder(id, point) {
      const display = (await resolveDisplays()).find(item => item.id === id);
      if (!display) throw new Error('DESKTOP_DROP_TARGET');
      return resolveDropFolder(dropCoordinates(display, point), nativeInput.getBinaryPath());
    },
    explorerFiles: platform === 'win32' ? async (id, action) => {
      const display = (await resolveDisplays()).find(item => item.id === id);
      if (!display) throw new Error('DESKTOP_DISPLAY_MISSING');
      return resolveExplorerView(display, action);
    } : undefined,
    async canControl() {
      if (kde) {
        return Boolean(nativeInput.getBinaryPath()) &&
          kde.ready(options.linuxGnomeCaptureBinaryPath ?? resolveLinuxGnomeCaptureBinary());
      }
      return nativeInput.canControl();
    },
    async readFrame(displayId, cursorOverlay = false, signal, lease) {
      if (platform === 'darwin') return readMacSnapshot(resolveMacCapture(), displayId, signal);
      if (platform === 'win32') {
        const displays =
          lastWindowsDisplays.length > 0
            ? lastWindowsDisplays
            : ((await resolveDisplays()) as WindowsNativeDisplay[]);
        const display = displays.find((d) => d.id === displayId);
        if (!display) return null;
        const frame = await readWindowsSnapshot(mediaBinaryPath, display, cursorOverlay);
        const empty =
          frame === null || frame === '' || (typeof frame === 'object' && !frame.jpeg);
        if (empty && (await windowsCaptureBlocked())) {
          throw new Error('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
        }
        return frame;
      }
      if (platform === 'linux') {
        const displays =
          lastLinuxDisplays.length > 0
            ? lastLinuxDisplays
            : ((await resolveDisplays()) as LinuxNativeDisplay[]);
        const display = displays.find((d) => d.id === displayId);
        if (!display) return null;
        return getOrCreateLinuxCaptureSession(lease ?? '').readFrame(display, cursorOverlay);
      }
      return null;
    },
    async startInput(displayId, onFailure, lease) {
      if (options.onInput) return;
      if (platform === 'linux') {
        let input = linuxInputs.get(displayId);
        if (!input) {
          input = createNativeInput();
          linuxInputs.set(displayId, input);
        }
        if (lease) linuxLeaseDisplays.set(lease, displayId);
        lastLinuxInputDisplayId = displayId;
        try {
          await input.start(displayId, onFailure, lease);
        } catch (error) {
          if (lease && linuxLeaseDisplays.get(lease) === displayId) linuxLeaseDisplays.delete(lease);
          const stillUsed = Array.from(linuxLeaseDisplays.values()).includes(displayId);
          if (!stillUsed && linuxInputs.get(displayId) === input) linuxInputs.delete(displayId);
          throw error;
        }
        return;
      }
      await nativeInput.start(displayId, onFailure, lease);
    },
    ...(platform !== 'linux' || options.onInput
      ? {
          async switchInput(displayId: string, lease?: string) {
            if (options.onInput) return true;
            return nativeInput.switchDisplay(displayId, lease);
          },
        }
      : {}),
    injectInput(events, displayId) {
      if (options.onInput) {
        options.onInput(events);
        return;
      }
      if (platform === 'linux') {
        const key = displayId ?? lastLinuxInputDisplayId;
        const input = (key ? linuxInputs.get(key) : undefined) ?? nativeInput;
        if (input.getBinaryPath()) {
          return input.inject(events, displayId);
        }
        return;
      }
      if (nativeInput.getBinaryPath()) {
        return nativeInput.inject(events, displayId);
      }
      return;
    },
    stopInput(lease, displayId) {
      if (platform === 'linux') {
        if (lease !== undefined) {
          const targetDisplay = displayId ?? linuxLeaseDisplays.get(lease);
          linuxLeaseDisplays.delete(lease);
          if (targetDisplay) {
            const stillUsed = Array.from(linuxLeaseDisplays.values()).includes(targetDisplay);
            if (!stillUsed) {
              linuxInputs.get(targetDisplay)?.stop();
              linuxInputs.delete(targetDisplay);
              if (lastLinuxInputDisplayId === targetDisplay) {
                lastLinuxInputDisplayId = linuxInputs.keys().next().value ?? null;
              }
            }
          }
          return;
        }
        linuxLeaseDisplays.clear();
        lastLinuxInputDisplayId = null;
        for (const input of linuxInputs.values()) input.stop();
        linuxInputs.clear();
        nativeInput.stop();
        return;
      }
      nativeInput.stop(lease, displayId);
    },
    async releaseInput() {
      if (platform === 'linux' && linuxInputs.size > 0) {
        linuxLeaseDisplays.clear();
        lastLinuxInputDisplayId = null;
        const active = Array.from(linuxInputs.values());
        linuxInputs.clear();
        await Promise.all(active.map((input) => input.release()));
        return;
      }
      await nativeInput.release();
    },
    ...((platform === 'win32' || platform === 'darwin') && !options.onInput
      ? {
          editableAvailable: nativeInput.editableClick.editableAvailable,
          editableAt: nativeInput.editableClick.editableAt,
        }
      : {}),
    ...(nativeInput.getBinaryPath() && platform !== 'linux'
      ? {
          lockScreen: (isCurrent, signal) => nativeInput.lockScreen(isCurrent, signal),
        }
      : {}),
    async resolveVideoSource(
      lease: RemoteDesktopLease,
      settings?: RemoteDesktopVideoSettings,
      context?: ResolveVideoSourceContext,
    ): Promise<NativeVideoSource> {
      if (platform === 'darwin') {
        const macH264 = resolveMacCapture();
        if (macH264 && /^\d+$/.test(lease.display.id)) {
          return {
            kind: 'h264-command',
            executable: macH264,
            args: buildMacOsH264CaptureArgs(lease.display.id, settings, context),
          };
        }
        throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
      }

      if (platform === 'win32') {
        const displays = (await resolveDisplays()) as WindowsNativeDisplay[];
        const target = displays.find((d) => d.id === lease.display.id);
        if (!target || !mediaBinaryPath || !fs.existsSync(mediaBinaryPath)) {
          throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
        }
        if (await windowsCaptureBlocked()) {
          throw new Error('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED');
        }
        return buildWindowsVideoSource(target, settings, context);
      }

      if (platform === 'linux') {
        const displays = (await resolveDisplays()) as LinuxNativeDisplay[];
        const target = displays.find((d) => d.id === lease.display.id);
        if (!target) {
          throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
        }
        const spec = buildLinuxCaptureSpawnSpec(target, {
          cursorOverlay: context?.cursorOverlay === true,
          captureBinaryPath: options.linuxCaptureBinaryPath,
          gnomeCaptureBinaryPath: options.linuxGnomeCaptureBinaryPath,
        });
        if (!spec) {
          throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
        }
        if (kde && target.portalArgs && !await kde.approved(spec.executable, target.portalArgs, (approved) => {
          context?.stopLease?.(!approved);
        })) {
          throw new Error('DESKTOP_CAPTURE_PENDING');
        }
        return { kind: 'external' };
      }

      throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
    },
    ...(platform === 'linux'
      ? {
          startVideoPump(
            lease: RemoteDesktopLease,
            sink: ExternalVideoSink,
            settings?: RemoteDesktopVideoSettings,
            context?: ResolveVideoSourceContext,
          ) {
            const target = lastLinuxDisplays.find((d) => d.id === lease.display.id);
            if (!target) {
              throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
            }
            const orphanSnapshot = linuxCaptureSessions.get('');
            if (orphanSnapshot) {
              linuxCaptureSessions.delete('');
              orphanSnapshot.stop();
            }
            const session = getOrCreateLinuxCaptureSession(lease.lease);
            session.startPump(lease.lease, target, sink, settings, context);
          },
          setVideoPumpHidden(lease: string, hidden: boolean) {
            linuxCaptureSessions.get(lease)?.setHidden(lease, hidden);
          },
          setVideoPumpBackground(lease: string, background: boolean) {
            linuxCaptureSessions.get(lease)?.setBackground(lease, background);
          },
          requestKeyframe(lease: string) {
            linuxCaptureSessions.get(lease)?.requestKeyframe(lease);
          },
          stopVideoPump(lease?: string) {
            if (lease !== undefined) {
              const session = linuxCaptureSessions.get(lease);
              if (session) {
                linuxCaptureSessions.delete(lease);
                session.stop(lease);
              }
              if (linuxCaptureSessions.size === 1 && linuxCaptureSessions.has('')) {
                const orphanSnapshot = linuxCaptureSessions.get('');
                linuxCaptureSessions.delete('');
                orphanSnapshot?.stop();
              }
              return;
            }
            for (const session of linuxCaptureSessions.values()) session.stop();
            linuxCaptureSessions.clear();
          },
        }
      : {}),
    ...(options.iceServers ? { loadIceServers: async () => options.iceServers! } : {}),
  };
}
