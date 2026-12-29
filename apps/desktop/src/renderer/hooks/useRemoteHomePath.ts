import { useCallback, useSyncExternalStore } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import type { SmartResolveResult } from '@/lib/localPathResolver';

const CACHE_CAP = 500;
const RETRY_AFTER_MS = 30_000;
const MAX_ACTIVE_PER_DEVICE = 2;
type ResolvedHomePath = Extract<SmartResolveResult, { status: 'unique' }>;
type RemoteHomeOrigin =
  | { kind: 'device'; deviceId: string }
  | { kind: 'ssh'; remoteHostId: string };
type Entry = {
  owner: ReturnType<typeof getDataOwnerGeneration>;
  origin: RemoteHomeOrigin;
  queueKey: string;
  workingDir: string;
  href: string;
  result: ResolvedHomePath | null;
  checkedAt: number;
  pending?: Promise<ResolvedHomePath | null>;
  refreshQueued: boolean;
  explicit: boolean;
  listeners: Set<() => void>;
};
const entries = new Map<string, Entry>();
let owner = getDataOwnerGeneration();
let stopObserving: (() => void) | undefined;
type DeviceQueue = { active: number; scheduled: boolean; jobs: Array<{ entry: Entry; start: () => void }> };
const deviceQueues = new Map<string, DeviceQueue>();

function queueKeyFor(origin: RemoteHomeOrigin): string {
  return origin.kind === 'device' ? `dev:${origin.deviceId}` : `ssh:${origin.remoteHostId}`;
}

function drain(queueKey: string, queue: DeviceQueue): void {
  while (queue.active < MAX_ACTIVE_PER_DEVICE && queue.jobs.length) {
    const explicit = queue.jobs.findIndex(job => job.entry.explicit);
    const [job] = queue.jobs.splice(explicit < 0 ? 0 : explicit, 1);
    queue.active++;
    job.start();
  }
  if (!queue.active && !queue.jobs.length && deviceQueues.get(queueKey) === queue) deviceQueues.delete(queueKey);
}

function enqueue(entry: Entry, run: () => Promise<ResolvedHomePath | null>): Promise<ResolvedHomePath | null> {
  let queue = deviceQueues.get(entry.queueKey);
  if (!queue) {
    queue = { active: 0, scheduled: false, jobs: [] };
    deviceQueues.set(entry.queueKey, queue);
  }
  const target = queue;
  return new Promise((resolve, reject) => {
    target.jobs.push({ entry, start: () => {
      void run().then(resolve, reject).then(() => {
        target.active--;
        drain(entry.queueKey, target);
      });
    } });
    if (!target.scheduled) {
      target.scheduled = true;
      queueMicrotask(() => { target.scheduled = false; drain(entry.queueKey, target); });
    }
  });
}

export function isHomePath(href: string): boolean {
  return /^~(?:[\\/]|$)/.test(href);
}

function trimCache(): void {
  for (const [key, entry] of entries) {
    if (entries.size <= CACHE_CAP) break;
    if (!entry.pending && entry.listeners.size === 0) entries.delete(key);
  }
}

function toRemoteHomeOrigin(
  originOrDeviceId: string | SessionFileOrigin,
): RemoteHomeOrigin | null {
  if (typeof originOrDeviceId === 'string') {
    return originOrDeviceId ? { kind: 'device', deviceId: originOrDeviceId } : null;
  }
  if (originOrDeviceId.kind === 'device') {
    if (originOrDeviceId.ssh) return null;
    return { kind: 'device', deviceId: originOrDeviceId.deviceId };
  }
  if (originOrDeviceId.kind === 'ssh') {
    return { kind: 'ssh', remoteHostId: originOrDeviceId.remoteHostId };
  }
  return null;
}

function entryFor(origin: RemoteHomeOrigin, workingDir: string, href: string): Entry {
  if (!isDataOwnerGenerationCurrent(owner)) {
    stopObserving?.();
    stopObserving = undefined;
    entries.clear();
    owner = getDataOwnerGeneration();
  }
  const queueKey = queueKeyFor(origin);
  const key = JSON.stringify([queueKey, workingDir, href]);
  let entry = entries.get(key);
  if (!entry) {
    entry = { owner, origin, queueKey, workingDir, href, result: null, checkedAt: 0, refreshQueued: false, explicit: false, listeners: new Set() };
    entries.set(key, entry);
  }
  return entry;
}

function visible(): boolean {
  return document.visibilityState !== 'hidden' && !isWindowHidden();
}

