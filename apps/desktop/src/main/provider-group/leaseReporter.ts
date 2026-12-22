import type { ProviderGroupRemoteLease } from '../../shared/providerGroup.js';
import type { ProviderGroupBinding } from './bindings.desktop.js';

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
  let counter = 0;
  let debounce: unknown = null;
  let heartbeat: unknown = null;
  let disposed = false;

  function nextSeq(): number {
    counter = (counter + 1) % 1000;
    return deps.now() * 1000 + counter;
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

  function flush(force: boolean): void {
    if (disposed) return;
    const byOwner = collect();
    for (const owner of lastSent.keys()) if (!byOwner.has(owner)) byOwner.set(owner, []);
    let anyRunning = false;
    for (const [owner, entries] of byOwner) {
      entries.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
      const serialized = JSON.stringify(entries);
      if (entries.length) anyRunning = true;
      const previous = lastSent.get(owner);
      if (previous === undefined && !entries.length) continue;
      if (!force && previous === serialized) continue;
      if (!entries.length) lastSent.delete(owner);
      else lastSent.set(owner, serialized);
      void deps.send(owner, nextSeq(), entries).catch((error) => {
        lastSent.set(owner, '');
        if (!disposed && heartbeat === null) {
          heartbeat = schedule(() => {
            heartbeat = null;
            flush(false);
          }, PROVIDER_GROUP_LEASE_RETRY_MS);
        }
        deps.log.warn('provider group: reporting running tasks failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    if (heartbeat !== null) {
      cancel(heartbeat);
      heartbeat = null;
    }
    if (anyRunning) heartbeat = schedule(() => {
      heartbeat = null;
      flush(true);
    }, PROVIDER_GROUP_LEASE_HEARTBEAT_MS);
  }

  return {
    notify() {
      if (disposed || debounce !== null) return;
      debounce = schedule(() => {
        debounce = null;
        flush(false);
      }, PROVIDER_GROUP_LEASE_DEBOUNCE_MS);
    },
    dispose() {
      disposed = true;
      if (debounce !== null) cancel(debounce);
      if (heartbeat !== null) cancel(heartbeat);
      debounce = null;
      heartbeat = null;
    },
  };
}
