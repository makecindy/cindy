import { isGlobalTabId, removeGlobalTab } from '../globalTabs';
import { closeTab, getBucket } from '../store';
import { DEFAULT_TAB_GROUP, getTabGroup, type TabGroupId } from '../tabGroups';
import { isTabPinned } from '../tabPins';

export interface DisplayedSidebarTab {
  sessionId: string | null;
  tabId: string | null;
}

export function resolveDisplayedSidebarTabId(
  displayed: DisplayedSidebarTab | null | undefined,
  sessionId: string | null,
  groupId: TabGroupId = DEFAULT_TAB_GROUP,
): string | null {
  const tabId = displayed?.tabId ?? null;
  if (!tabId) return null;
  if (getTabGroup(tabId) !== groupId) return null;
  if (isGlobalTabId(tabId)) return tabId;
  if (!sessionId || displayed?.sessionId !== sessionId) return null;
  return getBucket(sessionId).tabs.some((tab) => tab.id === tabId) ? tabId : null;
}

export function closeDisplayedSidebarTab(
  displayed: DisplayedSidebarTab | null | undefined,
  sessionId: string | null,
  onCloseError?: (err: unknown) => void,
  groupId: TabGroupId = DEFAULT_TAB_GROUP,
): boolean {
  const tabId = resolveDisplayedSidebarTabId(displayed, sessionId, groupId);
  if (!tabId) return false;
  if (isGlobalTabId(tabId)) {
    removeGlobalTab(tabId);
    return true;
  }
  if (!sessionId) return false;
  if (!isTabPinned(sessionId, tabId)) {
    void closeTab(sessionId, tabId, { recordClosed: true }).catch((err) => {
      onCloseError?.(err);
    });
  }
  return true;
}
