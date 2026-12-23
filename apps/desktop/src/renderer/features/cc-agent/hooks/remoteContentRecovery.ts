export type RemoteContentRecoveryState = 'syncing' | 'ready';

export function createRemoteContentRecovery(deps: {
  canRead?(): boolean;
  subscribe(): Promise<unknown>;
  reconcile(): Promise<boolean>;
  changed(state: RemoteContentRecoveryState): void;
  completed(elapsedMs: number): void;
  phaseCompleted?(phase: 'subscription' | 'snapshot', elapsedMs: number): void;
  now?: () => number;
  retryMs?: number;
}) {
  const now = deps.now ?? Date.now;
  let generation = 0;
  let available = true;
  let disposed = false;
  let ready = false;
  let inFlight: number | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let startedAt = now();
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const readable = () => !disposed && available && deps.canRead?.() !== false;
  const request = (): void => {
    if (!readable() || ready || inFlight !== null) return;
    clearTimer();
    const current = generation;
    inFlight = current;
    void (async () => {
      try {
        const subscribeAt = now();
        await deps.subscribe();
        if (!readable() || generation !== current) return;
        deps.phaseCompleted?.('subscription', Math.max(0, now() - subscribeAt));
        const snapshotAt = now();
        const applied = await deps.reconcile();
        if (!readable() || generation !== current || !applied) return;
        deps.phaseCompleted?.('snapshot', Math.max(0, now() - snapshotAt));
        ready = true;
        attempt = 0;
        deps.changed('ready');
        deps.completed(Math.max(0, now() - startedAt));
      } catch {
      } finally {
        inFlight = null;
        if (!readable() || ready) return;
        if (generation !== current) {
          request();
          return;
        }
        timer = setTimeout(
          () => {
            timer = null;
            request();
          },
          Math.min((deps.retryMs ?? 3_000) * 2 ** Math.min(attempt++, 4), 30_000),
        );
      }
    })();
  };
  return {
    request(availableNow = available) {
      if (disposed) return;
      available = availableNow;
      request();
    },
    isReady: () => ready,
    invalidate(nextAvailable: boolean) {
      if (disposed) return;
      generation++;
      available = nextAvailable;
      ready = false;
      attempt = 0;
      startedAt = now();
      clearTimer();
      deps.changed('syncing');
    },
    dispose() {
      disposed = true;
      generation++;
      clearTimer();
    },
  };
}
