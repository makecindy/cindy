import { getInstanceConfig } from '../instance-runtime/config.js';
import { openLinuxDesktopInput } from './linuxInputHost';
import type { LinuxDesktopInput } from './linuxX11Input';
import { app, screen } from 'electron';
import { linuxX11Modes, type X11RestorableOutput } from './linuxX11Modes';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  DesktopInput,
  DesktopPermissionStatus,
  RemoteDesktopDisplayMode,
} from '@cindy/device-link';
import { createLogger } from '../logger';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import { encodeNativeJsonLine } from '../utils/nativeJson.js';
import { WindowsEditableClick } from './windowsEditable';
import { HumanDesktopInput } from './inputOwnership';
import {
  resolveLinuxInputBinary,
  isX11Desktop,
  resolveX11InputGeometry,
  resolveX11PhysicalTarget,
  x11LayoutSignature,
  type X11DisplayLike,
} from './linuxInput';
import {
  GNOME_DISPLAY,
  readGnomeDisplayModes,
  setGnomeDisplayMode,
} from './gnomeDesktop';
import { KDE_DISPLAY, openKdeInput } from './kdeDesktop';
import { readLinuxUnlockState } from './linuxCredentials';
import { WAYLAND_DISPLAY_ID } from './waylandCapture';
import {
  readLinuxDisplayModes,
  setLinuxDisplayMode,
  lockLinuxDesktop,
  linuxMonitors,
  linuxInputMapping,
} from './linuxDesktop';
import { linuxClipboardVersion, linuxSelection } from './linuxClipboard';
import {
  openWindowsDesktopConnection,
  readWindowsDesktopSupport,
  resolveWindowsCargoExecutable,
  windowsCargoTarget,
  type WindowsDesktopConnection,
} from './windowsHost';
import {
  WindowsDisplayModesManager,
  waitForWindowsDisplayRect,
  type WindowsDisplayRect,
} from './windowsDisplayModesCore';
import { holdSystemLockShortcut } from './systemLockShortcut';

const exec = promisify(execFile);
const log = createLogger('remote-desktop:input');
const NATIVE_INPUT_RETRY_WINDOW_MS = 1_000;
const inputBinaryName = () =>
  process.platform === 'darwin' ? 'cindy-macos-desktop-input' : 'cindy-windows-desktop-input.exe';
