import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { isHistoryViewUnavailable } from '@cindy/maker-shared/message-window';
import { recordMobileHealth } from './structuredDiagnosticEvents';

const HISTORY_CLEARED_CONFIRM_MS = 3_000;

type VisibleHistory = {
  identity: string;
  messageCount: number;
  clearedAtMs: number | null;
  resets: number;
  snapshot: { ready: boolean; stale?: boolean; error: unknown; items: readonly unknown[] };
};

function emptyReason({ ready, stale, error }: VisibleHistory['snapshot']): string {
  if (ready) return stale ? 'stale' : 'empty';
  if (isHistoryViewUnavailable(error)) return 'unavailable';
  return error ? 'failed' : 'loading';
}

const sectionIds = new WeakMap<object, number>();
let nextSectionId = 0;

export function displayedHistory({ identity, messageCount, resets, clearedAtMs, tail, section }: {
  identity: string;
  messageCount: number;
  clearedAtMs: number | null;
  resets: number;
  tail: VisibleHistory['snapshot'];
  section: { view: object; snapshot: VisibleHistory['snapshot'] | null } | null;
}): VisibleHistory {
  if (!section?.snapshot) return { identity, messageCount, clearedAtMs, resets, snapshot: tail };
  let id = sectionIds.get(section.view);
  if (id === undefined) sectionIds.set(section.view, id = ++nextSectionId);
  return { identity: `${identity}:section${id}`, messageCount: 0, clearedAtMs, resets, snapshot: section.snapshot };
}

export function useHistoryClearedDiagnostics(history: VisibleHistory): void {
  const latest = useRef(history);
  latest.current = history;
  const foreground = useRef(false);
  const shown = useRef<Omit<VisibleHistory, 'snapshot' | 'messageCount'> & {
    itemCount: number; clearSeenAt: number | null; seenClearedAtMs: number | null;
  } | null>(null);
  const confirmation = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hiddenAt = useRef<number | null>(null);

  const stopConfirming = useCallback(() => {
    if (confirmation.current) clearTimeout(confirmation.current);
    confirmation.current = null;
  }, []);

  const observe = useCallback(() => {
    const { identity, messageCount, clearedAtMs, resets, snapshot } = latest.current;
    const itemCount = snapshot.items.length || messageCount;
    if (shown.current?.identity !== identity) {
      stopConfirming();
      shown.current = null;
    }
    if (!foreground.current) return;
    const before = shown.current;
    if (itemCount > 0) {
      const stillShown = before && !confirmation.current;
      stopConfirming();
      const baseline = {
        clearedAtMs: stillShown ? before.clearedAtMs : clearedAtMs,
        resets: stillShown && !snapshot.items.length ? before.resets : resets,
      };
      const advanced = (clearedAtMs ?? 0) > (baseline.clearedAtMs ?? 0);
      shown.current = {
        identity,
        itemCount,
        ...baseline,
        clearSeenAt: stillShown ? before.clearSeenAt ?? (advanced ? performance.now() : null) : null,
        seenClearedAtMs: clearedAtMs,
      };
      return;
    }
    if (!before || confirmation.current) return;
    const emptiedAt = performance.now();
    const lingered = before.clearSeenAt !== null && emptiedAt - before.clearSeenAt > HISTORY_CLEARED_CONFIRM_MS;
    const seenClearedAtMs = lingered ? before.seenClearedAtMs : before.clearedAtMs;
    confirmation.current = setTimeout(() => {
      confirmation.current = null;
      shown.current = null;
      const current = latest.current;
      if (current.resets !== before.resets || (current.clearedAtMs ?? 0) > (seenClearedAtMs ?? 0)) return;
      recordMobileHealth({
        code: 'MOBILE_HISTORY_CLEARED', action: emptyReason(current.snapshot),
        previousItemCount: before.itemCount, durationMs: performance.now() - emptiedAt,
      });
    }, HISTORY_CLEARED_CONFIRM_MS);
  }, [stopConfirming]);

  useEffect(observe, [observe, history.identity, history.messageCount, history.snapshot.items.length, history.resets, history.clearedAtMs]);

  useFocusEffect(useCallback(() => {
    const sync = (state: string | null | undefined) => {
      foreground.current = state === 'active';
      if (foreground.current) {
        observe();
        return;
      }
      stopConfirming();
      shown.current = null;
    };
    if (hiddenAt.current !== null && shown.current?.clearSeenAt != null) {
      shown.current.clearSeenAt += performance.now() - hiddenAt.current;
    }
    hiddenAt.current = null;
    sync(AppState.currentState);
    const subscription = AppState.addEventListener('change', sync);
    return () => {
      foreground.current = false;
      hiddenAt.current = performance.now();
      stopConfirming();
      subscription.remove();
    };
  }, [observe, stopConfirming]));
}
