import { useEffect } from 'react';

export const LIGHTBOX_LAYER_SELECTOR =
  '[data-lightbox-layer], [data-text-lightbox-card], [data-mermaid-lightbox-overlay], [data-tool-payload-lightbox-overlay]';

export function isLightboxCovered(element: HTMLElement): boolean {
  const layers = document.querySelectorAll<HTMLElement>('[data-lightbox-layer]');
  const foreground = layers.item(layers.length - 1);
  return foreground !== null && !foreground.contains(element);
}

export function hasOpenLightboxLayer(excludeContaining?: Node | null): boolean {
  const layers = document.querySelectorAll<HTMLElement>(LIGHTBOX_LAYER_SELECTOR);
  const foreground = layers.item(layers.length - 1);
  if (!foreground) return false;
  return !(excludeContaining && foreground.contains(excludeContaining));
}

let nextLightboxId = 0;
const presenceListeners = new Set<() => void>();

export function subscribeLightboxLayerPresence(listener: () => void) {
  presenceListeners.add(listener);
  return () => { presenceListeners.delete(listener); };
}

function reportForegroundLightboxState(layerId: number, open: boolean): void {
  try {
    window.electronAPI?.setForegroundLightboxOpen?.(layerId, open);
  } catch {
  }
  for (const listener of presenceListeners) listener();
}

export function useLightboxLayerPresence(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    const layerId = ++nextLightboxId;
    reportForegroundLightboxState(layerId, true);
    return () => reportForegroundLightboxState(layerId, false);
  }, [enabled]);
}

