export const WINDOW_NAVIGATION_GESTURE_CHANNEL = 'window-navigation-gesture';

export const GUEST_SCROLL_LIFECYCLE_CHANNEL = 'rsb:browser-scroll-lifecycle';
export const RSB_POPUP_SWIPE_ENABLE_CHANNEL = 'rsb:popup-swipe-enable';

export const RSB_BROWSER_SWIPE_HOST_CHANNEL = 'rsb:browser-swipe';

export type NavigationGestureDirection = 'back' | 'forward';

export type ScrollEndReason = 'end' | 'fling' | 'cancel';

export type ScrollLifecycleEvent =
  | { type: 'scroll-begin'; exact?: boolean }
  | { type: 'scroll-end'; reason: ScrollEndReason; exact?: boolean }
  | { type: 'momentum-end' };

export type WindowNavigationGestureEvent =
  | {
      type: 'navigate';
      direction: NavigationGestureDirection;
      source: 'swipe' | 'app-command';
    }
  | ScrollLifecycleEvent;

export type GuestScrollLifecycleEvent =
  | ScrollLifecycleEvent
  | { type: 'interrupt' };

export type GuestBrowserSwipeMessage =
  | {
      type: 'progress';
      direction: NavigationGestureDirection;
      progress: number;
      ready: boolean;
    }
  | { type: 'end' }
  | {
      type: 'navigate';
      direction: NavigationGestureDirection;
      source: 'wheel' | 'mouse' | 'keyboard';
    };

export interface SwipeIndicatorState {
  direction: NavigationGestureDirection;
  progress: number;
  ready: boolean;
}

export function isNavigationGestureDirection(
  value: unknown,
): value is NavigationGestureDirection {
  return value === 'back' || value === 'forward';
}

export function parseWindowNavigationGestureEvent(
  raw: unknown,
): WindowNavigationGestureEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.type === 'scroll-begin') {
    return record.exact === true ? { type: 'scroll-begin', exact: true } : { type: 'scroll-begin' };
  }
  if (
    record.type === 'scroll-end' &&
    (record.reason === 'end' || record.reason === 'fling' || record.reason === 'cancel')
  ) {
    return record.exact === true
      ? { type: 'scroll-end', reason: record.reason, exact: true }
      : { type: 'scroll-end', reason: record.reason };
  }
  if (record.type === 'momentum-end') {
    return { type: 'momentum-end' };
  }
  if (
    record.type === 'navigate' &&
    isNavigationGestureDirection(record.direction) &&
    (record.source === 'swipe' || record.source === 'app-command')
  ) {
    return {
      type: 'navigate',
      direction: record.direction,
      source: record.source,
    };
  }
  return null;
}

export function parseGuestScrollLifecycleEvent(
  raw: unknown,
): GuestScrollLifecycleEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.type === 'scroll-begin') {
    return record.exact === true ? { type: 'scroll-begin', exact: true } : { type: 'scroll-begin' };
  }
  if (
    record.type === 'scroll-end' &&
    (record.reason === 'end' || record.reason === 'fling' || record.reason === 'cancel')
  ) {
    return record.exact === true
      ? { type: 'scroll-end', reason: record.reason, exact: true }
      : { type: 'scroll-end', reason: record.reason };
  }
  if (record.type === 'momentum-end') {
    return { type: 'momentum-end' };
  }
  if (record.type === 'interrupt') {
    return { type: 'interrupt' };
  }
  return null;
}

export function parseGuestBrowserSwipeMessage(
  raw: unknown,
): GuestBrowserSwipeMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (record.type === 'end') return { type: 'end' };
  if (
    record.type === 'progress' &&
    isNavigationGestureDirection(record.direction) &&
    typeof record.progress === 'number' &&
    Number.isFinite(record.progress) &&
    typeof record.ready === 'boolean'
  ) {
    return {
      type: 'progress',
      direction: record.direction,
      progress: Math.max(0, Math.min(1, record.progress)),
      ready: record.ready,
    };
  }
  if (
    record.type === 'navigate' &&
    isNavigationGestureDirection(record.direction) &&
    (record.source === 'wheel' || record.source === 'mouse' || record.source === 'keyboard')
  ) {
    return {
      type: 'navigate',
      direction: record.direction,
      source: record.source,
    };
  }
  return null;
}

export function mouseButtonToNavigationDirection(
  button: number,
): NavigationGestureDirection | null {
  if (button === 3) return 'back';
  if (button === 4) return 'forward';
  return null;
}

export function hardwareKeyToNavigationDirection(
  key: string,
): NavigationGestureDirection | null {
  if (key === 'BrowserBack') return 'back';
  if (key === 'BrowserForward') return 'forward';
  return null;
}

