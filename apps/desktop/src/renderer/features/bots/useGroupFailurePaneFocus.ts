import { useLayoutEffect, useState, type RefObject } from 'react';

export function useGroupFailurePaneFocus(anchor: RefObject<HTMLElement | null>, pane: 'main' | 'aside', panelKey: string | null) {
  const [active, setActive] = useState(pane === 'aside');
  useLayoutEffect(() => {
    if (!panelKey) return;
    const contains = (target: EventTarget | null) => target instanceof Node && !!anchor.current?.closest(pane)?.contains(target);
    const focused = document.activeElement;
    setActive(focused && focused !== document.body ? contains(focused) : pane === 'aside');
    const track = (event: Event) => setActive(contains(event.target));
    document.addEventListener('focusin', track, true);
    document.addEventListener('pointerdown', track, true);
    document.addEventListener('wheel', track, { capture: true, passive: true });
    return () => {
      document.removeEventListener('focusin', track, true);
      document.removeEventListener('pointerdown', track, true);
      document.removeEventListener('wheel', track, true);
    };
  }, [anchor, pane, panelKey]);
  return !panelKey || active;
}
