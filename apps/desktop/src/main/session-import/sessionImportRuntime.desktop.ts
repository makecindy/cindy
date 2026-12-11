import { app, BrowserWindow, utilityProcess } from 'electron';
import path from 'node:path';
import { dialogueWorkspaceRoots } from '../dialogue-workspace-settings.js';
import { resolveDefaultScheduleRoute, resolveNewTaskDefaultModelRoute } from '../maker-host/model-route-guard-live.js';
import { getNewMakerModelTuning, getRemoteNewMakerDefaults, getSelectedNewMakerPluginEngine, getSelectedNewMakerRoute } from '../maker-host/newMakerDefaultsCache.js';
import { listPluginEngineViews } from '../maker-ipc/pluginEnginesIpc.js';
import * as codexSessions from '../maker-host/codex-local-sessions.js';
import { codexImportedThreadModelProviderId } from '../maker-host/codex-credential-switch.js';
import { getCodexProxyAuthInjectionState } from '../maker-host/codex-proxy-host.desktop.js';
import { ingestMedia } from '../cindy-media/ingest.js';
import { commitMessageMediaRefs } from '../cindy-media/chatAttachments.js';
import { captureMediaRefCompensationScope } from '../cindy-media/refCompensationJournal.desktop.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../appSessionState.js';
import { SESSION_IMPORT_PROGRESS_CHANNEL } from '../../shared/sessionImport.js';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import type { ImportTargetHarness, NativeHarness, SourceAdapter, ImportJobView } from './types.js';
export { emitSessionCreated as sessionCreated } from '../localDb/ipc/sessionCreatedBroadcast.js';
export async function resolveRoute(
  native: NativeHarness | undefined,
  preferredPluginEngine: SourceAdapter['preferredPluginEngine'],
  pickPluginEngineRoute: typeof import('./executor.js').pickPluginEngineRoute,
): Promise<{
  agentKind: ImportTargetHarness;
  model: string;
  providerId: string | null;
  effort: string;
  permissionMode: string;
  harnessLabel?: string | null;
}> {
  const owner = activeOwnerScopeKey();
  if (!native) {
    let views: PluginEngineView[] = [];
    try {
      views = listPluginEngineViews();
    } catch {
      views = [];
    }
    const pluginRoute = pickPluginEngineRoute(preferredPluginEngine, getSelectedNewMakerPluginEngine(owner), views);
    if (pluginRoute) return pluginRoute;
  }

  const rawSelected = getSelectedNewMakerRoute(owner);
  const selected = rawSelected && !rawSelected.agentDeviceId ? rawSelected : undefined;
  const selectedKind: NativeHarness | null = selected
    ? selected.harness === 'claude' ? 'cc' : selected.harness === 'codex' ? 'codex' : selected.harness === 'pi' ? 'pi' : null
    : null;
  const agentKind: NativeHarness = native ?? selectedKind ?? 'cc';
  const agent = agentKind === 'cc' ? 'claude-code' : agentKind;
  const draft = getRemoteNewMakerDefaults(agent);
  let route: { model: string; providerId: string | null } | null = null;
  if (selected && selectedKind === agentKind && selected.model) {
    route = await resolveDefaultScheduleRoute(agent, selected.providerId ?? null, selected.model).catch(() => null);
  }
  if (!route) route = await resolveNewTaskDefaultModelRoute(agent).catch(() => null);
  const model = route?.model ?? draft.model ?? '';
  const tuning = route?.providerId ? getNewMakerModelTuning(owner, agent, route.providerId, model) : {};
  return {
    agentKind,
    model,
    providerId: route ? route.providerId : (draft.providerId ?? null),
    effort: tuning.effort ?? (selected && selectedKind === agentKind ? selected.effort : undefined) ?? draft.effort ?? 'high',
    permissionMode: draft.permissionMode ?? 'auto',
    harnessLabel: null,
  };
}


export function sendProgress(view: ImportJobView, stamp: ReturnType<typeof getActiveDataOwnerPushStamp>) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        if (stamp === undefined) win.webContents.send(SESSION_IMPORT_PROGRESS_CHANNEL, view);
        else win.webContents.send(SESSION_IMPORT_PROGRESS_CHANNEL, view, stamp);
      } catch { }
    }
}
export const codex = async () => codexSessions;
export async function modelProvider(providerId: string | null, model: string) {
  return codexImportedThreadModelProviderId({ providerId, model, codexAuthInjection: getCodexProxyAuthInjectionState() });
}
export async function media() {
  return { ingest: ingestMedia, refs: commitMessageMediaRefs, capture: captureMediaRefCompensationScope };
}
export function scanPaths() {
  function appPath(name: 'userData' | 'appData') {
    try { return app.getPath(name); } catch { return null; }
  }
  return { userData: appPath('userData'), appData: appPath('appData'), dialogues: dialogueWorkspaceRoots() };
}
export function startProbe() {
  return utilityProcess.fork(path.join(__dirname, 'importDirectoryProcess.js'), [], {
    serviceName: 'cindy-session-import-directories', stdio: 'ignore',
  });
}
