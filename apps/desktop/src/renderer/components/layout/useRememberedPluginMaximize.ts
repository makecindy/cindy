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
  sidebarPresent: boolean;
  collapsed: boolean;
}) {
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
