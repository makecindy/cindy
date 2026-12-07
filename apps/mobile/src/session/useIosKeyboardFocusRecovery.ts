import { useCallback, useEffect, useRef } from 'react';
import type { GestureResponderEvent } from 'react-native';

export interface KeyboardEventSubscription {
  remove(): void;
}

export interface KeyboardEventSource {
  addListener(event: string, listener: () => void): KeyboardEventSubscription;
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
/** Fallback release if native refuses focus() during blur -> focus keyboard recovery. */
const RECOVERY_FOCUS_TIMEOUT_MS = 250;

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
  const keyboardHiddenWhileFocusedRef = useRef(false);
  const recoveringRef = useRef(false);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryRefocusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryFrameRef = useRef<number | null>(null);
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null);

  const clearPendingRecovery = useCallback(() => {
    if (recoveryTimerRef.current !== null) {
      clearTimeout(recoveryTimerRef.current);
      recoveryTimerRef.current = null;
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

  useEffect(() => {
    const keyboard = options.enabled
      ? (options.keyboard !== undefined ? options.keyboard : resolveKeyboardModule())
      : null;
    if (!keyboard) {
      keyboardHiddenWhileFocusedRef.current = false;
      touchOriginRef.current = null;
      return undefined;
    }
    const clearHidden = () => {
      keyboardHiddenWhileFocusedRef.current = false;
    };
    const subscriptions = [
      keyboard.addListener('keyboardWillShow', clearHidden),
      keyboard.addListener('keyboardDidShow', clearHidden),
      keyboard.addListener('keyboardDidHide', () => {
        if (focusedRef.current && !recoveringRef.current) {
          keyboardHiddenWhileFocusedRef.current = true;
        }
      }),
    ];
    return () => {
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [options.enabled, options.keyboard]);

  useEffect(() => () => {
    clearPendingRecovery();
    recoveringRef.current = false;
    touchOriginRef.current = null;
  }, [clearPendingRecovery]);

  const onFocus = useCallback(() => {
    focusedRef.current = true;
    keyboardHiddenWhileFocusedRef.current = false;
    if (recoveringRef.current) {
      recoveringRef.current = false;
      clearPendingRecovery();
    }
  }, [clearPendingRecovery]);

  const onBlur = useCallback(() => {
    if (recoveringRef.current) return true;
    focusedRef.current = false;
    keyboardHiddenWhileFocusedRef.current = false;
    touchOriginRef.current = null;
    return false;
  }, []);

  const reset = useCallback(() => {
    clearPendingRecovery();
    recoveringRef.current = false;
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
      || recoveringRef.current
    ) {
      return false;
    }
    keyboardHiddenWhileFocusedRef.current = false;
    recoveringRef.current = true;
    clearPendingRecovery();
    current.blur();
    const refocus = () => {
      recoveryFrameRef.current = null;
      recoveryRefocusTimerRef.current = null;
      optionsRef.current.focus();
    };
    if (typeof requestAnimationFrame === 'function') {
      recoveryFrameRef.current = requestAnimationFrame(refocus);
    } else {
      recoveryRefocusTimerRef.current = setTimeout(refocus, 0);
    }
    recoveryTimerRef.current = setTimeout(() => {
      recoveryTimerRef.current = null;
      if (!recoveringRef.current) return;
      recoveringRef.current = false;
      focusedRef.current = false;
      optionsRef.current.onBlurFallback?.();
    }, RECOVERY_FOCUS_TIMEOUT_MS);
    return true;
  }, [clearPendingRecovery]);

  const onTouchStart = useCallback((event: GestureResponderEvent) => {
    const current = optionsRef.current;
    if (
      !current.enabled
      || !current.editable
      || !focusedRef.current
      || !keyboardHiddenWhileFocusedRef.current
      || recoveringRef.current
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
