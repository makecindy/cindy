import { createReviewWriteCommands, parseCommitPayload, parsePushPayload, parseTargets, rethrowReviewIpcError } from './reviewWriteCommandsCore.js';
import { ipcMain, shell, type IpcMainInvokeEvent } from 'electron';

import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { localMerge } from './localMerge.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readDiffs } from './diffReader.js';
import { listReviewRepos, withValidatedReviewRepo } from './multiRepoCore.js';
import {
  parseBranchDiffPayload,
  parseCommitDiffPayload,
  parseCommitsPayload,
  parseFileDiffPayload,
  parseHunkPayload,
  parseImagePreviewPayload,
  parseLocalMergePayload,
  parseMarkdownPreviewPayload,
  parseOpenFilePayload,
  parseReviewDataPayload,
  parseSessionId,
  parseSummaryPayload,
  readReviewBranchDiff as readReviewBranchDiffWith,
  readReviewCommitDiff as readReviewCommitDiffWith,
  readReviewCommits as readReviewCommitsWith,
  readReviewData as readReviewDataWith,
  readReviewFileDiff as readReviewFileDiffWith,
  readReviewImagePreview as readReviewImagePreviewWith,
  readReviewMarkdownPreview as readReviewMarkdownPreviewWith,
  readReviewSummary as readReviewSummaryWith,
  resolveReviewOpenTarget,
} from './readCore.js';
import { defaultScopeResolverDeps, resolveReviewScope } from './scopeResolver.js';
import { createSshPreviewReaderDeps, withSessionReviewExecution } from './sshReviewBackend.js';
import { readSvnStatus, readSvnDiffs } from './svnReader.js';
import { readStatus } from './statusReader.js';
import type {
  GitReviewDeps,
  ReviewCommitDiffData,
  ReviewCommitListData,
  ReviewBranchDiffData,
  ReviewData,
  ReviewDiffReadOptions,
  ReviewDirtySummary,
  ReviewFileDiffData,
  ReviewFileDiffRequest,
  ReviewImagePreviewData,
  ReviewImagePreviewRequest,
  ReviewMarkdownPreviewData,
  ReviewMarkdownPreviewRequest,
} from './types.js';

export {
  buildDirtySummary,
  parseBranchDiffPayload,
  parseCommitDiffPayload,
  parseCommitsPayload,
  parseFileDiffPayload,
  parseHunkPayload,
  parseImagePreviewPayload,
  parseMarkdownPreviewPayload,
  parseOpenFilePayload,
  parseReviewDataPayload,
  parseSessionId,
  parseTarget,
} from './readCore.js';

export const GIT_REVIEW_INVOKE = {
  REPOS: 'git-review:repos',
  GET: 'git-review:get',
  SUMMARY: 'git-review:summary',
  COMMITS: 'git-review:commits',
  COMMIT_DIFF: 'git-review:commit-diff',
  BRANCH_DIFF: 'git-review:branch-diff',
  FILE_DIFF: 'git-review:file-diff',
  IMAGE_PREVIEW: 'git-review:image-preview',
  MARKDOWN_PREVIEW: 'git-review:markdown-preview',
  OPEN_FILE: 'git-review:open-file',
  STAGE_FILE: 'git-review:stage-file',
  UNSTAGE_FILE: 'git-review:unstage-file',
  DISCARD_FILE: 'git-review:discard-file',
  STAGE_HUNK: 'git-review:stage-hunk',
  UNSTAGE_HUNK: 'git-review:unstage-hunk',
  DISCARD_HUNK: 'git-review:discard-hunk',
  STAGE_ALL: 'git-review:stage-all',
  UNSTAGE_ALL: 'git-review:unstage-all',
  DISCARD_ALL: 'git-review:discard-all',
  COMMIT: 'git-review:commit',
  PUSH: 'git-review:push',
  PREVIEW_LOCAL_MERGE: 'git-review:preview-local-merge',
  LOCAL_MERGE: 'git-review:local-merge',
} as const;

const defaultGitReviewDeps: GitReviewDeps = {
  resolveScope: resolveReviewScope,
  readStatus,
  readDiffs,
};

export const panelReadDeps: GitReviewDeps = {
  resolveScope: id => resolveReviewScope(id, undefined, 'git-and-svn'),
  readStatus: scope => scope.vcs === 'svn' ? readSvnStatus(scope) : readStatus(scope),
  readDiffs: (scope, status, options) => scope.vcs === 'svn'
    ? readSvnDiffs(scope, status, options) : readDiffs(scope, status, options),
};

type GitReviewIpcOptions = Pick<GitReviewDeps, 'isSessionRunning'> & {
  hostClientMode?: boolean;
  hostOpenFile?: (event: IpcMainInvokeEvent, payload: unknown) => Promise<void>;
  openFilePath?: (filePath: string) => Promise<string>;
};

