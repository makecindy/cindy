import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from './index.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { resolveSessionGitDirLive } from '../../../desktop/src/main/git-context/sessionDirResolver.js';
import { readDiffs } from '../../../desktop/src/main/git-review/diffReader.js';
import { GitRunError, runGit, withGitExecutionBackend } from '../../../desktop/src/main/git-review/gitRunner.js';
import {
  assertNoSelectedRepoPath,
  INELIGIBLE_REVIEW_REPOS_RESULT,
  listReviewRepos,
  resolveValidatedReviewRepoRoot,
  type MultiRepoDeps,
  type RepoAuthorizationStatus,
} from '../../../desktop/src/main/git-review/multiRepoCore.js';
import {
  parseBranchDiffPayload,
  parseCommitDiffPayload,
  parseCommitsPayload,
  parseFileDiffPayload,
  parseImagePreviewPayload,
  parseMarkdownPreviewPayload,
  parseOpenFilePayload,
  parseReviewDataPayload,
  parseSessionId,
  parseSummaryPayload,
  readReviewBranchDiff,
  readReviewCommitDiff,
  readReviewCommits,
  readReviewData,
  readReviewFileDiff,
  readReviewImagePreview,
  readReviewMarkdownPreview,
  readReviewSummary,
  resolveReviewOpenTarget,
} from '../../../desktop/src/main/git-review/readCore.js';
import {
  resolveReviewScope,
  withSessionReviewWorkspace,
  type SessionReviewRow,
} from '../../../desktop/src/main/git-review/scopeResolverCore.js';
import {
  createSshPreviewReaderDeps,
  withSessionReviewExecution,
} from '../../../desktop/src/main/git-review/sshReviewBackendCore.js';
import { readStatus } from '../../../desktop/src/main/git-review/statusReader.js';
import { readSvnDiffs, readSvnStatus } from '../../../desktop/src/main/git-review/svnReader.js';
import type { GitReviewDeps } from '../../../desktop/src/main/git-review/types.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError, isIpcErrorCode } from '../../../desktop/src/shared/ipc-errors.js';
import { createReadOnlyGitBudget, READ_ONLY_GIT_TIMEOUT_MS } from '../../../desktop/src/main/worktree/readOnlyGit.js';
import type {
  ReviewBranchBaseCandidate,
  ReviewBranchDiffData,
  ReviewBranchDiffWarning,
  ReviewCappedDiffData,
  ReviewCommit,
  ReviewCommitDiffData,
  ReviewCommitListData,
  ReviewData,
  ReviewDirtySummary,
  ReviewFileDiffData,
  ReviewFileDiffRequest,
  ReviewImagePreviewData,
  ReviewImagePreviewSide,
  ReviewMarkdownPreviewData,
  ReviewActiveAutoRepo,
  ReviewRepoEntry,
  ReviewReposResult,
  ReviewScope,
  ReviewStatus,
  FileDiff,
} from '../../../desktop/src/shared/gitReviewWire.js';
import {
  assertNoForeignRepository,
  assertRepositoryInsideScope,
  authorizeGitDir,
  createGitReadAdmission,
  GIT_LOCATION_ARGS,
  type GitReadAdmission,
  type GitReadOwnerChecks,
} from '../agent/git-read-admission.js';
import { createReadOnlyReviewBackend, type ReadOnlyReviewBackend } from '../agent/git-review-backend.js';
import { createHostSshReviewDeps, type GitReviewSshPool } from '../agent/git-review-ssh.js';
import { detectHostWorktreeForRead } from '../agent/worktree-lifecycle.js';
import { readOwnerWorktreeScope, scopeAuthorizesDirectory } from '../agent/worktree-read-scope.js';
import type { GitWorktreeLifecycleReads } from './git-worktree.js';

export interface GitReviewReadDeps extends GitReadOwnerChecks {
  getWorktree(): Pick<GitWorktreeLifecycleReads, 'getForSession'>;
  getSshPool?(): GitReviewSshPool | null;
  bindReviewRoot?(dir: string): void;
  filterStatus?(status: ReviewStatus, ctx: HostIpcHandlerContext): Promise<ReviewStatus>;
  filterDiffs?(
    scope: ReviewScope,
    status: ReviewStatus,
    diffs: ReviewData['diffs'],
    ctx: HostIpcHandlerContext,
  ): Promise<ReviewData['diffs']>;
  canReadFileDiff?(scope: ReviewScope, request: ReviewFileDiffRequest, ctx: HostIpcHandlerContext): Promise<boolean>;
  filterFileDiff?(
    result: ReviewFileDiffData,
    request: ReviewFileDiffRequest,
    ctx: HostIpcHandlerContext,
  ): Promise<ReviewFileDiffData>;
}

