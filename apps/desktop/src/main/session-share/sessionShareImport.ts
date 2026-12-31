import path from 'node:path';
import { app } from 'electron';
import { ensureDialogueWorkspaceDir } from '../localDb/dialogueWorkspace.js';
import { resolveNewTaskDefaultModelRoute } from '../maker-host/model-route-guard-live.js';
import {
  importSharedCodexThread,
  removeSharedCodexThread,
} from '../maker-host/codex-local-sessions.js';
import { defaultClaudeConfigDirCandidates } from '../maker-orchestration/claudeTranscriptAnchors.js';
import {
  createWorktree,
  detectCwd,
  removeWorktreeForSession,
  suggestName as suggestWorktreeName,
} from '../worktree/WorktreeManager.js';
import {
  getCacheRoot,
  getSessionDir,
  removeSession as removeSessionImages,
  resolveSafe as resolveImageUrl,
} from '../imageCacheStore.desktop.js';
import { resolveSafe as resolveVideoUrl } from '../videoCacheStore.js';
import { resolveSafe as resolveModelUrl } from '../modelCacheStore.js';
import {
  parseBlobUrl,
  mimeForExt,
  resolveHashRef as resolveBlobHashRef,
} from '../cindy-media/blobStore.desktop.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import {
  removeSessionRefs as removeSessionMediaRefs,
  removeSessionRefsIfDeleted,
} from '../cindy-media/ledger.js';
import { recordPrRefsForImportedMessages } from '../git-context/prRefsStore.js';
import { createSessionShareImporter } from './sessionShareImportCore.js';

export type * from './sessionShareImportCore.js';

export const {
  inspectShareFile,
  inspectShareBytes,
  prepareShareDraftUnlock,
  unlockShareDraft,
  cancelShareDraft,
  createShareImportExecutors,
  cleanupReplacedSessionMediaRefs,
  commitShareImport,
} = createSessionShareImporter({
  ensureDialogueWorkspaceDir: (...args) => ensureDialogueWorkspaceDir(...args),
  resolveNewTaskDefaultModelRoute: (...args) => resolveNewTaskDefaultModelRoute(...args),
  importSharedCodexThread: (...args) => importSharedCodexThread(...args),
  removeSharedCodexThread: (...args) => removeSharedCodexThread(...args),
  defaultClaudeConfigDirCandidates: (...args) => defaultClaudeConfigDirCandidates(...args),
  createWorktree: (...args) => createWorktree(...args),
  detectCwd: (...args) => detectCwd(...args),
  removeWorktreeForSession: (...args) => removeWorktreeForSession(...args),
  suggestWorktreeName: (...args) => suggestWorktreeName(...args),
  getCacheRoot: (...args) => getCacheRoot(...args),
  getSessionDir: (...args) => getSessionDir(...args),
  removeSessionImages: (...args) => removeSessionImages(...args),
  resolveImageUrl: (...args) => resolveImageUrl(...args),
  resolveVideoUrl: (...args) => resolveVideoUrl(...args),
  resolveModelUrl: (...args) => resolveModelUrl(...args),
  parseBlobUrl: (...args) => parseBlobUrl(...args),
  mimeForExt: (...args) => mimeForExt(...args),
  resolveBlobHashRef: (...args) => resolveBlobHashRef(...args),
  ingestMedia: (...args) => ingestMedia(...args),
  removeSessionMediaRefs: (...args) => removeSessionMediaRefs(...args),
  removeSessionRefsIfDeleted: (...args) => removeSessionRefsIfDeleted(...args),
  recordPrRefsForImportedMessages: (...args) => recordPrRefsForImportedMessages(...args),
  async closeSharedTaskForTask(id, db, check) {
    const { closeSharedTaskForTask } = await import('../device-link/sharedTaskRuntime.js');
    check?.();
    return closeSharedTaskForTask(id, db);
  },
  piSessionsRoot: () => path.join(app.getPath('userData'), 'pi-agent-home', 'sessions', 'shared'),
  sharedMediaRoot: () => path.join(app.getPath('userData'), 'cc-agent', 'shared-media'),
});
