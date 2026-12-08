import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { findGlobalTab, type PluginViewTabState } from '../globalTabs';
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
  const pluginFilePreviews = listEphemeralPluginFilePreviewHandoffs();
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
