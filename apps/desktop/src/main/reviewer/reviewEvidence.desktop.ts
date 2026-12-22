import { getDbClient } from '../localDb/client/current.js';
import * as imageCacheStore from '../imageCacheStore.desktop.js';
import * as cindyChatAttachments from '../cindy-media/chatAttachments.js';
import * as cindyMediaBlobStore from '../cindy-media/blobStore.desktop.js';
import { readReviewBranchDiff, readReviewData } from '../git-review/ipc.js';
import { readStagedIndexIdentity } from '../git-review/indexIdentityReader.js';
import { getTurnChangeSets, listTurnChangeSets } from '../turn-change-set/store.js';
import { createReviewEvidence } from './reviewEvidence.js';
import { extractReviewPdfTextInChild } from './reviewPdfProcess.js';
import { readReviewSubmoduleIdentity } from './reviewSubmoduleIdentity.js';

export const desktopReviewEvidence = createReviewEvidence({
  readDb: () => getDbClient().drizzle,
  collectSessionImageUrls: (content) => imageCacheStore.collectSessionImageUrls(content),
  collectCindyMediaUrls: (content) => cindyChatAttachments.collectCindyMediaUrls(content),
  resolveImageCacheUrl: (url) => imageCacheStore.resolveSafe(url),
  resolveCindyMediaUrl: (url) => cindyMediaBlobStore.resolveSafe(url),
  readReviewData: (sessionId) => readReviewData(sessionId),
  readReviewBranchDiff: (sessionId, baseRef) => readReviewBranchDiff(sessionId, baseRef),
  readStagedIndexIdentity: (repoRoot, paths, limits) =>
    readStagedIndexIdentity(repoRoot, paths, limits),
  readSubmoduleIdentity: (repoRoot, paths, limits) =>
    readReviewSubmoduleIdentity(repoRoot, paths, limits),
  listTurnChangeSets: (sessionId) => listTurnChangeSets(sessionId),
  getTurnChangeSets: (sessionId, ids) => getTurnChangeSets(sessionId, ids),
  extractPdfText: (data, maxChars, options) => extractReviewPdfTextInChild(data, maxChars, options),
});

export const {
  listReviewHistoricalAttachments,
  loadReviewEvidence,
  readReviewContextFingerprint,
  readReviewWorkspaceSnapshot,
  resolveReviewArtifactPath,
  reviewBranchBaselineIsCurrent,
  reviewWorkspaceFingerprintIsCurrent,
} = desktopReviewEvidence;
