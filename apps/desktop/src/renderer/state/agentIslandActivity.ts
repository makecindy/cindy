import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  isSessionRightStatusWaitingOrError,
  resolveSessionRightStatus,
} from '@cindy/maker-shared/session-activity';

import type { AgentIslandSessionActivity } from '../../shared/agentIsland';
import type { Session } from '@/lib/ccAgent.types';

let activityMap: ReadonlyMap<string, AgentIslandSessionActivity> = new Map();
let actionableActivities: ReadonlyMap<string, AgentIslandSessionActivity> = new Map();
type TurnInboxPolicy = NonNullable<AgentIslandSessionActivity['turnInboxPolicy']>;
let inboxPolicies: ReadonlyMap<string, TurnInboxPolicy> = new Map();
const listeners = new Set<() => void>();
let subscribed = false;

function emit(): void {
  for (const l of listeners) l();
}

function sameActivity(a: AgentIslandSessionActivity, b: AgentIslandSessionActivity): boolean {
  return (
    a.phase === b.phase &&
    a.turnInboxPolicy === b.turnInboxPolicy &&
    a.workingPhase === b.workingPhase &&
    a.recordStatus === b.recordStatus &&
    a.compactDetail === b.compactDetail &&
    a.currentActionSummary === b.currentActionSummary &&
    a.interactionKind === b.interactionKind &&
    a.attention === b.attention &&
    a.startedAtMs === b.startedAtMs &&
    a.lastActivityAtMs === b.lastActivityAtMs &&
    a.workflow?.key === b.workflow?.key &&
    a.workflow?.label === b.workflow?.label &&
    a.workflow?.waitingOn === b.workflow?.waitingOn &&
    a.turnGeneration === b.turnGeneration &&
    a.gracefulStopState === b.gracefulStopState &&
    a.source === b.source
  );
}

function applyList(list: AgentIslandSessionActivity[]): void {
  const next = new Map<string, AgentIslandSessionActivity>();
  const actionable = new Map<string, AgentIslandSessionActivity>();
  const policies = new Map<string, TurnInboxPolicy>();
  let changed = list.length !== activityMap.size;
  for (const incoming of list) {
    if (incoming.turnInboxPolicy) policies.set(incoming.sessionId, incoming.turnInboxPolicy);
    const prev = activityMap.get(incoming.sessionId);
    const chosen = prev && sameActivity(prev, incoming) ? prev : incoming;
    next.set(incoming.sessionId, chosen);
    if (chosen !== prev) changed = true;
    if (isSessionRightStatusWaitingOrError(resolveSessionRightStatus(chosen))) {
      actionable.set(chosen.sessionId, chosen);
    }
  }
  if (!changed) {
    for (const id of activityMap.keys()) {
      if (!next.has(id)) {
        changed = true;
        break;
      }
    }
  }
  if (!changed) return;
  activityMap = next;
  if (
    actionable.size !== actionableActivities.size
    || [...actionable].some(([id, nextItem]) => {
      const prevItem = actionableActivities.get(id);
      return !prevItem || prevItem.phase !== nextItem.phase || prevItem.attention !== nextItem.attention;
    })
  ) {
    actionableActivities = actionable;
  }
  if (policies.size !== inboxPolicies.size || [...policies].some(([id, policy]) => inboxPolicies.get(id) !== policy)) {
    inboxPolicies = policies;
  }
  emit();
}

function ensureSubscribed(): void {
  if (subscribed) return;
  subscribed = true;
  try {
    window.electronAPI.agentIsland.onSessionActivity(applyList);
  } catch {
  }
}

export function ensureAgentIslandActivitySubscribed(): void {
  ensureSubscribed();
}

export function isSessionCompletionHeldByAgentIsland(
  sessionId: string,
  hasPausedQueue: boolean,
): boolean {
  if (hasPausedQueue) return false;
  return activityMap.get(sessionId)?.phase === 'running';
}

