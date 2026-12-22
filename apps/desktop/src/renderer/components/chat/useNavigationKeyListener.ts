import { useEffect, useRef } from 'react';

import { isEditableKeyboardTarget } from '@/lib/editableKeyboardTarget';

export const NAVIGATION_KEYS: ReadonlySet<string> = new Set([
  'PageUp',
  'PageDown',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  ' ',
]);

export function shouldHandleNavigationKey(key: string, target: EventTarget | null): boolean {
  if (!NAVIGATION_KEYS.has(key)) return false;
  if (key === ' ' && target != null && isEditableKeyboardTarget(target)) return false;
  return true;
}

export function useNavigationKeyListener(onNavKey: () => void, enabled = true): void {
  const cbRef = useRef(onNavKey);
  cbRef.current = onNavKey;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!enabledRef.current) return;
      if (shouldHandleNavigationKey(e.key, e.target)) {
        cbRef.current();
      }
    };
    window.addEventListener('keydown', handler);
    return () => {
      window.removeEventListener('keydown', handler);
    };
  }, []);
}
