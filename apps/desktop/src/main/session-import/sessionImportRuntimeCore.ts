import { activeOwnerScopeKey, getDataOwnerLifetime, isAppSessionBoundaryPending, type getActiveDataOwnerPushStamp } from '../appSessionState.js';
import {
  getNewMakerModelTuning, getRemoteNewMakerDefaults, getSelectedNewMakerPluginEngine, getSelectedNewMakerRoute,
} from '../maker-host/newMakerDefaultsCache.js';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import { listImportPluginEngineViews } from './pluginEngineSelection.js';
import type { ImportTargetHarness, NativeHarness, SourceAdapter, ImportJobView } from './types.js';

type Agent = Parameters<typeof getRemoteNewMakerDefaults>[0];
type Route = { model: string; providerId: string | null } | null;
type Stamp = ReturnType<typeof getActiveDataOwnerPushStamp>;
type AppPath = 'userData' | 'appData';

interface RuntimePorts<Codex, Media> {
  listPluginEngineViews: typeof import('../maker-ipc/pluginEnginesIpc.js').listPluginEngineViewsForAdmission;
  preferred(agent: Agent, providerId: string | null, model: string): Promise<Route>;
  fallback(agent: Agent): Promise<Route>;
  codex(): Codex;
  modelProvider(providerId: string | null, model: string): string;
  media(): Media;
  sendProgress(view: ImportJobView, stamp: Stamp): void;
  sessionCreated(sessionId: string, options?: { includeArchived?: boolean; silentPendingArchive?: boolean }): void;
  appPath(name: AppPath): string | null;
  dialogues(): string[];
  readsHostHistory?(): boolean;
  allocateDialogueWorkspace(
    sessionId: string,
    nowMs: number,
    onLeafCreated?: (dir: string, identity: { dev: bigint; ino: bigint }) => void,
    assertAuthorized?: () => void,
  ): Promise<string>;
}

export function readsHostImportHistory(env: Readonly<Record<string, string | undefined>>, packaged: boolean): boolean {
  return packaged || env.XDT_ISOLATED !== '1' || env.XDT_ISOLATED_HOST_HISTORY === '1';
}

export function createSessionImportRuntimeCore<Codex, Media>(ports: RuntimePorts<Codex, Media>) {
  async function resolveRoute(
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
      const lifetime = getDataOwnerLifetime();
      const selected = getSelectedNewMakerPluginEngine(owner);
      let views: PluginEngineView[] = [];
      try {
        views = await listImportPluginEngineViews(ports.listPluginEngineViews, preferredPluginEngine, selected);
      } catch {
        views = [];
      }
      if (owner !== activeOwnerScopeKey() || lifetime !== getDataOwnerLifetime() || isAppSessionBoundaryPending()) {
        throw new Error('Account changed during model lookup');
      }
      const pluginRoute = pickPluginEngineRoute(preferredPluginEngine, selected, views);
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
      route = await ports.preferred(agent, selected.providerId ?? null, selected.model).catch(() => null);
    }
    if (!route) route = await ports.fallback(agent).catch(() => null);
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

  return {
    resolveRoute,
    sendProgress: ports.sendProgress,
    sessionCreated: ports.sessionCreated,
    async codex() { return ports.codex(); },
    async modelProvider(providerId: string | null, model: string) { return ports.modelProvider(providerId, model); },
    async media() { return ports.media(); },
    scanPaths() {
      return {
        userData: ports.appPath('userData'), appData: ports.appPath('appData'), dialogues: ports.dialogues(),
        readsHostHistory: ports.readsHostHistory?.() ?? true,
      };
    },
    allocateDialogueWorkspace: ports.allocateDialogueWorkspace,
  };
}
