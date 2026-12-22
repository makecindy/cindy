import { realpathForContainment } from '../utils/maintenanceDirectory.js';
import fs from 'node:fs';
import path from 'node:path';

export const GHOST_MANIFEST_MAX_BYTES = 512 * 1024;

export interface ReadBoundedFileOptions {
  noFollowFlag?: number | null;
  containWithin?: string;
  attestOpenFile?: (fd: number) => Promise<boolean>;
  nonBlocking?: boolean;
  rejectHardLinks?: boolean;
  verifyContentStability?: boolean;
  maxBytesForPrefix?: (prefix: Buffer) => number;
}

type ReadBoundedFileNoFollowSyncOptions = Pick<
  ReadBoundedFileOptions,
  'noFollowFlag' | 'containWithin'
> & {
  acquireBuffer?: (size: number) => Buffer;
};

export interface BoundedFileRead {
  bytes: Buffer;
  stat: fs.BigIntStats;
  expectedSize: number;
}

export class BoundedFileReadUncertainError extends Error {
  readonly code: string;

  constructor(cause?: unknown) {
    super('File could not be safely verified');
    this.name = 'BoundedFileReadUncertainError';
    this.code =
      typeof (cause as NodeJS.ErrnoException | undefined)?.code === 'string'
        ? ((cause as NodeJS.ErrnoException).code as string)
        : 'FILE_READ_UNCERTAIN';
    if (cause !== undefined) this.cause = cause;
  }
}

export class BoundedFileReadChangedError extends Error {
  readonly code = 'FILE_CONTENT_CHANGED';

  constructor() {
    super('File content changed while it was being read');
    this.name = 'BoundedFileReadChangedError';
  }
}

function normalizeRealPathForComparison(realPath: string): string {
  if (process.platform !== 'win32') return realPath;
  return realPath.replace(/^([A-Z]):/, (_, drive: string) => `${drive.toLowerCase()}:`);
}

export function isRealPathWithinRoot(realFilePath: string, realRoot: string): boolean {
  const comparableFilePath = normalizeRealPathForComparison(realFilePath);
  const comparableRoot = normalizeRealPathForComparison(realRoot);
  if (comparableFilePath === comparableRoot) return true;
  const rootWithSep = comparableRoot.endsWith(path.sep)
    ? comparableRoot
    : `${comparableRoot}${path.sep}`;
  return comparableFilePath.startsWith(rootWithSep);
}

function sameInode(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  if (a.dev === 0n || a.ino === 0n || b.dev === 0n || b.ino === 0n) return false;
  return a.dev === b.dev && a.ino === b.ino;
}

