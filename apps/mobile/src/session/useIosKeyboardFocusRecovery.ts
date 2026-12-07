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
    // Lazy lookup avoids pulling react-native's Flow entry into pure jsdom tests
    // that test native view wrappers without mocking react-native.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as { Keyboard?: KeyboardEventSource } | undefined;
    if (!rn || !Object.prototype.hasOwnProperty.call(rn, 'Keyboard')) return null;
    const candidate = rn.Keyboard;
    return typeof candidate?.addListener === 'function' ? candidate : null;
  } catch {
    return null;
  }
}

/** Max touch drift (pt) that still counts as a tap rather than a scroll or resize drag. */
const RECOVERY_TAP_MAX_DRIFT_PT = 12;
/** Minimum keyboard height (pt) treated as a software keyboard rather than a hardware shortcut bar. */
const MIN_SOFTWARE_KEYBOARD_HEIGHT_PT = 100;
/** Max wait for native onBlur before attempting focus() anyway (covers already-resigned native views). */
const RECOVERY_BLUR_WAIT_MS = 80;
/** Fallback release if native refuses focus() during blur -> focus keyboard recovery. */
const RECOVERY_FOCUS_TIMEOUT_MS = 250;

function isSoftwareKeyboardEvent(event?: KeyboardEventPayload): boolean {
  const height = event?.endCoordinates?.height;
  return typeof height !== 'number' || !Number.isFinite(height) || height >= MIN_SOFTWARE_KEYBOARD_HEIGHT_PT;
}

export interface IosKeyboardFocusRecoveryOptions {
  enabled: boolean;
  editable: boolean;
  blur(): void;
  focus(): void;
  onBlurFallback?(): void;
  keyboard?: KeyboardEventSource | null;
}

export interface IosKeyboardFocusRecovery {
  onFocus(): void;
  /** Returns true when this blur is part of an in-flight recovery cycle and should be suppressed. */
  onBlur(): boolean;
  recoverIfNeeded(): boolean;
  reset(): void;
  onTouchStart(event: GestureResponderEvent): void;
  onTouchEnd(event: GestureResponderEvent): void;
  onTouchCancel(): void;
}

type RecoveryPhase = 'idle' | 'awaiting-blur' | 'awaiting-focus';

/**
 * iOS UIKit can hide the software keyboard (e.g. for an alert window, SwiftUI
 * sheet, or system overlay) while leaving a UITextView first responder. Later
 * taps then only open the edit menu and focus() is a no-op. Cycling blur ->
 * focus quietly on the next tap or focus() restores the keyboard without
 * collapsing the composer card.
 */
export function useIosKeyboardFocusRecovery(
  options: IosKeyboardFocusRecoveryOptions,
): IosKeyboardFocusRecovery {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const focusedRef = useRef(false);
  const softwareKeyboardVisibleRef = useRef(false);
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
      keyboardHiddenWhileFocusedRef.current = false;
      touchOriginRef.current = null;
      return undefined;
    }
    softwareKeyboardVisibleRef.current = typeof keyboard.isVisible === 'function'
      ? Boolean(keyboard.isVisible())
      : false;
    const handleWillShow = (event?: KeyboardEventPayload) => {
      if (!isSoftwareKeyboardEvent(event)) return;
      keyboardHiddenWhileFocusedRef.current = false;
    };
    const handleDidShow = (event?: KeyboardEventPayload) => {
      if (!isSoftwareKeyboardEvent(event)) return;
      softwareKeyboardVisibleRef.current = true;
      keyboardHiddenWhileFocusedRef.current = false;
    };
    const handleHide = () => {
      const wasVisible = softwareKeyboardVisibleRef.current;
      softwareKeyboardVisibleRef.current = false;
      if (wasVisible && focusedRef.current && recoveryPhaseRef.current === 'idle') {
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
    };
  }, [options.enabled, options.keyboard]);

  useEffect(() => () => {
    clearPendingRecovery();
    recoveryPhaseRef.current = 'idle';
    touchOriginRef.current = null;
  }, [clearPendingRecovery]);

  const onFocus = useCallback(() => {
    focusedRef.current = true;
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
    keyboardHiddenWhileFocusedRef.current = false;
    touchOriginRef.current = null;
    return false;
  }, [scheduleRefocus]);

  const reset = useCallback(() => {
    clearPendingRecovery();
    recoveryPhaseRef.current = 'idle';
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
