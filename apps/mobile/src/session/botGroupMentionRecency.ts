/**
 * 手机端本机持久化的「我在本群最近 @ 过的成员」时间戳，按账号/设备作用域隔离。
 *
 * 仅用于群聊 `@` 候选列表的排序，不携带任何正文或凭证；存储失败或不可用时静默回退到内存态。
 */
import { useEffect, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  BOT_GROUP_RECENT_MENTION_STORAGE_MAX_ENTRIES,
  mergeBotGroupMentionRecency,
  recordBotGroupMentionRecency,
  type BotGroupMentionRecency,
} from '@cindy/maker-shared/botGroupPresentation';

const STORAGE_PREFIX = 'cindy.mobile.botGroup.recentMentions.v1.';
const MAX_GROUPS_PER_SCOPE = 80;
const EMPTY_RECENCY: BotGroupMentionRecency = Object.freeze({});

type ScopeRecencyMap = Record<string, Record<string, number>>;

interface ScopeState {
  map: ScopeRecencyMap;
  loaded?: Promise<void>;
  revision: number;
  writes: Promise<void>;
}

const scopes = new Map<string, ScopeState>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function storageKey(scopeKey: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(scopeKey)}`;
}

function parseStoredMap(raw: string | null): ScopeRecencyMap {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: ScopeRecencyMap = {};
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

function pruneGroups(map: ScopeRecencyMap): ScopeRecencyMap {
  const entries = Object.entries(map).filter(([, recency]) => Object.keys(recency).length > 0);
  if (entries.length <= MAX_GROUPS_PER_SCOPE) return Object.fromEntries(entries);
  const scored = entries.map(([groupId, recency]) => ({
    groupId,
    recency,
    latest: Math.max(0, ...Object.values(recency)),
  }));
  scored.sort((a, b) => b.latest - a.latest || a.groupId.localeCompare(b.groupId));
  return Object.fromEntries(scored.slice(0, MAX_GROUPS_PER_SCOPE).map(item => [item.groupId, item.recency]));
}

function stateFor(scopeKey: string): ScopeState {
  let state = scopes.get(scopeKey);
  if (!state) {
    state = { map: {}, revision: 0, writes: Promise.resolve() };
    scopes.set(scopeKey, state);
  }
  return state;
}

function loadScope(scopeKey: string): Promise<void> {
  const state = stateFor(scopeKey);
  if (!state.loaded) {
    const initialRevision = state.revision;
    state.loaded = AsyncStorage.getItem(storageKey(scopeKey))
      .then(raw => {
        const stored = parseStoredMap(raw);
        if (Object.keys(stored).length === 0) return;
        if (state.revision === initialRevision) {
          state.map = pruneGroups(stored);
        } else {
          // Merge loaded history under newer in-memory writes from this session.
          const merged: ScopeRecencyMap = { ...stored };
          for (const [groupId, currentGroup] of Object.entries(state.map)) {
            merged[groupId] = mergeBotGroupMentionRecency(stored[groupId], currentGroup);
          }
          state.map = pruneGroups(merged);
        }
        notify();
      })
      .catch(() => undefined);
  }
  return state.loaded;
}

export function readMobileBotGroupMentionRecency(scopeKey: string, groupId: string | undefined): BotGroupMentionRecency {
  if (!scopeKey || !groupId) return EMPTY_RECENCY;
  return scopes.get(scopeKey)?.map[groupId] ?? EMPTY_RECENCY;
}

export function recordMobileBotGroupMentionedTargets(
  scopeKey: string,
  groupId: string | undefined,
  botIds: readonly string[],
  now: number = Date.now(),
): void {
  if (!scopeKey || !groupId || botIds.length === 0) return;
  const state = stateFor(scopeKey);
  const nextGroup = recordBotGroupMentionRecency(
    state.map[groupId],
    botIds,
    now,
    BOT_GROUP_RECENT_MENTION_STORAGE_MAX_ENTRIES,
  );
  if (Object.keys(nextGroup).length === 0) return;
  state.revision += 1;
  state.map = pruneGroups({ ...state.map, [groupId]: nextGroup });
  notify();
  const payload = JSON.stringify(state.map);
  state.writes = state.writes
    .catch(() => undefined)
    .then(() => AsyncStorage.setItem(storageKey(scopeKey), payload))
    .catch(() => undefined);
}

export function useMobileBotGroupMentionRecency(
  scopeKey: string,
  groupId: string | undefined,
): BotGroupMentionRecency {
  const recency = useSyncExternalStore(
    subscribe,
    () => readMobileBotGroupMentionRecency(scopeKey, groupId),
    () => EMPTY_RECENCY,
  );
  useEffect(() => {
    if (scopeKey && groupId) void loadScope(scopeKey);
  }, [scopeKey, groupId]);
  return recency;
}

export function resetMobileBotGroupMentionRecencyForTests(): void {
  scopes.clear();
  notify();
}
