import { networkInterfaces } from 'node:os';

export interface WatchNetworkChangesOptions {
  /** Optional system proxy snapshot reader (e.g. Electron `session.defaultSession.resolveProxy`).
   * Returning null/undefined or throwing is treated as unreadable and never triggers a change. */
  readProxy?: () => Promise<string | null | undefined>;
}

/**
 * macOS peer-to-peer / Apple-internal virtual interfaces (AirDrop/Handoff/Continuity/USB bridge)
 * come and go every few seconds during normal desktop use and never carry routable traffic.
 */
const IGNORED_INTERFACE = /^(?:awdl|llw|anpi|anri)\d+$/i;

function isLinkLocalAddress(address: string): boolean {
  const lower = address.toLowerCase();
  return lower.startsWith('169.254.') || /^fe[89ab][0-9a-f]:/.test(lower);
}

/** Polling cadence during initial startup, after an observed network/proxy change, or after system wake. */
export const NETWORK_POLL_ACTIVE_MS = 5_000;
/** Steady-state polling cadence once interfaces and proxy stay unchanged for {@link NETWORK_POLL_STABLE_THRESHOLD} polls. */
export const NETWORK_POLL_STEADY_MS = 10_000;
/** Consecutive unchanged polls before backing off from active to steady cadence. */
export const NETWORK_POLL_STABLE_THRESHOLD = 3;

interface WatcherEntry {
  onChange: () => void;
  readProxy?: () => Promise<string | null | undefined>;
  previous: string | undefined;
  previousProxy: string | undefined;
  readingProxy: boolean;
  stopped: boolean;
  notifiedSeq: number;
}

const activeWatchers = new Set<WatcherEntry>();
let sharedTimer: ReturnType<typeof setTimeout> | null = null;
/** Monotonic deadline (`performance.now()`) matching libuv's timer clock, immune to wall-clock jumps and macOS sleep drift. */
let sharedNextDueAt = 0;
let sharedPollSeq = 0;
let sharedStablePolls = 0;
let sharedChangedSinceLastSchedule = false;
let sharedPolling = false;

function readInterfaceSnapshot(): string {
  return JSON.stringify(
    Object.entries(networkInterfaces())
      .filter(([name]) => !IGNORED_INTERFACE.test(name))
      .flatMap(([name, addresses]) =>
        (addresses ?? [])
          .filter((address) => !address.internal && !isLinkLocalAddress(address.address))
          .map((address) => `${name}:${address.family}:${address.address}`),
      )
      .sort(),
  );
}

function notifyWatcher(entry: WatcherEntry, seq: number): void {
  if (entry.stopped || entry.notifiedSeq === seq) return;
  entry.notifiedSeq = seq;
  try {
    entry.onChange();
  } catch {
    // Isolate per-subscriber callback errors so sibling watchers and the shared poller keep running.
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
    // Proxy lookup errors must not trigger false network-change resets.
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
    let next: string | undefined;
    let snapshotRead = false;
    try {
      next = readInterfaceSnapshot();
      snapshotRead = true;
    } catch {
      // An OS enumeration failure is not evidence that the relay is broken.
    }
    for (const entry of [...activeWatchers]) {
      if (entry.stopped) continue;
      if (snapshotRead && next !== undefined) {
        const changed = entry.previous !== undefined && entry.previous !== next;
        entry.previous = next;
        if (changed) {
          anyChanged = true;
          notifyWatcher(entry, seq);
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

/**
 * After a system wake or external connectivity hint, return the shared poller to its active cadence
 * so delayed Wi-Fi / DHCP / VPN re-association is noticed within {@link NETWORK_POLL_ACTIVE_MS}.
 */
export function nudgeNetworkWatch(): void {
  if (activeWatchers.size === 0) return;
  if (sharedPolling) sharedChangedSinceLastSchedule = true;
  resetToActiveCadence();
}

/** Observe routable interface/address and optional system proxy changes without recording addresses in logs.
 * Multiple callers (e.g. device-link and remote-ssh) share one periodic `os.networkInterfaces()` poll so
 * synchronous OS adapter enumeration (5–9 ms on Windows) never doubles up on the main thread, and back off
 * from 5 s to 10 s while stable.
 * Link-local addresses (fe80::/10, 169.254.0.0/16) and ephemeral macOS P2P interfaces (awdl/llw/anpi/anri)
 * are ignored so AirDrop/Continuity/idle utun churn does not trigger spurious network resets or UDP rebinds.
 * Pure route-only VPN/transparent-proxy changes without interface or proxy updates remain covered by
 * the relay heartbeat and Agent-Net's UDP socket blackhole recovery. */
export function watchNetworkChanges(onChange: () => void, options?: WatchNetworkChangesOptions): () => void {
  const entry: WatcherEntry = {
    onChange,
    readProxy: options?.readProxy,
    previous: undefined,
    previousProxy: undefined,
    readingProxy: false,
    stopped: false,
    notifiedSeq: 0,
  };
  try {
    entry.previous = readInterfaceSnapshot();
  } catch {
    // An OS enumeration failure is not evidence that the relay is broken.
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
