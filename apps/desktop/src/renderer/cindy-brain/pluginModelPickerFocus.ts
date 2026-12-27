export function focusPluginModelPickerOnOpen(event: Event): void {
  const panel = event.currentTarget;
  if (!(panel instanceof HTMLElement)) return;
  event.preventDefault();
  const search = panel.querySelector<HTMLInputElement>('[data-model-search-row] input:not(:disabled)');
  search?.focus({ preventScroll: true });
  if (!search || panel.ownerDocument.activeElement !== search) {
    panel.focus({ preventScroll: true });
  }
}
