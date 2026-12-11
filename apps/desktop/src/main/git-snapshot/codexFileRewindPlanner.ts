import type { SnapshotKind } from './snapshotTrailers';
import type { SnapshotAttempt } from './snapshotAttemptStore';

export interface CodexRewindUserMessage {
  clientId: string;
  createdAt: number;
}

export interface CodexRewindSavepoint {
  commit: string;
  sessionId: string;
  kind: SnapshotKind;
  source: 'legacy' | 'shadow';
  branch: string;
  parentCount: number;
  anchor?: string;
  label?: string;
  baselineCommit?: string;
  attemptId?: string;
}

export type CodexFileRewindRepoContext =
  | {
      kind: 'local-git';
      repoRoot: string;
      currentHead: string;
      currentBranch: string;
      savepointsNewestFirst: readonly CodexRewindSavepoint[];
      shadowSavepointsTruncated?: boolean;
    }
  | { kind: 'remote-session' }
  | { kind: 'non-git-workdir' };

export type CodexFileRewindFallbackReason =
  | 'remote-session'
  | 'non-git-workdir'
  | 'no-savepoints'
  | 'blocked-by-dirty-start'
  | 'savepoint-gap'
  | 'mixed-savepoint-formats'
  | 'missing-turn-start-baseline'
  | 'savepoint-history-truncated';

export interface BuildCodexFileRewindPlanInput {
  sessionId: string;
  targetMessageClientId: string;
  repo: CodexFileRewindRepoContext;
  userMessages: readonly CodexRewindUserMessage[];
  snapshotAttempts?: readonly SnapshotAttempt[] | null;
}

export interface CodexFileRewindPlanCommit {
  commit: string;
  sessionId: string;
  kind: SnapshotKind;
  branch: string;
  anchor?: string;
  label?: string;
  action: 'revert' | 'keep';
}

interface CodexFileRewindPlanBase {
  sessionId: string;
  targetMessageClientId: string;
  targetMessageCreatedAt: number;
  tailTurnsToDrop: number;
  conversationWillRewind: true;
}

export interface CodexFileRewindPlan extends CodexFileRewindPlanBase {
  mode: 'file-rewind';
  repoRoot: string;
  currentHead: string;
  currentBranch: string;
  revertCommitsNewestFirst: string[];
  commits: CodexFileRewindPlanCommit[];
}

export interface CodexShadowRestoreCommit {
  commit: string;
  baselineCommit: string;
  anchor?: string;
  label?: string;
}

export interface CodexFileRestorePlan extends CodexFileRewindPlanBase {
  mode: 'file-restore';
  repoRoot: string;
  currentHead: string;
  baselineCommit: string;
  restoreCommitsNewestFirst: CodexShadowRestoreCommit[];
}

export interface CodexConversationOnlyRewindPlan extends CodexFileRewindPlanBase {
  mode: 'conversation-only';
  fallbackReason: CodexFileRewindFallbackReason;
}

export type CodexRewindPlan =
  | CodexFileRewindPlan
  | CodexFileRestorePlan
  | CodexConversationOnlyRewindPlan;

export type CodexFileRewindPlanErrorCode =
  | 'MESSAGE_NOT_FOUND'
  | 'MALFORMED_SAVEPOINT'
  | 'UNSUPPORTED_MERGE_COMMIT';

export class CodexFileRewindPlanError extends Error {
  constructor(
    readonly code: CodexFileRewindPlanErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CodexFileRewindPlanError';
  }
}

const REVERTIBLE_KINDS: ReadonlySet<SnapshotKind> = new Set(['after-edit']);
const BLOCKING_KINDS: ReadonlySet<SnapshotKind> = new Set(['rewind-blocked']);

interface BucketScanResult {
  selected: CodexRewindSavepoint[];
  blocked: boolean;
}