type Fields = Readonly<Record<string, 'optional' | 'required'>>;
type Tables = Readonly<Record<string, Fields>>;

const at = (prefix: string, tables: Tables): Tables =>
  Object.fromEntries(Object.entries(tables).map(([key, fields]) => [prefix + key, fields]));

const SCOPE: Tables = {
  '': {
    vcs: 'optional', sessionId: 'required', workdir: 'required', worktreePath: 'required', workingDir: 'required',
    repoRoot: 'required', branch: 'required', headOid: 'required', isDetached: 'required', isUnborn: 'required',
    source: 'required', aheadBehind: 'required', disabledReason: 'required', disabledMessage: 'required',
    resolutionChain: 'required',
  } satisfies ResultFields<ReviewScope>,
  '.aheadBehind': { ahead: 'required', behind: 'required', upstream: 'required', stale: 'required' } satisfies ResultFields<ReviewScope['aheadBehind']>,
  '.resolutionChain[]': { source: 'required', path: 'required', ok: 'required', reason: 'optional' } satisfies ResultFields<ReviewScope['resolutionChain'][number]>,
};

const FILE_DIFF: Tables = {
  '': {
    id: 'required', source: 'required', path: 'required', oldPath: 'required', status: 'required', kind: 'required',
    size: 'required', additions: 'required', deletions: 'required', isBinary: 'required', isSubmodule: 'required',
    isTooLarge: 'required', mode: 'required', index: 'required', rawHeader: 'required', rawPatch: 'required',
    hunks: 'required', error: 'required',
  } satisfies ResultFields<FileDiff>,
  '.mode': { old: 'required', new: 'required' } satisfies ResultFields<FileDiff['mode']>,
  '.index': { oldOid: 'required', newOid: 'required' } satisfies ResultFields<FileDiff['index']>,
  '.hunks[]': {
    index: 'required', header: 'required', oldStart: 'required', oldLines: 'required', newStart: 'required',
    newLines: 'required', section: 'required', lines: 'required', selectableLines: 'required', raw: 'required',
  } satisfies ResultFields<FileDiff['hunks'][number]>,
  '.hunks[].lines[]': {
    index: 'required', type: 'required', content: 'required', raw: 'required', oldLineNumber: 'required',
    newLineNumber: 'required', originalLineNumber: 'required', selectable: 'required', noTrailingNewLine: 'required',
  } satisfies ResultFields<FileDiff['hunks'][number]['lines'][number]>,
};

const CAPPED: Tables = {
  '': { reason: 'required', stats: 'required', files: 'required' } satisfies ResultFields<ReviewCappedDiffData>,
  '.stats': { fileCount: 'required', totalChangedLines: 'required', totalChangedBytes: 'required' } satisfies ResultFields<ReviewCappedDiffData['stats']>,
  '.files[]': {
    id: 'required', source: 'required', path: 'required', oldPath: 'required', status: 'required',
    additions: 'required', deletions: 'required', changedLines: 'required', changedBytes: 'required',
    isBinary: 'required', isSubmodule: 'required',
  } satisfies ResultFields<ReviewCappedDiffData['files'][number]>,
};

const STATUS: Tables = {
  '': {
    scope: 'required', files: 'required', stagedCount: 'required', unstagedCount: 'required',
    untrackedCount: 'required', unmergedCount: 'required', inProgress: 'required',
    writeDisabledReasons: 'required', dirty: 'required',
  } satisfies ResultFields<ReviewStatus>,
  ...at('.scope', SCOPE),
  '.files[]': {
    path: 'required', oldPath: 'required', indexStatus: 'required', worktreeStatus: 'required',
    isUntracked: 'required', isUnmerged: 'required', isSubmodule: 'required', sources: 'required', rawXY: 'required',
  } satisfies ResultFields<ReviewStatus['files'][number]>,
  '.inProgress[]': { kind: 'required', marker: 'required', path: 'required' } satisfies ResultFields<ReviewStatus['inProgress'][number]>,
};

