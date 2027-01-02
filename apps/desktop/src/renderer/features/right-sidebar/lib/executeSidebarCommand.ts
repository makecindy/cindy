import { openPluginTaskTab } from './openPluginTaskTab';
import { openPluginUiView } from './openPluginUiView';
import { openMailPreview, openMailCard } from './mailPreview';
import { openMediaPreview } from './openMediaPreview';

import type { RsbWindowCommand, RsbWindowContext } from '../../../../shared/rightSidebarWindow';
import { captureSidebarSelection, getActiveGlobalTabId, requestRevealSessionTab } from '../globalTabs';
import { getTabGroup } from '../tabGroups';
import { addOrFocusSingletonTab, closeTab, ensureHydrated, getBucket } from '../store';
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

export async function executeSidebarCommand(
  command: RsbWindowCommand,
  attachedContext?: Pick<RsbWindowContext, 'sessionId' | 'deviceLinkDeviceId'>,
  isTargetCurrent?: (sessionId: string) => boolean,
): Promise<void> {
  if (command.type === 'open-plugin-view') {
    await openPluginUiView(command.instanceId, command.resourceViewId, null, command.resourceInput);
    return;
  }
  if (command.type === 'open-mail-card') {
    await openMailCard(command.sessionId, command.callId);
    return;
  }
  if (command.type === 'open-media-preview') {
    await openMediaPreview(command.sessionId, command.preview, true);
    return;
  }
  if (command.type === 'open-mail-preview') {
    await openMailPreview(command.sessionId, command.url);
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
        ...(command.pluginPreview.remoteCard ? { isCurrent: () => isTargetCurrent?.(command.sessionId) === true } : {}),
      });
    } else {
      await openUrlInSidebarBrowser(command.sessionId, command.url);
    }
    return;
  }
  if (command.type === 'open-file-browser') {
    if (command.targetKind === 'external-file') {
      await openExternalFileInSidebarFileBrowser(command.sessionId, command.absPath);
    } else if (command.targetKind === 'directory') {
      await openDirInSidebarFileBrowser(command.sessionId, command.relPath);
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
    });
    return;
  }
  const selectionCurrent = captureSidebarSelection();
  const canReveal = () => selectionCurrent() && (isTargetCurrent?.(command.sessionId) ?? true);
  if (command.type === 'toggle-review-tab') {
    const context = attachedContext ?? await window.electronAPI.rightSidebarWindow.getContext();
    if (context?.sessionId !== command.sessionId || context.deviceLinkDeviceId === undefined) return;
    await ensureHydrated(command.sessionId);
    if (!canReveal()) return;
    const bucket = getBucket(command.sessionId);
    const reviewTab = bucket.tabs.find((tab) => tab.kind === 'review');
    const hostAlreadyVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
    const globalId = getActiveGlobalTabId();
    if (reviewTab && bucket.activeTabId === reviewTab.id && hostAlreadyVisible
      && (!globalId || getTabGroup(globalId) !== getTabGroup(reviewTab.id))) {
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
