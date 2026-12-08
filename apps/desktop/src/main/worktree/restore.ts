import { verifyRelocatedTaskWorkdir } from '../localDb/relocatedTaskWorkdir.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import { and, eq, isNull, ne } from 'drizzle-orm';

import {
  clearSnapshotRef,
  getRestorableAutoStashSha,
  getRestorableSnapshotSha,
  markSnapshotConsumed,
} from './dirty';
import { readAttachedWorktreeBranch } from './attachedBranch';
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
import { withMultiboxHeavyOpQueue } from './worktreeConcurrency';
import { applyWorktreeIncludeFile } from './includePatternsEngine';
import { pathKey } from './liveSessionRefs';
import {
  getWorktreeRestoreMutation,
  getWorktreeRestoreMutationVersion,
  withWorktreeRestoreMutation,
} from './restoreLock';
import { copyClaudeSiviDirs } from './WorktreeManager';
import { clearBackgroundCheckoutFailure } from './backgroundCheckoutFailure';
import { restoreRecordedWorktree } from './restoreRecovery';
import { refreshMergedTaskBranch } from './mergedBranchRefresh';
import { readRecycleRecord } from './recycleJournal';
import {
  findPendingSnapshot,
  getWorktreeRestorePlan,
  localBranchRef,
  originBranchRef,
  parseManagedWorktreePath,
  type ParsedManagedPath,
  type WorktreeRestorePlanReads,
  type WorktreeRestoreStatus,
} from './restorePlanCore';
import { withWorktreeResourceLock } from './resourceLock';
import * as store from './worktreeStore';
import { getDbClient } from '../localDb/client/current';
import { sessions } from '../localDb/schema';
import { createLogger } from '../logger';
import {
  getManagedWorktreeBranchCandidates,
  isManagedWorktreeBranchForName,
} from '../../shared/managedWorktreeBranches';

import type { WorktreeMeta } from './types';

export type { WorktreeRestoreStatus } from './restorePlanCore';

const log = createLogger('worktreeRestore');
interface InFlightRestore {
  result: Promise<WorktreeRestoreResult>;
  version: number;
  allowFreshStart: boolean;
}

const restoreInFlight = new Map<string, InFlightRestore>();
const sendReadyWorktrees = new Map<string, number>();

interface RestoredWorktreeExtras {
  multibox?: boolean;
  multiboxEnv?: Record<string, string>;
  multiboxWarnings?: string[];
}

const pendingRestoredExtras = new Map<string, RestoredWorktreeExtras>();

function pendingExtrasKey(sessionId: string, worktreePath: string): string {
  return `${sessionId}\0${pathKey(worktreePath)}`;
}

export interface WorktreeRestoreResult {
  ok: boolean;
  snapshotApplied?: boolean;
  reason?: 'gone' | 'no-worktree' | 'git-error';
  detail?: string;
}

type RestoreAttempt = WorktreeRestoreResult & { rebuilt?: true };

interface SessionWorktreeBinding {
  workingDir: string | null;
  worktreePath: string | null;
}

function findManagedWorktreeRoot(candidatePath: string): string | null {
  try {
    let current = path.resolve(candidatePath);
    for (;;) {
      if (parseManagedWorktreePath(current)) return current;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  } catch {
    return null;
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function pathIsDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function readSessionWorktreeBinding(
  sessionId: string,
): Promise<SessionWorktreeBinding | null> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      workingDir: sessions.workingDir,
      worktreePath: sessions.worktreePath,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  return rows[0] ?? null;
}

async function readWorktreeOwnerSessionId(worktreePath: string): Promise<string | null> {
  const worktreeKey = pathKey(worktreePath);
  if (!worktreeKey) return null;

  const registeredOwner = store.getAll().find((meta) => pathKey(meta.path) === worktreeKey);
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      id: sessions.id,
      worktreePath: sessions.worktreePath,
      status: sessions.status,
    })
    .from(sessions)
    .where(ne(sessions.status, 'deleted'));
  if (
    registeredOwner &&
    rows.some((row) => row.id === registeredOwner.sessionId && row.status !== 'deleted')
  ) {
    return registeredOwner.sessionId;
  }
  const matchingRows = rows.filter(
    (row) => row.status !== 'deleted' && pathKey(row.worktreePath) === worktreeKey,
  );
  return matchingRows.find((row) => row.status === 'active')?.id ?? matchingRows[0]?.id ?? null;
}

