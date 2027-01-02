import { openPluginTaskTab } from './openPluginTaskTab';
import { openPluginUiView } from './openPluginUiView';
import { openMailPreview, openMailCard } from './mailPreview';
import { openMediaPreview } from './openMediaPreview';

import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import type { RsbWindowCommand, RsbWindowContext } from '../../../../shared/rightSidebarWindow';
import { captureSidebarSelection, getActiveGlobalTabId, getGlobalTabs, requestRevealSessionTab } from '../globalTabs';
import { buildTabAvailabilities, projectAvailableTabs } from '../tabAvailability';
import { getTabGroup } from '../tabGroups';
import { addOrFocusSingletonTab, closeTab, ensureHydrated, getBucket, refreshSessionFromDb, setActiveTab } from '../store';
import {
  closeOrcaWorkersTabAfterTeamEnd,
  ensureOrcaWorkersTab,
} from '../plugins/orca-workers/actions';
import {
  openDirInSidebarFileBrowser,
  openExternalFileInSidebarFileBrowser,
  openFileInSidebarFileBrowser,
} from './openInSidebarFileBrowser';
import { openBackgroundTasksTab } from './openBackgroundTasksTab';
import { openSubagentsTab } from './openSubagentsTab';
import { openTurnReview } from './openTurnReview';
import { openPluginPreviewInSidebar, openUrlInSidebarBrowser } from './openInSidebarBrowser';

export function isGlobalTabCoveringSessionTab(
  sessionTabId: string,
  opts: { deviceLinkDeviceId: string | null; remoteHostId?: string | null },
): boolean {
  const globalId = getActiveGlobalTabId();
  if (!globalId || getTabGroup(globalId) !== getTabGroup(sessionTabId) || isTabPoppedOut(globalId)) {
    return false;
  }
  return projectAvailableTabs(
    getGlobalTabs(),
    null,
    buildTabAvailabilities({
      installedGhosts: readInstalledGhostsSnapshot(),
      remoteHostId: opts.remoteHostId ?? null,
      deviceLinkDeviceId: opts.deviceLinkDeviceId,
    }).global,
  ).tabs.some((tab) => tab.id === globalId);
}

