import fs from 'node:fs';
import path from 'node:path';
import { assertSameMediaDirectory } from './mediaDirectory.js';

type FixedDirectoryFileSystem = Pick<typeof fs.promises, 'lstat' | 'mkdir'>;

export interface FixedDirectoryStats {
  bytes: number;
  fileCount: number;
}

export type FixedDirectoryStatsFileSystem = Pick<typeof fs.promises, 'lstat' | 'readdir'>;

const MAX_CREATE_ATTEMPTS = 2;

export interface OpenFixedDirectoryOptions {
  canOpen?: () => boolean;
  fileSystem?: FixedDirectoryFileSystem;
  openPath: (filePath: string) => Promise<string>;
}

export async function openOrCreateFixedDirectory(
  rootDir: string,
  options: OpenFixedDirectoryOptions,
): Promise<boolean> {
  const canOpen = options.canOpen ?? (() => true);
  const fileSystem = options.fileSystem ?? fs.promises;
  const lstatIfExists = async () => {
    try {
      return await fileSystem.lstat(rootDir, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  };

  let stat = await lstatIfExists();
  for (let attempt = 0; stat === null && attempt < MAX_CREATE_ATTEMPTS; attempt += 1) {
    if (!canOpen()) throw new Error('fixed directory owner changed before open');
    await fileSystem.mkdir(rootDir, { recursive: true });
    stat = await lstatIfExists();
  }

  if (stat === null) return false;
  if (!stat.isDirectory()) return false;
  if (!canOpen()) throw new Error('fixed directory owner changed before open');

  const error = await options.openPath(rootDir);
  if (error) {
    if ((await lstatIfExists()) === null) return false;
    throw new Error(error);
  }
  return true;
}

/** Read the size of a fixed cache directory without following symlinks. */
export async function getFixedDirectoryStats(
  rootDir: string,
  fileSystem: FixedDirectoryStatsFileSystem = fs.promises,
): Promise<FixedDirectoryStats> {
  const files = new Map<string, { size: number; links: bigint; entries: bigint }>();

  async function walk(directory: string): Promise<void> {
    const before = await fileSystem.lstat(directory, { bigint: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!before || before.isSymbolicLink() || !before.isDirectory()) return;
    const entries = await fileSystem.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(child);
        continue;
      }
      try {
        const stat = await fileSystem.lstat(child, { bigint: true });
        if (!stat.isFile()) continue;
        const identity = `${stat.dev}:${stat.ino}`;
        const file = files.get(identity);
        if (file) file.entries++;
        else files.set(identity, { size: Number(stat.size), links: stat.nlink, entries: 1n });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      }
    }
    assertSameMediaDirectory(before, await fileSystem.lstat(directory, { bigint: true }).catch(() => null));
  }

  await walk(rootDir);
  let bytes = 0;
  let fileCount = 0;
  for (const file of files.values()) {
    // If links also exist outside this cache, its bytes cannot be attributed to it.
    if (file.entries !== file.links) continue;
    bytes += file.size;
    fileCount++;
  }
  return { bytes, fileCount };
}

/** Scope the fixed cache summary to the selected profile, including its intermediate directories. */
export async function getProfileFixedDirectoryStats(
  profileDir: string,
  rootDir: string,
): Promise<FixedDirectoryStats> {
  const relative = path.relative(profileDir, rootDir);
  const segments = relative.split(path.sep);
  if (!relative || segments[0] === '..' || path.isAbsolute(relative)) {
    throw new Error('Fixed directory is outside the profile');
  }
  const ancestors = new Map<string, fs.BigIntStats>();
  let candidate = profileDir;
  for (const segment of segments.slice(0, -1)) {
    candidate = path.join(candidate, segment);
    try {
      const stat = await fs.promises.lstat(candidate, { bigint: true });
      if (!stat.isDirectory()) return { bytes: 0, fileCount: 0 };
      ancestors.set(candidate, stat);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { bytes: 0, fileCount: 0 };
      throw error;
    }
  }
  const result = await getFixedDirectoryStats(rootDir);
  for (const [directory, before] of ancestors) {
    assertSameMediaDirectory(before, await fs.promises.lstat(directory, { bigint: true }).catch(() => null));
  }
  return result;
}
