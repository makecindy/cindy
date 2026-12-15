let slotElement: HTMLElement | null = null;
const subscribers = new Set<() => void>();

export function setSlotElement(el: HTMLElement | null): void {
  if (slotElement === el) return;
  slotElement = el;
  for (const cb of subscribers) cb();
}

export function getSlotElement(): HTMLElement | null {
  return slotElement;
}

export function subscribeSlot(cb: () => void): () => void {
  subscribers.add(cb);
  return () => {
    subscribers.delete(cb);
  };
}
