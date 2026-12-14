import { useEffect } from 'react';

import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

export const LIGHTBOX_LAYER_SELECTOR =
  '[data-lightbox-layer], [data-text-lightbox-card], [data-mermaid-lightbox-overlay], [data-tool-payload-lightbox-overlay]';

const BASE_LAYER_Z_INDEX = Z_INDEX_LAYERS.fullscreen;
const FOREGROUND_LAYER_Z_INDEX = Z_INDEX_LAYERS['modal'];

let activationLayerCount = 0;

function lightboxLayers(): HTMLElement[] {
  const layers = Array.from(document.querySelectorAll<HTMLElement>(LIGHTBOX_LAYER_SELECTOR));
  return layers.filter(
    (layer) => !layers.some((other) => other !== layer && other.contains(layer)),
  );
}

function raiseLightboxLayer(foreground: HTMLElement | null): void {
  lightboxLayers().forEach((layer) => {
    layer.style.zIndex = String(BASE_LAYER_Z_INDEX);
  });
  if (foreground) foreground.style.zIndex = String(FOREGROUND_LAYER_Z_INDEX);
}

export function activateLightboxLayer(element: HTMLElement | null): void {
  if (!element) return;
  const layers = lightboxLayers();
  activationLayerCount = layers.length;
  layers.forEach((layer) => {
    if (layer !== element) layer.removeAttribute('data-preview-active');
  });
  element.setAttribute('data-preview-active', '');
  raiseLightboxLayer(element);
}

function foregroundLayer(): HTMLElement | null {
  const layers = lightboxLayers();
  const active = layers.find((layer) => layer.hasAttribute('data-preview-active')) ?? null;
  let foreground: HTMLElement | null;
  if (active && layers.length <= activationLayerCount) {
    foreground = active;
  } else {
    foreground = layers.at(-1) ?? null;
    if (foreground && foreground !== active) {
      active?.removeAttribute('data-preview-active');
      foreground.setAttribute('data-preview-active', '');
      activationLayerCount = layers.length;
    }
  }
  raiseLightboxLayer(foreground);
  return foreground;
}

export function isLightboxCovered(element: HTMLElement): boolean {
  const foreground = foregroundLayer();
  return foreground !== null && !foreground.contains(element);
}

export function lightboxOwnsShortcutTarget(
  target: EventTarget | null,
  panel: HTMLElement | null,
): boolean {
  if (!panel || isLightboxCovered(panel)) return false;
  if (target === document.body || target === document.documentElement) return false;
  return target instanceof Node && panel.contains(target);
}

export function hasOpenLightboxLayer(excludeContaining?: Node | null): boolean {
  const layers = lightboxLayers();
  const foreground = layers.at(-1);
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