const SUMMARY: Fields = {
  sessionId: 'required', disabledReason: 'required', disabledMessage: 'required', totalFiles: 'required',
  stagedFiles: 'required', unstagedFiles: 'required', untrackedFiles: 'required', unmergedFiles: 'required',
  dirty: 'required',
} satisfies ResultFields<ReviewDirtySummary>;

const WARNING: Fields = {
  code: 'required', message: 'required', requestedBaseRef: 'optional', fileCount: 'optional', limit: 'optional',
} satisfies ResultFields<ReviewBranchDiffWarning>;

const IMAGE_SIDE: Fields = {
  present: 'required', oid: 'required', mime: 'required', size: 'required', dataUrl: 'optional',
  tooLarge: 'optional', error: 'optional',
} satisfies ResultFields<ReviewImagePreviewSide>;

const BRANCH_DIFF_FIELDS = {
  result: {
    scope: 'required', baseRef: 'required', baseOid: 'required', headOid: 'required', mergeBaseOid: 'required',
    candidates: 'required', diffs: 'required', capped: 'required', warning: 'required',
  } satisfies ResultFields<ReviewBranchDiffData>,
  ...at('result.scope', SCOPE),
  'result.candidates[]': {
    refName: 'required', shortName: 'required', kind: 'required', remote: 'required', oid: 'required',
    isLocalUpstream: 'optional', isStaleRisk: 'optional', isDefaultBranch: 'optional',
  } satisfies ResultFields<ReviewBranchBaseCandidate>,
  ...at('result.diffs[]', FILE_DIFF),
  ...at('result.capped', CAPPED),
  'result.warning': WARNING,
} as const;

const COMMIT_DIFF_FIELDS = {
  result: { scope: 'required', commitOid: 'required', diffs: 'required', capped: 'required' } satisfies ResultFields<ReviewCommitDiffData>,
  ...at('result.scope', SCOPE),
  ...at('result.diffs[]', FILE_DIFF),
  ...at('result.capped', CAPPED),
} as const;

const COMMITS_FIELDS = {
  result: {
    scope: 'required', baseRef: 'required', baseOid: 'required', headOid: 'required', commits: 'required',
    warning: 'required',
  } satisfies ResultFields<ReviewCommitListData>,
  ...at('result.scope', SCOPE),
  'result.commits[]': { oid: 'required', shortOid: 'required', title: 'required', authorTime: 'required' } satisfies ResultFields<ReviewCommit>,
  'result.warning': WARNING,
} as const;

const FILE_DIFF_RESULT_FIELDS = {
  result: { scope: 'required', diff: 'required' } satisfies ResultFields<ReviewFileDiffData>,
  ...at('result.scope', SCOPE),
  ...at('result.diff', FILE_DIFF),
} as const;

const GET_FIELDS = {
  result: { scope: 'required', status: 'required', diffs: 'required', summary: 'required' } satisfies ResultFields<ReviewData>,
  ...at('result.scope', SCOPE),
  ...at('result.status', STATUS),
  'result.diffs': { staged: 'required', unstaged: 'required', capped: 'optional' } satisfies ResultFields<ReviewData['diffs']>,
  ...at('result.diffs.staged[]', FILE_DIFF),
  ...at('result.diffs.unstaged[]', FILE_DIFF),
  'result.diffs.capped': { staged: 'required', unstaged: 'required' } satisfies ResultFields<NonNullable<ReviewData['diffs']['capped']>>,
  ...at('result.diffs.capped.staged', CAPPED),
  ...at('result.diffs.capped.unstaged', CAPPED),
  'result.summary': SUMMARY,
} as const;

const IMAGE_PREVIEW_FIELDS = {
  result: { diffId: 'required', old: 'required', new: 'required', maxBytes: 'required' } satisfies ResultFields<ReviewImagePreviewData>,
  'result.old': IMAGE_SIDE,
  'result.new': IMAGE_SIDE,
} as const;

const MARKDOWN_PREVIEW_FIELDS = {
  result: {
    diffId: 'required', content: 'required', size: 'required', baseDir: 'required', maxBytes: 'required',
    reason: 'required', error: 'required',
  } satisfies ResultFields<ReviewMarkdownPreviewData>,
} as const;

const OPEN_TARGET_FIELDS = {
  result: { targetReal: 'required' } satisfies ResultFields<{ targetReal: string }>,
} as const;

