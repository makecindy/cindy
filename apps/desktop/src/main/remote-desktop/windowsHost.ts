import { app } from 'electron';
import { REMOTE_DESKTOP_OFFER_BUDGET } from '@cindy/device-link';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '../logger';
import type { WindowsDesktopSupport } from '../../shared/remoteDesktop';

const exec = promisify(execFile);
const log = createLogger('remote-desktop:windows');
const requireNative = createRequire(import.meta.url);
const packagedBinary = () =>
  path.join(process.resourcesPath, 'tools', 'remote-desktop', 'cindy-windows-desktop-host.exe');
const packagedAddon = () =>
  path.join(process.resourcesPath, 'tools', 'remote-desktop', 'cindy-windows-desktop-host.node');
const packagedInput = () =>
  path.join(process.resourcesPath, 'tools', 'remote-desktop', 'cindy-windows-desktop-input.exe');
type WindowsDesktopArtifacts = { binary: string; addon: string; input: string };
let build: Promise<WindowsDesktopArtifacts> | null = null;
class WindowsDesktopArtifactsMissing extends Error {
  constructor() {
    super('WINDOWS_DESKTOP_ARTIFACTS_NOT_BUILT');
    this.name = 'WindowsDesktopArtifactsMissing';
  }
}

export function windowsCargoTarget(arch: NodeJS.Architecture = process.arch): string {
  if (arch === 'arm64') return 'aarch64-pc-windows-msvc';
  if (arch === 'x64') return 'x86_64-pc-windows-msvc';
  throw new Error('Unsupported Windows desktop architecture: ' + arch);
}

export async function resolveWindowsCargoExecutable(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  checkAccess: (filePath: string) => Promise<void> = fs.access,
): Promise<string> {
  const roots = [env.USERPROFILE, homeDir].filter(
    (value, index, array): value is string => Boolean(value) && array.indexOf(value) === index,
  );
  for (const root of roots) {
    const candidate = path.join(root, '.cargo', 'bin', 'cargo.exe');
    try {
      await checkAccess(candidate);
      return candidate;
    } catch {
    }
  }
  return 'cargo';
}

