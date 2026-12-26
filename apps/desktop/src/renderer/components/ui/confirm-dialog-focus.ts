const menuTriggers = new WeakMap<Element, HTMLElement>();

export function deferMenuFocusToConfirmation(trigger: HTMLElement | null): boolean {
  if (!trigger?.isConnected) return false;
  const dialog = trigger.ownerDocument.activeElement?.closest(
    '[data-confirm-dialog-overlay] [role="alertdialog"][data-state="open"]',
  );
  if (!dialog || dialog.contains(trigger)) return false;
  menuTriggers.set(dialog, trigger);
  return true;
}

export function takeConfirmationMenuTrigger(dialog: EventTarget | null): HTMLElement | undefined {
  if (!(dialog instanceof Element)) return;
  const trigger = menuTriggers.get(dialog);
  menuTriggers.delete(dialog);
  return trigger;
}
