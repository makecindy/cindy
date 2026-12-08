import { useSyncExternalStore } from 'react';
import * as dataOwnerGeneration from '@/contexts/dataOwnerGeneration';
import type { BotGroupFailureAlert, BotGroupSummary } from '../../../shared/botGroupChat';

/**
 * Per-account persistent state for dismissed in-chat group failure locate alerts.
 * Sidebar red-dot read state is owned by Chat Server workspace `errorReadAt` (#16605);
 * this store tracks only whether a pending failure pill inside the group chat has been
 * located, viewed in the viewport/thread, or explicitly cleared.
 */
interface GroupFailureDismissState {
  dismissedBeforeAt: number;
  dismissedKeys: string[];
}

type StoreState = Record<string, GroupFailureDismissState>;

const STORAGE_PREFIX = 'cindy.botGroup.failureAlerts.v1.';
const MAX_GROUPS = 200;
const MAX_DISMISSED_KEYS = 50;

let revision = 0;
const listeners = new Set<() => void>();
const memoryFallback = new Map<string, StoreState>();
const unsavedOwners = new Set<string>();
const firstSightBaselines = new Map<string, number>();
let storageListenerBound = false;

function currentOwnerKey(): string | null {
  try {
    const id = dataOwnerGeneration.getDataOwnerGeneration?.().dataOwnerId;
    return typeof id === 'string' && id.trim() ? id.trim() : null;
  } catch {
    return null;
  }
}

function storageKey(owner: string): string {
  return `${STORAGE_PREFIX}${owner}`;
}

function notify(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

function ensureExternalSync(): void {
  if (storageListenerBound || typeof window === 'undefined') return;
  storageListenerBound = true;
  try {
    dataOwnerGeneration.subscribeDataOwnerGeneration?.(() => {
      memoryFallback.delete('__anonymous__');
      unsavedOwners.clear();
      firstSightBaselines.clear();
      notify();
    });
  } catch {
    // Partial test mocks may omit subscribeDataOwnerGeneration.
  }
  window.addEventListener('storage', (event) => {
    const owner = currentOwnerKey();
    if (!owner || event.key !== storageKey(owner)) return;
    unsavedOwners.delete(owner);
    notify();
  });
}

function sanitizeGroupState(raw: unknown): GroupFailureDismissState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const dismissedBeforeAt = typeof value.dismissedBeforeAt === 'number' && Number.isFinite(value.dismissedBeforeAt) && value.dismissedBeforeAt >= 0
    ? Math.floor(value.dismissedBeforeAt) : 0;
  const dismissedKeys = Array.isArray(value.dismissedKeys)
    ? [...new Set(value.dismissedKeys.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 200))].slice(-MAX_DISMISSED_KEYS)
    : [];
  return { dismissedBeforeAt, dismissedKeys };
}