function request(entry: Entry, refresh = false, explicit = false): Promise<ResolvedHomePath | null> {
  if (!isDataOwnerGenerationCurrent(entry.owner)) return Promise.resolve(null);
  if (entry.origin.kind === 'device' && isSharedTaskPeer(entry.origin.deviceId)) return Promise.resolve(null);
  if (explicit) entry.explicit = true;
  if (entry.pending) {
    if (refresh) entry.refreshQueued = true;
    return entry.pending;
  }
  if (!refresh && (entry.result || Date.now() - entry.checkedAt < RETRY_AFTER_MS)) {
    return Promise.resolve(entry.result);
  }
  entry.pending = enqueue(entry, async () => {
    if (!isDataOwnerGenerationCurrent(entry.owner) || !visible()
      || (!entry.listeners.size && !entry.explicit)) return null;
    let force = refresh || entry.refreshQueued;
    do {
      entry.refreshQueued = false;
      let resolved: ResolvedHomePath | null = null;
      try {
        const result =
          entry.origin.kind === 'ssh'
            ? await window.electronAPI.fileBrowser?.chatResolveHome?.({
                origin: entry.origin,
                href: entry.href,
              })
            : (await window.electronAPI.deviceLink.invoke(entry.origin.deviceId, 'fs:resolve-path', [{
                href: entry.href,
                workingDir: entry.workingDir,
                ...(force ? { refresh: true } : {}),
              }], { background: !entry.explicit }) as Awaited<ReturnType<typeof window.electronAPI.resolvePath>>);
        const candidate = result?.status === 'unique' ? result.candidates?.[0] : undefined;
        if (typeof candidate === 'string' && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(candidate)) {
          resolved = { status: 'unique', absPath: candidate, kind: result?.kind };
        }
      } catch { }
      if (!isDataOwnerGenerationCurrent(entry.owner)) return null;
      if (!entry.refreshQueued) {
        entry.result = resolved;
        entry.checkedAt = Date.now();
        for (const notify of entry.listeners) notify();
      }
      force = true;
    } while (entry.refreshQueued && entry.listeners.size > 0 && visible());
    return entry.result;
  }).finally(() => { entry.pending = undefined; entry.explicit = false; trimCache(); });
  return entry.pending;
}

function observe(): void {
  if (stopObserving) return;
  const recover = (deviceId?: string) => {
    if (!visible()) return;
    for (const entry of entries.values()) {
      const matches = !deviceId || (entry.origin.kind === 'device' && entry.origin.deviceId === deviceId);
      if (entry.listeners.size && !entry.result && matches) void request(entry, true);
    }
  };
  const focus = () => recover();
  const link = window.electronAPI.deviceLink;
  const online = new Map<string, boolean>();
  let relay: string | undefined;
  const offPresence = link?.onPresenceChanged?.(event => {
    if (![...entries.values()].some(entry => entry.listeners.size && entry.origin.kind === 'device' && entry.origin.deviceId === event.deviceId)) return;
    const previous = online.get(event.deviceId);
    online.set(event.deviceId, event.online);
    if (event.online && previous !== true) recover(event.deviceId);
  });
  const offStatus = link?.onStatusChanged?.(event => {
    const previous = relay;
    relay = event.status;
    if (event.status === 'online' && previous !== 'online') recover();
  });
  const offReopened = link?.onPeerLinkReopened?.(event => recover(event.deviceId));
  const offResponsiveness = link?.onResponsivenessChanged?.(event => {
    if (!event.unresponsive && event.recovered !== false) recover(event.deviceId);
  });
  const offHidden = window.electronAPI.onWindowHiddenChange?.(hidden => { if (!hidden) recover(); });
  window.addEventListener('focus', focus);
  document.addEventListener('visibilitychange', focus);
  stopObserving = () => {
    offPresence?.(); offStatus?.(); offReopened?.(); offResponsiveness?.(); offHidden?.();
    window.removeEventListener('focus', focus);
    document.removeEventListener('visibilitychange', focus);
  };
}

export function resolveRemoteHomePath(
  originOrDeviceId: string | SessionFileOrigin,
  workingDir: string,
  href: string,
): Promise<ResolvedHomePath | null> {
  const origin = toRemoteHomeOrigin(originOrDeviceId);
  return origin && isHomePath(href) ? request(entryFor(origin, workingDir, href), true, true) : Promise.resolve(null);
}

export function useRemoteHomePath(origin: SessionFileOrigin, workingDir: string, href: string | null): ResolvedHomePath | null {
  const remoteOrigin = toRemoteHomeOrigin(origin);
  const entry = remoteOrigin && href && isHomePath(href)
    ? entryFor(remoteOrigin, workingDir, href) : null;
  const subscribe = useCallback((notify: () => void) => {
    if (!entry) return () => {};
    entry.listeners.add(notify);
    observe();
    if (visible()) void request(entry);
    return () => {
      entry.listeners.delete(notify);
      if (![...entries.values()].some(item => item.listeners.size)) {
        stopObserving?.();
        stopObserving = undefined;
      }
      trimCache();
    };
  }, [entry]);
  const snapshot = useCallback(() => entry && isDataOwnerGenerationCurrent(entry.owner) ? entry.result : null, [entry]);
  return useSyncExternalStore(subscribe, snapshot, () => null);
}
