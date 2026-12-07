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
import type { DesktopBiometry } from '../../shared/awayGuard';
import { probeBiometry } from './biometryProbe';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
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
  type WindowsDesktopConnection,
} from './windowsHost';

const exec = promisify(execFile);
const log = createLogger('remote-desktop:input');
const inputBinaryName = () =>
  process.platform === 'darwin' ? 'cindy-macos-desktop-input' : 'cindy-windows-desktop-input.exe';
let build: Promise<string> | null = null;
async function resolveBinary(): Promise<string> {
  if (process.platform === 'linux') return resolveLinuxInputBinary();
  if (app.isPackaged)
    return path.join(process.resourcesPath, 'tools', 'remote-desktop', inputBinaryName());
  if (process.platform === 'darwin') {
    // Personal source releases run writable JS, but their input helper is sealed
    // inside the stable signed shell. Never silently replace it with a cache build.
    let personal: { capabilities?: { desktopInput?: boolean } } | undefined;
    try {
      personal = JSON.parse(
        await fs.readFile(path.join(app.getAppPath(), 'resources/personal-native.json'), 'utf8'),
      );
    } catch {
      /* Ordinary source checkout, or legacy personal runtime. */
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
      digest.update(await fs.readFile(path.join(sourceRoot, '.cargo', 'config.toml')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'desktop.rs')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'privacy.rs')));
      digest.update(await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'verify.rs')));
      digest.update(
        await fs.readFile(path.join(sourceRoot, 'windows-input', 'src', 'selection.rs')),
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
      /* build this source version */
    }
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${binary}.${process.pid}.tmp`;
    if (process.platform === 'darwin') {
      // Only source-mode Electron uses this build. Packaged helpers always use
      // Apple's signing identity check; no runtime flag can downgrade it.
      const buildDirectory = await fs.mkdtemp(path.join(directory, 'compile-'));
      try {
        const main = path.join(buildDirectory, 'main.swift');
        const program = (callerSource + '\n' + (await fs.readFile(source, 'utf8'))).replace(
          '"DESKTOP_INPUT_DEVELOPMENT_EXECUTABLE"',
          JSON.stringify(Buffer.from(process.execPath).toString('base64')),
        );
        await fs.writeFile(main, program);
        // The linked Info.plist names Cindy in the owner-verification prompt.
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
      const manifest = path.join(sourceRoot, 'windows-input', 'Cargo.toml');
      await exec(
        'cargo',
        [
          'build',
          '--release',
          '--locked',
          '--config',
          path.join(sourceRoot, '.cargo', 'config.toml'),
          '--manifest-path',
          manifest,
          '--target-dir',
          path.join(directory, 'build'),
        ],
        { timeout: 180_000 },
      );
      await fs.copyFile(path.join(directory, 'build', 'release', inputBinaryName()), temporary);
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

const OWNER_PROMPT_BUNDLE = 'CindyOwnerPrompt.app';
const OWNER_PROMPT_EXECUTABLE = 'cindy-owner-prompt';
const ownerPromptPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>${OWNER_PROMPT_EXECUTABLE}</string>
<key>CFBundleIdentifier</key><string>app.cindy.owner-prompt</string>
<key>CFBundleName</key><string>Cindy</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>
`;

let ownerPromptApp: Promise<string> | null = null;
/**
 * The helper that hosts the owner's Touch ID control in a window of its own.
 * macOS only completes the embedded-UI handshake for a bundled process, and the binary
 * must not carry its own `__info_plist` (that section wins over the bundle's and turns the
 * process back into a background one). Development compiles this copy; packaged builds
 * ship a signed bundle next to the input helper.
 */
export async function resolveOwnerPromptApp(): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  ownerPromptApp ??= buildOwnerPromptApp().catch((error) => {
    ownerPromptApp = null;
    throw error;
  });
  return ownerPromptApp;
}

