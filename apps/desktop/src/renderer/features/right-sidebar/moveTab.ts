/**
 * moveTabToGroup —— 把一个页签(任务页签或全局页签)搬到另一个页签组的统一入口。
 * 右键菜单「移到 …」与拖拽落点都走这里:改组归属、让它在目标组里被选中。
 * 组 pane 的出现 / 隐藏由 tabGroupPanes 按在场判定处理,这里不碰布局树。
 */

import { createLogger } from '@/lib/logger';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  hasGhostPanelsForDetach,
  prepareGhostPanelsForDetach,
} from '@/cindy-brain/ghostPanelDetach';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import {
  findGlobalTab,
  isGlobalTabId,
  rememberPluginWindowPlacement,
  setActiveGlobalTabId,
  type PluginViewTabState,
} from './globalTabs';
import {
  bumpPluginPlacementIntent,
  bumpTabPlacementIntent,
  isPluginPlacementIntentCurrent,
  isTabPlacementIntentCurrent,
} from './pluginPlacement';
import { requestRightSidebarVisibility } from './lib/sidebarCommands';
import { getBucket, setActiveTab } from './store';
import { getTabGroup, setGroupActiveTabId, setTabGroup, type TabGroupId } from './tabGroups';

const log = createLogger('rightSidebar.moveTab');
const latestMoveSeqByTab = new Map<string, number>();
let nextMoveSeq = 0;

function isTabStillMovable(
  tabId: string,
  sessionId: string | null,
  wasGlobalTab: boolean,
): boolean {
  if (isTabPoppedOut(tabId)) return false;
  if (wasGlobalTab) return Boolean(findGlobalTab(tabId));
  if (!sessionId) return false;
  return getBucket(sessionId).tabs.some((tab) => tab.id === tabId);
}

function commitMoveTabToGroup(
  tabId: string,
  target: TabGroupId,
  sessionId: string | null,
): boolean {
  if (getTabGroup(tabId) === target) return false;
  setTabGroup(tabId, target);
  setGroupActiveTabId(target, sessionId, tabId);
  if (isGlobalTabId(tabId)) {
    setActiveGlobalTabId(tabId);
    // 插件视图放回侧边栏的某一边 = 不再记它「在独立窗口里」。
    const instanceId = (findGlobalTab(tabId)?.state as PluginViewTabState | null)?.instanceId;
    if (instanceId) rememberPluginWindowPlacement(instanceId, false);
  } else if (sessionId) {
    void setActiveTab(sessionId, tabId).catch((err) => {
      log.warn('activate moved tab failed', { sessionId, tabId, err });
    });
  }
  // 搬回右侧组而右侧栏正收着:展开它,否则页签"消失"了。
  if (target === 'right') requestRightSidebarVisibility('open', { animate: true });
  return true;
}

function globalPluginInstanceIdForTab(tabId: string): string | null {
  if (!isGlobalTabId(tabId)) return null;
  const instanceId = (findGlobalTab(tabId)?.state as PluginViewTabState | null)?.instanceId;
  return typeof instanceId === 'string' && instanceId.length > 0 ? instanceId : null;
}

export function moveTabToGroup(
  tabId: string,
  target: TabGroupId,
  sessionId: string | null,
): boolean {
  const instanceId = globalPluginInstanceIdForTab(tabId);
  const bumpIntent = () =>
    instanceId ? bumpPluginPlacementIntent(instanceId) : bumpTabPlacementIntent(tabId);
  const isIntentCurrent = (intentSeq: number) =>
    instanceId
      ? isPluginPlacementIntentCurrent(instanceId, intentSeq)
      : isTabPlacementIntentCurrent(tabId, intentSeq);
  if (getTabGroup(tabId) === target) {
    // 取消正在等待中的跨组移动(例如 left -> right 握手途中又拖回 left),
    // 同时作废同实例在途的弹出意图,以用户最后一次选择为准。
    latestMoveSeqByTab.delete(tabId);
    if (!isTabPoppedOut(tabId)) {
      bumpIntent();
      if (instanceId) rememberPluginWindowPlacement(instanceId, false);
    }
    return false;
  }
  const seq = ++nextMoveSeq;
  const intentSeq = !isTabPoppedOut(tabId) ? bumpIntent() : null;
  if (instanceId && !isTabPoppedOut(tabId)) {
    rememberPluginWindowPlacement(instanceId, false);
  }
  if (!hasGhostPanelsForDetach([tabId], { reason: 'move' })) {
    latestMoveSeqByTab.delete(tabId);
    return commitMoveTabToGroup(tabId, target, sessionId);
  }
  const ownerGen = getDataOwnerGeneration();
  const wasGlobalTab = isGlobalTabId(tabId);
  latestMoveSeqByTab.set(tabId, seq);
  void (async () => {
    try {
      await prepareGhostPanelsForDetach([tabId], { reason: 'move' });
    } catch {
      // 握手异常不改变原跨组移动结果。
    }
    if (latestMoveSeqByTab.get(tabId) !== seq) return;
    latestMoveSeqByTab.delete(tabId);
    if (!isDataOwnerGenerationCurrent(ownerGen)) return;
    if (intentSeq !== null && !isIntentCurrent(intentSeq)) return;
    if (!isTabStillMovable(tabId, sessionId, wasGlobalTab)) return;
    commitMoveTabToGroup(tabId, target, sessionId);
  })();
  return true;
}
