import { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';

export type SessionReminderKind = 'done' | 'awaiting' | 'error';

export const STRONG_REMINDER_STORAGE_KEY = 'notifications.strongReminderEnabled';
export const STRONG_REMINDER_FLASH_MS = 2_700;

const enabledListeners = new Set<() => void>();
const completedAwayListeners = new Set<() => void>();
const lastTones = new Map<string, { tone: string | null; changedAt: number }>();
let completedAwaySessionIds: ReadonlySet<string> = new Set();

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

function subscribeWindowFocus(listener: () => void): () => void {
  window.addEventListener('focus', listener);
  window.addEventListener('blur', listener);
  return () => {
    window.removeEventListener('focus', listener);
    window.removeEventListener('blur', listener);
  };
}

function replaceCompletedAway(next: ReadonlySet<string>): void {
  if (next.size === 0 && completedAwaySessionIds.size === 0) return;
  completedAwaySessionIds = next;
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

export function noteSessionCompletedAway(sessionId: string): void {
  if (!enabledSnapshot || completedAwaySessionIds.has(sessionId)) return;
  replaceCompletedAway(new Set([...completedAwaySessionIds, sessionId]));
}

export function clearSessionCompletedAway(sessionId: string): void {
  if (!completedAwaySessionIds.has(sessionId)) return;
  replaceCompletedAway(new Set([...completedAwaySessionIds].filter((id) => id !== sessionId)));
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

export function useSessionReminderTone(
  sessionId: string,
  kind: string,
  focusedPane: boolean,
): SessionReminderKind | null {
  const enabled = useStrongReminderEnabled();
  const windowFocused = useSyncExternalStore(subscribeWindowFocus, () => document.hasFocus());
  const completedAway = useSyncExternalStore(
    subscribeCompletedAway,
    useCallback(() => completedAwaySessionIds.has(sessionId), [sessionId]),
  );
  const [seenKind, setSeenKind] = useState<string | null>(null);
  const viewed = focusedPane && windowFocused;

  useEffect(() => {
    setSeenKind((current) => (viewed || current === kind ? kind : null));
    if (viewed || kind === 'running') clearSessionCompletedAway(sessionId);
  }, [completedAway, kind, sessionId, viewed]);

  if (!enabled || viewed) return null;
  if (isSessionReminderKind(kind) && seenKind !== kind) return kind;
  return completedAway ? 'done' : null;
}
