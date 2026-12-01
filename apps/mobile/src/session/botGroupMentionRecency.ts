/**
 * 手机端本机持久化的「我在本群最近 @ 过的成员」时间戳，按账号/设备作用域隔离；
 * 存储不可用时静默回退到内存态。
 */
import { useEffect, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  mergeBotGroupMentionRecency,
  parseBotGroupMentionRecencyStore,
  pruneBotGroupMentionRecency,
  pruneBotGroupMentionRecencyStore,
  recordBotGroupMentionRecency,
  type BotGroupMentionRecency,
  type BotGroupMentionRecencyStore,
} from '@cindy/maker-shared/botGroupPresentation';

const STORAGE_PREFIX = 'cindy.mobile.botGroup.recentMentions.v1.';
const EMPTY: BotGroupMentionRecency = Object.freeze({});
const scopes = new Map<string, { store: BotGroupMentionRecencyStore; loaded?: Promise<boolean>; writes: Promise<void> }>();
const listeners = new Set<() => void>();

const notify = () => listeners.forEach(fn => fn());
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const storageKey = (scopeKey: string) => `${STORAGE_PREFIX}${encodeURIComponent(scopeKey)}`;

function stateFor(scopeKey: string) {
  let state = scopes.get(scopeKey);
  if (!state) scopes.set(scopeKey, state = { store: {}, writes: Promise.resolve() });
  return state;
}

function loadScope(scopeKey: string): Promise<boolean> {
  const state = stateFor(scopeKey);
  if (state.loaded) return state.loaded;
  state.loaded = AsyncStorage.getItem(storageKey(scopeKey))
    .then(raw => {
      const stored = parseBotGroupMentionRecencyStore(raw);
      if (Object.keys(stored).length === 0) return true;
      for (const [id, current] of Object.entries(state.store)) {
        stored[id] = pruneBotGroupMentionRecency(mergeBotGroupMentionRecency(stored[id], current));
      }
      state.store = pruneBotGroupMentionRecencyStore(stored);
      notify();
      return true;
    })
    .catch(() => {
      state.loaded = undefined;
      return false;
    });
  return state.loaded;
}

export function readMobileBotGroupMentionRecency(scopeKey: string, groupId: string | undefined): BotGroupMentionRecency {
  return scopeKey && groupId ? (scopes.get(scopeKey)?.store[groupId] ?? EMPTY) : EMPTY;
}

export function recordMobileBotGroupMentionedTargets(scopeKey: string, groupId: string | undefined, botIds: readonly string[], now = Date.now()): void {
  if (botIds.length) saveMentionTimes(scopeKey, groupId, recordBotGroupMentionRecency(undefined, botIds, now));
}

function saveMentionTimes(scopeKey: string, groupId: string | undefined, times: BotGroupMentionRecency): void {
  if (!scopeKey || !groupId) return;
  const state = stateFor(scopeKey);
  const previous = state.store[groupId] ?? EMPTY;
  if (!Object.entries(times).some(([id, at]) => at > (previous[id] ?? 0))) return;
  const nextGroup = pruneBotGroupMentionRecency(mergeBotGroupMentionRecency(previous, times));
  if (!Object.entries(nextGroup).some(([id, at]) => at !== previous[id])) return;
  const loaded = loadScope(scopeKey);
  const nextStore = pruneBotGroupMentionRecencyStore({ ...state.store, [groupId]: nextGroup });
  if (!nextStore[groupId]) return;
  state.store = nextStore;
  notify();
  state.writes = state.writes.then(async () => {
    if (!await loaded) return;
    await AsyncStorage.setItem(storageKey(scopeKey), JSON.stringify(state.store));
  }).catch(() => undefined);
}

export function useMobileBotGroupMentionRecency(scopeKey: string, groupId: string | undefined, history?: BotGroupMentionRecency | null): BotGroupMentionRecency {
  const recency = useSyncExternalStore(subscribe, () => readMobileBotGroupMentionRecency(scopeKey, groupId), () => EMPTY);
  useEffect(() => { if (scopeKey && groupId) loadScope(scopeKey); }, [scopeKey, groupId]);
  useEffect(() => { if (history) saveMentionTimes(scopeKey, groupId, history); }, [scopeKey, groupId, history]);
  return recency;
}

export function resetMobileBotGroupMentionRecencyForTests(): void {
  scopes.clear();
  notify();
}
