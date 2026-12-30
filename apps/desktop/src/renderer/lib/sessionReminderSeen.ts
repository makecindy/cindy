import { useEffect, useSyncExternalStore } from 'react';

import {
  getPublishedAutomationScheduleSessionIndex,
  subscribePublishedAutomationScheduleSessionIndex,
} from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';
import { listRetainedWorkerProjections } from '@/features/cc-agent/hooks/workerProjectionStore';
import { getRemoteOrcaQuestionLeadRows } from '@/features/cc-agent/lib/orcaLeadWorkerAttention';
import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  getRemoteSessionActivity,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import type { Session } from './ccAgent.types';
import { makerChatStore } from './makerChatStore';
import { getSessionAttentionKinds, subscribeSessionAttention } from './sessionAttentionStore';
import { sessionsStore } from './sessionsStore';
import {
  clearSessionCompletedAway,
  isSessionReminderKind,
  subscribeWindowFocus,
  useSessionCompletedAway,
  useStrongReminderEnabled,
  type SessionReminderKind,
} from './strongReminder';

export type ReminderSession = Pick<Session, 'id' | 'deviceLinkDeviceId'>;

interface SeenReminder {
  session: ReminderSession;
  kinds: ReadonlySet<SessionReminderKind>;
  activity: Set<string>;
}

const WORKER_CONDITION = 'worker-now:';
const seenReminders = new Map<string, SeenReminder>();
const listeners = new Set<() => void>();
let stopWatching: (() => void) | null = null;

function reminderKey(session: ReminderSession): string {
  return `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
}

function currentActivity(session: ReminderSession): Set<string> {
  const { id, deviceLinkDeviceId } = session;
  const activity = new Set<string>();
  const statuses = makerChatStore.getRunningSnapshot();
  if (deviceLinkDeviceId) {
    if (getRemoteSessionActivity(id, deviceLinkDeviceId)?.phase === 'running') activity.add('running');
    if (getRemoteOrcaQuestionLeadRows().has(sessionRowKey(session))) {
      activity.add(`${WORKER_CONDITION}question`);
    }
  } else {
    const info = statuses.get(id);
    const requests = info?.pendingRequestKeys ?? [];
    if (info?.isRunning || requests.length > 0) activity.add(`turn:${info?.turnStartedAt ?? ''}`);
    for (const request of requests) activity.add(request);
  }
  for (const [leadId, { workers }] of listRetainedWorkerProjections()) {
    if (leadId !== id) continue;
    for (const { sessionId, executionDevice } of workers) {
      const chatId = executionDevice?.remoteSessionId ?? sessionId;
      for (const request of statuses.get(chatId)?.pendingRequestKeys ?? []) {
        activity.add(`worker:${chatId}:${request}`);
      }
      if (executionDevice) {
        const remote = getRemoteSessionActivity(chatId, executionDevice.deviceId);
        if (remote?.phase === 'needs-interaction') activity.add(`${WORKER_CONDITION}question:${chatId}`);
      } else if (getSessionAttentionKinds().get(sessionId) === 'error') {
        activity.add(`${WORKER_CONDITION}error:${sessionId}`);
      }
    }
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
    for (const item of seen.activity) {
      if (item.startsWith(WORKER_CONDITION) && !activity.has(item)) seen.activity.delete(item);
    }
    if ([...activity].every((item) => seen.activity.has(item))) continue;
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
  const key = reminderKey(session);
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

export function forgetReminderSeen(session: ReminderSession): void {
  if (seenReminders.delete(reminderKey(session))) seenChanged();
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
      sessions.every((session) => seenReminders.get(reminderKey(session))?.kinds.has(kind) === true),
  );
}

export function useReminderViewed(session: ReminderSession, kind: string, shown: boolean): boolean {
  const enabled = useStrongReminderEnabled();
  const viewed = useSyncExternalStore(subscribeWindowFocus, () => shown && document.hasFocus());
  const seen = useRemindersSeen([session], kind);
  const { id, deviceLinkDeviceId } = session;
  useEffect(() => {
    if (enabled && viewed && !seen && isSessionReminderKind(kind)) {
      markReminderSeen({ id, deviceLinkDeviceId }, kind);
    }
  }, [deviceLinkDeviceId, enabled, id, kind, seen, viewed]);
  return viewed;
}

export function useSessionReminderTone(
  session: ReminderSession,
  kind: string,
  focusedPane: boolean,
): SessionReminderKind | null {
  const enabled = useStrongReminderEnabled();
  const completedAway = useSessionCompletedAway(session.id);
  const viewed = useReminderViewed(session, kind, focusedPane);
  const seen = useRemindersSeen([session], kind);
  const { id, deviceLinkDeviceId } = session;

  useEffect(() => {
    if (kind === 'running') forgetReminderSeen({ id, deviceLinkDeviceId });
  }, [deviceLinkDeviceId, id, kind]);
  useEffect(() => {
    if (completedAway && (viewed || kind === 'running')) clearSessionCompletedAway(id);
  }, [completedAway, id, kind, viewed]);

  if (!enabled || viewed) return null;
  if (isSessionReminderKind(kind) && !seen) return kind;
  return completedAway ? 'done' : null;
}
