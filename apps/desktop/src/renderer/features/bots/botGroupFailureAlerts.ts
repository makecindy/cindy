import { useSyncExternalStore } from 'react';
import * as dataOwnerGeneration from '@/contexts/dataOwnerGeneration';
import type { BotGroupFailureAlert, BotGroupSummary } from '../../../shared/botGroupChat';

const MAX_ENTRIES = 200;

let revision = 0;
const listeners = new Set<() => void>();
const dismissedByScope = new Map<string, Set<string>>();
let ownerSubscribed = false;

function scopeKey(groupId: string): string {
  try {
    const owner = dataOwnerGeneration.getDataOwnerGeneration?.().dataOwnerId?.trim();
    return `${owner || '__anonymous__'}\0${groupId}`;
  } catch {
    return `__anonymous__\0${groupId}`;
  }
}

function notify(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

function ensureOwnerSubscription(): void {
  if (ownerSubscribed) return;
  ownerSubscribed = true;
  try {
    dataOwnerGeneration.subscribeDataOwnerGeneration?.(() => {
      dismissedByScope.clear();
      notify();
    });
  } catch {
  }
}

export function subscribeBotGroupFailureAlerts(listener: () => void): () => void {
  ensureOwnerSubscription();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useBotGroupFailureAlertsRevision(): number {
  return useSyncExternalStore(subscribeBotGroupFailureAlerts, () => revision, () => revision);
}

export function getPendingInChatGroupFailures(
  group: Pick<BotGroupSummary, 'id' | 'failureAlerts'>,
): BotGroupFailureAlert[] {
  const alerts = group.failureAlerts;
  if (!alerts?.length) return [];
  const dismissed = dismissedByScope.get(scopeKey(group.id));
  return dismissed?.size ? alerts.filter(alert => !dismissed.has(alert.key)) : alerts;
}

export function dismissGroupFailureKeys(
  groupId: string,
  alerts: readonly Pick<BotGroupFailureAlert, 'key'>[],
): void {
  if (!groupId || !alerts.length) return;
  ensureOwnerSubscription();
  const key = scopeKey(groupId);
  const next = dismissedByScope.get(key) ?? new Set<string>();
  let changed = false;
  for (const alert of alerts) {
    if (!alert.key || next.has(alert.key)) continue;
    next.add(alert.key);
    changed = true;
  }
  if (!changed) return;
  while (next.size > MAX_ENTRIES) {
    const oldest = next.values().next().value;
    if (oldest !== undefined) next.delete(oldest);
  }
  dismissedByScope.delete(key);
  dismissedByScope.set(key, next);
  if (dismissedByScope.size > MAX_ENTRIES) {
    const oldestScope = dismissedByScope.keys().next().value;
    if (oldestScope !== undefined) dismissedByScope.delete(oldestScope);
  }
  notify();
}

export function restoreGroupFailureKeys(
  groupId: string,
  alerts: readonly Pick<BotGroupFailureAlert, 'key'>[],
): void {
  if (!groupId || !alerts.length) return;
  const key = scopeKey(groupId);
  const current = dismissedByScope.get(key);
  if (!current?.size) return;
  let changed = false;
  for (const alert of alerts) {
    if (alert.key && current.delete(alert.key)) changed = true;
  }
  if (!changed) return;
  if (current.size === 0) dismissedByScope.delete(key);
  notify();
}

export function resetBotGroupFailureAlertsForTest(): void {
  dismissedByScope.clear();
  notify();
}
