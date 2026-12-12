export interface OfflineMirrorWipeQueue {
  enqueue(deviceId: string, claim?: () => boolean): void;
  cancel(deviceId: string): void;
  clear(): void;
  pendingCount(): number;
}

export function createOfflineMirrorWipeQueue(
  flush: (deviceIds: string[]) => void,
  schedule: (callback: () => void) => () => void = (callback) => {
    const timer = setTimeout(callback, 16);
    return () => clearTimeout(timer);
  },
): OfflineMirrorWipeQueue {
  let pending: Map<string, (() => boolean) | undefined> | null = null;
  let cancelFlush: (() => void) | null = null;
  const clear = () => {
    pending = null;
    cancelFlush?.();
    cancelFlush = null;
  };
  return {
    enqueue(deviceId: string, claim?: () => boolean): void {
      if (!deviceId) return;
      if (pending === null) {
        const wave = new Map([[deviceId, claim]]);
        pending = wave;
        cancelFlush = schedule(() => {
          if (pending !== wave) return;
          pending = null;
          cancelFlush = null;
          const deviceIds = [...wave].filter(([, claim]) => !claim || claim()).map(([id]) => id);
          if (deviceIds.length > 0) flush(deviceIds);
        });
        return;
      }
      pending.set(deviceId, claim);
    },
    cancel(deviceId: string): void {
      pending?.delete(deviceId);
      if (pending?.size === 0) clear();
    },
    clear,
    pendingCount(): number {
      return pending?.size ?? 0;
    },
  };
}
