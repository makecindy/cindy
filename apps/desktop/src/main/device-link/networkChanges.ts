import { networkInterfaces } from 'node:os';

export interface WatchNetworkChangesOptions {
  readProxy?: () => Promise<string | null | undefined>;
  onTunnelAddressesChanged?: () => void;
}

const IGNORED_INTERFACE = /^(?:awdl|llw|anpi|anri)\d+$/i;
const ULA_TUNNEL_INTERFACE = /^utun\d+$/i;

function isLinkLocalAddress(address: string): boolean {
  const lower = address.toLowerCase();
  return lower.startsWith('169.254.') || /^fe[89ab][0-9a-f]:/.test(lower);
}

function isIpv6UniqueLocalAddress(address: string): boolean {
  return /^f[cd][0-9a-f]{2}:/i.test(address);
}

export const NETWORK_POLL_ACTIVE_MS = 5_000;
export const NETWORK_POLL_STEADY_MS = 10_000;
export const NETWORK_POLL_STABLE_THRESHOLD = 3;

interface InterfaceSnapshot {
  routes: string;
  tunnelAddresses: string;
}

interface WatcherEntry {
  onChange: () => void;
  readProxy?: () => Promise<string | null | undefined>;
  onTunnelAddressesChanged?: () => void;
  previous: InterfaceSnapshot | undefined;
  previousProxy: string | undefined;
  readingProxy: boolean;
  stopped: boolean;
  notifiedSeq: number;
}

const activeWatchers = new Set<WatcherEntry>();
let sharedTimer: ReturnType<typeof setTimeout> | null = null;
let sharedNextDueAt = 0;
let sharedPollSeq = 0;
let sharedStablePolls = 0;
let sharedChangedSinceLastSchedule = false;
let sharedPolling = false;

function readInterfaceSnapshot(): InterfaceSnapshot {
  const routes: string[] = [];
  const tunnelAddresses = new Set<string>();
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    if (IGNORED_INTERFACE.test(name)) continue;
    for (const address of addresses ?? []) {
      if (address.internal || isLinkLocalAddress(address.address)) continue;
      if (ULA_TUNNEL_INTERFACE.test(name) && isIpv6UniqueLocalAddress(address.address)) {
        tunnelAddresses.add(address.address);
      } else {
        routes.push(`${name}:${address.family}:${address.address}`);
      }
    }
  }
  return { routes: JSON.stringify(routes.sort()), tunnelAddresses: JSON.stringify([...tunnelAddresses].sort()) };
}

function notifyWatcher(entry: WatcherEntry, seq: number): void {
  if (entry.stopped || entry.notifiedSeq === seq) return;
  entry.notifiedSeq = seq;
  try {
    entry.onChange();
  } catch {
  }
}

function pollWatcherProxy(entry: WatcherEntry, seq: number, isInitial: boolean): void {
  if (!entry.readProxy || entry.readingProxy || entry.stopped) return;
  entry.readingProxy = true;
  let pending: Promise<string | null | undefined>;
  try {
    pending = Promise.resolve(entry.readProxy());
  } catch {
    entry.readingProxy = false;
    return;
  }
  void pending.then((nextProxy) => {
    if (entry.stopped || typeof nextProxy !== 'string') return;
    const changed = !isInitial && entry.previousProxy !== undefined && entry.previousProxy !== nextProxy;
    entry.previousProxy = nextProxy;
    if (changed) {
      sharedChangedSinceLastSchedule = true;
      resetToActiveCadence();
      notifyWatcher(entry, seq);
    }
  }).catch(() => {
  }).finally(() => {
    entry.readingProxy = false;
  });
}

function scheduleSharedPoll(delayMs: number): void {
  if (sharedTimer !== null) {
    clearTimeout(sharedTimer);
    sharedTimer = null;
  }
  if (activeWatchers.size === 0) {
    sharedNextDueAt = 0;
    return;
  }
  sharedNextDueAt = performance.now() + delayMs;
  sharedTimer = setTimeout(runSharedPoll, delayMs);
  sharedTimer.unref?.();
}

function resetToActiveCadence(): void {
  sharedStablePolls = 0;
  if (activeWatchers.size === 0 || sharedPolling) return;
  const remaining = sharedNextDueAt - performance.now();
  if (sharedTimer === null || remaining > NETWORK_POLL_ACTIVE_MS) {
    scheduleSharedPoll(NETWORK_POLL_ACTIVE_MS);
  }
}

function runSharedPoll(): void {
  sharedTimer = null;
  sharedNextDueAt = 0;
  if (activeWatchers.size === 0) return;
  sharedPolling = true;
  let anyChanged = sharedChangedSinceLastSchedule;
  sharedChangedSinceLastSchedule = false;
  try {
    const seq = ++sharedPollSeq;
    let next: InterfaceSnapshot | undefined;
    try {
      next = readInterfaceSnapshot();
    } catch {
    }
    for (const entry of [...activeWatchers]) {
      if (entry.stopped) continue;
      if (next) {
        const previous = entry.previous;
        entry.previous = next;
        if (previous && previous.routes !== next.routes) {
          anyChanged = true;
          notifyWatcher(entry, seq);
        } else if (previous && previous.tunnelAddresses !== next.tunnelAddresses) {
          if (entry.onTunnelAddressesChanged) {
            try { entry.onTunnelAddressesChanged(); } catch {}
          } else {
            anyChanged = true;
            notifyWatcher(entry, seq);
          }
        }
      }
      pollWatcherProxy(entry, seq, false);
    }
  } finally {
    sharedPolling = false;
    if (activeWatchers.size > 0) {
      if (anyChanged || sharedChangedSinceLastSchedule) {
        sharedChangedSinceLastSchedule = false;
        sharedStablePolls = 0;
        scheduleSharedPoll(NETWORK_POLL_ACTIVE_MS);
      } else {
        sharedStablePolls += 1;
        const delayMs = sharedStablePolls >= NETWORK_POLL_STABLE_THRESHOLD
          ? NETWORK_POLL_STEADY_MS
          : NETWORK_POLL_ACTIVE_MS;
        scheduleSharedPoll(delayMs);
      }
    }
  }
}

export function nudgeNetworkWatch(): void {
  if (activeWatchers.size === 0) return;
  if (sharedPolling) sharedChangedSinceLastSchedule = true;
  resetToActiveCadence();
}

export function watchNetworkChanges(onChange: () => void, options?: WatchNetworkChangesOptions): () => void {
  const entry: WatcherEntry = {
    onChange,
    readProxy: options?.readProxy,
    onTunnelAddressesChanged: options?.onTunnelAddressesChanged,
    previous: undefined,
    previousProxy: undefined,
    readingProxy: false,
    stopped: false,
    notifiedSeq: 0,
  };
  try {
    entry.previous = readInterfaceSnapshot();
  } catch {
  }
  const initSeq = ++sharedPollSeq;
  pollWatcherProxy(entry, initSeq, true);
  const wasEmpty = activeWatchers.size === 0;
  activeWatchers.add(entry);
  if (wasEmpty) {
    sharedStablePolls = 0;
    sharedChangedSinceLastSchedule = false;
    scheduleSharedPoll(NETWORK_POLL_ACTIVE_MS);
  }
  return () => {
    if (entry.stopped) return;
    entry.stopped = true;
    activeWatchers.delete(entry);
    if (activeWatchers.size === 0) {
      if (sharedTimer !== null) {
        clearTimeout(sharedTimer);
        sharedTimer = null;
      }
      sharedNextDueAt = 0;
      sharedStablePolls = 0;
      sharedChangedSinceLastSchedule = false;
    }
  };
}
