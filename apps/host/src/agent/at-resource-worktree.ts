import path from 'node:path';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';

const MAX_REGISTRY_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const requiredStrings = ['name', 'baseRepo', 'branch', 'sourceBranch', 'createdAt'] as const satisfies readonly (keyof WorktreeMeta)[];

export async function findAtResourceWorktree(profileDir: string, requested: string, ownerId: string,
  readSession: (id: string) => Promise<{ id: string; status: string } | null>, check: () => void) {
  const file = path.join(profileDir, 'worktrees.json');
  check();
  try {
    const data = await readBoundedFileNoFollow(file, MAX_REGISTRY_BYTES, {
      containWithin: profileDir, nonBlocking: true, rejectHardLinks: true,
    });
    check();
    const registry: unknown = data && JSON.parse(data.toString('utf8'));
    if (!isRecord(registry) || !isRecord(registry.worktrees)) return null;
    for (const [id, entry] of Object.entries(registry.worktrees)) {
      if (!isRecord(entry) || !id.trim() || entry.sessionId !== id || typeof entry.path !== 'string'
        || !path.isAbsolute(entry.path) || path.relative(entry.path, requested) !== '' || entry.quarantinePath !== undefined
        || !requiredStrings.every(field => typeof entry[field] === 'string')) continue;
      if (!isRecord(entry.ownerStamp) || entry.ownerStamp.dataOwnerId !== ownerId) continue;
      const session = await readSession(id);
      check();
      if (session?.id !== id || session.status !== 'active') continue;
      const root = await captureProjectRoot(entry.path, false);
      check();
      return root;
    }
    return null;
  } catch {
    check();
    return null;
  }
}
