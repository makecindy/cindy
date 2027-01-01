import { getTextPreviewHost } from '@/components/find-in-page/findInPageOwnership';

export function isProjectSearchEscape(event: KeyboardEvent) {
  return event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229;
}

export function registerProjectSearchEscape(onExit: () => void) {
  const handler = (event: KeyboardEvent) => {
    if (!isProjectSearchEscape(event)) return;
    if (getTextPreviewHost() || document.querySelector('[data-doc-search-bar]')) return;
    const target = event.target;
    if (target instanceof HTMLInputElement && target.hasAttribute('data-workdir-search-input') && target.value) return;
    event.preventDefault();
    event.stopPropagation();
    onExit();
  };
  window.addEventListener('keydown', handler, true);
  return () => window.removeEventListener('keydown', handler, true);
}
