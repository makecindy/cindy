const undeliveredSends = new WeakSet<object>();

export function markUndeliveredSend(error: unknown): void {
  if (typeof error === 'object' && error !== null) undeliveredSends.add(error);
}

export function isUndeliveredSend(error: unknown): boolean {
  return typeof error === 'object' && error !== null && undeliveredSends.has(error);
}
