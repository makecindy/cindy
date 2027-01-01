import { createHash } from 'node:crypto';
import { constants, promises as fs, type BigIntStats, type Dirent } from 'node:fs';
import path from 'node:path';

import { isPathInside, repoRelativeFsPath } from './fsPathGuard.js';

const STREAM_CHUNK_BYTES = 64 * 1024;

export async function canonicalRepoPath(repoRoot: string): Promise<string> {
  try {
    return await fs.realpath(repoRoot);
  } catch {
    return path.resolve(repoRoot);
  }
}

export async function sameRepoRoot(actualRepoRoot: string, expectedRepoRoot: string): Promise<boolean> {
  const [actual, expected] = await Promise.all([
    canonicalRepoPath(actualRepoRoot),
    canonicalRepoPath(expectedRepoRoot),
  ]);
  return actual === expected;
}

function isMissingEntryError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export async function worktreePathExists(repoRoot: string, gitPath: string): Promise<boolean> {
  const parts = gitPath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return true;
  const leafName = parts[parts.length - 1];
  if (!leafName) return true;
  let repoRootReal: string;
  try {
    repoRootReal = await fs.realpath(repoRoot);
  } catch {
    return true;
  }
  const candidate = repoRelativeFsPath(repoRootReal, gitPath);
  if (!isPathInside(repoRootReal, candidate)) return true;
  let parentReal: string;
  try {
    parentReal = await fs.realpath(path.dirname(candidate));
  } catch (err) {
    return !isMissingEntryError(err);
  }
  if (!isPathInside(repoRootReal, parentReal)) return true;
  try {
    await fs.lstat(path.join(parentReal, leafName), { bigint: true });
    return true;
  } catch (err) {
    return !isMissingEntryError(err);
  }
}

export async function computeEmptyWorktreeDirOid(repoRoot: string, gitPath: string): Promise<string | null> {
  const parts = gitPath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  const leafName = parts[parts.length - 1];
  if (!leafName) return null;
  let repoRootReal: string;
  try {
    repoRootReal = await fs.realpath(repoRoot);
  } catch {
    return null;
  }
  const candidate = repoRelativeFsPath(repoRootReal, gitPath);
  if (!isPathInside(repoRootReal, candidate)) return null;
  let parentReal: string;
  try {
    parentReal = await fs.realpath(path.dirname(candidate));
  } catch {
    return null;
  }
  if (!isPathInside(repoRootReal, parentReal)) return null;
  const leafPath = path.join(parentReal, leafName);
  let stat: BigIntStats;
  try {
    stat = await fs.lstat(leafPath, { bigint: true });
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  let entries: Dirent[];
  try {
    entries = await fs.readdir(leafPath, { recursive: true, withFileTypes: true });
  } catch {
    return null;
  }
  const subdirs: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) return null;
    const parent = entry.parentPath ?? leafPath;
    const rel = path.relative(leafPath, path.join(parent, entry.name)).replaceAll('\\', '/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return null;
    subdirs.push(rel);
  }
  subdirs.sort();
  const hash = createHash('sha256').update('empty-dir\0');
  for (const dir of subdirs) {
    hash.update(dir).update('\0');
  }
  return hash.digest('hex');
}

export async function computeWorktreeContentOid(repoRoot: string, gitPath: string): Promise<string | null> {
  const parts = gitPath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  let repoRootReal: string;
  try {
    repoRootReal = await fs.realpath(repoRoot);
  } catch {
    return null;
  }
  const candidate = repoRelativeFsPath(repoRootReal, gitPath);
  if (!isPathInside(repoRootReal, candidate)) return null;
  let parentReal: string;
  try {
    parentReal = await fs.realpath(path.dirname(candidate));
  } catch {
    return null;
  }
  if (!isPathInside(repoRootReal, parentReal)) return null;
  const leafName = parts[parts.length - 1];
  if (!leafName) return null;
  const leafPath = path.join(parentReal, leafName);
  let stat: BigIntStats;
  try {
    stat = await fs.lstat(leafPath, { bigint: true });
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) {
    try {
      const target = await fs.readlink(leafPath);
      return createHash('sha256').update('symlink\0').update(target).digest('hex');
    } catch {
      return null;
    }
  }
  if (!stat.isFile()) return null;
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(leafPath, openFlags);
    const openedStat = await handle.stat({ bigint: true });
    if (!openedStat.isFile()) return null;
    if (process.platform !== 'win32' && (openedStat.dev !== stat.dev || openedStat.ino !== stat.ino)) {
      return null;
    }
    const hash = createHash('sha256').update('file\0');
    const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}
