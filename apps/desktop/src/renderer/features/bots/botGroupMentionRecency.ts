/**
 * 本机持久化的「我在本群最近 @ 过的成员」时间戳，按账号（dataOwnerId）隔离。
 *
 * 仅用于群聊 `@` 候选列表的排序，不携带任何正文或凭证；切换账号立即切到对应命名空间，
 * `dataOwnerId === null` 时只留在内存，不写共享 localStorage。
 */
import { useSyncExternalStore } from 'react';
import {
  BOT_GROUP_RECENT_MENTION_STORAGE_MAX_ENTRIES,
  mergeBotGroupMentionRecency,
  recordBotGroupMentionRecency,
  type BotGroupMentionRecency,
} from '@cindy/maker-shared/botGroupPresentation';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const STORAGE_PREFIX = 'cindy.botGroup.recentMentions.v1.';
const MAX_GROUPS_PER_OWNER = 80;
const EMPTY_RECENCY: BotGroupMentionRecency = Object.freeze({});

type OwnerRecencyMap = Record<string, Record<string, number>>;

let loadedOwnerKey: string | null = null;
let loadedRaw: string | null = null;
let loadedMap: OwnerRecencyMap = {};
const sessionOnlyByOwner = new Map<string, OwnerRecencyMap>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

subscribeDataOwnerGeneration(() => {
  loadedOwnerKey = null;
  loadedRaw = null;
  loadedMap = {};
  notify();
});

function storageKey(ownerId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(ownerId)}`;
}

function parseStoredMap(raw: string | null): OwnerRecencyMap {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: OwnerRecencyMap = {};
    for (const [groupId, value] of Object.entries(parsed)) {
      if (!groupId || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const cleaned = mergeBotGroupMentionRecency(value as Record<string, number>);
      if (Object.keys(cleaned).length > 0) result[groupId] = cleaned;
    }
    return result;
  } catch {
    return {};
  }
}

function pruneGroups(map: OwnerRecencyMap): OwnerRecencyMap {
  const entries = Object.entries(map).filter(([, recency]) => Object.keys(recency).length > 0);
  if (entries.length <= MAX_GROUPS_PER_OWNER) return Object.fromEntries(entries);
  const scored = entries.map(([groupId, recency]) => ({
    groupId,
    recency,
    latest: Math.max(0, ...Object.values(recency)),
  }));
  scored.sort((a, b) => b.latest - a.latest || a.groupId.localeCompare(b.groupId));
  return Object.fromEntries(scored.slice(0, MAX_GROUPS_PER_OWNER).map(item => [item.groupId, item.recency]));
}

function readOwnerMap(ownerId: string | null): OwnerRecencyMap {
  const key = ownerId ?? '__session__';
  if (!ownerId) {
    loadedOwnerKey = key;
    loadedRaw = null;
    loadedMap = sessionOnlyByOwner.get(key) ?? {};
    return loadedMap;
  }
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(storageKey(ownerId));
  } catch {
    return loadedOwnerKey === key ? loadedMap : {};
  }
  if (loadedOwnerKey === key && loadedRaw === raw) return loadedMap;
  loadedOwnerKey = key;
  loadedRaw = raw;
  loadedMap = parseStoredMap(raw);
  return loadedMap;
}

function writeOwnerMap(ownerId: string | null, nextMap: OwnerRecencyMap): void {
  const pruned = pruneGroups(nextMap);
  const key = ownerId ?? '__session__';
  loadedOwnerKey = key;
  loadedMap = pruned;
  if (!ownerId) {
    loadedRaw = null;
    sessionOnlyByOwner.set(key, pruned);
    notify();
    return;
  }
  const serialized = JSON.stringify(pruned);
  loadedRaw = serialized;
  try {
    window.localStorage.setItem(storageKey(ownerId), serialized);
  } catch {
    // Storage quota or unavailable storage: keep in-memory state for this session.
  }
  notify();
}

function currentOwnerId(): string | null {
  const id = getDataOwnerGeneration()?.dataOwnerId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

export function readBotGroupMentionRecency(groupId: string): BotGroupMentionRecency {
  if (!groupId) return EMPTY_RECENCY;
  return readOwnerMap(currentOwnerId())[groupId] ?? EMPTY_RECENCY;
}

export function recordBotGroupMentionedTargets(
  groupId: string,
  botIds: readonly string[],
  now: number = Date.now(),
): void {
  if (!groupId || botIds.length === 0) return;
  const ownerId = currentOwnerId();
  const currentMap = readOwnerMap(ownerId);
  const nextGroup = recordBotGroupMentionRecency(
    currentMap[groupId],
    botIds,
    now,
    BOT_GROUP_RECENT_MENTION_STORAGE_MAX_ENTRIES,
  );
  if (Object.keys(nextGroup).length === 0) return;
  writeOwnerMap(ownerId, { ...currentMap, [groupId]: nextGroup });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useBotGroupMentionRecency(groupId: string): BotGroupMentionRecency {
  return useSyncExternalStore(
    subscribe,
    () => readBotGroupMentionRecency(groupId),
    () => EMPTY_RECENCY,
  );
}

export function resetBotGroupMentionRecencyForTests(): void {
  loadedOwnerKey = null;
  loadedRaw = null;
  loadedMap = {};
  sessionOnlyByOwner.clear();
  notify();
}
