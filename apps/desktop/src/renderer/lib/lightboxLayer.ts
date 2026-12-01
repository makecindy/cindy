import { useEffect } from 'react';

export const LIGHTBOX_LAYER_SELECTOR =
  '[data-lightbox-layer], [data-text-lightbox-card], [data-mermaid-lightbox-overlay], [data-tool-payload-lightbox-overlay]';

/** Lightboxes share a z-index and portal to body; the last mounted layer is in front. */
export function isLightboxCovered(element: HTMLElement): boolean {
  const layers = document.querySelectorAll<HTMLElement>('[data-lightbox-layer]');
  const foreground = layers.item(layers.length - 1);
  return foreground !== null && !foreground.contains(element);
}

/** True when any full-screen preview lightbox is mounted (optionally excluding one that contains a given node). */
export function hasOpenLightboxLayer(excludeContaining?: Node | null): boolean {
  const layers = document.querySelectorAll<HTMLElement>(LIGHTBOX_LAYER_SELECTOR);
  const foreground = layers.item(layers.length - 1);
  if (!foreground) return false;
  return !(excludeContaining && foreground.contains(excludeContaining));
}

let mountedLightboxCount = 0;

function reportForegroundLightboxState(open: boolean): void {
  try {
    window.electronAPI?.setForegroundLightboxOpen?.(open);
  } catch {
    // Preload bridge may be absent in unit tests or minimal windows.
  }
}

/** Reports mounted lightbox presence to main so global voice-input Escape yields to in-app previews. */
export function useLightboxLayerPresence(): void {
  useEffect(() => {
    mountedLightboxCount += 1;
    reportForegroundLightboxState(true);
    return () => {
      mountedLightboxCount = Math.max(0, mountedLightboxCount - 1);
      if (mountedLightboxCount === 0) {
        reportForegroundLightboxState(false);
      }
    };
  }, []);
}