export async function executeSidebarCommand(
  command: RsbWindowCommand,
  attachedContext?: Pick<RsbWindowContext, 'sessionId' | 'deviceLinkDeviceId'>,
  isTargetCurrent?: (sessionId: string) => boolean,
): Promise<void> {
  if (command.type === 'open-plugin-view') {
    await openPluginUiView(command.instanceId, command.resourceViewId, null, command.resourceInput);
    return;
  }
  const host = command.type === 'open-turn-review' ? command.hostSessionId ?? command.sessionId : command.sessionId;
  const selectionCurrent = captureSidebarSelection();
  const canReveal = () => selectionCurrent() && (isTargetCurrent?.(host) ?? true);
  const revealActive = (kind: 'review' | 'file-browser') => {
    if (!canReveal()) return;
    const bucket = getBucket(host);
    const tab = bucket.tabs.find(item => item.id === bucket.activeTabId && item.kind === kind);
    if (tab) requestRevealSessionTab(host, tab.id);
  };
  if (command.type === 'open-mail-card') {
    await openMailCard(command.sessionId, command.callId, { isTargetCurrent: () => canReveal() });
    return;
  }
  if (command.type === 'open-media-preview') {
    await openMediaPreview(command.sessionId, command.preview, true);
    return;
  }
  if (command.type === 'open-mail-preview') {
    await openMailPreview(command.sessionId, command.url, { isTargetCurrent: () => canReveal() });
    return;
  }
  if (command.type === 'open-plugin-task') {
    await openPluginTaskTab(command.sessionId, command.instanceId, {
      userInitiated: command.userInitiated === true,
      ...(command.resourceViewId ? { resourceViewId: command.resourceViewId } : {}),
      ...(command.resourceWorkingDir ? { resourceWorkingDir: command.resourceWorkingDir } : {}),
      ...(command.resourceInput ? { resourceInput: command.resourceInput } : {}),
      ...(command.targetSessionId && command.targetDeviceId !== undefined
        ? { embeddedTarget: { sessionId: command.targetSessionId, deviceId: command.targetDeviceId } } : {}),
      ...(command.usageActivation ? { usageActivation: command.usageActivation } : {}),
    });
    return;
  }
  if (command.type === 'open-web-browser') {
    if (command.pluginPreview) {
      await openPluginPreviewInSidebar(command.sessionId, command.url, command.pluginPreview, {
        forwarded: true,
        isRevealCurrent: () => canReveal(),
        ...(command.pluginPreview.remoteCard ? { isCurrent: () => isTargetCurrent?.(command.sessionId) === true } : {}),
      });
    } else {
      await openUrlInSidebarBrowser(command.sessionId, command.url, {
        isRevealCurrent: () => canReveal(),
      });
    }
    return;
  }
  if (command.type === 'open-file-browser') {
    if (command.targetKind === 'external-file') {
      await openExternalFileInSidebarFileBrowser(command.sessionId, command.absPath);
    } else if (command.targetKind === 'directory') {
      await openDirInSidebarFileBrowser(command.sessionId, command.relPath);
      revealActive('file-browser');
    } else {
      await openFileInSidebarFileBrowser(command.sessionId, command.relPath);
    }
    return;
  }
  if (command.type === 'ensure-orca-workers-tab') {
    await ensureOrcaWorkersTab(command.sessionId, {
      focusWorkerSessionId: command.focusWorkerSessionId,
      searchJump: command.searchJump,
      focusTab: command.focusTab === true,
    });
    return;
  }
  if (command.type === 'close-orca-workers-tab') {
    await closeOrcaWorkersTabAfterTeamEnd(command.sessionId);
    return;
  }
  if (command.type === 'open-background-tasks-tab') {
    await openBackgroundTasksTab(command.sessionId, {
      ...(command.focusTaskId ? { focusTaskId: command.focusTaskId } : {}),
      ...(command.focusTaskKind ? { focusTaskKind: command.focusTaskKind } : {}),
      ...(command.focusTaskTitle ? { focusTaskTitle: command.focusTaskTitle } : {}),
      ...(command.focusTaskCommand ? { focusTaskCommand: command.focusTaskCommand } : {}),
      isTargetCurrent: () => canReveal(),
    });
    return;
  }
  if (command.type === 'open-subagents-tab') {
    await openSubagentsTab(command.sessionId, {
      ...(command.focusRunId && command.focusProvider
        ? { focusRunId: command.focusRunId, focusProvider: command.focusProvider }
        : {}),
      focusTab: command.focusTab !== false,
      revealSidebar: command.revealSidebar !== false,
      userInitiated: false,
    });
    return;
  }
  if (command.type === 'open-turn-review') {
    await openTurnReview(command.sessionId, command.changeSetIds, {
      selectedDiffId: command.selectedDiffId ?? null,
      selectedPath: command.selectedPath ?? null,
      requestNonce: command.requestNonce,
      hostSessionId: command.hostSessionId ?? null,
      isTargetCurrent: () => canReveal(),
    });
    return;
  }
  if (command.type === 'reveal-session-tab') {
    await ensureHydrated(command.sessionId);
    if (!canReveal()) return;
    if (!getBucket(command.sessionId).tabs.some((tab) => tab.id === command.tabId)) {
      await refreshSessionFromDb(command.sessionId);
    }
    if (canReveal() && getBucket(command.sessionId).tabs.some((tab) => tab.id === command.tabId)) {
      await setActiveTab(command.sessionId, command.tabId);
      if (canReveal()) requestRevealSessionTab(command.sessionId, command.tabId);
    }
    return;
  }
  if (command.type === 'toggle-review-tab') {
    const context = attachedContext ?? await window.electronAPI.rightSidebarWindow.getContext();
    if (context?.sessionId !== command.sessionId || context.deviceLinkDeviceId === undefined) return;
    await ensureHydrated(command.sessionId);
    if (!canReveal()) return;
    const bucket = getBucket(command.sessionId);
    const reviewTab = bucket.tabs.find((tab) => tab.kind === 'review');
    const hostAlreadyVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
    const globalCoversReview = Boolean(
      reviewTab && isGlobalTabCoveringSessionTab(reviewTab.id, { deviceLinkDeviceId: context.deviceLinkDeviceId }),
    );
    if (reviewTab && bucket.activeTabId === reviewTab.id && hostAlreadyVisible && !globalCoversReview) {
      await closeTab(command.sessionId, reviewTab.id);
      return;
    }
    const tab = await addOrFocusSingletonTab(command.sessionId, 'review', null);
    if (canReveal()) requestRevealSessionTab(command.sessionId, tab.id);
    return;
  }
  await ensureHydrated(command.sessionId);
  if (!canReveal()) return;
  const tab = await addOrFocusSingletonTab(command.sessionId, 'terminal');
  if (canReveal()) requestRevealSessionTab(command.sessionId, tab.id);
}
