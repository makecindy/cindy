import { DockedSidebarChromeSpacer } from '@/components/layout/DockedSidebarChromeSpacer';
import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { createLogger } from '@/lib/logger';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { CINDY_MAKE_ENABLED } from '@cindy/maker-shared/cindy-make-feature';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { useMacFullscreen } from '@/hooks/useMacFullscreen';
import { RightSidebarDetach } from '@/components/layout/RightSidebarDetach';
import { RightSidebarMaximize } from '@/components/layout/RightSidebarMaximize';
import { RightSidebarToggle } from '@/components/layout/RightSidebarToggle';
import { CHROME_ACTIONS_GEOMETRY } from '@/components/layout/chromeActionsGeometry';
import { TabBar, TabStrip, TabTitleLabel, type PopoutWindowOption } from './TabBar';
import { TabGroupHostProvider, useTabGroupHost } from './tabGroupHost';
import { EmptyState } from './EmptyState';
import { BrowserPaneContext, BrowserSplitDivider, useBrowserSplit, type BrowserPane } from './BrowserSplit';
import { getTabKind, hydrateTabState, isTabKindDetachable } from './registry';
import {
  addOrFocusSingletonTab,
  addTab,
  closeTab,
  ensureHydrated,
  getBucket,
  patchTabState,
  reorderTabs,
  setActiveTab,
  setTabCloseInterceptor,
  subscribe,
} from './store';
import type { TabKindHostContext, TabKindId, TabState } from './types';
import './plugins';
import { initRsbBrowserBridge } from './lib/rsbBrowserBridge';
import { initPopupRouter, setPopupFallbackSession } from './lib/popupRouter';
import { triggerReopenClosedSidebarTab } from './lib/reopenClosedSidebarTab';
import { TabBodyErrorBoundary } from './TabBodyErrorBoundary';
import { useRetainedPluginTaskHosts } from './hooks/useRetainedPluginTaskHosts';
import { useRetainedBrowserTabHosts } from './hooks/useRetainedBrowserTabHosts';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { acceptPluginViewIntent, capturePluginViewIntent } from '@/cindy-brain/pluginViewUsage';
import { findInstalledGhostByInstanceId } from '../../../shared/pluginIdentity';
import { useTabCreationMenu } from './lib/useTabCreationMenu';
import { supersedeDmThreadOpen } from './lib/dmThreadOpenIntent';
import { openGroupThreadListTab } from './lib/openTopicTab';
import { groupIdFromBotGroupSidebarSessionId } from '@/features/bots/botGroupSidebarSession';
import { GroupThreadEditProvider } from '@/features/bots/BotGroupMessageEditState';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  isTabPoppedOut,
  summarizeSidebarTabWindows,
  useSidebarTabWindowsState,
} from '@/lib/sidebarTabWindowState';
import { getHostedTabIds } from './lib/tabHosting';
import {
  isGlobalTabId,
  removeGlobalTab,
  setActiveGlobalTabId,
  subscribeRevealSessionTab,
  useActiveGlobalTabId,
  useGlobalTabs,
} from './globalTabs';
import {
  buildTabAvailabilities,
  mergeAvailableTabOrder,
  projectAvailableTabs,
} from './tabAvailability';
import { moveTabToGroup } from './moveTab';
import {
  DEFAULT_TAB_GROUP,
  getGroupActiveTabId,
  getTabGroup,
  setGroupActiveTabId,
  tabGroupOf,
  subscribeTabGroups,
  useTabGroupAssignments,
  type TabGroupId,
} from './tabGroups';

const log = createLogger('rightSidebar.shell');
const subscribeGroupActive = (cb: () => void) => subscribeTabGroups(cb);
const EMPTY_TAB_ID_SET = new Set<string>();

function selectPinnedTabIds(
  tabIds: ReadonlySet<string>,
  pinnedTabIds: ReadonlySet<string>,
): Set<string> {
  return new Set([...tabIds].filter((tabId) => pinnedTabIds.has(tabId)));
}
const MAC_HEADER_ACTION_SPACER_PX = 36;
type RightTabDirection = 'prev' | 'next';

interface RightSidebarShellProps {
  groupId?: TabGroupId;
  sessionId: string | null;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
  shellVisible?: boolean;
  showCreationShortcuts?: boolean;
  isMac: boolean;
  unifiedTopbar?: boolean;
  onCloseSidebar?: () => void;
  onShowSidebar?: () => void;
  onMaximize?: () => void;
  isMaximized?: boolean;
  reserveLeftChromeActions?: boolean;
  railChromeActionsHitHole?: boolean;
  onDetachTab?: (tabId: string, targetWindowId?: string) => void;
  hostedTabIds?: ReadonlySet<string>;
  onMergeBackTab?: (tabId: string) => void;
  onTabCreated?: (tabId: string) => void;
  onActiveTabChange?: (tabId: string | null) => void;
  topbarLeading?: ReactNode;
  topbarTrailing?: ReactNode;
  chromeWindowDrag?: boolean;
  panelSide?: 'left' | 'right';
  onAllTabsClosed?: () => void;
}

