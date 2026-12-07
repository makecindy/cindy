import { isLightboxCovered } from '@/lib/lightboxLayer';
import { previewOwnsKeyboardFocus } from '@/components/chat/previewWindowKeyOwnership';

type FindClaim = { isActive?: () => boolean };
const findClaims = new Set<FindClaim>();

export function acquireFindInPage(isActive?: () => boolean): () => void {
  const claim: FindClaim = { isActive };
  findClaims.add(claim);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    findClaims.delete(claim);
  };
}

export function isFindInPageClaimed(): boolean {
  for (const claim of findClaims) {
    if (!claim.isActive || claim.isActive()) return true;
  }
  return false;
}

export function getActivePreviewFindHost(): HTMLElement | null {
  const host = getTextPreviewSearchHost();
  if (!host || isLightboxCovered(host) || !previewOwnsKeyboardFocus(host)) return null;
  return host;
}

export function getTextPreviewSearchHost(): HTMLElement | null {
  const roots = document.querySelectorAll<HTMLElement>('[data-text-lightbox-search-host]');
  return roots.item(roots.length - 1);
}

export function getTextPreviewHost(): HTMLElement | null {
  const roots = document.querySelectorAll<HTMLElement>('[data-text-lightbox-card]');
  return roots.item(roots.length - 1);
}

export function isPreviewPopupKeyEvent(event: KeyboardEvent, host: HTMLElement): boolean {
  if (event.target instanceof Element && event.target.closest(
    '[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]',
  )) return true;
  return [...host.querySelectorAll('[aria-describedby]')].some(element =>
    (element.getAttribute('aria-describedby') ?? '').split(/\s+/).some(id =>
      document.getElementById(id)?.getAttribute('role') === 'tooltip',
    ),
  );
}
