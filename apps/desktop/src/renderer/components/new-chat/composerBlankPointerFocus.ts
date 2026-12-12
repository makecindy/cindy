export function isInteractiveFocusedElement(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable) return true;
  const tagName = element.tagName.toLowerCase();
  if (['button', 'input', 'select', 'textarea'].includes(tagName)) return true;
  if (tagName === 'a' && element.hasAttribute('href')) return true;
  if (element.tabIndex >= 0) return true;
  const role = element.getAttribute('role');
  return (
    role === 'button' ||
    role === 'textbox' ||
    role === 'searchbox' ||
    role === 'combobox' ||
    role === 'menuitem' ||
    role === 'tab' ||
    role === 'checkbox' ||
    role === 'radio' ||
    role === 'switch' ||
    role === 'option'
  );
}

export interface ComposerPointerPoint {
  clientX: number;
  clientY: number;
}

export function isComposerBlankPointerTarget(
  target: EventTarget | null,
  container: Element,
  editorDom: Element | null,
  point: ComposerPointerPoint,
): boolean {
  if (!(target instanceof Element)) return false;
  if (!container.contains(target)) return false;
  const box = container.getBoundingClientRect();
  if (
    point.clientX < box.left ||
    point.clientX > box.right ||
    point.clientY < box.top ||
    point.clientY > box.bottom
  ) {
    return false;
  }
  if (editorDom && (editorDom === target || editorDom.contains(target))) return false;
  for (let node: Element | null = target; node && node !== container; node = node.parentElement) {
    if (isInteractiveFocusedElement(node)) return false;
    if (node instanceof HTMLElement && node.draggable) return false;
  }
  return true;
}

export interface ComposerFocusSnapshot {
  isDestroyed: boolean;
  isEditable: boolean;
  isFocused: boolean;
  caretAtDocStart: boolean;
}

export type ComposerBlankFocusIntent = 'none' | 'keep-caret' | 'doc-end';

export function resolveComposerBlankFocusIntent(
  snapshot: ComposerFocusSnapshot | null,
): ComposerBlankFocusIntent {
  if (!snapshot) return 'none';
  if (snapshot.isDestroyed || !snapshot.isEditable) return 'none';
  if (snapshot.isFocused) return 'none';
  return snapshot.caretAtDocStart ? 'doc-end' : 'keep-caret';
}
