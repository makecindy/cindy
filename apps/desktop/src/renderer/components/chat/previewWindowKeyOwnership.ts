import { isLightboxCovered } from '@/lib/lightboxLayer';

const POPUP_SELECTOR =
  '[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]';

export function isForegroundPreviewWindow(panel: HTMLElement | null): boolean {
  return Boolean(panel && !isLightboxCovered(panel));
}

export function previewOwnsKeyboardFocus(host: HTMLElement | null): boolean {
  if (!host) return false;
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) return true;
  if (host.contains(active)) return true;
  return active instanceof Element && active.closest('[data-preview-window-popup]') !== null;
}

export function previewWindowOwnsEscape(
  event: KeyboardEvent,
  panel: HTMLElement | null,
): boolean {
  if (!panel || event.defaultPrevented || event.repeat || event.isComposing) return false;
  if (!isForegroundPreviewWindow(panel)) return false;
  return !(event.target instanceof Element && event.target.closest(POPUP_SELECTOR));
}

export function previewWindowOwnsShortcut(
  event: KeyboardEvent,
  panel: HTMLElement | null,
): boolean {
  return previewWindowOwnsEscape(event, panel) && previewOwnsKeyboardFocus(panel);
}

export function claimPreviewWindowEscape(event: KeyboardEvent, panel: HTMLElement | null): boolean {
  if (!previewWindowOwnsEscape(event, panel)) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}
