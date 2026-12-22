import { useEffect, useRef, useSyncExternalStore } from 'react';

import {
  formatAppShortcutCombo,
  matchesKeyboardEvent,
  type AppShortcutId,
} from '../../shared/appShortcuts';
import {
  getAppShortcutCombos,
  getAppShortcutPlatform,
  subscribeAppShortcuts,
} from '../lib/appShortcutStore';
import { isAppInteractionLocked } from '../lib/appInteractionLock';
import { getTerminalPreferCtrlShortcuts } from '../lib/terminalShortcutPriority';
import { subscribeForwardedAppShortcut } from '../lib/desktopShortcutCommands';
import { dismissVimHints, isVimHintsActive } from '../lib/vimModePreference';
import { shouldYieldAppShortcutToVim } from '../lib/vimiumHints';

export interface UseAppShortcutOptions {
  enabled?: boolean;
  stopImmediate?: boolean;
  allowInTerminal?: boolean;
  yieldToCodeMirror?: boolean;
}

function isTargetInTerminal(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest('.xterm')) return true;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  return Boolean(active instanceof Element && active.closest('.xterm'));
}

function isTargetInCodeMirror(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest('.cm-editor')) return true;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  return Boolean(active instanceof Element && active.closest('.cm-editor'));
}

export function useAppShortcut(
  id: AppShortcutId,
  handler: (event: KeyboardEvent) => boolean,
  options: UseAppShortcutOptions = {},
): void {
  const {
    enabled = true,
    stopImmediate = false,
    allowInTerminal = false,
    yieldToCodeMirror = false,
  } = options;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled) return;
    const listener = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing) return;
      if (document.body.dataset.appShortcutRecording === '1') return;
      const combos = getAppShortcutCombos(id);
      if (combos.length === 0) return;
      const matched = combos.find((combo) => matchesKeyboardEvent(event, combo));
      if (!matched) return;
      if (
        !allowInTerminal &&
        getTerminalPreferCtrlShortcuts() &&
        (matched.ctrl || !matched.meta) &&
        isTargetInTerminal(event.target)
      ) {
        return;
      }
      if (yieldToCodeMirror && isTargetInCodeMirror(event.target)) {
        return;
      }
      if (shouldYieldAppShortcutToVim(event)) {
        return;
      }
      if (isAppInteractionLocked()) {
        event.preventDefault();
        event.stopPropagation();
        if (stopImmediate) event.stopImmediatePropagation();
        return;
      }
      if (!handlerRef.current(event)) return;
      if (isVimHintsActive()) {
        dismissVimHints();
      }
      event.preventDefault();
      event.stopPropagation();
      if (stopImmediate) event.stopImmediatePropagation();
    };
    window.addEventListener('keydown', listener, true);
    const unsubscribeForwarded = subscribeForwardedAppShortcut((forwardedId) => {
      if (forwardedId !== id) return false;
      if (document.body.dataset.appShortcutRecording === '1') return false;
      if (isAppInteractionLocked()) return true;
      return handlerRef.current(new KeyboardEvent('keydown'));
    });
    return () => {
      window.removeEventListener('keydown', listener, true);
      unsubscribeForwarded();
    };
  }, [id, enabled, stopImmediate, allowInTerminal, yieldToCodeMirror]);
}

export function useAppShortcutDisplay(id: AppShortcutId): string {
  const display = useSyncExternalStore(subscribeAppShortcuts, () => {
    const first = getAppShortcutCombos(id)[0];
    return first ? formatAppShortcutCombo(first, getAppShortcutPlatform()) : '';
  });
  return display;
}
