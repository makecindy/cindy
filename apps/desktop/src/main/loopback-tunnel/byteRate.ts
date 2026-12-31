export function createByteRate(bytesPerSecond: number, burstBytes: number, now: () => number = Date.now) {
  const paidUntil = new Map<string, number>();
  return {
    take(key: string, bytes: number): Promise<void> {
      const at = now();
      const next = Math.max(paidUntil.get(key) ?? 0, at) + (bytes / bytesPerSecond) * 1000;
      paidUntil.set(key, next);
      const wait = next - at - (burstBytes / bytesPerSecond) * 1000;
      return wait <= 0 ? Promise.resolve() : new Promise((resolve) => { setTimeout(resolve, wait); });
    },
    forget(key: string): void {
      paidUntil.delete(key);
    },
  };
}
