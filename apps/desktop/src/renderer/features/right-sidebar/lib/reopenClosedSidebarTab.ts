import { createLogger } from '@/lib/logger';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { toast } from '@/lib/toast';
import { hasPanelKind, isPanelKindParked } from '@/panels/registry';
import { tabGroupPanelKind } from '../../../../shared/layoutTree';
import { getGlobalTabs, requestRevealSessionTab } from '../globalTabs';
import { getTabKind } from '../registry';
import { addTab, ensureHydrated, getBucket, reorderTabs, setActiveTab } from '../store';
import {
  DEFAULT_TAB_GROUP,
  getTabGroup,
  getTabGroupAssignments,
  setGroupActiveTabId,
  tabGroupOf,
  type TabGroupId,
} from '../tabGroups';
import type { TabState } from '../types';
import {
  computeReopenTabOrder,
  getClosedTabsGeneration,
  popClosedTab,
  restoreClosedTabRecord,
  sanitizeClosedTabState,
  type ClaimedClosedSidebarTab,
} from './closedTabs';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { sidebarTabLimitMessageKey } from './sidebarTabLimit';

const log = createLogger('rightSidebar.reopenClosedTab');

const reopenQueues = new Map<string, Promise<void>>();

function enqueueReopenMutation<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const prev = reopenQueues.get(sessionId) ?? Promise.resolve();
  const run = prev.then(task);
  const chained = run.then(
    () => undefined,
    () => undefined,
  );
  reopenQueues.set(sessionId, chained);
  void chained.then(() => {
    if (reopenQueues.get(sessionId) === chained) reopenQueues.delete(sessionId);
  });
  return run;
}

function isEdgeTabGroupPresent(sessionId: string, groupId: TabGroupId): boolean {
  if (groupId === DEFAULT_TAB_GROUP) return true;
  if (isSidebarWindow()) return false;
  const panelKind = tabGroupPanelKind(groupId);
  if (hasPanelKind(panelKind) && !isPanelKindParked(panelKind)) return true;
  const assignments = getTabGroupAssignments();
  if (getBucket(sessionId).tabs.some((tab) => tabGroupOf(assignments, tab.id) === groupId)) {
    return true;
  }
  return getGlobalTabs().some((tab) => tabGroupOf(assignments, tab.id) === groupId);
}

function revealRestoredTab(sessionId: string, tabId: string, groupId: TabGroupId): void {
  setGroupActiveTabId(groupId, sessionId, tabId);
  requestRevealSessionTab(sessionId, tabId);
  if (groupId === DEFAULT_TAB_GROUP) {
    requestRightSidebarVisibility('open', { sessionId, userInitiated: true });
  }
}

async function notifyTabLimitReached(error: unknown): Promise<boolean> {
  const key = sidebarTabLimitMessageKey(error);
  if (!key) return false;
  const { i18n } = await import('@/i18n');
  toast.error(i18n.t(key));
  return true;
}

async function executeReopenClaim(
  sessionId: string,
  claimed: ClaimedClosedSidebarTab,
): Promise<TabState | null> {
  const { record, generation } = claimed;
  if (generation !== getClosedTabsGeneration()) return null;

  try {
    await ensureHydrated(sessionId);
  } catch (err) {
    restoreClosedTabRecord(sessionId, record, generation);
    log.warn('reopen closed tab hydration failed', { sessionId, kind: record.kind, err });
    return null;
  }

  if (generation !== getClosedTabsGeneration()) return null;

  const sanitized = sanitizeClosedTabState(record.kind, record.state);
  if (!sanitized.ok) return null;

  const isSingleton = record.kind === 'review' || getTabKind(record.kind)?.menu?.singleton === true;
  if (isSingleton) {
    const existing = getBucket(sessionId).tabs.find((tab) => tab.kind === record.kind);
    if (existing) {
      try {
        await setActiveTab(sessionId, existing.id, { userInitiated: true });
      } catch (err) {
        restoreClosedTabRecord(sessionId, record, generation);
        log.warn('reopen singleton tab focus failed', { sessionId, kind: record.kind, err });
        return null;
      }
      revealRestoredTab(sessionId, existing.id, getTabGroup(existing.id));
      return existing;
    }
  }

  const groupExists = isEdgeTabGroupPresent(sessionId, record.groupId);
  const targetGroupId: TabGroupId = groupExists ? record.groupId : DEFAULT_TAB_GROUP;
  const addOpts = targetGroupId === DEFAULT_TAB_GROUP ? undefined : { groupId: targetGroupId };

  let restoredTab: TabState;
  try {
    restoredTab = await addTab(sessionId, record.kind, sanitized.state, addOpts);
  } catch (err) {
    restoreClosedTabRecord(sessionId, record, generation);
    if (!(await notifyTabLimitReached(err))) {
      log.warn('reopen closed tab addTab failed', { sessionId, kind: record.kind, err });
    }
    return null;
  }

  if (groupExists) {
    const currentTabs = getBucket(sessionId).tabs;
    const currentOrder = currentTabs.map((tab) => tab.id);
    const desiredOrder = computeReopenTabOrder(
      currentTabs,
      restoredTab.id,
      targetGroupId,
      record.groupIndex,
      record.index,
    );
    const orderChanged =
      desiredOrder.length === currentOrder.length &&
      desiredOrder.some((id, idx) => id !== currentOrder[idx]);
    if (orderChanged) {
      try {
        await reorderTabs(sessionId, desiredOrder);
      } catch (err) {
        log.warn('reopen closed tab reorder failed', { sessionId, tabId: restoredTab.id, err });
      }
    }
  }

  revealRestoredTab(sessionId, restoredTab.id, targetGroupId);
  return restoredTab;
}

function claimAndEnqueueReopen(sessionId: string): Promise<TabState | null> | null {
  const claimed = popClosedTab(sessionId);
  if (!claimed) return null;
  return enqueueReopenMutation(sessionId, () => executeReopenClaim(sessionId, claimed));
}

export function triggerReopenClosedSidebarTab(sessionId: string): boolean {
  const pending = claimAndEnqueueReopen(sessionId);
  if (!pending) return false;
  void pending.catch((err) => {
    log.warn('reopen closed tab unexpected failure', { sessionId, err });
  });
  return true;
}

export function reopenClosedSidebarTab(sessionId: string): Promise<TabState | null> {
  return claimAndEnqueueReopen(sessionId) ?? Promise.resolve(null);
}
