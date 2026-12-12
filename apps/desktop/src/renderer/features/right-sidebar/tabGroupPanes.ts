import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  ensureTabGroupPane,
  findSplitChildByPanelKind,
  TAB_GROUP_IDS,
  tabGroupPanelKind,
  type TabGroupId,
} from '../../../shared/layoutTree';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { usePluginUiRegions } from '@/cindy-brain/pluginUiVisibility';
import { createLogger } from '@/lib/logger';
import { useSidebarTabWindowsState } from '@/lib/sidebarTabWindowState';
import {
  hasPanelKind,
  registerPanelKind,
  setPanelKindParked,
  unregisterPanelKind,
} from '@/panels/registry';
import { useGlobalTabs, type PluginViewTabState } from './globalTabs';
import { getBucket, subscribe } from './store';
import { projectAvailableTabs, buildTabAvailabilities } from './tabAvailability';
import { tabGroupPanelComponent } from './TabGroupPanel';
import { getPendingTabGroupResetToken, tabGroupOf, usePendingTabGroupResetToken, useTabGroupAssignments } from './tabGroups';

const log = createLogger('rightSidebar.tabGroupPanes');
const RESET_ACK_TIMEOUT_MS = 30_000;

export type EdgeTabGroupId = Exclude<TabGroupId, 'right'>;
export const EDGE_TAB_GROUP_IDS = TAB_GROUP_IDS.filter(
  (id): id is EdgeTabGroupId => id !== 'right',
);

export interface TabGroupPanesInput {
  sessionId: string | null;
  enabled: boolean;
  onChatRoute?: boolean;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
}

export function presentEdgeTabGroups(input: {
  sessionTabs: readonly { id: string }[];
  globalTabs: readonly { id: string }[];
  assignments: Readonly<Record<string, TabGroupId>>;
}): Set<EdgeTabGroupId> {
  const out = new Set<EdgeTabGroupId>();
  for (const tab of [...input.globalTabs, ...input.sessionTabs]) {
    const group = tabGroupOf(input.assignments, tab.id);
    if (group !== 'right') out.add(group);
  }
  return out;
}

function ensurePaneInTree(groupId: EdgeTabGroupId): void {
  try {
    const api = window.electronAPI?.layout;
    if (!api) return;
    const layout = api.getStateSync().layout;
    if (findSplitChildByPanelKind(layout, tabGroupPanelKind(groupId))) return;
    const op = ensureTabGroupPane(layout, groupId);
    if (!op.applied) {
      log.warn('ensure tab group pane rejected', { groupId, reason: op.reason });
      return;
    }
    void api.set(op.layout).catch((err) => {
      log.warn('persist tab group pane failed', { groupId, err });
    });
  } catch (err) {
    log.warn('ensure tab group pane failed', { groupId, err });
  }
}

export function useTabGroupPanes(input: TabGroupPanesInput): boolean {
  const {
    sessionId,
    enabled,
    onChatRoute = true,
    remoteHostId,
    deviceLinkDeviceId,
    subagentsAvailable,
  } = input;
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
  const assignments = useTabGroupAssignments();
  const pendingResetToken = usePendingTabGroupResetToken();
  const poppedOut = useSidebarTabWindowsState();
  const installedGhosts = useInstalledGhosts();

  const { present, globalViewGroups } = useMemo(() => {
    const globalViewGroups = new Set<TabGroupId>();
    if (!enabled) return { present: new Set<EdgeTabGroupId>(), globalViewGroups };
    const hidden = Object.keys(poppedOut);
    const availability = buildTabAvailabilities({
      installedGhosts,
      remoteHostId,
      deviceLinkDeviceId,
      subagentsAvailable,
      hiddenTabIds: hidden.length > 0 ? new Set(hidden) : undefined,
    });
    const sessionTabs = bucket.hydrated
      ? projectAvailableTabs(bucket.tabs, bucket.activeTabId, availability.session).tabs
      : [];
    const pinned = projectAvailableTabs(globalTabs, null, availability.global).tabs;
    for (const tab of pinned) {
      if ((tab.state as PluginViewTabState | null)?.resourceViewId) {
        globalViewGroups.add(tabGroupOf(assignments, tab.id));
      }
    }
    return { present: presentEdgeTabGroups({ sessionTabs, globalTabs: pinned, assignments }), globalViewGroups };
  }, [
    assignments,
    bucket,
    deviceLinkDeviceId,
    enabled,
    globalTabs,
    installedGhosts,
    poppedOut,
    remoteHostId,
    subagentsAvailable,
  ]);
  const presentKey = [...present].sort().join(',');

  const [layoutRevision, setLayoutRevision] = useState(0);
  const [resetToken, setResetToken] = useState<string | null>(null);
  useEffect(() => {
    const api = window.electronAPI?.layout;
    if (!api?.onChanged) return;
    return api.onChanged(({ tabGroupResetToken }) => {
      if (tabGroupResetToken && tabGroupResetToken === getPendingTabGroupResetToken()) {
        setResetToken(tabGroupResetToken);
      }
      setLayoutRevision((revision) => revision + 1);
    });
  }, []);

  const mountedOnChatRef = useRef(new Set<EdgeTabGroupId>());
  const regions = usePluginUiRegions();
  const resettingTabGroups = pendingResetToken !== null && resetToken === pendingResetToken;

  useEffect(() => {
    if (!resettingTabGroups) return;
    const timeout = window.setTimeout(() => setResetToken(null), RESET_ACK_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [pendingResetToken, resettingTabGroups]);

  useEffect(() => {
    const mountedOnChat = mountedOnChatRef.current;
    for (const groupId of EDGE_TAB_GROUP_IDS) {
      const kind = tabGroupPanelKind(groupId);
      const availableOnRoute = onChatRoute || globalViewGroups.has(groupId);
      if (!present.has(groupId)) mountedOnChat.delete(groupId);
      else if (availableOnRoute) mountedOnChat.add(groupId);
      if (!mountedOnChat.has(groupId)) {
        unregisterPanelKind(kind);
        continue;
      }
      if (!hasPanelKind(kind)) {
        registerPanelKind({
          kind,
          Component: tabGroupPanelComponent(groupId),
          collapseMemory: 'none',
        });
      }
      setPanelKindParked(kind, !availableOnRoute || !regions.workspace || !regions.tools);
      if (!resettingTabGroups) ensurePaneInTree(groupId);
    }
  }, [assignments, resettingTabGroups, present, presentKey, globalViewGroups, onChatRoute, layoutRevision, regions.workspace, regions.tools]);

  useEffect(() => {
    const mountedOnChat = mountedOnChatRef.current;
    return () => {
      mountedOnChat.clear();
      for (const groupId of EDGE_TAB_GROUP_IDS) unregisterPanelKind(tabGroupPanelKind(groupId));
    };
  }, []);
  return globalViewGroups.has('right');
}
