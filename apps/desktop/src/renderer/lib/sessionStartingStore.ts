import { useEffect, useSyncExternalStore } from 'react';

import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { dropStaleRemoteTerminalActivity } from '@/features/device-link/remoteSessionActivityStore';

export const SESSION_STARTING_TTL_MS = 120_000;

const listeners = new Set<() => void>();
const startingIds = new Set<string>();
const startingInputs = new Map<string, { clientId: string; terminal: boolean }>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let snapshot: ReadonlySet<string> = new Set();

function emit(): void {
  snapshot = new Set(startingIds);
  for (const listener of listeners) listener();
}

function clearTimer(sessionId: string): void {
  const timer = timers.get(sessionId);
  if (timer === undefined) return;
  clearTimeout(timer);
  timers.delete(sessionId);
}

export function hasStartingTerminal(sessionId: string): boolean {
  return startingInputs.get(sessionId)?.terminal === true;
}

export function getStartingInputClientId(sessionId: string): string | undefined {
  return startingInputs.get(sessionId)?.clientId;
}

export function noteStartingTerminal(sessionId: string, replyToClientId?: unknown): void {
  const input = startingInputs.get(sessionId);
  if (!input || input.terminal || input.clientId !== replyToClientId) return;
  input.terminal = true;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getStartingSessionIds(): ReadonlySet<string> {
  return snapshot;
}

export function markSessionStarting(sessionId: string, clientId?: string): void {
  if (!sessionId) return;
  const already = startingIds.has(sessionId);
  if (!already) {
    dropStaleRemoteTerminalActivity(sessionId, getSessionDeviceId(sessionId));
    startingIds.add(sessionId);
  }
  const newInput = !!clientId && startingInputs.get(sessionId)?.clientId !== clientId;
  if (newInput) startingInputs.set(sessionId, { clientId, terminal: false });
  clearTimer(sessionId);
  timers.set(
    sessionId,
    setTimeout(() => {
      timers.delete(sessionId);
      startingInputs.delete(sessionId);
      if (!startingIds.delete(sessionId)) return;
      emit();
    }, SESSION_STARTING_TTL_MS),
  );
  if (!already || newInput) emit();
}

export function clearSessionStarting(sessionId: string): void {
  if (!sessionId) return;
  clearTimer(sessionId);
  startingInputs.delete(sessionId);
  if (!startingIds.delete(sessionId)) return;
  emit();
}

export function absorbSessionStarting(settledSessionIds: Iterable<string>): void {
  let changed = false;
  for (const sessionId of settledSessionIds) {
    if (!startingIds.has(sessionId)) continue;
    clearTimer(sessionId);
    startingInputs.delete(sessionId);
    startingIds.delete(sessionId);
    changed = true;
  }
  if (changed) emit();
}

export function useStartingSessionIds(
  settledSessionIds?: ReadonlySet<string>,
): ReadonlySet<string> {
  const starting = useSyncExternalStore(subscribe, getStartingSessionIds, getStartingSessionIds);
  useEffect(() => {
    if (!settledSessionIds || settledSessionIds.size === 0) return;
    absorbSessionStarting(settledSessionIds);
  }, [settledSessionIds, starting]);
  return starting;
}

export function resetSessionStartingStoreForTests(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  startingIds.clear();
  startingInputs.clear();
  snapshot = new Set();
  listeners.clear();
}
