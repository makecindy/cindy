import { useCallback, useMemo, useState } from 'react';
import { compareDmTopics } from '@cindy/maker-shared';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { isTopic, topicUnread, type ProfileSession } from './CompanionThreadIndex';
import { useShownPinnedAt } from './topicPinState';
import type { RemoteSession } from './types';
import { useRemoteCompanionQuery } from './useRemoteCompanionQuery';

export interface CompanionPinnedTopic {
  task: RemoteSession;
  rootSessionId: string;
  rootClientId: string;
  unread: number;
}

type Tasks = readonly (RemoteSession | null)[];

export function useCompanionTopicPins(
  deviceId: string,
  sessions: readonly ProfileSession[] | undefined,
  { enabled, refreshKey }: { enabled: boolean; refreshKey: number },
) {
  const ids = useMemo(() => (sessions ?? []).filter(isTopic).map(({ id }) => id).sort(), [sessions]);
  const query = useRemoteCompanionQuery<Tasks>(deviceId, 'local-db:sessions:get-many', [ids],
    { enabled: enabled && ids.length > 0, refreshKey });
  const latest = Array.isArray(query.value) ? query.value as Tasks : null;
  const owner = getMobileAuthOwner();
  const scope = JSON.stringify([owner.accountKey, owner.generation, deviceId]);
  const [held, setHeld] = useState({ scope, tasks: latest });
  if (held.scope !== scope || (latest && latest !== held.tasks)) setHeld({ scope, tasks: latest });
  const tasks = latest ?? (held.scope === scope ? held.tasks : null);
  const taskById = useMemo(() => new Map((tasks ?? []).flatMap((task) =>
    task?.source === 'bot' && task.status === 'active' ? [[task.id, task] as const] : [])), [tasks]);
  const shownPinnedAt = useShownPinnedAt(deviceId);
  const pinnedAt = useCallback((sessionId: string) => shownPinnedAt(sessionId, taskById.get(sessionId)?.pinnedAt),
    [shownPinnedAt, taskById]);
  const pinned = useMemo<CompanionPinnedTopic[]>(() => (sessions ?? []).flatMap((row) => {
    const task = taskById.get(row.id);
    const { rootSessionId, rootClientId } = row.threadRoot ?? {};
    if (!isTopic(row) || !task || !rootSessionId || !rootClientId || !pinnedAt(row.id)) return [];
    return [{ task, rootSessionId, rootClientId, unread: topicUnread(row) }];
  }).sort((left, right) => compareDmTopics(
    { pinnedAt: pinnedAt(left.task.id), unread: false, at: 0 },
    { pinnedAt: pinnedAt(right.task.id), unread: false, at: 0 },
  )), [pinnedAt, sessions, taskById]);
  return { pinned, pinnedAt };
}
