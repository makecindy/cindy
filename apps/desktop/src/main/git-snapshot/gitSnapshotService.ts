import { promises as nativeFs } from 'node:fs';
import { operationFileSystem } from '../utils/operationFileSystem';
import {
  currentOperationBudget,
  operationCheckpoint,
  operationWait,
  operationYield,
  SnapshotOperationDeadlineError,
} from '../utils/operationBudget';
import os from 'node:os';
import path from 'node:path';

import { createLogger } from '../logger';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { ensureTeammateProjectIgnored } from '../maker-ipc/botProjectGitignore';
import { gitExec, GitExecError, type GitExecOpts } from '../worktree/gitExec';
import {
  isolatedGitExec,
  SnapshotGitIsolationError,
  snapshotGitIsolationArgs,
  snapshotNoHooksArgs,
} from './isolatedGitExec';
import { gitPathOutput } from '../worktree/gitPathOutput';
import {
  buildSnapshotFilePlan,
  checkSnapshotCaptureDeadline,
  resolveSnapshotGitPath,
  SnapshotCaptureBudgetExceededError,
  type SnapshotIncludedFile,
  type SnapshotFileFilterOptions,
  type SnapshotSkippedFile,
} from './snapshotFileFilter';
import {
  buildCindyCommitMessage,
  buildCommitMessage,
  parseSnapshotCommit,
  type SnapshotKind,
  type SnapshotMeta,
  type SnapshotTrailerSource,
} from './snapshotTrailers';
import {
  InvalidSavepointSessionIdError,
  readSavepointTip,
  savepointRefForSession,
} from './savepointRefs';

const log = createLogger('git-snapshot');
const fs = operationFileSystem(nativeFs);

const PATHSPEC_CHUNK_SIZE = 80;
const STAGED_DIFF_TEXT_MAX_BYTES = 16_000;
const DEFAULT_LIST_SNAPSHOTS_MAX_COUNT = 2_000;
const GIT_DIAGNOSTIC_ENV = { LC_ALL: 'C' };
const FIELD_SEP = '\x1f';
const RECORD_SEP = '\x1e';

const LISTABLE_SNAPSHOT_KINDS: ReadonlySet<SnapshotKind> = new Set([
  'before-edit',
  'after-edit',
  'manual',
  'pre-rollback',
  'rewind-blocked',
]);

export type SnapshotBlockedGitStateReason =
  | 'merge'
  | 'rebase'
  | 'cherry-pick'
  | 'revert'
  | 'conflict'
  | 'status-overflow';

export interface SnapshotBlockedGitState {
  reason: SnapshotBlockedGitStateReason;
  marker?: string;
  markerPath?: string;
  conflictedFiles?: SnapshotSkippedFile[];
}

export interface StagedDiff {
  diffStat: string;
  diffText: string;
}

export type SnapshotLabelFactory = (diff: StagedDiff) => string | Promise<string>;

export type SnapshotUnsafeFilePolicy = 'skip' | 'fail' | 'include';

export interface CreateSnapshotInput {
  label: string | SnapshotLabelFactory;
  meta: SnapshotMeta;
  author?: { name: string; email: string };
  allowEmpty?: boolean;
  unsafeFilePolicy?: SnapshotUnsafeFilePolicy;
  fileFilter?: Partial<SnapshotFileFilterOptions>;
  assertCurrent?: () => void;
}

export interface CreateSnapshotMarkerInput {
  label: string;
  meta: SnapshotMeta;
  author?: { name: string; email: string };
}

export interface CreateSnapshotDetailedResult {
  commit: string | null;
  includedFiles: string[];
  skippedFiles: SnapshotSkippedFile[];
}

export interface SnapshotEntry {
  attemptId?: string;
  commit: string;
  label: string;
  kind: SnapshotKind;
  sessionId: string;
  time: string;
  parentCount: number;
  source: SnapshotTrailerSource;
  anchor?: string;
  branch?: string;
  baselineCommit?: string;
  baseHead?: string;
}

export interface ListSnapshotsOptions {
  sessionId?: string;
  maxCount?: number;
}

export class SnapshotUnsafeFilesError extends Error {
  constructor(readonly skippedFiles: readonly SnapshotSkippedFile[]) {
    super('snapshot contains files blocked by safety filter');
    this.name = 'SnapshotUnsafeFilesError';
  }
}

export class SnapshotBlockedByGitStateError extends Error {
  constructor(readonly state: SnapshotBlockedGitState) {
    super(`snapshot blocked by in-progress git state: ${state.reason}`);
    this.name = 'SnapshotBlockedByGitStateError';
  }
}

export async function getHead(
  repoPath: string,
  opts?: Pick<GitExecOpts, 'deadlineAtMs'>,
): Promise<string> {
  const { stdout } = await gitExec(
    ['rev-parse', 'HEAD'],
    repoPath,
    opts?.deadlineAtMs !== undefined ? { deadlineAtMs: opts.deadlineAtMs } : undefined,
  );
  return stdout.trim();
}

export async function getCurrentBranch(
  repoPath: string,
  opts?: Pick<GitExecOpts, 'deadlineAtMs'>,
): Promise<string> {
  const { stdout } = await gitExec(
    ['branch', '--show-current'],
    repoPath,
    opts?.deadlineAtMs !== undefined ? { deadlineAtMs: opts.deadlineAtMs } : undefined,
  );
  return stdout.trim() || 'HEAD';
}

export async function createSnapshot(
  repoPath: string,
  input: CreateSnapshotInput,
): Promise<string | null> {
  return (await createSnapshotDetailed(repoPath, input)).commit;
}

export async function createSnapshotMarker(
  repoPath: string,
  input: CreateSnapshotMarkerInput,
): Promise<string> {
  const blockedState = await detectBlockedGitState(repoPath);
  if (blockedState) {
    throw new SnapshotBlockedByGitStateError(blockedState);
  }

  return withTemporaryIndex(repoPath, async (extraEnv) => {
    const branch = input.meta.branch ?? (await getCurrentBranch(repoPath).catch(() => undefined));
    const message = buildCommitMessage(input.label, {
      ...input.meta,
      ...(branch ? { branch } : {}),
    });

    await withDisabledHooks((hooksPath) =>
      gitExec(
        [
          ...snapshotGitIsolationArgs(hooksPath),
          ...(input.author
            ? ['-c', `user.name=${input.author.name}`, '-c', `user.email=${input.author.email}`]
            : []),
          'commit',
          '--no-gpg-sign',
          '--allow-empty',
          '-m',
          message,
        ],
        repoPath,
        { extraEnv },
      ),
    );

    return getHead(repoPath);
  });
}

