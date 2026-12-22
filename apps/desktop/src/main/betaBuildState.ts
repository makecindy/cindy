import fs from 'node:fs';
import path from 'node:path';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile';
import { stageExclusiveFileSync, renameSyncWithRetry } from './utils/atomicWriteFile';

const marker = (root: string) => path.join(root, 'beta-build.version');

export function sameBetaBuild(root: string, version: string): boolean {
  try {
    return readBoundedFileNoFollowSync(marker(root), 128)?.toString('utf8') === version;
  } catch {
    return false;
  }
}

export function noteBetaBuild(root: string, version: string) {
  if (sameBetaBuild(root, version)) return;
  const file = marker(root);
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.size > 128)) return;
  const temp = stageExclusiveFileSync(file, version, 0o600);
  renameSyncWithRetry(temp, file);
}
