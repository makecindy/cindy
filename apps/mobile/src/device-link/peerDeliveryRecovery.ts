const listeners = new Set<(deviceId: string) => void>();

export function subscribePeerDeliveryRecovery(listener: (deviceId: string) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyPeerDeliveryRecovery(deviceId: string) {
  for (const listener of listeners) listener(deviceId);
}
