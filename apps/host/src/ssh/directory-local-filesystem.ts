import childProcess from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface LocalDirectoryIdentity {
  path: string;
  dev: bigint;
  ino: bigint;
}

export interface PrepareWindowsVolumeCheckOptions {
  preferPowerShell?: boolean;
}

type NativeCall = (...args: unknown[]) => unknown;

interface NativeLibrary {
  func(signature: string): NativeCall;
}

interface KoffiBinding {
  load(name: string): NativeLibrary;
}

interface WindowsVolumeApi {
  getDriveTypeW: (rootPath: string) => number;
  getVolumeInformationW: (
    rootPath: string,
    volumeName: Buffer | null,
    volumeNameSize: number,
    serialNumber: Buffer,
    maxComponentLength: Buffer | null,
    fileSystemFlags: Buffer | null,
    fileSystemName: Buffer,
    fileSystemNameSize: number,
  ) => number;
}

const DARWIN_HFS_TYPE = 25n;
const DARWIN_APFS_TYPE = 26n;
const DARWIN_LOCAL_FILESYSTEMS = new Set([DARWIN_HFS_TYPE, DARWIN_APFS_TYPE]);
const LINUX_LOCAL_FILESYSTEMS = new Map([
  ['ext4', 0xef53n], ['xfs', 0x58465342n], ['btrfs', 0x9123683en], ['tmpfs', 0x01021994n],
]);
const WINDOWS_LOCAL_DRIVE_TYPES = new Set([2, 3]);
const WINDOWS_LOCAL_FILESYSTEMS = new Set(['NTFS', 'ReFS']);

let cachedWindowsVolumeApi: WindowsVolumeApi | null | undefined;

function loadWindowsVolumeApi(): WindowsVolumeApi | null {
  if (cachedWindowsVolumeApi !== undefined) return cachedWindowsVolumeApi;
  if (process.platform !== 'win32') {
    cachedWindowsVolumeApi = null;
    return null;
  }
  const anchors: string[] = [];
  const push = (candidate: string | undefined): void => {
    if (candidate && !anchors.includes(candidate)) anchors.push(candidate);
  };
  try {
    push(fileURLToPath(import.meta.url));
  } catch {
  }
  push(path.join(path.dirname(process.execPath), '..', 'package.json'));
  push(path.join(path.dirname(process.execPath), 'resources', 'app', 'package.json'));
  push(path.join(process.cwd(), 'package.json'));
  let koffi: KoffiBinding | null = null;
  for (const anchor of anchors) {
    try {
      koffi = createRequire(anchor)('koffi') as KoffiBinding;
      break;
    } catch {
    }
  }
  if (!koffi) {
    cachedWindowsVolumeApi = null;
    return null;
  }
  try {
    const kernel32 = koffi.load('kernel32.dll');
    cachedWindowsVolumeApi = {
      getDriveTypeW: kernel32.func('uint32_t GetDriveTypeW(str16)') as WindowsVolumeApi['getDriveTypeW'],
      getVolumeInformationW: kernel32.func(
        'int GetVolumeInformationW(str16, void *, uint32_t, void *, void *, void *, void *, uint32_t)',
      ) as WindowsVolumeApi['getVolumeInformationW'],
    };
    return cachedWindowsVolumeApi;
  } catch {
    cachedWindowsVolumeApi = null;
    return null;
  }
}

function verifyWindowsVolumesNative(roots: ReadonlyMap<string, bigint>): Map<string, bigint> | undefined {
  if (process.platform !== 'win32') return undefined;
  const api = loadWindowsVolumeApi();
  if (!api) return undefined;
  const verified = new Map<string, bigint>();
  for (const [drive, expectedSerial] of roots) {
    const rootPath = `${drive}\\`;
    const driveType = api.getDriveTypeW(rootPath);
    if (!WINDOWS_LOCAL_DRIVE_TYPES.has(driveType)) throw new Error('Unsupported volume');
    const serialBuffer = Buffer.alloc(4);
    const fileSystemBuffer = Buffer.alloc(128);
    if (!api.getVolumeInformationW(rootPath, null, 0, serialBuffer, null, null, fileSystemBuffer, 64)) {
      throw new Error('Unverified Windows volume');
    }
    const rawFileSystem = fileSystemBuffer.toString('utf16le');
    const nullIndex = rawFileSystem.indexOf('\0');
    const fileSystem = nullIndex >= 0 ? rawFileSystem.slice(0, nullIndex) : rawFileSystem;
    if (!WINDOWS_LOCAL_FILESYSTEMS.has(fileSystem)) throw new Error('Unsupported volume');
    const serial = BigInt(serialBuffer.readUInt32LE(0));
    if (serial === 0n || expectedSerial !== serial || verified.has(drive)) {
      throw new Error('Unverified volume serial');
    }
    verified.set(drive, serial);
  }
  if (verified.size !== roots.size) throw new Error('Incomplete volume metadata');
  return verified;
}

