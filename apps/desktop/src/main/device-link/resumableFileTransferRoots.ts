/**
 * Shared Desktop + Node Host lookup of authoritative local roots permitted as remote
 * `workdir` targets/sources for cross-device resumable file transfer (zero Electron imports).
 *
 * Fails closed:
 * - If the local owner database is unavailable or uninitialized, returns `[]` so arbitrary
 *   filesystem directories are never accepted merely because they exist on disk.
 * - Remote SSH projects (`remote:*`) and other devices' projects (`device:<other>:*`) NEVER
 *   authorize local directories on this execution device.
 * - Read-only attached directories (`access: 'read'` or session `extraDirs`) authorize
 *   downloads (`'read'`) only and are rejected for uploads (`'write'`).
 */

import type { ProjectDirectory } from '@cindy/maker-shared/project-alias-sync';
import { and, isNull, ne } from 'drizzle-orm';
import { normalizeProjectKey } from '../../shared/projectKeys.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { readProjectDirectories } from '../projectDirectoryStore.js';
import { checkRemoteWorkingDir } from './remote-workdir-guard.js';
import {
  validateAuthorizedTransferWorkdir,
  type AuthorizedTransferRoot,
  type TransferWorkdirAccessMode,
} from './resumableFileTransferCore.js';

export interface LocalTransferSessionRow {
  workingDir?: string | null;
  projectDir?: string | null;
  remoteHostId?: string | null;
  status?: string | null;
  extraDirs?: string | null;
  writableDirs?: string | null;
}

export interface CollectAuthorizedLocalTransferRootsInput {
  sessionRows: readonly LocalTransferSessionRow[];
  projectDirectories: Record<string, readonly ProjectDirectory[]>;
  /** Current execution device id; required to accept `device:<selfDeviceId>:<dir>` project keys. */
  selfDeviceId?: string | null;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

function addRootAccess(
  roots: Map<string, TransferWorkdirAccessMode>,
  rawPath: string | null | undefined,
  access: TransferWorkdirAccessMode,
): void {
  if (typeof rawPath !== 'string') return;
  const trimmed = rawPath.trim();
  if (!trimmed) return;
  const prev = roots.get(trimmed);
  if (prev === 'write') return;
  roots.set(trimmed, access === 'write' ? 'write' : 'read');
}

/**
 * Pure collector shared by Desktop, Node Host, and unit tests: extracts local-only roots
 * for the current execution device while preserving `'read'` vs `'write'` access levels.
 */
export function collectAuthorizedLocalTransferRoots(
  input: CollectAuthorizedLocalTransferRootsInput,
): AuthorizedTransferRoot[] {
  const roots = new Map<string, TransferWorkdirAccessMode>();
  const selfDeviceId =
    typeof input.selfDeviceId === 'string' && input.selfDeviceId.trim()
      ? input.selfDeviceId.trim()
      : null;

  for (const row of input.sessionRows) {
    if (row.remoteHostId != null && String(row.remoteHostId).trim() !== '') continue;
    if (row.status === 'deleted') continue;
    addRootAccess(roots, row.workingDir, 'write');
    addRootAccess(roots, row.projectDir, 'write');
    for (const dir of parseJsonStringArray(row.writableDirs)) {
      addRootAccess(roots, dir, 'write');
    }
    for (const dir of parseJsonStringArray(row.extraDirs)) {
      addRootAccess(roots, dir, 'read');
    }
  }

  for (const [rawProjectKey, entries] of Object.entries(input.projectDirectories)) {
    const normalizedKey = normalizeProjectKey(rawProjectKey);
    if (!normalizedKey) continue;

    // SSH remote projects never authorize local directories on this device.
    if (normalizedKey.startsWith('remote:')) continue;

    let projectRootDir: string | null = null;
    if (normalizedKey.startsWith('local:')) {
      projectRootDir = normalizedKey.slice('local:'.length);
    } else if (normalizedKey.startsWith('device:')) {
      const rest = normalizedKey.slice('device:'.length);
      const sep = rest.indexOf(':');
      if (sep < 0) continue;
      let keyDeviceId: string;
      try {
        keyDeviceId = decodeURIComponent(rest.slice(0, sep));
      } catch {
        continue;
      }
      if (!selfDeviceId || keyDeviceId !== selfDeviceId) continue;
      projectRootDir = rest.slice(sep + 1);
    } else {
      continue;
    }

    addRootAccess(roots, projectRootDir, 'write');
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!entry || typeof entry.path !== 'string') continue;
        addRootAccess(roots, entry.path, entry.access === 'write' ? 'write' : 'read');
      }
    }
  }

  return [...roots.entries()].map(([rootPath, access]) => ({ path: rootPath, access }));
}

export interface LocalAuthorizedTransferRootsOptions {
  getSelfDeviceId?: () => string | null | undefined;
}

export async function listAuthorizedLocalTransferRoots(
  options?: LocalAuthorizedTransferRootsOptions,
): Promise<AuthorizedTransferRoot[]> {
  let sessionRows: LocalTransferSessionRow[];
  try {
    const db = getDbClient().drizzle;
    sessionRows = await db
      .select({
        workingDir: sessions.workingDir,
        projectDir: sessions.projectDir,
        remoteHostId: sessions.remoteHostId,
        status: sessions.status,
        extraDirs: sessions.extraDirs,
        writableDirs: sessions.writableDirs,
      })
      .from(sessions)
      .where(and(isNull(sessions.remoteHostId), ne(sessions.status, 'deleted')));
  } catch {
    // Fail closed when local DB is not initialized for the current owner.
    return [];
  }

  let projectDirectories: Record<string, ProjectDirectory[]> = {};
  try {
    projectDirectories = readProjectDirectories();
  } catch {
    // Project directory overrides are optional; session roots already captured above.
  }

  return collectAuthorizedLocalTransferRoots({
    sessionRows,
    projectDirectories,
    selfDeviceId: options?.getSelfDeviceId?.() ?? null,
  });
}

export function createLocalAuthorizedTransferWorkdirValidator(
  options?: LocalAuthorizedTransferRootsOptions,
) {
  return (
    workdir: string,
    mode: TransferWorkdirAccessMode,
  ): Promise<{ ok: true; canonicalDir: string } | { ok: false; message: string }> =>
    validateAuthorizedTransferWorkdir(workdir, mode, {
      probeDirectory: (dir) => checkRemoteWorkingDir(dir),
      listAuthorizedRoots: () => listAuthorizedLocalTransferRoots(options),
    });
}

export function validateLocalAuthorizedTransferWorkdir(
  workdir: string,
  mode: TransferWorkdirAccessMode,
): Promise<{ ok: true; canonicalDir: string } | { ok: false; message: string }> {
  return validateAuthorizedTransferWorkdir(workdir, mode, {
    probeDirectory: (dir) => checkRemoteWorkingDir(dir),
    listAuthorizedRoots: () => listAuthorizedLocalTransferRoots(),
  });
}