export async function createSnapshotDetailed(
  repoPath: string,
  input: CreateSnapshotInput,
): Promise<CreateSnapshotDetailedResult> {
  const writeOptions: SnapshotWriteOptions | undefined = input.assertCurrent
    ? { assertBeforeSpawn: input.assertCurrent, repairSafeDirectory: false }
    : undefined;
  const blockedState = await detectBlockedGitState(repoPath, undefined, writeOptions?.repairSafeDirectory);
  if (blockedState) {
    throw new SnapshotBlockedByGitStateError(blockedState);
  }

  const plan = await buildSnapshotFilePlan(repoPath, input.fileFilter, writeOptions?.repairSafeDirectory);
  const skippedFiles = plan.skippedFiles;
  const conflictedFiles = skippedFiles.filter((file) => file.reason === 'conflict');
  if (conflictedFiles.length > 0) {
    throw new SnapshotBlockedByGitStateError({ reason: 'conflict', conflictedFiles });
  }

  const unsafeFilePolicy = input.unsafeFilePolicy ?? 'skip';
  if (unsafeFilePolicy === 'fail' && skippedFiles.length > 0) {
    throw new SnapshotUnsafeFilesError(skippedFiles);
  }

  const filesToCommit: SnapshotCommitFile[] =
    unsafeFilePolicy === 'include'
      ? [
          ...plan.includedFiles,
          ...skippedFiles.map((file) => ({
            path: file.path,
            ...(file.oldPath ? { oldPath: file.oldPath } : {}),
            pathsForPathspec: file.pathsForPathspec ?? [`:(literal)${file.path}`],
          })),
        ]
      : plan.includedFiles;
  const stagePathspecs = uniquePathspecs(filesToCommit.flatMap((file) => file.pathsForPathspec));
  const commitPathspecs = uniquePathspecs(filesToCommit.flatMap(commitPathspecsFor));
  const renameOldPaths = renameOldPathsToRemove(filesToCommit);

  const result = await withTemporaryIndex(repoPath, async (extraEnv) => {
    if (stagePathspecs.length > 0) {
      await withPathspecFile(stagePathspecs, (pathspecFile) =>
        isolatedGitExec(
          ['add', '-A', '--pathspec-from-file', pathspecFile, '--pathspec-file-nul'],
          repoPath,
          { ...writeOptions, extraEnv },
        ),
      );
    }
    await removeRenameOldPaths(repoPath, renameOldPaths, extraEnv, undefined, writeOptions);

    const hasIncludedChanges = await hasStagedChanges(repoPath, extraEnv);
    if (!hasIncludedChanges && !input.allowEmpty) {
      if (skippedFiles.length > 0) {
        log.info('[createSnapshot] all dirty files skipped by safety filter', {
          skipped: skippedFiles.length,
          reasons: summarizeSkippedReasons(skippedFiles),
        });
      } else {
        log.debug('[createSnapshot] no changes, skip');
      }
      return {
        commit: null,
        includedFiles: plan.includedFiles.map((file) => file.path),
        skippedFiles,
      };
    }

    const label =
      typeof input.label === 'function'
        ? await input.label(await collectStagedDiff(repoPath, commitPathspecs, extraEnv))
        : input.label;
    const branch = input.meta.branch ?? (await getCurrentBranch(repoPath).catch(() => undefined));
    const message = buildCommitMessage(label, {
      ...input.meta,
      ...(branch ? { branch } : {}),
    });

    await withDisabledHooks((hooksPath) =>
      gitExec(
        [
          ...snapshotGitIsolationArgs(hooksPath),
          ...(input.author
            ? ['-c', `user.name=${input.author.name}`, '-c', `user.email=${input.author.email}`]
            : []),
          'commit',
          '--no-gpg-sign',
          ...(input.allowEmpty ? ['--allow-empty'] : []),
          '-m',
          message,
        ],
        repoPath,
        { ...writeOptions, extraEnv },
      ),
    );

    const commit = await getHead(repoPath);
    await resetCommittedPaths(repoPath, commitPathspecs, writeOptions);
    if (skippedFiles.length > 0) {
      log.info('[createSnapshot] snapshot created with skipped files', {
        commit: commit.slice(0, 8),
        included: plan.includedFiles.length,
        skipped: skippedFiles.length,
        reasons: summarizeSkippedReasons(skippedFiles),
      });
    }
    return {
      commit,
      includedFiles: filesToCommit.map((file) => file.path),
      skippedFiles,
    };
  }, undefined, writeOptions);
  return result;
}

export async function listSnapshots(
  repoPath: string,
  options: ListSnapshotsOptions = {},
): Promise<SnapshotEntry[]> {
  let stdout: string;
  try {
    const maxCount = normalizeListSnapshotsMaxCount(options.maxCount);
    ({ stdout } = await gitExec(
      [
        'log',
        `--max-count=${maxCount}`,
        `--format=%H${FIELD_SEP}%P${FIELD_SEP}%cI${FIELD_SEP}%B${RECORD_SEP}`,
      ],
      repoPath,
      { extraEnv: GIT_DIAGNOSTIC_ENV },
    ));
  } catch (err) {
    if (err instanceof GitExecError && isUnbornHeadError(err)) return [];
    throw err;
  }

  const entries: SnapshotEntry[] = [];
  for (const record of stdout.split(RECORD_SEP)) {
    const trimmed = record.replace(/^\s+/, '');
    if (!trimmed) continue;
    const [commit, parentsRaw, time, ...bodyParts] = trimmed.split(FIELD_SEP);
    if (!commit || !time) continue;
    const parsed = parseSnapshotCommit(bodyParts.join(FIELD_SEP));
    if (!parsed || !LISTABLE_SNAPSHOT_KINDS.has(parsed.kind)) continue;
    if (options.sessionId && parsed.sessionId !== options.sessionId) continue;
    const parents = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [];
    entries.push({
      commit: commit.trim(),
      label: parsed.label,
      kind: parsed.kind,
      sessionId: parsed.sessionId,
      time: time.trim(),
      parentCount: parents.length,
      source: parsed.source,
      ...(parsed.anchor ? { anchor: parsed.anchor } : {}),
      ...(parsed.branch ? { branch: parsed.branch } : {}),
    });
  }
  return entries;
}