const SUMMARY_FIELDS = { result: SUMMARY } as const;

export const GIT_REVIEW_RESULT_FIELDS = {
  'git-review:branch-diff': BRANCH_DIFF_FIELDS,
  'git-review:branch-diff:v2': BRANCH_DIFF_FIELDS,
  'git-review:commit-diff': COMMIT_DIFF_FIELDS,
  'git-review:commit-diff:v2': COMMIT_DIFF_FIELDS,
  'git-review:commits': COMMITS_FIELDS,
  'git-review:commits:v2': COMMITS_FIELDS,
  'git-review:file-diff': FILE_DIFF_RESULT_FIELDS,
  'git-review:file-diff:v2': FILE_DIFF_RESULT_FIELDS,
  'git-review:get': GET_FIELDS,
  'git-review:get:v2': GET_FIELDS,
  'git-review:image-preview': IMAGE_PREVIEW_FIELDS,
  'git-review:image-preview:v2': IMAGE_PREVIEW_FIELDS,
  'git-review:markdown-preview': MARKDOWN_PREVIEW_FIELDS,
  'git-review:markdown-preview:v2': MARKDOWN_PREVIEW_FIELDS,
  'git-review:open-target': OPEN_TARGET_FIELDS,
  'git-review:open-target:v2': OPEN_TARGET_FIELDS,
  'git-review:repos': {
    result: {
      eligible: 'required',
      repos: 'required',
      defaultRepoPath: 'required',
      activeAutoRepo: 'required',
      truncated: 'required',
      truncatedReason: 'required',
    } satisfies ResultFields<ReviewReposResult>,
    'result.repos[]': {
      relativePath: 'required',
      branch: 'required',
      isDetached: 'required',
      changedFiles: 'required',
    } satisfies ResultFields<ReviewRepoEntry>,
    'result.activeAutoRepo': {
      name: 'required',
      branch: 'required',
      isDetached: 'required',
      changedFiles: 'required',
    } satisfies ResultFields<ReviewActiveAutoRepo>,
  },
  'git-review:summary': SUMMARY_FIELDS,
  'git-review:summary:v2': SUMMARY_FIELDS,
};

const FORWARDABLE_REVIEW_ERROR = /^\[(INVALID_PARAMS|PRECONDITION_FAILED|PERMISSION_DENIED|OWNER_CHANGED|STALE_DIFF|UNSUPPORTED_CAPABILITY|SSH_[A-Z_]+)\]/;

function rethrowReviewError(error: unknown, ctx: HostIpcHandlerContext): never {
  if (ctx.signal.aborted) throw error;
  const message = error instanceof Error ? error.message : String(error);
  const forwarded = FORWARDABLE_REVIEW_ERROR.exec(message);
  if (forwarded && isIpcError(error)) throw error;
  if (forwarded && isIpcErrorCode(forwarded[1])) throwIpcError(forwarded[1], message.slice(forwarded[0].length).trimStart());
  throwIpcError('INTERNAL', message);
}

