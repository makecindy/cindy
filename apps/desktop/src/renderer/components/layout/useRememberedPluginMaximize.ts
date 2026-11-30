import { useCallback, useEffect, useRef, useState } from 'react';

import {
  findGlobalTab,
  isPluginMaximizedPlacement,
  pluginInstanceIdOfTab,
  rememberPluginMaximized,
} from '@/features/right-sidebar/globalTabs';
import { getBucket } from '@/features/right-sidebar/store';

interface ActivePluginTab {
  tabId: string | null;
  instanceId: string | null;
}

/**
 * 插件页签的最大化记忆:用户在侧栏里把某个插件页(任务页或全局页)最大化后,这个插件的页签
 * 下次成为侧栏当前页签(切任务、重新打开、重启后)时自动最大化;用户亲手还原则忘掉。
 *
 * 只有用户亲手点最大化 / 还原(含 Esc)才改记忆;折叠侧栏、切到非聊天页、弹出到独立窗口等
 * 自动退出不改,条件恢复后照旧最大化。内置页签(文件、终端、浏览器……)不参与,保持原有
 * 「临时聚焦」语义。
 */
export function useRememberedPluginMaximize({
  sessionId,
  maximized,
  setMaximized,
  canMaximize,
}: {
  sessionId: string | null;
  maximized: boolean;
  setMaximized: (maximized: boolean) => void;
  /** 侧栏此刻能否进入最大化:已展开、在场、未弹出到独立窗口。 */
  canMaximize: boolean;
}) {
  const [active, setActive] = useState<ActivePluginTab>({ tabId: null, instanceId: null });
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const activeInstanceIdRef = useRef(active.instanceId);
  activeInstanceIdRef.current = active.instanceId;
  const maximizedRef = useRef(maximized);
  maximizedRef.current = maximized;

  const onActiveTabChange = useCallback((tabId: string | null) => {
    const tab = tabId
      ? (findGlobalTab(tabId) ??
        getBucket(sessionIdRef.current).tabs.find((candidate) => candidate.id === tabId) ??
        null)
      : null;
    const instanceId = pluginInstanceIdOfTab(tab);
    setActive((prev) =>
      prev.tabId === tabId && prev.instanceId === instanceId ? prev : { tabId, instanceId },
    );
  }, []);

  const toggleMaximize = useCallback(() => {
    const next = !maximizedRef.current;
    if (activeInstanceIdRef.current) rememberPluginMaximized(activeInstanceIdRef.current, next);
    setMaximized(next);
  }, [setMaximized]);

  const exitMaximize = useCallback(() => {
    if (activeInstanceIdRef.current) rememberPluginMaximized(activeInstanceIdRef.current, false);
    setMaximized(false);
  }, [setMaximized]);

  useEffect(() => {
    if (!canMaximize || !active.instanceId) return;
    if (isPluginMaximizedPlacement(active.instanceId)) setMaximized(true);
  }, [active.tabId, active.instanceId, canMaximize, setMaximized]);

  return { onActiveTabChange, toggleMaximize, exitMaximize };
}
