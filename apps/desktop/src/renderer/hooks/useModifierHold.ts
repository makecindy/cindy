import { useEffect, useRef, useState } from 'react';

import { getAppShortcutPlatform } from '../lib/appShortcutStore';
import {
  isEarlyKeyDownCaptureInstalled,
  subscribeEarlyKeyDownCapture,
} from '../lib/earlyKeyDownCapture';

export interface UseModifierHoldOptions {
  enabled?: boolean;
  delayMs?: number;
  preserveOnKeyDown?: (event: KeyboardEvent) => boolean;
}

const DEFAULT_HOLD_DELAY_MS = 500;

export function useModifierHold(options: UseModifierHoldOptions = {}): boolean {
  const { enabled = true, delayMs = DEFAULT_HOLD_DELAY_MS, preserveOnKeyDown } = options;
  const [held, setHeld] = useState(false);
  const preserveOnKeyDownRef = useRef(preserveOnKeyDown);
  preserveOnKeyDownRef.current = preserveOnKeyDown;

  useEffect(() => {
    if (!enabled) {
      setHeld(false);
      return;
    }
    const isDarwin = getAppShortcutPlatform() === 'darwin';
    const primaryModifierKey = isDarwin ? 'Meta' : 'Control';
    let timer: number | null = null;
    let qualified = false;
    let visible = false;
    let blocked = false;
    let modifierPrefix = false;
    let preservingShortcut = false;

    const setVisible = (nextVisible: boolean) => {
      if (visible === nextVisible) return;
      visible = nextVisible;
      setHeld(nextVisible);
    };
    const cancelTimer = () => {
      if (timer == null) return;
      window.clearTimeout(timer);
      timer = null;
    };
    const resetGesture = () => {
      cancelTimer();
      qualified = false;
      blocked = false;
      modifierPrefix = false;
      preservingShortcut = false;
      setVisible(false);
    };
    const startHoldTimer = () => {
      if (qualified || blocked || timer != null) return;
      timer = window.setTimeout(() => {
        timer = null;
        qualified = true;
        if (!blocked && (!modifierPrefix || preservingShortcut)) setVisible(true);
      }, delayMs);
    };
    const blockGesture = () => {
      blocked = true;
      modifierPrefix = false;
      preservingShortcut = false;
      cancelTimer();
      setVisible(false);
    };
    const isModifierKey = (key: string) =>
      key === 'Meta' || key === 'Control' || key === 'Alt' || key === 'Shift';

    const isPrimaryModifierDown = (event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey'>) =>
      isDarwin ? event.metaKey : event.ctrlKey;
    const hasOtherModifier = (
      event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
    ) =>
      isDarwin
        ? event.ctrlKey || event.altKey || event.shiftKey
        : event.metaKey || event.altKey || event.shiftKey;
    const probeKey = (event: KeyboardEvent) => {
      if (document.body.dataset.appShortcutRecording === '1') {
        resetGesture();
        return;
      }
      if (event.type === 'keyup' && event.key === primaryModifierKey) {
        resetGesture();
        return;
      }
      if (!isPrimaryModifierDown(event)) {
        resetGesture();
        return;
      }

      if (event.type === 'keydown' && event.key === primaryModifierKey && !event.repeat) {
        resetGesture();
        if (hasOtherModifier(event)) {
          modifierPrefix = true;
        } else {
          startHoldTimer();
        }
        return;
      }
      if (event.type === 'keydown' && event.key === primaryModifierKey) {
        return;
      }

      if (event.type === 'keyup') {
        if (isModifierKey(event.key) && modifierPrefix) blockGesture();
        else if (preservingShortcut && !hasOtherModifier(event)) preservingShortcut = false;
        return;
      }

      const preservesHold = preserveOnKeyDownRef.current?.(event) === true;
      if (preservesHold && !blocked) {
        modifierPrefix = false;
        preservingShortcut = hasOtherModifier(event);
        if (qualified) setVisible(true);
        return;
      }
      if (isModifierKey(event.key)) {
        modifierPrefix = true;
        preservingShortcut = false;
        setVisible(false);
        return;
      }
      blockGesture();
    };
    const probePointer = (event: PointerEvent) => {
      if (document.body.dataset.appShortcutRecording === '1') {
        resetGesture();
        return;
      }
      if (!isPrimaryModifierDown(event)) {
        resetGesture();
        return;
      }
      if (blocked) {
        setVisible(false);
        return;
      }
      if (hasOtherModifier(event)) {
        if (!preservingShortcut) {
          modifierPrefix = true;
          setVisible(false);
        }
        return;
      }
      if (modifierPrefix) {
        blockGesture();
        return;
      }
      preservingShortcut = false;
      if (qualified) setVisible(true);
    };

    const useEarlyCapture = isEarlyKeyDownCaptureInstalled();
    const unsubscribeEarlyKeyDown = useEarlyCapture
      ? subscribeEarlyKeyDownCapture(probeKey)
      : (): void => {};
    if (!useEarlyCapture) window.addEventListener('keydown', probeKey, true);
    window.addEventListener('keyup', probeKey, true);
    window.addEventListener('pointermove', probePointer, true);
    window.addEventListener('blur', resetGesture);
    return () => {
      unsubscribeEarlyKeyDown();
      if (!useEarlyCapture) window.removeEventListener('keydown', probeKey, true);
      window.removeEventListener('keyup', probeKey, true);
      window.removeEventListener('pointermove', probePointer, true);
      window.removeEventListener('blur', resetGesture);
      cancelTimer();
      setHeld(false);
    };
  }, [enabled, delayMs]);

  return held;
}
