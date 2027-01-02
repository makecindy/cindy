const listeners = new Set<() => void>();

export function subscribeUpdateStatusSync(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function requestUpdateStatusSync(): void {
  listeners.forEach((listener) => listener());
}
