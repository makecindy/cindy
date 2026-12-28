import { createLogger } from '../../../../desktop/src/main/logger.js';
import type { DataOwnerPushStamp } from '../../../../desktop/src/shared/dataOwnerPush.js';
import {
  PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS,
  type ProviderShareApprovalWatch,
  type ProviderShareApprovalWindows,
} from '../../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import type {
  ProviderShareWatchedRequest,
  ProviderShareWatchedSnapshot,
} from '../../../../desktop/src/main/device-link/providerShareHost.js';

const log = createLogger('provider-share:watch');

const VALID_LINK_ID = /^[a-f0-9]{64}$/;
const PENDING_DRAIN_HOT_MS = 60_000;
const MAX_FORGOTTEN_REQUESTS = 512;
const MAX_CANCELLED_ENTRIES = 512;

export const PROVIDER_SHARE_WATCH_NOTES = {
  dormant: 'B14b M3 休眠核心：不自建定时器、不写磁盘、不注册 Host 通道，仅在既有属主刷新生命周期驱动下把远端管理关注读结果送入同一份 ShareEvents 实例。',
  binding: '每次远端读取前同时钉住属主戳、运行时代次、hold 代次、设备关注版本、ShareEvents 的 watchedObserver 与对端授权；读取返回后全部复核通过才交付，任意一项变化或失权即丢弃迟到结果，绝不把旧结果推给新账号或跨设备借用快照。',
  coalescing: '同一 hostDeviceId 下多个 providerId / linkId 合并为单次远端读取，在途读取复用同一 promise，避免重复轮询；不同设备互不阻塞、失败互不影响。',
  lifecycle: '注册关注与存在待消退关注请求时通过 markActive 复用既有刷新周期；过期且无待消退请求、或显式取消关注后立即停止读取该设备，已有待消退请求在远端快照消失或 forget 后清空。',
} as const;

type Unsubscribe = () => void;

export type ShareWatchReader = () => Promise<readonly ProviderShareWatchedSnapshot[]>;

export interface ShareWatchRegistration extends ProviderShareApprovalWatch {
  readShares: ShareWatchReader;
}

export interface ShareWatchTarget {
  hostDeviceId: string;
  providerId?: string;
  linkId?: string;
}

export interface ShareWatchEventsPort {
  watchedObserver(): (hostDeviceId: string, shares: readonly ProviderShareWatchedSnapshot[]) => void;
  forgetWatched(requestId: string): void;
  watchedRequests(): ProviderShareWatchedRequest[];
}

export type ShareWatchPeerReaderPorts =
  | {
      readWatchedShares?: undefined;
      capturePeerAccess?: (hostDeviceId: string) => (() => void) | null;
    }
  | {
      readWatchedShares: (hostDeviceId: string) => Promise<readonly ProviderShareWatchedSnapshot[]>;
      capturePeerAccess: (hostDeviceId: string) => (() => void) | null;
    };

export interface ShareWatchBaseSources {
  events: ShareWatchEventsPort;
  generation(): string | null;
  ownerStamp(): DataOwnerPushStamp | null;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  online(): boolean;
  windows?(): ProviderShareApprovalWindows | null;
  markActive?(durationMs: number): void;
  onRefresh?(listener: () => void): Unsubscribe;
  onScopeChanged?(listener: () => void): Unsubscribe;
  now?(): number;
  warn?(message: string, details?: Record<string, unknown>): void;
}

export type ShareWatchSources = ShareWatchBaseSources & ShareWatchPeerReaderPorts;

interface WatchEntry {
  hostDeviceId: string;
  providerId: string;
  linkId?: string;
  until: number;
}

interface HostReader {
  generation: string;
  readShares: ShareWatchReader;
  requiresPeerAccess: boolean;
}

interface InFlightRead {
  epoch: number;
  hostVersion: number;
  promise: Promise<void>;
}

interface CancelledLine {
  target: ShareWatchTarget;
  cancelledThrough: number;
}

const ownerKey = (stamp: DataOwnerPushStamp | null): string | null =>
  stamp?.dataOwnerId ? JSON.stringify([stamp.dataOwnerId, stamp.ownerGeneration]) : null;

