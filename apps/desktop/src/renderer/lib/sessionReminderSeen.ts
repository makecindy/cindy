import { useEffect, useState, useSyncExternalStore } from 'react';

import {
  getPublishedAutomationScheduleSessionIndex,
  subscribePublishedAutomationScheduleSessionIndex,
} from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';
import { subscribeAllWorkerProjections } from '@/features/cc-agent/hooks/workerProjectionStore';
import { listOrcaLeadWorkerSignals } from '@/features/cc-agent/lib/orcaLeadWorkerAttention';
import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import {
  remoteProjectsStore,
  useStickyRemoteSessionDeviceId,
} from '@/features/device-link/remoteProjectsStore';
import {
  getRemoteSessionActivity,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import type { Session } from './ccAgent.types';
import { makerChatStore } from './makerChatStore';
import {
  announceViewing,
  isBeingViewed,
  isViewedElsewhere,
  stopViewing,
  subscribeViewedElsewhere,
} from './reminderViewing';
import { subscribeSessionAttention } from './sessionAttentionStore';
import { sessionsStore } from './sessionsStore';
import {
  clearSessionCompletedAway,
  isSessionReminderKind,
  subscribeWindowFocus,
  useSessionCompletedAway,
  useStrongReminderEnabled,
  type ReminderSession,
  type SessionReminderKind,
} from './strongReminder';

interface SeenReminder {
  session: ReminderSession;
  kinds: ReadonlySet<SessionReminderKind>;
  activity: ReadonlySet<string>;
}

const seenReminders = new Map<string, SeenReminder>();
const listeners = new Set<() => void>();
let stopWatching: (() => void) | null = null;

function currentActivity(session: ReminderSession): ReadonlySet<string> {
  const { id, deviceLinkDeviceId } = session;
  const activity = new Set<string>();
  const statuses = makerChatStore.getRunningSnapshot();
  if (deviceLinkDeviceId) {
    if (getRemoteSessionActivity(id, deviceLinkDeviceId)?.phase === 'running') activity.add('running');
  } else {
    const info = statuses.get(id);
    const requests = info?.pendingRequestKeys ?? [];
    if (info?.isRunning || requests.length > 0) activity.add(`turn:${info?.turnStartedAt ?? ''}`);
    for (const request of requests) activity.add(request);
  }
  for (const signal of listOrcaLeadWorkerSignals(id, deviceLinkDeviceId)) {
    activity.add(`worker:${signal}`);
  }
  const schedule = deviceLinkDeviceId
    ? remoteProjectsStore.getSessionScheduleInfo(id, deviceLinkDeviceId)
    : getPublishedAutomationScheduleSessionIndex().get(id);
  for (const runId of schedule?.unreadRunIds ?? []) activity.add(`schedule:${runId}`);
  for (const runId of schedule?.unreadFailedRunIds ?? []) activity.add(`schedule:${runId}`);
  return activity;
}

function seenChanged(): void {
  if (seenReminders.size === 0) {
    stopWatching?.();
    stopWatching = null;
  }
  for (const listener of listeners) listener();
}

function dropSupersededReminders(): void {
  let changed = false;
  for (const [key, seen] of seenReminders) {
    const activity = currentActivity(seen.session);
    if (isBeingViewed(seen.session) || [...activity].every((item) => seen.activity.has(item))) {
      seen.activity = activity;
      continue;
    }
    seenReminders.delete(key);
    changed = true;
  }
  if (changed) seenChanged();
}

function forgetRestartedPluginPage(session: ReminderSession, patch: Partial<Session>): void {
  if (patch.pluginPageActivityPhase === 'running') forgetReminderSeen(session);
}

function watchActivity(): void {
  if (stopWatching) return;
  const stops = [
    makerChatStore.subscribeAll(dropSupersededReminders),
    subscribeRemoteSessionActivity(dropSupersededReminders),
    subscribeSessionAttention(dropSupersededReminders),
    subscribePublishedAutomationScheduleSessionIndex(dropSupersededReminders),
    remoteProjectsStore.subscribe(dropSupersededReminders),
    sessionsStore.subscribe(dropSupersededReminders),
    subscribeAllWorkerProjections(dropSupersededReminders),
    sessionsStore.subscribePatches((id, patch) => forgetRestartedPluginPage({ id }, patch)),
    remoteProjectsStore.subscribePatches((deviceLinkDeviceId, id, patch) =>
      forgetRestartedPluginPage({ id, deviceLinkDeviceId }, patch),
    ),
  ];
  stopWatching = () => {
    for (const stop of stops) stop();
  };
}

export function markReminderSeen(session: ReminderSession, kind: SessionReminderKind): void {
  const key = sessionRowKey(session);
  const previous = seenReminders.get(key);
  if (previous?.kinds.has(kind)) return;
  seenReminders.set(key, {
    session: { id: session.id, deviceLinkDeviceId: session.deviceLinkDeviceId },
    kinds: new Set([...(previous?.kinds ?? []), kind]),
    activity: currentActivity(session),
  });
  watchActivity();
  seenChanged();
}

subscribeViewedElsewhere((viewing) => {
  if (!viewing?.session) return;
  clearSessionCompletedAway(viewing.session);
  if (viewing.kind === 'running') forgetReminderSeen(viewing.session);
  else if (isSessionReminderKind(viewing.kind)) markReminderSeen(viewing.session, viewing.kind);
});

export function forgetReminderSeen(session: ReminderSession): void {
  if (seenReminders.delete(sessionRowKey(session))) seenChanged();
}

function subscribeSeen(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useRemindersSeen(sessions: readonly ReminderSession[], kind: string): boolean {
  return useSyncExternalStore(
    subscribeSeen,
    () =>
      isSessionReminderKind(kind) &&
      sessions.length > 0 &&
      sessions.every((session) => seenReminders.get(sessionRowKey(session))?.kinds.has(kind) === true),
  );
}

export function useReminderViewed(session: ReminderSession, kind: string, shown: boolean): boolean {
  const enabled = useStrongReminderEnabled();
  const { id, deviceLinkDeviceId } = session;
  const openedDeviceId = useStickyRemoteSessionDeviceId(shown ? id : undefined);
  const opened = shown && (openedDeviceId ?? null) === (deviceLinkDeviceId ?? null);
  const viewedHere = useSyncExternalStore(
    subscribeWindowFocus,
    () => opened && document.hasFocus(),
  );
  const viewedElsewhere = useSyncExternalStore(subscribeViewedElsewhere, () =>
    isViewedElsewhere(session),
  );
  const viewed = viewedHere || viewedElsewhere;
  const [token] = useState(() => Symbol('reminder-viewing'));
  const seen = useRemindersSeen([session], kind);
  useEffect(() => {
    if (kind === 'running') forgetReminderSeen({ id, deviceLinkDeviceId });
  }, [deviceLinkDeviceId, id, kind]);
  useEffect(() => {
    if (enabled && viewed && !seen && isSessionReminderKind(kind)) {
      markReminderSeen({ id, deviceLinkDeviceId }, kind);
    }
  }, [deviceLinkDeviceId, enabled, id, kind, seen, viewed]);
  useEffect(() => {
    if (enabled && viewedHere) announceViewing(token, { id, deviceLinkDeviceId }, kind);
    else stopViewing(token);
  }, [deviceLinkDeviceId, enabled, id, kind, token, viewedHere]);
  useEffect(() => () => stopViewing(token), [token]);
  return viewed;
}

export function useSessionReminderTone(
  session: ReminderSession,
  kind: string,
  focusedPane: boolean,
): SessionReminderKind | null {
  const enabled = useStrongReminderEnabled();
  const completedAway = useSessionCompletedAway(session);
  const viewed = useReminderViewed(session, kind, focusedPane);
  const seen = useRemindersSeen([session], kind);
  const { id, deviceLinkDeviceId } = session;

  useEffect(() => {
    if (completedAway && (viewed || kind === 'running')) {
      clearSessionCompletedAway({ id, deviceLinkDeviceId });
    }
  }, [completedAway, deviceLinkDeviceId, id, kind, viewed]);

  if (!enabled || viewed) return null;
  if (isSessionReminderKind(kind) && !seen) return kind;
  return completedAway ? 'done' : null;
}
