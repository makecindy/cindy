/**
 * 主窗口「把侧边栏页签弹出到独立窗口 / 搬入已有弹出窗口」的统一出口。
 *
 * 弹出前若目标页签承载声明了 `detachHandshake: true` 的插件面板，先等待 `will-detach`
 * 存盘握手（≤1500ms）再调 `sidebarTabWindow.open`，并在 `await` 之后复核数据归属代次与
 * 页签在场态，防止切换账号/关闭页签/重复点击导致陈旧弹出。
 */

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  hasGhostPanelsForDetach,
  prepareGhostPanelsForDetach,
} from '@/cindy-brain/ghostPanelDetach';
import { topicKeyForTab } from '@/features/bots/botGroupSidebarSession';
import { createLogger } from '@/lib/logger';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import type { SidebarTabWindowContext } from '../../../../shared/sidebarTabWindow';
import {
  findGlobalTab,
  rememberPluginWindowPlacement,
  type PluginViewTabState,
} from '../globalTabs';
import {
  bumpPluginPlacementIntent,
  isPluginPlacementIntentCurrent,
} from '../pluginPlacement';
import { getBucket, getTabSnapshot } from '../store';
import { markPtyDetached } from '../plugins/terminal/lib/xtermEntries';
import { browserWebviewPool } from './browserWebviewPool';

const log = createLogger('rightSidebar.detachTab');
const detachingTabIds = new Set<string>();
const inFlightGlobalDetach = new Map<
  string,
  { intentSeq: number; ownerGen: ReturnType<typeof getDataOwnerGeneration> }
>();

export interface DetachRightSidebarTabOptions {
  tabId: string;
  sessionId: string | null;
  context: SidebarTabWindowContext;
  targetWindowId?: string;
  position?: { x: number; y: number };
}

export function detachRightSidebarTab(options: DetachRightSidebarTabOptions): void {
  const { tabId, sessionId, context, targetWindowId, position } = options;
  if (isSecondaryWindow()) return;
  const openTabWindow = window.electronAPI.sidebarTabWindow?.open;
  if (!openTabWindow) return;
  const target = {
    ...(targetWindowId ? { targetWindowId } : {}),
    ...(position ? { position } : {}),
  };

  // 全局页签(插件视图)不属于任何任务:无桶快照,也没有任务级资源要释放。
  const globalTab = findGlobalTab(tabId);
  if (globalTab) {
    // 插件视图弹过窗口:记住,下次从左侧栏入口点开直接进窗口(开成功后才记,开失败不留错误记忆)。
    const instanceId = (globalTab.state as PluginViewTabState | null)?.instanceId;
    if (instanceId) {
      const active = inFlightGlobalDetach.get(tabId);
      if (
        active !== undefined &&
        isDataOwnerGenerationCurrent(active.ownerGen) &&
        isPluginPlacementIntentCurrent(instanceId, active.intentSeq)
      ) {
        return;
      }
    } else if (detachingTabIds.has(tabId)) {
      return;
    }
    const intentSeq = instanceId ? bumpPluginPlacementIntent(instanceId) : null;
    const isIntentCurrent = () =>
      !instanceId || intentSeq === null || isPluginPlacementIntentCurrent(instanceId, intentSeq);
    const openGlobal = () => {
      void openTabWindow({ tabId, sessionId: null, context, handoff: null, ...target })
        .then(() => {
          if (instanceId && isIntentCurrent()) rememberPluginWindowPlacement(instanceId, true);
        })
        .catch((err) => {
          log.warn('pop out global sidebar tab failed', { tabId, err });
        });
    };
    if (!hasGhostPanelsForDetach([tabId], { reason: 'popout' })) {
      openGlobal();
      return;
    }
    const ownerGen = getDataOwnerGeneration();
    if (instanceId && intentSeq !== null) {
      inFlightGlobalDetach.set(tabId, { intentSeq, ownerGen });
    } else {
      detachingTabIds.add(tabId);
    }
    void (async () => {
      try {
        await prepareGhostPanelsForDetach([tabId], { reason: 'popout' }).catch(() => undefined);
        if (!isDataOwnerGenerationCurrent(ownerGen)) return;
        if (!isIntentCurrent()) return;
        if (!findGlobalTab(tabId) || isTabPoppedOut(tabId)) return;
        openGlobal();
      } finally {
        if (instanceId && intentSeq !== null) {
          if (inFlightGlobalDetach.get(tabId)?.intentSeq === intentSeq) {
            inFlightGlobalDetach.delete(tabId);
          }
        } else {
          detachingTabIds.delete(tabId);
        }
      }
    })();
    return;
  }

  if (detachingTabIds.has(tabId)) return;

  if (!sessionId) return;
  const tab = getBucket(sessionId).tabs.find((candidate) => candidate.id === tabId);
  if (!tab) return;
  const openSessionTab = () => {
    const currentTab = getBucket(sessionId).tabs.find((candidate) => candidate.id === tabId);
    if (!currentTab || isTabPoppedOut(tabId)) return;
    // 窗口真的建出来之后才释放主窗里的浏览器 webview / 标记终端已分离:
    // 开窗失败(main 抛错)时页面状态原样留在侧栏,不被销毁重载。
    const topicKey = topicKeyForTab(currentTab, sessionId);
    void openTabWindow({
      tabId,
      sessionId,
      context,
      handoff: getTabSnapshot(sessionId),
      ...(topicKey ? { topicKey } : {}),
      ...target,
    })
      .then(() => {
        if (currentTab.kind === 'web-browser') browserWebviewPool.release(tabId);
        if (currentTab.kind === 'terminal') markPtyDetached(tabId);
      })
      .catch((err) => {
        log.warn('pop out sidebar tab failed', { sessionId, tabId, err });
      });
  };
  if (!hasGhostPanelsForDetach([tabId], { reason: 'popout' })) {
    openSessionTab();
    return;
  }
  const ownerGen = getDataOwnerGeneration();
  detachingTabIds.add(tabId);
  void (async () => {
    try {
      await prepareGhostPanelsForDetach([tabId], { reason: 'popout' }).catch(() => undefined);
      if (!isDataOwnerGenerationCurrent(ownerGen)) return;
      openSessionTab();
    } finally {
      detachingTabIds.delete(tabId);
    }
  })();
}
