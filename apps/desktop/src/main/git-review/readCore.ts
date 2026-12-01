/**
 * Electron-free read operations and payload parsers for git-review.
 *
 * Shared between Desktop `git-review/ipc.ts` and the Node Host `git-review:remote-op`
 * handler so Host never loads `electron`, `ipcMain`, or `shell`.
 */

import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { isSafeBranchBaseRef, readBranchDiff, readBranchFileDiff } from './branchReader.js';
import { listBranchCommits, readCommitDiff, readCommitFileDiff } from './commitReader.js';
import { readCappedFileDiff, readDiffs } from './diffReader.js';
import { isSafeGitObjectOid, isSafeGitPath, normalizeGitDiffIndexOid } from './gitPath.js';
import { readImagePreview } from './imageReader.js';
import { readMarkdownPreview } from './markdownReader.js';
import { resolveReviewScope } from './scopeResolver.js';
import { createSshPreviewReaderDeps } from './sshReviewBackend.js';
import { readSvnStatus, readSvnDiffs, readSvnFileDiff } from './svnReader.js';
import { readStatus } from './statusReader.js';
import type {
  FileDiff,
  GitReviewDeps,
  ReviewBranchDiffData,
  ReviewCommitDiffData,
  ReviewCommitListData,
  ReviewData,
  ReviewDiffReadOptions,
  ReviewDirtySummary,
  ReviewFileDiffData,
  ReviewFileDiffRequest,
  ReviewImagePreviewData,
  ReviewImagePreviewRequest,
  ReviewMarkdownPreviewData,
  ReviewMarkdownPreviewRequest,
  ReviewScope,
  ReviewStatus,
} from './types.js';

export function buildDirtySummary(
  sessionId: string,
  scope: ReviewScope,
  status: ReviewStatus | null,
): ReviewDirtySummary {
  if (!status) {
    return {
      sessionId,
      disabledReason: scope.disabledReason,
      disabledMessage: scope.disabledMessage,
      totalFiles: 0,
      stagedFiles: 0,
      unstagedFiles: 0,
      untrackedFiles: 0,
      unmergedFiles: 0,
      dirty: false,
    };
  }
  return {
    sessionId,
    disabledReason: scope.disabledReason,
    disabledMessage: scope.disabledMessage,
    totalFiles: status.files.length,
    stagedFiles: status.stagedCount,
    unstagedFiles: status.unstagedCount,
    untrackedFiles: status.untrackedCount,
    unmergedFiles: status.unmergedCount,
    dirty: status.dirty,
  };
}

export const defaultGitReviewDeps: GitReviewDeps = {
  resolveScope: resolveReviewScope,
  readStatus,
  readDiffs,
};

// Only panel reads opt into SVN. Git writes and Reviewer evidence keep their
// original Git-only resolver, even if an older controller requests a write.
export const panelReadDeps: GitReviewDeps = {
  resolveScope: (id) => resolveReviewScope(id, undefined, 'git-and-svn'),
  readStatus: (scope) => (scope.vcs === 'svn' ? readSvnStatus(scope) : readStatus(scope)),
  readDiffs: (scope, status, options) =>
    scope.vcs === 'svn' ? readSvnDiffs(scope, status, options) : readDiffs(scope, status, options),
};

function isGitReviewDeps(value: unknown): value is GitReviewDeps {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as GitReviewDeps).resolveScope === 'function' &&
    typeof (value as GitReviewDeps).readStatus === 'function' &&
    typeof (value as GitReviewDeps).readDiffs === 'function'
  );
}

function isResolveScopeDeps(value: unknown): value is Pick<GitReviewDeps, 'resolveScope'> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as Pick<GitReviewDeps, 'resolveScope'>).resolveScope === 'function'
  );
}

export async function readReviewData(
  sessionId: string,
  optionsOrDeps: ReviewDiffReadOptions | GitReviewDeps = {},
  maybeDeps?: GitReviewDeps,
): Promise<ReviewData> {
  const deps = isGitReviewDeps(optionsOrDeps) ? optionsOrDeps : maybeDeps ?? defaultGitReviewDeps;
  const options = isGitReviewDeps(optionsOrDeps) ? {} : optionsOrDeps;
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    return {
      scope,
      status: null,
      diffs: { staged: [], unstaged: [], capped: { staged: null, unstaged: null } },
      summary: buildDirtySummary(sessionId, scope, null),
    };
  }
  const status = await deps.readStatus(scope);
  const diffs = await deps.readDiffs(status.scope, status, options);
  return {
    scope: status.scope,
    status,
    diffs,
    summary: buildDirtySummary(sessionId, status.scope, status),
  };
}

