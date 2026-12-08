import { getActiveGlobalTabId, requestRevealSessionTab, setActiveGlobalTabId } from '../globalTabs';
import { addTab, ensureHydrated, getBucket, patchTabState, setActiveTab } from '../store';
import type { PluginTaskTabState } from '../plugins/plugin-task';
import { getTabGroup, setGroupActiveTabId } from '../tabGroups';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { isDataOwnerPushStampCurrent } from '@/contexts/dataOwnerGeneration';
import type { PluginViewUsageActivation } from '../../../../shared/pluginUsage';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { requestRightSidebarVisibility } from './sidebarCommands';

export async function openPluginTaskTab(
  sessionId: string,
  instanceId: string,
  options: {
    userInitiated?: boolean;
    resourceViewId?: string;
    resourceInput?: Record<string, unknown>;
    resourceWorkingDir?: string;
    usageActivation?: PluginViewUsageActivation;
  } = {},
): Promise<void> {
  const userInitiated = options.userInitiated !== false;
  const { usageActivation } = options;
  const resource = {
    ...(options.resourceViewId ? { resourceViewId: options.resourceViewId } : {}),
    ...(options.resourceInput ? { resourceInput: options.resourceInput } : {}),
    ...(options.resourceWorkingDir ? { resourceWorkingDir: options.resourceWorkingDir } : {}),
  };
  const route = await routeSidebarCommand(
    { type: 'open-plugin-task', sessionId, instanceId, ...resource, ...(usageActivation ? { usageActivation } : {}) },
    { userInitiated },
  );
  if (route === 'attached') {
    await ensureHydrated(sessionId);
    const bucket = getBucket(sessionId);
    const existing = bucket.tabs.find(
      (tab) =>
        tab.kind === 'plugin-task' &&
        (tab.state as PluginTaskTabState | null)?.instanceId === instanceId &&
        (tab.state as PluginTaskTabState | null)?.resourceViewId === options.resourceViewId,
    );
    let tabId = existing?.id;
    if (existing) {
      if (options.resourceViewId || options.resourceInput) {
        await patchTabState(sessionId, existing.id, state => ({ ...(state as PluginTaskTabState), resourceInput: options.resourceInput ?? {}, resourceWorkingDir: options.resourceWorkingDir }));
      }
      await setActiveTab(sessionId, existing.id, { userInitiated });
    } else {
      tabId = (await addTab(sessionId, 'plugin-task', { instanceId, ...resource } satisfies PluginTaskTabState))
        .id;
    }
    if (tabId) {
      if (userInitiated && !isTabPoppedOut(tabId)) {
        const groupId = getTabGroup(tabId);
        setGroupActiveTabId(groupId, sessionId, tabId);
        const globalTabId = getActiveGlobalTabId();
        if (globalTabId && getTabGroup(globalTabId) === groupId && !isTabPoppedOut(globalTabId)) {
          setActiveGlobalTabId(null);
        }
      }
      requestRevealSessionTab(sessionId, tabId);
      if (usageActivation?.kind === 'task-view' && usageActivation.instanceId === instanceId &&
          isDataOwnerPushStampCurrent(usageActivation.owner) && getBucket(sessionId).tabs.some(tab => tab.id === tabId)) {
        void window.electronAPI?.ghosts?.recordViewActivation?.(usageActivation).catch(() => undefined);
      }
    }
  }
  if (route === 'attached' || route === 'routed') {
    requestRightSidebarVisibility('open', { sessionId, userInitiated });
  }
}