export function buildCodexFileRewindPlan(
  input: BuildCodexFileRewindPlanInput,
): CodexRewindPlan {
  const targetIdx = input.userMessages.findIndex(
    (message) => message.clientId === input.targetMessageClientId,
  );
  if (targetIdx === -1) {
    throw new CodexFileRewindPlanError(
      'MESSAGE_NOT_FOUND',
      `Message ${input.targetMessageClientId} is not in the live timeline`,
    );
  }

  const targetMessage = input.userMessages[targetIdx];
  const base = {
    sessionId: input.sessionId,
    targetMessageClientId: input.targetMessageClientId,
    targetMessageCreatedAt: targetMessage.createdAt,
    tailTurnsToDrop: input.userMessages.length - targetIdx,
    conversationWillRewind: true as const,
  };

  if (input.repo.kind === 'remote-session') {
    return { ...base, mode: 'conversation-only', fallbackReason: 'remote-session' };
  }
  if (input.repo.kind === 'non-git-workdir') {
    return { ...base, mode: 'conversation-only', fallbackReason: 'non-git-workdir' };
  }
  if (input.repo.shadowSavepointsTruncated) {
    return { ...base, mode: 'conversation-only', fallbackReason: 'savepoint-history-truncated' };
  }

  const repo = input.repo;
  const anchorsToRevert = new Set(
    input.userMessages.slice(targetIdx).map((message) => message.clientId),
  );
  const userMessageIndexByClientId = new Map(
    input.userMessages.map((message, index) => [message.clientId, index]),
  );

  if (input.snapshotAttempts === null) {
    return { ...base, mode: 'conversation-only', fallbackReason: 'savepoint-gap' };
  }
  if (input.snapshotAttempts) {
    const completed = new Map(repo.savepointsNewestFirst.filter((point) =>
      point.sessionId === input.sessionId && point.source === 'shadow' &&
      point.kind === 'after-edit' && point.baselineCommit && point.attemptId,
    ).map((point) => [point.attemptId!, point.anchor]));
    const recorded = new Set(input.snapshotAttempts.map((attempt) => attempt.id));
    const missing = input.snapshotAttempts.some((attempt) =>
      (!attempt.anchor || anchorsToRevert.has(attempt.anchor)) &&
      (!completed.has(attempt.id) || completed.get(attempt.id) !== attempt.anchor));
    const lostJournal = repo.savepointsNewestFirst.some((point) =>
      point.sessionId === input.sessionId && point.attemptId && point.anchor &&
      anchorsToRevert.has(point.anchor) && !recorded.has(point.attemptId));
    if (missing || lostJournal) return { ...base, mode: 'conversation-only', fallbackReason: 'savepoint-gap' };
  }

  const shadow = scanBucket(
    repo.savepointsNewestFirst.filter(
      (savepoint) => savepoint.source === 'shadow' && savepoint.sessionId === input.sessionId,
    ),
    anchorsToRevert,
    targetIdx,
    userMessageIndexByClientId,
  );
  if (shadow.blocked) {
    return { ...base, mode: 'conversation-only', fallbackReason: 'savepoint-gap' };
  }

  const legacy = scanBucket(
    repo.savepointsNewestFirst.filter(
      (savepoint) =>
        savepoint.source === 'legacy' &&
        isCurrentSessionBranch(savepoint, input.sessionId, repo.currentBranch),
    ),
    anchorsToRevert,
    targetIdx,
    userMessageIndexByClientId,
  );
  if (legacy.blocked) {
    return { ...base, mode: 'conversation-only', fallbackReason: 'blocked-by-dirty-start' };
  }

  if (shadow.selected.length > 0 && legacy.selected.length > 0) {
    return { ...base, mode: 'conversation-only', fallbackReason: 'mixed-savepoint-formats' };
  }

  if (shadow.selected.length > 0) {
    const covered = new Set(shadow.selected.map((savepoint) => savepoint.anchor));
    const completedBaselines = new Set(shadow.selected.map((savepoint) => savepoint.baselineCommit));
    const incompleteStart = repo.savepointsNewestFirst.some((savepoint) =>
      savepoint.source === 'shadow' && savepoint.sessionId === input.sessionId &&
      savepoint.kind === 'turn-start' &&
      (!savepoint.anchor || anchorsToRevert.has(savepoint.anchor)) &&
      !completedBaselines.has(savepoint.commit));
    if (incompleteStart || [...anchorsToRevert].some((anchor) => !covered.has(anchor))) {
      return { ...base, mode: 'conversation-only', fallbackReason: 'savepoint-gap' };
    }
    return buildRestorePlan(base, repo, shadow.selected);
  }

  if (legacy.selected.length === 0) {
    return { ...base, mode: 'conversation-only', fallbackReason: 'no-savepoints' };
  }

  const coveredLegacy = new Set(legacy.selected.map((savepoint) => savepoint.anchor));
  if ([...anchorsToRevert].some((anchor) => !coveredLegacy.has(anchor))) {
    return { ...base, mode: 'conversation-only', fallbackReason: 'savepoint-gap' };
  }

  const revertSet = new Set(legacy.selected.map((savepoint) => savepoint.commit));
  const commits = repo.savepointsNewestFirst
    .filter((savepoint) => savepoint.source === 'legacy')
    .map((savepoint) => ({
      commit: savepoint.commit,
      sessionId: savepoint.sessionId,
      kind: savepoint.kind,
      branch: savepoint.branch,
      ...(savepoint.anchor ? { anchor: savepoint.anchor } : {}),
      ...(savepoint.label ? { label: savepoint.label } : {}),
      action: revertSet.has(savepoint.commit) ? 'revert' as const : 'keep' as const,
    }));

  return {
    ...base,
    mode: 'file-rewind',
    repoRoot: repo.repoRoot,
    currentHead: repo.currentHead,
    currentBranch: repo.currentBranch,
    revertCommitsNewestFirst: commits
      .filter((commit) => commit.action === 'revert')
      .map((commit) => commit.commit),
    commits,
  };
}

