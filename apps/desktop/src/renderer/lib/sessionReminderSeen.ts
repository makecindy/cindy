import { useEffect, useSyncExternalStore } from 'react';

import {
  getRemoteSessionActivity,
  subscribeRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import type { Session } from './ccAgent.types';
import { makerChatStore } from './makerChatStore';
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
  activity: string | null;
}

const seenReminders = new Map<string, SeenReminder>();
const listeners = new Set<() => void>();
let stopWatching: (() => void) | null = null;

function reminderKey(session: ReminderSession): string {
  return `${session.deviceLinkDeviceId ?? ''}:${session.id}`;
}

function currentActivity(session: ReminderSession): string | null {
  if (session.deviceLinkDeviceId) {
    const phase = getRemoteSessionActivity(session.id, session.deviceLinkDeviceId)?.phase;
    return phase === 'running' ? phase : null;
  }
  const info = makerChatStore.getRunningSnapshot().get(session.id);
  const requests = info?.pendingRequestKeys ?? [];
  if (!info?.isRunning && requests.length === 0) return null;
  return JSON.stringify([info?.turnStartedAt ?? null, requests]);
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
    if (activity === null || activity === seen.activity) continue;
    seenReminders.delete(key);
    changed = true;
  }
  if (changed) seenChanged();
}

function watchActivity(): void {
  if (stopWatching) return;
  const stopLocal = makerChatStore.subscribeAll(dropSupersededReminders);
  const stopRemote = subscribeRemoteSessionActivity(dropSupersededReminders);
  stopWatching = () => {
    stopLocal();
    stopRemote();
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
