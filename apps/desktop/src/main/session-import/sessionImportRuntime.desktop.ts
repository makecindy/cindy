import { app, BrowserWindow, utilityProcess } from 'electron';
import path from 'node:path';
import { dialogueWorkspaceRoots } from '../dialogue-workspace-settings.js';
import { ensureDialogueWorkspaceDirAsync } from '../localDb/dialogueWorkspace.js';
import { resolveDefaultScheduleRoute, resolveNewTaskDefaultModelRoute } from '../maker-host/model-route-guard-live.js';
import { listPluginEngineViewsForAdmission } from '../maker-ipc/pluginEnginesIpc.js';
import * as codexSessions from '../maker-host/codex-local-sessions.js';
import { codexImportedThreadModelProviderId } from '../maker-host/codex-credential-switch.js';
import { getCodexProxyAuthInjectionState } from '../maker-host/codex-proxy-host.desktop.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { commitMessageMediaRefs } from '../cindy-media/chatAttachments.js';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop.js';
import { SESSION_IMPORT_PROGRESS_CHANNEL } from '../../shared/sessionImport.js';
import { emitSessionCreated } from '../localDb/ipc/sessionCreatedBroadcast.js';
import { createSessionImportRuntimeCore, readsHostImportHistory } from './sessionImportRuntimeCore.js';

export const { resolveRoute, sendProgress, sessionCreated, codex, modelProvider, media, scanPaths, allocateDialogueWorkspace } =
  createSessionImportRuntimeCore({
    listPluginEngineViews: listPluginEngineViewsForAdmission,
    preferred: resolveDefaultScheduleRoute,
    fallback: resolveNewTaskDefaultModelRoute,
    codex: () => codexSessions,
    modelProvider: (providerId, model) => codexImportedThreadModelProviderId({
      providerId, model, codexAuthInjection: getCodexProxyAuthInjectionState(),
    }),
    media: () => ({ ingest: ingestMedia, refs: commitMessageMediaRefs, capture: captureMediaRefCompensationScope }),
    sessionCreated: emitSessionCreated,
    sendProgress(view, stamp) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        try {
          if (stamp === undefined) win.webContents.send(SESSION_IMPORT_PROGRESS_CHANNEL, view);
          else win.webContents.send(SESSION_IMPORT_PROGRESS_CHANNEL, view, stamp);
        } catch { }
      }
    },
    appPath(name) {
      try { return app.getPath(name); } catch { return null; }
    },
    dialogues: dialogueWorkspaceRoots,
    readsHostHistory: () => readsHostImportHistory(process.env, app.isPackaged),
    allocateDialogueWorkspace: (sessionId, nowMs, onLeafCreated, assertAuthorized) =>
      ensureDialogueWorkspaceDirAsync(sessionId, nowMs, onLeafCreated, assertAuthorized),
  });

export function startProbe() {
  return utilityProcess.fork(path.join(__dirname, 'importDirectoryProcess.js'), [], {
    serviceName: 'cindy-session-import-directories', stdio: 'ignore',
  });
}
