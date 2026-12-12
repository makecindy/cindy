const listeners = new Set<() => void>();

export function onUsagePricingChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyUsagePricingChanged(): void {
  for (const listener of listeners) queueMicrotask(listener);
}