const SHADOW_LISTABLE_KINDS: ReadonlySet<SnapshotKind> = new Set([
  'turn-start',
  'after-edit',
  'pre-rollback',
  'rewind-blocked',
]);

const SHADOW_IDENTITY_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Cindy',
  GIT_AUTHOR_EMAIL: 'savepoint@cindy.local',
  GIT_COMMITTER_NAME: 'Cindy',
  GIT_COMMITTER_EMAIL: 'savepoint@cindy.local',
};

export interface CreateShadowSavepointInput {
  recordUnchanged?: boolean;
  baselineSkippedFingerprints?: readonly SkippedFileFingerprint[];
  sessionId: string;
  label: string | ((changedPaths: readonly string[]) => string | Promise<string>);
  meta: Omit<SnapshotMeta, 'sessionId' | 'branch' | 'baseHead'>;
  skipIfTreeEquals?: string;
  fileFilter?: Partial<SnapshotFileFilterOptions>;
  captureBudget?: { maxFiles: number; maxTotalBytes: number; timeoutMs: number };
}

export interface SkippedFileFingerprint {
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

export interface ShadowSavepointResult {
  commit: string | null;
  tree: string;
  includedFiles: string[];
  skippedFiles: SnapshotSkippedFile[];
  skippedFingerprints: SkippedFileFingerprint[];
}

async function assertTeammateProjectIgnoreReady(repoPath: string): Promise<void> {
  if (!isTeammateProjectPath(repoPath)) return;
  if (await ensureTeammateProjectIgnored({ workspace: repoPath }) !== 'ready') {
    throw new Error('Teammate project .gitignore is not complete yet; savepoint deferred');
  }
}

export async function createShadowSavepoint(
  repoPath: string,
  input: CreateShadowSavepointInput,
): Promise<ShadowSavepointResult> {
  const deadlineAtMs = input.captureBudget
    ? performance.now() + input.captureBudget.timeoutMs
    : undefined;
  checkSnapshotCaptureDeadline(deadlineAtMs);
  await assertTeammateProjectIgnoreReady(repoPath);
  const blockedState = await detectBlockedGitState(repoPath, deadlineAtMs);
  if (blockedState) {
    throw new SnapshotBlockedByGitStateError(blockedState);
  }

  const plan = await buildSnapshotFilePlan(repoPath, {
    ...input.fileFilter,
    ...(input.captureBudget ? {
      maxFiles: input.captureBudget.maxFiles,
      maxTotalBytes: input.captureBudget.maxTotalBytes,
      deadlineAtMs,
    } : {}),
  });
  if (plan.statusTruncated) {
    throw new SnapshotBlockedByGitStateError({ reason: 'status-overflow' });
  }
  const skippedFiles = plan.skippedFiles;
  const conflictedFiles = skippedFiles.filter((file) => file.reason === 'conflict');
  if (conflictedFiles.length > 0) {
    throw new SnapshotBlockedByGitStateError({ reason: 'conflict', conflictedFiles });
  }

  const skippedFingerprints = await collectSkippedFingerprints(repoPath, skippedFiles, deadlineAtMs);
  if (input.baselineSkippedFingerprints && skippedFingerprintsChanged(input.baselineSkippedFingerprints, skippedFingerprints)) {
    throw new Error('File rewind gap: turn changes were partially filtered');
  }

  const repoReal = await fs.realpath(repoPath);
  const presentFiles: SnapshotIncludedFile[] = [];
  const missingPaths: string[] = [];
  let scanIndex = 0;
  for (const file of plan.includedFiles) {
    await operationYield(scanIndex++);
    checkSnapshotCaptureDeadline(deadlineAtMs);
    const abs = resolveSnapshotGitPath(repoPath, file.path);
    if (!abs) continue;
    if (!(await pathExists(abs))) {
      missingPaths.push(file.path);
      continue;
    }
    const parentReal = await fs.realpath(path.dirname(abs)).catch(() => null);
    if (!parentReal || (parentReal !== repoReal && !parentReal.startsWith(repoReal + path.sep))) {
      missingPaths.push(file.path);
      continue;
    }
    presentFiles.push(file);
  }
  const stagePathspecs = uniquePathspecs(presentFiles.flatMap((file) => file.pathsForPathspec));
  const commitPathspecs = uniquePathspecs(plan.includedFiles.flatMap(commitPathspecsFor));
  const renameOldPaths = renameOldPathsToRemove(plan.includedFiles);

  const readCommitMeta = () =>
    Promise.allSettled([
      getCurrentBranch(repoPath, { deadlineAtMs }).catch((err) => {
        if (isBudgetOrAbortError(err)) throw err;
        checkSnapshotCaptureDeadline(deadlineAtMs);
        return undefined;
      }),
      getHead(repoPath, { deadlineAtMs }).catch((err) => {
        if (isBudgetOrAbortError(err)) throw err;
        checkSnapshotCaptureDeadline(deadlineAtMs);
        return undefined;
      }),
      readSavepointTip(repoPath, input.sessionId, deadlineAtMs),
    ]).then(([branchResult, headResult, tipResult]) => {
      operationCheckpoint();
      checkSnapshotCaptureDeadline(deadlineAtMs);
      if (branchResult.status === 'rejected') throw branchResult.reason;
      if (headResult.status === 'rejected') throw headResult.reason;
      if (tipResult.status === 'rejected') throw tipResult.reason;
      return [branchResult.value, headResult.value, tipResult.value] as const;
    });

  if (stagePathspecs.length === 0 && missingPaths.length === 0 && renameOldPaths.length === 0) {
    operationCheckpoint();
    checkSnapshotCaptureDeadline(deadlineAtMs);
    const [headTreeResult, baselineTreeResult] = await Promise.allSettled([
      resolveTreeOf(repoPath, 'HEAD', deadlineAtMs),
      input.skipIfTreeEquals
        ? resolveTreeOf(repoPath, input.skipIfTreeEquals, deadlineAtMs)
        : Promise.resolve(null),
    ]);
    operationCheckpoint();
    checkSnapshotCaptureDeadline(deadlineAtMs);
    if (headTreeResult.status === 'rejected') throw headTreeResult.reason;
    if (baselineTreeResult.status === 'rejected') throw baselineTreeResult.reason;
    const headTree = headTreeResult.value;
    const baselineTree = baselineTreeResult.value;
    if (headTree) {
      const unchanged = !!input.skipIfTreeEquals && !!baselineTree && baselineTree === headTree;
      if (unchanged && !input.recordUnchanged) {
        log.debug('[createShadowSavepoint] tree unchanged, skip', {
          sessionId: input.sessionId,
          baseline: input.skipIfTreeEquals!.slice(0, 8),
        });
        return {
          commit: null,
          tree: headTree,
          includedFiles: plan.includedFiles.map((file) => file.path),
          skippedFiles,
          skippedFingerprints,
        };
      }
      if (unchanged || typeof input.label !== 'function') {
        operationCheckpoint();
        const label = unchanged ? '保存改动' : (input.label as string);
        const [branch, baseHead, parent] = await readCommitMeta();
        const message = buildCindyCommitMessage(label, {
          ...input.meta,
          sessionId: input.sessionId,
          ...(branch ? { branch } : {}),
          ...(baseHead ? { baseHead } : {}),
        });
        const commit = await commitTreeToSavepointRef(
          repoPath,
          {
            sessionId: input.sessionId,
            tree: headTree,
            parent,
            message,
          },
          deadlineAtMs,
        );
        return {
          commit,
          tree: headTree,
          includedFiles: plan.includedFiles.map((file) => file.path),
          skippedFiles,
          skippedFingerprints,
        };
      }
    }
  }

  return withTemporaryIndex(repoPath, async (extraEnv) => {
    if (stagePathspecs.length > 0) {
      await withPathspecFile(stagePathspecs, (pathspecFile) =>
        isolatedGitExec(
          ['add', '-A', '--pathspec-from-file', pathspecFile, '--pathspec-file-nul'],
          repoPath,
          { extraEnv, deadlineAtMs },
        ),
      );
    }
    for (const chunk of chunkRawPaths(missingPaths)) {
      await isolatedGitExec(['update-index', '--force-remove', '--', ...chunk], repoPath, { extraEnv, deadlineAtMs });
    }
    await removeRenameOldPaths(repoPath, renameOldPaths, extraEnv, deadlineAtMs);

    const tree = (await isolatedGitExec(['write-tree'], repoPath, { extraEnv, deadlineAtMs })).stdout.trim();

    let unchanged = false;
    if (input.skipIfTreeEquals) {
      const baselineTree = await resolveTreeOf(repoPath, input.skipIfTreeEquals, deadlineAtMs);
      unchanged = !!baselineTree && baselineTree === tree;
      if (unchanged && !input.recordUnchanged) {
        log.debug('[createShadowSavepoint] tree unchanged, skip', {
          sessionId: input.sessionId,
          baseline: input.skipIfTreeEquals.slice(0, 8),
        });
        return {
          commit: null,
          tree,
          includedFiles: plan.includedFiles.map((file) => file.path),
          skippedFiles,
          skippedFingerprints,
        };
      }
    }

    operationCheckpoint();
    const commitMetaPromise = readCommitMeta();
    void commitMetaPromise.catch(() => {});
    try {
      const label = unchanged ? '保存改动' :
        typeof input.label === 'function'
          ? await operationWait(input.label(
              await collectStagedPaths(repoPath, commitPathspecs, extraEnv, input.skipIfTreeEquals, deadlineAtMs),
            ))
          : input.label;
      const [branch, baseHead, parent] = await commitMetaPromise;
      const message = buildCindyCommitMessage(label, {
        ...input.meta,
        sessionId: input.sessionId,
        ...(branch ? { branch } : {}),
        ...(baseHead ? { baseHead } : {}),
      });

      const commit = await commitTreeToSavepointRef(
        repoPath,
        {
          sessionId: input.sessionId,
          tree,
          parent,
          message,
        },
        deadlineAtMs,
      );
      return {
        commit,
        tree,
        includedFiles: plan.includedFiles.map((file) => file.path),
        skippedFiles,
        skippedFingerprints,
      };
    } finally {
      await commitMetaPromise.catch(() => {});
    }
  }, deadlineAtMs);
}

async function collectSkippedFingerprints(
  repoPath: string,
  skippedFiles: readonly SnapshotSkippedFile[],
  deadlineAtMs?: number,
): Promise<SkippedFileFingerprint[]> {
  const out: SkippedFileFingerprint[] = [];
  let scanIndex = 0;
  for (const file of skippedFiles) {
    await operationYield(scanIndex++);
    checkSnapshotCaptureDeadline(deadlineAtMs);
    const abs = resolveSnapshotGitPath(repoPath, file.path);
    if (!abs) continue;
    const stats = await fs.lstat(abs).catch(() => null);
    if (!stats || stats.isDirectory()) continue;
    out.push({
      path: file.path,
      sizeBytes: stats.size,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      ino: stats.ino,
    });
  }
  return out;
}

function skippedFingerprintsChanged(before: readonly SkippedFileFingerprint[], after: readonly SkippedFileFingerprint[]): boolean {
  if (before.length !== after.length) return true;
  const baseline = new Map(before.map((fp) => [fp.path, fp]));
  return after.some((fp) => {
    const previous = baseline.get(fp.path);
    return !previous || previous.sizeBytes !== fp.sizeBytes || previous.mtimeMs !== fp.mtimeMs ||
      previous.ctimeMs !== fp.ctimeMs || previous.ino !== fp.ino;
  });
}

export interface CreateShadowMarkerInput {
  sessionId: string;
  label: string;
  meta: Omit<SnapshotMeta, 'sessionId' | 'branch' | 'baseHead'>;
  deadlineAtMs?: number;
}

export async function createShadowMarker(
  repoPath: string,
  input: CreateShadowMarkerInput,
): Promise<string | null> {
  const deadlineAtMs = resolveEffectiveDeadlineAtMs(input.deadlineAtMs);
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  const parent = await readSavepointTip(repoPath, input.sessionId, deadlineAtMs);
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  const tree = parent
    ? await resolveTreeOf(repoPath, parent, deadlineAtMs)
    : await writeEmptyTree(repoPath, deadlineAtMs);
  if (!tree) {
    log.warn('[createShadowMarker] marker tree unresolved, marker skipped', {
      sessionId: input.sessionId,
    });
    return null;
  }
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  const [branchResult, headResult] = await Promise.allSettled([
    getCurrentBranch(repoPath, { deadlineAtMs }).catch((err) => {
      if (isBudgetOrAbortError(err)) throw err;
      checkSnapshotCaptureDeadline(deadlineAtMs);
      return undefined;
    }),
    getHead(repoPath, { deadlineAtMs }).catch((err) => {
      if (isBudgetOrAbortError(err)) throw err;
      checkSnapshotCaptureDeadline(deadlineAtMs);
      return undefined;
    }),
  ]);
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  if (branchResult.status === 'rejected') throw branchResult.reason;
  if (headResult.status === 'rejected') throw headResult.reason;
  const branch = branchResult.value;
  const baseHead = headResult.value;
  const message = buildCindyCommitMessage(input.label, {
    ...input.meta,
    sessionId: input.sessionId,
    ...(branch ? { branch } : {}),
    ...(baseHead ? { baseHead } : {}),
  });
  return commitTreeToSavepointRef(
    repoPath,
    {
      sessionId: input.sessionId,
      tree,
      parent,
      message,
    },
    deadlineAtMs,
  );
}

export interface ListShadowSavepointsResult {
  entries: SnapshotEntry[];
  truncated: boolean;
}

export async function listShadowSavepoints(
  repoPath: string,
  sessionId: string,
  options: { maxCount?: number } = {},
): Promise<ListShadowSavepointsResult> {
  let ref: string;
  try {
    ref = savepointRefForSession(sessionId);
  } catch (err) {
    if (err instanceof InvalidSavepointSessionIdError) return { entries: [], truncated: false };
    throw err;
  }

  const maxCount = normalizeListSnapshotsMaxCount(options.maxCount);
  let stdout: string;
  try {
    ({ stdout } = await gitExec(
      [
        'log',
        `--max-count=${maxCount + 1}`,
        `--format=%H${FIELD_SEP}%P${FIELD_SEP}%cI${FIELD_SEP}%B${RECORD_SEP}`,
        ref,
      ],
      repoPath,
      { extraEnv: GIT_DIAGNOSTIC_ENV },
    ));
  } catch (err) {
    if (err instanceof GitExecError && isUnbornHeadError(err)) {
      return { entries: [], truncated: false };
    }
    throw err;
  }

  const entries: SnapshotEntry[] = [];
  let rawRecordCount = 0;
  for (const record of stdout.split(RECORD_SEP)) {
    const trimmed = record.replace(/^\s+/, '');
    if (!trimmed) continue;
    rawRecordCount += 1;
    if (rawRecordCount > maxCount) break;
    const [commit, parentsRaw, time, ...bodyParts] = trimmed.split(FIELD_SEP);
    if (!commit || !time) continue;
    const parsed = parseSnapshotCommit(bodyParts.join(FIELD_SEP));
    if (!parsed || parsed.source !== 'cindy' || !SHADOW_LISTABLE_KINDS.has(parsed.kind)) continue;
    if (parsed.sessionId !== sessionId) continue;
    const parents = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [];
    entries.push({
      commit: commit.trim(),
      label: parsed.label,
      kind: parsed.kind,
      sessionId: parsed.sessionId,
      time: time.trim(),
      parentCount: parents.length,
      source: 'cindy',
      ...(parsed.anchor ? { anchor: parsed.anchor } : {}),
      ...(parsed.branch ? { branch: parsed.branch } : {}),
      ...(parsed.baselineCommit ? { baselineCommit: parsed.baselineCommit } : {}),
      ...(parsed.attemptId ? { attemptId: parsed.attemptId } : {}),
      ...(parsed.baseHead ? { baseHead: parsed.baseHead } : {}),
    });
  }
  return { entries, truncated: rawRecordCount > maxCount };
}

type InspectTree<T> = (tree: string, diff: (args: string[]) => Promise<string>) => Promise<T>;

async function countCaseMismatches(
  repoPath: string,
  abs: string,
  diskNames: Map<string, Set<string>>,
): Promise<number> {
  const repoRoot = path.resolve(repoPath);
  let current = repoRoot;
  let mismatches = 0;
  for (const segment of path.relative(repoRoot, abs).split(path.sep)) {
    let names = diskNames.get(current);
    if (!names) {
      try {
        names = new Set((await fs.readdir(current)).map((name) => name.normalize('NFC')));
      } catch (err) {
        if (isBudgetOrAbortError(err)) throw err;
        throw new Error(`无法读取目录以确认路径大小写: ${path.relative(repoRoot, current) || '.'}`, { cause: err });
      }
      diskNames.set(current, names);
    }
    if (!names.has(segment.normalize('NFC'))) mismatches += 1;
    current = path.join(current, segment);
  }
  return mismatches;
}

async function findStaleCaseAliases(
  repoPath: string,
  existing: ReadonlyMap<string, { abs: string; key: string }>,
): Promise<Set<string>> {
  const groups = new Map<string, string[]>();
  for (const [rawPath, { key }] of existing) {
    const group = groups.get(key);
    if (group) group.push(rawPath);
    else groups.set(key, [rawPath]);
  }
  const stale = new Set<string>();
  const diskNames = new Map<string, Set<string>>();
  for (const aliases of groups.values()) {
    if (aliases.length < 2) continue;
    const counts: number[] = [];
    for (const rawPath of aliases) {
      counts.push(await countCaseMismatches(repoPath, existing.get(rawPath)!.abs, diskNames));
    }
    const closest = Math.min(...counts);
    const ambiguous = closest > 0 && counts.filter((count) => count === closest).length > 1;
    aliases.forEach((rawPath, index) => {
      if (ambiguous || counts[index] > closest) stale.add(rawPath);
    });
  }
  return stale;
}

export function writeWorktreeTreeForPaths(repoPath: string, paths: readonly string[]): Promise<string>;
export function writeWorktreeTreeForPaths<T>(repoPath: string, paths: readonly string[], inspect: InspectTree<T>): Promise<T>;
export async function writeWorktreeTreeForPaths<T>(
  repoPath: string,
  paths: readonly string[],
  inspect?: InspectTree<T>,
): Promise<string | T> {
  return withTemporaryIndex(repoPath, async (extraEnv) => {
    const repoReal = await fs.realpath(repoPath);
    const existing = new Map<string, { abs: string; key: string }>();
    const absent: string[] = [];
    for (const rawPath of uniqueRawPaths(paths)) {
      const abs = resolveSnapshotGitPath(repoPath, rawPath);
      if (!abs) continue;
      const stats = await fs.lstat(abs, { bigint: true }).catch(() => null);
      if (!stats || stats.isDirectory()) {
        absent.push(rawPath);
        continue;
      }
      const parentReal = await fs.realpath(path.dirname(abs)).catch(() => null);
      if (!parentReal || (parentReal !== repoReal && !parentReal.startsWith(repoReal + path.sep))) {
        absent.push(rawPath);
        continue;
      }
      const key = stats.nlink === 1n && stats.ino && stats.dev != null
        ? `file:${stats.dev}:${stats.ino}`
        : `name:${rawPath.normalize('NFC').toLowerCase()}`;
      existing.set(rawPath, { abs, key });
    }
    const stale = await findStaleCaseAliases(repoPath, existing);
    absent.push(...stale);
    const present = [...existing.keys()].filter((rawPath) => !stale.has(rawPath));
    for (const chunk of chunkRawPaths(absent)) {
      await isolatedGitExec(['update-index', '--force-remove', '--', ...chunk], repoPath, { extraEnv });
    }
    for (const chunk of chunkRawPaths(present)) {
      await isolatedGitExec(['update-index', '--add', '--', ...chunk], repoPath, { extraEnv });
    }
    const tree = (await isolatedGitExec(['write-tree'], repoPath, { extraEnv })).stdout.trim();
    if (!inspect) return tree;
    return inspect(tree, async args => (await isolatedGitExec(['diff', ...args], repoPath, { extraEnv })).stdout);
  }, undefined, undefined, Boolean(inspect));
}

export async function listUnprotectedPaths(
  repoPath: string,
  paths: readonly string[],
): Promise<string[] | null> {
  if (paths.length === 0) return [];
  const plan = await buildSnapshotFilePlan(repoPath);
  if (plan.statusTruncated) return null;
  const skipped = new Set(plan.skippedFiles.map((file) => file.path));
  const out: string[] = [];
  for (const rawPath of uniqueRawPaths(paths)) {
    if (!skipped.has(rawPath)) continue;
    const abs = resolveSnapshotGitPath(repoPath, rawPath);
    if (!abs) continue;
    const stats = await fs.lstat(abs).catch(() => null);
    if (stats && !stats.isDirectory()) out.push(rawPath);
  }
  return out;
}

function resolveEffectiveDeadlineAtMs(explicitDeadlineAtMs?: number): number | undefined {
  const operationDeadlineAtMs = currentOperationBudget()?.deadlineAtMs;
  if (explicitDeadlineAtMs === undefined) return operationDeadlineAtMs;
  if (operationDeadlineAtMs === undefined) return explicitDeadlineAtMs;
  return Math.min(explicitDeadlineAtMs, operationDeadlineAtMs);
}

function isBudgetOrAbortError(err: unknown): boolean {
  return (
    err instanceof SnapshotCaptureBudgetExceededError ||
    err instanceof SnapshotOperationDeadlineError ||
    (err instanceof GitExecError && (err.timedOut || err.aborted)) ||
    Boolean(currentOperationBudget()?.signal.aborted)
  );
}

async function writeEmptyTree(
  repoPath: string,
  deadlineAtMs?: number,
): Promise<string | null> {
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  try {
    const { stdout } = await gitExec(['mktree'], repoPath, {
      ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
      input: '',
    });
    return stdout.trim() || null;
  } catch (err) {
    if (isBudgetOrAbortError(err)) throw err;
    checkSnapshotCaptureDeadline(deadlineAtMs);
    return null;
  }
}

async function resolveTreeOf(
  repoPath: string,
  commitish: string,
  deadlineAtMs?: number,
): Promise<string | null> {
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  try {
    const { stdout } = await gitExec(['rev-parse', `${commitish}^{tree}`], repoPath, {
      deadlineAtMs,
    });
    return stdout.trim() || null;
  } catch (err) {
    if (isBudgetOrAbortError(err)) throw err;
    checkSnapshotCaptureDeadline(deadlineAtMs);
    return null;
  }
}

async function commitTreeToSavepointRef(
  repoPath: string,
  input: { sessionId: string; tree: string; parent: string | null; message: string },
  deadlineAtMs?: number,
): Promise<string> {
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  const { stdout } = await gitExec(
    [
      '-c',
      'commit.gpgsign=false',
      'commit-tree',
      input.tree,
      ...(input.parent ? ['-p', input.parent] : []),
      '-m',
      input.message,
    ],
    repoPath,
    {
      extraEnv: SHADOW_IDENTITY_ENV,
      ...(deadlineAtMs !== undefined ? { deadlineAtMs } : {}),
    },
  );
  const commit = stdout.trim();
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  const noHooksArgs = await snapshotNoHooksArgs();
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  await gitExec(
    [...noHooksArgs, 'update-ref', savepointRefForSession(input.sessionId), commit, input.parent ?? ''],
    repoPath,
    deadlineAtMs !== undefined ? { deadlineAtMs } : undefined,
  );
  return commit;
}

function normalizeListSnapshotsMaxCount(maxCount: number | undefined): number {
  if (!Number.isFinite(maxCount) || maxCount === undefined || maxCount <= 0) {
    return DEFAULT_LIST_SNAPSHOTS_MAX_COUNT;
  }
  return Math.floor(maxCount);
}

async function collectStagedPaths(
  repoPath: string,
  pathspecs: readonly string[],
  extraEnv: Record<string, string>,
  diffBase?: string,
  deadlineAtMs?: number,
): Promise<string[]> {
  const chunks = chunkPathspecArgs(pathspecs);
  if (chunks.length === 0) return [];
  const readNames = async (base: string | undefined, scope: readonly string[]) => {
    const args = ['diff', '--cached', '--name-only', '-z', '--find-renames', ...(base ? [base] : []), '--', ...scope];
    const stdout = await safeGitStdout(args, repoPath, extraEnv, deadlineAtMs);
    checkSnapshotCaptureDeadline(deadlineAtMs);
    return stdout.split('\0').filter(Boolean);
  };
  if (chunks.length === 1) return readNames(diffBase, chunks[0]);

  const rawArgs = ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z', ...(diffBase ? [diffBase] : [])];
  const changes = new Map<string, { before: string; after: string; remove: string }>();
  for (const chunk of chunks) {
    const fields = (await safeGitStdout([...rawArgs, '--', ...chunk], repoPath, extraEnv, deadlineAtMs)).split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const match = /^:(\d{6}) (\d{6}) ([\da-f]+) ([\da-f]+) [A-Z]$/.exec(fields[i]);
      const file = fields[i + 1];
      if (!match || !file) continue;
      const [, oldMode, newMode, oldOid, newOid] = match;
      changes.set(file, {
        before: oldMode === '000000' ? '' : `${oldMode} ${oldOid}\t${file}\0`,
        after: newMode === '000000' ? '' : `${newMode} ${newOid}\t${file}\0`,
        remove: `0 ${'0'.repeat(oldOid.length)}\t${file}\0`,
      });
    }
  }
  checkSnapshotCaptureDeadline(deadlineAtMs);
  const entries = [...changes.values()];
  if (!entries.some((entry) => !entry.before) || !entries.some((entry) => !entry.after)) return [...changes.keys()];

