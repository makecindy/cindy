import { useEffect } from 'react';

export function hasTextSelectionAtPoint(
  clientX: number,
  clientY: number,
  selection: Pick<Selection, 'getRangeAt' | 'isCollapsed' | 'rangeCount' | 'toString'> | null,
): boolean {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  if (!selection.toString().trim()) return false;
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const rects = selection.getRangeAt(index).getClientRects();
    for (let rectIndex = 0; rectIndex < rects.length; rectIndex += 1) {
      const rect = rects.item(rectIndex);
      if (
        rect
        && clientX >= rect.left
        && clientX <= rect.right
        && clientY >= rect.top
        && clientY <= rect.bottom
      ) {
        return true;
      }
    }
  }
  return false;
}

export function useDisableContextMenu(): void {
  useEffect(() => {
    function handleContextMenu(e: MouseEvent): void {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      if (target instanceof HTMLInputElement) return;
      if (target instanceof HTMLTextAreaElement) return;
      if (target instanceof HTMLSelectElement) return;

      const editableAncestor = target.closest('[contenteditable="true"]');
      if (editableAncestor) return;

      if (hasTextSelectionAtPoint(e.clientX, e.clientY, window.getSelection())) return;

      e.preventDefault();
    }

    document.addEventListener('contextmenu', handleContextMenu);
    return () => {
      document.removeEventListener('contextmenu', handleContextMenu);
    };
  }, []);
}