function mountPath(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function linuxDeviceKey(dev: bigint): string {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  return `${major}:${minor}`;
}

function linuxDirectoriesAreLocal(directories: readonly LocalDirectoryIdentity[]): boolean {
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').trimEnd().split('\n').map(line => {
    const boundary = line.indexOf(' - ');
    if (boundary < 0) throw new Error('Invalid mount metadata');
    const fields = line.slice(0, boundary).split(' ');
    const [type] = line.slice(boundary + 3).split(' ', 1);
    const [, , device, root, mount] = fields;
    if (!device || !root || !mount || !type) throw new Error('Invalid mount metadata');
    return { device, root, mount: mountPath(mount), type };
  });
  return directories.every(directory => {
    const coveringMounts = mounts.filter(({ mount }) =>
      directory.path === mount || directory.path.startsWith(mount === '/' ? mount : mount + '/'));
    const closest = coveringMounts.reduce((length, { mount }) => Math.max(length, mount.length), 0);
    const candidates = coveringMounts.filter(({ mount }) => mount.length === closest);
    const chosen = candidates[0];
    if (candidates.length !== 1 || !chosen || chosen.root !== '/' || chosen.device !== linuxDeviceKey(directory.dev)) return false;
    const magic = LINUX_LOCAL_FILESYSTEMS.get(chosen.type);
    return magic !== undefined && fs.statfsSync(directory.path, { bigint: true }).type === magic;
  });
}

type DirectoryChains = readonly (readonly LocalDirectoryIdentity[])[];

function windowsDriveRoots(chains: DirectoryChains) {
  const roots = new Map<string, bigint>();
  for (const chain of chains) {
    const root = chain.at(-1);
    if (!root || !/^[A-Za-z]:\\$/.test(root.path) || chain.some(dir => dir.dev !== root.dev)) return null;
    const drive = root.path.slice(0, 2).toUpperCase();
    if (roots.has(drive) && roots.get(drive) !== root.dev) return null;
    roots.set(drive, root.dev);
  }
  return roots.size ? roots : null;
}

export async function prepareWindowsVolumeCheck(
  chains: DirectoryChains,
  options?: PrepareWindowsVolumeCheckOptions,
) {
  const roots = windowsDriveRoots(chains);
  if (!roots) throw new Error('Unverified Windows drive roots');
  if (!options?.preferPowerShell) {
    const nativeVerified = verifyWindowsVolumesNative(roots);
    if (nativeVerified !== undefined) {
      return (current: DirectoryChains) => {
        const drives = windowsDriveRoots(current);
        return drives !== null && [...drives].every(([drive, serial]) => nativeVerified.get(drive) === serial);
      };
    }
  }
  const powershell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$ErrorActionPreference = 'Stop'; "
    + 'foreach ($drive in (ConvertFrom-Json -InputObject $env:CINDY_SSH_PROBE_DRIVES)) { '
    + '$v = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID=\'$drive\'"; '
    + "if ($v.DriveType -notin @(2,3) -or $v.FileSystem -notin @('NTFS','ReFS')) { throw 'Unsupported volume' }; "
    + '"$($v.DeviceID) $($v.VolumeSerialNumber)" }';
  const output = await new Promise<string>((resolve, reject) => {
    childProcess.execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', timeout: 5_000, windowsHide: true,
      env: { ...process.env, CINDY_SSH_PROBE_DRIVES: JSON.stringify([...roots.keys()]) },
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
  const verified = new Map<string, bigint>();
  for (const line of output.trim().split(/\r?\n/)) {
    const match = /^([A-Z]:) ([0-9a-f]{4})-?([0-9a-f]{4})$/i.exec(line);
    if (!match) throw new Error('Unverified Windows volume');
    const drive = match[1]!.toUpperCase();
    const serial = BigInt(`0x${match[2]}${match[3]}`);
    if (serial === 0n || roots.get(drive) !== serial || verified.has(drive)) throw new Error('Unverified volume serial');
    verified.set(drive, serial);
  }
  if (verified.size !== roots.size) throw new Error('Incomplete volume metadata');
  return (current: DirectoryChains) => {
    const drives = windowsDriveRoots(current);
    return drives !== null && [...drives].every(([drive, serial]) => verified.get(drive) === serial);
  };
}

export function directoryChainsAreLocal(chains: DirectoryChains, platform: NodeJS.Platform): boolean {
  switch (platform) {
    case 'darwin':
      return chains.every(chain => chain.every(dir =>
        DARWIN_LOCAL_FILESYSTEMS.has(fs.statfsSync(dir.path, { bigint: true }).type)));
    case 'linux':
      return linuxDirectoriesAreLocal(chains.flat());
    default:
      return false;
  }
}