export async function readReviewSummary(
  sessionId: string,
  deps: Pick<GitReviewDeps, 'resolveScope' | 'readStatus'> = panelReadDeps,
): Promise<ReviewDirtySummary> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) return buildDirtySummary(sessionId, scope, null);
  const status = await deps.readStatus(scope);
  return buildDirtySummary(sessionId, status.scope, status);
}

export async function readReviewCommits(
  sessionId: string,
  baseRef: string | null,
  deps: Pick<GitReviewDeps, 'resolveScope'> = {
    resolveScope: resolveReviewScope,
  },
): Promise<ReviewCommitListData> {
  const scope = await deps.resolveScope(sessionId);
  return listBranchCommits(scope, baseRef);
}

export async function readReviewCommitDiff(
  sessionId: string,
  oid: string,
  optionsOrDeps: ReviewDiffReadOptions | Pick<GitReviewDeps, 'resolveScope'> = {},
  maybeDeps?: Pick<GitReviewDeps, 'resolveScope'>,
): Promise<ReviewCommitDiffData> {
  const deps = isResolveScopeDeps(optionsOrDeps)
    ? optionsOrDeps
    : maybeDeps ?? { resolveScope: resolveReviewScope };
  const options = isResolveScopeDeps(optionsOrDeps) ? {} : optionsOrDeps;
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) return { scope, commitOid: oid, diffs: [], capped: null };
  const { commitOid, diffs, capped } = await readCommitDiff(scope, oid, options);
  return { scope, commitOid, diffs, capped };
}

export async function readReviewBranchDiff(
  sessionId: string,
  baseRef: string | null,
  optionsOrDeps: ReviewDiffReadOptions | Pick<GitReviewDeps, 'resolveScope'> = {},
  maybeDeps?: Pick<GitReviewDeps, 'resolveScope'>,
): Promise<ReviewBranchDiffData> {
  const deps = isResolveScopeDeps(optionsOrDeps)
    ? optionsOrDeps
    : maybeDeps ?? { resolveScope: resolveReviewScope };
  const options = isResolveScopeDeps(optionsOrDeps) ? {} : optionsOrDeps;
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    return {
      scope,
      baseRef: null,
      baseOid: null,
      headOid: null,
      mergeBaseOid: null,
      candidates: [],
      diffs: [],
      capped: null,
      warning: null,
    };
  }
  return readBranchDiff(scope, baseRef, options);
}

export async function readReviewFileDiff(
  sessionId: string,
  request: ReviewFileDiffRequest,
  deps: GitReviewDeps = panelReadDeps,
): Promise<ReviewFileDiffData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) return { scope, diff: null };
  if (scope.vcs === 'svn') {
    if (request.source !== 'unstaged') return { scope, diff: null };
    const status = await deps.readStatus(scope);
    const file = status.files.find((item) => item.path === request.path);
    return { scope, diff: file ? await readSvnFileDiff(scope, file, request) : null };
  }
  if (request.source === 'staged' || request.source === 'unstaged') {
    const status = await deps.readStatus(scope);
    const diff = await readCappedFileDiff(
      status.scope,
      status,
      request.source,
      {
        path: request.path,
        oldPath: request.oldPath ?? null,
      },
      request,
    );
    return { scope: status.scope, diff };
  }
  if (request.source === 'commit') {
    if (!request.commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for commit file diff');
    const { diff } = await readCommitFileDiff(
      scope,
      request.commitOid,
      {
        path: request.path,
        oldPath: request.oldPath ?? null,
      },
      request,
    );
    return { scope, diff };
  }
  if (request.source === 'branch') {
    const diff = await readBranchFileDiff(
      scope,
      request.branchBaseRef ?? null,
      {
        path: request.path,
        oldPath: request.oldPath ?? null,
      },
      request,
    );
    return { scope, diff };
  }
  throwIpcError('INVALID_PARAMS', 'source must be staged, unstaged, commit, or branch');
}

