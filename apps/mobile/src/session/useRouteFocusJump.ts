import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { mobileDebugLog } from '../debug/mobileDebugLog';
import type { MobileQuestionJumpOutcome } from './useMobileQuestionJump';

export const ROUTE_FOCUS_HISTORY_WAIT_MS = 15_000;
export const ROUTE_FOCUS_RETRY_MS = 500;
export const ROUTE_FOCUS_LEGACY_DEADLINE_MS = 15_000;

export type RouteFocusStep = 'idle' | 'waiting' | 'jumping' | 'retrying' | 'done' | 'legacy' | 'expired' | 'cancelled';

const budgeted = new Set<RouteFocusStep>(['waiting', 'jumping', 'retrying']);
const cancellable = new Set<RouteFocusStep>([...budgeted, 'legacy']);

export function useRouteFocusForeground(focusKey: string | null, appActive: boolean): boolean {
  const seen = useRef({ key: focusKey, active: false });
  if (seen.current.key !== focusKey) seen.current = { key: focusKey, active: false };
  if (appActive) seen.current.active = true;
  return appActive || !seen.current.active;
}

export function useRouteFocusJump({
  focusKey, clientId, inTimeline, historyReady, historyFailed, active, jump, cancelJump, onUnavailable, onLegacyTimeout,
  waitMs = ROUTE_FOCUS_HISTORY_WAIT_MS, retryMs = ROUTE_FOCUS_RETRY_MS, legacyMs = ROUTE_FOCUS_LEGACY_DEADLINE_MS,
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
  onLegacyTimeout: () => void;
  waitMs?: number;
  retryMs?: number;
  legacyMs?: number;
}): { step: RouteFocusStep; cancel: () => void; finishLegacy: (outcome: string) => void } {
  const [state, setState] = useState<{ key: string | null; step: RouteFocusStep }>({ key: null, step: 'idle' });
  const step: RouteFocusStep = !focusKey || !clientId ? 'idle' : state.key === focusKey ? state.step : 'waiting';
  const latest = useRef({ jump, cancelJump, onUnavailable, onLegacyTimeout });
  useLayoutEffect(() => { latest.current = { jump, cancelJump, onUnavailable, onLegacyTimeout }; });
  const keyRef = useRef(focusKey);
  keyRef.current = focusKey;
  const stepRef = useRef(step);
  stepRef.current = step;
  const budget = useRef({ key: null as string | null, remaining: waitMs });
  if (budget.current.key !== focusKey) budget.current = { key: focusKey, remaining: waitMs };
  const move = useCallback((key: string, next: RouteFocusStep, outcome?: string) => {
    if (keyRef.current !== key) return;
    stepRef.current = next;
    setState({ key, step: next });
    if (next === 'done' || next === 'legacy' || next === 'expired' || next === 'cancelled') {
      mobileDebugLog('info', 'device-link', '[route-focus]', { step: next, ...(outcome ? { outcome } : {}) });
    }
  }, []);

  const inBudget = budgeted.has(step);
  useEffect(() => {
    if (!inBudget || !active || !focusKey) return undefined;
    const started = Date.now();
    const timer = setTimeout(() => {
      if (keyRef.current !== focusKey || !budgeted.has(stepRef.current)) return;
      if (stepRef.current === 'jumping') latest.current.cancelJump();
      move(focusKey, 'legacy', 'timeout');
    }, budget.current.remaining);
    return () => {
      clearTimeout(timer);
      if (budget.current.key === focusKey) budget.current.remaining = Math.max(0, budget.current.remaining - (Date.now() - started));
    };
  }, [active, focusKey, inBudget, move]);

  useEffect(() => {
    if (step !== 'legacy' || !focusKey || !active) return undefined;
    const timer = setTimeout(() => {
      if (keyRef.current !== focusKey || stepRef.current !== 'legacy') return;
      move(focusKey, 'expired', 'legacy-timeout');
      latest.current.onLegacyTimeout();
    }, legacyMs);
    return () => clearTimeout(timer);
  }, [active, focusKey, legacyMs, move, step]);

  useEffect(() => {
    if (step !== 'retrying' || !focusKey || !active) return undefined;
    const timer = setTimeout(() => {
      if (keyRef.current === focusKey && stepRef.current === 'retrying') move(focusKey, 'waiting');
    }, retryMs);
    return () => clearTimeout(timer);
  }, [active, focusKey, move, retryMs, step]);

  useEffect(() => {
    if (step === 'legacy' && focusKey && inTimeline) return move(focusKey, 'done', 'in-timeline');
    if (step !== 'waiting' || !focusKey || !clientId) return;
    if (inTimeline) return move(focusKey, 'done', 'in-timeline');
    if (historyFailed && !historyReady) return move(focusKey, 'legacy', 'history-failed');
    if (!active || !historyReady) return;
    move(focusKey, 'jumping');
    void (async () => {
      let outcome = await latest.current.jump(clientId);
      const stillJumping = () => keyRef.current === focusKey && stepRef.current === 'jumping';
      if (outcome === 'unavailable' && stillJumping()) outcome = await latest.current.jump(clientId);
      if (!stillJumping()) return;
      if (outcome === 'stale') return move(focusKey, 'retrying');
      if (outcome === 'unavailable') latest.current.onUnavailable();
      move(focusKey, outcome === 'focused' ? 'done' : 'expired', outcome);
    })();
  }, [active, clientId, focusKey, historyFailed, historyReady, inTimeline, move, step]);

  const cancel = useCallback(() => {
    const key = keyRef.current;
    if (!key || !cancellable.has(stepRef.current)) return;
    if (stepRef.current === 'jumping') latest.current.cancelJump();
    move(key, 'cancelled', 'user');
  }, [move]);

  const finishLegacy = useCallback((outcome: string) => {
    const key = keyRef.current;
    if (key && stepRef.current === 'legacy') move(key, outcome === 'focused' ? 'done' : 'expired', outcome);
  }, [move]);

  return { step, cancel, finishLegacy };
}
