import { useCallback, useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { isHistoryViewUnavailable } from '@cindy/maker-shared/message-window';
import { recordMobileHealth } from './structuredDiagnosticEvents';

const HISTORY_CLEARED_CONFIRM_MS = 3_000;

type VisibleHistory = {
  identity: string;
  renderedCount: number;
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

export function displayedHistory({ identity, renderedCount, resets, clearedAtMs, tail, section }: {
  identity: string;
  renderedCount: number;
  clearedAtMs: number | null;
  resets: number;
  tail: VisibleHistory['snapshot'];
  section: { view: object; snapshot: VisibleHistory['snapshot'] | null } | null;
}): VisibleHistory {
  if (!section?.snapshot) return { identity, renderedCount, clearedAtMs, resets, snapshot: tail };
  let id = sectionIds.get(section.view);
  if (id === undefined) sectionIds.set(section.view, id = ++nextSectionId);
  return { identity: `${identity}:section${id}`, renderedCount, clearedAtMs, resets, snapshot: section.snapshot };
}

type Shown = Omit<VisibleHistory, 'snapshot' | 'renderedCount'> & {
  itemCount: number;
  clearVisibleMs: number | null;
  clearTickAt: number | null;
  seenClearedAtMs: number | null;
};

function visibleSinceClear({ clearVisibleMs, clearTickAt }: Shown, now: number): number {
  return (clearVisibleMs ?? 0) + (clearTickAt === null ? 0 : now - clearTickAt);
}

function stopClearClock(shown: Shown | null, now: number): void {
  if (!shown || shown.clearVisibleMs === null) return;
  shown.clearVisibleMs = visibleSinceClear(shown, now);
  shown.clearTickAt = null;
}

export function useHistoryClearedDiagnostics(history: VisibleHistory): void {
  const latest = useRef(history);
  latest.current = history;
  const foreground = useRef(false);
  const shown = useRef<Shown | null>(null);
  const confirmation = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopConfirming = useCallback(() => {
    if (confirmation.current) clearTimeout(confirmation.current);
    confirmation.current = null;
  }, []);

  const observe = useCallback(() => {
    const { identity, renderedCount: itemCount, clearedAtMs, resets, snapshot } = latest.current;
    if (shown.current?.identity !== identity) {
      stopConfirming();
      shown.current = null;
    }
    if (!foreground.current) return;
    const before = shown.current;
    const now = performance.now();
    if (itemCount > 0) {
      const stillShown = before && !confirmation.current;
      stopConfirming();
      const baseline = {
        clearedAtMs: stillShown ? before.clearedAtMs : clearedAtMs,
        resets: stillShown && !snapshot.items.length ? before.resets : resets,
      };
      const clock = !stillShown ? null
        : before.clearVisibleMs !== null ? { visible: before.clearVisibleMs, tick: before.clearTickAt ?? now }
          : (clearedAtMs ?? 0) > (baseline.clearedAtMs ?? 0) ? { visible: 0, tick: now } : null;
      shown.current = {
        identity,
        itemCount,
        ...baseline,
        clearVisibleMs: clock?.visible ?? null,
        clearTickAt: clock?.tick ?? null,
        seenClearedAtMs: clearedAtMs,
      };
      return;
    }
    if (!before || confirmation.current) return;
    stopClearClock(before, now);
    const lingered = (before.clearVisibleMs ?? 0) > HISTORY_CLEARED_CONFIRM_MS;
    const seenClearedAtMs = lingered ? before.seenClearedAtMs : before.clearedAtMs;
    confirmation.current = setTimeout(() => {
      confirmation.current = null;
      shown.current = null;
      const current = latest.current;
      if (current.resets !== before.resets || (current.clearedAtMs ?? 0) > (seenClearedAtMs ?? 0)) return;
      recordMobileHealth({
        code: 'MOBILE_HISTORY_CLEARED', action: emptyReason(current.snapshot),
        previousItemCount: before.itemCount, durationMs: performance.now() - now,
      });
    }, HISTORY_CLEARED_CONFIRM_MS);
  }, [stopConfirming]);

  useEffect(observe, [observe, history.identity, history.renderedCount, history.snapshot.items.length, history.resets, history.clearedAtMs]);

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
    sync(AppState.currentState);
    const subscription = AppState.addEventListener('change', sync);
    return () => {
      foreground.current = false;
      stopClearClock(shown.current, performance.now());
      stopConfirming();
      subscription.remove();
    };
  }, [observe, stopConfirming]));
}
