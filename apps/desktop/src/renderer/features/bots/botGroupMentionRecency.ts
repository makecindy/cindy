/**
 * 本机持久化的「我在本群最近 @ 过的成员」时间戳，按账号（dataOwnerId）隔离；
 * 未登录边界只留在内存，不写共享 localStorage。
 */
import { useSyncExternalStore } from 'react';
import {
  parseBotGroupMentionRecencyStore,
  updateBotGroupMentionRecencyStore,
  recordBotGroupMentionRecency,
  type BotGroupMentionRecency,
  type BotGroupMentionRecencyStore,
} from '@cindy/maker-shared/botGroupPresentation';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const STORAGE_PREFIX = 'cindy.botGroup.recentMentions.v1.';
const EMPTY: BotGroupMentionRecency = Object.freeze({});
const sessionOnly = new Map<string, BotGroupMentionRecencyStore>();
const listeners = new Set<() => void>();
let cache: { key: string; raw: string | null; store: BotGroupMentionRecencyStore } | null = null;

const notify = () => listeners.forEach(fn => fn());
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
subscribeDataOwnerGeneration(() => { cache = null; notify(); });

function ownerId(): string | null {
  const id = getDataOwnerGeneration()?.dataOwnerId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function readStore(owner: string | null): BotGroupMentionRecencyStore {
  if (!owner) return sessionOnly.get('__session__') ?? {};
  const key = `${STORAGE_PREFIX}${encodeURIComponent(owner)}`;
  let raw: string | null = null;
  try { raw = window.localStorage.getItem(key); } catch { return cache?.key === key ? cache.store : {}; }
  if (cache?.key === key && cache.raw === raw) return cache.store;
  const store = parseBotGroupMentionRecencyStore(raw);
  cache = { key, raw, store };
  return store;
}

export function readBotGroupMentionRecency(groupId: string): BotGroupMentionRecency {
  return groupId ? (readStore(ownerId())[groupId] ?? EMPTY) : EMPTY;
}

export function recordBotGroupMentionedTargets(groupId: string, botIds: readonly string[], now = Date.now()): void {
  if (botIds.length) recordBotGroupMentionTimes(groupId, recordBotGroupMentionRecency(undefined, botIds, now));
}

export function recordBotGroupMentionTimes(groupId: string, times: BotGroupMentionRecency): void {
  if (!groupId) return;
  const owner = ownerId();
  const current = readStore(owner);
  const pruned = updateBotGroupMentionRecencyStore(current, groupId, times);
  if (pruned === current) return;
  if (!owner) {
    sessionOnly.set('__session__', pruned);
  } else {
    const key = `${STORAGE_PREFIX}${encodeURIComponent(owner)}`;
    const raw = JSON.stringify(pruned);
    let persisted = cache?.key === key ? cache.raw : null;
    try { window.localStorage.setItem(key, raw); persisted = raw; } catch { /* keep in-memory recency */ }
    cache = { key, raw: persisted, store: pruned };
  }
  notify();
}

export function useBotGroupMentionRecency(groupId: string): BotGroupMentionRecency {
  return useSyncExternalStore(subscribe, () => readBotGroupMentionRecency(groupId), () => EMPTY);
}

export function resetBotGroupMentionRecencyForTests(): void {
  cache = null;
  sessionOnly.clear();
  notify();
}
