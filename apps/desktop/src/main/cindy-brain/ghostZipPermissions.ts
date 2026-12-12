const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const PERMISSION_BITS = 0o777;

export const ARCHIVE_REGULAR_0644 = S_IFREG | 0o644;
const ARCHIVE_DIR_0755 = S_IFDIR | 0o755;

function parseZipUnixPermissions(
  unixPermissions: number | string | null | undefined,
): number | null {
  if (typeof unixPermissions === 'number') {
    return Number.isSafeInteger(unixPermissions) && unixPermissions >= 0 ? unixPermissions : null;
  }
  if (typeof unixPermissions !== 'string' || !/^[0-7]+$/.test(unixPermissions)) {
    return null;
  }
  const parsed = Number.parseInt(unixPermissions, 8);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function declaresType(mode: number, type: number): boolean {
  const fileType = mode & S_IFMT;
  return fileType === 0 || fileType === type;
}

export function isZipSymbolicLinkMode(
  unixPermissions: number | string | null | undefined,
): boolean {
  const parsed = parseZipUnixPermissions(unixPermissions);
  return parsed !== null && (parsed & S_IFMT) === S_IFLNK;
}

export function unixRegularFilePermissionsForArchive(mode: number | bigint): number {
  return S_IFREG | (Number(mode) & PERMISSION_BITS);
}

export function installedFileModeFromZip(
  unixPermissions: number | string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): number | null {
  if (platform === 'win32') return null;
  const parsed = parseZipUnixPermissions(unixPermissions);
  if (parsed === null || !declaresType(parsed, S_IFREG)) return null;
  return (parsed & PERMISSION_BITS & ~0o022) | 0o600;
}

export function unixPermissionsForRepackedEntry(
  unixPermissions: number | string | null | undefined,
  isDirectory: boolean,
): number {
  const parsed = parseZipUnixPermissions(unixPermissions);
  if (parsed === null) return isDirectory ? ARCHIVE_DIR_0755 : ARCHIVE_REGULAR_0644;
  if (isDirectory) {
    return declaresType(parsed, S_IFDIR) ? S_IFDIR | (parsed & PERMISSION_BITS) : ARCHIVE_DIR_0755;
  }
  if (!declaresType(parsed, S_IFREG)) return ARCHIVE_REGULAR_0644;
  return S_IFREG | (parsed & PERMISSION_BITS);
}
