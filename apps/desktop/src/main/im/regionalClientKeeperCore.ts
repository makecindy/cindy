import type { RegionalDocument } from './regionalClientHandoff.js';
import type { RegionalClientDocumentRef } from './regionalClientBridge.js';

export interface RegionalClientDriver {
  readonly sender: RegionalDocument;
  readonly document: RegionalClientDocumentRef;
}

export interface RegionalClientKeeperPorts {
  ready(): boolean;
  driver(): RegionalClientDriver | null;
  isHostServing(): boolean;
  hostSignal?(): AbortSignal | null;
  probeHost?(): Promise<boolean>;
  ensureServed(driver: RegionalClientDriver): Promise<void>;
  serveWithoutDriver?(): Promise<boolean>;
  schedule(run: () => void, delayMs: number): () => void;
  warn(message: string): void;
  readonly minDelayMs?: number;
  readonly maxDelayMs?: number;
}

export function createRegionalClientKeeper(ports: RegionalClientKeeperPorts) {
  const minDelay = Math.max(1, ports.minDelayMs ?? 1_000);
  const maxDelay = Math.max(minDelay, ports.maxDelayMs ?? 30_000);
  let delay = minDelay;
  let probeDelay = minDelay;
  let stopped = false;
  let flight: Promise<void> | null = null;
  let again = false;
  let cancelRetry: (() => void) | null = null;
  const watched = new Map<AbortSignal, () => void>();

  function watch(signal: AbortSignal | null | undefined): void {
    if (!signal || signal.aborted || watched.has(signal)) return;
    const onGone = () => {
      watched.delete(signal);
      kick();
    };
    signal.addEventListener('abort', onGone, { once: true });
    watched.set(signal, () => signal.removeEventListener('abort', onGone));
  }

  function unwatchAll(): void {
    for (const off of watched.values()) off();
    watched.clear();
  }

  function retryLater(): void {
    if (stopped || cancelRetry) return;
    const wait = delay;
    delay = Math.min(maxDelay, delay * 2);
    cancelRetry = ports.schedule(() => {
      cancelRetry = null;
      kick();
    }, wait);
  }

  function probeLater(): void {
    if (stopped || cancelRetry) return;
    const wait = probeDelay;
    probeDelay = Math.min(maxDelay, probeDelay * 2);
    cancelRetry = ports.schedule(() => {
      cancelRetry = null;
      kick();
    }, wait);
  }

  async function confirmHost(): Promise<boolean> {
    if (!ports.probeHost) {
      delay = minDelay;
      return true;
    }
    const settledWait = probeDelay >= maxDelay;
    let serving: boolean;
    try {
      serving = await ports.probeHost();
    } catch (error) {
      ports.warn(`regional IM Host probe failed: ${error instanceof Error ? error.message : String(error)}`);
      serving = ports.isHostServing();
    }
    if (!serving) return false;
    watch(ports.hostSignal?.());
    if (settledWait) delay = minDelay;
    probeLater();
    return true;
  }

  async function attempt(): Promise<void> {
    if (stopped) return;
    const ready = ports.ready();
    const candidate = ready ? ports.driver() : null;
    const driver = candidate && !candidate.document.signal.aborted && !candidate.sender.isDestroyed() ? candidate : null;
    if (driver) watch(driver.document.signal);
    if (ports.isHostServing()) {
      watch(ports.hostSignal?.());
      if (await confirmHost()) return;
      retryLater();
      return;
    }
    if (!driver) {
      if (ready && ports.serveWithoutDriver) {
        try {
          if (await ports.serveWithoutDriver()) {
            delay = minDelay;
            return;
          }
        } catch (error) {
          ports.warn(`regional IM local service pending: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      retryLater();
      return;
    }
    try {
      await ports.ensureServed(driver);
      if (ports.isHostServing()) {
        watch(ports.hostSignal?.());
        if (ports.probeHost) {
          probeDelay = minDelay;
          probeLater();
        } else delay = minDelay;
      } else retryLater();
    } catch (error) {
      ports.warn(`regional IM handover pending: ${error instanceof Error ? error.message : String(error)}`);
      retryLater();
    }
  }

  function kick(): void {
    if (stopped) return;
    if (flight) {
      again = true;
      return;
    }
    cancelRetry?.();
    cancelRetry = null;
    const job = attempt().finally(() => {
      if (flight === job) flight = null;
      if (again) {
        again = false;
        kick();
      }
    });
    flight = job;
  }

  return {
    kick,
    reset(): void {
      delay = minDelay;
      kick();
    },
    settled: () => flight ?? Promise.resolve(),
    stop(): void {
      stopped = true;
      cancelRetry?.();
      cancelRetry = null;
      unwatchAll();
    },
  };
}

export type RegionalClientKeeper = ReturnType<typeof createRegionalClientKeeper>;