export function isHorizontalSwipeBlockedByTarget(
  target: HorizontalSwipeTarget,
  direction: NavigationGestureDirection,
  options?: { excludeDialogs?: boolean },
): boolean {
  if (typeof Element === 'undefined') return false;
  const excludeDialogs = options?.excludeDialogs ?? true;
  const getStyle =
    typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle.bind(window)
      : null;

  const path: readonly EventTarget[] = Array.isArray(target) ? target : [];
  const blocks = (current: Element): boolean => {
    if (
      current.hasAttribute('data-swipe-nav-ignore') ||
      current.hasAttribute('data-cindy-trackpad') ||
      current.classList.contains('xterm') ||
      current.tagName === 'WEBVIEW'
    ) {
      return true;
    }
    if (
      current.tagName === 'INPUT' &&
      (current as HTMLInputElement).type === 'range'
    ) {
      return true;
    }
    const role = current.getAttribute('role');
    if (role === 'slider') return true;
    if (
      excludeDialogs &&
      (role === 'dialog' ||
        role === 'alertdialog' ||
        current.getAttribute('aria-modal') === 'true' ||
        current.classList.contains('modal-panel'))
    ) {
      return true;
    }

    if (current instanceof HTMLElement) {
      const maxScrollLeft = current.scrollWidth - current.clientWidth;
      if (maxScrollLeft > 1) {
        const style = getStyle ? getStyle(current) : null;
        const overflowX = style?.overflowX ?? '';
        const isScrollable =
          overflowX === 'auto' ||
          overflowX === 'scroll' ||
          overflowX === 'overlay' ||
          current === document.documentElement ||
          current === document.body;
        if (isScrollable) {
          const overscrollX = style?.overscrollBehaviorX ?? '';
          if (overscrollX === 'none' || overscrollX === 'contain') {
            return true;
          }
          const offsetFromLeft = current.scrollLeft + (style?.direction === 'rtl' ? maxScrollLeft : 0);
          if (direction === 'back' && offsetFromLeft > 1) {
            return true;
          }
          if (direction === 'forward' && offsetFromLeft < maxScrollLeft - 1) {
            return true;
          }
        }
      }
    }
    return false;
  };
  if (path.length) return path.some((entry) => entry instanceof Element && blocks(entry));
  let current = target instanceof Element ? target : null;
  while (current) {
    if (blocks(current)) return true;
    current = current.parentElement;
  }
  return false;
}

type HorizontalSwipeTarget = EventTarget | readonly EventTarget[] | null;

export interface HorizontalSwipeWheelInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  buttons?: number;
  defaultPrevented?: boolean;
  target: HorizontalSwipeTarget;
}

export interface HorizontalSwipeGestureOptions {
  commitThresholdPx?: number;
  activationThresholdPx?: number;
  axisRatio?: number;
  minSamples?: number;
  minDurationMs?: number;
  idleEndMs?: number;
  momentumSilenceMs?: number;
  postTriggerCooldownMs?: number;
  interruptCooldownMs?: number;
  canNavigate: (direction: NavigationGestureDirection) => boolean;
  isBlockedTarget: (
    target: HorizontalSwipeTarget,
    direction: NavigationGestureDirection,
  ) => boolean;
  isDisabled?: () => boolean;
  onProgress: (state: SwipeIndicatorState) => void;
  onEnd: () => void;
  onTrigger: (direction: NavigationGestureDirection) => void;
  now?: () => number;
}

export interface HorizontalSwipeGestureController {
  onWheel: (input: HorizontalSwipeWheelInput) => void;
  onScrollBegin: (exact?: boolean) => void;
  onScrollEnd: (reason: ScrollEndReason, exact?: boolean) => void;
  onMomentumEnd: () => void;
  interrupt: () => void;
  cancel: () => void;
  dispose: () => void;
}

type GesturePhase = 'idle' | 'evaluating' | 'tracking' | 'locked-scroll' | 'cooldown';

