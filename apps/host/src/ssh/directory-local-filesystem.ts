import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface LocalDirectoryIdentity {
  path: string;
  dev: bigint;
  ino: bigint;
}

const DARWIN_HFS_TYPE = 25n;
const DARWIN_APFS_TYPE = 26n;
const DARWIN_LOCAL_FILESYSTEMS = new Set([DARWIN_HFS_TYPE, DARWIN_APFS_TYPE]);
const LINUX_LOCAL_FILESYSTEMS = new Map([
  ['ext4', 0xef53n], ['xfs', 0x58465342n], ['btrfs', 0x9123683en], ['tmpfs', 0x01021994n],
]);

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

export async function prepareWindowsVolumeCheck(chains: DirectoryChains) {
  const roots = windowsDriveRoots(chains);
  if (!roots) throw new Error('Unverified Windows drive roots');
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
      return chains.every(chain => chain.every((dir, index) => {
        if (!DARWIN_LOCAL_FILESYSTEMS.has(fs.statfsSync(dir.path, { bigint: true }).type)) return false;
        const parent = chain[index + 1];
        if (!parent || parent.dev === dir.dev) return true;
        const mount = fs.lstatSync(dir.path, { bigint: true });
        return mount.isDirectory() && mount.dev === dir.dev && mount.ino === dir.ino;
      }));
    case 'linux':
      return linuxDirectoriesAreLocal(chains.flat());
    default:
      return false;
  }
}
