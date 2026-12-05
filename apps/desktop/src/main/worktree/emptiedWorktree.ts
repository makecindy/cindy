import originalFs from 'original-fs';
import path from 'node:path';

// Electron patches node:fs to treat .asar archives as directories; inspect physical entries only.
const fs = originalFs.promises;

/** Bounds the walk; a tree with more folders than this is not treated as emptied. */
const MAX_EMPTIED_TREE_DIRECTORIES = 50_000;

/**
 * Folders of `root`, every folder before its descendants, when the tree holds nothing but
 * folders: what temporary-folder purges (macOS tmp_cleaner, systemd-tmpfiles) leave after
 * deleting old files, `.git` included. Returns null for any file, link or other entry, an
 * unreadable folder, or a tree larger than the bound.
 */
export async function listEmptiedTreeDirectories(root: string): Promise<string[] | null> {
  const directories: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    if (directories.length >= MAX_EMPTIED_TREE_DIRECTORIES) return null;
    const directory = pending.pop()!;
    directories.push(directory);
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { return null; }
    for (const entry of entries) {
      if (!entry.isDirectory()) return null;
      pending.push(path.join(directory, entry.name));
    }
  }
  return directories;
}

/**
 * Removes the folders from {@link listEmptiedTreeDirectories}, deepest first, with `rmdir`
 * only. `rmdir` refuses a folder that gained an entry meanwhile, so no file can ever be
 * deleted here; it returns false then, having removed at most some empty folders.
 */
export async function removeEmptiedTreeDirectories(directories: readonly string[]): Promise<boolean> {
  for (let index = directories.length - 1; index >= 0; index--) {
    try {
      await fs.rmdir(directories[index]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}
