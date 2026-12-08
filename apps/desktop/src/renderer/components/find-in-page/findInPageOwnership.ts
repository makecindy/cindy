let claimCount = 0;

export function acquireFindInPage(): () => void {
  claimCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    claimCount = Math.max(0, claimCount - 1);
  };
}

export function isFindInPageClaimed(): boolean {
  return claimCount > 0;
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
