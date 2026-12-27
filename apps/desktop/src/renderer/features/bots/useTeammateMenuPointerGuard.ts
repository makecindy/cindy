import { useRef, type MouseEvent, type PointerEvent } from 'react';

function isPrimaryClick(event: MouseEvent) {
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
      if (!start || start.menu !== openMenu || start.pointerId !== event.pointerId
        || start.item !== menuItem(event.target) || !isPrimaryClick(event)) {
        event.preventDefault();
      }
    },
    onClickCapture: (event: MouseEvent) => {
      if (!isPrimaryClick(event)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
}