function helperErrorCode(line: string): string | undefined {
  const match = /^error ([a-z_]{1,32}) (\d{1,10})$/.exec(line.trim());
  return match ? `${match[1]}/${match[2]}` : undefined;
}
let build: Promise<string> | null = null;
async function resolveBinary(): Promise<string> {
  if (process.platform === 'linux') return resolveLinuxInputBinary();
  if (app.isPackaged)
    return path.join(process.resourcesPath, 'tools', 'remote-desktop', inputBinaryName());
  if (process.platform === 'darwin') {
    let personal: { capabilities?: { desktopInput?: boolean } } | undefined;
    try {
      personal = JSON.parse(
        await fs.readFile(path.join(app.getAppPath(), 'resources/personal-native.json'), 'utf8'),
      );
    } catch {
    }
    if (personal?.capabilities?.desktopInput === true) {
      const shipped = path.join(process.resourcesPath, 'tools', 'remote-desktop', inputBinaryName());
      await fs.access(shipped);
      return shipped;
    }
  }
  if (build) return build;
  const resolve = async () => {
    const sourceRoot = path.join(app.getAppPath(), 'native', 'remote-desktop');
    const source =
      process.platform === 'darwin'
        ? path.join(sourceRoot, 'macos-input.swift')
        : path.join(sourceRoot, 'windows-input', 'src', 'main.rs');
    const digest = createHash('sha256')
      .update(await fs.readFile(source))
      .update(process.arch)
      .update('v1-O');
    const callerSource =
      process.platform === 'darwin'
        ? await fs.readFile(
            path.resolve(
              app.getAppPath(),
              '../../packages/remote-credentials-native/Sources/DesktopNativeCaller/DesktopNativeCaller.swift',
            ),
            'utf8',
          )
        : '';
    digest.update(callerSource);
    if (process.platform === 'darwin') {
      digest.update(process.execPath).update('dev-caller-v1');
      digest.update(await fs.readFile(path.join(sourceRoot, 'macos-input-Info.plist')));
    }
    if (process.platform === 'win32') {
      digest.update(windowsCargoTarget());
      digest.update(await fs.readFile(path.join(sourceRoot, '.cargo', 'config.toml')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'clipboard.rs')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'desktop.rs')));
      digest.update(
        await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'display_modes.rs')),
      );
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'mute.rs')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'editable.rs')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'privacy.rs')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'standby.rs')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'verify.rs')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'scroll.rs')));
      digest.update(
        await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'selection.rs')),
      );
      digest.update(
        await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'shortcuts.rs')),
      );
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'Cargo.toml')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'Cargo.lock')));
    }
    const hash = digest.digest('hex');
    const directory = path.join(app.getPath('userData'), 'remote-desktop', 'native', hash);
    const binary = path.join(directory, inputBinaryName());
    try {
      await fs.access(binary);
      return binary;
    } catch {
    }
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${binary}.${process.pid}.tmp`;
    if (process.platform === 'darwin') {
      const buildDirectory = await fs.mkdtemp(path.join(directory, 'compile-'));
      try {
        const main = path.join(buildDirectory, 'main.swift');
        const program = (callerSource + '\n' + (await fs.readFile(source, 'utf8'))).replace(
          '"DESKTOP_INPUT_DEVELOPMENT_EXECUTABLE"',
          JSON.stringify(Buffer.from(process.execPath).toString('base64')),
        );
        await fs.writeFile(main, program);
        const plist = path.join(sourceRoot, 'macos-input-Info.plist');
        await exec(
          'swiftc',
          [
            '-D', 'DESKTOP_INPUT_DEVELOPMENT', main, '-O', '-o', temporary,
            '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist',
            '-Xlinker', plist,
          ],
          { timeout: 120_000 },
        );
      } finally {
        await fs.rm(buildDirectory, { recursive: true, force: true });
      }
    } else {
      const cargoTarget = windowsCargoTarget();
      const cargo = await resolveWindowsCargoExecutable();
      const manifest = path.join(sourceRoot, 'windows-input', 'Cargo.toml');
      await exec(
        cargo,
        [
          'build',
          '--release',
          '--locked',
          '--target',
          cargoTarget,
          '--config',
          path.join(sourceRoot, '.cargo', 'config.toml'),
          '--manifest-path',
          manifest,
          '--target-dir',
          path.join(directory, 'build'),
        ],
        { timeout: 180_000, windowsHide: true },
      );
      await fs.copyFile(
        path.join(directory, 'build', cargoTarget, 'release', inputBinaryName()),
        temporary,
      );
    }
    await fs.rename(temporary, binary);
    return binary;
  };
  build = resolve().finally(() => {
    build = null;
  });
  return build;
}

export { resolveBinary as resolveDesktopInputBinary };

export type DesktopLockState = 'locked' | 'unlocked' | 'unavailable';
export async function probeDesktopLockState(): Promise<DesktopLockState> {
  try {
    const { stdout } = await exec(await resolveBinary(), ['--lock-state'], {
      timeout: 5000,
      maxBuffer: 1024,
      windowsHide: true,
    });
    const value = stdout.trim();
    return value === 'locked' || value === 'unlocked' ? value : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

let macLockState: DesktopLockState = 'unavailable';
let macLockValidUntil = 0;
let macLockProbe: Promise<DesktopLockState> | null = null;
let stopMacLockObservers: (() => void) | null = null;
function setMacLockState(state: DesktopLockState): void {
  macLockState = state;
  macLockValidUntil = state === 'unavailable' ? 0 : performance.now() + 30_000;
  macLockProbe = null;
}
export function disposeMacLockObserver(): void {
  stopMacLockObservers?.();
  stopMacLockObservers = null;
}
export async function readDesktopLockState(): Promise<DesktopLockState> {
  if (process.platform === 'linux') return readLinuxUnlockState();
  if (process.platform === 'win32') return probeDesktopLockState();
  if (process.platform !== 'darwin') return 'unavailable';
  if (!stopMacLockObservers) {
    const stops = [
      onPowerMonitorEvent('lock-screen', () => setMacLockState('locked')),
      onPowerMonitorEvent('unlock-screen', () => setMacLockState('unlocked')),
      onPowerMonitorEvent('suspend', () => setMacLockState('unavailable')),
      onPowerMonitorEvent('resume', () => setMacLockState('unavailable')),
      onPowerMonitorEvent('user-did-become-active', () => setMacLockState('unavailable')),
      onPowerMonitorEvent('user-did-resign-active', () => setMacLockState('unavailable')),
    ];
    stopMacLockObservers = () => {
      for (const stop of stops) stop();
    };
  }
  if (performance.now() < macLockValidUntil) return macLockState;
  if (macLockProbe) return macLockProbe;
  const probe = probeDesktopLockState().then((state) => {
    if (macLockProbe === probe) setMacLockState(state);
    return macLockState;
  });
  macLockProbe = probe;
  return probe;
}

type InputOperation = 'accessibility' | 'postEvents';
type InputAccess = { status: DesktopPermissionStatus; chosenAppsOnly?: true };
const inputChecks = new Map<InputOperation, Promise<InputAccess>>();

export function forgetDesktopInputChecks(): void {
  inputChecks.clear();
}

export async function readDesktopInputPermission(
  operation: InputOperation = 'accessibility',
): Promise<DesktopPermissionStatus> {
  return (await readDesktopInputAccess(operation)).status;
}

export async function readDesktopInputAccess(
  operation: InputOperation = 'accessibility',
): Promise<InputAccess> {
  if (process.platform !== 'darwin') return { status: 'notRequired' };
  const pending = inputChecks.get(operation);
  if (pending) return pending;
  const check = probeDesktopInputAccess(operation).finally(() => {
    if (inputChecks.get(operation) === check) inputChecks.delete(operation);
  });
  inputChecks.set(operation, check);
  return check;
}

async function probeDesktopInputAccess(operation: InputOperation): Promise<InputAccess> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const binary = await Promise.race([
      resolveBinary(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DESKTOP_INPUT_PREPARING')), 5000);
      }),
    ]);
    const args = operation === 'postEvents' ? ['--check', '--post-events', '--scope'] : ['--check'];
    const { stdout } = await exec(binary, args, {
      timeout: 5000,
      maxBuffer: 1024,
    });
    const answer = stdout.trim();
    if (answer === 'ready') return { status: 'granted' };
    if (answer === 'permission') return { status: 'missing' };
    if (answer === 'chosen-apps') return { status: 'missing', chosenAppsOnly: true };
    return { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function lockDesktopScreen(
  isCurrent: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  if (process.platform === 'linux') return lockLinuxDesktop(isCurrent, signal);
  if (process.platform !== 'darwin' && process.platform !== 'win32')
    throw new Error('DESKTOP_LOCK_UNAVAILABLE');
  const binary = await resolveBinary();
  if (signal.aborted || !isCurrent()) throw new Error('DESKTOP_LEASE_EXPIRED');
  const releaseLockShortcut = process.platform === 'darwin' ? holdSystemLockShortcut() : null;
  let stdout = '';
  try {
    ({ stdout } = await exec(binary, ['--lock-screen'], { timeout: 7000, maxBuffer: 1024, signal }));
  } catch (error) {
    stdout = String((error as { stdout?: unknown }).stdout ?? '');
  } finally {
    releaseLockShortcut?.();
  }
  if (stdout.trim() === 'locked') return;
  const reason = /^lock-failed ([a-z-]{1,16})$/m.exec(stdout)?.[1] ?? (signal.aborted ? 'aborted' : 'unknown');
  log.warn('screen lock not confirmed', { reason });
  throw new Error('DESKTOP_LOCK_FAILED');
}

export async function verifyDesktopOwner(
  reason: string,
  window?: Buffer,
): Promise<'verified' | 'denied' | 'unavailable'> {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return 'unavailable';
  const args =
    process.platform === 'win32'
      ? ['--verify-owner', window ? String(window.readBigInt64LE(0)) : '0', reason]
      : ['--verify-owner', reason];
  try {
    const binary = await resolveBinary();
    const { stdout } = await exec(binary, args, { timeout: 180_000, maxBuffer: 1024, windowsHide: true });
    const word = stdout.trim();
    return word === 'verified' || word === 'denied' ? word : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function requestDesktopInputPermission(
  isCurrent: () => boolean,
  signal: AbortSignal,
  operation: InputOperation = 'accessibility',
): Promise<boolean> {
  if (process.platform !== 'darwin') return true;
  const binary = await resolveBinary();
  if (!isCurrent()) return false;
  const args = ['--request-permission'];
  if (operation === 'postEvents') args.push('--post-events');
  forgetDesktopInputChecks();
  try {
    const { stdout } = await exec(binary, args, { timeout: 5000, maxBuffer: 1024, signal });
    return stdout.trim() === 'ready';
  } finally {
    forgetDesktopInputChecks();
  }
}

export class DesktopInputHost {
  readonly windowsEditable = new WindowsEditableClick(
    () => this.runtime.resolveBinary(), undefined, undefined,
    (stage, code) => log.warn('Windows editable query failed', { operation: 'editableClick', stage, code }),
  );
  private linuxX11: LinuxDesktopInput | null = null;
  private windows: WindowsDesktopConnection | null = null;
  private queuedBytes = 0;
  private writing = Promise.resolve();
  private child: ChildProcessWithoutNullStreams | null = null;
  private activity: HumanDesktopInput | null = null;
  private acknowledge: ((error?: Error, applied?: boolean) => void) | null = null;
  private displayId = '';
  private readonly leaseDisplays = new Map<string, string>();
  private readonly pausedLeaseDisplays = new Map<string, string>();
  private readonly pendingStarts = new Set<{
    leases: Map<string, string> | null;
    cancelled: boolean;
  }>();
  private readonly pendingSwitches = new Set<{ lease?: string; cancelled: boolean }>();
  private startedReady = false;
  private starting: Promise<void> | null = null;
  private startingToken: {
    leases: Map<string, string> | null;
    cancelled: boolean;
  } | null = null;
  private followingDisplay = false;
  private generation = 0;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private stopping: Promise<void> = Promise.resolve();
  private privacyPaused = false;
  private privacyDialogPaused = false;
  private captionArmed = false;
  private x11Geometry: string[] | null = null;
  private x11Layout: string | null = null;
  private linuxPoint: ((x: number, y: number) => { x: number; y: number }) | null = null;
  private window: { windowId: number; pid: number } | null = null;
  constructor(
    private readonly onFailure: () => void,
    private readonly runtime: {
      platform?: NodeJS.Platform;
      openLinuxInput?: typeof openLinuxDesktopInput;
      readLockState?: () => Promise<DesktopLockState>;
      resolveBinary(): Promise<string>;
      spawn(binary: string, args?: string[]): ChildProcessWithoutNullStreams;
      openKdeInput?: typeof openKdeInput;
    } = {
      resolveBinary,
      spawn: (binary: string, args: string[] = []) =>
        spawn(binary, args, { stdio: 'pipe', windowsHide: true }),
    },
    private readonly onPointer?: (points: { x: number; y: number }[]) => (() => void) | void,
    private readonly onWindowDisplay?: (id: string, serial: number) => void,
    private readonly setRemoteCaptionDrag?: (enabled: boolean, finalPoint?: { x: number; y: number }) => void,
  ) {}
  private canReuseSharedDesktop(
    platform: NodeJS.Platform,
    window?: { windowId: number; pid: number },
  ): boolean {
    return (
      !window &&
      !this.window &&
      !this.privacyPaused &&
      (platform === 'darwin' || platform === 'win32') &&
      Boolean(this.windows || (this.child && this.startedReady))
    );
  }
  private commitStartLeases(
    startToken: { leases: Map<string, string> | null; cancelled: boolean },
  ): void {
    if (!startToken.leases) return;
    for (const [id, disp] of startToken.leases) this.leaseDisplays.set(id, disp);
    if (
      this.leaseDisplays.size > 0 &&
      ![...this.leaseDisplays.values()].includes(this.displayId)
    ) {
      this.displayId = this.leaseDisplays.values().next().value ?? this.displayId;
    }
  }
  async start(
    displayId: string,
    window?: { windowId: number; pid: number },
    lease?: string,
  ): Promise<void> {
    await this.startInternal(displayId, window, lease);
  }
  private async startInternal(
    displayId: string,
    window?: { windowId: number; pid: number },
    lease?: string,
    restoredLeases?: Map<string, string>,
  ): Promise<void> {
    const startToken: { leases: Map<string, string> | null; cancelled: boolean } = {
      leases: restoredLeases
        ? new Map(restoredLeases)
        : lease
          ? new Map([[lease, displayId]])
          : null,
      cancelled: false,
    };
    this.pendingStarts.add(startToken);
    try {
      const platform = this.runtime.platform ?? process.platform;
      if (this.privacyDialogPaused) {
        if (lease && !window && (platform === 'darwin' || platform === 'win32')) {
          this.pausedLeaseDisplays.set(lease, displayId);
          return;
        }
        throw new Error('DESKTOP_INPUT_UNAVAILABLE');
      }
      if (
        lease &&
        !window &&
        (platform === 'darwin' || platform === 'win32')
      ) {
        while (this.starting && !this.window) {
          const pendingStart = this.starting;
          try {
            await pendingStart;
          } catch {
          }
          if (startToken.cancelled) throw new Error('DESKTOP_LEASE_EXPIRED');
        }
        if (this.privacyDialogPaused) {
          this.pausedLeaseDisplays.set(lease, displayId);
          return;
        }
        if (this.canReuseSharedDesktop(platform, window)) {
          this.leaseDisplays.set(lease, displayId);
          return;
        }
      }
      if (startToken.cancelled) throw new Error('DESKTOP_LEASE_EXPIRED');
      this.resetHost(false);
      if (platform !== 'darwin' && platform !== 'win32' && platform !== 'linux')
        throw new Error('DESKTOP_INPUT_UNSUPPORTED');
      const cloudX11 = platform === 'linux' && !process.env.WAYLAND_DISPLAY && (!!getInstanceConfig() || !!this.runtime.openLinuxInput);
      if (
        window &&
        (platform !== 'darwin' ||
          !Number.isSafeInteger(window.windowId) ||
          window.windowId <= 0 ||
          window.windowId > 0xffff_ffff ||
          !Number.isSafeInteger(window.pid) ||
          window.pid <= 0)
      )
        throw new Error('DESKTOP_INPUT_UNSUPPORTED');
      const x11 = platform === 'linux' && !cloudX11 && isX11Desktop(platform);
      const gnome = platform === 'linux' && !x11 && !cloudX11 && GNOME_DISPLAY.test(displayId);
      const kde = platform === 'linux' && !x11 && !cloudX11 && KDE_DISPLAY.test(displayId);
      if (
        platform === 'linux' &&
        !x11 &&
        !cloudX11 &&
        !gnome &&
        !kde &&
        displayId !== WAYLAND_DISPLAY_ID &&
        !/^hyprland:[A-Za-z0-9_.-]{1,80}$/.test(displayId)
      )
        throw new Error('DESKTOP_DISPLAY_MISSING');
      this.privacyPaused = true;
      const generation = this.generation;
      const runStart = async () => {
        await this.stopping;
        if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
        this.activity = new HumanDesktopInput();
        try {
          if (cloudX11) {
            const connection = await (this.runtime.openLinuxInput ?? openLinuxDesktopInput)(displayId, () => {
              if (generation === this.generation) this.onFailure();
            });
            if (
              startToken.cancelled ||
              generation !== this.generation ||
              (startToken.leases !== null && startToken.leases.size === 0)
            ) {
              await connection.stop();
              throw new Error('DESKTOP_LEASE_EXPIRED');
            }
            this.linuxX11 = connection;
            this.displayId = displayId;
            this.commitStartLeases(startToken);
            this.startedReady = true;
            this.heartbeat = setInterval(() => this.write([]), 2000);
            this.privacyPaused = false;
            return;
          }
          if (x11) {
            const displays = screen.getAllDisplays();
            const layout = x11LayoutSignature(displays);
            const geometry = await resolveX11InputGeometry(displays, displayId, {
              primaryDisplayId: screen.getPrimaryDisplay?.()?.id,
            });
            if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
            if (x11LayoutSignature(screen.getAllDisplays()) !== layout)
              throw new Error('DESKTOP_DISPLAY_MISSING');
            this.x11Geometry = geometry;
            this.x11Layout = layout;
          } else {
            this.x11Geometry = null;
            this.x11Layout = null;
          }
          if (platform === 'linux' && !x11 && !gnome && !kde && displayId !== WAYLAND_DISPLAY_ID) {
            this.linuxPoint = linuxInputMapping(await linuxMonitors(), displayId);
            if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
          } else this.linuxPoint = null;
          if (platform === 'win32' && !this.runtime.platform) {
            const support = await readWindowsDesktopSupport();
            if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
            const probeLockState = (): Promise<DesktopLockState> =>
              (this.runtime.readLockState ?? readDesktopLockState)();
            let lockState: DesktopLockState | undefined;
            const readLockState = async (): Promise<DesktopLockState> => {
              lockState ??= await probeLockState();
              return lockState;
            };
            let attempts = support === 'unavailable' ? 2 : 1;
            if (support === 'missing' && (await readLockState()) === 'unlocked') attempts = 0;
            const retryDeadline = performance.now() + NATIVE_INPUT_RETRY_WINDOW_MS;
            let failure: unknown;
            for (let attempt = 0; attempt < attempts; attempt += 1) {
              if (attempt) {
                if (performance.now() >= retryDeadline) break;
                await new Promise((resolve) => setTimeout(resolve, 400));
              }
              if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
              try {
                const connection = await openWindowsDesktopConnection({ mode: 'input' });
                if (
                  startToken.cancelled ||
                  generation !== this.generation ||
                  (startToken.leases !== null && startToken.leases.size === 0)
                ) {
                  connection.close();
                  throw new Error('DESKTOP_LEASE_EXPIRED');
                }
                this.windows = connection;
                this.displayId = displayId;
                this.commitStartLeases(startToken);
                this.startedReady = true;
                this.heartbeat = setInterval(() => this.write([]), 2000);
                this.privacyPaused = false;
                return;
              } catch (error) {
                if (error instanceof Error && error.message === 'DESKTOP_LEASE_EXPIRED') throw error;
                failure = error;
              }
            }
            if (failure) {
              if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
              let currentLockState = await readLockState();
              if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
              if (currentLockState === 'unavailable') {
                currentLockState = await probeLockState();
                if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
              }
              if (currentLockState !== 'unlocked') {
                const locked = currentLockState === 'locked';
                log.warn(
                  locked
                    ? 'Windows lock-screen input needs the system service'
                    : 'Windows input lock state unavailable',
                  {
                    path: 'service',
                    lockState: currentLockState,
                    failure,
                  },
                );
                throw new Error(
                  locked ? 'DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED' : 'DESKTOP_INPUT_UNAVAILABLE',
                );
              }
              log.warn('Windows system input service unavailable', {
                path: 'service',
                lockState: currentLockState,
                failure,
              });
            }
          }
          const binary = await this.runtime.resolveBinary();
          if (startToken.cancelled || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
          const follow = !window && platform === 'darwin' && !!this.onWindowDisplay && screen.getAllDisplays().length > 1;
          const child = window
            ? this.runtime.spawn(binary, ['--window', String(window.windowId), String(window.pid)])
            : kde
              ? (this.runtime.openKdeInput ?? openKdeInput)(displayId)
              : this.runtime.spawn(
                binary,
                this.x11Geometry
                  ? ['--x11', ...this.x11Geometry]
                  : gnome
                    ? ['--gnome', displayId.slice('gnome:'.length)]
                    : follow ? ['--follow-display'] : [],
              );
          this.child = child;
          this.followingDisplay = follow;
          this.displayId = displayId;
          this.window = window ? { windowId: window.windowId, pid: window.pid } : null;
          child.stderr.resume();
          child.stdin.on('error', () => {
            if (this.child === child && this.startedReady) this.onFailure();
          });
          child.on('exit', () => {
            if (this.child === child && this.startedReady) this.onFailure();
          });
          await new Promise<void>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            let text = '';
            let firstLine: string | undefined;
            let settled = false;
            let classifying = false;
            const finish = (error?: Error) => {
              if (settled) return;
              settled = true;
              if (timer) clearTimeout(timer);
              child.stdout.off('data', receive);
              if (error) reject(error);
              else resolve();
            };
            const fail = (fallback: string) => {
              if (settled || classifying) return;
              if (platform !== 'win32') {
                finish(new Error(fallback));
                return;
              }
              classifying = true;
              const fallbackError = new Error(fallback);
              const classify = async () => {
                const lockState = await (this.runtime.readLockState ?? readDesktopLockState)().catch(
                  () => 'unavailable' as DesktopLockState,
                );
                log.warn('Windows input helper failed to start', {
                  path: 'helper',
                  lockState,
                  code: firstLine === undefined ? undefined : helperErrorCode(firstLine),
                  exitCode: child.exitCode,
                });
                return lockState === 'locked'
                  ? new Error('DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED')
                  : fallbackError;
              };
              void classify()
                .catch(() => fallbackError)
                .then((error) => finish(error));
            };
            const receive = (data: Buffer) => {
              text += data.toString();
              if (!text.includes('\n')) return;
              if (firstLine === undefined) firstLine = text.slice(0, text.indexOf('\n')).trim();
              if (text.startsWith('ready')) finish();
              else
                fail(
                  platform === 'win32'
                    ? 'DESKTOP_INPUT_UNAVAILABLE'
                    : 'DESKTOP_ACCESSIBILITY_REQUIRED',
                );
            };
            timer = setTimeout(() => finish(new Error('DESKTOP_INPUT_UNAVAILABLE')), 8_000);
            child.stdout.on('data', receive);
            child.once('error', () => fail('DESKTOP_INPUT_UNAVAILABLE'));
            child.once('exit', () => fail('DESKTOP_INPUT_UNAVAILABLE'));
          });
          if (
            startToken.cancelled ||
            generation !== this.generation ||
            (startToken.leases !== null && startToken.leases.size === 0)
          )
            throw new Error('DESKTOP_LEASE_EXPIRED');
          let output = '';
          child.stdout.on('data', (data: Buffer) => {
            if (this.child !== child) return;
            output += data.toString();
            while (output.includes('\n')) {
              const end = output.indexOf('\n');
              const line = output.slice(0, end).trim();
              output = output.slice(end + 1);
              const focus = follow && /^focus (\d+) (\d+)$/.exec(line);
              if (focus) this.onWindowDisplay?.(focus[2], Number(focus[1]));
              else if ((line === 'unmoved' && follow) || line === 'unswitched')
                this.acknowledge?.(undefined, false);
              else if (line === 'ok') this.acknowledge?.();
              else {
                this.acknowledge?.(new Error('DESKTOP_INPUT_UNAVAILABLE'));
                this.onFailure();
              }
            }
          });
          this.commitStartLeases(startToken);
          this.startedReady = true;
          this.heartbeat = setInterval(() => this.write([]), 2000);
          this.privacyPaused = false;
        } catch (error) {
          if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
          this.resetHost(false);
          throw error;
        }
      };
      const startPromise = runStart();
      this.starting = startPromise;
      this.startingToken = startToken;
      try {
        await startPromise;
      } finally {
        if (this.starting === startPromise) {
          this.starting = null;
          this.startingToken = null;
        }
      }
    } finally {
      this.pendingStarts.delete(startToken);
    }
  }
  async switchInput(displayId: string, lease?: string): Promise<boolean> {
    const child = this.child;
    if (!child || this.window || this.privacyPaused || !this.followingDisplay) return false;
    if (lease !== undefined && !this.leaseDisplays.has(lease)) return false;
    const generation = this.generation;
    const switchToken = { lease, cancelled: false };
    this.pendingSwitches.add(switchToken);
    try {
      if (
        !(await this.write([{ kind: 'release' }])) ||
        switchToken.cancelled ||
        generation !== this.generation ||
        child !== this.child ||
        this.window ||
        this.privacyPaused ||
        (lease !== undefined && !this.leaseDisplays.has(lease)) ||
        !screen.getAllDisplays().some((item) => String(item.id) === displayId)
      )
        return false;
      this.displayId = displayId;
      if (lease) this.leaseDisplays.set(lease, displayId);
      return true;
    } finally {
      this.pendingSwitches.delete(switchToken);
    }
  }
  async switchDisplay(displayId: string, lease?: string): Promise<boolean> {
    if (this.window || this.privacyPaused) return false;
    if (lease !== undefined && !this.leaseDisplays.has(lease)) return false;
    const platform = this.runtime.platform ?? process.platform;
    if (platform === 'linux') {
      const linuxX11 = this.linuxX11;
      if (!linuxX11) return false;
      if (!screen.getAllDisplays().some((item) => String(item.id) === displayId)) return false;
      const generation = this.generation;
      const switchToken = { lease, cancelled: false };
      this.pendingSwitches.add(switchToken);
      try {
        if (!(await this.write([{ kind: 'release' }]))) return false;
        if (
          switchToken.cancelled ||
          generation !== this.generation ||
          linuxX11 !== this.linuxX11 ||
          this.window ||
          this.privacyPaused ||
          (lease !== undefined && !this.leaseDisplays.has(lease)) ||
          !screen.getAllDisplays().some((item) => String(item.id) === displayId)
        )
          return false;
        this.displayId = displayId;
        if (lease) this.leaseDisplays.set(lease, displayId);
        return true;
      } finally {
        this.pendingSwitches.delete(switchToken);
      }
    }
    const child = this.child;
    const connection = this.windows;
    if (!child && !connection) return false;
    if (!screen.getAllDisplays().some((item) => String(item.id) === displayId)) return false;
    const generation = this.generation;
    const switchToken = { lease, cancelled: false };
    this.pendingSwitches.add(switchToken);
    try {
      if (!(await this.write([{ kind: 'release' }]))) return false;
      if (
        switchToken.cancelled ||
        generation !== this.generation ||
        (child && child !== this.child) ||
        (connection && connection !== this.windows) ||
        this.window ||
        this.privacyPaused ||
        (lease !== undefined && !this.leaseDisplays.has(lease)) ||
        !screen.getAllDisplays().some((item) => String(item.id) === displayId)
      )
        return false;
      this.displayId = displayId;
      if (lease) this.leaseDisplays.set(lease, displayId);
      return true;
    } finally {
      this.pendingSwitches.delete(switchToken);
    }
  }
  moveWindowHere(displayId: string): Promise<boolean> {
    if (!this.child || this.window || this.privacyPaused || !this.followingDisplay || this.displayId !== displayId)
      return Promise.resolve(false);
    return this.write([{ kind: 'moveWindowHere', displayId }], this.activity!.begin([]));
  }
  switchInputSource(): Promise<boolean> {
    const platform = this.runtime.platform ?? process.platform;
    if (this.privacyPaused || (platform !== 'darwin' && platform !== 'win32'))
      return Promise.resolve(false);
    if (!this.child && !this.windows) return Promise.resolve(false);
    return this.write([{ kind: 'switchInputSource' }], this.activity!.begin([]));
  }
  input(events: DesktopInput[], sequence?: number, displayId?: string): void | Promise<boolean> {
    if (this.privacyPaused) return;
    if ((this.runtime.platform ?? process.platform) === 'linux' && !this.linuxX11) {
      if (!this.child) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
      this.checkX11Geometry();
      let pending: DesktopInput[] = [];
      let delivered: Promise<boolean> | undefined;
      const flush = () => {
        if (pending.length && this.child)
          delivered = this.write(pending, this.activity!.begin(pending));
        pending = [];
      };
      for (const event of events) {
        if (event.kind !== 'text') {
          pending.push(
            (event.kind === 'move' || event.kind === 'button') && this.linuxPoint
              ? { ...event, ...this.linuxPoint(event.x, event.y) }
              : event,
          );
          continue;
        }
        flush();
        const chars = Array.from(event.text);
        if (this.x11Geometry && chars.length)
          this.write([{ kind: 'text-check', text: event.text }], this.activity!.begin([]));
        for (let i = 0, chunk = this.x11Geometry ? 1 : 256; i < chars.length; i += chunk) {
          pending = [{ kind: 'text', text: chars.slice(i, i + chunk).join('') }];
          flush();
        }
      }
      flush();
      return delivered;
    }
    if (this.window) {
      if (!this.child) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
      if (events.length) return this.write(events, this.activity!.begin(events));
      return;
    }
    const targetDisplayId = displayId ?? this.displayId;
    const display = screen.getAllDisplays().find((item) => String(item.id) === targetDisplayId);
    if (!display || (!this.child && !this.windows && !this.linuxX11)) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
    if (events.length === 0) return;
    const batch = this.activity!.begin(events);
    const points: { x: number; y: number }[] = [];
    const native = events.map((event) => {
      if (event.kind !== 'move' && event.kind !== 'button') return event;
      const point = {
        x: Math.round(display.bounds.x + event.x * (display.bounds.width - 1)),
        y: Math.round(display.bounds.y + event.y * (display.bounds.height - 1)),
      };
      points.push(point);
      const mapped = process.platform === 'win32' ? screen.dipToScreenPoint(point) : point;
      return { ...event, ...mapped };
    });
    if (process.platform === 'win32') this.windowsEditable.record(targetDisplayId, events, native);
    return this.write(
      this.followingDisplay && this.leaseDisplays.size <= 1 && sequence !== undefined
        ? native.map((event) => ({ ...event, windowSequence: sequence }))
        : native,
      batch,
      points,
      events.some((event) => event.kind === 'scroll'),
    );
  }
  private finishCaptionDrag(point?: { x: number; y: number }): void {
    if (!this.captionArmed) return;
    this.captionArmed = false;
    this.setRemoteCaptionDrag?.(false, point);
  }
  private checkX11Geometry(): void {
    if (
      this.x11Geometry &&
      this.x11Layout &&
      x11LayoutSignature(screen.getAllDisplays()) !== this.x11Layout
    )
      throw new Error('DESKTOP_DISPLAY_MISSING');
  }
  private write(
    events: unknown[],
    batch?: { ready: Promise<void>; complete: () => void },
    points: { x: number; y: number }[] = [],
    wheel = false,
  ): Promise<boolean> {
    const child = this.child;
    const line = encodeNativeJsonLine(events);
    const connection = this.windows;
    const linuxX11 = this.linuxX11;
    const bytes = Buffer.byteLength(line);
    const queueLimit = this.x11Geometry ? 262_144 : 32_768;
    if (this.queuedBytes + bytes > queueLimit || (!linuxX11 && !connection && (!child || child.stdin.destroyed))) {
      batch?.complete();
      this.finishCaptionDrag();
      this.onFailure();
      return Promise.resolve(false);
    }
    this.queuedBytes += bytes;
    const generation = this.generation;
    const send = async () => {
      if (generation !== this.generation) return false;
      let applied = true;
      this.writing = this.writing.then(async () => {
        if (generation !== this.generation) return;
        const settled =
          points.length || wheel
            ? this.onPointer?.(wheel ? [screen.getCursorScreenPoint(), ...points] : points)
            : undefined;
        try {
          this.checkX11Geometry();
          let finalPoint: { x: number; y: number } | undefined;
          if (this.setRemoteCaptionDrag && (this.runtime.platform ?? process.platform) === 'win32') {
            for (const event of events as DesktopInput[]) {
              if (event.kind === 'release') {
                this.finishCaptionDrag();
                finalPoint = undefined;
              } else if (event.kind === 'button' && event.button === 0) {
                if (event.down) {
                  this.captionArmed = true;
                  this.setRemoteCaptionDrag(true);
                  finalPoint = undefined;
                } else {
                  finalPoint = { x: event.x, y: event.y };
                }
              }
            }
          }
          if (linuxX11) {
            linuxX11.input(events as DesktopInput[]);
            await linuxX11.settled();
          } else if (connection) {
            const reply = await connection.request(line.slice(0, -1));
            if (reply === 'unswitched\n') applied = false;
            else if (reply !== 'ok\n') throw new Error('DESKTOP_INPUT_UNAVAILABLE');
          } else {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => finish(new Error('DESKTOP_INPUT_TIMEOUT')), 10_000);
              const finish = (error?: Error, success = true) => {
                applied = success;
                clearTimeout(timer);
                if (this.acknowledge === finish) this.acknowledge = null;
                if (error) reject(error);
                else resolve();
              };
              this.acknowledge = finish;
              child!.stdin.write(line, (error) => {
                if (error) finish(error);
              });
            });
          }
          if (generation === this.generation && finalPoint)
            this.finishCaptionDrag(applied ? finalPoint : undefined);
        } finally {
          settled?.();
        }
      });
      await this.writing;
      return applied && generation === this.generation;
    };
    return (batch ? batch.ready.then(send) : send())
      .catch(() => {
        if (generation === this.generation) {
          this.finishCaptionDrag();
          this.onFailure();
        }
        return false;
      })
      .finally(() => {
        batch?.complete();
        if (generation === this.generation) this.queuedBytes -= bytes;
      });
  }
  async release(): Promise<void> {
    this.stop();
    await this.stopping;
  }
  async pauseForPrivacy(): Promise<() => Promise<void>> {
    if (!this.child && !this.windows && !this.linuxX11) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
    const displayId = this.displayId;
    const window = this.window ?? undefined;
    const savedLeases = new Map(this.leaseDisplays);
    this.stop();
    for (const [lease, id] of savedLeases) this.pausedLeaseDisplays.set(lease, id);
    this.activity = new HumanDesktopInput();
    this.activity.holdUntilExit();
    this.privacyPaused = true;
    this.privacyDialogPaused = true;
    const generation = this.generation;
    await this.stopping;
    return async () => {
      if (generation !== this.generation || !this.privacyDialogPaused) return;
      const leasesToRestore = new Map(this.pausedLeaseDisplays);
      this.privacyDialogPaused = false;
      this.pausedLeaseDisplays.clear();
      if (savedLeases.size > 0 && leasesToRestore.size === 0) {
        this.stop();
        return;
      }
      const restoreDisplayId =
        displayId && [...leasesToRestore.values()].includes(displayId)
          ? displayId
          : leasesToRestore.values().next().value ?? displayId;
      try {
        await this.startInternal(
          restoreDisplayId,
          window,
          undefined,
          leasesToRestore.size > 0 ? leasesToRestore : undefined,
        );
      } catch (error) {
        if (!(error instanceof Error && error.message === 'DESKTOP_LEASE_EXPIRED'))
          this.onFailure();
      }
    };
  }
  stop(lease?: string, displayId?: string): void {
    if (lease !== undefined) {
      for (const token of this.pendingSwitches) {
        if (token.lease === lease) token.cancelled = true;
      }
      let hadPendingStart = false;
      for (const token of this.pendingStarts) {
        if (token.leases?.delete(lease)) {
          hadPendingStart = true;
          if (token.leases.size === 0) token.cancelled = true;
        }
      }
      if (this.privacyDialogPaused) {
        const hadPaused = this.pausedLeaseDisplays.delete(lease);
        if (this.pausedLeaseDisplays.size > 0) return;
        if (this.starting && !this.startingToken?.cancelled) return;
        if (!hadPaused && !hadPendingStart && (this.child || this.windows || this.linuxX11 || this.starting)) {
          return;
        }
      } else {
        const hadLease = this.leaseDisplays.delete(lease);
        if (this.leaseDisplays.size > 0) {
          if (displayId && this.displayId === displayId) {
            this.displayId = this.leaseDisplays.values().next().value ?? this.displayId;
          }
          if (
            hadLease &&
            this.startedReady &&
            !this.privacyPaused &&
            (this.child || this.windows || this.linuxX11)
          ) {
            void this.write([{ kind: 'release' }]);
          }
          return;
        }
        if (this.starting && !this.startingToken?.cancelled) return;
        if (!hadLease && !hadPendingStart && (this.child || this.windows || this.linuxX11 || this.starting)) {
          return;
        }
      }
      this.resetHost(false);
      return;
    }
    this.resetHost(true);
  }
  private resetHost(cancelAllPending: boolean): void {
    for (const token of this.pendingSwitches) token.cancelled = true;
    if (cancelAllPending) {
      for (const token of this.pendingStarts) token.cancelled = true;
    }
    this.leaseDisplays.clear();
    this.pausedLeaseDisplays.clear();
    this.startedReady = false;
    this.starting = null;
    this.startingToken = null;
    this.windowsEditable.reset();
    this.generation++;
    this.finishCaptionDrag();
    this.followingDisplay = false;
    this.privacyPaused = false;
    this.privacyDialogPaused = false;
    this.window = null;
    this.x11Geometry = null;
    this.x11Layout = null;
    this.acknowledge?.(new Error('DESKTOP_LEASE_EXPIRED'));
    const linuxX11 = this.linuxX11;
    this.linuxX11 = null;
    const windows = this.windows;
    const writing = this.writing;
    this.windows = null;
    this.queuedBytes = 0;
    this.writing = Promise.resolve();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    const child = this.child;
    this.child = null;
    const activity = this.activity;
    activity?.holdUntilExit();
    const release = () => activity?.release();
    this.activity = null;
    if (child) {
      this.stopping = new Promise<void>((resolve) => {
        const finish = () => {
          release?.();
          resolve();
        };
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) finish();
        else {
          child.once('close', finish);
        }
      });
      child.stdin.end('[{"kind":"release"}]\n');
      const timer = setTimeout(() => child.kill(), 1500);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    } else if (linuxX11) {
      this.stopping = linuxX11.stop().finally(release);
    } else if (windows) {
      this.stopping = (async () => {
        try {
          await writing;
          if ((await windows.request('[{"kind":"release"}]')) !== 'ok\n')
            throw new Error('DESKTOP_INPUT_UNAVAILABLE');
        } catch {
          windows.close();
          await new Promise<void>((resolve) => setTimeout(resolve, 6500));
        } finally {
          windows.close();
          release();
        }
      })();
    } else release?.();
  }
}

export async function isEditableDesktopPoint(
  displayId: string,
  x: number,
  y: number,
  window?: { windowId: number; pid: number },
): Promise<boolean> {
  if (window) {
    try {
      const { stdout } = await exec(await resolveBinary(), ['--editable-in-window',
        String(window.windowId), String(window.pid), String(x), String(y),
      ], { timeout: 1200, maxBuffer: 128 });
      return stdout.trim() === 'editable';
    } catch {
      return false;
    }
  }
  const display = screen.getAllDisplays().find((item) => String(item.id) === displayId);
  if (!display) return false;
  const { bounds } = display;
  try {
    const { stdout } = await exec(await resolveBinary(), ['--editable-at',
      String(Math.round(bounds.x + x * (bounds.width - 1))),
      String(Math.round(bounds.y + y * (bounds.height - 1))),
    ], { timeout: 1200, maxBuffer: 128 });
    return stdout.trim() === 'editable';
  } catch {
    return false;
  }
}

async function x11ModeTarget(displays: readonly X11DisplayLike[], displayId: string) {
  try {
    return await resolveX11PhysicalTarget(displays, displayId, {
      primaryDisplayId: screen.getPrimaryDisplay?.()?.id,
    });
  } catch {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
}

function x11ModesToDip(
  modes: readonly RemoteDesktopDisplayMode[],
  display: { scaleFactor: number; size?: { width: number; height: number } },
): RemoteDesktopDisplayMode[] {
  const scale = display.scaleFactor;
  if (!Number.isFinite(scale) || scale <= 0 || scale === 1) return [...modes];
  return modes.map((mode) => {
    const width = Math.max(1, Math.round(mode.width / scale));
    const height = Math.max(1, Math.round(mode.height / scale));
    if (
      mode.current &&
      display.size &&
      Number.isInteger(display.size.width) &&
      Number.isInteger(display.size.height) &&
      Math.abs(width - display.size.width) <= 1 &&
      Math.abs(height - display.size.height) <= 1
    ) {
      return { ...mode, width: display.size.width, height: display.size.height };
    }
    return { ...mode, width, height };
  });
}

const windowsDisplayModes = new WindowsDisplayModesManager(() =>
  resolveBinary().catch(() => null),
);

export function windowsPhysicalRectForDisplay(display: {
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor?: number;
}): WindowsDisplayRect {
  if (typeof screen.dipToScreenRect === 'function') {
    const rect = screen.dipToScreenRect(null, display.bounds);
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
  }
  const scale =
    typeof display.scaleFactor === 'number' &&
    Number.isFinite(display.scaleFactor) &&
    display.scaleFactor > 0
      ? display.scaleFactor
      : 1;
  return {
    x: Math.round(display.bounds.x * scale),
    y: Math.round(display.bounds.y * scale),
    width: Math.round(display.bounds.width * scale),
    height: Math.round(display.bounds.height * scale),
  };
}

function windowsPhysicalRect(displayId: string): WindowsDisplayRect | null {
  const display = screen.getAllDisplays().find(({ id }) => String(id) === displayId);
  return display ? windowsPhysicalRectForDisplay(display) : null;
}

export async function windowsDisplayModesAvailable(): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  return windowsDisplayModes.available();
}

export function clearSavedWindowsDisplayMode(displayId: string): void {
  windowsDisplayModes.clearSaved(displayId);
}

export async function waitForWindowsDisplay(
  displayId: string,
  expected: { width: number; height: number } | undefined,
  beforeChange: () => void,
  options: { requirePresent?: boolean } = {},
): Promise<void> {
  await waitForWindowsDisplayRect(
    () => windowsPhysicalRect(displayId),
    expected,
    beforeChange,
    options,
  );
}

export async function readDesktopDisplayModes(
  displayId: string,
): Promise<RemoteDesktopDisplayMode[]> {
  if (process.platform === 'linux') {
    if (GNOME_DISPLAY.test(displayId)) return readGnomeDisplayModes(displayId);
    const displays = screen.getAllDisplays();
    const display = displays.find(({ id }) => String(id) === displayId);
    if (isX11Desktop() && display) {
      const modes = await linuxX11Modes.read(await x11ModeTarget(displays, displayId));
      return x11ModesToDip(modes, display);
    }
    return readLinuxDisplayModes(displayId);
  }
  if (process.platform === 'win32') {
    return windowsDisplayModes.read(displayId, windowsPhysicalRect(displayId));
  }
  if (process.platform !== 'darwin' || !/^[0-9]{1,10}$/.test(displayId))
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  const { stdout } = await exec(await resolveBinary(), ['--display-modes', displayId], {
    timeout: 5000,
    maxBuffer: 64_000,
  });
  const modes = JSON.parse(stdout) as RemoteDesktopDisplayMode[];
  if (
    !Array.isArray(modes) ||
    modes.length > 256 ||
    !modes.every(
      (mode) =>
        typeof mode.id === 'string' &&
        /^[0-9]{1,10}$/.test(mode.id) &&
        Number.isInteger(mode.width) &&
        mode.width > 0 &&
        Number.isInteger(mode.height) &&
        mode.height > 0 &&
        typeof mode.current === 'boolean' &&
        (mode.native === undefined || typeof mode.native === 'boolean'),
    )
  )
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  return modes;
}
let changingResolution = false;
const savedX11RestoreOutputs = new Map<string, X11RestorableOutput>();

export function clearSavedX11DisplayMode(displayId: string): void {
  savedX11RestoreOutputs.delete(displayId);
}

export async function setDesktopDisplayMode(
  displayId: string,
  modeId: string,
  beforeChange: () => void,
  restoringOriginal = false,
  temporary = false,
): Promise<void> {
  if (changingResolution) throw new Error('DESKTOP_DISPLAY_BUSY');
  changingResolution = true;
  try {
    if (process.platform === 'linux') {
      if (GNOME_DISPLAY.test(displayId))
        return await setGnomeDisplayMode(displayId, modeId, beforeChange, {
          restoringOriginal,
          temporary,
        });
      const displays = screen.getAllDisplays();
      const onX11 = isX11Desktop();
      if (onX11 && displays.some(({ id }) => String(id) === displayId)) {
        const saved = savedX11RestoreOutputs.get(displayId);
        if (saved && !(await saved.sameDisplay())) {
          savedX11RestoreOutputs.delete(displayId);
        }
        if (restoringOriginal) {
          const activeSaved = savedX11RestoreOutputs.get(displayId);
          if (activeSaved && activeSaved.originalModeId === modeId) {
            await linuxX11Modes.setOutput(activeSaved.outputName, modeId, beforeChange);
            savedX11RestoreOutputs.delete(displayId);
            return;
          }
          if (activeSaved) savedX11RestoreOutputs.delete(displayId);
          await linuxX11Modes.set(await x11ModeTarget(displays, displayId), modeId, beforeChange);
          return;
        }
        await linuxX11Modes.set(
          await x11ModeTarget(displays, displayId),
          modeId,
          beforeChange,
          temporary
            ? (resolved) => {
                const existing = savedX11RestoreOutputs.get(displayId);
                if (!existing || existing.outputName !== resolved.outputName) {
                  savedX11RestoreOutputs.set(displayId, resolved);
                }
              }
            : () => {
                savedX11RestoreOutputs.delete(displayId);
              },
        );
        return;
      }
      if (onX11) savedX11RestoreOutputs.delete(displayId);
      return await setLinuxDisplayMode(displayId, modeId, beforeChange);
    }
    if (process.platform === 'win32') {
      return await windowsDisplayModes.set(
        displayId,
        windowsPhysicalRect(displayId),
        modeId,
        beforeChange,
        { restoringOriginal, temporary },
      );
    }
    if (
      process.platform !== 'darwin' ||
      !/^[0-9]{1,10}$/.test(displayId) ||
      !/^[0-9]{1,10}$/.test(modeId)
    )
      throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    if (!restoringOriginal) {
      const modes = await readDesktopDisplayModes(displayId);
      if (!modes.some((mode) => mode.id === modeId))
        throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    }
    const binary = await resolveBinary();
    beforeChange();
    await exec(binary, ['--display-mode', displayId, modeId], { timeout: 5000, maxBuffer: 1024 });
  } finally {
    changingResolution = false;
  }
}

export async function readDesktopClipboardVersion(portable = false): Promise<string> {
  if (process.platform === 'linux') return linuxClipboardVersion();
  if (process.platform !== 'darwin' && process.platform !== 'win32')
    throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
  try {
    const { stdout } = await exec(
      await resolveBinary(),
      [
        portable && process.platform === 'darwin'
          ? '--clipboard-content-version'
          : '--clipboard-version',
      ],
      {
        timeout: 2000,
        maxBuffer: 128,
        windowsHide: true,
      },
    );
    const version = stdout.trim();
    if (!/^[0-9]+$/.test(version)) throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
    return version;
  } catch (error) {
    if (
      portable &&
      process.platform === 'darwin' &&
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 3
    )
      throw new Error('CLIPBOARD_UNSUPPORTED');
    throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
  }
}

export async function readDesktopSelection(portable = false): Promise<string> {
  if (process.platform === 'linux') return linuxSelection();
  try {
    const { stdout } = await exec(
      await resolveBinary(),
      [portable ? '--clipboard-content-selection' : '--clipboard-selection'],
      {
        timeout: 3000,
        maxBuffer: 128_000,
        windowsHide: true,
      },
    );
    const value: unknown = JSON.parse(stdout);
    if (
      !value ||
      typeof value !== 'object' ||
      !('text' in value) ||
      typeof value.text !== 'string' ||
      value.text.length > 16_384
    )
      throw new Error('INVALID_SELECTION');
    return value.text;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 3)
      throw new Error('DESKTOP_CLIPBOARD_PROTECTED');
    if (error && typeof error === 'object' && 'code' in error && error.code === 4)
      throw new Error('CLIPBOARD_TOO_LONG');
    throw new Error('DESKTOP_CLIPBOARD_COPY_FAILED');
  }
}
