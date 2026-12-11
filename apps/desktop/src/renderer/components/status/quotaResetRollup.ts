import * as React from 'react';

export interface ChipWindowSlot {
  key: string;
  remainingPercent: number;
  resetsAtMs: number | null;
}

export const ROLLUP_DURATION_MS = 1200;
export const ROLLUP_SETTLE_MS = 700;

export const COUNTDOWN_TICK_SLOW_MS = 60_000;
export const COUNTDOWN_TICK_FAST_MS = 1_000;
const FAST_TICK_WINDOW_MS = 61_000;
const FAST_TICK_GRACE_MS = 5_000;
export const RESET_PENDING_MAX_MS = 10 * 60_000;

export function shouldCelebrateQuotaReset(
  prev: ChipWindowSlot | null,
  next: ChipWindowSlot | null,
  nowMs: number = Date.now(),
): boolean {
  if (!prev || !next || prev.key !== next.key) return false;
  return Number.isFinite(prev.remainingPercent)
    && Number.isFinite(next.remainingPercent)
    && next.remainingPercent - prev.remainingPercent >= 1
    && typeof prev.resetsAtMs === 'number'
    && typeof next.resetsAtMs === 'number'
    && Number.isFinite(prev.resetsAtMs)
    && Number.isFinite(next.resetsAtMs)
    && prev.resetsAtMs > 0
    && prev.resetsAtMs <= nowMs
    && next.resetsAtMs > nowMs;
}

export function rollupDisplayPercent(
  targetPercent: number,
  elapsedMs: number,
  durationMs: number = ROLLUP_DURATION_MS,
): number {
  if (elapsedMs >= durationMs || durationMs <= 0) return targetPercent;
  if (elapsedMs <= 0) return 0;
  const progress = elapsedMs / durationMs;
  const eased = 1 - Math.pow(1 - progress, 3);
  return targetPercent * eased;
}

export function computeCountdownTickDelayMs(
  resetsAtMsList: ReadonlyArray<number | null>,
  nowMs: number,
): number {
  let delay = COUNTDOWN_TICK_SLOW_MS;
  for (const resetsAtMs of resetsAtMsList) {
    if (typeof resetsAtMs !== 'number' || !Number.isFinite(resetsAtMs)) continue;
    const remainMs = resetsAtMs - nowMs;
    if (remainMs <= FAST_TICK_WINDOW_MS && remainMs > -FAST_TICK_GRACE_MS) {
      return COUNTDOWN_TICK_FAST_MS;
    }
    if (remainMs > FAST_TICK_WINDOW_MS) {
      delay = Math.min(delay, remainMs - FAST_TICK_WINDOW_MS);
    } else {
      const untilPendingExpiryMs = resetsAtMs + RESET_PENDING_MAX_MS - nowMs;
      if (untilPendingExpiryMs > 0) {
        delay = Math.min(delay, untilPendingExpiryMs);
      }
    }
  }
  return Math.max(COUNTDOWN_TICK_FAST_MS, delay);
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

interface RollupAnimation {
  key: string;
  resetsAtMs: number | null;
  targetPercent: number;
  startedAtMs: number;
}

export interface QuotaResetRollupState {
  percent: number;
  celebrating: boolean;
}

export function useQuotaResetRollup(slot: ChipWindowSlot | null): QuotaResetRollupState | null {
  const [prev, setPrev] = React.useState<ChipWindowSlot | null>(slot);
  const [anim, setAnim] = React.useState<RollupAnimation | null>(null);
  const [frameNowMs, setFrameNowMs] = React.useState(0);

  const staleCycle = prev && slot && prev.key === slot.key
    && typeof prev.resetsAtMs === 'number'
    && (slot.resetsAtMs === null || slot.resetsAtMs < prev.resetsAtMs);
  const nextBaseline = staleCycle ? { ...slot, resetsAtMs: prev.resetsAtMs } : slot;
  const slotChanged = prev?.key !== nextBaseline?.key
    || !Object.is(prev?.remainingPercent, nextBaseline?.remainingPercent)
    || !Object.is(prev?.resetsAtMs, nextBaseline?.resetsAtMs);
  if (anim && (!slot || anim.key !== slot.key || anim.resetsAtMs !== slot.resetsAtMs)) {
    setAnim(null);
  }
  if (slotChanged) {
    setPrev(nextBaseline);
    if (slot && shouldCelebrateQuotaReset(prev, slot) && !prefersReducedMotion()) {
      setAnim({
        key: slot.key,
        resetsAtMs: slot.resetsAtMs,
        targetPercent: slot.remainingPercent,
        startedAtMs: performance.now(),
      });
      setFrameNowMs(0);
    }
  }

  React.useEffect(() => {
    if (!anim) return undefined;
    let settleTimer: number | null = null;
    let rafId = requestAnimationFrame(function step(frameNow: number) {
      if (frameNow - anim.startedAtMs >= ROLLUP_DURATION_MS) {
        setFrameNowMs(frameNow);
        settleTimer = window.setTimeout(() => setAnim(null), ROLLUP_SETTLE_MS);
        return;
      }
      setFrameNowMs(frameNow);
      rafId = requestAnimationFrame(step);
    });
    return () => {
      cancelAnimationFrame(rafId);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
  }, [anim]);

  if (!slot) return null;
  if (anim && anim.key === slot.key) {
    const elapsed = Math.max(0, frameNowMs - anim.startedAtMs);
    return {
      percent: elapsed >= ROLLUP_DURATION_MS
        ? slot.remainingPercent
        : Math.round(rollupDisplayPercent(anim.targetPercent, elapsed)),
      celebrating: true,
    };
  }
  return { percent: slot.remainingPercent, celebrating: false };
}
