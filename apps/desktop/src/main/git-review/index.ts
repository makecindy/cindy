// Bind Desktop SSH review platform ports when the Desktop git-review barrel loads.
import './sshReviewBackendPorts.desktop.js';
export { registerGitReviewIpc, GIT_REVIEW_INVOKE } from './ipc.js';
export { registerGitReviewDeviceOp } from './device-op.js';
export { runGit, GitRunError } from './gitRunner.js';
export { resolveReviewScope } from './scopeResolver.js';
export { readStatus, parsePorcelainV2Status } from './statusReader.js';
export { readDiffs, readFileDiff } from './diffReader.js';
export { parseGitDiff } from './diffParser.js';
export { formatPatchForSelection } from './patchFormatter.js';
export { applyFileBatch, applyHunkSelection, discardFile, stageFile, unstageFile } from './stageOps.js';
export { commitStagedChanges } from './commitOps.js';
export { pushBranch } from './pushOps.js';
export { listBranchCommits, readCommitDiff } from './commitReader.js';
export { listBranchBaseCandidates, readBranchDiff } from './branchReader.js';
export { readImagePreview, isPreviewableImageDiff, isPreviewableRasterPath } from './imageReader.js';
export type * from './types.js';
