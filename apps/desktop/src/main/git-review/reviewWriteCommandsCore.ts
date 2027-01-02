import type { ChildProcess } from 'node:child_process';
import { gzip as gzipCb } from 'node:zlib';
import { promisify } from 'node:util';
import { createLogger } from '../logger.js';
import { withGitReviewDispatchCheck } from './gitRunner.js';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue.js';
import { commitStagedChanges, GitReviewCommitError } from './commitOps.js';
import { GitReviewPushError, pushBranch } from './pushOps.js';
import { applyFileBatch, applyHunkSelection, GitReviewStageError } from './stageOps.js';
import { sameRepoRoot } from './worktreeFingerprint.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { readReviewData, parseTarget } from './readCore.js';
import { parseOptionalRepoPath, revalidateActiveSelectedReviewRepo } from './multiRepoCore.js';
import type {
  FileDiff,
  GitReviewDeps,
  ReviewCommitResult,
  ReviewDiffReadOptions,
  ReviewFileOperationOptions,
  ReviewFileTarget,
  ReviewPushConfirmForce,
  ReviewPushResult,
  ReviewStageAction,
  ReviewStageOperationResult,
} from './types.js';

export interface ReviewWriteAdmission {
  readonly repoRoot: string;
  check(cwd: string | undefined, args: readonly string[]): void;
  execute?<T>(task: () => Promise<T>): Promise<T>;
  track?(child: ChildProcess): void;
  release(): Promise<void> | void;
}

async function runQueuedWrite<T>(
  acquire: ((sessionId: string) => ReviewWriteAdmission) | undefined,
  sessionId: string,
  deps: GitReviewDeps,
  task: () => Promise<T>,
): Promise<T> {
  const admission = acquire?.(sessionId);
  try {
    return await (admission
      ? withGitReviewDispatchCheck(
          admission.check,
          () => (admission.execute ? admission.execute(run) : run()),
          admission.track,
        )
      : run());
  } finally {
    if (admission) await admission.release();
  }
  async function run() {
    await assertSessionWriteAllowed(sessionId, deps);
    const scope = await deps.resolveScope(sessionId);
    if (scope.disabledReason || !scope.repoRoot) {
      throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
    }
    if (scope.source === 'remote') {
      throwIpcError('PRECONDITION_FAILED', 'SSH workspace review is view-only');
    }
    admission?.check(scope.repoRoot, []);
    return enqueueGitRepoWrite(admission?.repoRoot ?? scope.repoRoot, async () => {
      admission?.check(scope.repoRoot ?? undefined, []);
      await revalidateActiveSelectedReviewRepo(sessionId);
      await assertSessionWriteAllowed(sessionId, deps);
      const result = await task();
      admission?.check(scope.repoRoot ?? undefined, []);
      return result;
    });
  }
}

async function assertSessionWriteAllowed(sessionId: string, deps: GitReviewDeps): Promise<void> {
  if (await deps.isSessionRunning?.(sessionId)) {
    throwIpcError('SESSION_RUNNING', 'agent is running; git write operations are temporarily unavailable');
  }
}

function mapWriteError(err: unknown): never {
  if (err instanceof GitReviewStageError || err instanceof GitReviewCommitError || err instanceof GitReviewPushError) {
    const message = messageWithDetails(err.message, err.stderr);
    if (err instanceof GitReviewStageError && err.kind === 'stale') {
      throwIpcError('STALE_DIFF', message);
    }
    if (err instanceof GitReviewCommitError && err.kind === 'commit-failed') {
      throwIpcError('COMMIT_FAILED', message);
    }
    if (err instanceof GitReviewPushError && err.kind === 'lease-expired') {
      throwIpcError('PUSH_LEASE_EXPIRED', message);
    }
    if (err instanceof GitReviewPushError && err.kind === 'no-remote') {
      throwIpcError('PUSH_NO_REMOTE', message);
    }
    throwIpcError('PRECONDITION_FAILED', message);
  }
  if (isForwardableReviewIpcError(err)) throw err;
  throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
}

function isForwardableReviewIpcError(err: unknown): err is Error {
  return (
    err instanceof Error &&
    /\[(INVALID_PARAMS|PRECONDITION_FAILED|STALE_DIFF|COMMIT_FAILED|PUSH_LEASE_EXPIRED|PUSH_NO_REMOTE|SESSION_RUNNING|SSH_[A-Z_]+)\]/.test(
      err.message,
    )
  );
}

export function rethrowReviewIpcError(err: unknown): never {
  if (isForwardableReviewIpcError(err)) throw err;
  throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
}

