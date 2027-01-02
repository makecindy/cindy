import { promises as fs } from 'node:fs';

import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { isSafeBranchBaseRef, readBranchDiff, readBranchFileDiff } from './branchReader.js';
import { listBranchCommits, readCommitDiff, readCommitFileDiff } from './commitReader.js';
import { readCappedFileDiff } from './diffReader.js';
import { RepoContainedPathError, resolveRepoContainedRealPath } from './fsPathGuard.js';
import { isSafeGitObjectOid, isSafeGitPath, normalizeGitDiffIndexOid } from './gitPath.js';
import { readImagePreview } from './imageReader.js';
import { readMarkdownPreview } from './markdownReader.js';
import { parseOptionalRepoPath } from './multiRepoPath.js';
import type { SshPreviewReaderDeps } from './sshReviewBackendCore.js';
import { readFileStatus } from './statusReader.js';
import { readSvnFileDiff } from './svnReader.js';
import type {
  DiffChangeKind,
  DiffFileKind,
  FileDiff,
  GitReviewDeps,
  ReviewCommitDiffData,
  ReviewCommitListData,
  ReviewBranchDiffData,
  ReviewData,
  ReviewDiffReadOptions,
  ReviewDirtySummary,
  ReviewFileDiffData,
  ReviewFileDiffRequest,
  ReviewFileDiscardSnapshot,
  ReviewFileTarget,
  ReviewImagePreviewData,
  ReviewImagePreviewRequest,
  ReviewMarkdownPreviewData,
  ReviewMarkdownPreviewRequest,
  ReviewScope,
  ReviewStatus,
} from './types.js';

export type ReviewScopeDeps = Pick<GitReviewDeps, 'resolveScope'>;

export interface ReviewPreviewDeps extends ReviewScopeDeps {
  createRemotePreviewDeps: (scope: ReviewScope) => SshPreviewReaderDeps;
}

export function buildDirtySummary(sessionId: string, scope: ReviewScope, status: ReviewStatus | null): ReviewDirtySummary {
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

export async function readReviewData(
  sessionId: string,
  options: ReviewDiffReadOptions,
  deps: GitReviewDeps,
): Promise<ReviewData> {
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
  deps: Pick<GitReviewDeps, 'resolveScope' | 'readStatus'>,
): Promise<ReviewDirtySummary> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) return buildDirtySummary(sessionId, scope, null);
  const status = await deps.readStatus(scope);
  return buildDirtySummary(sessionId, status.scope, status);
}

export async function readReviewCommits(
  sessionId: string,
  baseRef: string | null,
  deps: ReviewScopeDeps,
): Promise<ReviewCommitListData> {
  const scope = await deps.resolveScope(sessionId);
  return listBranchCommits(scope, baseRef);
}

export async function readReviewCommitDiff(
  sessionId: string,
  oid: string,
  options: ReviewDiffReadOptions,
  deps: ReviewScopeDeps,
): Promise<ReviewCommitDiffData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) return { scope, commitOid: oid, diffs: [], capped: null };
  const { commitOid, diffs, capped } = await readCommitDiff(scope, oid, options);
  return { scope, commitOid, diffs, capped };
}

export async function readReviewBranchDiff(
  sessionId: string,
  baseRef: string | null,
  options: ReviewDiffReadOptions,
  deps: ReviewScopeDeps,
): Promise<ReviewBranchDiffData> {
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
  deps: Pick<GitReviewDeps, 'resolveScope' | 'readStatus'>,
): Promise<ReviewFileDiffData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) return { scope, diff: null };
  if (scope.vcs === 'svn') {
    if (request.source !== 'unstaged') return { scope, diff: null };
    const status = await deps.readStatus(scope);
    const file = status.files.find(item => item.path === request.path);
    return { scope, diff: file ? await readSvnFileDiff(scope, file, request) : null };
  }
  if (request.source === 'staged' || request.source === 'unstaged') {
    const target = {
      path: request.path,
      oldPath: request.oldPath ?? null,
    };
    const status = await readFileStatus(scope, target);
    const diff = await readCappedFileDiff(status.scope, status, request.source, target, request);
    return { scope: status.scope, diff };
  }
  if (request.source === 'commit') {
    if (!request.commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for commit file diff');
    const { diff } = await readCommitFileDiff(scope, request.commitOid, {
      path: request.path,
      oldPath: request.oldPath ?? null,
    }, request);
    return { scope, diff };
  }
  if (request.source === 'branch') {
    const diff = await readBranchFileDiff(scope, request.branchBaseRef ?? null, {
      path: request.path,
      oldPath: request.oldPath ?? null,
    }, request);
    return { scope, diff };
  }
  throwIpcError('INVALID_PARAMS', 'source must be staged, unstaged, commit, or branch');
}

