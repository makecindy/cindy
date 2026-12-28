import path from 'node:path';
import {
  getManagedWorktreeBranchCandidates,
  isManagedWorktreeBranchForName, ownsManagedBranch,
} from '../../shared/managedWorktreeBranches.js';
import { isManagedWorktreeDirectoryName } from '../../shared/managedWorktreePaths.js';
import { hasRecordedRecovery, InvalidRecycleRecordError, worktreeGeneration } from './recycleRecordCore.js';
import type { WorktreeRecycleRecord } from './recycleJournal.js';
import type { WorktreeMeta } from './types.js';

export type WorktreeRestoreFailureReason = 'git-error' | 'references-unverified' | 'in-use' | 'state-changed';

export type WorktreeRestoreStatus =
  | { state: 'present'; worktreePath: string; hasSnapshot?: boolean }
  | { state: 'no-worktree' }
  | {
      state: 'restorable';
      worktreePath: string;
      hasSnapshot: boolean;
      autoRestoreFailed?: boolean;
      autoRestoreFailureReason?: WorktreeRestoreFailureReason;
    }
  | { state: 'gone'; worktreePath: string };

export type ManagedWorktreeReadiness = 'ready' | 'gone' | 'retry';

export type UnownedWorktreeStatState = 'directory' | 'enoent' | 'other';

export interface UnownedManagedWorktreeProbes {
  statPath(targetPath: string): Promise<UnownedWorktreeStatState>;
  isRecycleTransitioning(): Promise<boolean>;
}

export async function resolveUnownedManagedWorktreeReadiness(
  worktreePath: string,
  expectedWorkingDir: string,
  probes: UnownedManagedWorktreeProbes,
): Promise<ManagedWorktreeReadiness> {
  try {
    if (await probes.isRecycleTransitioning()) return 'retry';

    const expectedState = await probes.statPath(expectedWorkingDir);
    if (expectedState === 'directory') return 'ready';
    if (expectedState !== 'enoent') return 'retry';

    if (path.resolve(expectedWorkingDir) !== path.resolve(worktreePath)) {
      const rootState = await probes.statPath(worktreePath);
      if (rootState !== 'enoent') return 'retry';
    }

    const parsed = parseManagedWorktreePath(worktreePath);
    if (!parsed) return 'retry';
    return (await probes.statPath(parsed.baseRepo)) === 'directory' ? 'gone' : 'retry';
  } catch {
    return 'retry';
  }
}

export interface ParsedManagedPath {
  baseRepo: string;
  name: string;
}

interface WorktreeRestorePlan {
  status: WorktreeRestoreStatus;
  parsed?: ParsedManagedPath;
  branch?: string;
  sparseProfile?: string;
  recordUnreadable?: true;
}

export interface WorktreeRestorePlanReads {
  getRegisteredWorktree(sessionId: string): WorktreeMeta | null;
  readSessionBinding(sessionId: string): Promise<{ worktreePath: string | null } | null>;
  pathKey(value: string): string | null;
  pathExists(value: string): Promise<boolean>;
  pathIsDirectory(value: string): Promise<boolean>;
  readRecycleRecord(value: string, sessionId: string): Promise<WorktreeRecycleRecord | null>;
  refExists(baseRepo: string, ref: string): Promise<boolean>;
  getRestorableSnapshotSha(baseRepo: string, sessionId: string, options?: { strict: true }): Promise<string | null>;
  getRestorableAutoStashSha(baseRepo: string, sessionId: string, name: string, options?: { strict: true }): Promise<string | null>;
  readAttachedWorktreeBranch(worktreePath: string): Promise<string | null>;
  warn(...args: unknown[]): void;
}

export function parseManagedWorktreePath(worktreePath: string): ParsedManagedPath | null {
  try {
    const resolved = path.resolve(worktreePath);
    const parent = path.dirname(resolved);
    if (!isManagedWorktreeDirectoryName(path.basename(parent))) return null;
    const name = path.basename(resolved);
    if (!name) return null;
    return { baseRepo: path.dirname(parent), name };
  } catch {
    return null;
  }
}