export const GIT_REVIEW_HOST_CLIENT_UNSUPPORTED = [
  GIT_REVIEW_INVOKE.STAGE_FILE,
  GIT_REVIEW_INVOKE.UNSTAGE_FILE,
  GIT_REVIEW_INVOKE.DISCARD_FILE,
  GIT_REVIEW_INVOKE.STAGE_HUNK,
  GIT_REVIEW_INVOKE.UNSTAGE_HUNK,
  GIT_REVIEW_INVOKE.DISCARD_HUNK,
  GIT_REVIEW_INVOKE.STAGE_ALL,
  GIT_REVIEW_INVOKE.UNSTAGE_ALL,
  GIT_REVIEW_INVOKE.DISCARD_ALL,
  GIT_REVIEW_INVOKE.COMMIT,
  GIT_REVIEW_INVOKE.PUSH,
  GIT_REVIEW_INVOKE.PREVIEW_LOCAL_MERGE,
  GIT_REVIEW_INVOKE.LOCAL_MERGE,
] as const;

function isGitReviewDeps(value: unknown): value is GitReviewDeps {
  return Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as GitReviewDeps).resolveScope === 'function' &&
    typeof (value as GitReviewDeps).readStatus === 'function' &&
    typeof (value as GitReviewDeps).readDiffs === 'function';
}

function isResolveScopeDeps(value: unknown): value is Pick<GitReviewDeps, 'resolveScope'> {
  return Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as Pick<GitReviewDeps, 'resolveScope'>).resolveScope === 'function';
}

export async function readReviewData(
  sessionId: string,
  optionsOrDeps: ReviewDiffReadOptions | GitReviewDeps = {},
  maybeDeps?: GitReviewDeps,
): Promise<ReviewData> {
  const deps = isGitReviewDeps(optionsOrDeps) ? optionsOrDeps : maybeDeps ?? defaultGitReviewDeps;
  const options = isGitReviewDeps(optionsOrDeps) ? {} : optionsOrDeps;
  return readReviewDataWith(sessionId, options, deps);
}

export async function readReviewSummary(sessionId: string, deps: Pick<GitReviewDeps, 'resolveScope' | 'readStatus'> = panelReadDeps): Promise<ReviewDirtySummary> {
  return readReviewSummaryWith(sessionId, deps);
}

export async function readReviewCommits(sessionId: string, baseRef: string | null, deps: Pick<GitReviewDeps, 'resolveScope'> = {
  resolveScope: resolveReviewScope,
}): Promise<ReviewCommitListData> {
  return readReviewCommitsWith(sessionId, baseRef, deps);
}

export async function readReviewCommitDiff(
  sessionId: string,
  oid: string,
  optionsOrDeps: ReviewDiffReadOptions | Pick<GitReviewDeps, 'resolveScope'> = {},
  maybeDeps?: Pick<GitReviewDeps, 'resolveScope'>,
): Promise<ReviewCommitDiffData> {
  const deps = isResolveScopeDeps(optionsOrDeps) ? optionsOrDeps : maybeDeps ?? { resolveScope: resolveReviewScope };
  const options = isResolveScopeDeps(optionsOrDeps) ? {} : optionsOrDeps;
  return readReviewCommitDiffWith(sessionId, oid, options, deps);
}

export async function readReviewBranchDiff(
  sessionId: string,
  baseRef: string | null,
  optionsOrDeps: ReviewDiffReadOptions | Pick<GitReviewDeps, 'resolveScope'> = {},
  maybeDeps?: Pick<GitReviewDeps, 'resolveScope'>,
): Promise<ReviewBranchDiffData> {
  const deps = isResolveScopeDeps(optionsOrDeps) ? optionsOrDeps : maybeDeps ?? { resolveScope: resolveReviewScope };
  const options = isResolveScopeDeps(optionsOrDeps) ? {} : optionsOrDeps;
  return readReviewBranchDiffWith(sessionId, baseRef, options, deps);
}

export async function readReviewFileDiff(
  sessionId: string,
  request: ReviewFileDiffRequest,
  deps: GitReviewDeps = panelReadDeps,
): Promise<ReviewFileDiffData> {
  return readReviewFileDiffWith(sessionId, request, deps);
}

export async function openReviewFile(
  sessionId: string,
  gitPath: string,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
  openPath: (filePath: string) => Promise<string> = shell.openPath,
): Promise<void> {
  const targetReal = await resolveReviewOpenTarget(sessionId, gitPath, deps);
  const errMsg = await openPath(targetReal);
  if (errMsg) throwIpcError('INTERNAL', errMsg);
}

