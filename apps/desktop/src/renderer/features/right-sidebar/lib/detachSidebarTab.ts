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
  bumpTabPlacementIntent,
  isPluginPlacementIntentCurrent,
  isTabPlacementIntentCurrent,
} from '../pluginPlacement';
import { getBucket, getTabSnapshot } from '../store';
import { markPtyDetached } from '../plugins/terminal/lib/xtermEntries';
import { browserWebviewPool } from './browserWebviewPool';

const log = createLogger('rightSidebar.detachTab');
const inFlightGlobalDetach = new Map<
  string,
  { intentSeq: number; ownerGen: ReturnType<typeof getDataOwnerGeneration> }
>();
const inFlightTabDetach = new Map<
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
    } else {
      const active = inFlightTabDetach.get(tabId);
      if (
        active !== undefined &&
        isDataOwnerGenerationCurrent(active.ownerGen) &&
        isTabPlacementIntentCurrent(tabId, active.intentSeq)
      ) {
        return;
      }
    }
    const intentSeq = instanceId
      ? bumpPluginPlacementIntent(instanceId)
      : bumpTabPlacementIntent(tabId);
    const isIntentCurrent = () =>
      instanceId
        ? isPluginPlacementIntentCurrent(instanceId, intentSeq)
        : isTabPlacementIntentCurrent(tabId, intentSeq);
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
    if (instanceId) {
      inFlightGlobalDetach.set(tabId, { intentSeq, ownerGen });
    } else {
      inFlightTabDetach.set(tabId, { intentSeq, ownerGen });
    }
    void (async () => {
      try {
        await prepareGhostPanelsForDetach([tabId], { reason: 'popout' }).catch(() => undefined);
        if (!isDataOwnerGenerationCurrent(ownerGen)) return;
        if (!isIntentCurrent()) return;
        if (!findGlobalTab(tabId) || isTabPoppedOut(tabId)) return;
        openGlobal();
      } finally {
        if (instanceId) {
          if (inFlightGlobalDetach.get(tabId)?.intentSeq === intentSeq) {
            inFlightGlobalDetach.delete(tabId);
          }
        } else if (inFlightTabDetach.get(tabId)?.intentSeq === intentSeq) {
          inFlightTabDetach.delete(tabId);
        }
      }
    })();
    return;
  }

  const activeSessionDetach = inFlightTabDetach.get(tabId);
  if (
    activeSessionDetach !== undefined &&
    isDataOwnerGenerationCurrent(activeSessionDetach.ownerGen) &&
    isTabPlacementIntentCurrent(tabId, activeSessionDetach.intentSeq)
  ) {
    return;
  }

  if (!sessionId) return;
  const tab = getBucket(sessionId).tabs.find((candidate) => candidate.id === tabId);
  if (!tab) return;
  const intentSeq = bumpTabPlacementIntent(tabId);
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
  inFlightTabDetach.set(tabId, { intentSeq, ownerGen });
  void (async () => {
    try {
      await prepareGhostPanelsForDetach([tabId], { reason: 'popout' }).catch(() => undefined);
      if (!isDataOwnerGenerationCurrent(ownerGen)) return;
      if (!isTabPlacementIntentCurrent(tabId, intentSeq)) return;
      openSessionTab();
    } finally {
      if (inFlightTabDetach.get(tabId)?.intentSeq === intentSeq) {
        inFlightTabDetach.delete(tabId);
      }
    }
  })();
}