  const options = { extraEnv, deadlineAtMs };
  await isolatedGitExec(['read-tree', '--empty'], repoPath, options);
  await isolatedGitExec(['update-index', '-z', '--index-info'], repoPath, {
    ...options, input: entries.map((entry) => entry.before).join(''),
  });
  const scopedBase = (await isolatedGitExec(['write-tree'], repoPath, options)).stdout.trim();
  await isolatedGitExec(['update-index', '-z', '--index-info'], repoPath, {
    ...options,
    input: entries.map((entry) => entry.remove).join('') + entries.map((entry) => entry.after).join(''),
  });
  return readNames(scopedBase, []);
}

async function collectStagedDiff(
  repoPath: string,
  pathspecs: readonly string[],
  extraEnv: Record<string, string>,
  diffBase?: string,
  deadlineAtMs?: number,
): Promise<StagedDiff> {
  const baseArgs = diffBase ? ['diff', '--cached', diffBase] : ['diff', '--cached'];
  const reads = await Promise.allSettled([
    safeGitStdoutForPathspecs([...baseArgs, '--stat'], repoPath, pathspecs, extraEnv, deadlineAtMs),
    safeGitStdoutForPathspecs([...baseArgs], repoPath, pathspecs, extraEnv, deadlineAtMs),
  ]);
  checkSnapshotCaptureDeadline(deadlineAtMs);
  const [stat, patch] = reads;
  if (stat.status === 'rejected') throw stat.reason;
  if (patch.status === 'rejected') throw patch.reason;
  const diffStat = stat.value;
  const rawDiffText = patch.value;
  const diffText =
    rawDiffText.length > STAGED_DIFF_TEXT_MAX_BYTES
      ? `${rawDiffText.slice(0, STAGED_DIFF_TEXT_MAX_BYTES)}\n...[diff truncated]`
      : rawDiffText;
  return { diffStat, diffText };
}

