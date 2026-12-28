import { getActiveGlobalTabId, requestRevealSessionTab, setActiveGlobalTabId } from '../globalTabs';
import { addTab, ensureHydrated, getBucket, patchTabState, setActiveTab } from '../store';
import type { PluginTaskTabState } from '../plugins/plugin-task';
import { getTabGroup, setGroupActiveTabId } from '../tabGroups';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { PluginViewUsageActivation } from '../../../../shared/pluginUsage';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { resolveEmbeddedSidebarTarget } from './embeddedSidebarHost';
import { requestRightSidebarVisibility } from './sidebarCommands';

export async function openPluginTaskTab(
  sessionId: string,
  instanceId: string,
  options: {
    userInitiated?: boolean;
    navigate?: boolean;
    resourceViewId?: string;
    resourceInput?: Record<string, unknown>;
    resourceWorkingDir?: string;
    usageActivation?: PluginViewUsageActivation;
    embeddedTarget?: { sessionId: string; deviceId: string | null };
  } = {},
): Promise<void> {
  const userInitiated = options.userInitiated !== false;
  const { usageActivation } = options;
  const target = options.embeddedTarget ? undefined : resolveEmbeddedSidebarTarget(sessionId);
  const hostSessionId = target?.hostSessionId ?? sessionId;
  const targetSessionId = options.embeddedTarget?.sessionId ?? (target ? sessionId : undefined);
  const targetDeviceId = options.embeddedTarget ? options.embeddedTarget.deviceId : target?.deviceId;
  const resource = {
    ...(options.resourceViewId ? { resourceViewId: options.resourceViewId } : {}),
    ...(options.resourceInput ? { resourceInput: options.resourceInput } : {}),
    ...(options.resourceWorkingDir ? { resourceWorkingDir: options.resourceWorkingDir } : {}),
    ...(targetSessionId ? { targetSessionId, targetDeviceId } : {}),
  };
  const route = await routeSidebarCommand(
    { type: 'open-plugin-task', sessionId: hostSessionId, instanceId, ...resource, ...(usageActivation ? { usageActivation } : {}),
      ...(options.navigate === true ? { navigate: true } : {}) },
    { userInitiated },
  );
  if (route === 'attached') {
    await ensureHydrated(hostSessionId);
    const bucket = getBucket(hostSessionId);
    const existing = bucket.tabs.find(
      (tab) =>
        tab.kind === 'plugin-task' &&
        (tab.state as PluginTaskTabState | null)?.instanceId === instanceId &&
        (tab.state as PluginTaskTabState | null)?.resourceViewId === options.resourceViewId &&
        ((tab.state as PluginTaskTabState | null)?.targetSessionId ?? hostSessionId) === (targetSessionId ?? sessionId) &&
        (tab.state as PluginTaskTabState | null)?.targetDeviceId === targetDeviceId,
    );
    let tabId = existing?.id;
    if (existing) {
      if (options.resourceViewId || options.resourceInput) {
        await patchTabState(hostSessionId, existing.id, state => ({
          ...(state as PluginTaskTabState),
          resourceInput: options.resourceInput ?? {},
          resourceWorkingDir: options.resourceWorkingDir,
          ...(targetSessionId ? { targetSessionId, targetDeviceId } : {}),
        }));
      }
      await setActiveTab(hostSessionId, existing.id, { userInitiated, ...(options.navigate === true ? { navigate: true } : {}) });
    } else {
      tabId = (await addTab(hostSessionId, 'plugin-task', { instanceId, ...resource } satisfies PluginTaskTabState))
        .id;
    }
    if (tabId) {
      if ((userInitiated || options.navigate === true) && !isTabPoppedOut(tabId)) {
        const groupId = getTabGroup(tabId);
        setGroupActiveTabId(groupId, hostSessionId, tabId);
        const globalTabId = getActiveGlobalTabId();
        if (globalTabId && getTabGroup(globalTabId) === groupId && !isTabPoppedOut(globalTabId)) {
          setActiveGlobalTabId(null);
        }
      }
      requestRevealSessionTab(hostSessionId, tabId);
      if (usageActivation?.kind === 'task-view' && usageActivation.instanceId === instanceId &&
          isDataOwnerPushStampCurrent(usageActivation.owner) && getBucket(hostSessionId).tabs.some(tab => tab.id === tabId)) {
        void window.electronAPI?.ghosts?.recordViewActivation?.(usageActivation).catch(() => undefined);
      }
    }
  }
  if (route === 'attached' || route === 'routed') {
    requestRightSidebarVisibility('open', { sessionId: hostSessionId, userInitiated, ...(options.navigate === true ? { navigate: true } : {}) });
  }
}
