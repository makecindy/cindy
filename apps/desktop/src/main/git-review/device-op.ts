import { realpath } from 'node:fs/promises';
import { handleGitReviewRemoteOp, GIT_REVIEW_MAX_JSON_BYTES, encodeResult, type GitReviewRemoteOpArgs } from './reviewWriteCommandsCore.js';
export type { GitReviewRemoteOpArgs, GitReviewRemoteOpResult } from './reviewWriteCommandsCore.js';
import { ipcMain } from 'electron';
import { GIT_REVIEW_REMOTE_OP_CHANNEL } from '@cindy/device-link';

import { createLogger } from '../logger.js';
import {
  panelReadDeps,
  parseBranchDiffPayload,
  parseCommitDiffPayload,
  parseCommitsPayload,
  parseFileDiffPayload,
  parseImagePreviewPayload,
  parseMarkdownPreviewPayload,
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
} from './ipc.js';
import { withSessionReviewExecution } from './sshReviewBackend.js';
import {
  getTurnChangeSets,
  listTurnChangeSets,
  TURN_CHANGE_SET_DETAIL_ID_LIMIT,
} from '../turn-change-set/store.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { isProfileWorkspaceDir, matchInsidePaths, resolveKnownProfileDirs, resolveRealTarget } from '../device-link/deviceProfileBoundary.js';
import { openSharedTaskPathScope } from '../device-link/sharedTaskPathScope.js';
import { createGuestReview, guestReviewReply, resolveGuestReviewScopeDir, throwGuestReviewError } from './guestReviewCore.js';
import { assertNoSelectedRepoPath } from './multiRepoPath.js';

const guestReview = createGuestReview({
  openPlaces: async (scope) => {
    const root = await resolveRealTarget(scope.repoRoot);
    const reviewDir = await resolveGuestReviewScopeDir(scope, root, {
      resolveRealPath: dir => realpath(dir),
      resolveProfileDirs: () => resolveKnownProfileDirs(),
      isProfileWorkspaceDir: (profile, dir) => isProfileWorkspaceDir(profile, dir),
    });
    const { hides } = await openSharedTaskPathScope(reviewDir);
    return { repoRoot: root, hides };
  },
  resolveRealTarget, matchInsidePaths, showsGitOnlyChanges: true,
});
const guestReadDeps = guestReview.guardReads(panelReadDeps);

async function dispatchRemoteOp(op: string, payload: unknown): Promise<unknown> {
  assertNoSelectedRepoPath(payload, 'PRECONDITION_FAILED', 'Repository selection is unavailable for remote or shared task review');
  const guest = !!getDeviceLinkInvokeContext()?.sharedTask;
  switch (op) {
    case 'turn-list':
      return listTurnChangeSets(parseSessionId(payload));
    case 'turn-get': {
      const sessionId = parseSessionId(payload);
      const ids = (payload as { ids?: unknown }).ids;
      if (
        !Array.isArray(ids) ||
        ids.length > TURN_CHANGE_SET_DETAIL_ID_LIMIT ||
        ids.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 256)
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid turn change-set ids');
      }
      return getTurnChangeSets(sessionId, ids as string[]);
    }
    case 'get': {
      const { sessionId, options } = parseReviewDataPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewData(sessionId, options, guest ? guestReadDeps : panelReadDeps));
    }
    case 'summary': {
      const sessionId = parseSessionId(payload);
      return withSessionReviewExecution(sessionId, () => readReviewSummary(sessionId));
    }
    case 'commits': {
      const { sessionId, baseRef } = parseCommitsPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewCommits(sessionId, baseRef));
    }
    case 'commit-diff': {
      const { sessionId, oid, options } = parseCommitDiffPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewCommitDiff(sessionId, oid, options));
    }
    case 'branch-diff': {
      const { sessionId, baseRef, options } = parseBranchDiffPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewBranchDiff(sessionId, baseRef, options));
    }
    case 'file-diff': {
      const { sessionId, request } = parseFileDiffPayload(payload);
      return withSessionReviewExecution(sessionId, async () => {
        const result = await readReviewFileDiff(sessionId, request);
        return guest ? guestReview.filterFileDiff(result, request) : result;
      });
    }
    case 'image-preview': {
      const { sessionId, request } = parseImagePreviewPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewImagePreview(sessionId, request));
    }
    case 'markdown-preview': {
      const { sessionId, request } = parseMarkdownPreviewPayload(payload);
      return withSessionReviewExecution(sessionId, () => readReviewMarkdownPreview(sessionId, request));
    }
    default:
      return null;
  }
}

const log = createLogger('git-review/device-op');
const handleRemoteOp = (args: GitReviewRemoteOpArgs) => {
  const reply = handleGitReviewRemoteOp(args, dispatchRemoteOp);
  return getDeviceLinkInvokeContext()?.sharedTask
    ? reply.then(guestReviewReply, error => throwGuestReviewError(error))
    : reply;
};

export function registerGitReviewDeviceOp(): void {
  ipcMain.handle(GIT_REVIEW_REMOTE_OP_CHANNEL, async (_event, args: GitReviewRemoteOpArgs) => {
    return handleRemoteOp(args);
  });
  log.info('git-review device-op registered');
}

export const __gitReviewDeviceOpTesting = {
  handleRemoteOp,
  encodeResult,
  GIT_REVIEW_MAX_JSON_BYTES,
};
