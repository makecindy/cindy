import { useEffect } from 'react';

export function useRightSidebarMaximizeEscape(maximized: boolean, onExit: () => void) {
  useEffect(() => {
    if (!maximized) return;
    const handler = (e: KeyboardEvent) => {
      if (
        e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.repeat ||
        e.altKey || e.ctrlKey || e.metaKey || e.shiftKey
      ) return;
      if (document.querySelector(
        '[data-lightbox-layer], [data-morph-side], [role="dialog"][aria-modal="true"], [role="alertdialog"], [data-radix-popper-content-wrapper]',
      )) return;
      const target = e.target as HTMLElement | null;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.closest?.('[contenteditable="true"]')
      ) {
        return;
      }
      e.preventDefault();
      onExit();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [maximized, onExit]);
}
