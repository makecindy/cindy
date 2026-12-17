type Listener = (link: string) => void;

let pending: string | null = null;
const listeners = new Set<Listener>();

export function requestProviderShareJoin(link: string): void {
  if (listeners.size === 0) {
    pending = link;
    return;
  }
  for (const listener of listeners) listener(link);
}

export function subscribeProviderShareJoin(listener: Listener): () => void {
  listeners.add(listener);
  if (pending) {
    const link = pending;
    pending = null;
    listener(link);
  }
  return () => {
    listeners.delete(listener);
  };
}
