export type StarGiftInput = 'hover' | 'keyboard' | 'touch';

const handoffs = new WeakMap<Document, { button: HTMLButtonElement; rect: DOMRect; input: StarGiftInput }>();

export function rememberStarGiftSlot(button: HTMLButtonElement, input: StarGiftInput) {
  const doc = button.ownerDocument;
  const win = doc.defaultView;
  if (!win || doc.hidden) return;
  const handoff = { button, rect: button.getBoundingClientRect(), input };
  handoffs.set(doc, handoff);
  win.requestAnimationFrame(() => {
    if (handoffs.get(doc) === handoff) handoffs.delete(doc);
  });
}

export function claimStarGiftSlot(button: HTMLButtonElement): StarGiftInput | undefined {
  const doc = button.ownerDocument;
  const pending = handoffs.get(doc);
  if (!pending || pending.button.isConnected || doc.hidden) return;
  const r = button.getBoundingClientRect(), old = pending.rect;
  if (!r.width || r.x !== old.x || r.y !== old.y || r.width !== old.width || r.height !== old.height) return;
  handoffs.delete(doc);
  return pending.input;
}
