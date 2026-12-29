import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { sessions } from '../localDb/schema.js';
import { getDbClient } from '../localDb/client/current.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isSharedGuestInput } from '../maker-host/sharedGuestTurnRegistry.js';
import { isRecoveredProjectReservation } from '../../shared/managedWorktreePaths.js';
import { parseManagedWorktreePath } from './restorePlanCore.js';
import { pathKey } from './liveSessionRefs.js';
import { captureOwnerStamp, getForRead } from './worktreeStore.js';
import { createWorktree, restoreReservation } from './WorktreeManager.js';

export function recoveredProjectGeneration(id: string): string | undefined {
  const meta = getForRead(id);
  return isRecoveredProjectReservation(meta) ? meta.generation : undefined;
}

export interface ProjectBinding {
  workingDir?: string | null;
  projectDir?: string | null;
  worktreePath?: string | null;
  status?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

export async function readProjectBinding(id: string): Promise<ProjectBinding | undefined> {
  const [row] = await getDbClient().drizzle.select({
    workingDir: sessions.workingDir, worktreePath: sessions.worktreePath, projectDir: sessions.projectDir,
    status: sessions.status, remoteHostId: sessions.remoteHostId, agentDeviceId: sessions.agentDeviceId,
  }).from(sessions).where(eq(sessions.id, id)).limit(1);
  return row;
}

export async function reserveRecoveredProject(
  id: string, dir: string, agentKind: string | undefined,
  readBinding: () => Promise<ProjectBinding | null | undefined>,
  assertWritable: () => void,
): Promise<boolean> {
  const target = path.resolve(dir);
  const targetKey = pathKey(target);
  const parsed = parseManagedWorktreePath(target);
  if (!targetKey || !parsed || !agentKind || !['claude-code', 'codex', 'pi'].includes(agentKind)) return false;
  const baseKey = pathKey(parsed.baseRepo);
  const scope = activeOwnerScopeKey();
  const owner = captureOwnerStamp().dataOwnerId;
  const guard = () => {
    assertWritable();
    if (!owner || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope ||
        captureOwnerStamp().dataOwnerId !== owner || isSharedGuestInput(id)) {
      throw new Error('Project recovery ownership changed');
    }
  };
  guard();
  const row = await readBinding();
  if (!row?.workingDir || row.status !== 'active' || row.remoteHostId || row.agentDeviceId ||
      pathKey(row.workingDir) !== targetKey ||
      (row.worktreePath && pathKey(row.worktreePath) !== targetKey) ||
      (row.projectDir && pathKey(row.projectDir) !== baseKey) ||
      (!row.worktreePath && !row.projectDir)) return false;
  guard();
  const previous = getForRead(id);
  if (previous && (previous.ownerStamp?.dataOwnerId !== owner || previous.sessionId !== id ||
      pathKey(previous.path) !== targetKey || pathKey(previous.baseRepo) !== baseKey || !previous.generation ||
      previous.quarantinePath || previous.ephemeral || previous.backgroundCheckoutPending ||
      previous.pendingSessionTransfer || previous.activatingBranch)) return false;
  if (previous?.pendingCommit) {
    await restoreReservation(previous, guard);
    return true;
  }
  if (!await lstat(target).then(() => false, error => error.code === 'ENOENT')) return false;
  guard();
  const result = await createWorktree({
    sessionId: id, name: parsed.name, sourceBranch: 'HEAD', baseRepo: parsed.baseRepo,
    onDemand: true, agentKind, sparseProfile: previous?.sparseProfile,
  }, {
    assertWriteAllowed: guard, deferDbSync: !!row.worktreePath,
    recoverMissing: { path: target, generation: previous?.generation ?? null },
  });
  guard();
  return result.ok && pathKey(result.meta.path) === targetKey && isRecoveredProjectReservation(result.meta);
}
