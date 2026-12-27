import { handleGitReviewRemoteOp, GIT_REVIEW_MAX_JSON_BYTES, encodeResult, type GitReviewRemoteOpArgs } from './reviewWriteCommandsCore.js';
export type { GitReviewRemoteOpArgs, GitReviewRemoteOpResult } from './reviewWriteCommandsCore.js';
import { stat } from 'node:fs/promises';
import path from 'node:path';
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
import { matchInsidePaths, resolveRealTarget } from '../device-link/deviceProfileBoundary.js';
import { openSharedTaskPathScope } from '../device-link/sharedTaskPathScope.js';
import { mapWithConcurrency } from './cappedDiff.js';
import type { FileDiff, GitReviewDeps, ReviewScope } from './types.js';

async function openGuestReview(scope: ReviewScope) {
  if (!scope.repoRoot || scope.source === 'remote') return async () => true;
  const [paths, root] = await Promise.all([openSharedTaskPathScope(scope.workingDir ?? scope.repoRoot), resolveRealTarget(scope.repoRoot)]);
  const inRepo = matchInsidePaths([root]);
  const reach = async (name: string) => {
    const place = path.resolve(root, name);
    const real = await resolveRealTarget(place).catch(() => null);
    return real && !paths.hides(place) && !paths.hides(real) ? real : null;
  };
  return async (file: Pick<FileDiff, 'path' | 'oldPath'>, untracked: boolean, readsDisk: boolean) => {
    const real = await reach(file.path);
    if (!real || (file.oldPath && !await reach(file.oldPath))) return false;
    if (!readsDisk || inRepo(real)) return true;
    const folder = await resolveRealTarget(path.dirname(path.resolve(root, file.path)));
    return inRepo(folder) && !(untracked && await stat(real).then(entry => entry.isDirectory(), () => false));
  };
}

const guestReadDeps: GitReviewDeps = {
  ...panelReadDeps,
  async readStatus(scope) {
    const status = await panelReadDeps.readStatus(scope);
    const visible = await openGuestReview(status.scope);
    const kept = await mapWithConcurrency(status.files, 16, file =>
      visible(file, file.isUntracked, file.sources.includes('unstaged') && file.worktreeStatus !== 'deleted'));
    status.files = status.files.filter((_file, index) => kept[index]);
    status.stagedCount = status.files.filter(file => file.sources.includes('staged')).length;
    status.unstagedCount = status.files.filter(file => file.sources.includes('unstaged')).length;
    status.untrackedCount = status.files.filter(file => file.isUntracked).length;
    status.unmergedCount = status.files.filter(file => file.isUnmerged).length;
    status.dirty = status.stagedCount + status.unstagedCount > 0;
    return status;
  },
};

async function dispatchRemoteOp(op: string, payload: unknown): Promise<unknown> {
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
        if (!guest || !result.diff) return result;
        const { status, source } = result.diff;
        const visible = await openGuestReview(result.scope);
        const shown = await Promise.all([result.diff, { path: request.path, oldPath: request.oldPath ?? null }].map(file =>
          visible(file, status === 'untracked', source === 'unstaged' && status !== 'deleted')));
        return shown.every(Boolean) ? result : { ...result, diff: null };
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
const handleRemoteOp = (args: GitReviewRemoteOpArgs) => handleGitReviewRemoteOp(args, dispatchRemoteOp);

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
