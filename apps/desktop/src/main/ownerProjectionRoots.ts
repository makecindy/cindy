import fsSync from 'node:fs';
import path from 'node:path';

import { isMissing } from './concurrentInstanceScan.js';

export function sharedLegacyGhostRootDirs(userDataDir: string): string[] {
  return [path.join(userDataDir, 'cindy-brain'), path.join(userDataDir, 'brain')];
}

const OWNER_STORAGE_KEY_RE = /^[a-f0-9]{20}$/;

export function listLegacyOwnerProjectionRoots(userDataDir: string): string[] {
  const ownersRoot = path.join(userDataDir, 'owners');
  const roots = [
    ...sharedLegacyGhostRootDirs(userDataDir),
  ];
  let entries: fsSync.Dirent[];
  try {
    entries = fsSync.readdirSync(ownersRoot, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return roots;
    throw error;
  }
  for (const entry of entries) {
    if (!OWNER_STORAGE_KEY_RE.test(entry.name)) continue;
    const ownerRoot = path.join(ownersRoot, entry.name);
    let ownerStat: fsSync.Stats;
    try {
      ownerStat = fsSync.lstatSync(ownerRoot);
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
    if (!ownerStat.isDirectory() || ownerStat.isSymbolicLink()) {
      throw new Error(`owner projection namespace is not a regular directory: ${ownerRoot}`);
    }
    roots.push(
      path.join(ownerRoot, 'brain'),
      path.join(ownerRoot, 'cindy-brain'),
      path.join(ownerRoot, 'ghost-install-state'),
    );
  }
  return roots;
}
