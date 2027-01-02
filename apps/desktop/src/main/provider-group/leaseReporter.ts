import type { ProviderGroupRemoteLease } from '../../shared/providerGroup.js';
import type { ProviderGroupBinding } from './bindings.desktop.js';
import { PROVIDER_GROUP_LEASE_TTL_MS } from './externalLoad.js';

export const PROVIDER_GROUP_LEASE_DEBOUNCE_MS = 1_000;
export const PROVIDER_GROUP_LEASE_HEARTBEAT_MS = 60_000;
export const PROVIDER_GROUP_LEASE_RETRY_MS = 15_000;

export interface ProviderGroupLeaseReporterDeps {
  listRemoteBindings(): Record<string, ProviderGroupBinding>;
  isTurnRunning(sessionId: string): boolean;
  send(ownerDeviceId: string, seq: number, entries: ProviderGroupRemoteLease[]): Promise<void>;
  now(): number;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export interface ProviderGroupLeaseReporter {
  notify(sessionId: string): void;
  dispose(): void;
}

export function createProviderGroupLeaseReporter(deps: ProviderGroupLeaseReporterDeps): ProviderGroupLeaseReporter {
  const schedule = deps.setTimeout ?? ((fn, ms) => {
    const timer = setTimeout(fn, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  });
  const cancel = deps.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const lastSent = new Map<string, string>();
  const latestSeq = new Map<string, number>();
  const activeLeases = new Map<string, { seq: number; acknowledgedAt?: number }>();
  const retryPending = new Map<string, string>();
  let counter = 0;
  let lastSeq = 0;
  let debounce: unknown = null;
  let heartbeat: unknown = null;
  let retry: unknown = null;
  let disposed = false;

  function nextSeq(): number {
    counter = (counter + 1) % 1000;
    const candidate = deps.now() * 1000 + counter;
    const seq = candidate > lastSeq ? candidate : lastSeq + 1;
    lastSeq = seq;
    return seq;
  }

  function forgetOwner(owner: string): void {
    lastSent.delete(owner);
    latestSeq.delete(owner);
    activeLeases.delete(owner);
    retryPending.delete(owner);
  }

  function releaseExpired(owner: string): boolean {
    const acknowledgedAt = activeLeases.get(owner)?.acknowledgedAt;
    return acknowledgedAt !== undefined && performance.now() - acknowledgedAt > PROVIDER_GROUP_LEASE_TTL_MS;
  }

  function scheduleRetry(): void {
    if (disposed || retry !== null) return;
    retry = schedule(() => {
      retry = null;
      flush('retry');
    }, PROVIDER_GROUP_LEASE_RETRY_MS);
  }

  function collect(): Map<string, ProviderGroupRemoteLease[]> {
    const byOwner = new Map<string, ProviderGroupRemoteLease[]>();
    for (const [sessionId, binding] of Object.entries(deps.listRemoteBindings())) {
      if (!binding.groupDeviceId) continue;
      const entries = byOwner.get(binding.groupDeviceId) ?? [];
      if (deps.isTurnRunning(sessionId)) entries.push({ sessionId, providerId: binding.providerId, memberKey: binding.memberKey });
      byOwner.set(binding.groupDeviceId, entries);
    }
    return byOwner;
  }

  function flush(reason: 'notify' | 'heartbeat' | 'retry'): void {
    if (disposed) return;
    const force = reason === 'heartbeat';
    const byOwner = collect();
    for (const owner of lastSent.keys()) if (!byOwner.has(owner)) byOwner.set(owner, []);
    let anyRunning = false;
    for (const [owner, entries] of byOwner) {
      entries.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
      const serialized = JSON.stringify(entries);
      if (entries.length) anyRunning = true;
      const previous = lastSent.get(owner);
      if (previous === undefined && !entries.length) continue;
      if (!entries.length && retryPending.has(owner) && releaseExpired(owner)) {
        forgetOwner(owner);
        continue;
      }
      if (!force && previous === serialized) continue;
      if (reason === 'notify' && retryPending.get(owner) === serialized) continue;
      retryPending.delete(owner);
      if (!entries.length) lastSent.delete(owner);
      else lastSent.set(owner, serialized);
      const seq = nextSeq();
      latestSeq.set(owner, seq);
      if (entries.length) activeLeases.set(owner, { seq });
      void deps.send(owner, seq, entries).then(
        () => {
          const lease = activeLeases.get(owner);
          if (lease?.seq === seq) lease.acknowledgedAt = performance.now();
          if (!entries.length && latestSeq.get(owner) === seq) forgetOwner(owner);
        },
        (error) => {
          if (!disposed && latestSeq.get(owner) === seq) {
            if (!entries.length && releaseExpired(owner)) {
              forgetOwner(owner);
            } else {
              lastSent.set(owner, '');
              retryPending.set(owner, serialized);
              scheduleRetry();
            }
          }
          deps.log.warn('provider group: reporting running tasks failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
    }
    if (retryPending.size === 0 && retry !== null) {
      cancel(retry);
      retry = null;
    }
    if (!anyRunning) {
      if (heartbeat !== null) {
        cancel(heartbeat);
        heartbeat = null;
      }
      return;
    }
    if (heartbeat === null) {
      heartbeat = schedule(() => {
        heartbeat = null;
        flush('heartbeat');
      }, PROVIDER_GROUP_LEASE_HEARTBEAT_MS);
    }
  }

  return {
    notify() {
      if (disposed || debounce !== null) return;
      debounce = schedule(() => {
        debounce = null;
        flush('notify');
      }, PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    },
    dispose() {
      disposed = true;
      if (debounce !== null) cancel(debounce);
      if (heartbeat !== null) cancel(heartbeat);
      if (retry !== null) cancel(retry);
      debounce = null;
      heartbeat = null;
      retry = null;
    },
  };
}
