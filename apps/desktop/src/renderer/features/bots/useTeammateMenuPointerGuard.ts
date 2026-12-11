import { useRef, type MouseEvent, type PointerEvent } from 'react';

function isPrimaryClick(event: MouseEvent) {
  return event.button === 0 && !event.ctrlKey;
}

export function useTeammateMenuPointerGuard(openMenu: object | null) {
  const pressedMenu = useRef<object | null>(null);

  return {
    onPointerDownCapture: (event: PointerEvent) => {
      pressedMenu.current = isPrimaryClick(event) ? openMenu : null;
    },
    onPointerUpCapture: (event: PointerEvent) => {
      const startedInMenu = openMenu !== null && pressedMenu.current === openMenu;
      pressedMenu.current = null;
      if (!startedInMenu || !isPrimaryClick(event)) event.preventDefault();
    },
    onClickCapture: (event: MouseEvent) => {
      if (!isPrimaryClick(event)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
}
