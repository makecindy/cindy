import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import {
  findGlobalTab,
  getActiveGlobalTabId,
  getGlobalTabs,
  type PluginViewTabState,
} from '../globalTabs';
import type { PluginTaskTabState } from '../plugins/plugin-task';
import { browserWebviewPool } from './browserWebviewPool';
import {
  clearEphemeralPluginResourceInput,
  globalPluginResourceKey,
  listEphemeralPluginFilePreviewHandoffs,
  readEphemeralPluginFilePreviewPayload,
  taskPluginResourceKey,
} from './ephemeralPluginResourceInput';
import { getBucket, getSingleTabSnapshot, getTabSnapshot } from '../store';

export async function mergeSidebarWindowBack(
  sessionId: string | null | undefined,
  tabId?: string,
): Promise<void> {
  if (isSidebarTabWindow()) {
    if (!tabId) return;
    const snapshot = getSingleTabSnapshot(sessionId, tabId);
    const taskTab = sessionId
      ? getBucket(sessionId).tabs.find((t) => t.id === tabId)
      : undefined;
    if (taskTab?.kind === 'web-browser') {
      browserWebviewPool.release(tabId);
    }
    const pluginFilePreview = (() => {
      if (sessionId && taskTab?.kind === 'plugin-task') {
        const state = taskTab.state as PluginTaskTabState | null;
        if (state?.instanceId && state?.resourceViewId) {
          return readEphemeralPluginFilePreviewPayload({
            sessionId,
            instanceId: state.instanceId,
            resourceViewId: state.resourceViewId,
          });
        }
        return null;
      }
      if (!sessionId) {
        const globalTab = findGlobalTab(tabId);
        const state =
          globalTab?.kind === 'plugin-view'
            ? (globalTab.state as PluginViewTabState | null)
            : null;
        if (state?.instanceId && state?.resourceViewId) {
          return readEphemeralPluginFilePreviewPayload({
            sessionId: null,
            instanceId: state.instanceId,
            resourceViewId: state.resourceViewId,
          });
        }
      }
      return null;
    })();
    await window.electronAPI.sidebarTabWindow?.mergeBack?.({
      tabId,
      snapshot,
      ...(pluginFilePreview ? { pluginFilePreview } : {}),
    });
    if (pluginFilePreview) {
      clearEphemeralPluginResourceInput(
        pluginFilePreview.scope === 'task' && sessionId
          ? taskPluginResourceKey(
              sessionId,
              pluginFilePreview.instanceId,
              pluginFilePreview.resourceViewId,
            )
          : globalPluginResourceKey(
              pluginFilePreview.instanceId,
              pluginFilePreview.resourceViewId,
            ),
      );
    }
    return;
  }
  const snapshot = getTabSnapshot(sessionId);
  const liveKeys = new Set<string>();
  let activeTabKey: string | null = null;
  const activeGlobalId = typeof getActiveGlobalTabId === 'function' ? getActiveGlobalTabId() : null;
  const globalTabs = typeof getGlobalTabs === 'function' ? getGlobalTabs() : [];
  for (const globalTab of globalTabs) {
    if (globalTab.kind !== 'plugin-view') continue;
    const state = globalTab.state as PluginViewTabState | null;
    if (!state?.instanceId || !state?.resourceViewId) continue;
    const key = globalPluginResourceKey(state.instanceId, state.resourceViewId);
    liveKeys.add(key);
    if (activeGlobalId && globalTab.id === activeGlobalId) activeTabKey = key;
  }
  if (sessionId) {
    const bucket = getBucket(sessionId);
    for (const tab of bucket.tabs) {
      if (tab.kind !== 'plugin-task') continue;
      const state = tab.state as PluginTaskTabState | null;
      if (!state?.instanceId || !state?.resourceViewId) continue;
      const key = taskPluginResourceKey(sessionId, state.instanceId, state.resourceViewId);
      liveKeys.add(key);
      if (!activeTabKey && bucket.activeTabId && tab.id === bucket.activeTabId) {
        activeTabKey = key;
      }
    }
  }
  const pluginFilePreviews = listEphemeralPluginFilePreviewHandoffs({
    activeSessionId: sessionId ?? null,
    activeTabKey,
    ...(liveKeys.size > 0 ? { liveKeys } : {}),
  });
  const handoff =
    snapshot || pluginFilePreviews.length > 0
      ? {
          snapshots: snapshot ? [snapshot] : [],
          ...(pluginFilePreviews.length > 0 ? { pluginFilePreviews } : {}),
        }
      : undefined;
  await window.electronAPI.rightSidebarWindow.setDetached(false, handoff);
  for (const preview of pluginFilePreviews) {
    clearEphemeralPluginResourceInput(
      preview.scope === 'task' && preview.sessionId
        ? taskPluginResourceKey(preview.sessionId, preview.instanceId, preview.resourceViewId)
        : globalPluginResourceKey(preview.instanceId, preview.resourceViewId),
    );
  }
}
