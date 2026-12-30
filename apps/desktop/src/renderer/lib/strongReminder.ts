import { useCallback, useLayoutEffect, useState, useSyncExternalStore } from 'react';

import { sessionRowKey } from '@/features/cc-agent/sidebar/sessionRowKey';
import type { Session } from './ccAgent.types';

export type ReminderSession = Pick<Session, 'id' | 'deviceLinkDeviceId'>;
export type SessionReminderKind = 'done' | 'awaiting' | 'error';

export const STRONG_REMINDER_STORAGE_KEY = 'notifications.strongReminderEnabled';
export const STRONG_REMINDER_FLASH_MS = 2_700;

const enabledListeners = new Set<() => void>();
const completedAwayListeners = new Set<() => void>();
const lastTones = new Map<string, { tone: string | null; changedAt: number }>();
let completedAwayRows: ReadonlySet<string> = new Set();

function readEnabled(): boolean {
  try {
    return localStorage.getItem(STRONG_REMINDER_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

let enabledSnapshot = readEnabled();

function applyEnabled(next: boolean): void {
  if (enabledSnapshot === next) return;
  enabledSnapshot = next;
  lastTones.clear();
  replaceCompletedAway(new Set());
  for (const listener of enabledListeners) listener();
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === STRONG_REMINDER_STORAGE_KEY || event.key === null) applyEnabled(readEnabled());
  });
}

function subscribeEnabled(listener: () => void): () => void {
  enabledListeners.add(listener);
  return () => enabledListeners.delete(listener);
}

function subscribeCompletedAway(listener: () => void): () => void {
  completedAwayListeners.add(listener);
  return () => completedAwayListeners.delete(listener);
}

export function subscribeWindowFocus(listener: () => void): () => void {
  window.addEventListener('focus', listener);
  window.addEventListener('blur', listener);
  return () => {
    window.removeEventListener('focus', listener);
    window.removeEventListener('blur', listener);
  };
}

function replaceCompletedAway(next: ReadonlySet<string>): void {
  if (next.size === 0 && completedAwayRows.size === 0) return;
  completedAwayRows = next;
  for (const listener of completedAwayListeners) listener();
}

export function setStrongReminderEnabled(next: boolean): void {
  try {
    localStorage.setItem(STRONG_REMINDER_STORAGE_KEY, String(next));
  } catch {
  }
  applyEnabled(next);
}

export function useStrongReminderEnabled(): boolean {
  return useSyncExternalStore(subscribeEnabled, () => enabledSnapshot);
}

export function noteSessionCompletedAway(session: ReminderSession): void {
  const row = sessionRowKey(session);
  if (!enabledSnapshot || completedAwayRows.has(row)) return;
  replaceCompletedAway(new Set([...completedAwayRows, row]));
}

export function clearSessionCompletedAway(session: ReminderSession): void {
  const row = sessionRowKey(session);
  if (!completedAwayRows.has(row)) return;
  replaceCompletedAway(new Set([...completedAwayRows].filter((item) => item !== row)));
}

export function isSessionReminderKind(kind: string | null): kind is SessionReminderKind {
  return kind === 'done' || kind === 'awaiting' || kind === 'error';
}

export function observeReminderFlash(
  key: string,
  tone: string | null,
  now: number = Date.now(),
): number | null {
  let last = lastTones.get(key);
  if (!last || last.tone !== tone) {
    last = { tone, changedAt: last ? now : Number.NEGATIVE_INFINITY };
    lastTones.set(key, last);
  }
  const elapsed = now - last.changedAt;
  return isSessionReminderKind(tone) && elapsed < STRONG_REMINDER_FLASH_MS ? elapsed : null;
}

export function useReminderFlash(
  key: string,
  tone: string | null,
  suppressed = false,
): number | null {
  const enabled = useStrongReminderEnabled();
  const [elapsed, setElapsed] = useState<number | null>(null);
  useLayoutEffect(() => {
    const next = enabled ? observeReminderFlash(key, tone) : null;
    setElapsed(suppressed ? null : next);
  }, [enabled, key, suppressed, tone]);
  return elapsed;
}

export function useSessionCompletedAway(session: ReminderSession): boolean {
  const row = sessionRowKey(session);
  return useSyncExternalStore(
    subscribeCompletedAway,
    useCallback(() => completedAwayRows.has(row), [row]),
  );
}
