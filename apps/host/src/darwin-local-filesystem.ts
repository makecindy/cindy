import fs from 'node:fs';

const DARWIN_HFS_TYPE = 25n;
const DARWIN_APFS_TYPE = 26n;
const DARWIN_SYSTEM_VOLUME_CANDIDATE = 28n;

export function createDarwinLocalFilesystemCheck() {
  let systemType: bigint | undefined;
  return (directory: string): boolean => {
    const type = fs.statfsSync(directory, { bigint: true }).type;
    if (type === DARWIN_HFS_TYPE || type === DARWIN_APFS_TYPE) return true;
    if (type !== DARWIN_SYSTEM_VOLUME_CANDIDATE) return false;
    systemType ??= fs.statfsSync('/', { bigint: true }).type;
    return type === systemType;
  };
}