async function buildOwnerPromptApp(): Promise<string> {
  // Directly under Contents/: the helper's own caller check walks five levels up to find
  // the enclosing app, and a deeper bundle would land on the wrapper instead.
  const shipped = path.join(
    path.resolve(process.resourcesPath, '..'),
    OWNER_PROMPT_BUNDLE,
    'Contents',
    'MacOS',
    OWNER_PROMPT_EXECUTABLE,
  );
  if (app.isPackaged) {
    await fs.access(shipped);
    return shipped;
  }
  const sourceRoot = path.join(app.getAppPath(), 'native', 'remote-desktop');
  const source = path.join(sourceRoot, 'macos-input.swift');
  const callerSource = await fs.readFile(
    path.resolve(
      app.getAppPath(),
      '../../packages/remote-credentials-native/Sources/DesktopNativeCaller/DesktopNativeCaller.swift',
    ),
    'utf8',
  );
  const digest = createHash('sha256')
    .update(await fs.readFile(source))
    .update(callerSource)
    .update(process.execPath)
    .update(process.arch)
    .update('owner-prompt-v2')
    .digest('hex');
  const directory = path.join(app.getPath('userData'), 'remote-desktop', 'native', digest);
  const bundle = path.join(directory, OWNER_PROMPT_BUNDLE);
  const executable = path.join(bundle, 'Contents', 'MacOS', OWNER_PROMPT_EXECUTABLE);
  try {
    await fs.access(executable);
    return executable;
  } catch {
    /* build it below */
  }
  await fs.mkdir(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
  const main = path.join(directory, 'main.swift');
  const program = (callerSource + '\n' + (await fs.readFile(source, 'utf8'))).replace(
    '"DESKTOP_INPUT_DEVELOPMENT_EXECUTABLE"',
    JSON.stringify(Buffer.from(process.execPath).toString('base64')),
  );
  await fs.writeFile(main, program);
  const temporary = `${executable}.${process.pid}.tmp`;
  try {
    await exec('swiftc', ['-D', 'DESKTOP_INPUT_DEVELOPMENT', main, '-O', '-o', temporary], {
      timeout: 120_000,
    });
  } finally {
    await fs.rm(main, { force: true });
  }
  await fs.rename(temporary, executable);
  await fs.writeFile(path.join(bundle, 'Contents', 'Info.plist'), ownerPromptPlist);
  await exec('codesign', ['-s', '-', '--force', bundle], { timeout: 30_000 });
  return executable;
}

let biometry: DesktopBiometry | null = null;
/**
 * Which biometry this Mac offers, named the way Apple does (Touch ID / Face ID / Optic
 * ID). Only `LAContext.biometryType` comes back; nothing about the owner is read. Cached
 * for the process, and asked again after a failed read (a helper that predates
 * `--biometry` fails fast now, so asking again costs milliseconds).
 */
export async function readDesktopBiometry(): Promise<DesktopBiometry> {
  if (process.platform !== 'darwin') return 'none';
  if (biometry) return biometry;
  const binary = await resolveBinary().catch(() => null);
  if (!binary) return 'none';
  const word = await probeBiometry(binary);
  if (word) biometry = word;
  return biometry ?? 'none';
}

type DesktopLockState = 'locked' | 'unlocked' | 'unavailable';
async function probeDesktopLockState(): Promise<DesktopLockState> {
  try {
    const { stdout } = await exec(await resolveBinary(), ['--lock-state'], {
      timeout: 5000,
      maxBuffer: 1024,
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

export async function readDesktopInputPermission(
  operation: 'accessibility' | 'postEvents' = 'accessibility',
): Promise<DesktopPermissionStatus> {
  return (await readDesktopInputAccess(operation)).status;
}

/**
 * `chosenAppsOnly`: macOS 27.3 lets this Cindy control only the apps the person
 * chose. Remote keyboard and mouse are system-wide, and macOS drops them unless
 * every app is allowed, so the status stays `missing`; the flag only lets local
 * settings say why. It is never part of a device-link permission reply.
 */
export async function readDesktopInputAccess(
  operation: 'accessibility' | 'postEvents' = 'accessibility',
): Promise<{ status: DesktopPermissionStatus; chosenAppsOnly?: true }> {
  if (process.platform !== 'darwin') return { status: 'notRequired' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A cold dev build must prepare the helper too; preparation does not prompt.
    // Bound this caller's wait below the remote channel budget. A slow build
    // stays shared in resolveBinary so later polls reuse it instead of restarting.
    const binary = await Promise.race([
      resolveBinary(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('DESKTOP_INPUT_PREPARING')), 5000);
      }),
    ]);
    // Only --request-permission may open the macOS authorization UI. A helper
    // older than `--scope` ignores it and answers ready/permission as before.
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
  let stdout = '';
  try {
    // macOS tries the system lock, then the shortcut: about 5 s at worst.
    ({ stdout } = await exec(binary, ['--lock-screen'], { timeout: 7000, maxBuffer: 1024, signal }));
  } catch (error) {
    stdout = String((error as { stdout?: unknown }).stdout ?? '');
  }
  if (stdout.trim() === 'locked') return;
  // Only the helper's fixed word is logged (session, caller, permission, timeout).
  const reason = /^lock-failed ([a-z-]{1,16})$/m.exec(stdout)?.[1] ?? (signal.aborted ? 'aborted' : 'unknown');
  log.warn('screen lock not confirmed', { reason });
  throw new Error('DESKTOP_LOCK_FAILED');
}

/**
 * Asks the system to verify this computer's owner (macOS Touch ID / password, Windows
 * Hello / PIN), only when the privacy screen could not lock it
 * (docs/product-rules/privacy-screen.md). The prompt belongs to the OS: no credential
 * reaches Cindy, only the result. `window` is the native handle Windows anchors its
 * prompt to. Unsupported elsewhere.
 */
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
    // The owner may take a while to reach the prompt; it is not retried automatically.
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
  operation: 'accessibility' | 'postEvents' = 'accessibility',
): Promise<boolean> {
  if (process.platform !== 'darwin') return true;
  const binary = await resolveBinary();
  if (!isCurrent()) return false;
  const args = ['--request-permission'];
  if (operation === 'postEvents') args.push('--post-events');
  const { stdout } = await exec(binary, args, { timeout: 5000, maxBuffer: 1024, signal });
  return stdout.trim() === 'ready';
}

export class DesktopInputHost {
  private linuxX11: LinuxDesktopInput | null = null;
  private windows: WindowsDesktopConnection | null = null;
  private queuedBytes = 0;
  private writing = Promise.resolve();
  private child: ChildProcessWithoutNullStreams | null = null;
  private activity: HumanDesktopInput | null = null;
  private acknowledge: ((error?: Error) => void) | null = null;
  private displayId = '';
  private generation = 0;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private stopping: Promise<void> = Promise.resolve();
  private privacyPaused = false;
  private x11Geometry: string[] | null = null;
  private x11Layout: string | null = null;
  private linuxPoint: ((x: number, y: number) => { x: number; y: number }) | null = null;
  /** 代输入 live view: the helper confines input to this window and maps 0–1 fractions itself. */
  private window: { windowId: number; pid: number } | null = null;
  constructor(
    private readonly onFailure: () => void,
    private readonly runtime: {
      platform?: NodeJS.Platform;
      openLinuxInput?: typeof openLinuxDesktopInput;
      resolveBinary(): Promise<string>;
      spawn(binary: string, args?: string[]): ChildProcessWithoutNullStreams;
    } = {
      resolveBinary,
      spawn: (binary: string, args: string[] = []) =>
        spawn(binary, args, { stdio: 'pipe', windowsHide: true }),
    },
    /** The whole-display pointer positions (global DIP) of one batch, reported as that
     * batch starts its native injection, i.e. after every earlier batch has finished.
     * The returned callback runs once the batch has finished (or failed) injecting. */
    private readonly onPointer?: (points: { x: number; y: number }[]) => (() => void) | void,
  ) {}
  async start(displayId: string, window?: { windowId: number; pid: number }): Promise<void> {
    this.stop();
    const platform = this.runtime.platform ?? process.platform;
    if (platform !== 'darwin' && platform !== 'win32' && platform !== 'linux')
      throw new Error('DESKTOP_INPUT_UNSUPPORTED');
    const cloudX11 = platform === 'linux' && !process.env.WAYLAND_DISPLAY && (!!getInstanceConfig() || !!this.runtime.openLinuxInput);
    // Only the macOS helper can keep input inside one window.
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
    // The managed cloud desktop keeps its guarded X11 adapter instead of XTest.
    const x11 = platform === 'linux' && !cloudX11 && isX11Desktop(platform);
    // GNOME's RemoteDesktop session maps normalized points onto its monitor stream.
    const gnome = platform === 'linux' && !x11 && !cloudX11 && GNOME_DISPLAY.test(displayId);
    if (
      platform === 'linux' &&
      !x11 &&
      !cloudX11 &&
      !gnome &&
      displayId !== WAYLAND_DISPLAY_ID &&
      !/^hyprland:[A-Za-z0-9_.-]{1,80}$/.test(displayId)
    )
      throw new Error('DESKTOP_DISPLAY_MISSING');
    // A replacement helper is not usable until its ready handshake completes.
    // In particular, canceling a privacy confirmation must keep dropping input
    // throughout teardown, binary preparation and startup, without losing control.
    this.privacyPaused = true;
    const generation = this.generation;
    await this.stopping;
    if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
    this.activity = new HumanDesktopInput();
    try {
      if (cloudX11) {
        const connection = await (this.runtime.openLinuxInput ?? openLinuxDesktopInput)(displayId, () => {
          if (generation === this.generation) this.onFailure();
        });
        if (generation !== this.generation) { await connection.stop(); throw new Error('DESKTOP_LEASE_EXPIRED'); }
        this.linuxX11 = connection;
        this.displayId = displayId;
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
        if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (x11LayoutSignature(screen.getAllDisplays()) !== layout)
          throw new Error('DESKTOP_DISPLAY_MISSING');
        this.x11Geometry = geometry;
        this.x11Layout = layout;
      } else {
        this.x11Geometry = null;
        this.x11Layout = null;
      }
      if (platform === 'linux' && !x11 && !gnome && displayId !== WAYLAND_DISPLAY_ID) {
        this.linuxPoint = linuxInputMapping(await linuxMonitors(), displayId);
        if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
      } else this.linuxPoint = null;
      if (
        platform === 'win32' &&
        !this.runtime.platform &&
        (await readWindowsDesktopSupport()) === 'ready'
      ) {
        if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
        const connection = await openWindowsDesktopConnection({ mode: 'input' });
        if (generation !== this.generation) {
          connection.close();
          throw new Error('DESKTOP_LEASE_EXPIRED');
        }
        this.windows = connection;
        this.displayId = displayId;
        this.heartbeat = setInterval(() => this.write([]), 2000);
        this.privacyPaused = false;
        return;
      }
      const binary = await this.runtime.resolveBinary();
      if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
      const child = window
        ? this.runtime.spawn(binary, ['--window', String(window.windowId), String(window.pid)])
        : this.runtime.spawn(
            binary,
            this.x11Geometry
              ? ['--x11', ...this.x11Geometry]
              : gnome
                ? ['--gnome', displayId.slice('gnome:'.length)]
                : [],
          );
      this.child = child;
      this.displayId = displayId;
      this.window = window ? { windowId: window.windowId, pid: window.pid } : null;
      child.stderr.resume(); // never log typed text or protocol payloads
      child.stdin.on('error', () => {
        if (this.child === child) this.onFailure();
      });
      child.on('exit', () => {
        if (this.child === child) this.onFailure();
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('DESKTOP_INPUT_UNAVAILABLE')), 8000);
        let text = '';
        const finish = (error?: Error) => {
          clearTimeout(timer);
          child.stdout.off('data', receive);
          if (error) reject(error);
          else resolve();
        };
        const receive = (data: Buffer) => {
          text += data.toString();
          if (text.includes('\n'))
            finish(
              text.startsWith('ready')
                ? undefined
                : new Error(
                    platform === 'win32'
                      ? 'DESKTOP_INPUT_UNAVAILABLE'
                      : 'DESKTOP_ACCESSIBILITY_REQUIRED',
                  ),
            );
        };
        child.stdout.on('data', receive);
        child.once('error', () => finish(new Error('DESKTOP_INPUT_UNAVAILABLE')));
        child.once('exit', () => finish(new Error('DESKTOP_INPUT_UNAVAILABLE')));
      });
      if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
      let output = '';
      child.stdout.on('data', (data: Buffer) => {
        if (this.child !== child) return;
        output += data.toString();
        while (output.includes('\n')) {
          const end = output.indexOf('\n');
          const line = output.slice(0, end).trim();
          output = output.slice(end + 1);
          if (line === 'ok') this.acknowledge?.();
          else {
            this.acknowledge?.(new Error('DESKTOP_INPUT_UNAVAILABLE'));
            this.onFailure();
          }
        }
      });
      this.heartbeat = setInterval(() => this.write([]), 2000);
      this.privacyPaused = false;
    } catch (error) {
      if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
      this.stop();
      throw error;
    }
  }
  input(events: DesktopInput[]): void | Promise<boolean> {
    if (this.privacyPaused) return;
    if ((this.runtime.platform ?? process.platform) === 'linux' && !this.linuxX11) {
      if (!this.child) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
      this.checkX11Geometry();
      // Native text is paced for Wayland clients/IMEs. Bound each acknowledged
      // command so long phone pastes cannot exceed the helper heartbeat timeout.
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
        // Preflight the whole logical text on the SAME serialized helper pipe.
        // A refusal rejects this write chain before any per-character command.
        if (this.x11Geometry && chars.length)
          this.write([{ kind: 'text-check', text: event.text }], this.activity!.begin([]));
        // X11 may need two 2 s client fences (preflight + key consumption).
        // One code point per ACK stays below both the 6 s native watchdog and
        // the 10 s parent ACK deadline even for a consistently slow receiver.
        for (let i = 0, chunk = this.x11Geometry ? 1 : 256; i < chars.length; i += chunk) {
          pending = [{ kind: 'text', text: chars.slice(i, i + chunk).join('') }];
          flush();
        }
      }
      flush();
      // Wayland's virtual pointer maps normalized coordinates to the output layout.
      // Writes run in order, so the last one settles after the whole batch.
      return delivered;
    }
    if (this.window) {
      // The helper places fractions on the window's live frame and drops what falls outside.
      if (!this.child) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
      if (events.length) return this.write(events, this.activity!.begin(events));
      return;
    }
    const display = screen.getAllDisplays().find((item) => String(item.id) === this.displayId);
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
    return this.write(
      native,
      batch,
      points,
      events.some((event) => event.kind === 'scroll'),
    );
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
    const line = `${JSON.stringify(events)}\n`;
    const connection = this.windows;
    const linuxX11 = this.linuxX11;
    const bytes = Buffer.byteLength(line);
    // Per-character X11 ACKs add JSON framing to a valid 4096-code-point paste.
    // Bound that queue too, without rejecting one legal paste for its framing.
    const queueLimit = this.x11Geometry ? 262_144 : 32_768;
    if (this.queuedBytes + bytes > queueLimit || (!linuxX11 && !connection && (!child || child.stdin.destroyed))) {
      batch?.complete();
      this.onFailure();
      return Promise.resolve(false);
    }
    this.queuedBytes += bytes;
    const generation = this.generation;
    const send = async () => {
      if (generation !== this.generation) return false;
      this.writing = this.writing.then(async () => {
        if (generation !== this.generation) return;
        // Local-only windows must pass this batch's pointer through for as long as it is
        // being injected, not from when it was queued nor after a fixed delay.
        // A wheel carries no position: it lands on the system cursor as it is when this
        // batch starts, which the local user may have moved since the viewer last did.
        const settled =
          points.length || wheel
            ? this.onPointer?.(wheel ? [screen.getCursorScreenPoint(), ...points] : points)
            : undefined;
        try {
          this.checkX11Geometry(); // Recheck after waiting for earlier native batches.
          if (linuxX11) {
            linuxX11.input(events as DesktopInput[]);
            await linuxX11.settled();
          } else if (connection) {
            if ((await connection.request(line.slice(0, -1))) !== 'ok\n')
              throw new Error('DESKTOP_INPUT_UNAVAILABLE');
          } else {
            // stdin.write completion only proves bytes were queued. Hold ownership
            // until the helper has finished posting the entire native batch.
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => finish(new Error('DESKTOP_INPUT_TIMEOUT')), 10_000);
              const finish = (error?: Error) => {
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
        } finally {
          settled?.();
        }
      });
      await this.writing;
      return generation === this.generation;
    };
    // Waiting for an Agent primitive must not hold up empty native heartbeats.
    return (batch ? batch.ready.then(send) : send())
      .catch(() => {
        if (generation === this.generation) this.onFailure();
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
  /** Drain/release native input before a local-only confirmation gains focus.
   * Restart only this input helper on cancel, never the media session or lease.
   */
  async pauseForPrivacy(): Promise<() => Promise<void>> {
    if (!this.child && !this.windows && !this.linuxX11) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
    const displayId = this.displayId;
    const window = this.window ?? undefined;
    this.stop();
    // The old activity stays owned until native exit. Hold a separate existing
    // activity reservation for the local confirmation, released by stop/start.
    this.activity = new HumanDesktopInput();
    this.activity.holdUntilExit();
    this.privacyPaused = true;
    const generation = this.generation;
    await this.stopping;
    return async () => {
      if (generation !== this.generation) return;
      try {
        await this.start(displayId, window);
      } catch (error) {
        if (!(error instanceof Error && error.message === 'DESKTOP_LEASE_EXPIRED'))
          this.onFailure();
      }
    };
  }
  stop(): void {
    this.generation++;
    this.privacyPaused = false;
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
      // EOF runs native releaseAll; its watchdog also releases on a stalled parent.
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
          // Failed completion: allow the service's 5 s pipe deadline plus
          // 1.2 s worker job-kill deadline before relinquishing ownership.
          await new Promise<void>((resolve) => setTimeout(resolve, 6500));
        } finally {
          windows.close();
          release();
        }
      })();
    } else release?.();
  }
}