export async function readReviewImagePreview(
  sessionId: string,
  request: ReviewImagePreviewRequest,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
): Promise<ReviewImagePreviewData> {
  return readReviewImagePreviewWith(sessionId, request, {
    resolveScope: deps.resolveScope,
    createRemotePreviewDeps: createSshPreviewReaderDeps,
  });
}

export async function readReviewMarkdownPreview(
  sessionId: string,
  request: ReviewMarkdownPreviewRequest,
  deps: Pick<GitReviewDeps, 'resolveScope'> = { resolveScope: resolveReviewScope },
): Promise<ReviewMarkdownPreviewData> {
  return readReviewMarkdownPreviewWith(sessionId, request, {
    resolveScope: deps.resolveScope,
    createRemotePreviewDeps: createSshPreviewReaderDeps,
  });
}

export const { runReviewFileStageOperation, runReviewHunkStageOperation, runReviewCommit, runReviewPush } =
  createReviewWriteCommands(defaultGitReviewDeps);

export function registerGitReviewIpc(options: GitReviewIpcOptions = {}): void {
  const writeDeps: GitReviewDeps = {
    ...defaultGitReviewDeps,
    isSessionRunning: options.isSessionRunning,
  };
  const multiRepoDeps = () => ({
    ...defaultScopeResolverDeps(),
    isDeviceLink: isDeviceLinkInvoke,
  });
  const runForRepo = <T>(sessionId: string, repoPath: string | undefined, task: () => Promise<T>) =>
    withValidatedReviewRepo(sessionId, repoPath, multiRepoDeps(), () =>
      withSessionReviewExecution(sessionId, task),
    );

  ipcMain.handle(GIT_REVIEW_INVOKE.REPOS, async (_event, payload: unknown) => {
    try {
      const sessionId = parseSessionId(payload);
      return await listReviewRepos(sessionId, multiRepoDeps());
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.GET, async (_event, payload: unknown) => {
    try {
      const { sessionId, options, repoPath } = parseReviewDataPayload(payload);
      return await runForRepo(sessionId, repoPath, () => readReviewData(sessionId, options, panelReadDeps));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.SUMMARY, async (_event, payload: unknown) => {
    try {
      const { sessionId, repoPath } = parseSummaryPayload(payload);
      return await runForRepo(sessionId, repoPath, () => readReviewSummary(sessionId));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.COMMITS, async (_event, payload: unknown) => {
    try {
      const { sessionId, baseRef, repoPath } = parseCommitsPayload(payload);
      return await runForRepo(sessionId, repoPath, () => readReviewCommits(sessionId, baseRef));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.COMMIT_DIFF, async (_event, payload: unknown) => {
    try {
      const { sessionId, oid, options, repoPath } = parseCommitDiffPayload(payload);
      return await runForRepo(sessionId, repoPath, () => readReviewCommitDiff(sessionId, oid, options));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.BRANCH_DIFF, async (_event, payload: unknown) => {
    try {
      const { sessionId, baseRef, options, repoPath } = parseBranchDiffPayload(payload);
      return await runForRepo(sessionId, repoPath, () => readReviewBranchDiff(sessionId, baseRef, options));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.FILE_DIFF, async (_event, payload: unknown) => {
    try {
      const { sessionId, request, repoPath } = parseFileDiffPayload(payload);
      return await runForRepo(sessionId, repoPath, () => readReviewFileDiff(sessionId, request));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.IMAGE_PREVIEW, async (_event, payload: unknown) => {
    try {
      const { sessionId, request, repoPath } = parseImagePreviewPayload(payload);
      return await runForRepo(sessionId, repoPath, () => readReviewImagePreview(sessionId, request));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.MARKDOWN_PREVIEW, async (_event, payload: unknown) => {
    try {
      const { sessionId, request, repoPath } = parseMarkdownPreviewPayload(payload);
      return await runForRepo(sessionId, repoPath, () => readReviewMarkdownPreview(sessionId, request));
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  if (options.hostClientMode) {
    const hostOpenFile = options.hostOpenFile;
    ipcMain.handle(GIT_REVIEW_INVOKE.OPEN_FILE, (event, payload: unknown) => {
      if (hostOpenFile) return hostOpenFile(event, payload);
      assertTrustedAppRendererEvent(event);
      throwIpcError('UNSUPPORTED_CAPABILITY', `Capability ${GIT_REVIEW_INVOKE.OPEN_FILE} is not supported in host client mode`);
    });
    for (const channel of GIT_REVIEW_HOST_CLIENT_UNSUPPORTED) {
      ipcMain.handle(channel, (event) => {
        assertTrustedAppRendererEvent(event);
        throwIpcError('UNSUPPORTED_CAPABILITY', `Capability ${channel} is not supported in host client mode`);
      });
    }
    return;
  }

  ipcMain.handle(GIT_REVIEW_INVOKE.OPEN_FILE, async (_event, payload: unknown) => {
    try {
      const { sessionId, path: gitPath, repoPath } = parseOpenFilePayload(payload);
      await runForRepo(sessionId, repoPath, () =>
        openReviewFile(sessionId, gitPath, undefined, options.openFilePath),
      );
    } catch (err) {
      rethrowReviewIpcError(err);
    }
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.STAGE_FILE, async (_event, payload: unknown) => {
    const { sessionId, targets, repoPath } = parseTargets(payload);
    return runForRepo(sessionId, repoPath, () => runReviewFileStageOperation(sessionId, 'stage', targets.slice(0, 1), writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.UNSTAGE_FILE, async (_event, payload: unknown) => {
    const { sessionId, targets, repoPath } = parseTargets(payload);
    return runForRepo(sessionId, repoPath, () => runReviewFileStageOperation(sessionId, 'unstage', targets.slice(0, 1), writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.DISCARD_FILE, async (_event, payload: unknown) => {
    const { sessionId, targets, expectedRepoRoot, ignoreWhitespace, repoPath } = parseTargets(payload);
    return runForRepo(sessionId, repoPath, () =>
      runReviewFileStageOperation(sessionId, 'discard', targets.slice(0, 1), writeDeps, {
        expectedRepoRoot,
        ignoreWhitespace,
      }),
    );
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.STAGE_ALL, async (_event, payload: unknown) => {
    const { sessionId, targets, repoPath } = parseTargets(payload);
    return runForRepo(sessionId, repoPath, () => runReviewFileStageOperation(sessionId, 'stage', targets, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.UNSTAGE_ALL, async (_event, payload: unknown) => {
    const { sessionId, targets, repoPath } = parseTargets(payload);
    return runForRepo(sessionId, repoPath, () => runReviewFileStageOperation(sessionId, 'unstage', targets, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.DISCARD_ALL, async (_event, payload: unknown) => {
    const { sessionId, targets, expectedRepoRoot, ignoreWhitespace, repoPath } = parseTargets(payload);
    return runForRepo(sessionId, repoPath, () =>
      runReviewFileStageOperation(sessionId, 'discard', targets, writeDeps, {
        expectedRepoRoot,
        ignoreWhitespace,
      }),
    );
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.STAGE_HUNK, async (_event, payload: unknown) => {
    const { sessionId, diff, hunkIndex, options, repoPath } = parseHunkPayload(payload);
    return runForRepo(sessionId, repoPath, () => runReviewHunkStageOperation(sessionId, 'stage', diff, hunkIndex, options, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.UNSTAGE_HUNK, async (_event, payload: unknown) => {
    const { sessionId, diff, hunkIndex, options, repoPath } = parseHunkPayload(payload);
    return runForRepo(sessionId, repoPath, () => runReviewHunkStageOperation(sessionId, 'unstage', diff, hunkIndex, options, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.DISCARD_HUNK, async (_event, payload: unknown) => {
    const { sessionId, diff, hunkIndex, options, repoPath } = parseHunkPayload(payload);
    return runForRepo(sessionId, repoPath, () => runReviewHunkStageOperation(sessionId, 'discard', diff, hunkIndex, options, writeDeps));
  });

  ipcMain.handle(GIT_REVIEW_INVOKE.COMMIT, async (_event, payload: unknown) => {
    const { sessionId, message, includeUnstaged, repoPath } = parseCommitPayload(payload);
    return runForRepo(sessionId, repoPath, () => runReviewCommit(sessionId, message, includeUnstaged, writeDeps));
  });

  for (const channel of [GIT_REVIEW_INVOKE.PREVIEW_LOCAL_MERGE, GIT_REVIEW_INVOKE.LOCAL_MERGE]) {
    ipcMain.handle(channel, (event, payload: unknown) => {
      assertTrustedAppRendererEvent(event);
      const { sessionId, target, lease, repoPath } = parseLocalMergePayload(payload, channel === GIT_REVIEW_INVOKE.LOCAL_MERGE);
      return runForRepo(sessionId, repoPath, () => localMerge(writeDeps, sessionId, target, lease));
    });
  }

  ipcMain.handle(GIT_REVIEW_INVOKE.PUSH, async (_event, payload: unknown) => {
    const { sessionId, confirmForce, syncBeforePush, repoPath } = parsePushPayload(payload);
    return runForRepo(sessionId, repoPath, () =>
      runReviewPush(sessionId, confirmForce, writeDeps, { syncBeforePush }),
    );
  });
}