function sameStableFileState(before: fs.BigIntStats, after: fs.BigIntStats): boolean {
  if (!after.isFile()) return false;
  if (before.dev !== 0n && before.ino !== 0n && after.dev !== 0n && after.ino !== 0n) {
    return sameHandleVersion(before, after);
  }
  return (
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

function changedWhileReadingError(): NodeJS.ErrnoException {
  const error = new Error('source file changed while being read') as NodeJS.ErrnoException;
  error.code = 'EIO';
  return error;
}

function sameHandleVersion(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export async function readToLength(handle: fs.promises.FileHandle, size: number): Promise<Buffer> {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
}

async function verifyStillWithinRoot(
  handleStat: fs.BigIntStats,
  filePath: string,
  realRoot: string,
): Promise<boolean> {
  try {
    const [pathStat, realFilePath] = await Promise.all([
      fs.promises.stat(filePath, { bigint: true }),
      realpathForContainment(filePath),
    ]);
    if (!sameInode(pathStat, handleStat)) return false;
    return isRealPathWithinRoot(realFilePath, realRoot);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
      throw new BoundedFileReadUncertainError(error);
    }
    return false;
  }
}

function verifyStillWithinRootSync(
  handleStat: fs.BigIntStats,
  filePath: string,
  realRoot: string,
): boolean {
  try {
    const [pathStat, realFilePath] = [
      fs.statSync(filePath, { bigint: true }),
      fs.realpathSync(filePath),
    ];
    if (!sameInode(pathStat, handleStat)) return false;
    return isRealPathWithinRoot(realFilePath, realRoot);
  } catch {
    return false;
  }
}

export async function readBoundedFileNoFollowWithStat(
  filePath: string,
  maxBytes: number,
  options?: ReadBoundedFileOptions,
): Promise<BoundedFileRead | null> {
  const noFollow =
    options?.noFollowFlag !== undefined ? options.noFollowFlag : (fs.constants.O_NOFOLLOW ?? null);
  const openFlags =
    fs.constants.O_RDONLY |
    (noFollow ?? 0) |
    (options?.nonBlocking ? (fs.constants.O_NONBLOCK ?? 0) : 0);
  const handle = await fs.promises.open(filePath, openFlags);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || Number(stat.size) > maxBytes) return null;
    if (options?.rejectHardLinks && stat.nlink !== 1n) return null;
    if (noFollow === null) {
      let linkStat: fs.BigIntStats;
      try {
        linkStat = await fs.promises.lstat(filePath, { bigint: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') {
          throw new BoundedFileReadUncertainError(error);
        }
        return null;
      }
      if (linkStat.isSymbolicLink()) return null;
      if (!sameInode(linkStat, stat)) return null;
    }
    if (options?.containWithin !== undefined) {
      if (!(await verifyStillWithinRoot(stat, filePath, options.containWithin))) return null;
    }
    if (options?.attestOpenFile && !(await options.attestOpenFile(handle.fd))) return null;
    if (options?.maxBytesForPrefix) {
      const prefix = await readToLength(handle, Math.min(Number(stat.size), 4096));
      const limit = options.maxBytesForPrefix(prefix);
      if (!Number.isFinite(limit) || limit < 0 || Number(stat.size) > Math.min(maxBytes, limit))
        return null;
    }
    const bytes = await readToLength(handle, Number(stat.size));
    const after = await handle.stat({ bigint: true });
    if (options?.rejectHardLinks && after.nlink !== 1n) {
      if (options.verifyContentStability) throw new BoundedFileReadChangedError();
      return null;
    }
    if (bytes.byteLength !== Number(stat.size) || !sameStableFileState(stat, after)) {
      if (options?.verifyContentStability) throw new BoundedFileReadChangedError();
      throw changedWhileReadingError();
    }
    if (options?.containWithin !== undefined) {
      if (!(await verifyStillWithinRoot(after, filePath, options.containWithin))) {
        if (options?.verifyContentStability) throw new BoundedFileReadChangedError();
        throw changedWhileReadingError();
      }
    }
    if (options?.verifyContentStability) {
      const verificationBytes = await readToLength(handle, Number(stat.size));
      const verificationStat = await handle.stat({ bigint: true });
      if (
        (options.rejectHardLinks && verificationStat.nlink !== 1n) ||
        !sameStableFileState(after, verificationStat) ||
        bytes.length !== verificationBytes.length ||
        !bytes.equals(verificationBytes)
      ) {
        throw new BoundedFileReadChangedError();
      }
      return { bytes, stat: verificationStat, expectedSize: Number(stat.size) };
    }
    return { bytes, stat: after, expectedSize: Number(stat.size) };
  } finally {
    await handle.close();
  }
}

export async function readBoundedFileNoFollow(
  filePath: string,
  maxBytes: number,
  options?: ReadBoundedFileOptions,
): Promise<Buffer | null> {
  return (await readBoundedFileNoFollowWithStat(filePath, maxBytes, options))?.bytes ?? null;
}

export async function readBoundedFileFollowLinks(
  filePath: string,
  maxBytes: number,
  options?: Pick<ReadBoundedFileOptions, 'containWithin'>,
): Promise<Buffer | null> {
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || Number(stat.size) > maxBytes) return null;
    if (options?.containWithin !== undefined) {
      if (!(await verifyStillWithinRoot(stat, filePath, options.containWithin))) return null;
    }
    const bytes = await readToLength(handle, Number(stat.size));
    const after = await handle.stat({ bigint: true });
    if (bytes.byteLength !== Number(stat.size) || !sameStableFileState(stat, after)) {
      throw changedWhileReadingError();
    }
    if (options?.containWithin !== undefined) {
      if (!(await verifyStillWithinRoot(after, filePath, options.containWithin))) {
        throw changedWhileReadingError();
      }
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export function readBoundedFileNoFollowSyncWithStat(
  filePath: string,
  maxBytes: number,
  options?: ReadBoundedFileNoFollowSyncOptions,
): BoundedFileRead | null {
  const noFollow =
    options?.noFollowFlag !== undefined ? options.noFollowFlag : (fs.constants.O_NOFOLLOW ?? null);
  const fd = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (noFollow ?? 0),
  );
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || Number(stat.size) > maxBytes) return null;
    if (noFollow === null) {
      let linkStat: fs.BigIntStats;
      try {
        linkStat = fs.lstatSync(filePath, { bigint: true });
      } catch {
        return null;
      }
      if (linkStat.isSymbolicLink()) return null;
      if (!sameInode(linkStat, stat)) return null;
    }
    if (options?.containWithin !== undefined) {
      if (!verifyStillWithinRootSync(stat, filePath, options.containWithin)) return null;
    }
    const size = Number(stat.size);
    const acquired = options?.acquireBuffer?.(size);
    const buffer = acquired && acquired.byteLength >= size ? acquired : Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const bytesRead = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (bytesRead === 0) throw changedWhileReadingError();
      offset += bytesRead;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (offset !== size || !sameStableFileState(stat, after)) {
      throw changedWhileReadingError();
    }
    if (options?.containWithin !== undefined) {
      if (!verifyStillWithinRootSync(after, filePath, options.containWithin)) {
        throw changedWhileReadingError();
      }
    }
    return { bytes: buffer.subarray(0, offset), stat: after, expectedSize: size };
  } finally {
    fs.closeSync(fd);
  }
}

export function readBoundedFileNoFollowSync(
  filePath: string,
  maxBytes: number,
  options?: ReadBoundedFileNoFollowSyncOptions,
): Buffer | null {
  return readBoundedFileNoFollowSyncWithStat(filePath, maxBytes, options)?.bytes ?? null;
}

export async function readBoundedHandleRange(
  file: fs.promises.FileHandle,
  totalSize: number,
  offset: number,
  length?: number,
  maxBytes?: number,
): Promise<{ bytes: Buffer; totalSize: number } | 'changed' | 'range_invalid' | 'too_large'> {
  if (!Number.isSafeInteger(totalSize) || totalSize < 0 ||
      !Number.isSafeInteger(offset) || offset < 0 ||
      (length !== undefined && (!Number.isSafeInteger(length) || length < 1))) {
    return 'range_invalid';
  }
  if ((totalSize === 0 ? offset > 0 : offset >= totalSize) ||
      (length !== undefined && offset + length > totalSize)) {
    return 'range_invalid';
  }
  const count = length ?? (totalSize - offset);
  if (maxBytes !== undefined && count > maxBytes) {
    return 'too_large';
  }
  const bytes = Buffer.allocUnsafe(count);
  let read = 0;
  while (read < count) {
    const { bytesRead } = await file.read(bytes, read, count - read, offset + read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  const after = await file.stat({ bigint: true });
  if (read !== count || after.size !== BigInt(totalSize)) return 'changed';
  return { bytes, totalSize };
}
