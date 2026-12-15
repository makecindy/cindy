import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { sessions } from '../localDb/schema.js';

export async function bindHookWorktree(
  id: string, from: string, project: string, destination: string, assertCurrent: () => void, sameRoute?: SQL,
): Promise<void> {
  assertCurrent();
  const owner = getCurrentDbClientSnapshot();
  if (!owner) throw new Error('Project account unavailable');
  const changed = await drizzleForWrite(owner.client, assertCurrent).update(sessions)
    .set({ workingDir: destination, worktreePath: destination, sdkSessionId: null, updatedAt: Date.now() })
    .where(and(sameRoute, eq(sessions.id, id), eq(sessions.status, 'active'),
      eq(sessions.workingDir, from), isNull(sessions.remoteHostId), isNull(sessions.worktreePath),
      from === project ? undefined : eq(sessions.projectDir, project))).run();
  if (changed.changes !== 1) throw new Error('Task workspace changed during preparation');
}