async function safeGitStdout(
  args: readonly string[],
  repoPath: string,
  extraEnv: Record<string, string>,
  deadlineAtMs?: number,
): Promise<string> {
  checkSnapshotCaptureDeadline(deadlineAtMs);
  try {
    const { stdout } = await isolatedGitExec(args, repoPath, { extraEnv, deadlineAtMs });
    return stdout;
  } catch (err) {
    operationCheckpoint();
    checkSnapshotCaptureDeadline(deadlineAtMs);
    if (err instanceof SnapshotGitIsolationError || isBudgetOrAbortError(err)) {
      throw err;
    }
    log.debug('[createSnapshot] git read failed, degrade to empty', {
      args: args.join(' '),
      error: err instanceof Error ? err.message : String(err),
    });
    return '';
  }
}

async function safeGitStdoutForPathspecs(
  baseArgs: readonly string[],
  repoPath: string,
  pathspecs: readonly string[],
  extraEnv: Record<string, string>,
  deadlineAtMs?: number,
): Promise<string> {
  const parts: string[] = [];
  for (const chunk of chunkPathspecArgs(pathspecs)) {
    const stdout = await safeGitStdout([...baseArgs, '--', ...chunk], repoPath, extraEnv, deadlineAtMs);
    if (stdout) parts.push(stdout);
  }
  return parts.join('\n');
}

