import { useCallback, useEffect, useRef } from 'react';
import type { GestureResponderEvent } from 'react-native';

export interface KeyboardEventSubscription {
  remove(): void;
}

export interface KeyboardEventPayload {
  endCoordinates?: {
    height?: number;
  };
}

export interface KeyboardEventSource {
  addListener(event: string, listener: (event?: KeyboardEventPayload) => void): KeyboardEventSubscription;
  isVisible?(): boolean;
}

function resolveKeyboardModule(): KeyboardEventSource | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as { Keyboard?: KeyboardEventSource } | undefined;
    if (!rn || !Object.prototype.hasOwnProperty.call(rn, 'Keyboard')) return null;
    const candidate = rn.Keyboard;
    return typeof candidate?.addListener === 'function' ? candidate : null;
  } catch {
    return null;
  }
}

const RECOVERY_TAP_MAX_DRIFT_PT = 12;
const MIN_SOFTWARE_KEYBOARD_HEIGHT_PT = 100;
const RECOVERY_BLUR_WAIT_MS = 80;
const RECOVERY_FOCUS_TIMEOUT_MS = 250;

function isSoftwareKeyboardEvent(event?: KeyboardEventPayload): boolean {
  const height = event?.endCoordinates?.height;
  return typeof height !== 'number' || !Number.isFinite(height) || height >= MIN_SOFTWARE_KEYBOARD_HEIGHT_PT;
}

export interface IosKeyboardFocusRecoveryOptions {
  enabled: boolean;
  nativeHandlesHide?: boolean;
  editable: boolean;
  blur(): void;
  focus(): void;
  onBlurFallback?(): void;
  keyboard?: KeyboardEventSource | null;
}

export interface IosKeyboardFocusRecovery {
  onFocus(): void;
  onBlur(): boolean;
  recoverIfNeeded(): boolean;
  reset(): void;
  onTouchStart(event: GestureResponderEvent): void;
  onTouchEnd(event: GestureResponderEvent): void;
  onTouchCancel(): void;
}

type RecoveryPhase = 'idle' | 'awaiting-blur' | 'awaiting-focus';

