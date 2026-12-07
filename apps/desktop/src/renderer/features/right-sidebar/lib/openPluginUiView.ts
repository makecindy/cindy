import { addGlobalPluginTab, setActiveGlobalTabId } from '../globalTabs';
import {
  clearEphemeralPluginResourceInput,
  globalPluginResourceKey,
} from './ephemeralPluginResourceInput';
import { openPluginTaskTab } from './openPluginTaskTab';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { routeSidebarCommand } from './detachedSidebarRouting';
import { isTabHostedHere } from './tabHosting';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import { getApprovedGhostHostUi } from '../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import type { RsbPluginFileOpenerAuth } from '../../../../shared/rightSidebarWindow';

/** Named resources use existing global/task tab owners and stable identity. */
export async function openPluginUiView(
  instanceId: string,
  viewId: string,
  sessionId: string | null,
  input?: Record<string, unknown>,
  workingDir?: string,
  options?: { fileOpenerAuth?: RsbPluginFileOpenerAuth },
): Promise<void> {
  const ghost = readInstalledGhostsSnapshot().find(ghost => installedGhostStoragePart(ghost) === instanceId);
  const view = ghost?.enabled && getApprovedGhostHostUi(ghost)?.views?.find(view => view.id === viewId);
  if (!ghost || !view) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  const fileOpenerAuth = options?.fileOpenerAuth;
  if (view.scope !== 'task') {
    const route = await routeSidebarCommand({
      type: 'open-plugin-view',
      instanceId,
      resourceViewId: viewId,
      ...(input === undefined ? {} : { resourceInput: input }),
      ...(fileOpenerAuth ? { fileOpenerAuth } : {}),
    });
    if (route !== 'attached' && route !== 'routed' && route !== 'queued') throw new Error('MCP_APP_HOST_NOT_READY');
    if (route === 'attached') {
      const tab = addGlobalPluginTab(instanceId, {
        ghost,
        resourceViewId: viewId,
        resourceInput: input,
        ...(fileOpenerAuth
          ? { ephemeralResourceInput: true, approvalToken: fileOpenerAuth.approvalToken }
          : {}),
      });
      if (!tab) throw new Error('MCP_APP_VIEW_LIMIT');
      if (fileOpenerAuth && isTabPoppedOut(tab.id) && !isTabHostedHere(tab.id)) {
        clearEphemeralPluginResourceInput(globalPluginResourceKey(instanceId, viewId));
        const focus = window.electronAPI?.sidebarTabWindow?.focus;
        const delivered = typeof focus === 'function'
          ? await focus(tab.id, {
            userInitiated: true,
            pluginFilePreview: {
              instanceId,
              resourceViewId: viewId,
              scope: 'global',
              resourceInput: input ?? {},
              fileOpenerAuth,
            },
          }).catch(() => false)
          : false;
        if (delivered !== true) throw new Error('MCP_APP_HOST_NOT_READY');
        return;
      }
      setActiveGlobalTabId(tab.id);
    }
    if (route === 'attached' || route === 'routed') {
      requestRightSidebarVisibility('open');
    }
    return;
  }
  if (!sessionId) throw new Error('MCP_APP_TASK_REQUIRED');
  const resourceWorkingDir = getApprovedGhostHostUi(ghost)?.capabilities?.includes('context') ? workingDir : undefined;
  const opened = await openPluginTaskTab(sessionId, instanceId, {
    resourceViewId: viewId,
    resourceInput: input,
    resourceWorkingDir,
    ...(fileOpenerAuth ? { fileOpenerAuth } : {}),
  });
  if (!opened) throw new Error('MCP_APP_HOST_NOT_READY');
}
