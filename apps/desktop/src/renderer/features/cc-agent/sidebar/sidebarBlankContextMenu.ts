import type { MouseEvent as ReactMouseEvent } from 'react';

function resolveContextMenuElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function hasEditableContentEditableAncestor(element: Element): boolean {
  for (let current: Element | null = element; current; current = current.parentElement) {
    const attr = current.getAttribute('contenteditable');
    if (attr === null) continue;
    const normalized = attr.toLowerCase();
    if (normalized === 'inherit') continue;
    return normalized === '' || normalized === 'true' || normalized === 'plaintext-only';
  }
  return false;
}

export function isEditableContextMenuTarget(target: EventTarget | null): boolean {
  const element = resolveContextMenuElement(target);
  if (!element) return false;
  if (element.closest('input, textarea')) return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  return hasEditableContentEditableAncestor(element);
}

export function shouldIgnoreSidebarBlankContextMenu(
  event: Pick<ReactMouseEvent<HTMLElement>, 'target' | 'currentTarget'>,
): boolean {
  const targetNode = event.target instanceof Node ? event.target : null;
  if (
    targetNode &&
    event.currentTarget instanceof Node &&
    !event.currentTarget.contains(targetNode)
  ) {
    return true;
  }
  return isEditableContextMenuTarget(event.target);
}