async function resolveArtifacts(
  options: { allowBuild?: boolean } = {},
): Promise<WindowsDesktopArtifacts> {
  const allowBuild = options.allowBuild !== false;
  if (app.isPackaged)
    return { binary: packagedBinary(), addon: packagedAddon(), input: packagedInput() };
  if (build) {
    if (!allowBuild) throw new WindowsDesktopArtifactsMissing();
    return build;
  }
  const resolve = async (): Promise<WindowsDesktopArtifacts> => {
    const nativeRoot = path.join(app.getAppPath(), 'native', 'remote-desktop');
    const hostRoot = path.join(nativeRoot, 'windows-host');
    const inputRoot = path.join(nativeRoot, 'windows-input');
    const sourceFiles = [
      'Cargo.toml',
      'Cargo.lock',
      'build.rs',
      'src/capture.rs',
      'src/capture_protocol.rs',
      'src/consent.rs',
      'src/cursor.rs',
      'src/identity.rs',
      'src/gpu_capture.rs',
      'src/lib.rs',
      'src/main.rs',
      'src/naming.rs',
      'src/pipe.rs',
      'src/security.rs',
      'src/service.rs',
      'src/staging.rs',
      'src/win.rs',
    ].map((file) => path.join('windows-host', file));
    sourceFiles.push(
      'windows-cursor.rs',
      'windows-gpu.rs',
      path.join('.cargo', 'config.toml'),
      ...[
        'Cargo.toml',
        'Cargo.lock',
        'src/clipboard.rs',
        'src/desktop.rs',
        'src/display_modes.rs',
        'src/editable.rs',
        'src/main.rs',
        'src/mute.rs',
        'src/privacy.rs',
        'src/standby.rs',
        'src/scroll.rs',
        'src/selection.rs',
        'src/shortcuts.rs',
        'src/verify.rs',
      ].map((file) => path.join('windows-input', file)),
    );
    const installHash = createHash('sha256')
      .update(process.arch)
      .update(path.resolve(app.getAppPath()).toLowerCase())
      .digest('hex');
    const digest = createHash('sha256')
      .update(process.arch)
      .update(path.resolve(app.getAppPath()).toLowerCase());
    for (const file of sourceFiles) {
      digest.update(file);
      digest.update(await fs.readFile(path.join(nativeRoot, file)));
    }
    const sourceHash = digest.digest('hex');
    const installRoot = path.join(
      app.getPath('userData'),
      'remote-desktop',
      'development',
      installHash.slice(0, 32),
    );
    const helperDir = path.join(installRoot, 'resources', 'tools', 'remote-desktop');
    const binary = path.join(helperDir, 'cindy-windows-desktop-host.exe');
    const input = path.join(helperDir, 'cindy-windows-desktop-input.exe');
    const stamp = path.join(installRoot, 'source.sha256');
    const versionedAddon = path.join(
      helperDir,
      `cindy-windows-desktop-host-${sourceHash.slice(0, 16)}.node`,
    );
    const legacyAddon = path.join(helperDir, 'cindy-windows-desktop-host.node');
    try {
      if ((await fs.readFile(stamp, 'utf8')).trim() === sourceHash) {
        await Promise.all([fs.access(binary), fs.access(input)]);
        try {
          await fs.access(versionedAddon);
          return { binary, addon: versionedAddon, input };
        } catch {
          await fs.access(legacyAddon);
          return { binary, addon: legacyAddon, input };
        }
      }
    } catch {
    }
    if (!allowBuild) throw new WindowsDesktopArtifactsMissing();
    await fs.mkdir(helperDir, { recursive: true });
    const buildDir = path.join(installRoot, 'build');
    const cargoTarget = windowsCargoTarget();
    const cargo = await resolveWindowsCargoExecutable();
    const buildCargo = (
      root: string,
      targetDir: string,
      target?: '--bin' | '--lib',
      name?: string,
    ) =>
      exec(
        cargo,
        [
          'build',
          '--release',
          '--locked',
          '--target',
          cargoTarget,
          '--config',
          path.join(nativeRoot, '.cargo', 'config.toml'),
          '--manifest-path',
          path.join(root, 'Cargo.toml'),
          '--target-dir',
          targetDir,
          ...(target ? [target, ...(name ? [name] : [])] : []),
        ],
        { timeout: 180_000, windowsHide: true },
      );
    await buildCargo(
      hostRoot,
      path.join(buildDir, 'host-bin'),
      '--bin',
      'cindy-windows-desktop-host',
    );
    await buildCargo(hostRoot, path.join(buildDir, 'host-addon'), '--lib');
    await buildCargo(inputRoot, path.join(buildDir, 'input'));
    const hostBinaryOutput = path.join(buildDir, 'host-bin', cargoTarget, 'release');
    const hostAddonOutput = path.join(buildDir, 'host-addon', cargoTarget, 'release');
    const inputOutput = path.join(buildDir, 'input', cargoTarget, 'release');
    const temporaryBinary = binary + '.' + process.pid + '.tmp';
    const temporaryAddon = versionedAddon + '.' + process.pid + '.tmp';
    const temporaryInput = input + '.' + process.pid + '.tmp';
    await Promise.all([
      fs.copyFile(path.join(hostBinaryOutput, 'cindy-windows-desktop-host.exe'), temporaryBinary),
      fs.copyFile(path.join(hostAddonOutput, 'cindy_windows_desktop_host.dll'), temporaryAddon),
      fs.copyFile(path.join(inputOutput, 'cindy-windows-desktop-input.exe'), temporaryInput),
    ]);
    await Promise.all([fs.rm(binary, { force: true }), fs.rm(input, { force: true })]);
    await Promise.all([fs.rename(temporaryBinary, binary), fs.rename(temporaryInput, input)]);
    try {
      await fs.access(versionedAddon);
      await fs.rm(temporaryAddon, { force: true });
    } catch {
      await fs.rename(temporaryAddon, versionedAddon);
    }
    await fs.writeFile(stamp, `${sourceHash}\n`, 'utf8');
    return { binary, addon: versionedAddon, input };
  };
  build = resolve().finally(() => {
    build = null;
  });
  return build;
}
export interface WindowsDesktopConnection {
  request(line: string): Promise<string>;
  close(): void;
}

