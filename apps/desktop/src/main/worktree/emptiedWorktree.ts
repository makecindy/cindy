import originalFs from 'original-fs';
import path from 'node:path';

const fs = originalFs.promises;

const MAX_EMPTIED_TREE_DIRECTORIES = 50_000;

export async function isEmptiedWorktree(root: string): Promise<boolean> {
  let count = 1;
  const pending = [root];
  try {
    const realRoot = await fs.realpath(root);
    while (pending.length > 0) {
      const directory = pending.pop()!;
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()
        || path.relative(path.join(realRoot, path.relative(root, directory)), await fs.realpath(directory)) !== '') return false;
      for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isDirectory() || ++count > MAX_EMPTIED_TREE_DIRECTORIES) return false;
        pending.push(path.join(directory, entry.name));
      }
    }
    return true;
  } catch {
    return false;
  }
}