export function localBranchRef(branch: string): string {
  return `refs/heads/${branch}`;
}

export function originBranchRef(branch: string): string {
  return `refs/remotes/origin/${branch}`;
}

async function hasRestorableBranch(
  refExists: WorktreeRestorePlanReads['refExists'], baseRepo: string, branch: string,
): Promise<boolean> {
  return (
    (await refExists(baseRepo, localBranchRef(branch))) ||
    (await refExists(baseRepo, originBranchRef(branch)))
  );
}

type RestorableBranchResolution =
  | { state: 'found'; branch: string }
  | { state: 'missing' }
  | { state: 'ambiguous'; branches: string[] };

async function resolveRestorableBranch(
  refExists: WorktreeRestorePlanReads['refExists'],
  baseRepo: string,
  name: string,
  stored?: WorktreeMeta,
): Promise<RestorableBranchResolution> {
  if (stored && 'managedBranch' in stored) {
    if (!ownsManagedBranch(stored) || stored.pendingCommit || stored.activatingBranch || stored.backgroundCheckoutPending ||
        !(await hasRestorableBranch(refExists, baseRepo, stored.branch))) return { state: 'missing' };
    return { state: 'found', branch: stored.branch };
  }
  const storedBranch = stored?.branch;
  if (
    storedBranch &&
    isManagedWorktreeBranchForName(storedBranch, name) &&
    (await hasRestorableBranch(refExists, baseRepo, storedBranch))
  ) {
    return { state: 'found', branch: storedBranch };
  }

  const candidates = getManagedWorktreeBranchCandidates(name);
  const matches: string[] = [];
  for (const branch of candidates) {
    if (await hasRestorableBranch(refExists, baseRepo, branch)) matches.push(branch);
  }
  if (matches.length === 1) return { state: 'found', branch: matches[0] };
  if (matches.length === 0) return { state: 'missing' };
  return { state: 'ambiguous', branches: matches };
}

export async function findPendingSnapshot(
  reads: Pick<WorktreeRestorePlanReads, 'getRestorableSnapshotSha' | 'getRestorableAutoStashSha'>,
  baseRepo: string,
  sessionId: string,
  worktreeName: string,
  options?: { strict: true },
): Promise<{ sha: string; source: 'snapshot' | 'stash' } | null> {
  const snapshotSha = await reads.getRestorableSnapshotSha(baseRepo, sessionId, options);
  if (snapshotSha) return { sha: snapshotSha, source: 'snapshot' };
  const fallbackStashSha = await reads.getRestorableAutoStashSha(baseRepo, sessionId, worktreeName, options);
  if (fallbackStashSha) return { sha: fallbackStashSha, source: 'stash' };
  return null;
}

const LIVE_CHECKOUT_PHASES: ReadonlySet<string> = new Set(['pending', 'snapshotted', 'restored']);

