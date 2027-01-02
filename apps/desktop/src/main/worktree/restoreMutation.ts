import {
  clearSnapshotRef,
  getRestorableAutoStashSha,
  getRestorableSnapshotSha,
  markSnapshotConsumed,
} from './dirty';
import { gitExec, GitExecError } from './gitExec';
import { ensureManagedWorktreeExcluded } from './managedWorktreeExclude';
import {
  buildMultiboxGitEnv,
  buildMultiboxRestoreArgs,
  deferCarriedMultiboxConfig,
  logMultiboxAddResult,
  parseMultiboxAddResult,
  shouldUseMultibox,
} from './multibox';
import { applyWorktreeSparseProfile, requireWorktreeSparseProfile, type ResolvedWorktreeSparseProfile } from './sparseProfiles';
import { withMultiboxHeavyOpQueue } from './worktreeConcurrency';
import { applyWorktreeIncludeFile } from './includePatternsEngine';
import path from 'node:path';
import { isAppSessionBoundaryPending, getActiveDataOwnerPushStamp } from '../appSessionState';
import { recoverCheckoutReservation, checkReservation } from './checkoutReservationCore';
import { pathKey } from './liveSessionRefs';
import { copyClaudeSiviDirs } from './WorktreeManager';
import { clearBackgroundCheckoutFailure } from './backgroundCheckoutFailure';
import {
  findPendingSnapshot,
  type getWorktreeRestorePlan,
  localBranchRef,
  originBranchRef,
  parseManagedWorktreePath,
  type ParsedManagedPath,
  type WorktreeRestoreFailureReason,
} from './restorePlanCore';
import * as store from './worktreeStore';
import { createLogger, maskPath } from '../logger';
import { describeErrorChain } from '../utils/errorChain';

import type { RecordedWorktreeRestoreResult } from './restoreRecoveryCore';
import type { WorktreeMeta } from './types';

const log = createLogger('worktreeRestore');

interface RestoredWorktreeExtras {
  sparseProfile?: string;
  multibox?: boolean;
  multiboxEnv?: Record<string, string>;
  multiboxWarnings?: string[];
}

const pendingRestoredExtras = new Map<string, RestoredWorktreeExtras>();

function pendingExtrasKey(sessionId: string, worktreePath: string, owner: string): string {
  return JSON.stringify([owner, sessionId, pathKey(worktreePath)]);
}

export interface WorktreeRestoreResult {
  ok: boolean;
  snapshotApplied?: boolean;
  reason?: 'gone' | 'no-worktree' | WorktreeRestoreFailureReason;
  detail?: string;
}

export async function refExists(baseRepo: string, ref: string): Promise<boolean> {
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', '--quiet', ref], baseRepo);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function ensureLocalBranchForRestore(baseRepo: string, branch: string, assertWritable: () => void): Promise<void> {
  if (await refExists(baseRepo, localBranchRef(branch))) return;
  const remoteRef = originBranchRef(branch);
  if (!(await refExists(baseRepo, remoteRef))) {
    throw new Error(`restorable branch not found: ${branch}`);
  }
  try {
    assertWritable();
    await gitExec(['branch', branch, remoteRef], baseRepo);
  } catch (err) {
    if (await refExists(baseRepo, localBranchRef(branch))) return;
    throw err;
  }
}

async function addRestoredWorktree(
  baseRepo: string,
  worktreePath: string,
  branch: string,
  snapshot: string | undefined,
  assertWritable: () => void,
  sparseProfile?: ResolvedWorktreeSparseProfile,
): Promise<RestoredWorktreeExtras> {
  assertWritable();
  await ensureManagedWorktreeExcluded(baseRepo, worktreePath);
  if (sparseProfile) {
    const addArgs = ['-c', 'core.longpaths=true', 'worktree', 'add', '--no-checkout', worktreePath, branch];
    try {
      assertWritable();
      await gitExec(addArgs, baseRepo);
    } catch (err) {
      if (!(err instanceof GitExecError) || !/filename too long|core\.longpaths/i.test(err.stderr)) {
        throw err;
      }
      assertWritable();
      await gitExec(['config', '--global', 'core.longpaths', 'true']);
      assertWritable();
      await gitExec(addArgs, baseRepo);
    }
    assertWritable();
    await applyWorktreeSparseProfile(worktreePath, sparseProfile);
    return { sparseProfile: sparseProfile.id };
  }
  if (await shouldUseMultibox(baseRepo, { purpose: 'restore' })) {
    const { stdout } = await withMultiboxHeavyOpQueue(
      () => {
        assertWritable();
        return gitExec(buildMultiboxRestoreArgs(worktreePath, branch), baseRepo, { extraEnv: buildMultiboxGitEnv() });
      },
      { baseRepo },
    );
    const parsed = parseMultiboxAddResult(stdout);
    logMultiboxAddResult(worktreePath, stdout, parsed);
    if (snapshot) {
      assertWritable();
      await deferCarriedMultiboxConfig(baseRepo, worktreePath, snapshot);
    }
    const multiboxEnv = parsed && Object.keys(parsed.environment).length > 0 ? parsed.environment : undefined;
    const multiboxWarnings = parsed && parsed.warnings.length > 0 ? parsed.warnings : undefined;
    return {
      multibox: true,
      ...(multiboxEnv ? { multiboxEnv } : {}),
      ...(multiboxWarnings ? { multiboxWarnings } : {}),
    };
  }
  const addArgs = ['-c', 'core.longpaths=true', 'worktree', 'add', worktreePath, branch];
  try {
    assertWritable();
    await gitExec(addArgs, baseRepo);
  } catch (err) {
    if (!(err instanceof GitExecError) || !/filename too long|core\.longpaths/i.test(err.stderr)) {
      throw err;
    }
    assertWritable();
    await gitExec(['config', '--global', 'core.longpaths', 'true']);
    assertWritable();
    await gitExec(addArgs, baseRepo);
  }
  return {};
}