async function refExists(baseRepo: string, ref: string): Promise<boolean> {
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', '--quiet', ref], baseRepo);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function ensureLocalBranchForRestore(baseRepo: string, branch: string): Promise<void> {
  if (await refExists(baseRepo, localBranchRef(branch))) return;
  const remoteRef = originBranchRef(branch);
  if (!(await refExists(baseRepo, remoteRef))) {
    throw new Error(`restorable branch not found: ${branch}`);
  }
  try {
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
  snapshot?: string,
): Promise<RestoredWorktreeExtras> {
  await ensureManagedWorktreeExcluded(baseRepo, worktreePath);
  if (await shouldUseMultibox(baseRepo, { purpose: 'restore' })) {
    const { stdout } = await withMultiboxHeavyOpQueue(
      () => gitExec(buildMultiboxRestoreArgs(worktreePath, branch), baseRepo, { extraEnv: buildMultiboxGitEnv() }),
      { baseRepo },
    );
    const parsed = parseMultiboxAddResult(stdout);
    logMultiboxAddResult(worktreePath, stdout, parsed);
    if (snapshot) await deferCarriedMultiboxConfig(baseRepo, worktreePath, snapshot);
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
    await gitExec(addArgs, baseRepo);
  } catch (err) {
    if (!(err instanceof GitExecError) || !/filename too long|core\.longpaths/i.test(err.stderr)) {
      throw err;
    }
    await gitExec(['config', '--global', 'core.longpaths', 'true']);
    await gitExec(addArgs, baseRepo);
  }
  return {};
}

async function applyPendingSnapshot(
  baseRepo: string,
  worktreePath: string,
  sessionId: string,
  worktreeName: string,
): Promise<boolean> {
  const pending = await findPendingSnapshot(restorePlanReads, baseRepo, sessionId, worktreeName);
  if (!pending) return true;
  try {
    await gitExec(['stash', 'apply', pending.sha], worktreePath);
    if (pending.source === 'snapshot') {
      await clearSnapshotRef(baseRepo, sessionId);
    }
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
  extras?: RestoredWorktreeExtras,
): Promise<void> {
  await copyClaudeSiviDirs(parsed.baseRepo, worktreePath, {
    overwriteExisting: false,
  }).catch((err) => {
    log.warn(
      `[restore] copy .claude/.sivi failed for ${worktreePath}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  await applyWorktreeIncludeFile(parsed.baseRepo, worktreePath, {
    overwriteExisting: false,
  }).catch((err) => {
    log.warn(
      `[restore] apply worktree include files failed for ${worktreePath}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  await store.set(sessionId, restoredWorktreeMeta(sessionId, parsed, worktreePath, branch, extras));
}

const restorePlanReads: WorktreeRestorePlanReads = {
  getRegisteredWorktree: id => store.get(id),
  readSessionBinding: readSessionWorktreeBinding,
  pathKey,
  pathExists,
  pathIsDirectory,
  readRecycleRecord: (value, id) => readRecycleRecord(value, id),
  refExists,
  getRestorableSnapshotSha: (...args) => getRestorableSnapshotSha(...args),
  getRestorableAutoStashSha: (...args) => getRestorableAutoStashSha(...args),
  readAttachedWorktreeBranch: value => readAttachedWorktreeBranch(value),
  warn: (...args) => log.warn(...args),
};

const autoRestoreFailedSessions = new Set<string>();

export async function getWorktreeRestoreStatus(sessionId: string): Promise<WorktreeRestoreStatus> {
  const { status } = await getWorktreeRestorePlan(sessionId, restorePlanReads);
  if (status.state !== 'restorable') return status;
  return { ...status, autoRestoreFailed: autoRestoreFailedSessions.has(sessionId) };
}

async function restoreWorktreeForSessionOnce(sessionId: string): Promise<RestoreAttempt> {
  const plan = await getWorktreeRestorePlan(sessionId, restorePlanReads);
  const { status } = plan;
  if ('worktreePath' in status && !plan.recordUnreadable) {
    try {
      const restored = await restoreRecordedWorktree(sessionId, status.worktreePath);
      if (restored !== null) {
        return {
          ok: restored,
          snapshotApplied: restored,
          ...(restored ? (status.state === 'restorable' ? { rebuilt: true } : {}) : { reason: 'git-error' as const }),
        };
      }
    } catch (error) {
      return { ok: false, reason: 'git-error', detail: error instanceof Error ? error.message : String(error) };
    }
  }
  if (status.state === 'present') {
    if (plan.recordUnreadable) return { ok: true, snapshotApplied: status.hasSnapshot === false };
    const parsed = plan.parsed ?? parseManagedWorktreePath(status.worktreePath);
    if (!parsed) return { ok: true, snapshotApplied: true };
    const extrasKey = pendingExtrasKey(sessionId, status.worktreePath);
    if (!status.hasSnapshot) {
      if (!store.get(sessionId) && plan.branch) {
        const extras = pendingRestoredExtras.get(extrasKey);
        await finishRestoredWorktree(sessionId, parsed, status.worktreePath, plan.branch, extras);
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
    );
    if (!snapshotApplied) {
      await store.del(sessionId);
      return { ok: true, snapshotApplied: false };
    }
    if (!store.get(sessionId) && plan.branch) {
      const extras = pendingRestoredExtras.get(extrasKey);
      await finishRestoredWorktree(sessionId, parsed, status.worktreePath, plan.branch, extras);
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
    await gitExec(['worktree', 'prune'], parsed.baseRepo).catch(() => undefined);
    await ensureLocalBranchForRestore(parsed.baseRepo, branch);
    const pending = await findPendingSnapshot(restorePlanReads, parsed.baseRepo, sessionId, parsed.name);
    const restoredExtras = await addRestoredWorktree(parsed.baseRepo, status.worktreePath, branch, pending?.sha);
    const extrasKey = pendingExtrasKey(sessionId, status.worktreePath);
    snapshotApplied = await applyPendingSnapshot(
      parsed.baseRepo,
      status.worktreePath,
      sessionId,
      parsed.name,
    );
    if (!snapshotApplied) {
      if (restoredExtras.multibox || restoredExtras.multiboxEnv || restoredExtras.multiboxWarnings?.length) {
        pendingRestoredExtras.set(extrasKey, restoredExtras);
      } else {
        pendingRestoredExtras.delete(extrasKey);
      }
      await store.del(sessionId);
      return { ok: true, snapshotApplied: false };
    }
    await finishRestoredWorktree(sessionId, parsed, status.worktreePath, branch, restoredExtras);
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

export interface WorktreeFreshStartNotice {
  worktreePath: string;
  branch: string;
  baseLabel: string;
  head: string;
  previousHead: string;
}

type FreshStartListener = (sessionId: string, workingDir: string, notice: WorktreeFreshStartNotice) => void;
let freshStartListener: FreshStartListener | null = null;

export function setWorktreeFreshStartListener(listener: FreshStartListener | null): void {
  freshStartListener = listener;
}

async function startFreshIfMerged(sessionId: string, canMoveBranch: () => boolean): Promise<void> {
  const meta = store.get(sessionId);
  if (!meta?.branch || !isManagedWorktreeBranchForName(meta.branch, meta.name)) return;
  const worktreeKey = pathKey(meta.path);
  if (!worktreeKey) return;
  let bindings: Array<{ id: string; workingDir: string }> = [];
  const result = await refreshMergedTaskBranch({
    baseRepo: meta.baseRepo,
    worktreePath: meta.path,
    branch: meta.branch,
    canMoveBranch,
    readWorkingDirectories: async () => {
      const rows = await getDbClient().drizzle
        .select({ id: sessions.id, workingDir: sessions.workingDir })
        .from(sessions)
        .where(and(ne(sessions.status, 'deleted'), isNull(sessions.remoteHostId)));
      bindings = rows.flatMap(({ id, workingDir }) =>
        workingDir && pathKey(findManagedWorktreeRoot(workingDir)) === worktreeKey ? [{ id, workingDir }] : []);
      return bindings.some(({ id }) => id === sessionId) ? bindings.map(({ workingDir }) => workingDir) : null;
    },
  });
  if (!result.refreshed) {
    log.info(`[restore] kept restored branch for session ${sessionId}: ${result.reason}`);
    return;
  }
  const current = store.get(sessionId);
  if (current && pathKey(current.path) === pathKey(meta.path)) {
    await store.set(sessionId, { ...current, sourceBranch: result.baseRef }, undefined, { syncDb: false })
      .catch((error) => log.warn('[restore] source branch update failed:', error instanceof Error ? error.message : String(error)));
  }
  const notice = {
    worktreePath: meta.path,
    branch: meta.branch,
    baseLabel: result.baseLabel,
    head: result.head,
    previousHead: result.previousHead,
  };
  for (const { id, workingDir } of bindings) freshStartListener?.(id, workingDir, notice);
}

export function restoreWorktreeForSession(
  sessionId: string,
  options?: { startFreshWhenMerged?: boolean },
): Promise<WorktreeRestoreResult> {
  const existing = restoreInFlight.get(sessionId);
  if (existing) {
    if (!options?.startFreshWhenMerged) existing.allowFreshStart = false;
    return existing.result;
  }
  const tracked = withWorktreeRestoreMutation(sessionId, async () => {
    const binding = await readSessionWorktreeBinding(sessionId);
    await verifyRelocatedTaskWorkdir(sessionId, binding?.workingDir);
    const worktreePath = store.get(sessionId)?.path ?? binding?.worktreePath;
    const { rebuilt, ...result } = await (worktreePath
      ? withWorktreeResourceLock(worktreePath, () => restoreWorktreeForSessionOnce(sessionId))
      : restoreWorktreeForSessionOnce(sessionId));
    if (result.ok) autoRestoreFailedSessions.delete(sessionId);
    if (attempt.allowFreshStart && result.ok && rebuilt && result.snapshotApplied !== false) {
      await startFreshIfMerged(sessionId, () => attempt.allowFreshStart).catch((error) => {
        log.warn('[restore] fresh start check failed:', error instanceof Error ? error.message : String(error));
      });
    }
    return result;
  },
  ).finally(() => {
    if (restoreInFlight.get(sessionId) === attempt) {
      restoreInFlight.delete(sessionId);
    }
  });
  const attempt: InFlightRestore = {
    result: tracked,
    version: getWorktreeRestoreMutationVersion(sessionId),
    allowFreshStart: options?.startFreshWhenMerged === true,
  };
  restoreInFlight.set(sessionId, attempt);
  return tracked;
}

async function markSendReadyIfMutationStable(
  ownerSessionId: string,
  worktreePath: string,
  readinessKey: string,
  restoreVersion: number,
): Promise<boolean | null> {
  const ready = await pathIsDirectory(worktreePath);
  if (getWorktreeRestoreMutationVersion(ownerSessionId) !== restoreVersion) {
    const laterMutation = getWorktreeRestoreMutation(ownerSessionId);
    if (laterMutation) await laterMutation;
    return null;
  }
  if (ready) sendReadyWorktrees.set(readinessKey, restoreVersion);
  return ready;
}

export type ManagedWorktreeReadiness = 'ready' | 'gone' | 'retry';

async function confirmedMissingWorktree(worktreePath: string): Promise<boolean> {
  try {
    await fs.stat(worktreePath);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  const parsed = parseManagedWorktreePath(worktreePath);
  if (!parsed) return false;
  try {
    const { stdout } = await gitExec(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'], parsed.baseRepo);
    const refs = new Set(stdout.trim().split(/\r?\n/));
    return getManagedWorktreeBranchCandidates(parsed.name).every((branch) =>
      !refs.has(localBranchRef(branch)) && !refs.has(originBranchRef(branch)));
  } catch {
    return false;
  }
}

function noteAutoRestoreOutcome(ownerSessionId: string, result: WorktreeRestoreResult): void {
  if (result.ok) autoRestoreFailedSessions.delete(ownerSessionId);
  else if (result.reason === 'git-error') autoRestoreFailedSessions.add(ownerSessionId);
}

async function ensureOwnedWorktreeReady(
  ownerSessionId: string,
  worktreePath: string,
): Promise<ManagedWorktreeReadiness> {
  const worktreeKey = pathKey(worktreePath);
  if (!worktreeKey) return 'retry';
  const readinessKey = `${ownerSessionId}\0${worktreeKey}`;

  const restoring = restoreInFlight.get(ownerSessionId);
  if (restoring) {
    const restoreVersion = restoring.version;
    const result = await restoring.result;
    noteAutoRestoreOutcome(ownerSessionId, result);
    if (!result.ok || result.snapshotApplied === false) return result.reason === 'gone' && await confirmedMissingWorktree(worktreePath) ? 'gone' : 'retry';
    const ready = await markSendReadyIfMutationStable(
      ownerSessionId,
      worktreePath,
      readinessKey,
      restoreVersion,
    );
    return ready === null ? ensureOwnedWorktreeReady(ownerSessionId, worktreePath) : ready ? 'ready' : 'retry';
  }

  const mutating = getWorktreeRestoreMutation(ownerSessionId);
  if (mutating) await mutating;

  const currentMutationVersion = getWorktreeRestoreMutationVersion(ownerSessionId);

  if (
    (await pathIsDirectory(worktreePath)) &&
    store.get(ownerSessionId) &&
    sendReadyWorktrees.get(readinessKey) === currentMutationVersion &&
    getWorktreeRestoreMutationVersion(ownerSessionId) === currentMutationVersion
  ) {
    return 'ready';
  }

  const restore = restoreWorktreeForSession(ownerSessionId, { startFreshWhenMerged: true });
  const restoreVersion =
    restoreInFlight.get(ownerSessionId)?.version ??
    getWorktreeRestoreMutationVersion(ownerSessionId);
  const result = await restore;
  noteAutoRestoreOutcome(ownerSessionId, result);
  if (!result.ok || result.snapshotApplied === false) return result.reason === 'gone' && await confirmedMissingWorktree(worktreePath) ? 'gone' : 'retry';
  const ready = await markSendReadyIfMutationStable(
    ownerSessionId,
    worktreePath,
    readinessKey,
    restoreVersion,
  );
  return ready === null ? ensureOwnedWorktreeReady(ownerSessionId, worktreePath) : ready ? 'ready' : 'retry';
}

export async function getManagedWorktreeReadinessForSession(
  sessionId: string,
  expectedWorkingDir: string,
): Promise<ManagedWorktreeReadiness> {
  const expectedKey = pathKey(expectedWorkingDir);
  if (!expectedKey) return 'retry';

  let binding: SessionWorktreeBinding | null;
  try {
    binding = await readSessionWorktreeBinding(sessionId);
  } catch {
    return 'retry';
  }
  if (pathKey(binding?.workingDir) !== expectedKey) return 'retry';

  const worktreePath = findManagedWorktreeRoot(expectedWorkingDir);
  if (!worktreePath) return 'retry';
  const worktreeKey = pathKey(worktreePath);
  if (!worktreeKey) return 'retry';

  let ownerSessionId: string | null;
  if (pathKey(binding?.worktreePath) === worktreeKey) {
    ownerSessionId = sessionId;
  } else {
    try {
      ownerSessionId = await readWorktreeOwnerSessionId(worktreePath);
    } catch {
      return 'retry';
    }
  }

  if (!ownerSessionId) return await pathIsDirectory(expectedWorkingDir) ? 'ready' : 'retry';

  const ready = await ensureOwnedWorktreeReady(ownerSessionId, worktreePath);
  if (ready !== 'ready' || !(await pathIsDirectory(expectedWorkingDir))) return ready === 'ready' ? 'retry' : ready;
  return 'ready';
}

export async function restoreMissingManagedWorktreeForSession(sessionId: string, expectedWorkingDir: string): Promise<boolean> {
  return await getManagedWorktreeReadinessForSession(sessionId, expectedWorkingDir) === 'ready';
}
