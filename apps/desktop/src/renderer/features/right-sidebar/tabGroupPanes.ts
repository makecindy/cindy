import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  ensureTabGroupPane,
  findSplitChildByPanelKind,
  TAB_GROUP_IDS,
  tabGroupPanelKind,
  type TabGroupId,
} from '../../../shared/layoutTree';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { usePluginUiRegions } from '@/cindy-brain/pluginUiVisibility';
import { createLogger } from '@/lib/logger';
import { useSidebarTabWindowsState } from '@/lib/sidebarTabWindowState';
import {
  hasPanelKind,
  isPanelKindParked,
  registerPanelKind,
  setPanelKindParked,
  unregisterPanelKind,
} from '@/panels/registry';
import { effectivePluginView, useGlobalTabs, type PluginViewTabState } from './globalTabs';
import { getBucket, subscribe } from './store';
import { projectAvailableTabs, buildTabAvailabilities } from './tabAvailability';
import { tabGroupPanelComponent } from './TabGroupPanel';
import { getUnsavedFileTabIds, subscribeUnsavedFileTabs } from './lib/unsavedFileTabs';
import { getPendingTabGroupResetToken, getTabGroup, tabGroupOf, usePendingTabGroupResetToken, useTabGroupAssignments } from './tabGroups';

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
  companionVerificationPending?: boolean;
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

function getUnsavedGroupsKey(): string {
  return [...new Set([...getUnsavedFileTabIds()].map((tabId) => getTabGroup(tabId)))].sort().join(',');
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
    companionVerificationPending = false,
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

  const { present, globalViewGroups, mainViewGroups } = useMemo(() => {
    const globalViewGroups = new Set<TabGroupId>();
    const mainViewGroups = new Set<TabGroupId>();
    if (!enabled) return { present: new Set<EdgeTabGroupId>(), globalViewGroups, mainViewGroups };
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
      const state = tab.state as PluginViewTabState | null;
      if (state?.resourceViewId) {
        globalViewGroups.add(tabGroupOf(assignments, tab.id));
      } else if (companionVerificationPending && state && tab.kind === 'plugin-view') {
        const ghost = installedGhosts.find(candidate => installedGhostStoragePart(candidate) === state.instanceId);
        if (ghost?.manifest.mainView && effectivePluginView(state, ghost) === 'main') {
          mainViewGroups.add(tabGroupOf(assignments, tab.id));
        }
      }
    }
    return { present: presentEdgeTabGroups({ sessionTabs, globalTabs: pinned, assignments }), globalViewGroups, mainViewGroups };
  }, [
    assignments,
    bucket,
    companionVerificationPending,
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

  const unsavedGroupsKey = useSyncExternalStore(subscribeUnsavedFileTabs, getUnsavedGroupsKey);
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
    const unsavedGroups = new Set(enabled ? unsavedGroupsKey.split(',') : []);
    for (const groupId of EDGE_TAB_GROUP_IDS) {
      const kind = tabGroupPanelKind(groupId);
      const keepVisible = mainViewGroups.has(groupId) && mountedOnChat.has(groupId) && !isPanelKindParked(kind);
      const availableOnRoute = onChatRoute || globalViewGroups.has(groupId) || keepVisible;
      const isPresent = present.has(groupId);
      if (!isPresent && !unsavedGroups.has(groupId)) mountedOnChat.delete(groupId);
      else if (isPresent && availableOnRoute) mountedOnChat.add(groupId);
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
      setPanelKindParked(kind, !isPresent || !availableOnRoute || !regions.workspace || !regions.tools);
      if (!resettingTabGroups) ensurePaneInTree(groupId);
    }
  }, [assignments, enabled, unsavedGroupsKey, resettingTabGroups, present, presentKey, globalViewGroups, mainViewGroups, onChatRoute, layoutRevision, regions.workspace, regions.tools]);

  useEffect(() => {
    const mountedOnChat = mountedOnChatRef.current;
    return () => {
      mountedOnChat.clear();
      for (const groupId of EDGE_TAB_GROUP_IDS) unregisterPanelKind(tabGroupPanelKind(groupId));
    };
  }, []);
  const retainRightMainViewDuringVerification =
    companionVerificationPending && mainViewGroups.has('right');
  return globalViewGroups.has('right') || retainRightMainViewDuringVerification;
}
