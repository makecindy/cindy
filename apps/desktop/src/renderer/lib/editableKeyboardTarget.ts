export function isEditableKeyboardTarget(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName;
  return (
    tagName === 'INPUT' ||
    tagName === 'TEXTAREA' ||
    tagName === 'SELECT' ||
    target.isContentEditable
  );
}

const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'select',
  'summary',
  '[role="button"]',
  '[role="link"]',
  '[role^="menuitem"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="radio"]',
  '[role="checkbox"]',
  'input[type="checkbox"]',
  'input[type="radio"]',
  '[role="switch"]',
  '[role="combobox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="treeitem"]',
].join(',');

const LAYER_SELECTOR = [
  '[role="menu"]',
  '[role="listbox"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[data-radix-popper-content-wrapper]',
].join(',');

export function isKeyboardLayerTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(LAYER_SELECTOR) !== null;
}

export function isForeignKeyboardControl(target: Element): boolean {
  return isEditableKeyboardTarget(target) || target.closest(INTERACTIVE_SELECTOR) !== null
    || isKeyboardLayerTarget(target);
}

function isToggleInput(target: EventTarget | null): target is HTMLInputElement {
  return target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio');
}

const RADIO_KEYS = new Set([' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

export function editableTargetConsumesKey(target: EventTarget | null, key: string): boolean {
  if (!isEditableKeyboardTarget(target)) return false;
  if (!isToggleInput(target)) return true;
  return target.type === 'radio' ? RADIO_KEYS.has(key) : key === ' ';
}

export function shouldCardShortcutYield(
  event: KeyboardEvent,
  kind: 'activate' | 'modifiedActivate' | 'dismiss' | 'character',
  owner: Element | null,
): boolean {
  if (event.defaultPrevented || event.isComposing) return true;
  const target = event.target;
  if (isEditableKeyboardTarget(target) && !isToggleInput(target)) return true;
  if (!(target instanceof Element)) return false;
  const insideOwner = owner?.contains(target) ?? false;
  if (!insideOwner && target.closest(LAYER_SELECTOR)) return true;
  if (!target.closest(INTERACTIVE_SELECTOR)) return false;
  return !insideOwner || kind === 'activate';
}
