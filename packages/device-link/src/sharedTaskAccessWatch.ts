export interface SharedTaskAccessWatchOptions {
  sharedTaskId: string;
  sessionId: string;
  read(): Promise<{ sharedTaskId: string; sessionId: string; status: string }>;
  isCurrent(): boolean;
  isGone(error: unknown): boolean;
  onRevoked(): void;
}

/** Reconcile an open guest view when the relay can no longer route its revoke frame. */
export function startSharedTaskAccessWatch(options: SharedTaskAccessWatchOptions): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const current = () => !stopped && options.isCurrent();
  const revoke = () => {
    if (!current()) return;
    stopped = true;
    options.onRevoked();
  };
  const check = async () => {
    if (!current()) return;
    try {
      const detail = await options.read();
      if (detail.sharedTaskId === options.sharedTaskId && detail.sessionId === options.sessionId
          && detail.status === 'closed') revoke();
    } catch (error) {
      if (options.isGone(error)) revoke();
    } finally {
      // Schedule after the preceding read settles, including on slow connections.
      if (current()) timer = setTimeout(() => void check(), 5_000);
    }
  };
  void check();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
