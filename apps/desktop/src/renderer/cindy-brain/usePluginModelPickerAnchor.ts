import { useEffect, useRef, useState } from 'react';
import type { WebviewTag } from 'electron';
import type { PluginModelPickerPageAnchor } from '../../shared/pluginModelPicker';

export function usePluginModelPickerAnchor(
  requestId: string,
  page: PluginModelPickerPageAnchor | undefined,
  onCancel: () => void,
): DOMRect | undefined {
  const [anchor, setAnchor] = useState<DOMRect>();
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  useEffect(() => {
    if (!page) {
      cancel.current();
      return;
    }
    const nativeSlot = page.nativeSlot;
    const guest = nativeSlot ? undefined : [...document.querySelectorAll('webview')].find((node) => {
      try {
        return (node as WebviewTag).getWebContentsId() === page.guestId;
      } catch {
        return false;
      }
    });
    const bounds = nativeSlot?.bounds ?? guest?.getBoundingClientRect();
    const { x, y, width, height } = page.rect;
    const scale = page.zoomFactor ?? 1;
    if (
      !bounds?.width ||
      !bounds.height ||
      x < 0 ||
      y < 0 ||
      (x + width) * scale > bounds.width + 1 ||
      (y + height) * scale > bounds.height + 1
    ) {
      cancel.current();
      return;
    }
    setAnchor(new DOMRect(bounds.x + x * scale, bounds.y + y * scale, width * scale, height * scale));
    (document.activeElement as HTMLElement | null)?.blur();
    if (!guest) return;
    const close = () => cancel.current();
    const observer = new ResizeObserver(() => {
      const next = guest.getBoundingClientRect();
      if (next.width !== bounds.width || next.height !== bounds.height || next.x !== bounds.x || next.y !== bounds.y)
        close();
    });
    observer.observe(guest);
    const scroll = (event: Event) => {
      if (event.target === document || event.target === window ||
          (event.target instanceof Element && event.target.contains(guest))) close();
    };
    window.addEventListener('resize', close);
    window.addEventListener('scroll', scroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', scroll, true);
    };
  }, [requestId]);
  return anchor;
}
