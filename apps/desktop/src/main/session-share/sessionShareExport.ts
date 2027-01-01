import path from 'node:path';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { getActiveTeamByLead } from '../localDb/orcaTeamStore.js';
import { collectClaudeSdkSessionIds } from '../maker-host/claude-transcript-relocation.js';
import { dumpCodexThreadStateRows } from '../maker-host/codex-local-sessions.js';
import { readCodexThreadStorageReadOnly } from '../maker-host/codex-thread-storage.js';
import { defaultClaudeConfigDirCandidates } from '../maker-orchestration/claudeTranscriptAnchors.js';
import { readBoundClaudeConfigDir } from '../subscription-accounts/store.js';
import { resolveSafe as resolveImageUrl } from '../imageCacheStore.desktop.js';
import { resolveSafe as resolveVideoUrl } from '../videoCacheStore.js';
import { resolveSafe as resolveModelUrl } from '../modelCacheStore.js';
import { resolveSafe as resolveCindyMediaUrl, getBlobsRoot as cindyMediaBlobsRoot } from '../cindy-media/blobStore.desktop.js';
import { app } from 'electron';
import { createSessionShareExporter } from './sessionShareExportCore.js';

export type * from './sessionShareExportCore.js';
export { SHARE_EXPORT_SIZE_LIMIT_BYTES } from './sessionShareExportCore.js';

export const { exportSessionShare } = createSessionShareExporter({
  activeOwnerScopeKey: (...args) => activeOwnerScopeKey(...args),
  getDbClient: (...args) => getDbClient(...args),
  getActiveTeamByLead: (...args) => getActiveTeamByLead(...args),
  collectClaudeSdkSessionIds: (...args) => collectClaudeSdkSessionIds(...args),
  dumpCodexThreadStateRows: (...args) => dumpCodexThreadStateRows(...args),
  readCodexThreadStorageReadOnly: (...args) => readCodexThreadStorageReadOnly(...args),
  defaultClaudeConfigDirCandidates: (...args) => defaultClaudeConfigDirCandidates(...args),
  readBoundClaudeConfigDir: (...args) => readBoundClaudeConfigDir(...args),
  resolveImageUrl: (...args) => resolveImageUrl(...args),
  resolveVideoUrl: (...args) => resolveVideoUrl(...args),
  resolveModelUrl: (...args) => resolveModelUrl(...args),
  resolveCindyMediaUrl: (...args) => resolveCindyMediaUrl(...args),
  cindyMediaBlobsRoot: (...args) => cindyMediaBlobsRoot(...args),
  legacyMediaRoot: () => path.join(app.getPath('userData'), 'cc-agent'),
  appVersion: () => app.getVersion(),
});
