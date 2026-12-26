import childProcess from 'node:child_process';
import fs from 'node:fs';

const DARWIN_HFS_TYPE = 25n;
const DARWIN_APFS_TYPE = 26n;
const DARWIN_APFS_BOOT_VOLUME_CANDIDATE = 27n;
const DARWIN_SYSTEM_VOLUME_CANDIDATE = 28n;

let localApfsBootVolume: boolean | undefined;

function hasLocalApfsBootVolume(): boolean {
  if (localApfsBootVolume !== undefined) return localApfsBootVolume;
  try {
    const mounts = childProcess.execFileSync('/sbin/mount', ['-t', 'apfs'], {
      encoding: 'utf8', timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const bootMount = /^\/dev\/disk\d+(?:s\d+)* on \/ \(apfs, ([^()\r\n]*)\)$/.exec(mounts.split('\n', 1)[0] ?? '');
    localApfsBootVolume = bootMount?.[1]?.split(', ').includes('local') === true;
  } catch {
    return false;
  }
  return localApfsBootVolume;
}

export function createDarwinLocalFilesystemCheck() {
  let systemType: bigint | undefined;
  return (directory: string): boolean => {
    const type = fs.statfsSync(directory, { bigint: true }).type;
    if (type === DARWIN_HFS_TYPE || type === DARWIN_APFS_TYPE) return true;
    if (type !== DARWIN_APFS_BOOT_VOLUME_CANDIDATE && type !== DARWIN_SYSTEM_VOLUME_CANDIDATE) return false;
    systemType ??= fs.statfsSync('/', { bigint: true }).type;
    return type === systemType && (type !== DARWIN_APFS_BOOT_VOLUME_CANDIDATE || hasLocalApfsBootVolume());
  };
}
