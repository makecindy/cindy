import type { InstalledGhost } from '../../../shared/ghost';
import { getApprovedGhostHostUi } from '../../../shared/ghost';
import { CINDY_MAKE_ENABLED } from '@cindy/maker-shared/cindy-make-feature';
import { FEATURE_RETIREMENTS } from '../../../shared/featureRetirements';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { getGlobalTabs, isGlobalTabCapableGhost, type PluginViewTabState } from './globalTabs';
import { isTabHostedHere } from './lib/tabHosting';
import { DEFAULT_TAB_GROUP, getTabGroup, type TabGroupId } from './tabGroups';
import type { TabState } from './types';

export interface RightSidebarTabAvailability {
  installedGhosts: readonly InstalledGhost[];
  subagentsAvailable: boolean;
  reviewAvailable?: boolean;
  hiddenTabIds?: ReadonlySet<string>;
  pluginViewGhosts?: readonly InstalledGhost[];
  pluginTaskGhosts?: readonly InstalledGhost[];
  embeddedPluginTaskGhosts?: readonly InstalledGhost[];
}

function isUnavailablePluginView(
  tab: TabState,
  availability: RightSidebarTabAvailability,
): boolean {
  if (tab.kind !== 'plugin-view' || !availability.pluginViewGhosts) return false;
  const instanceId = (tab.state as PluginViewTabState | null)?.instanceId;
  if (!instanceId) return true;
  const ghost = availability.pluginViewGhosts.find(
    (candidate) => installedGhostStoragePart(candidate) === instanceId,
  );
  const viewId = (tab.state as PluginViewTabState | null)?.resourceViewId;
  if (viewId) return !ghost || ghost.enabled === false ||
    !getApprovedGhostHostUi(ghost)?.views?.some(view => view.id === viewId && view.scope !== 'task');
  return !ghost || !isGlobalTabCapableGhost(ghost);
}

function isUnavailablePluginTask(
  tab: TabState,
  availability: RightSidebarTabAvailability,
): boolean {
  if (tab.kind !== 'plugin-task') return false;
  const instanceId = (tab.state as { instanceId?: unknown } | null)?.instanceId;
  if (typeof instanceId !== 'string' || !instanceId) return true;
  const state = tab.state as { resourceViewId?: string; targetSessionId?: string; targetDeviceId?: string | null } | null;
  const viewId = state?.resourceViewId;
  const candidates = state?.targetSessionId
    ? state.targetDeviceId === null ? availability.embeddedPluginTaskGhosts ?? []
      : state.targetDeviceId && !viewId
        ? (availability.embeddedPluginTaskGhosts ?? []).filter((ghost) => ghost.manifest.taskView?.remote === true)
        : []
    : viewId ? availability.installedGhosts : availability.pluginTaskGhosts ?? availability.installedGhosts;
  const ghost = candidates.find((candidate) => installedGhostStoragePart(candidate) === instanceId);
  return !ghost || ghost.enabled === false || (viewId
    ? !getApprovedGhostHostUi(ghost)?.views?.some(view => view.id === viewId && view.scope === 'task')
    : !ghost.manifest.taskView);
}

function retiredTab(
  tab: TabState,
  availability: RightSidebarTabAvailability,
): TabState | null | undefined {
  const descriptor = FEATURE_RETIREMENTS.find((entry) =>
    entry.source.sidebarKinds?.includes(tab.kind),
  );
  if (!descriptor) return undefined;
  const source = availability.installedGhosts.find(
    (ghost) => ghost.retirement?.id === descriptor.id,
  );
  return source
    ? {
        ...tab,
        kind: 'retired-feature',
        state: { retirementId: descriptor.id, pluginId: source.manifest.id },
      }
    : null;
}

function isUnavailableTab(tab: TabState, availability: RightSidebarTabAvailability): boolean {
  return (
    availability.hiddenTabIds?.has(tab.id) === true ||
    (tab.kind === 'review' && availability.reviewAvailable === false) ||
    isUnavailablePluginView(tab, availability) ||
    isUnavailablePluginTask(tab, availability) ||
    (!CINDY_MAKE_ENABLED && tab.kind === 'cindy-make') ||
    retiredTab(tab, availability) === null ||
    (tab.kind === 'subagents' && !availability.subagentsAvailable)
  );
}

