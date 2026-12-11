import type { VoiceInputState } from '@cindy/voice-input-core';

export const COMPOSER_LONG_PRESS_VOICE_INPUT_MS = 600;
export const COMPOSER_LONG_PRESS_HOLD_WARMUP_MS = 240;
export const COMPOSER_LONG_PRESS_MOVE_TOLERANCE_PX = 4;

export type ComposerLongPressPoint = { x: number; y: number };

export function isComposerLongPressVoiceReady(): boolean {
  return window.electronAPI?.voiceInput?.getMicrophonePermissionCached?.().ok === true;
}

export type ComposerLongPressVoiceGestureOptions = {
  holdMs?: number;
  warmupDelayMs?: number;
  moveTolerancePx?: number;
  getState: () => VoiceInputState;
  prepare?: () => (() => void) | void;
  onHoldWarmup?: () => (() => void) | void;
  start: () => boolean | void | Promise<boolean | void>;
  stop: () => void | Promise<void>;
  onHoldStart?: () => void;
  onHoldEnd?: () => void;
};

export type ComposerLongPressVoiceGesture = {
  press(point: ComposerLongPressPoint): void;
  move(point: ComposerLongPressPoint): void;
  release(): void;
  isHolding(): boolean;
  dispose(): void;
};

type PendingPress = {
  origin: ComposerLongPressPoint;
  timer: ReturnType<typeof setTimeout>;
  warmupTimer?: ReturnType<typeof setTimeout>;
};

const isIdleLike = (state: VoiceInputState): boolean =>
  state === 'idle' || state === 'done' || state === 'error';

export function createComposerLongPressVoiceGesture(
  options: ComposerLongPressVoiceGestureOptions,
): ComposerLongPressVoiceGesture {
  const holdMs = options.holdMs ?? COMPOSER_LONG_PRESS_VOICE_INPUT_MS;
  const warmupDelayMs = options.warmupDelayMs ?? COMPOSER_LONG_PRESS_HOLD_WARMUP_MS;
  const moveTolerancePx = options.moveTolerancePx ?? COMPOSER_LONG_PRESS_MOVE_TOLERANCE_PX;
  let pending: PendingPress | null = null;
  let holding = false;
  let startPromise: Promise<boolean> | null = null;
  let stopAfterStart = false;
  let ownedSession = false;
  let stopInFlight = false;
  let disposed = false;
  let startGeneration = 0;
  let releasePreparation: (() => void) | void;
  let cancelHoldWarmup: (() => void) | void;

  const clearHoldWarmup = (invokeCleanup: boolean): void => {
    const cancel = cancelHoldWarmup;
    cancelHoldWarmup = undefined;
    if (invokeCleanup) {
      try {
        cancel?.();
      } catch {
      }
    }
  };

  const clearPreparation = (): void => {
    const release = releasePreparation;
    releasePreparation = undefined;
    release?.();
  };

  const clearPending = (): void => {
    if (!pending) return;
    clearTimeout(pending.timer);
    if (pending.warmupTimer !== undefined) clearTimeout(pending.warmupTimer);
    pending = null;
    clearHoldWarmup(true);
    clearPreparation();
  };

  const endHold = (): void => {
    if (!holding) return;
    holding = false;
    options.onHoldEnd?.();
  };

  const runStop = (): void => {
    if (stopInFlight) return;
    stopInFlight = true;
    ownedSession = false;
    void Promise.resolve()
      .then(() => options.stop())
      .catch(() => undefined)
      .finally(() => {
        stopInFlight = false;
      });
  };

  const requestStop = (): void => {
    if (startPromise) {
      stopAfterStart = true;
      return;
    }
    if (!ownedSession || options.getState() !== 'listening') return;
    runStop();
  };

  const beginVoiceInput = (): void => {
    if (pending?.warmupTimer !== undefined) clearTimeout(pending.warmupTimer);
    pending = null;
    if (disposed || !isIdleLike(options.getState())) {
      clearHoldWarmup(true);
      clearPreparation();
      return;
    }
    clearHoldWarmup(false);
    holding = true;
    options.onHoldStart?.();
    try {
      releasePreparation = options.prepare?.();
    } catch {
    }
    const generation = ++startGeneration;
    const currentStart = Promise.resolve()
      .then(() => options.start())
      .then((claimed) => claimed !== false)
      .catch(() => false)
      .finally(clearPreparation);
    startPromise = currentStart;
    void currentStart.then((claimed) => {
      if (startPromise !== currentStart) return;
      startPromise = null;
      if (generation !== startGeneration) return;
      ownedSession = claimed;
      if (!stopAfterStart) return;
      stopAfterStart = false;
      if (claimed) runStop();
    });
  };

  const release = (): void => {
    clearPending();
    if (!holding) return;
    endHold();
    requestStop();
  };

  return {
    press(point) {
      if (disposed || pending || holding || startPromise) return;
      if (!isIdleLike(options.getState())) return;
      const warmupTimer = options.onHoldWarmup && warmupDelayMs > 0 && warmupDelayMs < holdMs
        ? setTimeout(() => {
            if (!pending || disposed || holding || !isIdleLike(options.getState())) return;
            try {
              cancelHoldWarmup = options.onHoldWarmup?.();
            } catch {
            }
          }, warmupDelayMs)
        : undefined;
      pending = {
        origin: point,
        timer: setTimeout(beginVoiceInput, holdMs),
        warmupTimer,
      };
    },
    move(point) {
      if (!pending) return;
      const dx = point.x - pending.origin.x;
      const dy = point.y - pending.origin.y;
      if (dx * dx + dy * dy > moveTolerancePx * moveTolerancePx) clearPending();
    },
    release,
    isHolding: () => holding,
    dispose() {
      release();
      disposed = true;
    },
  };
}
