import { lstatSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { assertProjectRoot, captureProjectRoot } from '@cindy/maker-core/at-resources';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readBoundedFileNoFollowWithStat } from '../../../desktop/src/main/utils/readBoundedFile.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';

const MAX_REGISTRY_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const requiredStrings = ['name', 'baseRepo', 'branch', 'sourceBranch', 'createdAt'] as const satisfies readonly (keyof WorktreeMeta)[];

function registryRevisionMatches(file: string, expected: BigIntStats): boolean {
  try {
    const current = lstatSync(file, { bigint: true });
    return current.isFile() && current.nlink === 1n && current.dev === expected.dev
      && current.ino !== 0n && current.ino === expected.ino && current.mode === expected.mode
      && current.size === expected.size && current.mtimeNs === expected.mtimeNs && current.ctimeNs === expected.ctimeNs;
  } catch {
    return false;
  }
}

export async function findAtResourceWorktree(profileDir: string, requested: string, ownerId: string,
  readSession: (id: string) => Promise<{ id: string; status: string } | null>, check: () => void) {
  const file = path.join(profileDir, 'worktrees.json');
  check();
  try {
    const snapshot = await readBoundedFileNoFollowWithStat(file, MAX_REGISTRY_BYTES, {
      containWithin: profileDir, nonBlocking: true, rejectHardLinks: true,
    });
    check();
    if (!snapshot || snapshot.stat.ino === 0n) return null;
    const { bytes, stat: revision } = snapshot;
    const registry: unknown = JSON.parse(bytes.toString('utf8'));
    if (!isRecord(registry) || !isRecord(registry.worktrees)) return null;
    for (const [id, entry] of Object.entries(registry.worktrees)) {
      if (!isRecord(entry) || !id.trim() || entry.sessionId !== id || typeof entry.path !== 'string'
        || !path.isAbsolute(entry.path) || path.relative(entry.path, requested) !== '' || entry.quarantinePath !== undefined
        || !requiredStrings.every(field => typeof entry[field] === 'string')) continue;
      if (!isRecord(entry.ownerStamp) || entry.ownerStamp.dataOwnerId !== ownerId) continue;
      const isActive = async (guard: () => void) => {
        const session = await readSession(id);
        guard();
        return session?.id === id && session.status === 'active';
      };
      if (!await isActive(check)) continue;
      const root = await captureProjectRoot(entry.path, false);
      check();
      return {
        root,
        async prepareReply(guard: () => void) {
          guard();
          if (!await isActive(guard)) throwIpcError('PERMISSION_DENIED', 'Worktree session changed');
          await assertProjectRoot(root);
          return () => {
            guard();
            if (!registryRevisionMatches(file, revision)) {
              throwIpcError('PERMISSION_DENIED', 'Worktree registration changed');
            }
          };
        },
      };
    }
    return null;
  } catch {
    check();
    return null;
  }
}
