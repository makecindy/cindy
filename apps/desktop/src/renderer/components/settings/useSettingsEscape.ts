import { createContext, useContext, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import {
  editableTargetConsumesKey,
  isEditableKeyboardTarget,
  shouldCardShortcutYield,
} from '@/lib/editableKeyboardTarget';

export const SettingsSubpageBackContext = createContext<RefObject<(() => void) | null> | null>(null);

export function useSettingsSubpageBack(back: (() => void) | null) {
  const activeBack = useContext(SettingsSubpageBackContext);
  useLayoutEffect(() => {
    if (!activeBack || !back) return;
    activeBack.current = back;
    return () => {
      if (activeBack.current === back) activeBack.current = null;
    };
  }, [activeBack, back]);
}

export function useSettingsEscape(
  rootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  onEscape: () => void,
) {
  const subpageBack = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.repeat ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }
      const root = rootRef.current;
      const target = event.target;
      if (
        !event.defaultPrevented &&
        !event.isComposing &&
        isEditableKeyboardTarget(target) &&
        editableTargetConsumesKey(target, event.key) &&
        root?.contains(target)
      ) {
        event.preventDefault();
        target.blur();
        return;
      }
      if (shouldCardShortcutYield(event, 'dismiss', root)) return;
      if (document.querySelector('[data-morph-side]')) return;
      event.preventDefault();
      const back = subpageBack.current ?? onEscape;
      back();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled, onEscape, rootRef]);
  return subpageBack;
}
