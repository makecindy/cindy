import {
  DeviceLinkError,
  MACHINE_STATUS_CHANNEL,
  parseMachineStatus,
  type MachineStatus,
} from '@cindy/device-link';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import type { DeviceLinkInvokeOptions } from './DeviceLinkContext';
import {
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from './selfHostedRelayRouting';

export type MachineStatusEntry =
  | { kind: 'loading' }
  | { kind: 'ready'; status: MachineStatus; fetchedAt: number }
  | { kind: 'update-required'; fetchedAt: number }
  | { kind: 'unavailable'; fetchedAt: number };

export type MachineStatusInvoker = <T = unknown>(
  deviceId: string,
  channel: string,
  args?: unknown[],
  opts?: DeviceLinkInvokeOptions,
) => Promise<T>;

export const MACHINE_STATUS_COOLDOWN_MS = 15_000;
const MAX_CONCURRENT_PROBES = 4;

interface Snapshot {
  entries: ReadonlyMap<string, MachineStatusEntry>;
}

const entries = new Map<string, MachineStatusEntry>();
const probedAt = new Map<string, number>();
const inflight = new Map<string, Promise<MachineStatusEntry>>();
let snapshot: Snapshot = { entries: new Map() };
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = { entries: new Map(entries) };
  for (const listener of listeners) listener();
}

function setEntry(deviceId: string, entry: MachineStatusEntry | null): void {
  if (entry) entries.set(deviceId, entry);
  else entries.delete(deviceId);
  publish();
}

function clearAllState(): void {
  entries.clear();
  probedAt.clear();
  inflight.clear();
  publish();
}

subscribeMobileAuthOwner(() => {
  clearAllState();
});

subscribeSelfHostedRelayRoute(() => {
  clearAllState();
});

export const machineStatusStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot(): Snapshot {
    return snapshot;
  },
  resetForTests(): void {
    clearAllState();
  },
};

function isUnsupportedChannelError(error: unknown): boolean {
  const code = error instanceof DeviceLinkError
    ? String(error.code)
    : (error as { code?: unknown } | null)?.code;
  return code === 'CHANNEL_NOT_ALLOWED' || code === 'UNSUPPORTED_CAPABILITY';
}

export async function probeMachineStatus(
  invoke: MachineStatusInvoker,
  deviceId: string,
  options: { force?: boolean; now?: () => number } = {},
): Promise<MachineStatusEntry> {
  const now = options.now ?? Date.now;
  const existing = entries.get(deviceId);
  const last = probedAt.get(deviceId) ?? 0;

  if (!options.force && existing && existing.kind !== 'loading' && now() - last < MACHINE_STATUS_COOLDOWN_MS) {
    return existing;
  }

  const running = inflight.get(deviceId);
  if (running) return running;

  const owner: MobileAuthOwnerGeneration = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const isScopeCurrent = () =>
    isMobileAuthOwnerCurrent(owner) && getSelfHostedRelayRouteGeneration() === relayGeneration;
  if (!existing) {
    setEntry(deviceId, { kind: 'loading' });
  }

  const req: Promise<MachineStatusEntry> = (async (): Promise<MachineStatusEntry> => {
    try {
      const raw = await invoke<unknown>(deviceId, MACHINE_STATUS_CHANNEL, [], {
        background: true,
        noResultCache: true,
      });
      if (!isScopeCurrent()) {
        return { kind: 'unavailable', fetchedAt: now() };
      }
      const parsed = parseMachineStatus(raw);
      const next: MachineStatusEntry = parsed
        ? { kind: 'ready', status: parsed, fetchedAt: now() }
        : { kind: 'unavailable', fetchedAt: now() };
      probedAt.set(deviceId, next.fetchedAt);
      setEntry(deviceId, next);
      return next;
    } catch (error) {
      if (!isScopeCurrent()) {
        return { kind: 'unavailable', fetchedAt: now() };
      }
      const fetchedAt = now();
      if (isUnsupportedChannelError(error)) {
        const next: MachineStatusEntry = { kind: 'update-required', fetchedAt };
        probedAt.set(deviceId, fetchedAt);
        setEntry(deviceId, next);
        return next;
      }
      const prior = entries.get(deviceId);
      if (!options.force && prior?.kind === 'ready') {
        probedAt.set(deviceId, fetchedAt);
        return prior;
      }
      const next: MachineStatusEntry = { kind: 'unavailable', fetchedAt };
      probedAt.set(deviceId, fetchedAt);
      setEntry(deviceId, next);
      return next;
    }
  })();

  inflight.set(deviceId, req);
  void req.finally(() => {
    if (inflight.get(deviceId) === req) {
      inflight.delete(deviceId);
    }
  });
  return req;
}

export async function probeMachineStatuses(
  invoke: MachineStatusInvoker,
  deviceIds: readonly string[],
  options: { force?: boolean; now?: () => number; shouldContinue?: () => boolean } = {},
): Promise<void> {
  const unique = [...new Set(deviceIds.filter(Boolean))];
  if (unique.length === 0) return;
  const owner = getMobileAuthOwner();
  const relayGeneration = getSelfHostedRelayRouteGeneration();
  const canContinue = () =>
    isMobileAuthOwnerCurrent(owner)
    && getSelfHostedRelayRouteGeneration() === relayGeneration
    && (options.shouldContinue?.() ?? true);
  let cursor = 0;
  const workerCount = Math.min(MAX_CONCURRENT_PROBES, unique.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < unique.length && canContinue()) {
      const deviceId = unique[cursor++];
      if (deviceId) {
        await probeMachineStatus(invoke, deviceId, options);
      }
    }
  });
  await Promise.all(workers);
}