function scanBucket(
  savepointsNewestFirst: readonly CodexRewindSavepoint[],
  anchorsToRevert: ReadonlySet<string>,
  targetIdx: number,
  userMessageIndexByClientId: ReadonlyMap<string, number>,
): BucketScanResult {
  const selected: CodexRewindSavepoint[] = [];
  let nearestNewerAnchorIndex: number | undefined;

  for (const savepoint of savepointsNewestFirst) {
    if (
      BLOCKING_KINDS.has(savepoint.kind) &&
      isBlockingSavepointInTargetRange(savepoint, anchorsToRevert, targetIdx, nearestNewerAnchorIndex)
    ) {
      return { selected, blocked: true };
    }
    if (savepoint.anchor) {
      nearestNewerAnchorIndex =
        userMessageIndexByClientId.get(savepoint.anchor) ?? nearestNewerAnchorIndex;
    }
    if (!REVERTIBLE_KINDS.has(savepoint.kind)) continue;
    if (!savepoint.anchor || !anchorsToRevert.has(savepoint.anchor)) continue;
    assertRevertibleSavepoint(savepoint);
    selected.push(savepoint);
  }
  return { selected, blocked: false };
}

function buildRestorePlan(
  base: CodexFileRewindPlanBase,
  repo: Extract<CodexFileRewindRepoContext, { kind: 'local-git' }>,
  selectedNewestFirst: readonly CodexRewindSavepoint[],
): CodexRewindPlan {
  const restoreCommits: CodexShadowRestoreCommit[] = [];
  for (const savepoint of selectedNewestFirst) {
    if (!savepoint.baselineCommit) {
      return {
        ...base,
        mode: 'conversation-only',
        fallbackReason: 'missing-turn-start-baseline',
      };
    }
    restoreCommits.push({
      commit: savepoint.commit,
      baselineCommit: savepoint.baselineCommit,
      ...(savepoint.anchor ? { anchor: savepoint.anchor } : {}),
      ...(savepoint.label ? { label: savepoint.label } : {}),
    });
  }

  const baselineCommit = restoreCommits[restoreCommits.length - 1].baselineCommit;
  return {
    ...base,
    mode: 'file-restore',
    repoRoot: repo.repoRoot,
    currentHead: repo.currentHead,
    baselineCommit,
    restoreCommitsNewestFirst: restoreCommits,
  };
}

function isBlockingSavepointInTargetRange(
  savepoint: CodexRewindSavepoint,
  anchorsToRevert: ReadonlySet<string>,
  targetIdx: number,
  nearestNewerAnchorIndex: number | undefined,
): boolean {
  if (savepoint.anchor) {
    return anchorsToRevert.has(savepoint.anchor);
  }

  return nearestNewerAnchorIndex === undefined || targetIdx < nearestNewerAnchorIndex;
}

function isCurrentSessionBranch(
  savepoint: CodexRewindSavepoint,
  sessionId: string,
  currentBranch: string,
): boolean {
  return (
    savepoint.sessionId === sessionId &&
    savepoint.branch === currentBranch
  );
}

function assertRevertibleSavepoint(savepoint: CodexRewindSavepoint): void {
  if (!savepoint.commit.trim()) {
    throw new CodexFileRewindPlanError(
      'MALFORMED_SAVEPOINT',
      'Cannot rewind a savepoint without a commit hash',
    );
  }
  if (
    !Number.isInteger(savepoint.parentCount) ||
    savepoint.parentCount < 0
  ) {
    throw new CodexFileRewindPlanError(
      'MALFORMED_SAVEPOINT',
      `Savepoint ${savepoint.commit} has invalid parent metadata`,
    );
  }
  if (savepoint.parentCount > 1) {
    throw new CodexFileRewindPlanError(
      'UNSUPPORTED_MERGE_COMMIT',
      `Savepoint ${savepoint.commit} is a merge commit`,
    );
  }
}
