import { useEffect, useRef, useState } from 'react';

export const MAX_HIDDEN_HISTORY_CHASE_PAGES = 20;

export interface HiddenHistoryChaseInput {
  scope: string;
  enabled: boolean;
  visibleCount: number;
  canLoadEarlier: boolean;
  loading: boolean;
  cursor: string | null;
}

export interface HiddenHistoryChaseState {
  scope: string;
  pages: number;
  lastCursor: string | null;
  exhausted: boolean;
}

export function initialHiddenHistoryChase(scope: string): HiddenHistoryChaseState {
  return { scope, pages: 0, lastCursor: null, exhausted: false };
}

export function planHiddenHistoryChase(
  current: HiddenHistoryChaseState,
  input: HiddenHistoryChaseInput,
): { state: HiddenHistoryChaseState; load: boolean } {
  const state = current.scope === input.scope ? current : initialHiddenHistoryChase(input.scope);
  if (!input.enabled || input.visibleCount > 0 || !input.canLoadEarlier || input.loading || state.exhausted) {
    return { state, load: false };
  }
  if (state.pages >= MAX_HIDDEN_HISTORY_CHASE_PAGES || (state.pages > 0 && input.cursor === state.lastCursor)) {
    return { state: { ...state, exhausted: true }, load: false };
  }
  return { state: { ...state, pages: state.pages + 1, lastCursor: input.cursor }, load: true };
}

export function useHiddenHistoryChase(input: HiddenHistoryChaseInput, loadEarlier: () => void): boolean {
  const state = useRef(initialHiddenHistoryChase(input.scope));
  const load = useRef(loadEarlier);
  load.current = loadEarlier;
  const [exhaustedScope, setExhaustedScope] = useState<string | null>(null);
  const { scope, enabled, visibleCount, canLoadEarlier, loading, cursor } = input;
  useEffect(() => {
    const plan = planHiddenHistoryChase(state.current, { scope, enabled, visibleCount, canLoadEarlier, loading, cursor });
    state.current = plan.state;
    if (plan.state.exhausted) setExhaustedScope(scope);
    if (plan.load) load.current();
  }, [scope, enabled, visibleCount, canLoadEarlier, loading, cursor]);
  return enabled && visibleCount === 0 && canLoadEarlier && exhaustedScope !== scope;
}
