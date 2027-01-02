import { completionKey, runKey } from '@/lib/unreadSnapshot';
import { useMemo } from 'react';
import { unreadSnapshot, useHiddenMarks, useLocalUnreadSource } from '@/components/sidebar/localUnread';
import { sessionDoneEvent, useSessionAttentionKinds, type AttentionKind } from '@/lib/sessionAttentionStore';
import type { AutomationScheduleSessionInfo } from '../lib/automationSidebarGrouping';

type Index = ReadonlyMap<string, AutomationScheduleSessionInfo>;
type Hidden = ReadonlyMap<string, unknown>;

function taskKey(id: string) {
  return completionKey(id, sessionDoneEvent(id));
}

export function runMarks(index: Index, remote = false) {
  const items = new Map<string, string | null>();
  for (const [id, info] of index) {
    if (!info.hasUnreadRun && !info.hasUnreadFailedRun) continue;
    const failed = new Set(info.unreadFailedRunIds);
    const runs = new Set([...info.unreadRunIds, ...failed]);
    if (!runs.size || (info.hasUnreadFailedRun && !failed.size)) {
      items.set(JSON.stringify(['schedule', remote, id, info.scheduleId]), null);
    }
    for (const run of runs) {
      if (remote) {
        items.set(JSON.stringify(['remote-run', id, info.scheduleId, run]), null);
      } else {
        const key = runKey(run);
        items.set(key, !run || failed.has(run) || items.get(key) === null
          || (info.hasUnreadFailedRun && !failed.size) ? null : run);
      }
    }
  }
  return items;
}

export function useTaskMarks(schedules: Index, remote: Index, plugins: readonly string[]) {
  const kinds = useSessionAttentionKinds();
  const tasks = useMemo(() => {
    const items = new Map<string, string | null>();
    for (const [id, kind] of kinds) {
      const event = kind === 'done' && id ? sessionDoneEvent(id) : undefined;
      items.set(taskKey(id), (event?.startsWith('run:') ? event.slice(4) : event) || null);
    }
    return items;
  }, [kinds]);
  useLocalUnreadSource(tasks, 'tasks', unreadSnapshot(kinds));
  useLocalUnreadSource(useMemo(() => runMarks(schedules), [schedules]), 'runs', unreadSnapshot(schedules));
  useLocalUnreadSource(useMemo(() => runMarks(remote, true), [remote]), 'remote-runs', unreadSnapshot(remote));
  useLocalUnreadSource(new Map(plugins.map(id => ['plugin:' + id, null])), 'plugins', unreadSnapshot(plugins));
}

class NotificationView extends Set<string> {
  constructor(readonly source: ReadonlySet<string>) {
    super(source);
  }
}

export function notificationSource(view: ReadonlySet<string>) {
  return view instanceof NotificationView ? view.source : view;
}

export function visibleNotifications(
  notifications: ReadonlySet<string>, kinds: ReadonlyMap<string, AttentionKind>, schedules: Index,
  remote: Index, plugins: readonly string[], leads: ReadonlyMap<string, unknown>, hidden: Hidden,
) {
  if (!hidden.size && !remote.size) return notifications;
  const visible = new NotificationView(notifications);
  for (const id of notifications) {
    if (plugins.includes(id) || leads.has(id)) continue;
    const info = schedules.get(id);
    const kind = kinds.get(id);
    if (kind && (kind !== 'done' || !hidden.has(taskKey(id)))) continue;
    if (info?.hasUnreadFailedRun || (info?.hasUnreadRun &&
      (!info.unreadRunIds.length || info.unreadRunIds.some(run => !hidden.has(runKey(run)))))) continue;
    if (kind === 'done' || info?.hasUnreadRun) visible.delete(id);
  }
  return visible;
}

export function useVisibleNotifications(
  notifications: ReadonlySet<string>, schedules: Index, remote: Index, plugins: readonly string[],
  leads: ReadonlyMap<string, unknown>,
) {
  const hidden = useHiddenMarks();
  const kinds = useSessionAttentionKinds();
  return useMemo(() => visibleNotifications(notifications, kinds, schedules, remote, plugins, leads, hidden),
    [notifications, kinds, schedules, remote, plugins, leads, hidden]);
}

export function useVisibleTaskKind(id: string, kind: AttentionKind | undefined) {
  const hidden = useHiddenMarks();
  return kind === 'done' && hidden.size && hidden.has(taskKey(id)) ? undefined : kind;
}

export function useVisibleTaskKinds(kinds: ReadonlyMap<string, AttentionKind>) {
  const hidden = useHiddenMarks();
  return useMemo(() => {
    if (!hidden.size) return kinds;
    const visible = new Map(kinds);
    for (const [id, kind] of kinds) {
      if (kind === 'done' && hidden.has(taskKey(id))) visible.delete(id);
    }
    return visible;
  }, [hidden, kinds]);
}
