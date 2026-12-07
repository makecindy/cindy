import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { withStableOwnerBoundaryMutation } from '../../../desktop/src/main/authBoundaryQuarantine.js';
import * as archiveIO from '../../../desktop/src/main/worktree/recoveryArchiveIO.js';
import { restoreRecordedWorktreeWith } from '../../../desktop/src/main/worktree/restoreRecoveryCore.js';
import { restoreWorktreeFromPlan, type WorktreeRestoreResult } from '../../../desktop/src/main/worktree/restoreMutation.js';
import { withWorktreeResourceLock } from '../../../desktop/src/main/worktree/resourceLock.js';
import { withWorktreeRestoreMutation } from '../../../desktop/src/main/worktree/restoreLock.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { readHostWorktreeRestorePlan } from './worktree-restore-status.js';

type ReadScope = Parameters<typeof readHostWorktreeRestorePlan>[2];

export async function restoreHostWorktree(
  profile: string, sessionId: string, ownerId: string, scopeForRequest: () => Promise<ReadScope>,
  assertCurrent: () => void,
): Promise<WorktreeRestoreResult> {
  const readPlan = async () => {
    if (path.relative(profile, getUserDataDir()) !== '') throw new Error('Worktree profile changed');
    const input = await scopeForRequest();
    const plan = await readHostWorktreeRestorePlan(profile, sessionId, input, 'write');
    assertCurrent();
    return plan;
  };
  const archiveDir = path.join(profile, 'worktree-recycle');
  async function withKey(archive: archiveIO.WorktreeRecoveryArchive, task: (key: Buffer) => Promise<void>) {
    const store = await createCredentialStore({
      userDataDir: profile, keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
    });
    const key = Buffer.from(store.decrypt(archive.encryptedKey), 'base64');
    try { await task(key); } finally { key.fill(0); }
  }
  const restoreRecord = (id: string, checkout: string) => restoreRecordedWorktreeWith(id, checkout, {
    inventoryWorktree: root => archiveIO.inventoryWorktree(root),
    verifyRecoveryArchive: archive => withKey(archive, key => archiveIO.verifyRecoveryArchive(archive, archiveDir, key)),
    extractRecoveryArchive: (archive, target, keep = false) =>
      withKey(archive, key => archiveIO.extractRecoveryArchive(archive, target, keep, archiveDir, key)),
    async withRuntimeGuard(task) {
      if (process.platform !== 'win32') return task(() => true);
      const lease = await acquireWindowsPackagedInstanceBarrier({
        userDataDir: profile, programName: BRAND_IDENTITY.executableName,
      });
      try { return await task(() => lease.isHeld()); } finally { await lease.release(); }
    },
  });
  return withWorktreeRestoreMutation(sessionId, async () => {
    const first = await readPlan();
    if (first.status.state === 'no-worktree' || first.status.state === 'gone') {
      return { ok: false, reason: first.status.state };
    }
    const checkout = first.status.worktreePath;
    return withWorktreeResourceLock(checkout, () => withStableOwnerBoundaryMutation(ownerId, async () => {
      const plan = await readPlan();
      if (!('worktreePath' in plan.status) || plan.status.worktreePath !== checkout) {
        return { ok: false, reason: 'no-worktree' };
      }
      await mkdir(path.join(profile, '.dev-instances'), { recursive: true });
      assertCurrent();
      return restoreWorktreeFromPlan(sessionId, plan, restoreRecord, ownerId);
    }));
  });
}
