import { recoverOneVideoSettlement, type VideoSettlementRecoveryPorts } from './gatewayVideoSettlementRecovery.js';

const MIN_INTERVAL_MS = 1_000;
const ERROR_DELAY_MS = 30_000;

export interface VideoSettlementSchedulerPorts extends VideoSettlementRecoveryPorts {
  getNextCheckAt(): Promise<number | null>;
  onError(): void;
}

export function createVideoSettlementScheduler(ports: VideoSettlementSchedulerPorts) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let wakeRequested = false;
  let notBefore = 0;
  const controller = new AbortController();
  const current = () => !stopped && ports.isCurrent();

  function schedule(at: number) {
    clearTimeout(timer);
    if (!current()) return;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, Math.min(2_147_483_647, Math.max(0, Math.max(at, notBefore) - ports.now())));
    timer.unref?.();
  }

  async function run() {
    if (running || !current()) return;
    if (ports.now() < notBefore) { schedule(notBefore); return; }
    running = true;
    wakeRequested = false;
    let next: number | null = null;
    try {
      const result = await recoverOneVideoSettlement(ports, controller.signal);
      if (!current()) return;
      notBefore = Math.max(ports.now() + MIN_INTERVAL_MS, result.retryAt ?? 0);
      next = await ports.getNextCheckAt();
    } catch {
      if (!current()) return;
      ports.onError();
      notBefore = Math.max(notBefore, ports.now() + ERROR_DELAY_MS);
      next = notBefore;
    } finally {
      running = false;
      if (current()) {
        if (wakeRequested) schedule(ports.now());
        else if (next !== null) schedule(next);
      }
    }
  }

  return {
    wake() {
      if (!current()) return;
      if (running) { wakeRequested = true; return; }
      schedule(ports.now());
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      controller.abort();
    },
  };
}
