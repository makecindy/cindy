import { getRemoteSessionPreviewCollapse } from '@cindy/maker-shared/session-list';
import type { HomeSection } from './homeSections';
import type { RemoteSessionListItem } from './sessionList';
import type { SharedHomeRow } from './sharedHomeGroup';
import type { RemoteSession } from './types';

export interface SessionRemovalIdentity {
  sessionId: string;
  deviceId?: string | null;
  source?: string | null;
}

export interface SessionRemovalAdvanceOptions {
  /** Prefer staying within the Inbox Pending (`inbox-inbox`) queue first. */
  preferInboxPending?: boolean;
  /** Allow selecting archived rows (e.g. deleting inside an archived-only list). */
  includeArchived?: boolean;
  returnToParent?: () => void;
  onNoNext?: () => void;
}

export interface SessionRemovalAdvanceHandle {
  /** Switch in-place (or call `onNoNext`) after the removal succeeds. Idempotent one-shot. */
  commit: () => boolean;
  /** Release any pending local-removal coordination when cancelled or failed. Idempotent. */
  cancel: () => void;
}

export interface VisibleHomeSessionSnapshot {
  /** Visible pending items in `inbox-inbox` in display order. */
  inboxPendingItems: RemoteSessionListItem[];
  /** Visible items across the sidebar in display order, deduped by identity. */
  visibleItems: RemoteSessionListItem[];
}

export interface VisibleHomeSessionListInput {
  sections: readonly HomeSection[];
  sharedRows?: readonly SharedHomeRow[];
  sharedCollapsed?: boolean;
  collapsedProjectKeys?: readonly string[];
  expandedAutomationGroups?: readonly string[];
  dialogueShowAll?: boolean;
  projectPreviewLimit: number;
  isSessionRunning?: (sessionId: string) => boolean;
  includeArchived?: boolean;
  excludedTarget?: SessionRemovalIdentity;
}

export interface SidebarSessionRemovalBridge {
  /** Registered by HomeSurface: reads the sidebar's current visible task order. */
  readSnapshot: ((options?: Pick<VisibleHomeSessionListInput, 'includeArchived' | 'excludedTarget'>) => VisibleHomeSessionSnapshot) | null;
  /** Registered by HomeSurface: prepares priority-hold / worker target before switching to the next row. */
  prepareNextSelection: ((item: RemoteSessionListItem) => RemoteSessionListItem) | null;
  /** Provided by SessionTaskLayout: snapshots before removal and returns a paired commit/cancel handle. */
  prepareAdvance: ((
    target: SessionRemovalIdentity,
    options?: SessionRemovalAdvanceOptions,
  ) => SessionRemovalAdvanceHandle | null) | null;
}

export function sessionRemovalIdentityKey(target: SessionRemovalIdentity): string {
  if (target.source === 'plugin-page') {
    return `plugin-page:${target.deviceId ?? ''}:${target.sessionId}`;
  }
  return `session:${target.sessionId}`;
}

export function sessionIdentityFromItem(item: RemoteSessionListItem): SessionRemovalIdentity {
  const session = item.session as RemoteSession;
  return {
    sessionId: session.id,
    deviceId: session.source === 'plugin-page'
      ? (session.deviceLinkDeviceId ?? session.canonicalDeviceId ?? null)
      : (session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? null),
    source: session.source ?? null,
  };
}

export function isSameSessionRemovalTarget(
  candidate: SessionRemovalIdentity,
  target: SessionRemovalIdentity,
): boolean {
  if (candidate.sessionId !== target.sessionId) return false;
  if (candidate.source !== 'plugin-page' && target.source !== 'plugin-page') return true;
  if (!candidate.deviceId || !target.deviceId) return true;
  return candidate.deviceId === target.deviceId;
}

/**
 * Mirrors desktop's `pickSessionIdAfterRemoval`: pick the next remaining item
 * after `anchorKey`, falling back to the nearest preceding item, else `null`.
 */
export function pickSessionKeyAfterRemoval(
  orderedKeys: readonly string[],
  removedKeys: ReadonlySet<string>,
  anchorKey: string,
): string | null {
  const anchorIndex = orderedKeys.indexOf(anchorKey);
  if (anchorIndex < 0) return null;

  for (let index = anchorIndex + 1; index < orderedKeys.length; index += 1) {
    const key = orderedKeys[index];
    if (!removedKeys.has(key)) return key;
  }

  for (let index = anchorIndex - 1; index >= 0; index -= 1) {
    const key = orderedKeys[index];
    if (!removedKeys.has(key)) return key;
  }

  return null;
}

/**
 * Collect visible task rows from the sidebar's rendered Home sections in exact
 * display order, respecting collapsed groups, preview limits, and inbox buckets.
 */