const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256;

const watchKey = (hostDeviceId: string, providerId: string, linkId?: string): string =>
  JSON.stringify([hostDeviceId, providerId, linkId ?? null]);

const targetKey = (target: ShareWatchTarget): string =>
  JSON.stringify([target.hostDeviceId, target.providerId ?? null, target.linkId ?? null]);

function normalizeSnapshots(raw: unknown): ProviderShareWatchedSnapshot[] | null {
  if (!Array.isArray(raw)) return null;
  const snapshots: ProviderShareWatchedSnapshot[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const candidate = item as Partial<ProviderShareWatchedSnapshot>;
    if (
      typeof candidate.shareId !== 'string'
      || typeof candidate.providerId !== 'string'
      || typeof candidate.providerLabel !== 'string'
      || !Array.isArray(candidate.requests)
    ) {
      return null;
    }
    for (const req of candidate.requests) {
      if (!req || typeof req !== 'object' || typeof (req as { requestId?: unknown }).requestId !== 'string') {
        return null;
      }
    }
    snapshots.push({
      shareId: candidate.shareId,
      providerId: candidate.providerId,
      providerLabel: candidate.providerLabel,
      requests: structuredClone(candidate.requests),
    });
  }
  return snapshots;
}

export function createProviderShareWatch(sources: ShareWatchSources) {
  const now = sources.now ?? Date.now;
  let stopped = true;
  let epoch = 0;
  let activeOwner: string | null = null;
  let activeGeneration: string | null = null;
  let activeHoldGen = 0;
  let activeHeld = false;
  let activeOnline = false;
  let hydratedGeneration: string | null = null;
  let missingPeerAuthWarned = false;
  const watches = new Map<string, WatchEntry>();
  const hostReaders = new Map<string, HostReader>();
  const hostVersions = new Map<string, number>();
  const cancelledUntil = new Map<string, number>();
  const cancelledLines = new Map<string, CancelledLine>();
  const forgottenRequests = new Set<string>();
  const inFlight = new Map<string, InFlightRead>();
  const detach: Unsubscribe[] = [];

  const warn = (message: string, details?: Record<string, unknown>) => {
    try {
      if (sources.warn) sources.warn(message, details);
      else log.warn(message, details);
    } catch {}
  };

  const safeWindows = (): ProviderShareApprovalWindows | null => {
    try {
      const saved = sources.windows?.() ?? null;
      return saved && typeof saved === 'object' && Array.isArray(saved.watches) ? saved : null;
    } catch {
      return null;
    }
  };

  const safeWatchedRequests = (): ProviderShareWatchedRequest[] => {
    try {
      return sources.events.watchedRequests();
    } catch {
      return [];
    }
  };

  const safeMarkActive = (durationMs: number): void => {
    if (durationMs <= 0) return;
    try {
      sources.markActive?.(Math.min(PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS, durationMs));
    } catch {}
  };

  const hostVersion = (hostDeviceId: string): number => hostVersions.get(hostDeviceId) ?? 0;

  const bumpHostVersion = (hostDeviceId: string): void => {
    hostVersions.set(hostDeviceId, hostVersion(hostDeviceId) + 1);
    inFlight.delete(hostDeviceId);
  };

  function rememberForgotten(requestId: string): void {
    if (forgottenRequests.has(requestId)) {
      forgottenRequests.delete(requestId);
    } else if (forgottenRequests.size >= MAX_FORGOTTEN_REQUESTS) {
      const oldest = forgottenRequests.values().next().value;
      if (oldest !== undefined) forgottenRequests.delete(oldest);
    }
    forgottenRequests.add(requestId);
  }

  function pruneCancelled(nowMs: number): void {
    for (const [key, until] of cancelledUntil) {
      if (until <= nowMs) cancelledUntil.delete(key);
    }
    for (const [key, line] of cancelledLines) {
      if (line.cancelledThrough <= nowMs) cancelledLines.delete(key);
    }
  }

  function recordCancelledUntil(key: string, until: number, nowMs: number): void {
    if (until <= nowMs) return;
    const next = Math.max(cancelledUntil.get(key) ?? 0, until);
    if (cancelledUntil.has(key)) {
      cancelledUntil.delete(key);
    } else if (cancelledUntil.size >= MAX_CANCELLED_ENTRIES) {
      pruneCancelled(nowMs);
      if (cancelledUntil.size >= MAX_CANCELLED_ENTRIES) {
        const oldest = cancelledUntil.keys().next().value;
        if (oldest !== undefined) cancelledUntil.delete(oldest);
      }
    }
    cancelledUntil.set(key, next);
  }

  function recordCancelledLine(target: ShareWatchTarget, cancelledThrough: number, nowMs: number): void {
    if (cancelledThrough <= nowMs) return;
    const normalized: ShareWatchTarget = {
      hostDeviceId: target.hostDeviceId,
      ...(target.providerId !== undefined ? { providerId: target.providerId } : {}),
      ...(target.linkId !== undefined ? { linkId: target.linkId } : {}),
    };
    const key = targetKey(normalized);
    const existing = cancelledLines.get(key);
    const nextThrough = Math.max(existing?.cancelledThrough ?? 0, cancelledThrough);
    if (existing) {
      cancelledLines.delete(key);
    } else if (cancelledLines.size >= MAX_CANCELLED_ENTRIES) {
      pruneCancelled(nowMs);
      if (cancelledLines.size >= MAX_CANCELLED_ENTRIES) {
        const oldest = cancelledLines.keys().next().value;
        if (oldest !== undefined) cancelledLines.delete(oldest);
      }
    }
    cancelledLines.set(key, { target: normalized, cancelledThrough: nextThrough });
  }

  function isCancelledWatch(
    item: { hostDeviceId: string; providerId: string; linkId?: string; until: number },
    key: string,
    nowMs: number,
  ): boolean {
    const until = cancelledUntil.get(key);
    if (until !== undefined) {
      if (until <= nowMs) cancelledUntil.delete(key);
      else if (until >= item.until) return true;
    }
    for (const [lineKey, line] of cancelledLines) {
      if (line.cancelledThrough <= nowMs) {
        cancelledLines.delete(lineKey);
        continue;
      }
      if (matchesTarget(item, line.target) && item.until <= line.cancelledThrough) {
        return true;
      }
    }
    return false;
  }

  function clearAll(): void {
    watches.clear();
    hostReaders.clear();
    hostVersions.clear();
    cancelledUntil.clear();
    cancelledLines.clear();
    forgottenRequests.clear();
    inFlight.clear();
    hydratedGeneration = null;
  }

  const matchesTarget = (entry: { hostDeviceId: string; providerId: string; linkId?: string }, target: ShareWatchTarget): boolean =>
    entry.hostDeviceId === target.hostDeviceId
    && (target.providerId === undefined || entry.providerId === target.providerId)
    && (target.linkId === undefined || entry.linkId === target.linkId);

  function authorizedFallbackReader(): ((hostDeviceId: string) => Promise<readonly ProviderShareWatchedSnapshot[]>) | null {
    if (typeof sources.readWatchedShares !== 'function') return null;
    if (typeof sources.capturePeerAccess === 'function') return sources.readWatchedShares;
    if (!missingPeerAuthWarned) {
      missingPeerAuthWarned = true;
      warn('provider share watched fallback disabled without peer access check');
    }
    return null;
  }

  function hydratePersisted(generation: string): boolean {
    const readWatched = authorizedFallbackReader();
    if (!readWatched) return true;
    for (const [hostDeviceId, reader] of hostReaders) {
      if (reader.generation !== generation) {
        hostReaders.set(hostDeviceId, {
          generation,
          readShares: () => readWatched(hostDeviceId),
          requiresPeerAccess: true,
        });
      }
    }
    if (!sources.windows) return true;
    const saved = safeWindows();
    if (!saved) return false;
    const nowMs = now();
    let maxRemaining = 0;
    for (const item of saved.watches) {
      if (!validId(item.hostDeviceId) || !validId(item.providerId)) continue;
      if (item.linkId !== undefined && !VALID_LINK_ID.test(item.linkId)) continue;
      if (!Number.isFinite(item.until) || item.until <= nowMs) continue;
      const key = watchKey(item.hostDeviceId, item.providerId, item.linkId);
      if (isCancelledWatch(item, key, nowMs)) continue;
      const existing = watches.get(key);
      const until = Math.max(existing?.until ?? 0, item.until);
      watches.set(key, {
        hostDeviceId: item.hostDeviceId,
        providerId: item.providerId,
        ...(item.linkId ? { linkId: item.linkId } : {}),
        until,
      });
      if (!hostReaders.has(item.hostDeviceId)) {
        hostReaders.set(item.hostDeviceId, {
          generation,
          readShares: () => readWatched(item.hostDeviceId),
          requiresPeerAccess: true,
        });
      }
      maxRemaining = Math.max(maxRemaining, until - nowMs);
    }
    if (maxRemaining > 0) safeMarkActive(maxRemaining);
    return true;
  }

  function syncScope(): boolean {
    if (stopped) return false;
    const nextOwner = ownerKey(sources.ownerStamp());
    const nextGen = sources.generation();
    const held = sources.isProfileHeld();
    const nextHoldGen = sources.holdGeneration();
    const nextOnline = sources.online();

    if (nextOwner !== activeOwner) {
      epoch++;
      clearAll();
      activeOwner = nextOwner;
      activeGeneration = nextGen;
      activeHoldGen = nextHoldGen;
      activeHeld = held;
      activeOnline = nextOnline;
    } else if (
      nextGen !== activeGeneration
      || nextHoldGen !== activeHoldGen
      || held !== activeHeld
      || nextOnline !== activeOnline
    ) {
      epoch++;
      inFlight.clear();
      hydratedGeneration = null;
      activeGeneration = nextGen;
      activeHoldGen = nextHoldGen;
      activeHeld = held;
      activeOnline = nextOnline;
    }

    if (!activeOwner || !activeGeneration || held || !activeOnline) return false;
    if (hydratedGeneration !== activeGeneration) {
      if (hydratePersisted(activeGeneration)) {
        hydratedGeneration = activeGeneration;
      }
    }
    return true;
  }

  function pruneExpired(nowMs: number): { activeHosts: Set<string>; pendingHosts: Set<string>; maxRemaining: number } {
    pruneCancelled(nowMs);
    const activeHosts = new Set<string>();
    let maxRemaining = 0;
    for (const [key, entry] of watches) {
      if (entry.until > nowMs) {
        activeHosts.add(entry.hostDeviceId);
        maxRemaining = Math.max(maxRemaining, entry.until - nowMs);
      } else {
        watches.delete(key);
      }
    }
    const pendingHosts = new Set(safeWatchedRequests().map(item => item.hostDeviceId));
    for (const hostDeviceId of [...hostReaders.keys()]) {
      if (!activeHosts.has(hostDeviceId) && !pendingHosts.has(hostDeviceId)) {
        hostReaders.delete(hostDeviceId);
      }
    }
    return { activeHosts, pendingHosts, maxRemaining };
  }

  function hasActiveOrPending(hostDeviceId: string): boolean {
    const nowMs = now();
    for (const entry of watches.values()) {
      if (entry.hostDeviceId === hostDeviceId && entry.until > nowMs) return true;
    }
    return safeWatchedRequests().some(item => item.hostDeviceId === hostDeviceId);
  }

  function readerFor(hostDeviceId: string, generation: string): HostReader | null {
    const registered = hostReaders.get(hostDeviceId);
    if (registered && registered.generation === generation) return registered;
    const fallback = authorizedFallbackReader();
    if (!fallback) return null;
    return {
      generation,
      readShares: () => fallback(hostDeviceId),
      requiresPeerAccess: true,
    };
  }

  function register(watch: ShareWatchRegistration): boolean {
    if (!syncScope()) return false;
    if (!validId(watch?.hostDeviceId) || !validId(watch.providerId)) return false;
    if (watch.linkId !== undefined && !VALID_LINK_ID.test(watch.linkId)) return false;
    if (typeof watch.until !== 'number' || !Number.isFinite(watch.until)) return false;
    if (typeof watch.readShares !== 'function') return false;
    const nowMs = now();
    if (watch.until <= nowMs) return false;
    const key = watchKey(watch.hostDeviceId, watch.providerId, watch.linkId);
    const existing = watches.get(key);
    const until = Math.max(existing?.until ?? 0, watch.until);
    cancelledUntil.delete(key);
    watches.set(key, {
      hostDeviceId: watch.hostDeviceId,
      providerId: watch.providerId,
      ...(watch.linkId ? { linkId: watch.linkId } : {}),
      until,
    });
    hostReaders.set(watch.hostDeviceId, {
      generation: activeGeneration!,
      readShares: watch.readShares,
      requiresPeerAccess: false,
    });
    safeMarkActive(until - nowMs);
    return true;
  }

  function filterAllowedSnapshots(
    hostDeviceId: string,
    snapshots: ProviderShareWatchedSnapshot[],
    nowMs: number,
  ): ProviderShareWatchedSnapshot[] {
    const trackedIds = new Set(
      safeWatchedRequests()
        .filter(item => item.hostDeviceId === hostDeviceId)
        .map(item => item.request.requestId),
    );
    return snapshots.map(snapshot => ({
      ...snapshot,
      requests: snapshot.requests.filter(req => {
        if (forgottenRequests.has(req.requestId)) return false;
        if (trackedIds.has(req.requestId)) return true;
        for (const entry of watches.values()) {
          if (
            entry.hostDeviceId === hostDeviceId
            && entry.providerId === snapshot.providerId
            && entry.linkId === req.linkId
            && entry.until > nowMs
          ) {
            return true;
          }
        }
        return false;
      }),
    }));
  }

  function forget(requestId: string): void {
    if (stopped || !validId(requestId)) return;
    const prevOwner = activeOwner;
    syncScope();
    if (!activeOwner || (prevOwner !== null && activeOwner !== prevOwner)) return;
    rememberForgotten(requestId);
    try {
      sources.events.forgetWatched(requestId);
    } catch {}
    pruneExpired(now());
  }

  function unwatch(target: ShareWatchTarget): void {
    if (stopped || !validId(target?.hostDeviceId)) return;
    const prevOwner = activeOwner;
    syncScope();
    if (!activeOwner || (prevOwner !== null && activeOwner !== prevOwner)) return;
    const nowMs = now();
    for (const [key, entry] of watches) {
      if (matchesTarget(entry, target)) {
        recordCancelledUntil(key, entry.until, nowMs);
        watches.delete(key);
      }
    }
    const saved = safeWindows();
    if (saved) {
      for (const item of saved.watches) {
        if (!validId(item.hostDeviceId) || !validId(item.providerId) || !Number.isFinite(item.until)) continue;
        if (matchesTarget(item, target)) {
          const key = watchKey(item.hostDeviceId, item.providerId, item.linkId);
          recordCancelledUntil(key, item.until, nowMs);
        }
      }
    } else if (typeof sources.windows === 'function') {
      recordCancelledLine(target, nowMs + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS, nowMs);
    }
    bumpHostVersion(target.hostDeviceId);
    for (const item of safeWatchedRequests()) {
      if (
        item.hostDeviceId === target.hostDeviceId
        && (target.providerId === undefined || item.share.providerId === target.providerId)
        && (target.linkId === undefined || item.request.linkId === target.linkId)
      ) {
        try {
          sources.events.forgetWatched(item.request.requestId);
        } catch {}
      }
    }
    pruneExpired(nowMs);
  }

  function refresh(reason = 'refresh'): Promise<void> {
    if (!syncScope()) return Promise.resolve();
    const nowMs = now();
    const { activeHosts, pendingHosts, maxRemaining } = pruneExpired(nowMs);
    const targets = new Set<string>([...activeHosts, ...pendingHosts]);
    if (targets.size === 0) return Promise.resolve();

    if (maxRemaining > 0) safeMarkActive(maxRemaining);
    else if (pendingHosts.size > 0) safeMarkActive(PENDING_DRAIN_HOT_MS);

    const readEpoch = epoch;
    const readOwner = activeOwner!;
    const readGen = activeGeneration!;
    const readHold = activeHoldGen;
    const tasks: Promise<void>[] = [];

    for (const hostDeviceId of targets) {
      const currentHostVer = hostVersion(hostDeviceId);
      const running = inFlight.get(hostDeviceId);
      if (running && running.epoch === readEpoch && running.hostVersion === currentHostVer) {
        tasks.push(running.promise);
        continue;
      }
      const reader = readerFor(hostDeviceId, readGen);
      if (!reader) continue;

      let assertPeer: (() => void) | null = null;
      if (typeof sources.capturePeerAccess === 'function') {
        try {
          assertPeer = sources.capturePeerAccess(hostDeviceId);
        } catch {
          warn('provider share watched snapshot peer access denied', { reason, hostDeviceId });
          continue;
        }
        if (!assertPeer) {
          warn('provider share watched snapshot peer access unavailable', { reason, hostDeviceId });
          continue;
        }
        try {
          assertPeer();
        } catch {
          warn('provider share watched snapshot peer access expired', { reason, hostDeviceId });
          continue;
        }
      } else if (reader.requiresPeerAccess) {
        continue;
      }

      const observe = sources.events.watchedObserver();
      const stillCurrent = () =>
        !stopped
        && epoch === readEpoch
        && hostVersion(hostDeviceId) === currentHostVer
        && ownerKey(sources.ownerStamp()) === readOwner
        && sources.generation() === readGen
        && !sources.isProfileHeld()
        && sources.holdGeneration() === readHold
        && sources.online()
        && hasActiveOrPending(hostDeviceId);

      let work: Promise<void> | undefined;
      let settled = false;
      work = (async () => {
        try {
          if (!stillCurrent()) return;
          assertPeer?.();
          const raw = await reader.readShares();
          if (!stillCurrent()) return;
          assertPeer?.();
          const snapshots = normalizeSnapshots(raw);
          if (!snapshots) {
            warn('provider share watched snapshot invalid', { reason, hostDeviceId });
            return;
          }
          const filtered = filterAllowedSnapshots(hostDeviceId, snapshots, now());
          observe(hostDeviceId, filtered);
          pruneExpired(now());
        } catch {
          if (!stopped && epoch === readEpoch && ownerKey(sources.ownerStamp()) === readOwner) {
            warn('provider share watched snapshot refresh failed', { reason, hostDeviceId });
          }
        } finally {
          settled = true;
          if (work && inFlight.get(hostDeviceId)?.promise === work) {
            inFlight.delete(hostDeviceId);
          }
        }
      })();

      if (!settled) {
        inFlight.set(hostDeviceId, { epoch: readEpoch, hostVersion: currentHostVer, promise: work });
      }
      tasks.push(work);
    }

    return Promise.all(tasks).then(() => undefined);
  }

  function resetStoppedState(): void {
    stopped = true;
    epoch++;
    for (const off of detach.splice(0)) {
      try { off(); } catch {}
    }
    clearAll();
    activeOwner = null;
    activeGeneration = null;
    activeHoldGen = 0;
    activeHeld = false;
    activeOnline = false;
  }

  function start(): void {
    if (!stopped) return;
    stopped = false;
    try {
      syncScope();
      if (sources.onScopeChanged) {
        detach.push(sources.onScopeChanged(() => { syncScope(); }));
      }
      if (sources.onRefresh) {
        detach.push(sources.onRefresh(() => { void refresh('lifecycle'); }));
      }
    } catch (error) {
      resetStoppedState();
      throw error;
    }
  }

  function stop(): void {
    if (stopped) return;
    resetStoppedState();
  }

  return {
    start,
    stop,
    register,
    forget,
    unwatch,
    refresh,
    sync: syncScope,
    activeHosts(): string[] {
      if (stopped) return [];
      const { activeHosts, pendingHosts } = pruneExpired(now());
      return [...new Set([...activeHosts, ...pendingHosts])].sort();
    },
    watchingCount(): number {
      if (stopped) return 0;
      pruneExpired(now());
      return watches.size;
    },
  };
}

export type ProviderShareWatch = ReturnType<typeof createProviderShareWatch>;