async function hasStagedChanges(
  repoPath: string,
  extraEnv: Record<string, string>,
): Promise<boolean> {
  try {
    await isolatedGitExec(['diff', '--cached', '--quiet'], repoPath, { extraEnv });
  } catch (err) {
    if (err instanceof GitExecError && err.exitCode === 1) return true;
    throw err;
  }
  return false;
}

type SnapshotCommitFile = SnapshotIncludedFile & { oldPath?: string };

const BLOCKED_GIT_STATE_MARKERS: readonly {
  reason: SnapshotBlockedGitStateReason;
  marker: string;
}[] = [
  { reason: 'merge', marker: 'MERGE_HEAD' },
  { reason: 'rebase', marker: 'rebase-merge' },
  { reason: 'rebase', marker: 'rebase-apply' },
  { reason: 'cherry-pick', marker: 'CHERRY_PICK_HEAD' },
  { reason: 'revert', marker: 'REVERT_HEAD' },
];

function commitPathspecsFor(file: SnapshotCommitFile): string[] {
  return file.oldPath
    ? [`:(literal)${file.oldPath}`, ...file.pathsForPathspec]
    : file.pathsForPathspec;
}

function renameOldPathsToRemove(files: readonly SnapshotCommitFile[]): string[] {
  const includedCurrentPaths = new Set(files.map((file) => file.path));
  return uniqueRawPaths(
    files.map((file) =>
      file.oldPath && !includedCurrentPaths.has(file.oldPath) ? file.oldPath : undefined,
    ),
  );
}

