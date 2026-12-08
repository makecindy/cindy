import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface LocalDirectoryIdentity {
  path: string;
  dev: bigint;
  ino: bigint;
}

const DARWIN_HFS_TYPE = 17n;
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

function windowsDirectoriesAreLocal(chains: readonly (readonly LocalDirectoryIdentity[])[]): boolean {
  const driveRoots = new Set<string>();
  for (const chain of chains) {
    const root = chain.at(-1);
    if (!root || !/^[A-Za-z]:\\$/.test(root.path) || chain.some(directory => directory.dev !== root.dev)) return false;
    driveRoots.add(root.path.toUpperCase());
  }
  const powershell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$ErrorActionPreference = 'Stop'; "
    + '$roots = ConvertFrom-Json -InputObject $env:CINDY_SSH_PROBE_DRIVES; '
    + 'foreach ($root in $roots) { '
    + '$drive = [System.IO.DriveInfo]::new($root); '
    + "if ($drive.IsReady -and $drive.DriveType -in @('Fixed', 'Removable') -and $drive.DriveFormat -in @('NTFS', 'ReFS')) { 'local' } else { 'unknown' } }";
  const output = childProcess.execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', timeout: 5_000, windowsHide: true,
    env: { ...process.env, CINDY_SSH_PROBE_DRIVES: JSON.stringify([...driveRoots]) },
  });
  const results = output.trim().split(/\r?\n/);
  return results.length === driveRoots.size && results.every(result => result === 'local');
}

export function directoryChainsAreLocal(
  chains: readonly (readonly LocalDirectoryIdentity[])[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  switch (platform) {
    case 'darwin':
      return chains.flat().every(directory => DARWIN_LOCAL_FILESYSTEMS.has(fs.statfsSync(directory.path, { bigint: true }).type));
    case 'linux':
      return linuxDirectoriesAreLocal(chains.flat());
    case 'win32':
      return windowsDirectoriesAreLocal(chains);
    default:
      return false;
  }
}