export async function resolveReviewOpenTarget(
  sessionId: string,
  gitPath: string,
  deps: ReviewScopeDeps,
): Promise<string> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', 'No git repository is available for this session');
  }
  if (scope.source === 'remote') {
    throwIpcError('PRECONDITION_FAILED', 'Opening files is unavailable for SSH workspace review');
  }
  let targetReal: string;
  try {
    targetReal = (await resolveRepoContainedRealPath(scope.repoRoot, gitPath)).targetReal;
  } catch (err) {
    if (err instanceof RepoContainedPathError) throwIpcError('PRECONDITION_FAILED', err.message);
    throw err;
  }
  const stat = await fs.stat(targetReal);
  if (!stat.isFile()) {
    throwIpcError('PRECONDITION_FAILED', 'Path is not a file');
  }
  return targetReal;
}

export async function readReviewImagePreview(
  sessionId: string,
  request: ReviewImagePreviewRequest,
  deps: ReviewPreviewDeps,
): Promise<ReviewImagePreviewData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
  }
  return readImagePreview(scope, request, scope.source === 'remote' ? deps.createRemotePreviewDeps(scope) : {});
}

export async function readReviewMarkdownPreview(
  sessionId: string,
  request: ReviewMarkdownPreviewRequest,
  deps: ReviewPreviewDeps,
): Promise<ReviewMarkdownPreviewData> {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || !scope.repoRoot) {
    throwIpcError('PRECONDITION_FAILED', scope.disabledMessage ?? 'git review is unavailable');
  }
  const preview = await readMarkdownPreview(
    scope,
    request,
    scope.source === 'remote' ? deps.createRemotePreviewDeps(scope) : {},
  );
  return scope.source === 'remote' ? { ...preview, baseDir: null } : preview;
}

export function parseSessionId(payload: unknown): string {
  const obj = requireObject(payload);
  return requireString(obj.sessionId, 'sessionId');
}