async function detectBlockedGitState(
  repoPath: string, deadlineAtMs?: number, repairSafeDirectory?: boolean,
): Promise<SnapshotBlockedGitState | null> {
  const { stdout } = await gitExec([
    'rev-parse', ...BLOCKED_GIT_STATE_MARKERS.flatMap(({ marker }) => ['--git-path', marker]),
  ], repoPath, { deadlineAtMs, repairSafeDirectory });
  operationCheckpoint();
  checkSnapshotCaptureDeadline(deadlineAtMs);
  const paths = gitPathOutput(stdout).split(process.platform === 'win32' ? /\r?\n/ : /\n/);
  const usable = stdout.endsWith('\n') && paths.length === BLOCKED_GIT_STATE_MARKERS.length
    && paths.every((value, index) => !value.includes('\0')
      && path.basename(value) === BLOCKED_GIT_STATE_MARKERS[index].marker);
  for (const [index, { reason, marker }] of BLOCKED_GIT_STATE_MARKERS.entries()) {
    operationCheckpoint();
    checkSnapshotCaptureDeadline(deadlineAtMs);
    const markerPath = usable
      ? path.resolve(repoPath, paths[index])
      : await resolveGitInternalPath(repoPath, marker, deadlineAtMs, repairSafeDirectory);
    const exists = markerPath && await pathExists(markerPath);
    operationCheckpoint();
    checkSnapshotCaptureDeadline(deadlineAtMs);
    if (markerPath && exists) {
      return { reason, marker, markerPath };
    }
  }
  return null;
}

