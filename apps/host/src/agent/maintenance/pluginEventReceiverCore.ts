export interface PluginEventReceiverKeeperPorts {
  start(): Promise<void> | null;
  waiting(): boolean;
  onError?(error: unknown): void;
  retryMs?: number;
  maxRetryMs?: number;
}

export function createPluginEventReceiverKeeper(ports: PluginEventReceiverKeeperPorts) {
  const firstDelay = ports.retryMs ?? 5_000;
  const maxDelay = ports.maxRetryMs ?? 60_000;
  let armed = false;
  let delay = firstDelay;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let starting: Promise<void> | null = null;
  let again = false;

  function retryLater(failed: boolean) {
    if (!armed || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      ensure();
    }, failed ? delay : firstDelay);
    timer.unref?.();
    if (failed) delay = Math.min(delay * 2, maxDelay);
  }

  function ensure(): void {
    if (!armed) return;
    if (starting) {
      again = true;
      return;
    }
    let work: Promise<void> | null;
    try {
      work = ports.start();
    } catch (error) {
      ports.onError?.(error);
      retryLater(true);
      return;
    }
    if (!work) {
      if (ports.waiting()) retryLater(false);
      return;
    }
    const current: Promise<void> = work.then(() => {
      delay = firstDelay;
    }, error => {
      ports.onError?.(error);
      retryLater(true);
    }).finally(() => {
      if (starting === current) starting = null;
      if (again) {
        again = false;
        ensure();
      }
    });
    starting = current;
  }

  return {
    arm(): void {
      armed = true;
      ensure();
    },
    ensure,
    idle: () => starting ?? Promise.resolve(),
    disarm(): void {
      armed = false;
      again = false;
      clearTimeout(timer);
      timer = undefined;
      delay = firstDelay;
    },
  };
}
