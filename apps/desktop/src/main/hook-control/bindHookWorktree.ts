import { and, eq, isNull } from 'drizzle-orm';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { sessions } from '../localDb/schema.js';

export async function bindHookWorktree(
  id: string, from: string, project: string, destination: string,
  authorize: () => void | Promise<unknown>, assertWriteAllowed?: () => void,
): Promise<void> {
  const owner = getCurrentDbClientSnapshot();
  if (!owner) throw new Error('Project account unavailable');
  const checkWrite = () => {
    assertWriteAllowed?.();
    if (owner !== getCurrentDbClientSnapshot()) throw new Error('Project account changed');
  };
  const pending = authorize();
  if (pending) await pending;
  checkWrite();
  const changed = await drizzleForWrite(owner.client, checkWrite).update(sessions)
    .set({ workingDir: destination, worktreePath: destination, sdkSessionId: null, updatedAt: Date.now() })
    .where(and(eq(sessions.id, id), eq(sessions.status, 'active'),
      eq(sessions.workingDir, from), isNull(sessions.remoteHostId), isNull(sessions.worktreePath),
      from === project ? undefined : eq(sessions.projectDir, project))).run();
  if (changed.changes !== 1) throw new Error('Task workspace changed during preparation');
}
