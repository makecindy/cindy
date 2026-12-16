const listeners = new Set<() => void>();

export function subscribeProviderShareReceivedRepeat(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyProviderShareReceivedRepeat(): void {
  for (const listener of [...listeners]) listener();
}
