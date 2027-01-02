import { useCallback, useEffect, useMemo, useState } from 'react';
import { compareDmTopics } from '@cindy/maker-shared';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { isTopic, topicUnread, type ProfileSession } from './CompanionThreadIndex';
import { useShownPinnedAt } from './topicPinState';
import type { RemoteSession } from './types';
import { subscribeCompanionTaskPatch, useRemoteCompanionQuery } from './useRemoteCompanionQuery';

export interface CompanionPinnedTopic {
  task: RemoteSession;
  rootSessionId: string;
  rootClientId: string;
  unread: number;
}

type Tasks = readonly (RemoteSession | null | undefined)[];
type KnownTasks = ReadonlyMap<string, RemoteSession>;
const NO_TASKS: KnownTasks = new Map();

function mergeTasks(known: KnownTasks, ids: readonly string[], latest: Tasks | null): KnownTasks {
  if (!latest) return known;
  return new Map(ids.flatMap((id, index) => {
    const task = latest[index] === undefined ? known.get(id) : latest[index];
    return task ? [[id, task] as const] : [];
  }));
}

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
  const [held, setHeld] = useState(() => ({ scope, latest, tasks: mergeTasks(NO_TASKS, ids, latest) }));
  let current = held;
  if (held.scope !== scope || (latest && latest !== held.latest)) {
    current = { scope, latest, tasks: mergeTasks(held.scope === scope ? held.tasks : NO_TASKS, ids, latest) };
    setHeld(current);
  }
  const { tasks } = current;
  useEffect(() => enabled ? subscribeCompanionTaskPatch((source, id, patch) => {
    if (source !== deviceId) return;
    setHeld((previous) => {
      const task = previous.tasks.get(id);
      return task ? { ...previous, tasks: new Map(previous.tasks).set(id, { ...task, ...patch }) } : previous;
    });
  }) : undefined, [deviceId, enabled]);
  const taskById = useMemo(() => new Map([...tasks].filter(([, task]) =>
    task.source === 'bot' && task.status === 'active')), [tasks]);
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
  const titleOf = useCallback((sessionId: string) => taskById.get(sessionId)?.title, [taskById]);
  return { pinned, pinnedAt, titleOf };
}