function messageWithDetails(message: string, stderr?: string): string {
  const detail = stderr?.trim();
  if (!detail) return message;
  const trimmedMessage = message.trim();
  if (trimmedMessage.includes(detail) || detail.includes(trimmedMessage)) return message;
  return `${message}\n${detail}`;
}

export function createReviewWriteCommands(
  defaults: GitReviewDeps,
  acquire?: (sessionId: string) => ReviewWriteAdmission,
) {
  async function runReviewFileStageOperation(
    sessionId: string,
    action: ReviewStageAction,
    targets: ReviewFileTarget[],
    deps: GitReviewDeps = defaults,
    options: ReviewFileOperationOptions = {},
  ): Promise<ReviewStageOperationResult> {
    if (targets.length === 0) throwIpcError('INVALID_PARAMS', 'targets are required');
    try {
      return await runQueuedWrite(acquire, sessionId, deps, async () => {
        const scope = await deps.resolveScope(sessionId);
        if (action === 'discard' && options.expectedRepoRoot) {
          if (!scope.repoRoot || !(await sameRepoRoot(scope.repoRoot, options.expectedRepoRoot))) {
            throw new GitReviewStageError('diff is stale; refresh and retry', undefined, 'stale');
          }
        }
        const status = await deps.readStatus(scope);
        const operation = await applyFileBatch(status.scope, status, action, targets, options);
        const data = await readReviewData(
          sessionId,
          options.ignoreWhitespace ? { ignoreWhitespace: true } : {},
          deps,
        );
        return { data, operation };
      });
    } catch (err) {
      mapWriteError(err);
    }
  }

  async function runReviewHunkStageOperation(
    sessionId: string,
    action: ReviewStageAction,
    diff: FileDiff,
    hunkIndex: number,
    options: ReviewDiffReadOptions = {},
    deps: GitReviewDeps = defaults,
  ): Promise<ReviewStageOperationResult> {
    try {
      return await runQueuedWrite(acquire, sessionId, deps, async () => {
        const scope = await deps.resolveScope(sessionId);
        const status = await deps.readStatus(scope);
        const hunk = diff.hunks.find((item) => item.index === hunkIndex);
        if (!hunk) throwIpcError('INVALID_PARAMS', 'hunk not found');
        await applyHunkSelection(
          status.scope,
          status,
          action,
          diff,
          {
            lines: [{ hunkIndex, lineIndices: hunk.selectableLines }],
          },
          options,
        );
        const data = await readReviewData(sessionId, {}, deps);
        return {
          data,
          operation: {
            action,
            succeeded: [diff.path],
            failed: [],
            partial: false,
          },
        };
      });
    } catch (err) {
      mapWriteError(err);
    }
  }

  async function runReviewCommit(
    sessionId: string,
    message: string,
    includeUnstaged = false,
    deps: GitReviewDeps = defaults,
  ): Promise<ReviewCommitResult> {
    try {
      return await runQueuedWrite(acquire, sessionId, deps, async () => {
        const scope = await deps.resolveScope(sessionId);
        const status = await deps.readStatus(scope);
        const commit = await commitStagedChanges(status.scope, status, message, { includeUnstaged });
        const data = await readReviewData(sessionId, {}, deps);
        return { data, ...commit };
      });
    } catch (err) {
      mapWriteError(err);
    }
  }

  async function runReviewPush(
    sessionId: string,
    confirmForce?: ReviewPushConfirmForce,
    deps: GitReviewDeps = defaults,
    options?: { syncBeforePush?: boolean },
  ): Promise<ReviewPushResult> {
    try {
      return await runQueuedWrite(acquire, sessionId, deps, async () => {
        const scope = await deps.resolveScope(sessionId);
        const status = await deps.readStatus(scope);
        const push = await pushBranch(status.scope, status, confirmForce, options);
        const data = await readReviewData(sessionId, {}, deps);
        if (push.kind === 'needs-force') {
          return { data, ...push };
        }
        return { data, ...push, aheadBehind: data.scope.aheadBehind };
      });
    } catch (err) {
      mapWriteError(err);
    }
  }
  return { runReviewFileStageOperation, runReviewHunkStageOperation, runReviewCommit, runReviewPush };
}