export const RightSidebarShell = memo(function RightSidebarShell({
  groupId = DEFAULT_TAB_GROUP,
  sessionId,
  workdir,
  remoteHostId,
  deviceLinkDeviceId,
  subagentsAvailable,
  shellVisible = true,
  showCreationShortcuts,
  isMac,
  unifiedTopbar = false,
  onCloseSidebar,
  onShowSidebar,
  onMaximize,
  isMaximized,
  onDetachTab,
  hostedTabIds,
  onMergeBackTab,
  onTabCreated,
  onActiveTabChange,
  topbarLeading,
  topbarTrailing,
  chromeWindowDrag = true,
  panelSide = 'right',
  onAllTabsClosed,
  reserveLeftChromeActions = false,
  railChromeActionsHitHole = false,
}: RightSidebarShellProps) {
  const soloMode = hostedTabIds !== undefined;
  const isPrimaryGroup = groupId === DEFAULT_TAB_GROUP && !soloMode;
  const { isFullscreen } = useMacFullscreen();
  const chromeActionsLeft =
    isMac && !isFullscreen
      ? CHROME_ACTIONS_GEOMETRY.macTrafficLightLeft
      : CHROME_ACTIONS_GEOMETRY.defaultLeft;
  const leftChromeActionsSpacerWidth =
    unifiedTopbar && reserveLeftChromeActions
      ? chromeActionsLeft + CHROME_ACTIONS_GEOMETRY.clusterWidth
      : 0;
  const railChromeActionsSpacerWidth =
    unifiedTopbar && !isFullscreen && railChromeActionsHitHole
      ? CHROME_ACTIONS_GEOMETRY.clusterWidth
      : 0;
  const { t } = useTranslation();
  const installedGhosts = useInstalledGhosts();
  const poppedOutTabs = useSidebarTabWindowsState();

  useEffect(() => {
    initRsbBrowserBridge();
  }, []);

  const subscribeBucket = useCallback(
    (onChange: () => void) =>
      subscribe((changedSessionId) => {
        if (changedSessionId === sessionId) onChange();
      }),
    [sessionId],
  );
  const getBucketSnapshot = useCallback(() => getBucket(sessionId), [sessionId]);
  const bucket = useSyncExternalStore(subscribeBucket, getBucketSnapshot);
  const globalTabs = useGlobalTabs();
  const activeGlobalTabId = useActiveGlobalTabId();
  const groupAssignments = useTabGroupAssignments();
  const groupActiveVersion = useSyncExternalStore(
    subscribeGroupActive,
    () => getGroupActiveTabId(groupId, sessionId),
  );
  const contentReady = bucket.hydrated || sessionId === null;
  const hiddenTabIds = useMemo<ReadonlySet<string> | undefined>(() => {
    if (hostedTabIds) {
      return new Set(
        [...globalTabs, ...bucket.tabs].map((tab) => tab.id).filter((id) => !hostedTabIds.has(id)),
      );
    }
    const ids = Object.keys(poppedOutTabs);
    return ids.length > 0 ? new Set(ids) : undefined;
  }, [bucket.tabs, globalTabs, hostedTabIds, poppedOutTabs]);
  const previousShellVisibleRef = useRef(shellVisible);
  const subagentsEligibilityKnown = typeof subagentsAvailable === 'boolean';
  const subagentsEnabled = subagentsAvailable === true;

  useEffect(() => {
    if (soloMode || !isPrimaryGroup) {
    } else if (shellVisible) {
      void window.electronAPI?.rsbBrowserBridge
        ?.setActiveSession({ sessionId })
        .catch(() => undefined);
    } else if (previousShellVisibleRef.current) {
      void window.electronAPI?.rsbBrowserBridge
        ?.setActiveSession({ sessionId: null })
        .catch(() => undefined);
    }
    previousShellVisibleRef.current = shellVisible;
    if (!sessionId) return;
    void ensureHydrated(sessionId).catch((err) => {
      log.error('ensureHydrated failed', { sessionId, err });
    });
  }, [isPrimaryGroup, sessionId, shellVisible, soloMode]);

  const availabilities = useMemo(
    () =>
      buildTabAvailabilities({
        installedGhosts,
        remoteHostId,
        deviceLinkDeviceId,
        subagentsAvailable,
        hiddenTabIds,
      }),
    [deviceLinkDeviceId, hiddenTabIds, installedGhosts, remoteHostId, subagentsAvailable],
  );
  const tabAvailability = availabilities.session;
  const projectedTabs = useMemo(
    () => projectAvailableTabs(bucket.tabs, bucket.activeTabId, tabAvailability),
    [bucket.activeTabId, bucket.tabs, tabAvailability],
  );
  const allPinnedTabs = useMemo(
    () => projectAvailableTabs(globalTabs, null, availabilities.global).tabs,
    [availabilities.global, globalTabs],
  );
  const inGroup = useCallback(
    (tabId: string) => soloMode || tabGroupOf(groupAssignments, tabId) === groupId,
    [groupAssignments, groupId, soloMode],
  );
  const pinnedTabs = useMemo(
    () => allPinnedTabs.filter((tab) => inGroup(tab.id)),
    [allPinnedTabs, inGroup],
  );
  const sessionTabs = useMemo(
    () => projectedTabs.tabs.filter((tab) => inGroup(tab.id)),
    [inGroup, projectedTabs.tabs],
  );
  const firstTaskTab = projectedTabs.tabs[0];
  const passiveGroup = bucket.activeTabId === null && firstTaskTab?.kind === 'subagents'
    ? tabGroupOf(groupAssignments, firstTaskTab.id)
    : null;
  const keepGlobalPage = passiveGroup !== null &&
    allPinnedTabs.some((tab) => tabGroupOf(groupAssignments, tab.id) === passiveGroup);
  const sessionActiveTabId = keepGlobalPage ? null : projectedTabs.activeTabId;
  const tabs = useMemo(() => [...pinnedTabs, ...sessionTabs], [pinnedTabs, sessionTabs]);
  const groupRememberedActiveId = groupActiveVersion;
  const defaultTab = keepGlobalPage && passiveGroup === groupId
    ? pinnedTabs[0]
    : sessionTabs[0] ?? pinnedTabs[0];
  const [hostedActiveTabId, setHostedActiveTabId] = useState<string | null>(null);
  const activeTabId = soloMode
    ? hostedActiveTabId && tabs.some((tab) => tab.id === hostedActiveTabId)
      ? hostedActiveTabId
      : (tabs.at(-1)?.id ?? null)
    : activeGlobalTabId && pinnedTabs.some((tab) => tab.id === activeGlobalTabId)
      ? activeGlobalTabId
      : sessionActiveTabId && sessionTabs.some((tab) => tab.id === sessionActiveTabId)
        ? sessionActiveTabId
        : groupRememberedActiveId && tabs.some((tab) => tab.id === groupRememberedActiveId)
          ? groupRememberedActiveId
          : (defaultTab?.id ?? null);

  useEffect(() => {
    onActiveTabChange?.(activeTabId);
  }, [activeTabId, onActiveTabChange]);

  const [deferredMountState, setDeferredMountState] = useState<{
    sessionId: string | null;
    tabIds: Set<string>;
  }>(() => ({ sessionId: null, tabIds: new Set() }));
  const pinnedTabIds = useMemo(() => new Set(pinnedTabs.map((tab) => tab.id)), [pinnedTabs]);
  const deferredMountedTabIds = useMemo(() => {
    if (deferredMountState.sessionId === sessionId) return deferredMountState.tabIds;
    const kept = selectPinnedTabIds(deferredMountState.tabIds, pinnedTabIds);
    return kept.size > 0 ? kept : EMPTY_TAB_ID_SET;
  }, [deferredMountState, pinnedTabIds, sessionId]);

  const groupThreadTabIds = useMemo(
    () => new Set(tabs.filter((tab) => tab.kind === 'group-thread').map((tab) => tab.id)),
    [tabs],
  );
  useEffect(() => {
    setDeferredMountState((previous) => {
      const next = previous.sessionId !== sessionId
        ? selectPinnedTabIds(previous.tabIds, pinnedTabIds)
        : new Set(previous.tabIds);
      if (activeTabId) {
        next.delete(activeTabId);
        next.add(activeTabId);
      }
      const mountedGroupThreads = [...next].filter((tabId) => groupThreadTabIds.has(tabId));
      let excess = mountedGroupThreads.length - 3;
      if (excess > 0) {
        for (const tabId of mountedGroupThreads) {
          if (excess <= 0) break;
          if (tabId === activeTabId || pinnedTabIds.has(tabId)) continue;
          next.delete(tabId);
          excess -= 1;
        }
      }
      if (
        previous.sessionId === sessionId
        && next.size === previous.tabIds.size
        && [...next].every((tabId, index) => [...previous.tabIds][index] === tabId)
      ) {
        return previous;
      }
      return { sessionId, tabIds: next };
    });
  }, [activeTabId, groupThreadTabIds, pinnedTabIds, sessionId]);

  useEffect(() => {
    if (!shellVisible || !bucket.hydrated || !sessionId) return;
    const pendingTabIds = tabs
      .filter((tab) => tab.kind !== 'plugin-task' && tab.kind !== 'group-thread' && tab.kind !== 'group-thread-list' && tab.kind !== 'dm-thread')
      .map((tab) => tab.id)
      .filter((tabId) => tabId !== activeTabId && !deferredMountedTabIds.has(tabId));
    if (pendingTabIds.length === 0) return;

    let cancelled = false;
    let idleId: number | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let nextIndex = 0;
    const scheduleNext = () => {
      if (cancelled || nextIndex >= pendingTabIds.length) return;
      const mountNext = () => {
        if (cancelled) return;
        const tabId = pendingTabIds[nextIndex++];
        setDeferredMountState((previous) => {
          if (previous.sessionId !== sessionId || previous.tabIds.has(tabId)) return previous;
          const next = new Set(previous.tabIds);
          next.add(tabId);
          return { sessionId, tabIds: next };
        });
        scheduleNext();
      };
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(mountNext, { timeout: 1000 });
      } else {
        timeoutId = setTimeout(mountNext, 32);
      }
    };
    scheduleNext();
    return () => {
      cancelled = true;
      if (idleId !== null) window.cancelIdleCallback(idleId);
      if (timeoutId !== null) clearTimeout(timeoutId);
    };
  }, [activeTabId, bucket.hydrated, deferredMountedTabIds, sessionId, shellVisible, tabs]);

  useEffect(() => {
    if (soloMode || !isPrimaryGroup || !subagentsEligibilityKnown) return;
    if (!bucket.hydrated || !sessionId || bucket.activeTabId === sessionActiveTabId) return;
    void setActiveTab(sessionId, sessionActiveTabId).catch((err) => {
      log.error('unavailable active-tab reconciliation failed', {
        sessionId,
        activeTabId: sessionActiveTabId,
        err,
      });
    });
  }, [
    sessionActiveTabId,
    bucket.activeTabId,
    bucket.hydrated,
    isPrimaryGroup,
    sessionId,
    soloMode,
    subagentsEligibilityKnown,
  ]);

  const prevTabCountRef = useRef<number | null>(null);
  useEffect(() => {
    prevTabCountRef.current = null;
  }, [sessionId]);

  const hiddenOnlyCollapseRef = useRef<string | null>(null);
  useEffect(() => {
    if (!shellVisible) {
      hiddenOnlyCollapseRef.current = null;
      return;
    }
    const shouldCollapse =
      bucket.hydrated &&
      bucket.tabs.length > 0 &&
      tabs.length === 0 &&
      prevTabCountRef.current === null;
    if (!shouldCollapse || !sessionId) {
      hiddenOnlyCollapseRef.current = null;
      return;
    }
    if (hiddenOnlyCollapseRef.current === sessionId) return;
    hiddenOnlyCollapseRef.current = sessionId;
    onAllTabsClosed?.();
  }, [
    bucket.hydrated,
    bucket.tabs,
    onAllTabsClosed,
    sessionId,
    shellVisible,
    tabs.length,
  ]);

  useEffect(() => {
    if (soloMode || !isPrimaryGroup || !bucket.hydrated || !sessionId) return;
    const legacyGhostTabs = bucket.tabs.filter((tab) =>
      tab.kind.startsWith('ghost:') ||
      tab.kind === ('bot-delegations' as TabKindId) ||
      tab.kind === ('bot-artifacts' as TabKindId) ||
      tab.kind === ('bot-workbench' as TabKindId) ||
      tab.kind === ('routines' as TabKindId),
    );
    if (legacyGhostTabs.length === 0) return;
    void (async () => {
      for (const tab of legacyGhostTabs) {
        try {
          await closeTab(sessionId, tab.id);
        } catch (err) {
          log.error('legacy ghost tab prune failed', { sessionId, tabId: tab.id, err });
        }
      }
    })();
  }, [bucket.hydrated, bucket.tabs, isPrimaryGroup, sessionId, soloMode]);

  useEffect(() => {
    if (!contentReady) return;
    const prev = prevTabCountRef.current;
    prevTabCountRef.current = tabs.length;
    if (prev !== null && prev > 0 && tabs.length === 0) {
      onAllTabsClosed?.();
    }
  }, [contentReady, tabs.length, onAllTabsClosed]);

  const handleAdd = useCallback(
    (kind: TabKindId) => {
      if (kind === 'cindy-make' && !CINDY_MAKE_ENABLED) {
        log.warn('handleAdd ignored: Cindy Make is disabled');
        return;
      }
      if (!sessionId) {
        log.warn('handleAdd ignored: sessionId is null', { kind });
        return;
      }

      if (kind === 'subagents' && !subagentsEnabled) {
        log.warn('handleAdd ignored: Subagents surface is unavailable for this harness');
        return;
      }
      if (kind === 'group-thread-list') {
        const groupIdForList = groupIdFromBotGroupSidebarSessionId(sessionId);
        if (groupIdForList) {
          void openGroupThreadListTab({ groupId: groupIdForList }).catch((err) => {
            log.error('handleAdd group-thread-list failed', { sessionId, err });
          });
          return;
        }
      }
      const plugin = getTabKind(kind);
      const initialState = plugin ? plugin.defaultState() : null;
      const isSingleton = plugin?.menu?.singleton === true;
      if (soloMode && isSingleton) {
        const existing = tabs.find((tab) => tab.kind === kind);
        if (existing) {
          setHostedActiveTabId(existing.id);
          return;
        }
      }
      const addOpts = soloMode
        ? {
            onOptimisticAdd: (tabId: string) => {
              setHostedActiveTabId(tabId);
              onTabCreated?.(tabId);
            },
          }
        : isPrimaryGroup
          ? undefined
          : { groupId };
      const action = isSingleton
        ? addOrFocusSingletonTab(sessionId, kind, initialState, addOpts)
        : addTab(sessionId, kind, initialState, addOpts);
      void action.catch((err) => {
        toast.error(
          t(
            mapIpcErrorToI18nKey(err, {
              fallback: 'rightSidebar.tabs.addFailed',
            }),
          ),
        );
        log.error('handleAdd failed', { sessionId, kind, err });
      });
    },
    [groupId, isPrimaryGroup, onTabCreated, sessionId, soloMode, subagentsEnabled, t, tabs],
  );

  const handleGlobalTabSelected = useCallback(
    (tabId: string, existed: boolean) => {
      if (existed && tabs.some((tab) => tab.id === tabId)) {
        setHostedActiveTabId(tabId);
        return;
      }
      if (existed && isTabPoppedOut(tabId)) {
        void window.electronAPI?.sidebarTabWindow
          ?.focus(tabId)
          .catch((err) => log.warn('focus plugin tab window failed', { tabId, err }));
        return;
      }
      setHostedActiveTabId(tabId);
      onTabCreated?.(tabId);
    },
    [onTabCreated, tabs],
  );

  const creationMenu = useTabCreationMenu({
    sessionId, subagentsAvailable: subagentsEnabled, onSelect: handleAdd,
    reviewAvailable: tabAvailability.reviewAvailable,
    showCreationShortcuts: showCreationShortcuts && isPrimaryGroup,
    existingTabs: bucket.tabs,
    sideChatPlacement: soloMode
      ? { onOptimisticAdd: (tabId) => { setHostedActiveTabId(tabId); onTabCreated?.(tabId); } }
      : isPrimaryGroup ? undefined : { groupId },
  });

  const split = useBrowserSplit(isPrimaryGroup ? sessionId : null, sessionTabs, activeTabId, bucket.hydrated);
  const pair = split.pair;
  const handleClose = useCallback(
    (tabId: string) => {
      if (isGlobalTabId(tabId)) {
        removeGlobalTab(tabId);
        return;
      }
      if (!sessionId) return;
      const activateAfterClose = tabId === pair?.top ? pair.bottom : tabId === pair?.bottom ? pair.top : undefined;
      void closeTab(sessionId, tabId, { recordClosed: !soloMode, activateAfterClose }).catch((err) => {
        log.error('handleClose failed', { sessionId, tabId, err });
      });
    },
    [pair, sessionId, soloMode],
  );

  const handleActivate = useCallback(
    (tabId: string) => {
      supersedeDmThreadOpen();
      const selection = tabId === activeTabId ? undefined : tabs.find(tab => tab.id === tabId);
      const kind = selection?.kind === 'plugin-view' ? 'panel'
        : selection?.kind === 'plugin-task' && !deviceLinkDeviceId && !remoteHostId ? 'task-view' : undefined;
      const instanceId = (selection?.state as { instanceId?: unknown } | null)?.instanceId;
      const ghost = kind && typeof instanceId === 'string' ? findInstalledGhostByInstanceId(installedGhosts, instanceId) : null;
      const activation = ghost && kind && typeof instanceId === 'string' ? capturePluginViewIntent(instanceId, kind) : undefined;
      const noteActivation = () => acceptPluginViewIntent(activation, ghost);
      if (soloMode) {
        setHostedActiveTabId(tabId);
        noteActivation();
        return;
      }
      setGroupActiveTabId(groupId, sessionId, tabId);
      if (isGlobalTabId(tabId)) {
        setActiveGlobalTabId(tabId);
        noteActivation();
        return;
      }
      const activeGlobal = activeGlobalTabId;
      if (activeGlobal && pinnedTabs.some((tab) => tab.id === activeGlobal)) {
        setActiveGlobalTabId(null);
      }
      if (!sessionId) return;
      void setActiveTab(sessionId, tabId).then(noteActivation).catch((err) => {
        log.error('handleActivate failed', { sessionId, tabId, err });
      });
    },
    [activeGlobalTabId, activeTabId, deviceLinkDeviceId, groupId, installedGhosts, pinnedTabs, remoteHostId, sessionId, soloMode, tabs],
  );

  const splitBelow = split.splitBelow;
  const handleSplitBelow = splitBelow && ((id: string) => {
    splitBelow(id);
    handleActivate(id);
  });

  const revealContextRef = useRef({ activeGlobalTabId, pinnedTabs, hostedTabIds });
  revealContextRef.current = { activeGlobalTabId, pinnedTabs, hostedTabIds };
  useEffect(() => {
    if (!sessionId) return undefined;
    return subscribeRevealSessionTab((targetSessionId, tabId) => {
      if (targetSessionId !== sessionId) return;
      const context = revealContextRef.current;
      if (soloMode) {
        if (context.hostedTabIds?.has(tabId) || getHostedTabIds().has(tabId)) {
          setHostedActiveTabId(tabId);
        }
        return;
      }
      if (getTabGroup(tabId) !== groupId || isTabPoppedOut(tabId)) return;
      setGroupActiveTabId(groupId, sessionId, tabId);
      const activeGlobal = context.activeGlobalTabId;
      if (activeGlobal && context.pinnedTabs.some((tab) => tab.id === activeGlobal)) {
        setActiveGlobalTabId(null);
      }
    });
  }, [groupId, sessionId, soloMode]);

  const popoutWindows = useMemo<PopoutWindowOption[] | undefined>(() => {
    if (soloMode || !onDetachTab) return undefined;
    const options: PopoutWindowOption[] = [];
    for (const summary of summarizeSidebarTabWindows(poppedOutTabs)) {
      if (summary.sessionId !== null && summary.sessionId !== sessionId) continue;
      const firstTab =
        bucket.tabs.find((tab) => summary.tabIds.includes(tab.id)) ??
        globalTabs.find((tab) => summary.tabIds.includes(tab.id));
      if (!firstTab) continue;
      options.push({
        windowId: summary.windowId,
        label: <TabTitleLabel tab={firstTab} sessionId={sessionId} />,
      });
    }
    return options.length > 0 ? options : undefined;
  }, [bucket.tabs, globalTabs, onDetachTab, poppedOutTabs, sessionId, soloMode]);

  const handleMoveTab = useCallback(
    (tabId: string, target: TabGroupId) => {
      if (target !== groupId) moveTabToGroup(tabId, target, sessionId);
    },
    [groupId, sessionId],
  );

  const handleReorder = useCallback(
    (orderedIds: string[]) => {
      if (!sessionId) return;
      const hidden = new Set(tabAvailability.hiddenTabIds ?? []);
      if (pair) hidden.add(pair.bottom);
      for (const tab of bucket.tabs) if (!inGroup(tab.id)) hidden.add(tab.id);
      const fullOrder = mergeAvailableTabOrder(bucket.tabs, orderedIds, {
        ...tabAvailability,
        hiddenTabIds: hidden,
      });
      void reorderTabs(sessionId, fullOrder).catch((err) => {
        log.error('handleReorder failed', { sessionId, orderedIds, err });
      });
    },
    [bucket.tabs, inGroup, pair, sessionId, tabAvailability],
  );

  const handleCycleTab = useCallback(
    (direction: RightTabDirection): boolean => {
      if (!sessionId && !soloMode) return false;
      if (!shellVisible || tabs.length < 2) return true;
      const activeIndex = tabs.findIndex((tab) => tab.id === activeTabId);
      const nextIndex =
        activeIndex < 0
          ? direction === 'next'
            ? 0
            : tabs.length - 1
          : (activeIndex + (direction === 'next' ? 1 : -1) + tabs.length) % tabs.length;
      const nextTabId = tabs[nextIndex]?.id;
      if (!nextTabId || nextTabId === activeTabId) return false;
      handleActivate(nextTabId);
      return true;
    },
    [activeTabId, handleActivate, sessionId, shellVisible, soloMode, tabs],
  );

  const currentShellStateRef = useRef({ sessionId, shellVisible, mounted: true });
  currentShellStateRef.current.sessionId = sessionId;
  currentShellStateRef.current.shellVisible = shellVisible;
  useEffect(() => {
    currentShellStateRef.current.mounted = true;
    return () => {
      currentShellStateRef.current.mounted = false;
    };
  }, []);

  const canReopenClosedTab =
    !soloMode &&
    isPrimaryGroup &&
    Boolean(sessionId) &&
    !groupIdFromBotGroupSidebarSessionId(sessionId) &&
    (!isSidebarWindow() || shellVisible);
  const handleReopenClosedTab = useCallback((): boolean => {
    if (!canReopenClosedTab || !sessionId) return false;
    return triggerReopenClosedSidebarTab(sessionId, {
      isCurrentSession: () =>
        currentShellStateRef.current.mounted &&
        currentShellStateRef.current.sessionId === sessionId &&
        (!isSidebarWindow() || currentShellStateRef.current.shellVisible),
    });
  }, [canReopenClosedTab, sessionId]);

  useAppShortcut('right-tab-prev', () => handleCycleTab('prev'), {
    enabled: soloMode || (Boolean(sessionId) && isPrimaryGroup),
    stopImmediate: true,
  });
  useAppShortcut('right-tab-next', () => handleCycleTab('next'), {
    enabled: soloMode || (Boolean(sessionId) && isPrimaryGroup),
    stopImmediate: true,
  });
  useAppShortcut('reopen-closed-tab', handleReopenClosedTab, {
    enabled: canReopenClosedTab,
    stopImmediate: true,
  });

  const handleCloseOthers = useCallback(
    async (keepTabId: string) => {
      if (!sessionId) return;
      const targets = sessionTabs.filter((t) => t.id !== keepTabId).map((t) => t.id);
      for (const tabId of targets) {
        try {
          await closeTab(sessionId, tabId, { recordClosed: !soloMode });
        } catch (err) {
          log.error('handleCloseOthers: closeTab failed', { sessionId, tabId, err });
          break;
        }
      }
    },
    [sessionId, sessionTabs, soloMode],
  );

  const handleCloseAll = useCallback(async () => {
    if (!sessionId) return;
    const targets = sessionTabs.map((t) => t.id);
    for (const tabId of targets) {
      try {
        await closeTab(sessionId, tabId, { recordClosed: !soloMode });
      } catch (err) {
        log.error('handleCloseAll: closeTab failed', { sessionId, tabId, err });
        break;
      }
    }
  }, [sessionId, sessionTabs, soloMode]);

  useEffect(() => {
    initPopupRouter();
  }, []);
  useEffect(() => {
    setPopupFallbackSession(sessionId);
  }, [sessionId]);

  useEffect(() => {
    if (!soloMode && (!sessionId || !isPrimaryGroup)) return;
    const off = window.electronAPI.onRsbBrowserCommand(({ command }) => {
      if (command === 'right-tab-prev') {
        handleCycleTab('prev');
      } else if (command === 'right-tab-next') {
        handleCycleTab('next');
      } else if (command === 'reopen-closed-tab' && canReopenClosedTab) {
        handleReopenClosedTab();
      }
    });
    return off;
  }, [canReopenClosedTab, handleCycleTab, handleReopenClosedTab, isPrimaryGroup, sessionId, soloMode]);

  const activeTab = useMemo(
    () => (activeTabId ? tabs.find((tab) => tab.id === activeTabId) ?? null : null),
    [activeTabId, tabs],
  );
  const handleDetachActiveTab = useMemo(
    () =>
      onDetachTab && activeTab && isTabKindDetachable(activeTab.kind)
        ? () => onDetachTab(activeTab.id)
        : undefined,
    [activeTab, onDetachTab],
  );

  const taskHosts = useRetainedPluginTaskHosts(
    contentReady && activeTab?.kind === 'plugin-task'
      ? { tab: activeTab, sessionId, workdir, remoteHostId, deviceLinkDeviceId }
      : undefined,
    { sessionId, installedGhosts, remoteHostId, deviceLinkDeviceId, hiddenTabIds },
    (id) => inGroup(id) && (!hostedTabIds || hostedTabIds.has(id)),
  );
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const retainedHosts = useRetainedBrowserTabHosts(
    tabs
      .filter((tab) => tab.kind !== 'plugin-task')
      .filter((tab) => contentReady || pinnedTabIds.has(tab.id))
      .filter((tab) => tab.kind === 'group-thread' || tab.id === activeTabId ||
        tab.id === pair?.top || tab.id === pair?.bottom || deferredMountedTabIds.has(tab.id))
      .map((tab) => ({ tab, sessionId, workdir, remoteHostId, deviceLinkDeviceId })),
    inGroup,
  );
  const bodyHosts = [
    ...retainedHosts.filter((host) => pinnedTabIds.has(host.tab.id)),
    ...retainedHosts.filter((host) => !pinnedTabIds.has(host.tab.id)),
    ...taskHosts,
  ];

  const groupHost = useTabGroupHost();
  const headerHost = useMemo(() => groupHost ?? {
    sessionId, workdir, remoteHostId, deviceLinkDeviceId, isMac,
    sidebarCollapsed: false, hasRailChromeActions: false,
  }, [groupHost, sessionId, workdir, remoteHostId, deviceLinkDeviceId, isMac]);
  const header = (
    <TabGroupHostProvider value={headerHost}>
      {unifiedTopbar ? (
        <div
          data-testid="right-sidebar-unified-topbar"
          className={`relative flex shrink-0 flex-none items-center border-b border-[var(--border-default)] bg-[var(--panel-bg)] px-2 ${
            soloMode ? 'h-[46px]' : 'min-h-[46px] flex-wrap'
          }`}
          style={{ WebkitAppRegion: 'drag' } as React.CSSProperties}
        >
          <DockedSidebarChromeSpacer maximized={isMaximized} />
          {topbarLeading}
          {!isFullscreen && railChromeActionsHitHole && (
            <div
              aria-hidden
              data-testid="right-sidebar-rail-chrome-actions-hit-hole"
              className="absolute left-0 top-0 h-[46px]"
              style={
                {
                  width: CHROME_ACTIONS_GEOMETRY.clusterWidth,
                  WebkitAppRegion: 'no-drag',
                } as React.CSSProperties
              }
            />
          )}
          {railChromeActionsSpacerWidth > 0 && (
            <div
              aria-hidden
              data-testid="right-sidebar-rail-chrome-actions-spacer"
              className="h-[45px] max-w-full shrink-0"
              style={
                {
                  width: railChromeActionsSpacerWidth,
                  WebkitAppRegion: 'no-drag',
                } as React.CSSProperties
              }
            />
          )}
          {leftChromeActionsSpacerWidth > 0 && (
            <div
              aria-hidden
              data-testid="right-sidebar-left-chrome-actions-spacer"
              className="h-[45px] max-w-full shrink-0"
              style={
                {
                  width: leftChromeActionsSpacerWidth,
                  WebkitAppRegion: 'no-drag',
                } as React.CSSProperties
              }
            />
          )}
          <TabStrip
            tabs={split.upperTabs}
            pinnedTabs={pinnedTabs}
            activeTabId={pair?.top ?? activeTabId}
            onSplitBelow={handleSplitBelow}
            sessionId={sessionId}
            onActivate={handleActivate}
            onClose={handleClose}
            onReorder={handleReorder}
            creationMenu={creationMenu}
            onCloseOthers={handleCloseOthers}
            onCloseAll={handleCloseAll}
            onDetachTab={soloMode ? undefined : onDetachTab}
            onMergeBackTab={onMergeBackTab}
            popoutWindows={popoutWindows}
            groupId={groupId}
            onMoveTab={soloMode ? undefined : handleMoveTab}
            onGlobalTabSelected={soloMode ? handleGlobalTabSelected : undefined}
            className={soloMode ? undefined : 'min-h-[45px] basis-16'}
            pillVariant="chip"
            addButtonWrapperClassName="h-[30px]"
          />
          <div
            data-testid="right-sidebar-topbar-actions"
            className="ml-auto flex min-h-8 shrink-0 items-center gap-0.5"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            {handleDetachActiveTab && (
              <RightSidebarDetach onDetach={handleDetachActiveTab} />
            )}
            {onMaximize && (
              <RightSidebarMaximize
                onMaximize={onMaximize}
                isMaximized={isMaximized}
              />
            )}
            {onCloseSidebar && (
              <RightSidebarToggle
                action="close"
                collapsed={false}
                onToggle={onCloseSidebar}
                side={panelSide}
              />
            )}
          </div>
          {onShowSidebar && (panelSide === 'right' || isMaximized) && (
            <div
              aria-hidden
              data-testid="right-sidebar-fixed-trigger-spacer"
              className="pointer-events-none h-full shrink-0"
              style={{ width: MAC_HEADER_ACTION_SPACER_PX }}
            />
          )}
          {topbarTrailing}
        </div>
      ) : (
        <TabBar
          tabs={split.upperTabs}
          pinnedTabs={pinnedTabs}
          activeTabId={pair?.top ?? activeTabId}
          onSplitBelow={handleSplitBelow}
          sessionId={sessionId}
          onActivate={handleActivate}
          onClose={handleClose}
          onReorder={handleReorder}
          creationMenu={creationMenu}
          showWindowControls={!isMac}
          onMaximize={onMaximize}
          onCloseSidebar={onCloseSidebar}
          onShowSidebar={onShowSidebar}
          panelSide={panelSide}
          isMaximized={isMaximized}
          onDetach={soloMode ? undefined : handleDetachActiveTab}
          onDetachTab={soloMode ? undefined : onDetachTab}
          onMergeBackTab={onMergeBackTab}
          popoutWindows={popoutWindows}
          groupId={groupId}
          onMoveTab={soloMode ? undefined : handleMoveTab}
          onGlobalTabSelected={soloMode ? handleGlobalTabSelected : undefined}
          onCloseOthers={handleCloseOthers}
          onCloseAll={handleCloseAll}
          chromeWindowDrag={chromeWindowDrag}
        />
      )}
    </TabGroupHostProvider>
  );

  return (
    <div
      data-displayed-sidebar-tab={shellVisible ? activeTab?.id : undefined}
      className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
    >
      {header}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--panel-bg)]">
        {!contentReady || soloMode || !sessionId || !isPrimaryGroup ? null : tabs.length === 0 ? (
          <EmptyState menu={creationMenu} selectionOptions={{
            groupId, onGlobalTabSelected: soloMode ? handleGlobalTabSelected : undefined,
          }} />
        ) : null}
        {pair && split.bottom && (
          <>
            <BrowserSplitDivider ratio={pair.ratio} resize={split.resize} />
            <div
              className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-2"
              style={{ order: 2 }}
            >
              <TabStrip
                lowerPane
                tabs={[split.bottom]}
                activeTabId={pair.bottom}
                sessionId={sessionId}
                onActivate={handleActivate}
                onClose={handleClose}
                onReorder={handleReorder}
                onMoveTab={handleMoveTab}
                onDetachTab={onDetachTab}
                popoutWindows={popoutWindows}
                creationMenu={creationMenu}
                pillVariant="chip"
              />
              <button type="button" className="shrink-0 text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={split.swap}>
                {t('rightSidebar.browserSplit.swap')}
              </button>
              <button type="button" className="shrink-0 text-12 text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={split.merge}>
                {t('rightSidebar.browserSplit.merge')}
              </button>
            </div>
          </>
        )}
        {bodyHosts.map((host) => {
          const id = host.tab.id;
          const position = host.sessionId !== sessionId ? null
            : id === pair?.top ? 'top' : id === pair?.bottom ? 'bottom' : null;
          const active = host.sessionId === sessionId && (id === activeTabId || position !== null);
          const body = (
            <PluginBodyHost
              key={'hostKey' in host ? String(host.hostKey) : host.tab.id}
              {...host}
              active={active}
              pane={position && pair ? {
                position,
                companionId: position === 'top' ? pair.bottom : pair.top,
                focused: id === activeTabId,
                activate: () => handleActivate(id),
              } : null}
              ratio={position ? pair?.ratio : undefined}
              shellVisible={shellVisible}
              t={t}
            />
          );
          if (host.tab.kind !== 'group-thread') return body;
          return (
            <GroupThreadEditProvider key={JSON.stringify([owner.dataOwnerId, owner.generation, host.sessionId, host.tab.id])}>
              {active || deferredMountedTabIds.has(host.tab.id) ? body : null}
            </GroupThreadEditProvider>
          );
        })}
      </div>
    </div>
  );
});

