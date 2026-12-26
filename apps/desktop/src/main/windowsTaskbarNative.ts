import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';
import type { WindowsDeepLinkNative } from './windowsDeepLinkHandoff';

const exec = promisify(execFile);
const requireFromMain = createRequire(__filename);
const binaryName = 'cindy-windows-taskbar.node';

export interface WindowsTaskbarNative extends WindowsDeepLinkNative {
  launchPersonalTaskbarActivation?(executable: string, activePid: number): boolean;
  isServiceSession(): boolean;
  readBrowserManifest(key: string): string | null;
  setOverlayIcon(handle: Buffer, png: Buffer | null, description: string): void;
  taskbarButtonCreatedMessage(): number;
  startWindowDrag(handle: Buffer): boolean;
  setRemoteCaptionDrag(handle: Buffer, enabled: boolean, finalPoint?: { x: number; y: number }): boolean;
  windowDragOffset(handle: Buffer): { x: number; y: number };
  moveWindowAtCursor(handle: Buffer, offsetX: number, offsetY: number): boolean;
  excludePrivacyMaskFromCapture(handle: Buffer): boolean;
  setWindowDarkMode(handle: Buffer, dark: boolean): boolean;
  getSystemOutputMuted(): boolean;
  setSystemOutputMuted(muted: boolean): void;
  muteSystemOutputAndReadPrevious(): boolean;
}

let loading: Promise<WindowsTaskbarNative> | undefined;

export function loadPackagedWindowsShellNative(): WindowsTaskbarNative | null {
  if (process.platform !== 'win32' || !app.isPackaged) return null;
  return requireFromMain(path.join(process.resourcesPath, 'tools', 'windows-taskbar', binaryName)) as WindowsTaskbarNative;
}

export function loadWindowsTaskbarNative(): Promise<WindowsTaskbarNative> {
  return (loading ??= resolveBinary().then(
    (binary) => requireFromMain(binary) as WindowsTaskbarNative,
  ));
}

async function loadWindowsSystemAudioNative(): Promise<WindowsTaskbarNative> {
  let native: WindowsTaskbarNative;
  try {
    native = await loadWindowsTaskbarNative();
  } catch (error) {
    throw new Error('SYSTEM_AUDIO_UNAVAILABLE', { cause: error });
  }
  if (
    typeof native.getSystemOutputMuted !== 'function' ||
    typeof native.setSystemOutputMuted !== 'function' ||
    typeof native.muteSystemOutputAndReadPrevious !== 'function'
  ) {
    throw new Error('SYSTEM_AUDIO_UNAVAILABLE');
  }
  return native;
}

export async function getSystemOutputMuted(): Promise<boolean> {
  const native = await loadWindowsSystemAudioNative();
  return native.getSystemOutputMuted();
}

export async function setSystemOutputMuted(muted: boolean): Promise<void> {
  const native = await loadWindowsSystemAudioNative();
  native.setSystemOutputMuted(muted);
}

export async function muteSystemOutputAndReadPrevious(): Promise<boolean> {
  const native = await loadWindowsSystemAudioNative();
  return native.muteSystemOutputAndReadPrevious();
}

async function resolveBinary(): Promise<string> {
  if (process.platform !== 'win32') throw new Error('Windows taskbar is Windows-only');
  if (app.isPackaged)
    return path.join(process.resourcesPath, 'tools', 'windows-taskbar', binaryName);
  const target =
    process.arch === 'arm64'
      ? 'aarch64-pc-windows-msvc'
      : process.arch === 'x64'
        ? 'x86_64-pc-windows-msvc'
        : null;
  if (!target) throw new Error('Unsupported Windows taskbar architecture');
  const source = path.join(app.getAppPath(), 'native', 'windows-taskbar');
  const digest = createHash('sha256').update(target);
  for (const file of [
    'Cargo.toml',
    'Cargo.lock',
    'build.rs',
    path.join('src', 'lib.rs'),
    path.join('src', 'audio_mute.rs'),
    path.join('src', 'deep_link.rs'),
  ]) {
    digest.update(await fs.readFile(path.join(source, file)));
  }
  const directory = path.join(app.getPath('userData'), 'windows-taskbar', digest.digest('hex'));
  const binary = path.join(directory, binaryName);
  try {
    await fs.access(binary);
    return binary;
  } catch {
  }
  const buildDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-taskbar-build-'));
  try {
    const userCargo = path.join(os.homedir(), '.cargo', 'bin', 'cargo.exe');
    const cargo = await fs.access(userCargo).then(
      () => userCargo,
      () => 'cargo',
    );
    await exec(
      cargo,
      [
        'build',
        '--release',
        '--locked',
        '--target',
        target,
        '--manifest-path',
        path.join(source, 'Cargo.toml'),
        '--target-dir',
        buildDirectory,
      ],
      { timeout: 180_000, windowsHide: true },
    );
    await fs.mkdir(directory, { recursive: true });
    const temporary = path.join(directory, `${binaryName}.${process.pid}.tmp`);
    try {
      await fs.copyFile(
        path.join(buildDirectory, target, 'release', 'cindy_windows_taskbar.dll'),
        temporary,
      );
      await fs.rename(temporary, binary).catch(async (error: unknown) => {
        await fs.access(binary).catch(() => {
          throw error;
        });
      });
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return binary;
  } finally {
    await fs.rm(buildDirectory, { recursive: true, force: true });
  }
}
