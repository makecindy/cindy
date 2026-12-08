import * as fs from 'node:fs';
import * as path from 'node:path';

export interface TrashGhostLibraryDeps {
  resolveLibraryRoot(ghostId: string): Promise<string | null>;
  trashRoot(): string;
  removeBinding(ghostId: string): Promise<void>;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
  now?(): number;
}

export type TrashGhostLibraryResult =
  | { ok: true; trashedPath: string }
  | { ok: false; errorCode: 'NOT_FOUND' | 'TRASH_NAME_TAKEN' | 'IO'; message: string };

export async function trashGhostLibrary(
  ghostId: string,
  deps: TrashGhostLibraryDeps,
): Promise<TrashGhostLibraryResult> {
  const root = await deps.resolveLibraryRoot(ghostId);
  if (root === null) {
    return { ok: false, errorCode: 'NOT_FOUND', message: 'Library 根不可用(位置漂移或不存在);请先在设置中恢复位置' };
  }
  let exists = true;
  try {
    await fs.promises.stat(root);
  } catch {
    exists = false;
  }
  if (!exists) {
    await deps.removeBinding(ghostId);
    return { ok: false, errorCode: 'NOT_FOUND', message: 'Library 目录不存在(已撤销位置记录)' };
  }
  const stamp = deps.now?.() ?? Date.now();
  const trashedPath = path.join(deps.trashRoot(), `${ghostId}-${stamp}`);
  try {
    await fs.promises.mkdir(deps.trashRoot(), { recursive: true });
    try {
      await fs.promises.rename(root, trashedPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      await copyDirRecursive(root, trashedPath);
      const before = await collectTreeStats(root);
      const after = await collectTreeStats(trashedPath);
      if (before.files !== after.files || before.bytes !== after.bytes) {
        throw new Error(`跨卷回收校验失败(${after.files}/${before.files} 文件,${after.bytes}/${before.bytes} 字节);原件保留未动`);
      }
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST' || (err as NodeJS.ErrnoException).code === 'ENOTEMPTY') {
      return { ok: false, errorCode: 'TRASH_NAME_TAKEN', message: '回收站目标名冲突,请重试' };
    }
    return { ok: false, errorCode: 'IO', message: `移入回收站失败:${err instanceof Error ? err.message : String(err)}` };
  }
  await deps.removeBinding(ghostId);
  deps.log?.info('library trashed', { ghostId, trashedPath });
  return { ok: true, trashedPath };
}

async function collectTreeStats(root: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        files += 1;
        try {
          bytes += (await fs.promises.stat(full)).size;
        } catch {
        }
      }
    }
  }
  return { files, bytes };
}

async function copyDirRecursive(src: string, dest: string): Promise<void> {
  await fs.promises.mkdir(dest, { recursive: true });
  const entries = await fs.promises.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDirRecursive(from, to);
    } else if (entry.isSymbolicLink()) {
      const target = await fs.promises.readlink(from);
      await fs.promises.symlink(target, to).catch(() => {});
    } else if (entry.isFile()) {
      await fs.promises.copyFile(from, to);
    }
  }
}