async function readSessionRow(admission: GitReadAdmission, sessionId: string): Promise<SessionReviewRow | null> {
  const rows = await admission.client.client.drizzle
    .select({
      id: sessions.id,
      workingDir: sessions.workingDir,
      worktreePath: sessions.worktreePath,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  admission.assertCurrent();
  return rows[0] ?? null;
}

type GitReviewSources = 'local-only' | 'local-and-ssh';

export class LocalGitReviewRequiredError extends Error {
  readonly code = 'PRECONDITION_FAILED';
  constructor() { super('[PRECONDITION_FAILED] Review evidence requires a local source'); }
}

function createHostAuthorizeRepo(
  owned: Parameters<typeof assertRepositoryInsideScope>[0],
  ctx: HostIpcHandlerContext,
) {
  return async (repoRootReal: string, timeoutMs: number): Promise<RepoAuthorizationStatus> => {
    if (ctx.signal.aborted) return 'timed-out';
    try {
      await assertRepositoryInsideScope(owned, repoRootReal, async (dir) => {
        const { stdout } = await runGit(GIT_LOCATION_ARGS, {
          cwd: dir,
          readOnly: true,
          timeoutMs,
          signal: ctx.signal,
        });
        return stdout;
      });
      return 'authorized';
    } catch (error) {
      if (isIpcError(error) && error.code === 'PERMISSION_DENIED') return 'denied';
      if (ctx.signal.aborted) return 'timed-out';
      if (error instanceof GitRunError) {
        if (error.timeoutMs !== undefined || error.aborted === true) return 'timed-out';
        if (error.exitCode === 128) return 'denied';
      }
      return 'timed-out';
    }
  };
}

export function createGitReviewReadOperation(deps: GitReviewReadDeps, sources: GitReviewSources) {
  const admit = createGitReadAdmission(deps);

  async function resolveScope(
    row: SessionReviewRow | null,
    sessionId: string,
    supportedVcs: 'git' | 'git-and-svn',
    admission: GitReadAdmission,
    ctx: HostIpcHandlerContext,
    deadlineAtMs: number,
    extraRoots?: readonly string[],
  ): Promise<ReviewScope> {
    if (row?.remoteHostId) {
      return resolveReviewScope(sessionId, {
        getSessionRow: async () => row,
        getManagedWorktreePath: () => null,
        resolveSessionDir: () => throwIpcError('INTERNAL', 'SSH review scope has no local directory'),
        git: runGit,
      }, supportedVcs);
    }
    const managed = row ? await deps.getWorktree().getForSession(sessionId, admission.owner, admission.client) : null;
    admission.assertCurrent();
    if (managed?.path) deps.bindReviewRoot?.(managed.path);
    const baseOwned = await readOwnerWorktreeScope(admission.client, ctx.signal);
    const selectedRoots = extraRoots?.filter(root => path.isAbsolute(root)).map(root => path.resolve(root)) ?? [];
    const owned = selectedRoots.length
      ? { ...baseOwned, roots: [...new Set([...baseOwned.roots, ...selectedRoots])] }
      : baseOwned;
    admission.assertCurrent();
    const budget = createReadOnlyGitBudget({ signal: ctx.signal, deadlineAtMs });
    const scope = await resolveReviewScope(sessionId, {
      getSessionRow: async () => row,
      getManagedWorktreePath: () => managed?.path ?? null,
      resolveSessionDir: input => resolveSessionGitDirLive(input, {
        authorizeDir: async dir => (await scopeAuthorizesDirectory(owned, dir)) && !ctx.signal.aborted,
        authorizeGitDir: authorizeGitDir(owned),
        detect: dir => detectHostWorktreeForRead(dir, budget),
        signal: ctx.signal,
      }),
      git: runGit,
    }, supportedVcs);
    admission.assertCurrent();
    const locate = async (dir: string) => {
      const { stdout } = await runGit(GIT_LOCATION_ARGS, { cwd: dir });
      if (deps.bindReviewRoot) {
        for (const gitDir of stdout.trimEnd().split(/\r?\n/)) deps.bindReviewRoot(gitDir);
      }
      return stdout;
    };
    if (scope.disabledReason === 'non-git' && scope.vcs !== 'svn') {
      await assertNoForeignRepository(owned, [scope.workdir, scope.worktreePath, scope.workingDir],
        dir => locate(dir).catch(() => null));
    }
    if (scope.disabledReason || !scope.repoRoot) return scope;
    deps.bindReviewRoot?.(scope.repoRoot);
    if (scope.vcs === 'svn') {
      if (!(await scopeAuthorizesDirectory(owned, scope.repoRoot))) {
        throwIpcError('PERMISSION_DENIED', 'Repository is outside this account projects');
      }
    } else {
      await assertRepositoryInsideScope(owned, scope.repoRoot, locate);
    }
    admission.assertCurrent();
    return scope;
  }

  async function buildHostMultiRepoContext(
    row: SessionReviewRow | null,
    sessionId: string,
    admission: GitReadAdmission,
    ctx: HostIpcHandlerContext,
    deadlineAtMs: number,
    extraRoots?: readonly string[],
  ) {
    const managed = row ? await deps.getWorktree().getForSession(sessionId, admission.owner, admission.client) : null;
    admission.assertCurrent();
    if (managed?.path) deps.bindReviewRoot?.(managed.path);
    const baseOwned = await readOwnerWorktreeScope(admission.client, ctx.signal);
    const selectedRoots = extraRoots?.filter(root => path.isAbsolute(root)).map(root => path.resolve(root)) ?? [];
    const owned = selectedRoots.length
      ? { ...baseOwned, roots: [...new Set([...baseOwned.roots, ...selectedRoots])] }
      : baseOwned;
    admission.assertCurrent();
    const budget = createReadOnlyGitBudget({ signal: ctx.signal, deadlineAtMs });
    const locate = async (dir: string) => {
      const { stdout } = await runGit(GIT_LOCATION_ARGS, { cwd: dir });
      if (deps.bindReviewRoot) {
        for (const gitDir of stdout.trimEnd().split(/\r?\n/)) deps.bindReviewRoot(gitDir);
      }
      return stdout;
    };
    const multiRepoDeps: MultiRepoDeps = {
      getSessionRow: async (id) => (id === sessionId ? row : await readSessionRow(admission, id)),
      getManagedWorktreePath: () => managed?.path ?? null,
      resolveSessionDir: input => resolveSessionGitDirLive(input, {
        authorizeDir: async dir => (await scopeAuthorizesDirectory(owned, dir)) && !ctx.signal.aborted,
        authorizeGitDir: authorizeGitDir(owned),
        detect: dir => detectHostWorktreeForRead(dir, budget),
        signal: ctx.signal,
      }),
      git: runGit,
      isDeviceLink: () => Boolean(getDeviceLinkInvokeContext()),
      authorizeDir: async dir => (await scopeAuthorizesDirectory(owned, dir)) && !ctx.signal.aborted,
      authorizeRepo: createHostAuthorizeRepo(owned, ctx),
    };
    return { owned, locate, multiRepoDeps };
  }

  function review<P extends { sessionId: string; repoPath?: string }, T>(
    ctx: HostIpcHandlerContext,
    supportedVcs: 'git' | 'git-and-svn',
    parse: () => P,
    task: (input: P, deps: GitReviewDeps) => Promise<T>,
    remoteRefusal?: string,
    extraRoots?: readonly string[],
  ): Promise<T> {
    return admit(ctx, async (admission) => {
      const deadlineAtMs = performance.now() + READ_ONLY_GIT_TIMEOUT_MS;
      let backend: ReadOnlyReviewBackend | null = null;
      try {
        const input = parse();
        const row = await readSessionRow(admission, input.sessionId);
        const reviewDeps: GitReviewDeps = {
          resolveScope: async sessionId => resolveScope(
            sessionId === input.sessionId ? row : await readSessionRow(admission, sessionId),
            sessionId, supportedVcs, admission, ctx, deadlineAtMs,
            sessionId === input.sessionId ? extraRoots : undefined),
          readStatus: async scope => {
            const status = scope.vcs === 'svn' ? await readSvnStatus(scope) : await readStatus(scope);
            return deps.filterStatus ? deps.filterStatus(status, ctx) : status;
          },
          readDiffs: async (scope, status, options) => {
            const diffs = scope.vcs === 'svn'
              ? await readSvnDiffs(scope, status, options) : await readDiffs(scope, status, options);
            return deps.filterDiffs ? deps.filterDiffs(scope, status, diffs, ctx) : diffs;
          },
        };
        if (input.repoPath) {
          if (getDeviceLinkInvokeContext()) {
            throwIpcError('PRECONDITION_FAILED', 'Repository selection is unavailable for remote or shared task review');
          }
          if (row?.remoteHostId) {
            throwIpcError('PRECONDITION_FAILED', remoteRefusal ?? 'Repository selection is unavailable for SSH sessions');
          }
        }
        if (row?.remoteHostId && remoteRefusal) throwIpcError('PRECONDITION_FAILED', remoteRefusal);
        if (row?.remoteHostId) {
          if (sources === 'local-only') throw new LocalGitReviewRequiredError();
          const remote = createHostSshReviewDeps({
            pool: deps.getSshPool?.() ?? null, row, admission, signal: ctx.signal, deadlineAtMs,
          });
          return await withSessionReviewExecution(input.sessionId, async () => {
            const result = await task(input, reviewDeps);
            remote.assertLive();
            return result;
          }, remote.deps);
        }
        const local = createReadOnlyReviewBackend(admission, ctx.signal, deadlineAtMs);
        backend = local;
        return await withGitExecutionBackend(local, async () => {
          if (!input.repoPath) {
            return task(input, reviewDeps);
          }
          const { owned, locate, multiRepoDeps } = await buildHostMultiRepoContext(
            row, input.sessionId, admission, ctx, deadlineAtMs, extraRoots,
          );
          const repoRootReal = await resolveValidatedReviewRepoRoot(
            input.sessionId,
            input.repoPath,
            multiRepoDeps,
          );
          deps.bindReviewRoot?.(repoRootReal);
          await assertRepositoryInsideScope(owned, repoRootReal, locate);
          admission.assertCurrent();
          return withSessionReviewWorkspace(input.sessionId, repoRootReal, () => task(input, reviewDeps));
        });
      } catch (error) {
        rethrowReviewError(error, ctx);
      } finally {
        await backend?.dispose();
      }
    });
  }

  return review;
}

export function gitReviewIpcBindings(deps: GitReviewReadDeps, sources: GitReviewSources = 'local-and-ssh'): Record<string, HostIpcBinding> {
  const admit = createGitReadAdmission(deps);
  const review = createGitReviewReadOperation(deps, sources);
  const remotePreview = { createRemotePreviewDeps: createSshPreviewReaderDeps };
  const rejectV1RepoPath = (payload: unknown) =>
    assertNoSelectedRepoPath(payload, 'INVALID_PARAMS', 'repoPath requires v2 channel');

  const handleBranchDiff = (allowRepoPath: boolean): HostIpcBinding => (args, ctx) =>
    review(ctx, 'git', () => {
      if (!allowRepoPath) rejectV1RepoPath(args[0]);
      return parseBranchDiffPayload(args[0]);
    }, ({ sessionId, baseRef, options }, reviewDeps) => readReviewBranchDiff(sessionId, baseRef, options, reviewDeps));
  const handleCommitDiff = (allowRepoPath: boolean): HostIpcBinding => (args, ctx) =>
    review(ctx, 'git', () => {
      if (!allowRepoPath) rejectV1RepoPath(args[0]);
      return parseCommitDiffPayload(args[0]);
    }, ({ sessionId, oid, options }, reviewDeps) => readReviewCommitDiff(sessionId, oid, options, reviewDeps));
  const handleCommits = (allowRepoPath: boolean): HostIpcBinding => (args, ctx) =>
    review(ctx, 'git', () => {
      if (!allowRepoPath) rejectV1RepoPath(args[0]);
      return parseCommitsPayload(args[0]);
    }, ({ sessionId, baseRef }, reviewDeps) => readReviewCommits(sessionId, baseRef, reviewDeps));
  const handleFileDiff = (allowRepoPath: boolean): HostIpcBinding => (args, ctx) =>
    review(ctx, 'git-and-svn', () => {
      if (!allowRepoPath) rejectV1RepoPath(args[0]);
      return parseFileDiffPayload(args[0]);
    }, async ({ sessionId, request }, reviewDeps) => {
      if (!deps.canReadFileDiff && !deps.filterFileDiff) {
        return readReviewFileDiff(sessionId, request, reviewDeps);
      }
      const scope = await reviewDeps.resolveScope(sessionId);
      if (scope.disabledReason || !scope.repoRoot) return { scope, diff: null };
      if (deps.canReadFileDiff && !(await deps.canReadFileDiff(scope, request, ctx))) {
        return { scope, diff: null };
      }
      const result = await readReviewFileDiff(sessionId, request, {
        ...reviewDeps,
        resolveScope: async resolvedId => resolvedId === sessionId ? scope : reviewDeps.resolveScope(resolvedId),
      });
      return deps.filterFileDiff ? deps.filterFileDiff(result, request, ctx) : result;
    });
  const handleGet = (allowRepoPath: boolean): HostIpcBinding => (args, ctx) =>
    review(ctx, 'git-and-svn', () => {
      if (!allowRepoPath) rejectV1RepoPath(args[0]);
      return parseReviewDataPayload(args[0]);
    }, ({ sessionId, options }, reviewDeps) => readReviewData(sessionId, options, reviewDeps));
  const handleImagePreview = (allowRepoPath: boolean): HostIpcBinding => (args, ctx) =>
    review(ctx, 'git', () => {
      if (!allowRepoPath) rejectV1RepoPath(args[0]);
      return parseImagePreviewPayload(args[0]);
    }, ({ sessionId, request }, reviewDeps) => readReviewImagePreview(sessionId, request, { ...reviewDeps, ...remotePreview }));
  const handleMarkdownPreview = (allowRepoPath: boolean): HostIpcBinding => (args, ctx) =>
    review(ctx, 'git', () => {
      if (!allowRepoPath) rejectV1RepoPath(args[0]);
      return parseMarkdownPreviewPayload(args[0]);
    }, ({ sessionId, request }, reviewDeps) => readReviewMarkdownPreview(sessionId, request, { ...reviewDeps, ...remotePreview }));
  const handleOpenTarget = (allowRepoPath: boolean): HostIpcBinding => (args, ctx) =>
    review(ctx, 'git', () => {
      if (!allowRepoPath) rejectV1RepoPath(args[0]);
      return parseOpenFilePayload(args[0]);
    }, async ({ sessionId, path }, reviewDeps) => ({ targetReal: await resolveReviewOpenTarget(sessionId, path, reviewDeps) }),
      'Opening files is unavailable for SSH workspace review');
  const handleSummary = (allowRepoPath: boolean): HostIpcBinding => (args, ctx) =>
    review(ctx, 'git-and-svn', () => {
      if (!allowRepoPath) rejectV1RepoPath(args[0]);
      return parseSummaryPayload(args[0]);
    }, ({ sessionId }, reviewDeps) => readReviewSummary(sessionId, reviewDeps));

  return {
    'git-review:branch-diff': handleBranchDiff(false),
    'git-review:branch-diff:v2': handleBranchDiff(true),
    'git-review:commit-diff': handleCommitDiff(false),
    'git-review:commit-diff:v2': handleCommitDiff(true),
    'git-review:commits': handleCommits(false),
    'git-review:commits:v2': handleCommits(true),
    'git-review:file-diff': handleFileDiff(false),
    'git-review:file-diff:v2': handleFileDiff(true),
    'git-review:get': handleGet(false),
    'git-review:get:v2': handleGet(true),
    'git-review:image-preview': handleImagePreview(false),
    'git-review:image-preview:v2': handleImagePreview(true),
    'git-review:markdown-preview': handleMarkdownPreview(false),
    'git-review:markdown-preview:v2': handleMarkdownPreview(true),
    'git-review:open-target': handleOpenTarget(false),
    'git-review:open-target:v2': handleOpenTarget(true),
    'git-review:repos': (args, ctx) => admit(ctx, async (admission) => {
      const deadlineAtMs = performance.now() + READ_ONLY_GIT_TIMEOUT_MS;
      let backend: ReadOnlyReviewBackend | null = null;
      try {
        const sessionId = parseSessionId(args[0]);
        if (getDeviceLinkInvokeContext()) {
          return { ...INELIGIBLE_REVIEW_REPOS_RESULT, repos: [] };
        }
        const row = await readSessionRow(admission, sessionId);
        if (!row || row.remoteHostId) {
          return { ...INELIGIBLE_REVIEW_REPOS_RESULT, repos: [] };
        }
        const managed = await deps.getWorktree().getForSession(sessionId, admission.owner, admission.client);
        admission.assertCurrent();
        if (managed?.path) {
          return { ...INELIGIBLE_REVIEW_REPOS_RESULT, repos: [] };
        }
        const owned = await readOwnerWorktreeScope(admission.client, ctx.signal);
        admission.assertCurrent();
        const budget = createReadOnlyGitBudget({ signal: ctx.signal, deadlineAtMs });
        const local = createReadOnlyReviewBackend(admission, ctx.signal, deadlineAtMs);
        backend = local;
        return await withGitExecutionBackend(local, () =>
          listReviewRepos(sessionId, {
            getSessionRow: async id => (id === sessionId ? row : await readSessionRow(admission, id)),
            getManagedWorktreePath: () => managed?.path ?? null,
            resolveSessionDir: input => resolveSessionGitDirLive(input, {
              authorizeDir: async dir => (await scopeAuthorizesDirectory(owned, dir)) && !ctx.signal.aborted,
              authorizeGitDir: authorizeGitDir(owned),
              detect: dir => detectHostWorktreeForRead(dir, budget),
              signal: ctx.signal,
            }),
            git: runGit,
            isDeviceLink: () => Boolean(getDeviceLinkInvokeContext()),
            authorizeDir: async dir => (await scopeAuthorizesDirectory(owned, dir)) && !ctx.signal.aborted,
            authorizeRepo: createHostAuthorizeRepo(owned, ctx),
          }),
        );
      } catch (error) {
        rethrowReviewError(error, ctx);
      } finally {
        await backend?.dispose();
      }
    }),
    'git-review:summary': handleSummary(false),
    'git-review:summary:v2': handleSummary(true),
  };
}
