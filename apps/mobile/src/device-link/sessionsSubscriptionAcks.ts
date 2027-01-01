type Listener = (deviceId: string) => void;

const listeners = new Set<Listener>();

export function onSessionsSubscriptionAcknowledged(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifySessionsSubscriptionAcknowledged(deviceId: string): void {
  for (const listener of [...listeners]) listener(deviceId);
}