async function resolveGitInternalPath(
  repoPath: string, marker: string, deadlineAtMs?: number, repairSafeDirectory?: boolean,
): Promise<string | null> {
  const { stdout } = await gitExec(['rev-parse', '--git-path', marker], repoPath, { deadlineAtMs, repairSafeDirectory });
  const gitPath = gitPathOutput(stdout);
  if (!gitPath) return null;
  return path.isAbsolute(gitPath) ? gitPath : path.resolve(repoPath, gitPath);
}

async function pathExists(filePath: string): Promise<boolean> {
  return fs.lstat(filePath).then(
    () => true,
    () => false,
  );
}

type SnapshotWriteOptions = Pick<GitExecOpts, 'assertBeforeSpawn' | 'repairSafeDirectory'>;

async function withTemporaryIndex<T>(
  repoPath: string,
  fn: (extraEnv: Record<string, string>) => Promise<T>,
  deadlineAtMs?: number,
  writeOptions?: SnapshotWriteOptions,
  isolateObjects = false,
): Promise<T> {
  checkSnapshotCaptureDeadline(deadlineAtMs);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-snapshot-index-'));
  const extraEnv: Record<string, string> = { GIT_INDEX_FILE: path.join(dir, 'index') };
  try {
    if (isolateObjects) {
      const { stdout } = await isolatedGitExec(['rev-parse', '--git-path', 'objects'], repoPath);
      const original = path.resolve(repoPath, gitPathOutput(stdout));
      if (/[\r\n]/.test(original)) throw new Error('Unsupported Git object directory');
      const objects = path.join(dir, 'objects');
      await fs.mkdir(path.join(objects, 'info'), { recursive: true });
      await fs.writeFile(path.join(objects, 'info', 'alternates'), original + '\n');
      extraEnv.GIT_OBJECT_DIRECTORY = objects;
      extraEnv.GIT_OPTIONAL_LOCKS = '0';
    }
    await seedTemporaryIndex(repoPath, extraEnv, deadlineAtMs, writeOptions);
    return await fn(extraEnv);
  } finally {
    if (isolateObjects) await nativeFs.rm(dir, { recursive: true, force: true });
    else await fs.rm(dir, { recursive: true, force: true });
  }
}

async function seedTemporaryIndex(
  repoPath: string,
  extraEnv: Record<string, string>,
  deadlineAtMs?: number,
  writeOptions?: SnapshotWriteOptions,
): Promise<void> {
  try {
    await isolatedGitExec(['read-tree', 'HEAD'], repoPath, {
      ...writeOptions, extraEnv: { ...extraEnv, ...GIT_DIAGNOSTIC_ENV }, deadlineAtMs,
    });
  } catch (err) {
    if (err instanceof GitExecError && isUnbornHeadError(err)) return;
    throw err;
  }
}

async function withDisabledHooks<T>(fn: (hooksPath: string) => Promise<T>): Promise<T> {
  const hooksPath = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-snapshot-hooks-'));
  try {
    return await fn(hooksPath);
  } finally {
    await fs.rm(hooksPath, { recursive: true, force: true });
  }
}

function isUnbornHeadError(err: GitExecError): boolean {
  return /not a valid object name|unknown revision|ambiguous argument|bad revision/i.test(
    err.stderr,
  ) || /does not have any commits/i.test(err.stderr);
}

async function removeRenameOldPaths(
  repoPath: string,
  oldPaths: readonly string[],
  extraEnv: Record<string, string>,
  deadlineAtMs?: number,
  writeOptions?: SnapshotWriteOptions,
): Promise<void> {
  for (const chunk of chunkRawPaths(oldPaths)) {
    await isolatedGitExec(['update-index', '--force-remove', '--', ...chunk], repoPath, { ...writeOptions, extraEnv, deadlineAtMs });
  }
}

async function resetCommittedPaths(
  repoPath: string, pathspecs: readonly string[], writeOptions?: SnapshotWriteOptions,
): Promise<void> {
  for (const chunk of chunkPathspecArgs(pathspecs)) {
    await isolatedGitExec(['reset', '-q', '--', ...chunk], repoPath, writeOptions);
  }
}

export function chunkPathspecArgs(pathspecs: readonly string[]): string[][] {
  const unique = uniquePathspecs(pathspecs);
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += PATHSPEC_CHUNK_SIZE) {
    chunks.push(unique.slice(i, i + PATHSPEC_CHUNK_SIZE));
  }
  return chunks;
}

function uniquePathspecs(pathspecs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const pathspec of pathspecs) {
    if (seen.has(pathspec)) continue;
    seen.add(pathspec);
    out.push(pathspec);
  }
  return out;
}

function chunkRawPaths(paths: readonly string[]): string[][] {
  const unique = uniqueRawPaths(paths);
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += PATHSPEC_CHUNK_SIZE) {
    chunks.push(unique.slice(i, i + PATHSPEC_CHUNK_SIZE));
  }
  return chunks;
}

function uniqueRawPaths(paths: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawPath of paths) {
    if (!rawPath || seen.has(rawPath)) continue;
    seen.add(rawPath);
    out.push(rawPath);
  }
  return out;
}

export async function withPathspecFile<T>(
  pathspecs: readonly string[],
  fn: (pathspecFile: string) => Promise<T>,
): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-snapshot-pathspec-'));
  const file = path.join(dir, 'paths');
  try {
    await fs.writeFile(file, `${uniquePathspecs(pathspecs).join('\0')}\0`, 'utf8');
    operationCheckpoint();
    return await fn(file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function summarizeSkippedReasons(
  skippedFiles: readonly SnapshotSkippedFile[],
): Record<string, number> {
  const reasons: Record<string, number> = {};
  for (const file of skippedFiles) {
    reasons[file.reason] = (reasons[file.reason] ?? 0) + 1;
  }
  return reasons;
}