export function parseSummaryPayload(payload: unknown): { sessionId: string; repoPath?: string } {
  const obj = requireObject(payload);
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

export function parseLocalMergePayload(
  payload: unknown,
  requireLease: boolean,
): { sessionId: string; target: string; lease?: string; repoPath?: string } {
  const obj = requireObject(payload);
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    target: requireString(obj.target, 'target'),
    ...(requireLease ? { lease: requireString(obj.lease, 'lease') } : {}),
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

function readOptionalBoolean(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throwIpcError('INVALID_PARAMS', `${key} must be a boolean`);
  return value;
}

function readDiffOptions(obj: Record<string, unknown>): ReviewDiffReadOptions {
  return { ignoreWhitespace: readOptionalBoolean(obj, 'ignoreWhitespace') === true };
}

export function parseReviewDataPayload(payload: unknown): { sessionId: string; options: ReviewDiffReadOptions; repoPath?: string } {
  const obj = requireObject(payload);
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    options: readDiffOptions(obj),
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

export function parseCommitDiffPayload(payload: unknown): { sessionId: string; oid: string; options: ReviewDiffReadOptions; repoPath?: string } {
  const obj = requireObject(payload);
  const oid = requireString(obj.oid, 'oid');
  if (!isSafeGitObjectOid(oid)) throwIpcError('INVALID_PARAMS', 'oid must be a commit hash');
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    oid,
    options: readDiffOptions(obj),
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

export function parseCommitsPayload(payload: unknown): { sessionId: string; baseRef: string | null; repoPath?: string } {
  const obj = requireObject(payload);
  const rawBaseRef = typeof obj.baseRef === 'string' && obj.baseRef.trim() ? obj.baseRef.trim() : null;
  if (rawBaseRef && !isSafeBranchBaseRef(rawBaseRef)) {
    throwIpcError('INVALID_PARAMS', 'baseRef is invalid');
  }
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    baseRef: rawBaseRef,
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

export function parseBranchDiffPayload(payload: unknown): { sessionId: string; baseRef: string | null; options: ReviewDiffReadOptions; repoPath?: string } {
  const obj = requireObject(payload);
  const rawBaseRef = typeof obj.baseRef === 'string' && obj.baseRef.trim() ? obj.baseRef.trim() : null;
  if (rawBaseRef && !isSafeBranchBaseRef(rawBaseRef)) {
    throwIpcError('INVALID_PARAMS', 'baseRef is invalid');
  }
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    baseRef: rawBaseRef,
    options: readDiffOptions(obj),
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

export function parseFileDiffPayload(payload: unknown): { sessionId: string; request: ReviewFileDiffRequest; repoPath?: string } {
  const obj = requireObject(payload);
  const source = obj.source === 'staged' || obj.source === 'unstaged' || obj.source === 'commit' || obj.source === 'branch'
    ? obj.source
    : throwIpcError('INVALID_PARAMS', 'source must be staged, unstaged, commit, or branch');
  const commitOid = typeof obj.commitOid === 'string' && obj.commitOid ? obj.commitOid : null;
  const branchBaseRef = typeof obj.branchBaseRef === 'string' && obj.branchBaseRef.trim() ? obj.branchBaseRef.trim() : null;
  if (source === 'commit') {
    if (!commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for commit file diff');
    if (!isSafeGitObjectOid(commitOid)) throwIpcError('INVALID_PARAMS', 'commitOid must be a commit hash');
  }
  if (source === 'branch' && branchBaseRef && !isSafeBranchBaseRef(branchBaseRef)) {
    throwIpcError('INVALID_PARAMS', 'branchBaseRef is invalid');
  }
  const repoPath = parseOptionalRepoPath(obj);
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
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

export function parseOpenFilePayload(payload: unknown): { sessionId: string; path: string; repoPath?: string } {
  const obj = requireObject(payload);
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    path: requireSafeGitPath(obj.path, 'path'),
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

function parsePreviewDiffPayload(value: unknown): FileDiff {
  const diff = requireObject(value, 'diff') as unknown as FileDiff;
  if (diff.source !== 'staged' && diff.source !== 'unstaged' && diff.source !== 'commit' && diff.source !== 'branch') {
    throwIpcError('INVALID_PARAMS', 'diff.source must be staged, unstaged, commit, or branch');
  }
  if (typeof diff.id !== 'string' || !diff.id) throwIpcError('INVALID_PARAMS', 'diff.id is required');
  const pathValue = requireSafeGitPath(diff.path, 'diff.path');
  const oldPath = readOptionalSafeGitPath(diff.oldPath, 'diff.oldPath');
  const rawIndex = diff.index && typeof diff.index === 'object'
    ? diff.index as { oldOid?: unknown; newOid?: unknown }
    : {};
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

function parseWritableDiffPayload(value: unknown): FileDiff {
  const diff = parsePreviewDiffPayload(value);
  if (diff.source !== 'staged' && diff.source !== 'unstaged') {
    throwIpcError('INVALID_PARAMS', 'diff.source must be staged or unstaged');
  }
  return diff;
}

export function parseImagePreviewPayload(payload: unknown): { sessionId: string; request: ReviewImagePreviewRequest; repoPath?: string } {
  const obj = requireObject(payload);
  const diff = parsePreviewDiffPayload(obj.diff);
  const commitOid = typeof obj.commitOid === 'string' && obj.commitOid ? obj.commitOid : null;
  const branchBaseRef = typeof obj.branchBaseRef === 'string' && obj.branchBaseRef.trim() ? obj.branchBaseRef.trim() : null;
  if (commitOid && !isSafeGitObjectOid(commitOid)) throwIpcError('INVALID_PARAMS', 'commitOid must be a commit hash');
  if (diff.source === 'commit' && !commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for commit image preview');
  if (diff.source === 'branch') {
    if (!branchBaseRef) throwIpcError('INVALID_PARAMS', 'branchBaseRef is required for branch image preview');
    if (!isSafeBranchBaseRef(branchBaseRef)) throwIpcError('INVALID_PARAMS', 'branchBaseRef is invalid');
  }
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    request: {
      diff,
      commitOid,
      branchBaseRef,
    },
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

export function parseMarkdownPreviewPayload(payload: unknown): { sessionId: string; request: ReviewMarkdownPreviewRequest; repoPath?: string } {
  const obj = requireObject(payload);
  const diff = parsePreviewDiffPayload(obj.diff);
  const commitOid = typeof obj.commitOid === 'string' && obj.commitOid ? obj.commitOid : null;
  const branchBaseRef = typeof obj.branchBaseRef === 'string' && obj.branchBaseRef.trim() ? obj.branchBaseRef.trim() : null;
  if (commitOid && !isSafeGitObjectOid(commitOid)) throwIpcError('INVALID_PARAMS', 'commitOid must be a commit hash');
  if (diff.source === 'commit' && !commitOid) throwIpcError('INVALID_PARAMS', 'commitOid is required for markdown preview');
  if (diff.source === 'branch') {
    if (!branchBaseRef) throwIpcError('INVALID_PARAMS', 'branchBaseRef is required for markdown preview');
    if (!isSafeBranchBaseRef(branchBaseRef)) throwIpcError('INVALID_PARAMS', 'branchBaseRef is invalid');
  }
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    request: {
      diff,
      commitOid,
      branchBaseRef,
    },
    ...(repoPath !== null ? { repoPath } : {}),
  };
}

function requireSafeGitPath(value: unknown, name: string): string {
  const gitPath = requireString(value, name);
  if (!isSafeGitPath(gitPath)) throwIpcError('INVALID_PARAMS', `${name} is invalid`);
  return gitPath;
}

function readOptionalSafeGitPath(value: unknown, name: string): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', `${name} must be a string`);
  if (!isSafeGitPath(value)) throwIpcError('INVALID_PARAMS', `${name} is invalid`);
  return value;
}

const DIFF_CHANGE_KINDS = new Set<DiffChangeKind>([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'typechange',
  'untracked',
  'unknown',
]);

const DIFF_FILE_KINDS = new Set<DiffFileKind>([
  'text',
  'binary',
  'large-text',
  'too-large',
  'submodule',
  'unrenderable',
]);

function readOptionalNullableOid(value: unknown, name: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throwIpcError('INVALID_PARAMS', `${name} must be a string or null`);
  const normalized = normalizeGitDiffIndexOid(value);
  if (!normalized) throwIpcError('INVALID_PARAMS', `${name} is invalid`);
  return normalized;
}

function readOptionalNullableSha256(value: unknown, name: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) {
    throwIpcError('INVALID_PARAMS', `${name} must be a 64-character hex digest or null`);
  }
  return value.toLowerCase();
}

function readOptionalNullableMode(value: unknown, name: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 16 || !/^[0-7]{6}$/.test(value)) {
    throwIpcError('INVALID_PARAMS', `${name} must be a 6-digit octal mode or null`);
  }
  return value;
}

function parseDiscardSnapshot(value: unknown): ReviewFileDiscardSnapshot {
  const obj = requireObject(value, 'target.expected');
  if (typeof obj.status !== 'string' || !DIFF_CHANGE_KINDS.has(obj.status as DiffChangeKind)) {
    throwIpcError('INVALID_PARAMS', 'target.expected.status is invalid');
  }
  if (typeof obj.kind !== 'string' || !DIFF_FILE_KINDS.has(obj.kind as DiffFileKind)) {
    throwIpcError('INVALID_PARAMS', 'target.expected.kind is invalid');
  }
  let size: number | null;
  if (obj.size === null) {
    size = null;
  } else if (typeof obj.size === 'number' && Number.isFinite(obj.size) && Number.isInteger(obj.size) && obj.size >= 0) {
    size = obj.size;
  } else {
    throwIpcError('INVALID_PARAMS', 'target.expected.size must be a non-negative integer or null');
  }
  const snapshot: ReviewFileDiscardSnapshot = {
    status: obj.status as DiffChangeKind,
    kind: obj.kind as DiffFileKind,
    size,
    oldOid: readOptionalNullableOid(obj.oldOid, 'target.expected.oldOid'),
    newOid: readOptionalNullableOid(obj.newOid, 'target.expected.newOid'),
  };
  const rawPatchSha256 = readOptionalNullableSha256(obj.rawPatchSha256, 'target.expected.rawPatchSha256');
  if (rawPatchSha256 !== undefined) snapshot.rawPatchSha256 = rawPatchSha256;
  const modeOld = readOptionalNullableMode(obj.modeOld, 'target.expected.modeOld');
  if (modeOld !== undefined) snapshot.modeOld = modeOld;
  const modeNew = readOptionalNullableMode(obj.modeNew, 'target.expected.modeNew');
  if (modeNew !== undefined) snapshot.modeNew = modeNew;
  return snapshot;
}

export function parseTarget(value: unknown): ReviewFileTarget {
  const obj = requireObject(value, 'target');
  const source = obj.source === 'staged' || obj.source === 'unstaged'
    ? obj.source
    : throwIpcError('INVALID_PARAMS', 'target.source must be staged or unstaged');
  const parsed: ReviewFileTarget = {
    path: requireSafeGitPath(obj.path, 'target.path'),
    oldPath: readOptionalSafeGitPath(obj.oldPath, 'target.oldPath'),
    source,
  };
  if (obj.expected !== undefined) {
    parsed.expected = parseDiscardSnapshot(obj.expected);
  }
  return parsed;
}

export function parseHunkPayload(payload: unknown): { sessionId: string; diff: FileDiff; hunkIndex: number; options: ReviewDiffReadOptions; repoPath?: string } {
  const obj = requireObject(payload);
  const diff = parseWritableDiffPayload(obj.diff);
  if (typeof obj.hunkIndex !== 'number' || !Number.isInteger(obj.hunkIndex) || obj.hunkIndex < 0) {
    throwIpcError('INVALID_PARAMS', 'hunkIndex must be a non-negative integer');
  }
  const repoPath = parseOptionalRepoPath(obj);
  return {
    sessionId: requireString(obj.sessionId, 'sessionId'),
    diff,
    hunkIndex: obj.hunkIndex,
    options: readDiffOptions(obj),
    ...(repoPath !== null ? { repoPath } : {}),
  };
}
