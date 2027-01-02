import { useRef, type MouseEvent, type PointerEvent } from 'react';
import { createLogger } from '@/lib/logger';

const log = createLogger('teammateMenuPointer');

type PointerDecision =
  | 'same-item-release'
  | 'no-item-press'
  | 'menu-changed'
  | 'pointer-mismatch'
  | 'non-primary-release'
  | 'cross-item-release';

export function isPrimaryClick(event: MouseEvent) {
  return event.button === 0 && !event.ctrlKey;
}

function menuItem(target: EventTarget) {
  return target instanceof Element ? target.closest('[role^="menuitem"]') : null;
}

export function useTeammateMenuPointerGuard(openMenu: object | null) {
  const press = useRef<{ menu: object; item: Element; pointerId: number } | null>(null);

  return {
    onPointerDownCapture: (event: PointerEvent) => {
      const item = menuItem(event.target);
      press.current = openMenu && item && isPrimaryClick(event)
        ? { menu: openMenu, item, pointerId: event.pointerId }
        : null;
    },
    onPointerCancelCapture: () => {
      press.current = null;
    },
    onPointerUpCapture: (event: PointerEvent) => {
      const start = press.current;
      press.current = null;
      const code: PointerDecision = !start
        ? 'no-item-press'
        : start.menu !== openMenu
          ? 'menu-changed'
          : start.pointerId !== event.pointerId
            ? 'pointer-mismatch'
            : !isPrimaryClick(event)
              ? 'non-primary-release'
              : start.item !== menuItem(event.target)
                ? 'cross-item-release'
                : 'same-item-release';
      log.info('Teammate menu pointer outcome', { phase: 'menu-pointer', code });
      if (code !== 'same-item-release') event.preventDefault();
    },
    onClickCapture: (event: MouseEvent) => {
      if (!isPrimaryClick(event)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
}
