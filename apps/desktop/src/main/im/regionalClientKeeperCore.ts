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
  ensureServed(driver: RegionalClientDriver): Promise<void>;
  schedule(run: () => void, delayMs: number): () => void;
  warn(message: string): void;
  readonly minDelayMs?: number;
  readonly maxDelayMs?: number;
}

export function createRegionalClientKeeper(ports: RegionalClientKeeperPorts) {
  const minDelay = Math.max(1, ports.minDelayMs ?? 1_000);
  const maxDelay = Math.max(minDelay, ports.maxDelayMs ?? 30_000);
  let delay = minDelay;
  let stopped = false;
  let flight: Promise<void> | null = null;
  let again = false;
  let cancelRetry: (() => void) | null = null;
  let watched: { signal: AbortSignal; off: () => void } | null = null;

  function watch(driver: RegionalClientDriver): void {
    if (watched?.signal === driver.document.signal) return;
    watched?.off();
    const { signal } = driver.document;
    const onGone = () => {
      if (watched?.signal === signal) watched = null;
      kick();
    };
    signal.addEventListener('abort', onGone, { once: true });
    watched = { signal, off: () => signal.removeEventListener('abort', onGone) };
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

  async function attempt(): Promise<void> {
    if (stopped || ports.isHostServing()) return;
    const driver = ports.ready() ? ports.driver() : null;
    if (!driver || driver.document.signal.aborted || driver.sender.isDestroyed()) {
      retryLater();
      return;
    }
    watch(driver);
    try {
      await ports.ensureServed(driver);
      if (ports.isHostServing()) delay = minDelay;
      else retryLater();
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
      watched?.off();
      watched = null;
    },
  };
}

export type RegionalClientKeeper = ReturnType<typeof createRegionalClientKeeper>;
