/**
 * Shared Desktop + Node Host lookup of authoritative local roots permitted as remote
 * `workdir` targets/sources for cross-device resumable file transfer (zero Electron imports).
 *
 * Fails closed: if the local owner database is unavailable or uninitialized, returns `[]`
 * so arbitrary filesystem directories are never accepted merely because they exist on disk.
 */

import { and, isNull, ne } from 'drizzle-orm';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { readProjectDirectories } from '../projectDirectoryStore.js';
import { checkRemoteWorkingDir } from './remote-workdir-guard.js';
import { validateAuthorizedTransferWorkdir } from './resumableFileTransferCore.js';

export async function listAuthorizedLocalTransferRoots(): Promise<string[]> {
  const roots = new Set<string>();
  try {
    const db = getDbClient().drizzle;
    const rows = await db
      .select({
        workingDir: sessions.workingDir,
        projectDir: sessions.projectDir,
      })
      .from(sessions)
      .where(and(isNull(sessions.remoteHostId), ne(sessions.status, 'deleted')));
    for (const row of rows) {
      if (typeof row.workingDir === 'string' && row.workingDir.trim()) {
        roots.add(row.workingDir.trim());
      }
      if (typeof row.projectDir === 'string' && row.projectDir.trim()) {
        roots.add(row.projectDir.trim());
      }
    }
  } catch {
    // Fail closed when local DB is not initialized for the current owner.
    return [];
  }

  try {
    const projectDirs = readProjectDirectories();
    for (const [projectKey, entries] of Object.entries(projectDirs)) {
      if (projectKey.startsWith('local:')) {
        const keyDir = projectKey.slice('local:'.length).trim();
        if (keyDir) roots.add(keyDir);
      }
      for (const entry of entries) {
        if (typeof entry.path === 'string' && entry.path.trim()) {
          roots.add(entry.path.trim());
        }
      }
    }
  } catch {
    // Project directory overrides are optional; session roots already captured above.
  }

  return [...roots];
}

export function validateLocalAuthorizedTransferWorkdir(
  workdir: string,
): Promise<{ ok: true; canonicalDir: string } | { ok: false; message: string }> {
  return validateAuthorizedTransferWorkdir(workdir, {
    probeDirectory: (dir) => checkRemoteWorkingDir(dir),
    listAuthorizedRoots: listAuthorizedLocalTransferRoots,
  });
}
