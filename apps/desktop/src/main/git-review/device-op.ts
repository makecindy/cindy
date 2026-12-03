/**
 * device-op — Desktop Electron IPC wrapper for `git-review:remote-op`.
 *
 * The Electron-free handler lives in `./deviceOpCore.ts` and is shared with the
 * Node Host (`apps/host`). Each port forwards at call time (architecture-invariants §5).
 */

import { ipcMain } from 'electron';
import { GIT_REVIEW_REMOTE_OP_CHANNEL } from '@cindy/device-link';

import { createLogger } from '../logger.js';
import {
  panelReadDeps,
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
import {
  createGitReviewDeviceOpHandler,
  encodeGitReviewRemoteOpResult,
  GIT_REVIEW_MAX_JSON_BYTES,
  type GitReviewRemoteOpArgs,
  type GitReviewRemoteOpResult,
} from './deviceOpCore.js';

export type { GitReviewRemoteOpArgs, GitReviewRemoteOpResult };

const log = createLogger('git-review/device-op');

const handleRemoteOp = createGitReviewDeviceOpHandler({
  panelReadDeps,
  withSessionReviewExecution: (...args) => withSessionReviewExecution(...args),
  readReviewData: (...args) => readReviewData(...args),
  readReviewSummary: (...args) => readReviewSummary(...args),
  readReviewCommits: (...args) => readReviewCommits(...args),
  readReviewCommitDiff: (...args) => readReviewCommitDiff(...args),
  readReviewBranchDiff: (...args) => readReviewBranchDiff(...args),
  readReviewFileDiff: (...args) => readReviewFileDiff(...args),
  readReviewImagePreview: (...args) => readReviewImagePreview(...args),
  readReviewMarkdownPreview: (...args) => readReviewMarkdownPreview(...args),
  listTurnChangeSets: (...args) => listTurnChangeSets(...args),
  getTurnChangeSets: (...args) => getTurnChangeSets(...args),
  turnChangeSetDetailIdLimit: TURN_CHANGE_SET_DETAIL_ID_LIMIT,
});

/** 注册 remote-op handler。bootstrap 期调用一次(installInvokeCapture 之后)。 */
export function registerGitReviewDeviceOp(): void {
  ipcMain.handle(GIT_REVIEW_REMOTE_OP_CHANNEL, async (_event, args: GitReviewRemoteOpArgs) => {
    return handleRemoteOp(args);
  });
  log.info('git-review device-op registered');
}

/** 单测入口:绕开 ipcMain 直接驱动分发。 */
export const __gitReviewDeviceOpTesting = {
  handleRemoteOp,
  encodeResult: encodeGitReviewRemoteOpResult,
  GIT_REVIEW_MAX_JSON_BYTES,
};