export function useIosKeyboardFocusRecovery(
  options: IosKeyboardFocusRecoveryOptions,
): IosKeyboardFocusRecovery {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const focusedRef = useRef(false);
  const softwareKeyboardVisibleRef = useRef(false);
  const softwareKeyboardExpectedRef = useRef(false);
  const keyboardHiddenWhileFocusedRef = useRef(false);
  const recoveryPhaseRef = useRef<RecoveryPhase>('idle');
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryBlurWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryRefocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryFrameRef = useRef<number | null>(null);
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null);

  const clearPendingRecovery = useCallback(() => {
    if (recoveryTimerRef.current !== null) {
      clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
    }
    if (recoveryBlurWaitTimerRef.current !== null) {
      clearTimeout(recoveryBlurWaitTimerRef.current);
      recoveryBlurWaitTimerRef.current = null;
    }
    if (recoveryRefocusTimerRef.current !== null) {
      clearTimeout(recoveryRefocusTimerRef.current);
      recoveryRefocusTimerRef.current = null;
    }
    if (recoveryFrameRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(recoveryFrameRef.current);
      }
      recoveryFrameRef.current = null;
    }
  }, []);

  const scheduleRefocus = useCallback(() => {
    if (recoveryBlurWaitTimerRef.current !== null) {
      clearTimeout(recoveryBlurWaitTimerRef.current);
      recoveryBlurWaitTimerRef.current = null;
    }
    if (recoveryFrameRef.current !== null || recoveryRefocusTimerRef.current !== null) {
      return;
    }
    const refocus = () => {
      recoveryFrameRef.current = null;
      recoveryRefocusTimerRef.current = null;
      if (recoveryPhaseRef.current !== 'awaiting-focus') return;
      optionsRef.current.focus();
    };
    if (typeof requestAnimationFrame === 'function') {
      recoveryFrameRef.current = requestAnimationFrame(refocus);
    } else {
      recoveryRefocusTimerRef.current = setTimeout(refocus, 0);
    }
  }, []);

  useEffect(() => {
    const keyboard = options.enabled
      ? (options.keyboard !== undefined ? options.keyboard : resolveKeyboardModule())
      : null;
    if (!keyboard) {
      softwareKeyboardVisibleRef.current = false;
      softwareKeyboardExpectedRef.current = false;
      keyboardHiddenWhileFocusedRef.current = false;
      touchOriginRef.current = null;
      return undefined;
    }
    softwareKeyboardVisibleRef.current = typeof keyboard.isVisible === 'function'
      ? Boolean(keyboard.isVisible())
      : false;
    softwareKeyboardExpectedRef.current = false;
    const handleWillShow = (event?: KeyboardEventPayload) => {
      if (!isSoftwareKeyboardEvent(event)) return;
      if (focusedRef.current) softwareKeyboardExpectedRef.current = true;
      keyboardHiddenWhileFocusedRef.current = false;
    };
    const handleDidShow = (event?: KeyboardEventPayload) => {
      if (!isSoftwareKeyboardEvent(event)) {
        if (!options.nativeHandlesHide) softwareKeyboardVisibleRef.current = false;
        if (event?.endCoordinates?.height !== 0) softwareKeyboardExpectedRef.current = false;
        keyboardHiddenWhileFocusedRef.current = softwareKeyboardExpectedRef.current
          && focusedRef.current && recoveryPhaseRef.current === 'idle';
        return;
      }
      if (focusedRef.current) softwareKeyboardExpectedRef.current = true;
      softwareKeyboardVisibleRef.current = true;
      keyboardHiddenWhileFocusedRef.current = false;
    };
    const handleHide = () => {
      if (!softwareKeyboardVisibleRef.current) return;
      softwareKeyboardVisibleRef.current = false;
      if (options.nativeHandlesHide) {
        softwareKeyboardExpectedRef.current = false;
        keyboardHiddenWhileFocusedRef.current = false;
      } else if (focusedRef.current && recoveryPhaseRef.current === 'idle') {
        keyboardHiddenWhileFocusedRef.current = true;
      }
    };
    const subscriptions = [
      keyboard.addListener('keyboardWillShow', handleWillShow),
      keyboard.addListener('keyboardDidShow', handleDidShow),
      keyboard.addListener('keyboardDidHide', handleHide),
    ];
    return () => {
      for (const subscription of subscriptions) subscription.remove();
      softwareKeyboardExpectedRef.current = false;
    };
  }, [options.enabled, options.keyboard, options.nativeHandlesHide]);

  useEffect(() => () => {
    clearPendingRecovery();
    recoveryPhaseRef.current = 'idle';
    touchOriginRef.current = null;
  }, [clearPendingRecovery]);

  const onFocus = useCallback(() => {
    focusedRef.current = true;
    softwareKeyboardExpectedRef.current = false;
    keyboardHiddenWhileFocusedRef.current = false;
    if (recoveryPhaseRef.current !== 'idle') {
      recoveryPhaseRef.current = 'idle';
      clearPendingRecovery();
    }
  }, [clearPendingRecovery]);

  const onBlur = useCallback(() => {
    if (recoveryPhaseRef.current === 'awaiting-blur') {
      recoveryPhaseRef.current = 'awaiting-focus';
      scheduleRefocus();
      return true;
    }
    if (recoveryPhaseRef.current === 'awaiting-focus') {
      return true;
    }
    focusedRef.current = false;
    softwareKeyboardExpectedRef.current = false;
    keyboardHiddenWhileFocusedRef.current = false;
    touchOriginRef.current = null;
    return false;
  }, [scheduleRefocus]);

  const reset = useCallback(() => {
    clearPendingRecovery();
    recoveryPhaseRef.current = 'idle';
    softwareKeyboardExpectedRef.current = false;
    keyboardHiddenWhileFocusedRef.current = false;
    touchOriginRef.current = null;
  }, [clearPendingRecovery]);

  const recoverIfNeeded = useCallback(() => {
    const current = optionsRef.current;
    if (
      !current.enabled
      || !current.editable
      || !focusedRef.current
      || !keyboardHiddenWhileFocusedRef.current
      || recoveryPhaseRef.current !== 'idle'
    ) {
      return false;
    }
    keyboardHiddenWhileFocusedRef.current = false;
    softwareKeyboardVisibleRef.current = false;
    clearPendingRecovery();
    recoveryPhaseRef.current = 'awaiting-blur';
    recoveryBlurWaitTimerRef.current = setTimeout(() => {
      recoveryBlurWaitTimerRef.current = null;
      if (recoveryPhaseRef.current !== 'awaiting-blur') return;
      recoveryPhaseRef.current = 'awaiting-focus';
      scheduleRefocus();
    }, RECOVERY_BLUR_WAIT_MS);
    recoveryTimerRef.current = setTimeout(() => {
      clearPendingRecovery();
      if (recoveryPhaseRef.current === 'idle') return;
      recoveryPhaseRef.current = 'idle';
      focusedRef.current = false;
      optionsRef.current.onBlurFallback?.();
    }, RECOVERY_FOCUS_TIMEOUT_MS);
    current.blur();
    return true;
  }, [clearPendingRecovery, scheduleRefocus]);

  const onTouchStart = useCallback((event: GestureResponderEvent) => {
    const current = optionsRef.current;
    if (
      !current.enabled
      || !current.editable
      || !focusedRef.current
      || !keyboardHiddenWhileFocusedRef.current
      || recoveryPhaseRef.current !== 'idle'
    ) {
      touchOriginRef.current = null;
      return;
    }
    const pageX = event.nativeEvent?.pageX;
    const pageY = event.nativeEvent?.pageY;
    touchOriginRef.current = Number.isFinite(pageX) && Number.isFinite(pageY)
      ? { x: pageX, y: pageY }
      : { x: 0, y: 0 };
  }, []);

  const onTouchEnd = useCallback((event: GestureResponderEvent) => {
    const origin = touchOriginRef.current;
    touchOriginRef.current = null;
    if (!origin) return;
    const pageX = event.nativeEvent?.pageX;
    const pageY = event.nativeEvent?.pageY;
    if (
      Number.isFinite(pageX)
      && Number.isFinite(pageY)
      && Math.hypot(pageX - origin.x, pageY - origin.y) > RECOVERY_TAP_MAX_DRIFT_PT
    ) {
      return;
    }
    recoverIfNeeded();
  }, [recoverIfNeeded]);

  const onTouchCancel = useCallback(() => {
    touchOriginRef.current = null;
  }, []);

  return {
    onFocus,
    onBlur,
    recoverIfNeeded,
    reset,
    onTouchStart,
    onTouchEnd,
    onTouchCancel,
  };
}
