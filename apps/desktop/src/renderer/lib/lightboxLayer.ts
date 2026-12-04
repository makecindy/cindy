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

let nextLightboxId = 0;

function reportForegroundLightboxState(layerId: number, open: boolean): void {
  try {
    window.electronAPI?.setForegroundLightboxOpen?.(layerId, open);
  } catch {
    // Preload bridge may be absent in unit tests or minimal windows.
  }
}

/** Reports mounted lightbox presence to main so global voice-input Escape yields to in-app previews. */
export function useLightboxLayerPresence(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const layerId = ++nextLightboxId;
    reportForegroundLightboxState(layerId, true);
    return () => reportForegroundLightboxState(layerId, false);
  }, [enabled]);
}

