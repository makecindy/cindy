import path from 'node:path';
import {
  getManagedWorktreeBranchCandidates,
  isManagedWorktreeBranchForName,
} from '../../shared/managedWorktreeBranches.js';
import { isManagedWorktreeDirectoryName } from '../../shared/managedWorktreePaths.js';
import { hasRecordedRecovery, InvalidRecycleRecordError, worktreeGeneration } from './recycleRecordCore.js';
import type { WorktreeRecycleRecord } from './recycleJournal.js';
import type { WorktreeMeta } from './types.js';

export type WorktreeRestoreStatus =
  /** worktree 目录还在，无需恢复。 */
  | { state: 'present'; worktreePath: string; hasSnapshot?: boolean }
  /** 会话从没有托管 worktree（或路径无法安全解析），无恢复语义。 */
  | { state: 'no-worktree' }
  /**
   * 目录没了但本地或 origin tracking 分支还在，可重建；hasSnapshot = 是否留了脏内容快照。
   * autoRestoreFailed 只由状态查询附上：发消息时的自动重建在本进程内失败过（旧宿主没有此字段）。
   */
  | { state: 'restorable'; worktreePath: string; hasSnapshot: boolean; autoRestoreFailed?: boolean }
  /** 本地与 origin tracking 分支都没了（或 baseRepo 不存在），产品内无法恢复。 */
  | { state: 'gone'; worktreePath: string };

export interface ParsedManagedPath {
  baseRepo: string;
  name: string;
}

interface WorktreeRestorePlan {
  status: WorktreeRestoreStatus;
  parsed?: ParsedManagedPath;
  branch?: string;
  /** The recycle journal exists but is unreadable: never run recorded recovery from it. */
  recordUnreadable?: true;
}

/** Observation ports for the restore decision. Each caller chooses how it reads its evidence. */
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

/** 只认 Cindy 当前或历史托管 worktree 形态；解析失败返回 null。 */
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

/**
 * 目录已经回收时只允许恢复到确定的分支：Store 里的精确分支优先；否则新旧
 * 托管前缀只能唯一命中。两个候选同时存在时 fail closed，避免把快照套到错误基底。
 */
async function resolveRestorableBranch(
  refExists: WorktreeRestorePlanReads['refExists'],
  baseRepo: string,
  name: string,
  storedBranch?: string,
): Promise<RestorableBranchResolution> {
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

/** Recycle phases in which the registered directory has not started being deleted. */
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
    // Recycling only deletes files after journaling `removing`, and every destructive step
    // re-reads the journal, so an unreadable one also stops further deletion. Before that
    // phase (or once restored) the registered directory is the task's live checkout. Any
    // other state stays untouched: the journal and snapshot are kept and nothing is rebuilt.
    const registeredHere = registeredForPath !== null
      && error.phase !== undefined && LIVE_CHECKOUT_PHASES.has(error.phase)
      && await reads.pathIsDirectory(worktreePath);
    reads.warn(`[restore] unreadable recycle record for ${worktreePath}; recorded recovery unavailable`);
    if (!registeredHere) {
      return { status: { state: 'gone', worktreePath }, parsed, recordUnreadable: true };
    }
    // Legacy snapshots can exist independently of the journal. Only a successful
    // probe that finds none allows sending from the registered checkout.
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
      attachedBranch && isManagedWorktreeBranchForName(attachedBranch, restoreParsed.name)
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
    registeredForPath?.branch,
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
  };
}
