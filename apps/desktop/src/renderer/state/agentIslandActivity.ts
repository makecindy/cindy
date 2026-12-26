import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  isSessionRightStatusWaitingOrError,
  resolveSessionRightStatus,
} from '@cindy/maker-shared/session-activity';

import type { AgentIslandSessionActivity } from '../../shared/agentIsland';
import type { Session } from '@/lib/ccAgent.types';
import { createPacedNotifier } from '@/lib/pacedNotifier';
import { firstRunningActivityTimes } from './runningActivityTimes';

const RUNNING_ACTIVITY_RECENCY_MIN_STEP_MS = 1_000;
export const ACTIVITY_PROGRESS_NOTIFY_INTERVAL_MS = 500;
const EMPTY_RUNNING_ACTIVITY_AT: ReadonlyMap<string, number> = new Map();

let activityMap: ReadonlyMap<string, AgentIslandSessionActivity> = new Map();
let actionableActivities: ReadonlyMap<string, AgentIslandSessionActivity> = new Map();
type TurnInboxPolicy = NonNullable<AgentIslandSessionActivity['turnInboxPolicy']>;
let inboxPolicies: ReadonlyMap<string, TurnInboxPolicy> = new Map();
let autoRunStarts: ReadonlyMap<string, number> = new Map();
const lastAutoRunStarts = new Map<string, number>();
let localRunningActivityAt: ReadonlyMap<string, number> = EMPTY_RUNNING_ACTIVITY_AT;
let localFirstRunningActivityAt = EMPTY_RUNNING_ACTIVITY_AT;
const listeners = new Set<() => void>();
const runningActivityListeners = new Set<() => void>();
let subscribed = false;

const activityNotifier = createPacedNotifier(() => {
  for (const l of listeners) l();
}, ACTIVITY_PROGRESS_NOTIFY_INTERVAL_MS);

function emitRunningActivity(): void {
  for (const l of runningActivityListeners) l();
}

function sameActivityState(a: AgentIslandSessionActivity, b: AgentIslandSessionActivity): boolean {
  return (
    a.phase === b.phase &&
    a.turnInboxPolicy === b.turnInboxPolicy &&
    a.autoRunStartedAtMs === b.autoRunStartedAtMs &&
    a.recordStatus === b.recordStatus &&
    a.interactionKind === b.interactionKind &&
    a.attention === b.attention &&
    a.startedAtMs === b.startedAtMs &&
    a.workflow?.key === b.workflow?.key &&
    a.workflow?.label === b.workflow?.label &&
    a.workflow?.waitingOn === b.workflow?.waitingOn &&
    a.turnGeneration === b.turnGeneration &&
    a.gracefulStopState === b.gracefulStopState &&
    a.source === b.source
  );
}

function sameActivityProgress(a: AgentIslandSessionActivity, b: AgentIslandSessionActivity): boolean {
  return (
    a.workingPhase === b.workingPhase &&
    a.compactDetail === b.compactDetail &&
    a.currentActionSummary === b.currentActionSummary &&
    a.lastActivityAtMs === b.lastActivityAtMs
  );
}