export function createHorizontalSwipeGesture(
  options: HorizontalSwipeGestureOptions,
): HorizontalSwipeGestureController {
  const commitThresholdPx = options.commitThresholdPx ?? 96;
  const maxTrackedSignedPx = commitThresholdPx * 1.35;
  const activationThresholdPx = options.activationThresholdPx ?? 8;
  const axisRatio = options.axisRatio ?? 1.4;
  const minSamples = options.minSamples ?? 4;
  const minDurationMs = options.minDurationMs ?? 48;
  const idleEndMs = options.idleEndMs ?? 90;
  const momentumSilenceMs = options.momentumSilenceMs ?? 150;
  const postTriggerCooldownMs = options.postTriggerCooldownMs ?? 220;
  const interruptCooldownMs = options.interruptCooldownMs ?? 240;
  const now = options.now ?? (() => Date.now());

  let phase: GesturePhase = 'idle';
  let evalDx = 0;
  let evalDy = 0;
  let sampleCount = 0;
  let gestureStartedAt = 0;
  let direction: NavigationGestureDirection = 'back';
  let signedProgressPx = 0;
  let ready = false;
  let readySince = 0;
  let peakDeltaAlong = 0;
  let lastDeltaAlong = 0;
  let decayStreak = 0;
  let indicatorVisible = false;
  let exactLifecycleActive = false;
  let scrollInProgress = false;
  let momentumActive = false;
  let cooldownUntil = 0;
  let interruptedUntil = 0;
  let lastCooldownAbsDx = Infinity;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const hideIndicator = () => {
    if (!indicatorVisible) return;
    indicatorVisible = false;
    options.onEnd();
  };

  const resetTrackingMetrics = () => {
    evalDx = 0;
    evalDy = 0;
    sampleCount = 0;
    gestureStartedAt = 0;
    signedProgressPx = 0;
    ready = false;
    readySince = 0;
    peakDeltaAlong = 0;
    lastDeltaAlong = 0;
    decayStreak = 0;
  };

  const resetToIdle = () => {
    clearTimer();
    phase = 'idle';
    resetTrackingMetrics();
    hideIndicator();
  };

  const scheduleTimer = (ms: number, fn: () => void) => {
    clearTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      fn();
    }, ms);
  };

  const enterCooldown = () => {
    phase = 'cooldown';
    resetTrackingMetrics();
    cooldownUntil = now() + postTriggerCooldownMs;
    lastCooldownAbsDx = Infinity;
    hideIndicator();
    if (!exactLifecycleActive) {
      scheduleTimer(momentumSilenceMs, () => {
        if (phase === 'cooldown') phase = 'idle';
      });
    }
  };

  const hasValidGestureIntent = () =>
    sampleCount >= minSamples && now() - gestureStartedAt >= minDurationMs;

  const settleGesture = (allowCommit: boolean) => {
    clearTimer();
    if (
      allowCommit &&
      phase === 'tracking' &&
      ready &&
      hasValidGestureIntent() &&
      options.canNavigate(direction) &&
      !options.isDisabled?.()
    ) {
      const committedDirection = direction;
      enterCooldown();
      options.onTrigger(committedDirection);
      return;
    }
    if (phase === 'cooldown') {
      if (!exactLifecycleActive) {
        scheduleTimer(momentumSilenceMs, () => {
          if (phase === 'cooldown') phase = 'idle';
        });
      }
      return;
    }
    resetToIdle();
  };

  const emitProgress = () => {
    const progress = Math.max(0, Math.min(1, signedProgressPx / commitThresholdPx));
    const nextReady = signedProgressPx >= commitThresholdPx && hasValidGestureIntent();
    if (nextReady && !ready) {
      readySince = now();
      decayStreak = 0;
    } else if (!nextReady) {
      readySince = 0;
      decayStreak = 0;
    }
    ready = nextReady;
    indicatorVisible = true;
    options.onProgress({
      direction,
      progress,
      ready: nextReady,
    });
  };

  const detectFlickRelease = (deltaAlongDirection: number): boolean => {
    if (!ready) return false;
    if (deltaAlongDirection <= 0) {
      decayStreak = 0;
      lastDeltaAlong = 0;
      return false;
    }
    if (deltaAlongDirection > peakDeltaAlong) {
      peakDeltaAlong = deltaAlongDirection;
    }
    if (lastDeltaAlong > 0 && deltaAlongDirection < lastDeltaAlong) {
      decayStreak += 1;
    } else if (deltaAlongDirection > lastDeltaAlong) {
      decayStreak = 0;
    }
    lastDeltaAlong = deltaAlongDirection;

    const slowedEnough = deltaAlongDirection <= Math.max(12, peakDeltaAlong * 0.6);
    if (decayStreak >= 3 && slowedEnough) {
      return true;
    }
    if (deltaAlongDirection <= 4 && now() - readySince >= 35) {
      return true;
    }
    return false;
  };

  return {
    onScrollBegin(exact = false) {
      if (exact) exactLifecycleActive = true;
      if (!exact && !momentumActive && phase === 'cooldown' && now() < cooldownUntil) return;
      resetToIdle();
      scrollInProgress = true;
      momentumActive = false;
      if (now() < interruptedUntil) {
        phase = 'locked-scroll';
      }
    },

    onScrollEnd(reason, exact = false) {
      if (exact) exactLifecycleActive = true;
      scrollInProgress = false;
      if (reason === 'cancel') {
        if (!exact && !momentumActive && phase === 'cooldown' && now() < cooldownUntil) return;
        momentumActive = false;
        resetToIdle();
        return;
      }
      if (reason === 'fling') momentumActive = true;
      if (phase === 'tracking') {
        settleGesture(true);
      } else if (phase === 'evaluating' || phase === 'locked-scroll') {
        resetToIdle();
      } else if (!exact && !momentumActive && phase === 'cooldown') {
        scheduleTimer(momentumSilenceMs, () => {
          if (phase === 'cooldown') phase = 'idle';
        });
      }
    },

    onMomentumEnd() {
      exactLifecycleActive = true;
      momentumActive = false;
      if (phase === 'cooldown') {
        clearTimer();
        phase = 'idle';
      }
    },

    interrupt() {
      interruptedUntil = now() + interruptCooldownMs;
      clearTimer();
      resetTrackingMetrics();
      hideIndicator();
      phase = scrollInProgress ? 'locked-scroll' : 'idle';
    },

    onWheel(input) {
      if (options.isDisabled?.()) {
        if (phase !== 'idle') resetToIdle();
        return;
      }

      if (momentumActive) {
        return;
      }

      if (exactLifecycleActive && !scrollInProgress) {
        return;
      }

      if (now() < interruptedUntil) {
        if (phase === 'tracking' || phase === 'evaluating') {
          resetToIdle();
        }
        phase = 'locked-scroll';
        if (!scrollInProgress && !exactLifecycleActive) scheduleTimer(idleEndMs, resetToIdle);
        return;
      }

      if (phase === 'cooldown') {
        const absDx = Math.abs(input.deltaX);
        if (
          now() >= cooldownUntil &&
          Number.isFinite(absDx) &&
          absDx >= 12 &&
          absDx > lastCooldownAbsDx * 1.8
        ) {
          clearTimer();
          phase = 'idle';
        } else {
          if (Number.isFinite(absDx)) {
            lastCooldownAbsDx = Math.min(lastCooldownAbsDx, absDx);
          }
          if (!exactLifecycleActive) {
            scheduleTimer(momentumSilenceMs, () => {
              if (phase === 'cooldown') phase = 'idle';
            });
          }
          return;
        }
      }

      if (
        input.defaultPrevented ||
        input.deltaMode !== 0 ||
        input.ctrlKey ||
        input.metaKey ||
        input.altKey ||
        input.shiftKey ||
        (input.buttons !== undefined && input.buttons !== 0)
      ) {
        if (phase === 'tracking') {
          resetToIdle();
        }
        phase = 'locked-scroll';
        if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
        return;
      }

      const { deltaX, deltaY } = input;
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return;
      if (deltaX === 0 && deltaY === 0) return;

      if (phase === 'locked-scroll') {
        if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
        return;
      }

      if (phase === 'idle') {
        phase = 'evaluating';
        resetTrackingMetrics();
        gestureStartedAt = now();
      }

      if (phase === 'evaluating') {
        evalDx += deltaX;
        evalDy += deltaY;
        sampleCount += 1;

        const absX = Math.abs(evalDx);
        const absY = Math.abs(evalDy);

        if (absY >= activationThresholdPx && absX < absY * axisRatio) {
          phase = 'locked-scroll';
          if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
          return;
        }

        if (absX >= activationThresholdPx) {
          if (absX < absY * axisRatio) {
            phase = 'locked-scroll';
            if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
            return;
          }
          const candidate: NavigationGestureDirection = evalDx < 0 ? 'back' : 'forward';
          if (
            !options.canNavigate(candidate) ||
            options.isBlockedTarget(input.target, candidate)
          ) {
            phase = 'locked-scroll';
            if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
            return;
          }
          phase = 'tracking';
          direction = candidate;
          signedProgressPx = Math.min(maxTrackedSignedPx, absX);
          const along = candidate === 'back' ? -deltaX : deltaX;
          peakDeltaAlong = Math.max(0, along);
          lastDeltaAlong = Math.max(0, along);
          emitProgress();
          if (!scrollInProgress) scheduleTimer(idleEndMs, () => settleGesture(true));
          return;
        }

        if (!scrollInProgress) scheduleTimer(idleEndMs, resetToIdle);
        return;
      }

      sampleCount += 1;
      const deltaAlongDirection = direction === 'back' ? -deltaX : deltaX;
      signedProgressPx = Math.max(
        0,
        Math.min(maxTrackedSignedPx, signedProgressPx + deltaAlongDirection),
      );
      emitProgress();
      if (!scrollInProgress) {
        if (detectFlickRelease(deltaAlongDirection)) {
          settleGesture(true);
          return;
        }
        scheduleTimer(idleEndMs, () => settleGesture(true));
      }
    },

    cancel() {
      scrollInProgress = false;
      momentumActive = false;
      resetToIdle();
    },

    dispose() {
      clearTimer();
      scrollInProgress = false;
      momentumActive = false;
      indicatorVisible = false;
      phase = 'idle';
    },
  };
}
