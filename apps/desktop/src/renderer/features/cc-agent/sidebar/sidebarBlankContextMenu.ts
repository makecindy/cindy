import type { MouseEvent as ReactMouseEvent } from 'react';

function isEditableElement(element: Element): boolean {
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  const editableHost = element.closest('[contenteditable]');
  if (editableHost) {
    const value = editableHost.getAttribute('contenteditable')?.toLowerCase() ?? '';
    if (value === '' || value === 'true' || value === 'plaintext-only') return true;
  }
  return element.closest('input, textarea, select') !== null;
}

export function isEditableContextMenuTarget(target: EventTarget | null): boolean {
  const element = target instanceof Element
    ? target
    : target instanceof Node
      ? target.parentElement
      : null;
  return element !== null && isEditableElement(element);
}

export function handleSidebarBlankContextMenuEvent(
  event: Pick<ReactMouseEvent, 'target' | 'preventDefault'>,
  openOrganizeMenu: () => void,
): void {
  if (isEditableContextMenuTarget(event.target)) return;
  event.preventDefault();
  openOrganizeMenu();
}
