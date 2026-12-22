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
      (y + height) * scale > bounds.height + 1 ||
      (nativeSlot && document.hidden)
    ) {
      cancel.current();
      return;
    }
    setAnchor(new DOMRect(bounds.x + x * scale, bounds.y + y * scale, width * scale, height * scale));
    (document.activeElement as HTMLElement | null)?.blur();
    let cancelled = false;
    const close = () => {
      if (nativeSlot && cancelled) return;
      cancelled = true;
      cancel.current();
    };
    const observer = guest && new ResizeObserver(() => {
      const next = guest.getBoundingClientRect();
      if (next.width !== bounds.width || next.height !== bounds.height || next.x !== bounds.x || next.y !== bounds.y)
        close();
    });
    if (guest) observer?.observe(guest);
    const insidePicker = (target: EventTarget | null) => target instanceof Element &&
      target.closest('[data-plugin-model-picker]')?.getAttribute('data-plugin-model-picker') === requestId;
    const scroll = (event: Event) => {
      if (nativeSlot && insidePicker(event.target)) return;
      if (nativeSlot || event.target === document || event.target === window ||
          (event.target instanceof Element && guest && event.target.contains(guest))) close();
    };
    const visibility = () => { if (document.hidden) close(); };
    const pointer = (event: PointerEvent) => { if (!insidePicker(event.target)) close(); };
    if (nativeSlot) {
      document.addEventListener('visibilitychange', visibility);
      document.addEventListener('pointerdown', pointer, true);
    }
    window.addEventListener('resize', close);
    window.addEventListener('scroll', scroll, true);
    return () => {
      observer?.disconnect();
      if (nativeSlot) {
        document.removeEventListener('visibilitychange', visibility);
        document.removeEventListener('pointerdown', pointer, true);
      }
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', scroll, true);
    };
  }, [requestId]);
  return anchor;
}