function readStore(): StoreState {
  const owner = currentOwnerKey();
  if (!owner) return memoryFallback.get('__anonymous__') ?? {};
  if (unsavedOwners.has(owner)) return memoryFallback.get(owner) ?? {};
  try {
    const raw = window.localStorage.getItem(storageKey(owner));
    if (!raw) return memoryFallback.get(owner) ?? {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: StoreState = {};
    for (const [groupId, entry] of Object.entries(parsed).slice(-MAX_GROUPS)) {
      if (!groupId || groupId.length > 200) continue;
      const clean = sanitizeGroupState(entry);
      if (clean) out[groupId] = clean;
    }
    memoryFallback.set(owner, out);
    return out;
  } catch {
    return memoryFallback.get(owner) ?? {};
  }
}

function writeStore(next: StoreState): void {
  const entries = Object.entries(next).slice(-MAX_GROUPS);
  const trimmed: StoreState = Object.fromEntries(entries);
  const owner = currentOwnerKey();
  if (!owner) {
    memoryFallback.set('__anonymous__', trimmed);
    notify();
    return;
  }
  memoryFallback.set(owner, trimmed);
  try {
    window.localStorage.setItem(storageKey(owner), JSON.stringify(trimmed));
    unsavedOwners.delete(owner);
  } catch {
    // Keep the newer in-memory state authoritative for this session when storage writes fail.
    unsavedOwners.add(owner);
  }
  notify();
}

function mutateGroup(groupId: string, updater: (current: GroupFailureDismissState | undefined) => GroupFailureDismissState | null): void {
  if (!groupId) return;
  const store = readStore();
  const prev = store[groupId];
  const next = updater(prev);
  if (!next) return;
  if (prev && prev.dismissedBeforeAt === next.dismissedBeforeAt
    && prev.dismissedKeys.length === next.dismissedKeys.length
    && prev.dismissedKeys.every((key, idx) => key === next.dismissedKeys[idx])) {
    return;
  }
  writeStore({ ...store, [groupId]: next });
}

/** First-sight baseline: failures older than the latest main-chat message are ignored on initial load. */
export function groupFailureBaseline(group: Pick<BotGroupSummary, 'lastMessage'>): number {
  const lastAt = group.lastMessage?.createdAt;
  return typeof lastAt === 'number' && Number.isFinite(lastAt) && lastAt > 0 ? Math.floor(lastAt) - 1 : 0;
}

/**
 * Returns the pinned baseline for a group: persisted `dismissedBeforeAt` if present,
 * otherwise the first-observed `lastMessage.createdAt - 1` so subsequent ordinary messages
 * never push the baseline past an unviewed failure alert.
 */
export function resolveGroupFailureBaseline(group: Pick<BotGroupSummary, 'id' | 'lastMessage'>): number {
  const persisted = readStore()[group.id];
  if (persisted) return persisted.dismissedBeforeAt;
  const memKey = `${currentOwnerKey() ?? '__anonymous__'}\0${group.id}`;
  const existing = firstSightBaselines.get(memKey);
  if (existing !== undefined) return existing;
  const baseline = groupFailureBaseline(group);
  firstSightBaselines.set(memKey, baseline);
  if (firstSightBaselines.size > MAX_GROUPS) firstSightBaselines.delete(firstSightBaselines.keys().next().value!);
  return baseline;
}

/** Persists the first-sight baseline once so an unviewed failure survives reload even as new messages arrive. */
export function pinGroupFailureBaseline(groupId: string, baseline: number): void {
  if (!groupId) return;
  mutateGroup(groupId, (prev) => {
    if (prev) return null;
    return { dismissedBeforeAt: Math.max(0, Math.floor(baseline)), dismissedKeys: [] };
  });
}

export function subscribeBotGroupFailureAlerts(listener: () => void): () => void {
  ensureExternalSync();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useBotGroupFailureAlertsRevision(): number {
  return useSyncExternalStore(subscribeBotGroupFailureAlerts, () => revision, () => revision);
}

/** In-chat pending own failure alerts (not yet located, viewed in viewport/thread, or dismissed). */
export function getPendingInChatGroupFailures(
  group: Pick<BotGroupSummary, 'id' | 'failureAlerts' | 'lastMessage'>,
): BotGroupFailureAlert[] {
  const alerts = group.failureAlerts;
  if (!alerts?.length) return [];
  const state = readStore()[group.id];
  const beforeAt = state ? state.dismissedBeforeAt : resolveGroupFailureBaseline(group);
  const dismissed = state ? new Set(state.dismissedKeys) : null;
  return alerts.filter(alert => alert.updatedAt > beforeAt && !dismissed?.has(alert.key));
}

/** Dismiss specific located or viewport-visible failure alerts immediately. */
export function dismissGroupFailureKeys(
  groupId: string,
  alerts: readonly Pick<BotGroupFailureAlert, 'key' | 'updatedAt'>[],
  baseline = 0,
): void {
  if (!alerts.length) return;
  mutateGroup(groupId, (prev) => {
    const base = prev ?? { dismissedBeforeAt: Math.max(0, Math.floor(baseline)), dismissedKeys: [] };
    const nextKeys = new Set(base.dismissedKeys);
    for (const alert of alerts) {
      if (alert.key) nextKeys.add(alert.key);
    }
    return {
      dismissedBeforeAt: base.dismissedBeforeAt,
      dismissedKeys: [...nextKeys].slice(-MAX_DISMISSED_KEYS),
    };
  });
}

/** Dismiss all currently pending in-chat failure alerts for this group (e.g., clicking × or Clear all). */
export function dismissAllGroupFailures(
  groupId: string,
  alerts: readonly Pick<BotGroupFailureAlert, 'key' | 'updatedAt'>[],
  baseline = 0,
): void {
  if (!alerts.length) return;
  mutateGroup(groupId, (prev) => {
    const base = prev ?? { dismissedBeforeAt: Math.max(0, Math.floor(baseline)), dismissedKeys: [] };
    let maxAt = base.dismissedBeforeAt;
    const nextKeys = new Set(base.dismissedKeys);
    for (const alert of alerts) {
      if (alert.key) nextKeys.add(alert.key);
      if (Number.isFinite(alert.updatedAt) && alert.updatedAt > maxAt) maxAt = Math.floor(alert.updatedAt);
    }
    return {
      dismissedBeforeAt: maxAt,
      dismissedKeys: [...nextKeys].slice(-MAX_DISMISSED_KEYS),
    };
  });
}

/** Test-only helper to reset in-memory state between cases. */
export function resetBotGroupFailureAlertsForTest(): void {
  memoryFallback.clear();
  unsavedOwners.clear();
  firstSightBaselines.clear();
  notify();
}
