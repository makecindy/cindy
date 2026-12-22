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

export function useHistoryClearedDiagnostics(history: VisibleHistory): void {
  const latest = useRef(history);
  latest.current = history;
  const foreground = useRef(false);
  const shown = useRef<Omit<VisibleHistory, 'snapshot' | 'messageCount'> & { itemCount: number } | null>(null);
  const confirmation = useRef<ReturnType<typeof setTimeout> | null>(null);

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
      shown.current = {
        identity,
        itemCount,
        clearedAtMs: stillShown ? before.clearedAtMs : clearedAtMs,
        // 重置先清空历史窗口，旧消息会多留一会儿；窗口重新有内容才算重置结束。
        resets: before && !snapshot.items.length ? before.resets : resets,
      };
      return;
    }
    if (!before || confirmation.current) return;
    const emptiedAt = performance.now();
    confirmation.current = setTimeout(() => {
      confirmation.current = null;
      shown.current = null;
      const current = latest.current;
      if (current.resets !== before.resets || (current.clearedAtMs ?? 0) > (before.clearedAtMs ?? 0)) return;
      recordMobileHealth({
        code: 'MOBILE_HISTORY_CLEARED', action: emptyReason(current.snapshot),
        previousItemCount: before.itemCount, durationMs: performance.now() - emptiedAt,
      });
    }, HISTORY_CLEARED_CONFIRM_MS);
  }, [stopConfirming]);

  useEffect(observe, [observe, history.identity, history.messageCount, history.snapshot.items.length, history.resets]);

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
      stopConfirming();
      subscription.remove();
    };
  }, [observe, stopConfirming]));
}
