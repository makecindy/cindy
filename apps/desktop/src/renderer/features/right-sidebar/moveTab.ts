import { createLogger } from '@/lib/logger';
import {
  findGlobalTab,
  isGlobalTabId,
  rememberPluginWindowPlacement,
  setActiveGlobalTabId,
  type PluginViewTabState,
} from './globalTabs';
import { requestRightSidebarVisibility } from './lib/sidebarCommands';
import { setActiveTab } from './store';
import { getTabGroup, setGroupActiveTabId, setTabGroup, type TabGroupId } from './tabGroups';

const log = createLogger('rightSidebar.moveTab');

export function moveTabToGroup(
  tabId: string,
  target: TabGroupId,
  sessionId: string | null,
): boolean {
  if (getTabGroup(tabId) === target) return false;
  setTabGroup(tabId, target);
  setGroupActiveTabId(target, sessionId, tabId);
  if (isGlobalTabId(tabId)) {
    setActiveGlobalTabId(tabId);
    const instanceId = (findGlobalTab(tabId)?.state as PluginViewTabState | null)?.instanceId;
    if (instanceId) rememberPluginWindowPlacement(instanceId, false);
  } else if (sessionId) {
    void setActiveTab(sessionId, tabId).catch((err) => {
      log.warn('activate moved tab failed', { sessionId, tabId, err });
    });
  }
  if (target === 'right') requestRightSidebarVisibility('open', { animate: true });
  return true;
}
