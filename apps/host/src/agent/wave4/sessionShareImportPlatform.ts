import { readdirSync } from 'node:fs';
import path from 'node:path';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createMediaIngest } from '../../../../desktop/src/main/cindy-media/ingestCore.js';
import { removeSessionRefs, removeSessionRefsIfDeleted } from '../../../../desktop/src/main/cindy-media/ledger.js';
import { recordPrRefsForImportedMessages } from '../../../../desktop/src/main/git-context/prRefsStore.js';
import { createImageCacheStore } from '../../../../desktop/src/main/imageCacheStore.js';
import { ensureDialogueWorkspaceDir } from '../../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { createCodexLocalSessions } from '../../../../desktop/src/main/maker-host/codexLocalSessionsCore.js';
import { defaultClaudeConfigDirCandidates } from '../../../../desktop/src/main/maker-orchestration/claudeTranscriptAnchors.js';
import { createReservedMediaResolver, RESERVED_MODEL_MIME_BY_EXT, RESERVED_VIDEO_MIME_BY_EXT, reservedModelHosts,
  reservedVideoHosts } from '../../../../desktop/src/main/reservedMediaUrlCore.js';
import type { SessionShareImportPorts } from '../../../../desktop/src/main/session-share/sessionShareImportCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createWorktree, detectCwd, removeWorktreeForSession, suggestName } from '../../../../desktop/src/main/worktree/WorktreeManager.js';
import { createReadOnlyGitBudget, readOnlyGitExec } from '../../../../desktop/src/main/worktree/readOnlyGit.js';
import { resolveNewTaskDefaultRoute } from '../../../../desktop/src/shared/draftModelCalibration.js';
import { hostMediaJournal } from '../../media-store.js';

type Providers = Parameters<typeof resolveNewTaskDefaultRoute>[0]['providers'];

export interface SessionShareImportPlatform {
  ports(profile: string): SessionShareImportPorts;
  mediaFiles(profile: string, sessionId: string): readonly string[];
}

function sharedMediaRoot(profile: string) {
  return path.join(profile, 'cc-agent', 'shared-media');
}

function regularFiles(directory: string) {
  try {
    return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.join(directory, entry.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function createHostSessionShareImportPlatform(providers: () => Promise<Providers>): SessionShareImportPlatform {
  return {
    ports(profile) {
      const images = createImageCacheStore(() => profile);
      const blobs = createBlobStore({ getUserDataDir: () => profile });
      const media = createMediaIngest({ blobStore: blobs, withMediaRefCompensation: hostMediaJournal.withMediaRefCompensation });
      const codex = createCodexLocalSessions({ getUserDataDir: () => profile });
      const resolveVideoUrl = createReservedMediaResolver('xdt-video', reservedVideoHosts(() => profile), RESERVED_VIDEO_MIME_BY_EXT);
      const resolveModelUrl = createReservedMediaResolver('xdt-model', reservedModelHosts(() => profile), RESERVED_MODEL_MIME_BY_EXT);
      return {
        ensureDialogueWorkspaceDir: (id, now) => ensureDialogueWorkspaceDir(id, now),
        resolveNewTaskDefaultModelRoute: async agent => resolveNewTaskDefaultRoute({ providers: await providers(), agent }),
        importSharedCodexThread: params => codex.importSharedCodexThread(params),
        removeSharedCodexThread: (id, written) => codex.removeSharedCodexThread(id, written),
        defaultClaudeConfigDirCandidates,
        createWorktree,
        detectCwd: (cwd, opts) => detectCwd(cwd, { ...opts, repairSafeDirectory: false }),
        removeWorktreeForSession,
        suggestWorktreeName: (baseRepo) => suggestName(baseRepo, {
          exec: (args, cwd, opts) => readOnlyGitExec(args, cwd, createReadOnlyGitBudget(), opts),
          ignoreGitErrors: true,
        }),
        getCacheRoot: images.getCacheRoot,
        getSessionDir: images.getSessionDir,
        removeSessionImages: id => images.removeSession(id),
        resolveImageUrl: images.resolveSafe,
        resolveVideoUrl, resolveModelUrl,
        parseBlobUrl: blobs.parseBlobUrl,
        mimeForExt: blobs.mimeForExt,
        resolveBlobHashRef: (hash, ext) => blobs.resolveHashRef(hash, ext),
        ingestMedia: media.ingestMedia,
        removeSessionMediaRefs: removeSessionRefs,
        removeSessionRefsIfDeleted,
        recordPrRefsForImportedMessages,
        closeSharedTaskForTask: () => throwIpcError('PRECONDITION_FAILED', 'Replacing a shared task is unavailable in Host'),
        piSessionsRoot: () => path.join(profile, 'pi-agent-home', 'sessions', 'shared'),
        sharedMediaRoot: () => sharedMediaRoot(profile),
      };
    },
    mediaFiles(profile, sessionId) {
      const images = createImageCacheStore(() => profile);
      return [...regularFiles(path.join(sharedMediaRoot(profile), sessionId)), ...regularFiles(images.getSessionDir(sessionId))];
    },
  };
}