async function applyPendingSnapshot(
  baseRepo: string,
  worktreePath: string,
  sessionId: string,
  worktreeName: string,
  assertWritable: () => void,
): Promise<boolean> {
  const pending = await findPendingSnapshot({ getRestorableSnapshotSha, getRestorableAutoStashSha }, baseRepo, sessionId, worktreeName);
  if (!pending) return true;
  try {
    assertWritable();
    await gitExec(['stash', 'apply', pending.sha], worktreePath);
    if (pending.source === 'snapshot') {
      assertWritable();
      await clearSnapshotRef(baseRepo, sessionId);
    }
    assertWritable();
    await markSnapshotConsumed(baseRepo, sessionId, pending.sha);
    return true;
  } catch (err) {
    log.warn(
      `[restore] snapshot apply failed for ${worktreePath} (${pending.sha.slice(0, 12)}):`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

function restoredWorktreeMeta(
  sessionId: string,
  parsed: ParsedManagedPath,
  worktreePath: string,
  branch: string,
  extras?: RestoredWorktreeExtras,
): WorktreeMeta {
  return {
    sessionId,
    name: parsed.name,
    path: worktreePath,
    baseRepo: parsed.baseRepo,
    branch,
    sourceBranch: branch,
    createdAt: new Date().toISOString(),
    ...(extras?.sparseProfile ? { sparseProfile: extras.sparseProfile } : {}),
    ...(extras?.multibox ? { multibox: true } : {}),
    ...(extras?.multiboxEnv ? { multiboxEnv: extras.multiboxEnv } : {}),
    ...(extras?.multiboxWarnings?.length ? { multiboxWarnings: extras.multiboxWarnings } : {}),
  };
}

async function finishRestoredWorktree(
  sessionId: string,
  parsed: ParsedManagedPath,
  worktreePath: string,
  branch: string,
  extras: RestoredWorktreeExtras | undefined,
  assertWritable: () => void,
): Promise<void> {
  assertWritable();
  await copyClaudeSiviDirs(parsed.baseRepo, worktreePath, {
    overwriteExisting: false,
  }).catch((err) => {
    log.warn(
      `[restore] copy .claude/.sivi failed for ${worktreePath}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  assertWritable();
  await applyWorktreeIncludeFile(parsed.baseRepo, worktreePath, {
    overwriteExisting: false,
  }).catch((err) => {
    log.warn(
      `[restore] apply worktree include files failed for ${worktreePath}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  assertWritable();
  await store.set(sessionId, restoredWorktreeMeta(sessionId, parsed, worktreePath, branch, extras), assertWritable);
}

export async function recoverReservedProjectForSend(
  sessionId: string, worktreePath: string, workingDir: string,
  owner: { dataOwnerId?: string | null; ownerGeneration?: number },
  assertWritable?: () => void,
): Promise<boolean> {
  const meta = store.getForRead(sessionId);
  if (!meta?.pendingCommit || !meta.activatingBranch || !meta.projectSubdir || !meta.generation ||
      meta.sessionId !== sessionId || !owner.dataOwnerId || meta.ownerStamp?.dataOwnerId !== owner.dataOwnerId ||
      pathKey(meta.path) !== pathKey(worktreePath) ||
      pathKey(path.join(meta.path, meta.projectSubdir)) !== pathKey(workingDir)) return false;

  const guard = () => {
    assertWritable?.();
    const active = getActiveDataOwnerPushStamp();
    if (isAppSessionBoundaryPending() || active.dataOwnerId !== owner.dataOwnerId ||
        active.ownerGeneration !== owner.ownerGeneration) throw new Error('Project snapshot ownership changed');
  };
  guard();
  if (!(await recoverCheckoutReservation(meta, guard))) return false;
  await checkReservation(meta);
  guard();
  return true;
}

export async function restoreWorktreeFromPlan(
  sessionId: string, plan: Awaited<ReturnType<typeof getWorktreeRestorePlan>>,
  restoreRecordedWorktree: (sessionId: string, worktreePath: string) => Promise<RecordedWorktreeRestoreResult>,
  owner = '',
  assertWritable: () => void = () => {},
): Promise<WorktreeRestoreResult & { rebuilt?: true }> {
  const { status } = plan;
  if ('worktreePath' in status && !plan.recordUnreadable) {
    try {
      const restored = await restoreRecordedWorktree(sessionId, status.worktreePath);
      if (restored === 'references-unverified' || restored === 'in-use') {
        log.warn(`[restore] recorded worktree restore paused for ${maskPath(status.worktreePath)}: ${restored}`);
        return { ok: false, snapshotApplied: false, reason: restored };
      }
      if (restored === false) {
        log.warn(`[restore] recorded worktree restore refused for ${maskPath(status.worktreePath)}: saved state no longer matches`);
        return { ok: false, snapshotApplied: false, reason: 'state-changed' };
      }
      if (restored === true) {
        return { ok: true, snapshotApplied: true, ...(status.state === 'restorable' ? { rebuilt: true } : {}) };
      }
    } catch (error) {
      log.warn(`[restore] recorded worktree restore failed for ${maskPath(status.worktreePath)}:`, describeErrorChain(error));
      return { ok: false, reason: 'git-error', detail: error instanceof Error ? error.message : String(error) };
    }
  }
  assertWritable();
  if (status.state === 'present') {
    if (plan.recordUnreadable) return { ok: true, snapshotApplied: status.hasSnapshot === false };
    const parsed = plan.parsed ?? parseManagedWorktreePath(status.worktreePath);
    if (!parsed) return { ok: true, snapshotApplied: true };
    const extrasKey = pendingExtrasKey(sessionId, status.worktreePath, owner);
    if (!status.hasSnapshot) {
      if (!store.get(sessionId) && plan.branch) {
        const extras = pendingRestoredExtras.get(extrasKey);
        await finishRestoredWorktree(sessionId, parsed, status.worktreePath, plan.branch, extras, assertWritable);
        pendingRestoredExtras.delete(extrasKey);
      }
      return { ok: true, snapshotApplied: true };
    }
    if (!plan.branch) {
      log.warn(
        `[restore] preserved pending snapshot for ${status.worktreePath}: ` +
          'cannot confirm the expected managed HEAD branch',
      );
      return { ok: true, snapshotApplied: false };
    }
    const snapshotApplied = await applyPendingSnapshot(
      parsed.baseRepo,
      status.worktreePath,
      sessionId,
      parsed.name,
      assertWritable,
    );
    if (!snapshotApplied) {
      assertWritable();
      await store.del(sessionId, undefined, assertWritable);
      return { ok: true, snapshotApplied: false };
    }
    if (!store.get(sessionId) && plan.branch) {
      const extras = pendingRestoredExtras.get(extrasKey);
      await finishRestoredWorktree(sessionId, parsed, status.worktreePath, plan.branch, extras, assertWritable);
      pendingRestoredExtras.delete(extrasKey);
    }
    return { ok: true, snapshotApplied };
  }
  if (status.state !== 'restorable') {
    return { ok: false, reason: status.state === 'gone' ? 'gone' : 'no-worktree' };
  }
  const parsed = plan.parsed!;
  const branch = plan.branch!;
  let snapshotApplied: boolean;

  try {
    const sparseProfile = plan.sparseProfile === undefined
      ? undefined
      : await requireWorktreeSparseProfile(parsed.baseRepo, plan.sparseProfile);
    assertWritable();
    await gitExec(['worktree', 'prune'], parsed.baseRepo).catch(() => undefined);
    await ensureLocalBranchForRestore(parsed.baseRepo, branch, assertWritable);
    const pending = await findPendingSnapshot({ getRestorableSnapshotSha, getRestorableAutoStashSha }, parsed.baseRepo, sessionId, parsed.name);
    const restoredExtras = await addRestoredWorktree(
      parsed.baseRepo,
      status.worktreePath,
      branch,
      pending?.sha,
      assertWritable,
      sparseProfile,
    );
    const extrasKey = pendingExtrasKey(sessionId, status.worktreePath, owner);
    snapshotApplied = await applyPendingSnapshot(
      parsed.baseRepo,
      status.worktreePath,
      sessionId,
      parsed.name,
      assertWritable,
    );
    if (!snapshotApplied) {
      if (
        restoredExtras.sparseProfile
        || restoredExtras.multibox
        || restoredExtras.multiboxEnv
        || restoredExtras.multiboxWarnings?.length
      ) {
        pendingRestoredExtras.set(extrasKey, restoredExtras);
      } else {
        pendingRestoredExtras.delete(extrasKey);
      }
      assertWritable();
      await store.del(sessionId, undefined, assertWritable);
      return { ok: true, snapshotApplied: false };
    }
    await finishRestoredWorktree(sessionId, parsed, status.worktreePath, branch, restoredExtras, assertWritable);
    pendingRestoredExtras.delete(extrasKey);
    clearBackgroundCheckoutFailure(sessionId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`[restore] worktree add failed for ${status.worktreePath}:`, msg);
    return { ok: false, reason: 'git-error', detail: msg };
  }

  log.info(
    `[restore] worktree restored at ${status.worktreePath} (session ${sessionId}, snapshotApplied=${snapshotApplied})`,
  );
  return { ok: true, snapshotApplied, rebuilt: true };
}
