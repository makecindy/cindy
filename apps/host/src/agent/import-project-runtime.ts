import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { dialogueWorkspaceRoots } from '../../../desktop/src/main/dialogue-workspace-settings.js';
import { ensureDialogueWorkspaceDirAsync } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { codexImportedThreadModelProviderId } from '../../../desktop/src/main/maker-host/codex-credential-switch.js';
import { createCodexLocalSessions } from '../../../desktop/src/main/maker-host/codexLocalSessionsCore.js';
import { getNewMakerModelTuning, getSelectedNewMakerPluginEngine, getSelectedNewMakerRoute } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { resolveDefaultScheduleRouteFromProviders } from '../../../desktop/src/main/maker-host/schedulerModelRouteCore.js';
import { listPluginEngineViewsForAdmission } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { listImportPluginEngineViews } from '../../../desktop/src/main/session-import/pluginEngineSelection.js';
import { importExecution, type DirectoryPorts, type ImportRuntime } from '../../../desktop/src/main/session-import/sessionImportOwnership.js';
import { hostChatAttachments, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { resolveHostAppDataDir } from '../profile-path.mjs';
import { getHostNewMakerDefaults, getHostNewMakerDefaultsByVendor, getHostNewTaskDraftSelection } from './remote-draft-preferences.js';

export interface HostImportRuntimePorts extends Pick<ImportRuntime, 'sessionCreated' | 'sendProgress'> {
  listProviders(): Promise<ProviderView[]>;
  codexAuthInjection(): Parameters<typeof codexImportedThreadModelProviderId>[0]['codexAuthInjection'];
}

export function createHostImportRuntime(profile: string, assertOwner: () => void, ports: HostImportRuntimePorts)
  : ImportRuntime & Pick<DirectoryPorts, 'scanPaths'> {
  function check() {
    assertOwner();
    const execution = importExecution.getStore();
    if (!execution) throw Error('Import operation unavailable');
    execution.preSend();
  }
  const codex = createCodexLocalSessions({ getUserDataDir: () => profile, assertCurrent: check });
  return {
    scanPaths: () => ({ userData: profile, appData: resolveHostAppDataDir(), dialogues: dialogueWorkspaceRoots() }),
    async allocateDialogueWorkspace(sessionId, nowMs, onLeafCreated, assertAuthorized) {
      const verify = () => {
        check();
        assertAuthorized?.();
      };
      verify();
      const dir = await ensureDialogueWorkspaceDirAsync(sessionId, nowMs, onLeafCreated, verify);
      verify();
      return dir;
    },
    async resolveRoute(native, preferred, pickPluginRoute) {
      check();
      const owner = activeOwnerScopeKey();
      await getHostNewMakerDefaultsByVendor();
      check();
      if (!native) {
        const selected = getSelectedNewMakerPluginEngine(owner);
        const engines = await listImportPluginEngineViews(listPluginEngineViewsForAdmission, preferred, selected);
        check();
        const plugin = pickPluginRoute(preferred, selected, engines);
        if (plugin) return plugin;
      }
      const raw = getSelectedNewMakerRoute(owner);
      const selected = raw?.agentDeviceId ? undefined : raw;
      const selectedKind = selected?.harness === 'claude' ? 'cc' : selected?.harness;
      const kind = native ?? (selectedKind === 'pi' || selectedKind === 'codex' ? selectedKind : 'cc');
      const agent = kind === 'cc' ? 'claude-code' : kind;
      const [views, draft, defaults] = await Promise.all([
        ports.listProviders(), getHostNewTaskDraftSelection(agent), getHostNewMakerDefaults(agent),
      ]);
      check();
      const same = selectedKind === kind ? selected : undefined;
      const route = (same?.model && resolveDefaultScheduleRouteFromProviders(views, () => draft, agent, same.providerId, same.model))
        || resolveDefaultScheduleRouteFromProviders(views, () => draft, agent);
      const model = route?.model ?? defaults.model ?? '';
      const tuning = route?.providerId ? getNewMakerModelTuning(owner, agent, route.providerId, model) : {};
      return { agentKind: kind, model, providerId: route ? route.providerId : defaults.providerId ?? null,
        effort: tuning.effort ?? same?.effort ?? defaults.effort ?? 'high', permissionMode: defaults.permissionMode ?? 'auto' };
    },
    sessionCreated(...args) { assertOwner(); ports.sessionCreated(...args); },
    sendProgress(...args) { assertOwner(); ports.sendProgress(...args); },
    async codex() { check(); return codex; },
    async modelProvider(providerId, model) {
      check();
      return codexImportedThreadModelProviderId({ providerId, model, codexAuthInjection: ports.codexAuthInjection() });
    },
    async media() {
      check();
      return { ingest: hostMediaIngest.ingestMedia, refs: hostChatAttachments.commitMessageMediaRefs, capture(owner) {
        check();
        if (activeOwnerScopeKey() !== owner) throw Error('Import media account changed');
        return hostMediaJournal.captureMediaRefCompensationScope();
      } };
    },
  };
}
