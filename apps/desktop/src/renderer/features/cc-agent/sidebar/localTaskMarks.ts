import { useMemo } from 'react';
import { useHiddenMarks, useLocalUnreadSource } from '@/components/sidebar/localUnread';
import type { Session } from '@/lib/ccAgent.types';
import { useSessionAttentionKinds, type AttentionKind } from '@/lib/sessionAttentionStore';
import type { AutomationScheduleSessionInfo } from '../lib/automationSidebarGrouping';
import { sessionActivityMs } from '../lib/dateSessionGrouping';

type Index = ReadonlyMap<string, AutomationScheduleSessionInfo>;

export function taskMarks(
  sessions: readonly Session[],
  kinds: ReadonlyMap<string, AttentionKind>,
  schedules: Index,
  plugins: readonly string[],
) {
  const items = new Map<string, string | null>();
  for (const session of sessions) {
    const id = session.id;
    if (session.status === 'deleted') continue;
    const kind = kinds.get(id);
    const schedule = schedules.get(id);
    if (!kind && !schedule?.hasUnreadRun) continue;
    const activity = kind ? sessionActivityMs(session) : 0;
    const runs = schedule?.hasUnreadRun ? [...schedule.unreadRunIds].sort() : [];
    const unsafe = !id || session.deviceLinkDeviceId || (kind && (kind !== 'done' || !activity))
      || schedule?.hasUnreadFailedRun || (schedule?.hasUnreadRun && (!runs.length || runs.some(run => !run)));
    items.set('task:' + id, unsafe ? null : JSON.stringify([activity, session.lastTurnEndedAt, runs]));
  }
  for (const id of plugins) items.set('task:' + id, null);
  return items;
}

export function useTaskMarks(
  sessions: readonly Session[], notifications: ReadonlySet<string>, schedules: Index, plugins: readonly string[],
) {
  const kinds = useSessionAttentionKinds();
  const items = useMemo(() => taskMarks(sessions, kinds, schedules, plugins), [sessions, kinds, schedules, plugins]);
  const hidden = useLocalUnreadSource(items);
  return useMemo(() => {
    if (!hidden.size) return { notifications, schedules };
    const visible = new Set(notifications);
    const index = new Map(schedules);
    for (const key of hidden.keys()) {
      if (!key.startsWith('task:')) continue;
      const id = key.slice(5);
      if (kinds.get(id) === 'done') visible.delete(id);
      const info = schedules.get(id);
      if (info?.hasUnreadRun && !info.hasUnreadFailedRun) {
        index.set(id, { ...info, hasUnreadRun: false });
      }
    }
    return { notifications: visible, schedules: index };
  }, [hidden, notifications, schedules, kinds]);
}

export function useVisibleNotifications(notifications: ReadonlySet<string>) {
  const hidden = useHiddenMarks();
  const kinds = useSessionAttentionKinds();
  return useMemo(() => {
    if (!hidden.size) return notifications;
    return new Set([...notifications].filter(id => kinds.get(id) !== 'done' || !hidden.has('task:' + id)));
  }, [notifications, hidden, kinds]);
}

export function useVisibleTaskKind(id: string, kind: AttentionKind | undefined) {
  const hidden = useHiddenMarks();
  return kind === 'done' && hidden.has('task:' + id) ? undefined : kind;
}

export function useVisibleTaskKinds(kinds: ReadonlyMap<string, AttentionKind>) {
  const hidden = useHiddenMarks();
  return useMemo(() => {
    if (!hidden.size) return kinds;
    const visible = new Map(kinds);
    for (const [id, kind] of kinds) {
      if (kind === 'done' && hidden.has('task:' + id)) visible.delete(id);
    }
    return visible;
  }, [hidden, kinds]);
}