function subscribe(cb: () => void): () => void {
  ensureSubscribed();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useAgentIslandActivity(
  sessionId: string,
  phase?: AgentIslandSessionActivity['phase'],
): AgentIslandSessionActivity | null {
  const getSnapshot = useCallback(() => {
    const activity = activityMap.get(sessionId);
    return activity && (phase === undefined || activity.phase === phase) ? activity : null;
  }, [sessionId, phase]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function createUnreadPageSelector() {
  let previous: readonly string[] = [];
  return (pageIds: readonly string[]) => {
    const unread = pageIds.filter(id => activityMap.get(id)?.attention);
    if (unread.length !== previous.length || unread.some((id, index) => id !== previous[index])) {
      previous = unread;
    }
    return previous;
  };
}

export function useUnreadPluginPageIds(sessions: readonly Pick<Session, 'id' | 'source'>[]): readonly string[] {
  const pageIds = useMemo(
    () => sessions.filter(session => session.source === 'plugin-page').map(session => session.id),
    [sessions],
  );
  const select = useMemo(createUnreadPageSelector, []);
  const getSnapshot = useCallback(() => select(pageIds), [select, pageIds]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAgentIslandActivityMap(): ReadonlyMap<string, AgentIslandSessionActivity> {
  return useSyncExternalStore(subscribe, getActivityMap, getActivityMap);
}

export function useAgentIslandActivitySelection<T>(
  select: (activities: ReadonlyMap<string, AgentIslandSessionActivity>) => T,
  isEqual: (left: T, right: T) => boolean,
): T {
  const selection = useRef<{ value: T } | null>(null);
  const readSelection = useCallback(() => {
    const next = select(activityMap);
    if (selection.current && isEqual(selection.current.value, next)) return selection.current.value;
    selection.current = { value: next };
    return next;
  }, [isEqual, select]);
  return useSyncExternalStore(subscribe, readSelection, readSelection);
}

function sameActivityEntries(
  left: ReadonlyMap<string, AgentIslandSessionActivity>,
  right: ReadonlyMap<string, AgentIslandSessionActivity>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [sessionId, activity] of left) {
    if (right.get(sessionId) !== activity) return false;
  }
  return true;
}

export function useAgentIslandActivitiesFor(
  sessionIds: readonly string[],
): ReadonlyMap<string, AgentIslandSessionActivity> {
  const key = sessionIds.join('\n');
  const select = useCallback((activities: ReadonlyMap<string, AgentIslandSessionActivity>) => {
    const picked = new Map<string, AgentIslandSessionActivity>();
    if (!key) return picked;
    for (const sessionId of key.split('\n')) {
      const activity = activities.get(sessionId);
      if (activity) picked.set(sessionId, activity);
    }
    return picked;
  }, [key]);
  return useAgentIslandActivitySelection(select, sameActivityEntries);
}

function getActivityMap(): ReadonlyMap<string, AgentIslandSessionActivity> {
  return activityMap;
}

export function __resetAgentIslandActivityForTests(): void {
  activityMap = new Map();
  actionableActivities = new Map();
  inboxPolicies = new Map();
  emit();
}

const EMPTY_ACTIONABLE_ACTIVITIES: ReadonlyMap<string, AgentIslandSessionActivity> = new Map();
const subscribeNever = () => () => {};

function getEmptyActionableActivities(): ReadonlyMap<string, AgentIslandSessionActivity> {
  return EMPTY_ACTIONABLE_ACTIVITIES;
}

function getActionableActivities(): ReadonlyMap<string, AgentIslandSessionActivity> {
  return actionableActivities;
}

export function useActionableAgentIslandActivities(
  enabled = true,
): ReadonlyMap<string, AgentIslandSessionActivity> {
  return useSyncExternalStore(
    enabled ? subscribe : subscribeNever,
    enabled ? getActionableActivities : getEmptyActionableActivities,
    enabled ? getActionableActivities : getEmptyActionableActivities,
  );
}

function getLocalTurnInboxPolicies(): ReadonlyMap<string, TurnInboxPolicy> {
  return inboxPolicies;
}

export function useLocalTurnInboxPolicies(): ReadonlyMap<string, TurnInboxPolicy> {
  return useSyncExternalStore(subscribe, getLocalTurnInboxPolicies, getLocalTurnInboxPolicies);
}