export function parseTargets(payload: unknown): {
  sessionId: string;
  targets: ReviewFileTarget[];
  expectedRepoRoot?: string | null;
  ignoreWhitespace?: boolean;
  repoPath?: string;
} {
  const obj = requireObject(payload);
  const rawTargets = obj.targets;
  if (!Array.isArray(rawTargets)) throwIpcError('INVALID_PARAMS', 'targets must be an array');
  let expectedRepoRoot: string | null | undefined;
  if (obj.expectedRepoRoot !== undefined) {
    if (obj.expectedRepoRoot === null) {
      expectedRepoRoot = null;
    } else if (
      typeof obj.expectedRepoRoot === 'string' &&
      obj.expectedRepoRoot.length > 0 &&
      obj.expectedRepoRoot.length <= 4096 &&
      !obj.expectedRepoRoot.includes('\0')
    ) {
      expectedRepoRoot = obj.expectedRepoRoot;
    } else {
      throwIpcError('INVALID_PARAMS', 'expectedRepoRoot must be a non-empty string or null');
    }
  }
  let ignoreWhitespace: boolean | undefined;
  if (obj.ignoreWhitespace !== undefined) {
    if (typeof obj.ignoreWhitespace !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'ignoreWhitespace must be a boolean');
    }
    ignoreWhitespace = obj.ignoreWhitespace;
  }
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    targets: rawTargets.map(parseTarget),
    ...(expectedRepoRoot !== undefined ? { expectedRepoRoot } : {}),
    ...(ignoreWhitespace !== undefined ? { ignoreWhitespace } : {}),
    ...(repoPath !== null ? { repoPath } : {}),
  };
}
export function parseCommitPayload(payload: unknown): { sessionId: string; message: string; includeUnstaged: boolean; repoPath?: string } {
  const obj = requireObject(payload);
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    message: requireString(obj.message, 'message'),
    includeUnstaged: obj.includeUnstaged === true,
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

export function parsePushPayload(payload: unknown): {
  sessionId: string;
  confirmForce?: ReviewPushConfirmForce;
  syncBeforePush?: boolean;
  repoPath?: string;
} {
  const obj = requireObject(payload);
  let confirmForce: ReviewPushConfirmForce | undefined;
  if (obj.confirmForce !== undefined) {
    const rawConfirm = requireObject(obj.confirmForce, 'confirmForce');
    confirmForce = {
      remoteRef: requireString(rawConfirm.remoteRef, 'confirmForce.remoteRef'),
      expectedOid: requireString(rawConfirm.expectedOid, 'confirmForce.expectedOid'),
    };
  }
  const syncBeforePush = obj.syncBeforePush === true ? true : undefined;
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    confirmForce,
    syncBeforePush,
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

const log = createLogger('git-review/device-op');

const gzipAsync = promisify(gzipCb);

export const GIT_REVIEW_MAX_JSON_BYTES = 1_800_000;

export interface GitReviewRemoteOpArgs {
  op: string;
  payload: unknown;
}

export type GitReviewRemoteOpResult =
  | { ok: true; result: unknown }
  | { ok: true; resultGz: string }
  | { ok: false; code: 'OVERSIZE' }
  | { ok: false; message: string };

export const SSH_REVIEW_UNAVAILABLE = 'SSH workspace review is unavailable on the controlled device';

function bad(message: string): GitReviewRemoteOpResult {
  return { ok: false, message };
}

export async function encodeResult(result: unknown): Promise<GitReviewRemoteOpResult> {
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json, 'utf8') <= GIT_REVIEW_MAX_JSON_BYTES) {
    return { ok: true, result };
  }
  const gzB64 = (await gzipAsync(Buffer.from(json, 'utf8'))).toString('base64');
  if (gzB64.length <= GIT_REVIEW_MAX_JSON_BYTES) {
    return { ok: true, resultGz: gzB64 };
  }
  return { ok: false, code: 'OVERSIZE' };
}

const READ_OPS = new Set([
  'turn-list',
  'turn-get',
  'get',
  'summary',
  'commits',
  'commit-diff',
  'branch-diff',
  'file-diff',
  'image-preview',
  'markdown-preview',
]);

export function isGitReviewReadOp(op: unknown): op is string {
  return typeof op === 'string' && READ_OPS.has(op);
}

export async function handleGitReviewRemoteOp(
  args: GitReviewRemoteOpArgs,
  dispatchRemoteOp: (op: string, payload: unknown) => Promise<unknown>,
): Promise<GitReviewRemoteOpResult> {
  if (!args || typeof args.op !== 'string') {
    return bad('invalid remote-op args');
  }
  if (!isGitReviewReadOp(args.op)) {
    return bad(`unknown op: ${args.op}`);
  }
  try {
    const result = await dispatchRemoteOp(args.op, args.payload);
    return await encodeResult(result);
  } catch (err) {
    if (err instanceof Error && /\[(INVALID_PARAMS|PRECONDITION_FAILED)\]/.test(err.message)) throw err;
    const message = err instanceof Error ? err.message : String(err);
    if (/\[SSH_[A-Z_]+\]/.test(message)) {
      log.warn('git-review remote-op SSH backend unavailable', { op: args.op });
      return bad(SSH_REVIEW_UNAVAILABLE);
    }
    log.warn('git-review remote-op failed', { op: args.op, message });
    return bad(message);
  }
}