/** Fractions use the same global display coordinates as pointer injection. */
export async function isEditableDesktopPoint(displayId: string, x: number, y: number): Promise<boolean> {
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
    // Older signed helpers and apps with unavailable accessibility both keep manual input.
    return false;
  }
}

/** RandR works in X11 pixels; Electron bounds are scaled (e.g. 1920x1080 for a
 * 3840x2160 output at 200%). Carries explicit coordinate space (`normalized` vs
 * `absolute`) so offset multi-monitor setups always target the intended output. */
async function x11ModeTarget(displays: readonly X11DisplayLike[], displayId: string) {
  try {
    return await resolveX11PhysicalTarget(displays, displayId, {
      primaryDisplayId: screen.getPrimaryDisplay?.()?.id,
    });
  } catch {
    throw new Error('DESKTOP_DISPLAY_MODES_UNAVAILABLE');
  }
}

/** Convert RandR physical mode dimensions to Electron DIP logical sizes so
 * resolution waiting, lease geometry, and viewer mode menus share one domain. */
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

/** Native mode IDs come only from this computer's current display enumeration. */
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
/** RandR output identity pinned right before the first temporary X11 mode
 * switch for a displayId, so restoration still targets the exact connector
 * even if the new resolution made non-primary displays ambiguous. */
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
    if (
      process.platform !== 'darwin' ||
      !/^[0-9]{1,10}$/.test(displayId) ||
      !/^[0-9]{1,10}$/.test(modeId)
    )
      throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    // The UI list deduplicates equal-size modes; the saved original may no
    // longer be its preferred entry. Native still validates against ALL modes.
    if (!restoringOriginal) {
      const modes = await readDesktopDisplayModes(displayId);
      if (!modes.some((mode) => mode.id === modeId))
        throw new Error('DESKTOP_DISPLAY_MODE_MISSING');
    }
    const binary = await resolveBinary();
    // Build/enumeration can finish after disconnect, revocation or view-only.
    beforeChange();
    await exec(binary, ['--display-mode', displayId, modeId], { timeout: 5000, maxBuffer: 1024 });
  } finally {
    changingResolution = false;
  }
}

/** Counter only: clipboard text never crosses a helper's stdout/log boundary. */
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
  } catch {
    // execFile/JSON errors can contain stdout. Never propagate selected text in errors.
    throw new Error('DESKTOP_CLIPBOARD_COPY_FAILED');
  }
}