interface PluginBodyHostProps {
  pane: BrowserPane | null;
  ratio?: number;
  tab: TabState;
  active: boolean;
  sessionId: string | null;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  shellVisible: boolean;
  t: ReturnType<typeof useTranslation>['t'];
}

const PluginBodyHost = memo(function PluginBodyHost({
  pane,
  ratio,
  tab,
  active,
  sessionId,
  workdir,
  remoteHostId,
  deviceLinkDeviceId,
  shellVisible,
  t,
}: PluginBodyHostProps) {
  const plugin = getTabKind(tab.kind);

  const ctx = useMemo<TabKindHostContext>(
    () => ({
      tabId: tab.id,
      sessionId: sessionId ?? '',
      workdir,
      remoteHostId,
      deviceLinkDeviceId,
      patchState: (patch: unknown) => {
        if (!sessionId) return;
        void patchTabState(sessionId, tab.id, (current) => {
          if (
            current &&
            typeof current === 'object' &&
            patch &&
            typeof patch === 'object' &&
            !Array.isArray(current) &&
            !Array.isArray(patch)
          ) {
            return { ...current, ...patch };
          }
          return patch;
        }).catch((err) => {
          log.error('patchState failed', { sessionId, tabId: tab.id, err });
        });
      },
      onVisibilityChange: () => {
      },
      setCloseInterceptor: (interceptor) => setTabCloseInterceptor(tab.id, interceptor),
    }),
    [sessionId, workdir, remoteHostId, deviceLinkDeviceId, tab.id],
  );

  useEffect(() => {
    ctx.onVisibilityChange(active && shellVisible);
  }, [active, ctx, shellVisible]);

  const hydratedState = useMemo(() => hydrateTabState(plugin, tab.state), [plugin, tab.state]);

  return (
    <div
      className={active ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'hidden'}
      data-browser-pane={pane?.position}
      style={pane && ratio !== undefined ? {
        order: pane.position === 'top' ? 0 : 3,
        flexGrow: pane.position === 'top' ? ratio : 100 - ratio,
      } : undefined}
      onPointerDownCapture={pane && !pane.focused ? pane.activate : undefined}
      onFocusCapture={pane && !pane.focused ? pane.activate : undefined}
      inert={(tab.kind === 'plugin-task' || tab.kind === 'plugin-view') && (!active || !shellVisible)}
      aria-hidden={!active || undefined}
    >
      {plugin ? (
        <TabBodyErrorBoundary tabId={tab.id} tabKind={tab.kind} t={t}>
          <BrowserPaneContext.Provider value={pane}>
            <Suspense fallback={null}>
              <plugin.TabBody
                state={hydratedState}
                ctx={ctx}
                active={active}
                shellVisible={shellVisible}
              />
            </Suspense>
          </BrowserPaneContext.Provider>
        </TabBodyErrorBoundary>
      ) : (
        <PlaceholderBody tab={tab} t={t} />
      )}
    </div>
  );
});

function PlaceholderBody({ tab, t }: { tab: TabState; t: ReturnType<typeof useTranslation>['t'] }) {
  return (
    <div className="flex flex-1 items-center justify-center text-12 text-[var(--text-tertiary)]">
      <span>{t('rightSidebar.tabs.placeholderHint', { kind: tab.kind })}</span>
    </div>
  );
}