function applyList(list: AgentIslandSessionActivity[]): void {
  const next = new Map<string, AgentIslandSessionActivity>();
  const actionable = new Map<string, AgentIslandSessionActivity>();
  const policies = new Map<string, TurnInboxPolicy>();
  const runStarts = new Map<string, number>();
  const nextRunningActivity = new Map<string, number>();
  const restarted = new Set<string>();
  const listed = new Set(list.map((incoming) => incoming.sessionId));
  for (const sessionId of lastAutoRunStarts.keys()) {
    if (!listed.has(sessionId)) lastAutoRunStarts.delete(sessionId);
  }
  let stateChanged = list.length !== activityMap.size;
  let changed = stateChanged;
  for (const incoming of list) {
    if (incoming.turnInboxPolicy) policies.set(incoming.sessionId, incoming.turnInboxPolicy);
    if (incoming.phase === 'running') {
      if (incoming.autoRunStartedAtMs === undefined) {
        lastAutoRunStarts.delete(incoming.sessionId);
      } else {
        runStarts.set(incoming.sessionId, incoming.autoRunStartedAtMs);
        lastAutoRunStarts.set(incoming.sessionId, incoming.autoRunStartedAtMs);
      }
    }
    const prev = activityMap.get(incoming.sessionId);
    const sameState = prev !== undefined && sameActivityState(prev, incoming);
    const chosen = sameState && sameActivityProgress(prev, incoming) ? prev : incoming;
    next.set(incoming.sessionId, chosen);
    if (chosen !== prev) {
      changed = true;
      if (!sameState || chosen.phase !== 'running') stateChanged = true;
    }
    if (isSessionRightStatusWaitingOrError(resolveSessionRightStatus(chosen))) {
      actionable.set(chosen.sessionId, chosen);
    }
    if (
      chosen.phase === 'running' &&
      typeof chosen.lastActivityAtMs === 'number' &&
      Number.isFinite(chosen.lastActivityAtMs) &&
      chosen.lastActivityAtMs > 0
    ) {
      const newTurn = prev?.phase === 'running' &&
        (prev.startedAtMs !== chosen.startedAtMs || prev.turnGeneration !== chosen.turnGeneration);
      if (newTurn) restarted.add(chosen.sessionId);
      const prevTs = newTurn ? undefined : localRunningActivityAt.get(chosen.sessionId);
      const effectiveTs =
        prevTs === undefined
          ? chosen.lastActivityAtMs
          : chosen.lastActivityAtMs >= prevTs + RUNNING_ACTIVITY_RECENCY_MIN_STEP_MS
            ? chosen.lastActivityAtMs
            : prevTs;
      nextRunningActivity.set(chosen.sessionId, effectiveTs);
    }
  }
  if (!changed) {
    for (const id of activityMap.keys()) {
      if (!next.has(id)) {
        stateChanged = true;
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
  if (runStarts.size !== autoRunStarts.size || [...runStarts].some(([id, at]) => autoRunStarts.get(id) !== at)) {
    autoRunStarts = runStarts;
  }
  const runningActivityChanged =
    restarted.size > 0
    || nextRunningActivity.size !== localRunningActivityAt.size
    || [...nextRunningActivity].some(([id, ts]) => localRunningActivityAt.get(id) !== ts);
  if (runningActivityChanged) {
    localRunningActivityAt = nextRunningActivity.size === 0 ? EMPTY_RUNNING_ACTIVITY_AT : nextRunningActivity;
    localFirstRunningActivityAt = firstRunningActivityTimes(localFirstRunningActivityAt, localRunningActivityAt, restarted);
  }
  if (stateChanged) activityNotifier.now();
  else activityNotifier.soon();
  if (runningActivityChanged) emitRunningActivity();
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
  autoRunStarts = new Map();
  lastAutoRunStarts.clear();
  localRunningActivityAt = EMPTY_RUNNING_ACTIVITY_AT;
  localFirstRunningActivityAt = EMPTY_RUNNING_ACTIVITY_AT;
  activityNotifier.now();
  emitRunningActivity();
}

function subscribeRunningActivity(cb: () => void): () => void {
  ensureSubscribed();
  runningActivityListeners.add(cb);
  return () => {
    runningActivityListeners.delete(cb);
  };
}

function getEmptyRunningActivityAt(): ReadonlyMap<string, number> {
  return EMPTY_RUNNING_ACTIVITY_AT;
}

export function getLocalRunningActivityAtMap(): ReadonlyMap<string, number> {
  return localRunningActivityAt;
}

function getLocalFirstRunningActivityAt(): ReadonlyMap<string, number> {
  return localFirstRunningActivityAt;
}

export function useLocalRunningActivityAtMap(enabled = true, basis: 'latest' | 'first' = 'latest'): ReadonlyMap<string, number> {
  const snapshot = basis === 'first' ? getLocalFirstRunningActivityAt : getLocalRunningActivityAtMap;
  return useSyncExternalStore(
    enabled ? subscribeRunningActivity : subscribeNever,
    enabled ? snapshot : getEmptyRunningActivityAt,
    enabled ? snapshot : getEmptyRunningActivityAt,
  );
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

function getLocalAutoRunStarts(): ReadonlyMap<string, number> {
  return autoRunStarts;
}

export function useLocalAutoRunStarts(): ReadonlyMap<string, number> {
  return useSyncExternalStore(subscribe, getLocalAutoRunStarts, getLocalAutoRunStarts);
}

export function getLastLocalAutoRunStart(sessionId: string): number | undefined {
  return lastAutoRunStarts.get(sessionId);
}