export function projectAvailableTabs(
  tabs: readonly TabState[],
  activeTabId: string | null,
  availability: RightSidebarTabAvailability,
): { tabs: TabState[]; activeTabId: string | null } {
  const visibleTabs = tabs
    .filter((tab) => !isUnavailableTab(tab, availability))
    .map((tab) => retiredTab(tab, availability) ?? tab);
  return {
    tabs: visibleTabs,
    activeTabId: visibleTabs.some((tab) => tab.id === activeTabId)
      ? activeTabId
      : (visibleTabs[0]?.id ?? null),
  };
}

type SidebarContext = Pick<TabAvailabilityInput, 'remoteHostId' | 'deviceLinkDeviceId' | 'subagentsAvailable'>;

let currentShell: { sessionId: string; context: SidebarContext } | undefined;

export function bindSidebarContext(sessionId: string, context: SidebarContext) {
  const shell = { sessionId, context };
  currentShell = shell;
  return () => {
    if (currentShell === shell) currentShell = undefined;
  };
}

export function currentTabAvailabilities(context?: SidebarContext) {
  return buildTabAvailabilities({
    installedGhosts: readInstalledGhostsSnapshot(),
    remoteHostId: null,
    deviceLinkDeviceId: null,
    ...context,
  });
}

function inCurrentStrip(tabId: string, group: TabGroupId): boolean {
  return isTabHostedHere(tabId) && (isSidebarTabWindow() || getTabGroup(tabId) === group);
}

export function getDisplayedSessionTabs(sessionId: string, tabs: readonly TabState[], group: TabGroupId) {
  const local = tabs.filter(tab => inCurrentStrip(tab.id, group));
  const context = currentShell?.sessionId === sessionId ? currentShell.context : undefined;
  return projectAvailableTabs(local, null, currentTabAvailabilities(context).session).tabs;
}

export function getDisplayedGlobalTabs(groupId: TabGroupId = DEFAULT_TAB_GROUP): readonly TabState[] {
  const tabs = getGlobalTabs().filter(tab => inCurrentStrip(tab.id, groupId));
  if (!tabs.length) return tabs;
  const { global } = currentTabAvailabilities();
  return projectAvailableTabs(tabs, null, global).tabs;
}

export function mergeAvailableTabOrder(
  allTabs: readonly TabState[],
  orderedVisibleIds: readonly string[],
  availability: RightSidebarTabAvailability,
): string[] {
  const visibleTabs = allTabs.filter((tab) => !isUnavailableTab(tab, availability));
  const expectedIds = new Set(visibleTabs.map((tab) => tab.id));
  if (
    orderedVisibleIds.length !== visibleTabs.length ||
    new Set(orderedVisibleIds).size !== orderedVisibleIds.length ||
    orderedVisibleIds.some((id) => !expectedIds.has(id))
  )
    return allTabs.map((tab) => tab.id);
  let index = 0;
  return allTabs.map((tab) =>
    isUnavailableTab(tab, availability) ? tab.id : (orderedVisibleIds[index++] ?? tab.id),
  );
}

export interface TabAvailabilityInput {
  installedGhosts: readonly InstalledGhost[];
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
  hiddenTabIds?: ReadonlySet<string>;
}

export interface TabAvailabilities {
  session: RightSidebarTabAvailability;
  global: RightSidebarTabAvailability;
}

export function buildTabAvailabilities(input: TabAvailabilityInput): TabAvailabilities {
  const eligibilityKnown = typeof input.subagentsAvailable === 'boolean';
  return {
    session: {
      installedGhosts:
        input.remoteHostId || input.deviceLinkDeviceId !== null ? [] : input.installedGhosts,
      embeddedPluginTaskGhosts: input.remoteHostId ? [] : input.installedGhosts,
      pluginTaskGhosts: input.remoteHostId
        ? []
        : input.deviceLinkDeviceId
          ? input.installedGhosts.filter((ghost) => ghost.manifest.taskView?.remote === true)
          : input.installedGhosts,
      subagentsAvailable: input.subagentsAvailable === true || !eligibilityKnown,
      reviewAvailable: input.deviceLinkDeviceId !== undefined,
      hiddenTabIds: input.hiddenTabIds,
    },
    global: {
      installedGhosts: [],
      subagentsAvailable: true,
      hiddenTabIds: input.hiddenTabIds,
      pluginViewGhosts: input.installedGhosts,
    },
  };
}
