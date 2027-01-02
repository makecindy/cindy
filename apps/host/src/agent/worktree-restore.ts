import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { acquireWindowsPackagedInstanceBarrier } from '../../../desktop/src/main/windowsPackagedInstanceBarrier.js';
import { readDesktopProcessIdentity } from '../../../desktop/src/main/desktopProcessIdentity.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { withStableOwnerBoundaryMutation } from '../../../desktop/src/main/authBoundaryQuarantine.js';
import * as archiveIO from '../../../desktop/src/main/worktree/recoveryArchiveIO.js';
import { restoreRecordedWorktreeWith } from '../../../desktop/src/main/worktree/restoreRecoveryCore.js';
import { recoverReservedProjectForSend, restoreWorktreeFromPlan, type WorktreeRestoreResult } from '../../../desktop/src/main/worktree/restoreMutation.js';
import { pathKey } from '../../../desktop/src/main/worktree/liveSessionRefs.js';
import { withWorktreeResourceLock } from '../../../desktop/src/main/worktree/resourceLock.js';
import { withWorktreeRestoreMutation } from '../../../desktop/src/main/worktree/restoreLock.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { readHostWorktreeRestorePlan } from './worktree-restore-status.js';

import { isHeldProfileSingleton } from './profile-coexistence.js';

type ReadScope = Parameters<typeof readHostWorktreeRestorePlan>[2];

export async function isPackagedWorktreeClient(
  profile: string, pid: number, readIdentity = readDesktopProcessIdentity,
): Promise<boolean> {
  try {
    const canonicalProfile = await realpath(profile);
    const file = path.join(canonicalProfile, '.dev-instances', `${pid}.json`);
    if (path.relative(file, await realpath(file)) !== '') return false;
    const readRegistration = () => readBoundedFileNoFollow(file, 32 * 1024, {
      containWithin: canonicalProfile, nonBlocking: true, rejectHardLinks: true,
    });
    const raw = await readRegistration();
    if (!raw) return false;
    const record = JSON.parse(raw.toString('utf8'));
    if (record?.schemaVersion !== 1 || record.pid !== pid || record.runtime !== 'client'
      || record.worktreeLeaseProtocol !== 1 || !['starting', 'ready'].includes(record.state)
      || typeof record.userDataDir !== 'string' || !path.isAbsolute(record.userDataDir)
      || path.relative(profile, record.userDataDir) !== '' || !record.processIdentity) return false;
    const identity = await readIdentity(pid);
    if (!identity || identity.startedAtMs !== record.processIdentity.startedAtMs
      || identity.executablePath !== record.processIdentity.executablePath) return false;
    const executable = path.basename(identity.executablePath).toLowerCase();
    if (executable !== `${BRAND_IDENTITY.executableName.toLowerCase()}.exe`) return false;
    const appRoot = path.join(path.dirname(identity.executablePath), 'resources', 'app.asar');
    return typeof record.rootDir === 'string' && path.isAbsolute(record.rootDir)
      && path.relative(appRoot, record.rootDir) === '' && (await readRegistration())?.equals(raw) === true;
  } catch {
    return false;
  }
}

export async function withWindowsWorktreeGuard<T>(profile: string, current: () => boolean,
  task: (held: () => boolean) => Promise<T>, acquire = acquireWindowsPackagedInstanceBarrier,
  owns = isHeldProfileSingleton, registered = isPackagedWorktreeClient): Promise<T> {
  let helper: number | undefined;
  const lease = await acquire({
    userDataDir: profile, programName: BRAND_IDENTITY.executableName,
    async verifyClientOwner(pid) {
      if (!owns(pid, profile)) return registered(profile, pid);
      helper = pid;
      return true;
    },
  });
  const held = () => current() && lease.isHeld() && (helper === undefined || owns(helper, profile));
  try {
    if (!held()) throw new Error('Worktree recovery lost write admission');
    return await task(held);
  } finally { await lease.release(); }
}

export async function restoreHostWorktree(
  profile: string, sessionId: string, ownerId: string, scopeForRequest: () => Promise<ReadScope>,
  assertCurrent: () => void,
  missingWorkingDir?: string,
): Promise<WorktreeRestoreResult> {
  const readPlan = async () => {
    if (path.relative(profile, getUserDataDir()) !== '') throw new Error('Worktree profile changed');
    const input = await scopeForRequest();
    const plan = await readHostWorktreeRestorePlan(profile, sessionId, input, 'write');
    assertCurrent();
    return { plan, input };
  };
  const archiveDir = path.join(profile, 'worktree-recycle');
  async function withKey(archive: archiveIO.WorktreeRecoveryArchive, task: (key: Buffer) => Promise<void>) {
    const store = await createCredentialStore({
      userDataDir: profile, keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
    });
    assertCurrent();
    const key = Buffer.from(store.decrypt(archive.encryptedKey), 'base64');
    try { await task(key); } finally { key.fill(0); }
  }
  const restoreRecord = (id: string, checkout: string) => restoreRecordedWorktreeWith(id, checkout, {
    inventoryWorktree: root => archiveIO.inventoryWorktree(root),
    verifyRecoveryArchive: archive => withKey(archive, key => archiveIO.verifyRecoveryArchive(archive, archiveDir, key)),
    extractRecoveryArchive: (archive, target, keep = false) =>
      withKey(archive, key => archiveIO.extractRecoveryArchive(archive, target, keep, archiveDir, key)),
    async withRuntimeGuard(task) {
      const check = () => { assertCurrent(); return true; };
      if (process.platform !== 'win32') return task(check);
      return withWindowsWorktreeGuard(profile, check, task);
    },
  });
  return withWorktreeRestoreMutation(sessionId, async () => {
    const { plan: first } = await readPlan();
    if (first.status.state === 'no-worktree' || first.status.state === 'gone') {
      return { ok: false, reason: first.status.state };
    }
    const checkout = first.status.worktreePath;
    return withWorktreeResourceLock(checkout, () => withStableOwnerBoundaryMutation(ownerId, async () => {
      const { plan, input } = await readPlan();
      if (!('worktreePath' in plan.status) || plan.status.worktreePath !== checkout) {
        return { ok: false, reason: 'no-worktree' };
      }
      await mkdir(path.join(profile, '.dev-instances'), { recursive: true });
      assertCurrent();
      const result = await restoreWorktreeFromPlan(sessionId, plan, restoreRecord, ownerId, assertCurrent);
      if (missingWorkingDir && result.ok && result.snapshotApplied !== false && plan.status.state === 'present') {
        const row = input.scope.sessions.get(sessionId);
        if (pathKey(row?.workingDir) === pathKey(missingWorkingDir) && pathKey(row?.worktreePath) === pathKey(checkout)) {
          await recoverReservedProjectForSend(sessionId, checkout, missingWorkingDir, input.owner, assertCurrent);
        }
      }
      return result;
    }));
  });
}