export async function getWorktreeRestorePlan(sessionId: string, reads: WorktreeRestorePlanReads): Promise<WorktreeRestorePlan> {
  let worktreePath: string | null = null;
  let registeredMeta: WorktreeMeta | null = null;
  try {
    registeredMeta = reads.getRegisteredWorktree(sessionId);
    worktreePath =
      registeredMeta?.path ?? (await reads.readSessionBinding(sessionId))?.worktreePath ?? null;
  } catch (err) {
    reads.warn(
      `[restore] session lookup failed for ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return { status: { state: 'no-worktree' } };
  }
  if (!worktreePath) return { status: { state: 'no-worktree' } };
  const parsed = parseManagedWorktreePath(worktreePath);
  if (!parsed) return { status: { state: 'no-worktree' } };
  const registeredForPath =
    registeredMeta && reads.pathKey(registeredMeta.path) === reads.pathKey(worktreePath)
      ? registeredMeta
      : null;
  const restoreName = registeredForPath?.name || parsed.name;
  const restoreParsed = restoreName === parsed.name ? parsed : { ...parsed, name: restoreName };

  let recovery: WorktreeRecycleRecord | null;
  try {
    recovery = await reads.readRecycleRecord(worktreePath, sessionId);
  } catch (error) {
    if (!(error instanceof InvalidRecycleRecordError)) throw error;
    const registeredHere = registeredForPath !== null
      && error.phase !== undefined && LIVE_CHECKOUT_PHASES.has(error.phase)
      && await reads.pathIsDirectory(worktreePath);
    reads.warn(`[restore] unreadable recycle record for ${worktreePath}; recorded recovery unavailable`);
    if (!registeredHere) {
      return { status: { state: 'gone', worktreePath }, parsed, recordUnreadable: true };
    }
    let hasSnapshot: boolean | undefined;
    try {
      hasSnapshot = (await findPendingSnapshot(
        reads,
        restoreParsed.baseRepo, sessionId, restoreParsed.name, { strict: true },
      )) !== null;
    } catch (probeError) {
      reads.warn('[restore] legacy snapshot probe failed for unreadable recycle record:', probeError);
    }
    return {
      status: { state: 'present', worktreePath, ...(hasSnapshot === undefined ? {} : { hasSnapshot }) },
      parsed: restoreParsed,
      recordUnreadable: true,
    };
  }
  if (recovery?.phase === 'restored' && registeredMeta
    && [recovery.generation, recovery.restoredGeneration].includes(worktreeGeneration(registeredMeta))
    && await reads.pathExists(worktreePath)) {
    return { status: { state: 'present', worktreePath, hasSnapshot: false }, parsed };
  }
  if (hasRecordedRecovery(recovery) && ['removed', 'removing', 'restoring'].includes(recovery.phase)) {
    return {
      status: { state: 'restorable', worktreePath, hasSnapshot: Boolean(recovery.archive || recovery.snapshot?.ref) },
      parsed,
    };
  }

  if (await reads.pathExists(worktreePath)) {
    const pending = await findPendingSnapshot(
      reads,
      restoreParsed.baseRepo,
      sessionId,
      restoreParsed.name,
    );
    const attachedBranch = await reads.readAttachedWorktreeBranch(worktreePath);
    const branch =
      attachedBranch && (registeredForPath && 'managedBranch' in registeredForPath
        ? registeredForPath.branch === attachedBranch && ownsManagedBranch(registeredForPath)
        : isManagedWorktreeBranchForName(attachedBranch, restoreParsed.name))
        ? attachedBranch
        : undefined;
    if (attachedBranch && !branch) {
      reads.warn(
        `[restore] preserved existing worktree registration gap at ${worktreePath}: ` +
          `HEAD branch ${attachedBranch} is not managed for ${restoreParsed.name}`,
      );
    }
    return {
      status: { state: 'present', worktreePath, hasSnapshot: pending !== null },
      parsed: restoreParsed,
      ...(branch ? { branch } : {}),
    };
  }
  if (!(await reads.pathExists(restoreParsed.baseRepo))) {
    return { status: { state: 'gone', worktreePath }, parsed: restoreParsed };
  }
  const branchResolution = await resolveRestorableBranch(
    reads.refExists,
    restoreParsed.baseRepo,
    restoreParsed.name,
    registeredForPath ?? undefined,
  );
  if (branchResolution.state === 'ambiguous') {
    reads.warn(
      `[restore] ambiguous managed branches for ${worktreePath}; refusing to guess:`,
      branchResolution.branches,
    );
    return { status: { state: 'gone', worktreePath }, parsed: restoreParsed };
  }
  if (branchResolution.state === 'missing') {
    return { status: { state: 'gone', worktreePath }, parsed: restoreParsed };
  }
  const hasSnapshot =
    (await findPendingSnapshot(reads, restoreParsed.baseRepo, sessionId, restoreParsed.name)) !== null;
  return {
    status: { state: 'restorable', worktreePath, hasSnapshot },
    parsed: restoreParsed,
    branch: branchResolution.branch,
    ...(registeredForPath?.sparseProfile ? { sparseProfile: registeredForPath.sparseProfile } : {}),
  };
}
