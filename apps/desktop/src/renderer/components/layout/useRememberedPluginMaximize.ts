import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import {
  findGlobalTab,
  isPluginMaximizedPlacement,
  pluginInstanceIdOfTab,
  rememberPluginMaximized,
} from '@/features/right-sidebar/globalTabs';
import { getBucket, subscribe as subscribeTabStore } from '@/features/right-sidebar/store';

interface ActivePluginTab {
  tabId: string | null;
  instanceId: string | null;
}

/**
 * 插件页签的最大化记忆:用户在侧栏里把某个插件页(任务页或全局页)最大化后,这个插件的页签
 * 下次成为侧栏当前页签(切任务、重新打开、重启后)时自动最大化;用户亲手还原则忘掉。
 *
 * 只有用户亲手点最大化 / 还原(含 Esc)才改记忆;折叠侧栏、切到非聊天页、弹出到独立窗口等
 * 自动退出不改,条件恢复后照旧最大化。Review 只在当前窗口临时记住用户折叠的同一任务页签。
 *
 * 任务页签加载完成前,Shell 会先把全局页签当作当前页签;这时不恢复,等加载完、当前页签
 * 确定后再判断,否则加载出来的内置页签会被留在最大化里、聊天区一直隐藏。
 */
export function useRememberedPluginMaximize({
  sessionId,
  maximized,
  setMaximized,
  sidebarPresent,
  collapsed,
}: {
  sessionId: string | null;
  maximized: boolean;
  setMaximized: (maximized: boolean) => void;
  /** 可用且已挂载在主布局中。 */
  sidebarPresent: boolean;
  collapsed: boolean;
}) {
  // 当前页签由 Shell 在子组件 effect 里上报,早于本 hook 的 effect;ref 同步写入,
  // 同一次提交里的恢复判断读到的就是最新页签,state 只负责触发重新判断。
  const latestRef = useRef<ActivePluginTab>({ tabId: null, instanceId: null });
  const [active, setActive] = useState<ActivePluginTab>(latestRef.current);
  const collapsedReview = useRef<{ sessionId: string; tabId: string } | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const maximizedRef = useRef(maximized);
  maximizedRef.current = maximized;
  const tabsReady = useSyncExternalStore(
    subscribeTabStore,
    () => sessionId === null || getBucket(sessionId).hydrated,
  );

  const onActiveTabChange = useCallback((tabId: string | null) => {
    const tab = tabId
      ? (findGlobalTab(tabId) ??
        getBucket(sessionIdRef.current).tabs.find((candidate) => candidate.id === tabId) ??
        null)
      : null;
    const instanceId = pluginInstanceIdOfTab(tab);
    const prev = latestRef.current;
    if (prev.tabId === tabId && prev.instanceId === instanceId) return;
    latestRef.current = { tabId, instanceId };
    setActive(latestRef.current);
  }, []);

  const toggleMaximize = useCallback(() => {
    const next = !maximizedRef.current;
    const { instanceId } = latestRef.current;
    if (instanceId) rememberPluginMaximized(instanceId, next);
    setMaximized(next);
  }, [setMaximized]);

  const exitMaximize = useCallback(() => {
    const { instanceId } = latestRef.current;
    if (instanceId) rememberPluginMaximized(instanceId, false);
    setMaximized(false);
  }, [setMaximized]);

  useEffect(() => {
    const { tabId, instanceId } = latestRef.current;
    const review = collapsedReview.current;
    if (review && (!sidebarPresent || review.sessionId !== sessionId || review.tabId !== tabId)) {
      collapsedReview.current = null;
    }
    if (!sidebarPresent || collapsed || !tabsReady) return;
    if (collapsedReview.current || (instanceId && isPluginMaximizedPlacement(instanceId))) {
      setMaximized(true);
    }
    collapsedReview.current = null;
  }, [active, sidebarPresent, collapsed, sessionId, tabsReady, setMaximized]);

  // Review only resumes this specific tab after the user hides the sidebar.
  const onUserCollapse = () => {
    const { tabId } = latestRef.current;
    collapsedReview.current =
      maximized &&
      sessionId &&
      tabId &&
      getBucket(sessionId).tabs.some((tab) => tab.id === tabId && tab.kind === 'review')
        ? { sessionId, tabId }
        : null;
    setMaximized(false);
  };

  return { onActiveTabChange, toggleMaximize, exitMaximize, onUserCollapse };
}
