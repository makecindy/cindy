import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { sessions } from '../localDb/schema.js';

export async function bindHookWorktree(
  id: string, from: string, project: string, destination: string, assertCurrent: () => void,
  binding?: { authorize(): Promise<unknown>; sameRoute?: SQL },
): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) throw new Error('Project account unavailable');
  const checkWrite = () => {
    assertCurrent();
    if (owner !== getCurrentDbClientSnapshot()) throw new Error('Project account changed');
  };
  if (binding) await binding.authorize();
  checkWrite();
  const storedDestination = normalizeWorkingDirForStorage(destination) ?? destination;
  const changed = await drizzleForWrite(owner.client, checkWrite).update(sessions)
    .set({ workingDir: storedDestination, worktreePath: storedDestination, sdkSessionId: null, updatedAt: Date.now() })
    .where(and(binding?.sameRoute, eq(sessions.id, id), eq(sessions.status, 'active'),
      eq(sessions.workingDir, from), isNull(sessions.remoteHostId), isNull(sessions.worktreePath),
      from === project ? undefined : eq(sessions.projectDir, project))).run();
  if (changed.changes !== 1) throw new Error('Task workspace changed during preparation');
}
