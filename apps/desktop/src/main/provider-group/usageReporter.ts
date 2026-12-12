import type { ProviderGroupRemoteUsageRow } from '../../shared/providerGroup.js';
import { ProviderGroupRemoteUnsupportedError } from './remoteClient.js';

export const PROVIDER_GROUP_USAGE_DEBOUNCE_MS = 5_000;
export const PROVIDER_GROUP_USAGE_STARTUP_DELAY_MS = 20_000;
export const PROVIDER_GROUP_USAGE_RETRY_MIN_MS = 30_000;
export const PROVIDER_GROUP_USAGE_RETRY_MAX_MS = 10 * 60_000;
export const PROVIDER_GROUP_USAGE_UNSUPPORTED_RETRY_MS = 30 * 60_000;
export const PROVIDER_GROUP_USAGE_ENSURE_INTERVAL_MS = 10 * 60_000;

export interface ProviderGroupUsageReporterDeps {
  owners(): string[];
  rows(ownerDeviceId: string, sinceDay: string | null): ProviderGroupRemoteUsageRow[];
  send(ownerDeviceId: string, report: { seq: number; sinceDay: string | null; rows: ProviderGroupRemoteUsageRow[] }): Promise<void>;
  now(): number;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  loadLastSeq?(): number;
  saveLastSeq?(seq: number): void;
}

export interface ProviderGroupUsageReporter {
  notify(ownerDeviceId: string, day: string): void;
  dispose(): void;
}

type Pending = 'all' | string;

function earlier(a: Pending | undefined, b: Pending): Pending {
  if (a === undefined) return b;
  if (a === 'all' || b === 'all') return 'all';
  return a < b ? a : b;
}

export function createProviderGroupUsageReporter(deps: ProviderGroupUsageReporterDeps): ProviderGroupUsageReporter {
  const schedule = deps.setTimeout ?? ((fn, ms) => {
    const timer = setTimeout(fn, ms);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  });
  const cancel = deps.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const pending = new Map<string, Pending>();
  const inFlight = new Set<string>();
  const timers = new Map<string, unknown>();
  const failures = new Map<string, number>();
  let counter = 0;
  let disposed = false;
  let lastSeq = Math.max(0, deps.loadLastSeq?.() ?? 0);

  function nextSeq(): number {
    counter = (counter + 1) % 1000;
    const candidate = deps.now() * 1000 + counter;
    const seq = candidate > lastSeq ? candidate : lastSeq + 1;
    lastSeq = seq;
    deps.saveLastSeq?.(seq);
    return seq;
  }

  function arm(owner: string, ms: number): void {
    if (disposed) return;
    const existing = timers.get(owner);
    if (existing !== undefined) cancel(existing);
    timers.set(owner, schedule(() => {
      timers.delete(owner);
      void flush(owner);
    }, ms));
  }

  async function flush(owner: string): Promise<void> {
    if (disposed || inFlight.has(owner)) return;
    const since = pending.get(owner);
    if (since === undefined) return;
    pending.delete(owner);
    inFlight.add(owner);
    try {
      const sinceDay = since === 'all' ? null : since;
      await deps.send(owner, { seq: nextSeq(), sinceDay, rows: deps.rows(owner, sinceDay) });
      failures.delete(owner);
    } catch (error) {
      pending.set(owner, earlier(pending.get(owner), since));
      const unsupported = error instanceof ProviderGroupRemoteUnsupportedError;
      const count = (failures.get(owner) ?? 0) + 1;
      failures.set(owner, count);
      if (count === 1 || unsupported) {
        deps.log.warn('provider group usage report failed', { ownerDeviceId: owner, unsupported, error: String(error) });
      }
      arm(
        owner,
        unsupported
          ? PROVIDER_GROUP_USAGE_UNSUPPORTED_RETRY_MS
          : Math.min(PROVIDER_GROUP_USAGE_RETRY_MAX_MS, PROVIDER_GROUP_USAGE_RETRY_MIN_MS * 2 ** (count - 1)),
      );
      return;
    } finally {
      inFlight.delete(owner);
    }
    if (pending.has(owner)) arm(owner, PROVIDER_GROUP_USAGE_DEBOUNCE_MS);
  }

  for (const owner of deps.owners()) pending.set(owner, 'all');
  for (const owner of pending.keys()) arm(owner, PROVIDER_GROUP_USAGE_STARTUP_DELAY_MS);

  return {
    notify(ownerDeviceId, day) {
      if (disposed || !ownerDeviceId) return;
      pending.set(ownerDeviceId, earlier(pending.get(ownerDeviceId), day));
      if ((failures.get(ownerDeviceId) ?? 0) > 0 && timers.has(ownerDeviceId)) return;
      if (!inFlight.has(ownerDeviceId)) arm(ownerDeviceId, PROVIDER_GROUP_USAGE_DEBOUNCE_MS);
    },
    dispose() {
      disposed = true;
      for (const timer of timers.values()) cancel(timer);
      timers.clear();
    },
  };
}
