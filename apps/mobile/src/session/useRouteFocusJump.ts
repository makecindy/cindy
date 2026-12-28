import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MobileQuestionJumpOutcome } from './useMobileQuestionJump';

export const ROUTE_FOCUS_HISTORY_WAIT_MS = 15_000;

export type RouteFocusStep = 'idle' | 'waiting' | 'jumping' | 'done' | 'legacy' | 'cancelled';

export function useRouteFocusJump({
  focusKey, clientId, inTimeline, historyReady, historyFailed, active, jump, cancelJump, onUnavailable,
  waitMs = ROUTE_FOCUS_HISTORY_WAIT_MS,
}: {
  focusKey: string | null;
  clientId: string | null;
  inTimeline: boolean;
  historyReady: boolean;
  historyFailed: boolean;
  active: boolean;
  jump: (clientId: string) => Promise<MobileQuestionJumpOutcome>;
  cancelJump: () => void;
  onUnavailable: () => void;
  waitMs?: number;
}): { step: RouteFocusStep; cancel: () => void } {
  const [state, setState] = useState<{ key: string | null; step: RouteFocusStep }>({ key: null, step: 'idle' });
  const step: RouteFocusStep = !focusKey || !clientId ? 'idle' : state.key === focusKey ? state.step : 'waiting';
  const latest = useRef({ jump, cancelJump, onUnavailable });
  useLayoutEffect(() => { latest.current = { jump, cancelJump, onUnavailable }; });
  const keyRef = useRef(focusKey);
  keyRef.current = focusKey;
  const stepRef = useRef(step);
  stepRef.current = step;
  const move = useCallback((key: string, next: RouteFocusStep) => {
    if (keyRef.current === key) setState({ key, step: next });
  }, []);

  useEffect(() => {
    if (step !== 'waiting' || !focusKey) return undefined;
    const timer = setTimeout(() => move(focusKey, 'legacy'), waitMs);
    return () => clearTimeout(timer);
  }, [focusKey, move, step, waitMs]);

  useEffect(() => {
    if (step !== 'waiting' || !focusKey || !clientId) return;
    if (inTimeline) return move(focusKey, 'done');
    if (!active) return move(focusKey, 'cancelled');
    if (historyFailed && !historyReady) return move(focusKey, 'legacy');
    if (!historyReady) return;
    move(focusKey, 'jumping');
    void (async () => {
      let outcome = await latest.current.jump(clientId);
      if (outcome === 'unavailable' && keyRef.current === focusKey && stepRef.current === 'jumping') {
        outcome = await latest.current.jump(clientId);
      }
      if (keyRef.current !== focusKey || stepRef.current !== 'jumping') return;
      if (outcome === 'unavailable') latest.current.onUnavailable();
      move(focusKey, 'done');
    })();
  }, [active, clientId, focusKey, historyFailed, historyReady, inTimeline, move, step]);

  const cancel = useCallback(() => {
    const key = keyRef.current;
    if (!key || (stepRef.current !== 'waiting' && stepRef.current !== 'jumping')) return;
    if (stepRef.current === 'jumping') latest.current.cancelJump();
    stepRef.current = 'cancelled';
    move(key, 'cancelled');
  }, [move]);

  useEffect(() => {
    if (step === 'jumping' && !active) cancel();
  }, [active, cancel, step]);

  return { step, cancel };
}