export function collectVisibleHomeSessionItems(
  input: VisibleHomeSessionListInput,
): VisibleHomeSessionSnapshot {
  const collapsedProjects = new Set(input.collapsedProjectKeys ?? []);
  const expandedAutomations = new Set(input.expandedAutomationGroups ?? []);
  const isSessionRunning = input.isSessionRunning ?? (() => false);
  const includeArchived = input.includeArchived === true;
  const inboxPendingItems: RemoteSessionListItem[] = [];
  const rawVisibleItems: RemoteSessionListItem[] = [];
  const excludedTarget = input.excludedTarget;
  const isExcluded = (item: RemoteSessionListItem) => excludedTarget !== undefined
    && isSameSessionRemovalTarget(sessionIdentityFromItem(item), excludedTarget);
  const hasRemainingItem = (item: RemoteSessionListItem) => !isExcluded(item)
    || !!item.automationGroup?.items.some(member => !isExcluded(member));
  const appendVisibleItem = (list: RemoteSessionListItem[], item: RemoteSessionListItem) => {
    const group = item.automationGroup;
    const candidates = group && expandedAutomations.has(group.key)
      ? getRemoteSessionPreviewCollapse(excludedTarget ? group.items.filter(member => !isExcluded(member)) : group.items, {
          limit: input.projectPreviewLimit,
          isSessionRunning,
        }).visibleItems
      : isExcluded(item)
        ? group?.items.filter(member => !isExcluded(member)).slice(0, 1) ?? []
        : [item];
    for (const candidate of candidates) {
      if (includeArchived || candidate.session.status !== 'archived') list.push(candidate);
    }
  };

  if (!input.sharedCollapsed && input.sharedRows?.length) {
    for (const row of input.sharedRows) {
      if (!row.item) continue;
      appendVisibleItem(rawVisibleItems, row.item);
    }
  }

  for (const section of input.sections) {
    if (section.key === 'inbox-archived' && !includeArchived) continue;
    const isInboxPending = section.key === 'inbox-inbox';
    for (const row of section.data) {
      if (row.kind === 'session') {
        if (isInboxPending) appendVisibleItem(inboxPendingItems, row.item);
        appendVisibleItem(rawVisibleItems, row.item);
        continue;
      }
      if (collapsedProjects.has(row.project.key)) continue;
      const showAll = row.kind === 'cindy-make'
        || row.kind === 'automation'
        || (row.kind === 'dialogue' && input.dialogueShowAll === true);
      const candidates = excludedTarget ? row.project.sessions.filter(hasRemainingItem) : row.project.sessions;
      const { visibleItems } = getRemoteSessionPreviewCollapse(candidates, {
        limit: showAll ? row.project.sessions.length : input.projectPreviewLimit,
        isSessionRunning,
      });
      for (const child of visibleItems) {
        appendVisibleItem(rawVisibleItems, child);
      }
    }
  }

  const seen = new Set<string>();
  const visibleItems: RemoteSessionListItem[] = [];
  for (const item of rawVisibleItems) {
    const key = sessionRemovalIdentityKey(sessionIdentityFromItem(item));
    if (seen.has(key)) continue;
    seen.add(key);
    visibleItems.push(item);
  }

  return { inboxPendingItems, visibleItems };
}

function itemMatchesAnchor(item: RemoteSessionListItem, anchor: SessionRemovalIdentity): boolean {
  if (isSameSessionRemovalTarget(sessionIdentityFromItem(item), anchor)) return true;
  return Boolean(item.automationGroup?.sessionIds.includes(anchor.sessionId));
}

function pickNextFromQueue(
  beforeItems: readonly RemoteSessionListItem[],
  liveItems: readonly RemoteSessionListItem[],
  anchor: SessionRemovalIdentity,
  canSelect?: (item: RemoteSessionListItem) => boolean,
): RemoteSessionListItem | null {
  const anchorKey = sessionRemovalIdentityKey(anchor);
  const available = new Map<string, RemoteSessionListItem>();
  for (const item of liveItems) {
    if (isSameSessionRemovalTarget(sessionIdentityFromItem(item), anchor)) continue;
    if (canSelect && !canSelect(item)) continue;
    const key = sessionRemovalIdentityKey(sessionIdentityFromItem(item));
    if (!available.has(key)) available.set(key, item);
  }
  if (available.size === 0) return null;

  const order: string[] = [];
  const seen = new Set<string>();
  for (const item of beforeItems) {
    const key = itemMatchesAnchor(item, anchor)
      ? anchorKey
      : sessionRemovalIdentityKey(sessionIdentityFromItem(item));
    if (seen.has(key)) continue;
    seen.add(key);
    order.push(key);
  }

  const remaining = [...available.keys()];
  const removed = new Set(order.filter((key) => !available.has(key)));
  removed.add(anchorKey);
  const anchorIndex = order.indexOf(anchorKey);
  const preceding = order.slice(0, anchorIndex);
  const previousKey = preceding.findLast((key) => available.has(key));
  const followingKey = order.slice(anchorIndex + 1).find((key) => available.has(key));
  const revealedKey = anchorIndex < 0 ? undefined : remaining.slice(
    previousKey === undefined ? 0 : remaining.indexOf(previousKey) + 1,
    followingKey === undefined ? remaining.length : remaining.indexOf(followingKey),
  ).find((key) => !seen.has(key));
  const nextKey = revealedKey ?? pickSessionKeyAfterRemoval(order, removed, anchorKey) ?? remaining[0];
  return nextKey ? (available.get(nextKey) ?? null) : null;
}

/**
 * Pick the next task to display in dual-pane mode after `anchor` is archived,
 * completed, or deleted.
 *
 * When the action is Inbox Complete or `anchor` was inside Inbox Pending,
 * stay inside the Inbox Pending queue first (matching desktop `advanceInbox`),
 * and only fall back to other visible non-archived tasks once Inbox Pending
 * has no remaining items.
 */
export function pickNextSessionAfterRemoval(
  before: VisibleHomeSessionSnapshot,
  live: VisibleHomeSessionSnapshot,
  anchor: SessionRemovalIdentity,
  options?: SessionRemovalAdvanceOptions & {
    canSelect?: (item: RemoteSessionListItem) => boolean;
  },
): RemoteSessionListItem | null {
  const anchorInInboxPending = before.inboxPendingItems.some((item) => itemMatchesAnchor(item, anchor));
  if (options?.preferInboxPending || anchorInInboxPending) {
    const nextPending = pickNextFromQueue(
      before.inboxPendingItems,
      live.inboxPendingItems,
      anchor,
      options?.canSelect,
    );
    if (nextPending) return nextPending;
  }
  return pickNextFromQueue(
    before.visibleItems,
    live.visibleItems,
    anchor,
    options?.canSelect,
  );
}
