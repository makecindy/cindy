import { getActiveGlobalTabId, removeGlobalTab } from './globalTabs';
import { DEFAULT_TAB_GROUP } from './tabGroups';
import { getDisplayedGlobalTabs, getDisplayedSessionTabs } from './tabAvailability';
import { closeTab, getBucket } from './store';
import { isTabPinned } from './tabPins';

export function closeSidebarTabShortcut(
  sessionId: string,
  displayedTabId: string | null,
  onError: (error: unknown) => void,
): boolean {
  const globals = getDisplayedGlobalTabs();
  const activeGlobalId = getActiveGlobalTabId();
  const globalId = globals.find(tab => tab.id === activeGlobalId)?.id
    ?? globals.find(tab => tab.id === displayedTabId)?.id;
  if (globalId) {
    removeGlobalTab(globalId);
    return true;
  }
  const bucket = getBucket(sessionId);
  const tabs = getDisplayedSessionTabs(sessionId, bucket.tabs, DEFAULT_TAB_GROUP);
  const tabId = tabs.find(tab => tab.id === displayedTabId)?.id ?? tabs.find(tab => tab.id === bucket.activeTabId)?.id;
  if (!tabId) return false;
  if (!isTabPinned(sessionId, tabId)) {
    void closeTab(sessionId, tabId, { recordClosed: true }).catch(onError);
  }
  return true;
}
