import { addGlobalPluginTab, setActiveGlobalTabId } from '../globalTabs';
import {
  buildAuthorizedPluginFilePreviewInput,
  clearEphemeralPluginResourceInput,
  getEphemeralPluginInstanceRevision,
  globalPluginResourceKey,
  matchesAuthorizedPluginFilePreviewInput,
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
  options?: {
    fileOpenerAuth?: RsbPluginFileOpenerAuth;
    isCancelled?: () => boolean;
    revalidateFileOpener?: () => Promise<boolean>;
  },
): Promise<void> {
  const ghost = readInstalledGhostsSnapshot().find(ghost => installedGhostStoragePart(ghost) === instanceId);
  const view = ghost?.enabled && getApprovedGhostHostUi(ghost)?.views?.find(view => view.id === viewId);
  if (!ghost || !view) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
  const { fileOpenerAuth, isCancelled, revalidateFileOpener } = options ?? {};
  const instanceRevAtStart = getEphemeralPluginInstanceRevision(instanceId);
  if (isCancelled?.()) return;
  let effectiveInput = input;
  if (fileOpenerAuth) {
    const effectiveWorkingDir = fileOpenerAuth.workingDir ?? workingDir ?? null;
    if (!matchesAuthorizedPluginFilePreviewInput(input, fileOpenerAuth.filePath, effectiveWorkingDir)) {
      if (view.scope !== 'task') {
        clearEphemeralPluginResourceInput(globalPluginResourceKey(instanceId, viewId));
      }
      throw new Error('MCP_APP_HOST_NOT_READY');
    }
    effectiveInput = buildAuthorizedPluginFilePreviewInput(fileOpenerAuth.filePath, effectiveWorkingDir);
  }
  if (view.scope !== 'task') {
    const route = await routeSidebarCommand({
      type: 'open-plugin-view',
      instanceId,
      resourceViewId: viewId,
      ...(effectiveInput === undefined ? {} : { resourceInput: effectiveInput }),
      ...(fileOpenerAuth ? { fileOpenerAuth } : {}),
    });
    if (isCancelled?.()) return;
    if (route !== 'attached' && route !== 'routed' && route !== 'queued') throw new Error('MCP_APP_HOST_NOT_READY');
    if (route === 'attached') {
      if (fileOpenerAuth) {
        if (getEphemeralPluginInstanceRevision(instanceId) !== instanceRevAtStart) {
          clearEphemeralPluginResourceInput(globalPluginResourceKey(instanceId, viewId));
          throw new Error('MCP_APP_HOST_NOT_READY');
        }
        if (revalidateFileOpener) {
          const stillAuthorized = await revalidateFileOpener().catch(() => false);
          if (isCancelled?.()) return;
          if (!stillAuthorized || getEphemeralPluginInstanceRevision(instanceId) !== instanceRevAtStart) {
            clearEphemeralPluginResourceInput(globalPluginResourceKey(instanceId, viewId));
            throw new Error('MCP_APP_HOST_NOT_READY');
          }
        }
      }
      const tab = addGlobalPluginTab(instanceId, {
        ghost,
        resourceViewId: viewId,
        resourceInput: effectiveInput,
        ...(fileOpenerAuth
          ? {
              ephemeralResourceInput: true,
              approvalToken: fileOpenerAuth.approvalToken,
              fileOpenerAuth,
            }
          : {}),
      });
      if (!tab) throw new Error('MCP_APP_VIEW_LIMIT');
      if (fileOpenerAuth && isTabPoppedOut(tab.id) && !isTabHostedHere(tab.id)) {
        clearEphemeralPluginResourceInput(globalPluginResourceKey(instanceId, viewId));
        if (isCancelled?.()) return;
        const focus = window.electronAPI?.sidebarTabWindow?.focus;
        const delivered = typeof focus === 'function'
          ? await focus(tab.id, {
            userInitiated: true,
            pluginFilePreview: {
              instanceId,
              resourceViewId: viewId,
              scope: 'global',
              resourceInput: effectiveInput ?? {},
              fileOpenerAuth,
            },
          }).catch(() => false)
          : false;
        if (isCancelled?.()) return;
        if (delivered !== true) throw new Error('MCP_APP_HOST_NOT_READY');
        return;
      }
      if (isCancelled?.()) return;
      setActiveGlobalTabId(tab.id);
    }
    if (isCancelled?.()) return;
    if (route === 'attached' || route === 'routed') {
      requestRightSidebarVisibility('open');
    }
    return;
  }
  if (!sessionId) throw new Error('MCP_APP_TASK_REQUIRED');
  const resourceWorkingDir = getApprovedGhostHostUi(ghost)?.capabilities?.includes('context') ? workingDir : undefined;
  const opened = await openPluginTaskTab(sessionId, instanceId, {
    resourceViewId: viewId,
    resourceInput: effectiveInput,
    resourceWorkingDir,
    ...(fileOpenerAuth ? { fileOpenerAuth } : {}),
    ...(isCancelled ? { isCancelled } : {}),
    ...(revalidateFileOpener ? { revalidateFileOpener } : {}),
  });
  if (isCancelled?.()) return;
  if (!opened) throw new Error('MCP_APP_HOST_NOT_READY');
}
