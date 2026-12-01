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
  if (!existing) {
    setEntry(deviceId, { kind: 'loading' });
  }

  const req: Promise<MachineStatusEntry> = (async (): Promise<MachineStatusEntry> => {
    try {
      // Background invoke matches Desktop list_machines: read-only probe without
      // putting the target computer into controlled state or competing with foreground writes.
      const raw = await invoke<unknown>(deviceId, MACHINE_STATUS_CHANNEL, [], {
        background: true,
        noResultCache: true,
      });
      if (!isMobileAuthOwnerCurrent(owner)) {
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
      if (!isMobileAuthOwnerCurrent(owner)) {
        return { kind: 'unavailable', fetchedAt: now() };
      }
      const fetchedAt = now();
      if (isUnsupportedChannelError(error)) {
        const next: MachineStatusEntry = { kind: 'update-required', fetchedAt };
        probedAt.set(deviceId, fetchedAt);
        setEntry(deviceId, next);
        return next;
      }
      // Keep the last successful reading if a background refresh hits a transient failure,
      // unless explicitly forced or no prior reading exists.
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

/**
 * Bounded fan-out probe for the multi-computer list: probes at most 4 devices
 * concurrently so accounts with many online computers do not burst the shared relay.
 */
export async function probeMachineStatuses(
  invoke: MachineStatusInvoker,
  deviceIds: readonly string[],
  options: { force?: boolean; now?: () => number; shouldContinue?: () => boolean } = {},
): Promise<void> {
  const unique = [...new Set(deviceIds.filter(Boolean))];
  if (unique.length === 0) return;
  // 整批固定在发起时的账号;页面失焦/切后台(shouldContinue=false)或换账号后不再领取剩余设备,
  // 已发出的请求照常结束。
  const owner = getMobileAuthOwner();
  const canContinue = () => isMobileAuthOwnerCurrent(owner) && (options.shouldContinue?.() ?? true);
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
