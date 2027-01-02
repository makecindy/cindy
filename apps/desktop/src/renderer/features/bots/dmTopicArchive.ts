import { useCallback, useMemo, useSyncExternalStore } from 'react';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { readSidebarOwnerStorage, sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';
import type { IndexedTopic } from './BotDmThreadIndexRows';

const listeners = new Set<() => void>();

function parseArchive(raw: string | null): Map<string, number> {
  if (!raw) return new Map();
  try {
    const entries: unknown = JSON.parse(raw);
    if (Array.isArray(entries)) {
      return new Map(entries.filter((entry): entry is [string, number] =>
        Array.isArray(entry) && typeof entry[0] === 'string' && Number.isFinite(entry[1])));
    }
  } catch {
    return new Map();
  }
  return new Map();
}

const activity = (topic: IndexedTopic) => topic.lastMessageAt ?? topic.updatedAt;

export function canArchiveTopic(topic: IndexedTopic) {
  return !topic.unreadCount && Number.isFinite(activity(topic));
}

export function useDmTopicArchive(botId: string, deviceId?: string) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ownerId = owner.dataOwnerId;
  const key = 'sidebar.dmTopicArchive.v1.' + JSON.stringify([deviceId ?? null, botId]);
  const subscribe = useCallback((notify: () => void) => {
    if (!ownerId) return () => {};
    const scopedKey = sidebarOwnerStorageKey(key, ownerId);
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === scopedKey) notify();
    };
    listeners.add(notify);
    window.addEventListener('storage', changed);
    return () => {
      listeners.delete(notify);
      window.removeEventListener('storage', changed);
    };
  }, [key, ownerId]);
  const read = () => readSidebarOwnerStorage(key, ownerId);
  const raw = useSyncExternalStore(subscribe, read);
  const entries = useMemo(() => parseArchive(raw), [raw]);
  const isArchived = (topic: IndexedTopic) => canArchiveTopic(topic) && entries.get(topic.sessionId) === activity(topic);
  const setArchived = (topic: IndexedTopic, archived: boolean) => {
    if (!isDataOwnerGenerationCurrent(owner) || !canArchiveTopic(topic)) return false;
    const next = parseArchive(read());
    if (archived) next.set(topic.sessionId, activity(topic));
    else next.delete(topic.sessionId);
    if (!writeSidebarOwnerStorage(key, ownerId, JSON.stringify([...next]))) return false;
    for (const notify of listeners) notify();
    return true;
  };
  return { isArchived, setArchived, owner, key };
}