export type WindowsDesktopDetail = string;
const DETAIL = /^[a-z-]+(?:\/[a-z-]+)? -?\d+$/;

export function readWindowsDesktopDetail(output: unknown): WindowsDesktopDetail | undefined {
  if (typeof output !== 'string') return undefined;
  const line = output.trim().split('\n').at(-1)?.trim() ?? '';
  const detail = line.startsWith('error ')
    ? line.slice('error '.length)
    : line.split(' ').slice(1).join(' ');
  return DETAIL.test(detail) ? detail : undefined;
}

export class WindowsDesktopSetupError extends Error {
  constructor(readonly detail?: WindowsDesktopDetail) {
    super('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE');
    this.name = 'WindowsDesktopSetupError';
  }
}

const SUPPORT_READY_TTL_MS = 30_000;
const PROBE_ATTEMPTS = 2;
const PROBE_RETRY_MS = 300;
const PROBE_RETRY_WINDOW_MS = 1_000;
let supportEpoch = 0;
let registrationCache: { until: number; value: Promise<WindowsDesktopSupport> } | undefined;
let supportReadyUntil = 0;
let supportReading: Promise<WindowsDesktopSupport | undefined> | null = null;

export function resetWindowsDesktopSupportCache(): void {
  supportEpoch += 1;
  registrationCache = undefined;
  supportReadyUntil = 0;
  supportReading = null;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function registration(): Promise<WindowsDesktopSupport> {
  let stdout: string;
  try {
    const { binary } = await resolveArtifacts({ allowBuild: false });
    ({ stdout } = await exec(binary, ['--status'], {
      timeout: REMOTE_DESKTOP_OFFER_BUDGET.platformStatusMs,
      maxBuffer: 1024,
      windowsHide: true,
    }));
  } catch (error) {
    if (error instanceof WindowsDesktopArtifactsMissing) return 'installRequired';
    log.warn(
      'status failed',
      readWindowsDesktopDetail((error as { stdout?: unknown })?.stdout) ?? error,
    );
    return 'unavailable';
  }
  const status = stdout.trim();
  if (status === 'missing' || status === 'stopped' || status === 'mismatch') return status;
  if (status !== 'ready') {
    log.warn('lock-screen setup unavailable:', readWindowsDesktopDetail(stdout) ?? 'unavailable');
    return 'unavailable';
  }
  return status;
}

export function readWindowsDesktopRegistration(): Promise<WindowsDesktopSupport> {
  const now = performance.now();
  if (registrationCache && registrationCache.until > now) return registrationCache.value;
  const value = registration().then((status) => {
    if (status === 'unavailable' && registrationCache?.value === value) registrationCache = undefined;
    return status;
  });
  registrationCache = { until: now + SUPPORT_READY_TTL_MS, value };
  return value;
}

async function probeWindowsDesktopSupport(): Promise<WindowsDesktopSupport> {
  const status = await registration();
  if (status !== 'ready') return status;
  const startedAt = performance.now();
  for (let attempt = 1; ; attempt += 1) {
    try {
      const connection = await openWindowsDesktopConnection({ mode: 'probe' });
      connection.close();
      return 'ready';
    } catch (error) {
      if (
        attempt >= PROBE_ATTEMPTS ||
        performance.now() - startedAt >= PROBE_RETRY_WINDOW_MS
      ) {
        log.warn('service is running but refused a pipe probe', error);
        return 'refused';
      }
      await pause(PROBE_RETRY_MS);
    }
  }
}

export function readWindowsDesktopSupport(): Promise<WindowsDesktopSupport | undefined> {
  if (process.platform !== 'win32') return Promise.resolve(undefined);
  if (performance.now() < supportReadyUntil) return Promise.resolve('ready');
  if (supportReading) return supportReading;
  const epoch = supportEpoch;
  const reading = probeWindowsDesktopSupport()
    .then((support) => {
      if (epoch === supportEpoch && support === 'ready')
        supportReadyUntil = performance.now() + SUPPORT_READY_TTL_MS;
      return support;
    })
    .finally(() => {
      if (supportReading === reading) supportReading = null;
    });
  supportReading = reading;
  return reading;
}

export async function configureWindowsDesktopSupport(enabled: boolean): Promise<void> {
  if (process.platform !== 'win32') throw new WindowsDesktopSetupError();
  resetWindowsDesktopSupportCache();
  log.info(enabled ? 'installing the lock-screen service' : 'removing the lock-screen service');
  try {
    const { binary } = await resolveArtifacts();
    const args = enabled
      ? ['--elevate-install', String(process.pid), app.isPackaged ? '--persistent' : '--development']
      : ['--elevate-uninstall'];
    await exec(binary, args, { timeout: 130_000, maxBuffer: 1024, windowsHide: true });
    if (!enabled) {
      const { stdout } = await exec(binary, ['--status'], {
        timeout: REMOTE_DESKTOP_OFFER_BUDGET.platformStatusMs, maxBuffer: 1024, windowsHide: true,
      });
      if (stdout.trim() !== 'missing') throw new WindowsDesktopSetupError();
    } else {
      resetWindowsDesktopSupportCache();
      const support = await readWindowsDesktopSupport();
      if (support !== 'ready') {
        log.warn('lock-screen setup finished but the service reports', support);
        throw new WindowsDesktopSetupError();
      }
    }
  } catch (error) {
    if (error instanceof WindowsDesktopSetupError) throw error;
    const detail = readWindowsDesktopDetail((error as { stdout?: unknown })?.stdout);
    log.warn('lock-screen setup failed:', detail ?? error);
    throw new WindowsDesktopSetupError(detail);
  } finally {
    resetWindowsDesktopSupportCache();
  }
  log.info('lock-screen service', enabled ? 'installed' : 'removed');
}

export async function openWindowsDesktopConnection(
  init:
    | { mode: 'input' | 'probe' }
    | { mode: 'capture'; rect: number[]; cursorOverlay?: boolean; bitrate?: number },
): Promise<WindowsDesktopConnection> {
  if (process.platform !== 'win32') throw new Error('DESKTOP_SYSTEM_SERVICE_UNAVAILABLE');
  try {
    const { binary, addon } = await resolveArtifacts();
    const native = requireNative(addon) as {
      DesktopConnection: { open(binary: string, init: string): Promise<WindowsDesktopConnection> };
    };
    const options =
      init.mode === 'capture' && init.cursorOverlay
        ? { ...init, cursorPng: true, sameFrame: true }
        : init;
    return await native.DesktopConnection.open(binary, JSON.stringify(options));
  } catch (error) {
    if (init.mode !== 'probe') resetWindowsDesktopSupportCache();
    throw error;
  }
}

export interface WindowsGpuCaptureFrame {
  slot: number;
  handle: number;
  width: number;
  height: number;
  presentUs: number;
}

export interface WindowsGpuCaptureSession {
  next(timeoutMs: number): Promise<WindowsGpuCaptureFrame | null | undefined>;
  release(slot: number): void;
  close(): void;
}

export async function openWindowsGpuCapture(options: {
  x: number;
  y: number;
  maxEdge: number;
}): Promise<WindowsGpuCaptureSession> {
  if (process.platform !== 'win32') throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  const { addon } = await resolveArtifacts({ allowBuild: false });
  const native = requireNative(addon) as {
    GpuCapture?: { open(options: object): Promise<WindowsGpuCaptureSession> };
  };
  if (!native.GpuCapture) throw new Error('DESKTOP_VIDEO_UNAVAILABLE');
  return native.GpuCapture.open(options);
}

export function prepareWindowsGpuCapture(): void {
  if (process.platform !== 'win32' || app.isPackaged) return;
  void resolveArtifacts().catch((error) => log.warn('gpu capture build failed', error));
}