export async function readReviewImagePreview(
  sessionId: string,
  request: ReviewImagePreviewRequest,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
): Promise<ReviewImagePreviewData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
  }
  return readImagePreview(scope, request, scope.source === 'remote' ? createSshPreviewReaderDeps(scope) : {});
}

export async function readReviewMarkdownPreview(
  sessionId: string,
  request: ReviewMarkdownPreviewRequest,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
): Promise<ReviewMarkdownPreviewData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
  }
  const preview = await readMarkdownPreview(
    scope,
    request,
    scope.source === 'remote' ? createSshPreviewReaderDeps(scope) : {},
  );
  // Repository Markdown is rendered with privileged links disabled in the
  // renderer. Clearing a controlled-side baseDir is an additional boundary:
  // future renderer changes cannot reinterpret an SSH path as a controller
  // local file origin.
  return scope.source === 'remote' ? { ...preview, baseDir: null } : preview;
}

export function parseSessionId(payload: unknown): string {
  const obj = requireObject(payload);
  return requireString(obj.sessionId, 'sessionId');
}

export function readOptionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throwIpcError('INVALID_PARAMS', `${key} must be a boolean`);
  return value;
}

export function readDiffOptions(obj: Record<string, unknown>): ReviewDiffReadOptions {
  return { ignoreWhitespace: readOptionalBoolean(obj, 'ignoreWhitespace') === true };
}

export function parseReviewDataPayload(payload: unknown): { sessionId: string; options: ReviewDiffReadOptions } {
  const obj = requireObject(payload);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    options: readDiffOptions(obj),
  };
}

export function parseCommitDiffPayload(payload: unknown): {
  sessionId: string;
  oid: string;
  options: ReviewDiffReadOptions;
} {
  const obj = requireObject(payload);
  const oid = requireString(obj.oid, 'oid');
  if (!isSafeGitObjectOid(oid)) throwIpcError('INVALID_PARAMS', 'oid must be a commit hash');
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    oid,
    options: readDiffOptions(obj),
  };
}

