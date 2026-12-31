import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from './index.js';
import { resolveSessionGitDirLive } from '../../../desktop/src/main/git-context/sessionDirResolver.js';
import { readDiffs } from '../../../desktop/src/main/git-review/diffReader.js';
import { runGit, withGitExecutionBackend } from '../../../desktop/src/main/git-review/gitRunner.js';
import {
  assertNoSelectedRepoPath,
  INELIGIBLE_REVIEW_REPOS_RESULT,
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

export const GIT_REVIEW_RESULT_FIELDS = {
  'git-review:branch-diff': {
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
  },
  'git-review:commit-diff': {
    result: { scope: 'required', commitOid: 'required', diffs: 'required', capped: 'required' } satisfies ResultFields<ReviewCommitDiffData>,
    ...at('result.scope', SCOPE),
    ...at('result.diffs[]', FILE_DIFF),
    ...at('result.capped', CAPPED),
  },
  'git-review:commits': {
    result: {
      scope: 'required', baseRef: 'required', baseOid: 'required', headOid: 'required', commits: 'required',
      warning: 'required',
    } satisfies ResultFields<ReviewCommitListData>,
    ...at('result.scope', SCOPE),
    'result.commits[]': { oid: 'required', shortOid: 'required', title: 'required', authorTime: 'required' } satisfies ResultFields<ReviewCommit>,
    'result.warning': WARNING,
  },
  'git-review:file-diff': {
    result: { scope: 'required', diff: 'required' } satisfies ResultFields<ReviewFileDiffData>,
    ...at('result.scope', SCOPE),
    ...at('result.diff', FILE_DIFF),
  },
  'git-review:get': {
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
  },
  'git-review:image-preview': {
    result: { diffId: 'required', old: 'required', new: 'required', maxBytes: 'required' } satisfies ResultFields<ReviewImagePreviewData>,
    'result.old': IMAGE_SIDE,
    'result.new': IMAGE_SIDE,
  },
  'git-review:markdown-preview': {
    result: {
      diffId: 'required', content: 'required', size: 'required', baseDir: 'required', maxBytes: 'required',
      reason: 'required', error: 'required',
    } satisfies ResultFields<ReviewMarkdownPreviewData>,
  },
  'git-review:open-target': { result: { targetReal: 'required' } satisfies ResultFields<{ targetReal: string }> },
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
  'git-review:summary': { result: SUMMARY },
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

  function review<P extends { sessionId: string }, T>(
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
        assertNoSelectedRepoPath(input, 'UNSUPPORTED_CAPABILITY', 'Repository selection is not supported in Host mode');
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
        return await withGitExecutionBackend(local, () => task(input, reviewDeps));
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

  return {
    'git-review:branch-diff': (args, ctx) => review(ctx, 'git', () => parseBranchDiffPayload(args[0]),
      ({ sessionId, baseRef, options }, reviewDeps) => readReviewBranchDiff(sessionId, baseRef, options, reviewDeps)),
    'git-review:commit-diff': (args, ctx) => review(ctx, 'git', () => parseCommitDiffPayload(args[0]),
      ({ sessionId, oid, options }, reviewDeps) => readReviewCommitDiff(sessionId, oid, options, reviewDeps)),
    'git-review:commits': (args, ctx) => review(ctx, 'git', () => parseCommitsPayload(args[0]),
      ({ sessionId, baseRef }, reviewDeps) => readReviewCommits(sessionId, baseRef, reviewDeps)),
    'git-review:file-diff': (args, ctx) => review(ctx, 'git-and-svn', () => parseFileDiffPayload(args[0]),
      async ({ sessionId, request }, reviewDeps) => {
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
      }),
    'git-review:get': (args, ctx) => review(ctx, 'git-and-svn', () => parseReviewDataPayload(args[0]),
      ({ sessionId, options }, reviewDeps) => readReviewData(sessionId, options, reviewDeps)),
    'git-review:image-preview': (args, ctx) => review(ctx, 'git', () => parseImagePreviewPayload(args[0]),
      ({ sessionId, request }, reviewDeps) => readReviewImagePreview(sessionId, request, { ...reviewDeps, ...remotePreview })),
    'git-review:markdown-preview': (args, ctx) => review(ctx, 'git', () => parseMarkdownPreviewPayload(args[0]),
      ({ sessionId, request }, reviewDeps) => readReviewMarkdownPreview(sessionId, request, { ...reviewDeps, ...remotePreview })),
    'git-review:open-target': (args, ctx) => review(ctx, 'git', () => parseOpenFilePayload(args[0]),
      async ({ sessionId, path }, reviewDeps) => ({ targetReal: await resolveReviewOpenTarget(sessionId, path, reviewDeps) }),
      'Opening files is unavailable for SSH workspace review'),
    'git-review:repos': (args, ctx) => admit(ctx, async () => {
      try {
        parseSessionId(args[0]);
        return { ...INELIGIBLE_REVIEW_REPOS_RESULT, repos: [] };
      } catch (error) {
        rethrowReviewError(error, ctx);
      }
    }),
    'git-review:summary': (args, ctx) => review(ctx, 'git-and-svn', () => {
      assertNoSelectedRepoPath(args[0], 'UNSUPPORTED_CAPABILITY', 'Repository selection is not supported in Host mode');
      return { sessionId: parseSessionId(args[0]) };
    }, ({ sessionId }, reviewDeps) => readReviewSummary(sessionId, reviewDeps)),
  };
}