export function parseCommitsPayload(payload: unknown): { sessionId: string; baseRef: string | null } {
  const obj = requireObject(payload);
  const rawBaseRef = typeof obj.baseRef === 'string' && obj.baseRef.trim() ? obj.baseRef.trim() : null;
  if (rawBaseRef && !isSafeBranchBaseRef(rawBaseRef)) {
    throwIpcError('INVALID_PARAMS', 'baseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    baseRef: rawBaseRef,
  };
}

export function parseBranchDiffPayload(payload: unknown): {
  sessionId: string;
  baseRef: string | null;
  options: ReviewDiffReadOptions;
} {
  const obj = requireObject(payload);
  const rawBaseRef = typeof obj.baseRef === 'string' && obj.baseRef.trim() ? obj.baseRef.trim() : null;
  if (rawBaseRef && !isSafeBranchBaseRef(rawBaseRef)) {
    throwIpcError('INVALID_PARAMS', 'baseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    baseRef: rawBaseRef,
    options: readDiffOptions(obj),
  };
}

export function requireSafeGitPath(value: unknown, name: string): string {
  const gitPath = requireString(value, name);
  if (!isSafeGitPath(gitPath)) throwIpcError('INVALID_PARAMS', `${name} is invalid`);
  return gitPath;
}

export function readOptionalSafeGitPath(value: unknown, name: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', `${name} must be a string`);
  if (!isSafeGitPath(value)) throwIpcError('INVALID_PARAMS', `${name} is invalid`);
  return value;
}

export function parseFileDiffPayload(payload: unknown): { sessionId: string; request: ReviewFileDiffRequest } {
  const obj = requireObject(payload);
  const source =
    obj.source === 'staged' || obj.source === 'unstaged' || obj.source === 'commit' || obj.source === 'branch'
      ? obj.source
      : throwIpcError('INVALID_PARAMS', 'source must be staged, unstaged, commit, or branch');
  const commitOid = typeof obj.commitOid === 'string' && obj.commitOid ? obj.commitOid : null;
  const branchBaseRef =
    typeof obj.branchBaseRef === 'string' && obj.branchBaseRef.trim() ? obj.branchBaseRef.trim() : null;
  if (source === 'commit') {
    if (!commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for commit file diff');
    if (!isSafeGitObjectOid(commitOid)) throwIpcError('INVALID_PARAMS', 'commitOid must be a commit hash');
  }
  if (source === 'branch' && branchBaseRef && !isSafeBranchBaseRef(branchBaseRef)) {
    throwIpcError('INVALID_PARAMS', 'branchBaseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    request: {
      source,
      path: requireSafeGitPath(obj.path, 'path'),
      oldPath: readOptionalSafeGitPath(obj.oldPath, 'oldPath'),
      commitOid,
      branchBaseRef,
      ...readDiffOptions(obj),
    },
  };
}

export function parseOpenFilePayload(payload: unknown): { sessionId: string; path: string } {
  const obj = requireObject(payload);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    path: requireSafeGitPath(obj.path, 'path'),
  };
}

export function parsePreviewDiffPayload(value: unknown): FileDiff {
  const diff = requireObject(value, 'diff') as unknown as FileDiff;
  if (diff.source !== 'staged' && diff.source !== 'unstaged' && diff.source !== 'commit' && diff.source !== 'branch') {
    throwIpcError('INVALID_PARAMS', 'diff.source must be staged, unstaged, commit, or branch');
  }
  if (typeof diff.id !== 'string' || !diff.id) throwIpcError('INVALID_PARAMS', 'diff.id is required');
  const pathValue = requireSafeGitPath(diff.path, 'diff.path');
  const oldPath = readOptionalSafeGitPath(diff.oldPath, 'diff.oldPath');
  const rawIndex =
    diff.index && typeof diff.index === 'object' ? (diff.index as { oldOid?: unknown; newOid?: unknown }) : {};
  return {
    ...diff,
    path: pathValue,
    oldPath,
    index: {
      oldOid: normalizeGitDiffIndexOid(rawIndex.oldOid),
      newOid: normalizeGitDiffIndexOid(rawIndex.newOid),
    },
  };
}

export function parseImagePreviewPayload(payload: unknown): {
  sessionId: string;
  request: ReviewImagePreviewRequest;
} {
  const obj = requireObject(payload);
  const diff = parsePreviewDiffPayload(obj.diff);
  const commitOid = typeof obj.commitOid === 'string' && obj.commitOid ? obj.commitOid : null;
  const branchBaseRef =
    typeof obj.branchBaseRef === 'string' && obj.branchBaseRef.trim() ? obj.branchBaseRef.trim() : null;
  if (commitOid && !isSafeGitObjectOid(commitOid)) throwIpcError('INVALID_PARAMS', 'commitOid must be a commit hash');
  if (diff.source === 'commit' && !commitOid) {
    throwIpcError('INVALID_PARAMS', 'commitOid is required for commit image preview');
  }
  if (diff.source === 'branch') {
    if (!branchBaseRef) throwIpcError('INVALID_PARAMS', 'branchBaseRef is required for branch image preview');
    if (!isSafeBranchBaseRef(branchBaseRef)) throwIpcError('INVALID_PARAMS', 'branchBaseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    request: {
      diff,
      commitOid,
      branchBaseRef,
    },
  };
}

export function parseMarkdownPreviewPayload(payload: unknown): {
  sessionId: string;
  request: ReviewMarkdownPreviewRequest;
} {
  const obj = requireObject(payload);
  const diff = parsePreviewDiffPayload(obj.diff);
  const commitOid = typeof obj.commitOid === 'string' && obj.commitOid ? obj.commitOid : null;
  const branchBaseRef =
    typeof obj.branchBaseRef === 'string' && obj.branchBaseRef.trim() ? obj.branchBaseRef.trim() : null;
  if (commitOid && !isSafeGitObjectOid(commitOid)) throwIpcError('INVALID_PARAMS', 'commitOid must be a commit hash');
  if (diff.source === 'commit' && !commitOid) {
    throwIpcError('INVALID_PARAMS', 'commitOid is required for markdown preview');
  }
  if (diff.source === 'branch') {
    if (!branchBaseRef) throwIpcError('INVALID_PARAMS', 'branchBaseRef is required for markdown preview');
    if (!isSafeBranchBaseRef(branchBaseRef)) throwIpcError('INVALID_PARAMS', 'branchBaseRef is invalid');
  }
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    request: {
      diff,
      commitOid,
      branchBaseRef,
    },
  };
}
