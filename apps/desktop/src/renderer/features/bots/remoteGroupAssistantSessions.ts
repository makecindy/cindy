import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  parseRemoteResourceChangedPayload,
  type RemoteCollectionListRequest,
} from '@cindy/device-link';
import {
  BOT_GROUP_ASSISTANT_SESSION_LINK_REL,
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_EXECUTION_PRIMITIVE,
  BOT_GROUP_READ_ONLY_PRIMITIVE,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
} from '@cindy/maker-shared/botGroupChat';
import { useAuth } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { startDeviceLinkFirstConnectionWatch } from '@/features/device-link/deviceLinkFirstConnection';
import {
  __resetRemoteResourceCollectionCooldownForTests,
  getRemoteResourcePeerEpoch,
  invalidateRemoteResourcePeer,
  normalizeRemotePeerAppVersion,
  noteRemoteResourcePeerVersion,
  remoteResourceCollectionCooldown,
  subscribeRemoteResourcePeerEvents,
} from '@/features/device-link/remoteResourceCollectionCooldown';
import { createRemoteResourceReadRetry } from '@/features/device-link/remoteResourceReadRetry';

const EMPTY_MAP: ReadonlyMap<string, ReadonlySet<string>> = new Map();

let owner: string | null = null;
const byDevice = new Map<string, ReadonlyMap<string, readonly string[]>>();
let mergedSnapshot: ReadonlyMap<string, ReadonlySet<string>> = EMPTY_MAP;
const listeners = new Set<() => void>();

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseQualifiedRemoteSessionRef(
  rawId: string,
  defaultDeviceId: string,
): { deviceId: string; sessionId: string } {
  const sep = rawId.indexOf('::');
  if (sep > 0 && sep + 2 < rawId.length) {
    return { deviceId: rawId.slice(0, sep), sessionId: rawId.slice(sep + 2) };
  }
  return { deviceId: defaultDeviceId, sessionId: rawId };
}

export function parseRemoteGroupAssistantSessionLinks(
  value: unknown,
  deviceId: string,
  selfDeviceId: string | null = null,
): Map<string, string[]> {
  const response = record(value);
  if (response.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID || !Array.isArray(response.items)) {
    throw new Error('Invalid bot group collection');
  }
  const result = new Map<string, string[]>();
  for (const rawItem of response.items) {
    const item = record(rawItem);
    const ref = record(item.ref);
    if (
      ref.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID
      || ref.kind !== BOT_GROUP_REMOTE_RESOURCE_KIND
      || typeof ref.id !== 'string'
      || !ref.id
    ) {
      continue;
    }
    if (!Array.isArray(item.links)) continue;
    const keys = new Set<string>();
    for (const rawLink of item.links) {
      const link = record(rawLink);
      const target = record(link.target);
      if (
        link.rel !== BOT_GROUP_ASSISTANT_SESSION_LINK_REL
        || target.kind !== 'session'
        || typeof target.sessionId !== 'string'
        || target.sessionId.length === 0
      ) {
        continue;
      }
      const parsed = parseQualifiedRemoteSessionRef(target.sessionId, deviceId);
      const normalizedDeviceId = selfDeviceId && parsed.deviceId === selfDeviceId ? '' : parsed.deviceId;
      keys.add(`${normalizedDeviceId}:${parsed.sessionId}`);
    }
    if (keys.size > 0) {
      result.set(ref.id, [...keys].sort());
    }
  }
  return result;
}

function sameMergedMap(
  prev: ReadonlyMap<string, ReadonlySet<string>>,
  next: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (prev.size !== next.size) return false;
  for (const [groupId, nextKeys] of next) {
    const prevKeys = prev.get(groupId);
    if (!prevKeys || prevKeys.size !== nextKeys.size) return false;
    for (const key of nextKeys) {
      if (!prevKeys.has(key)) return false;
    }
  }
  return true;
}

function rebuildSnapshot(): void {
  const next = new Map<string, Set<string>>();
  for (const perGroup of byDevice.values()) {
    for (const [groupId, keys] of perGroup) {
      let bucket = next.get(groupId);
      if (!bucket) {
        bucket = new Set<string>();
        next.set(groupId, bucket);
      }
      for (const key of keys) bucket.add(key);
    }
  }
  const finalized: ReadonlyMap<string, ReadonlySet<string>> = next.size === 0 ? EMPTY_MAP : next;
  if (sameMergedMap(mergedSnapshot, finalized)) return;
  mergedSnapshot = finalized;
  listeners.forEach((fn) => fn());
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export function useRemoteGroupAssistantSessionKeys(): ReadonlyMap<string, ReadonlySet<string>> {
  const currentOwner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    () => getDataOwnerGeneration().dataOwnerId,
  );
  const snapshot = useSyncExternalStore(subscribe, () => mergedSnapshot);
  return currentOwner !== null && owner === currentOwner ? snapshot : EMPTY_MAP;
}

interface GroupSyncHostEntry {
  online: boolean;
  appVersion: string;
}

interface GroupSyncController {
  reconcile(
    nextDevices: readonly DeviceLinkDeviceView[] | null,
    nextRevoked: ReadonlySet<string>,
  ): void;
}

export function useRemoteGroupAssistantSessionSync(): void {
  const { dataOwnerId, isAuthenticated } = useAuth();
  const devices = useDeviceLinkDeviceList();
  const dataOwner = getDataOwnerGeneration();
  const nextOwner = isAuthenticated ? (dataOwnerId ?? null) : null;
  const controllerRef = useRef<GroupSyncController | null>(null);
  useEffect(startDeviceLinkFirstConnectionWatch, []);
  const revoked = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  useEffect(() => {
    if (owner !== nextOwner) {
      owner = nextOwner;
      byDevice.clear();
      rebuildSnapshot();
    }
    if (!nextOwner) {
      controllerRef.current = null;
      return;
    }
    const deviceLink = window.electronAPI?.deviceLink;
    if (!deviceLink) {
      controllerRef.current = null;
      return;
    }
    let disposed = false;
    let relayAvailable: boolean | undefined;
    let statusRevision = 0;
    let selfDeviceId: string | null = null;
    const ownerScope = JSON.stringify([dataOwner.dataOwnerId, dataOwner.generation]);
    const eligibleHosts = new Map<string, GroupSyncHostEntry>();
    const generations = new Map<string, number>();
    const refreshes = new Map<string, ReturnType<typeof createCoalescedRefresh<void>>>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const cooldownWakeTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; until: number }>();
    const refreshedAtPeerEpoch = new Map<string, number>();
    let previousRevoked: ReadonlySet<string> = new Set();
    const current = () => !disposed && owner === nextOwner && isDataOwnerGenerationCurrent(dataOwner);
    const isRevoked = (deviceId: string) => revokedDevicesStore.getSnapshot().has(deviceId);
    const readRetry = createRemoteResourceReadRetry(deviceLink, (deviceId) => {
      if (!timers.has(deviceId)) void refresh(deviceId);
    });

    const clearCooldownWake = (deviceId: string) => {
      const wake = cooldownWakeTimers.get(deviceId);
      if (wake !== undefined) {
        clearTimeout(wake.timer);
        cooldownWakeTimers.delete(deviceId);
      }
    };

    const clearAllCooldownWakes = () => {
      for (const wake of cooldownWakeTimers.values()) clearTimeout(wake.timer);
      cooldownWakeTimers.clear();
    };

    const scheduleCooldownWake = (deviceId: string, remainingMs: number, now: number) => {
      const targetUntil = now + remainingMs;
      const existing = cooldownWakeTimers.get(deviceId);
      if (existing && existing.until === targetUntil) return;
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        cooldownWakeTimers.delete(deviceId);
        if (!current() || !relayAvailable || !eligibleHosts.get(deviceId)?.online || isRevoked(deviceId)) return;
        if (timers.has(deviceId)) return;
        void refresh(deviceId);
      }, Math.max(1, Math.ceil(remainingMs)));
      cooldownWakeTimers.set(deviceId, { timer, until: targetUntil });
    };

    const cancelHost = (deviceId: string) => {
      const pending = timers.get(deviceId);
      if (pending !== undefined) {
        clearTimeout(pending);
        timers.delete(deviceId);
      }
      clearCooldownWake(deviceId);
      readRetry.clear(deviceId);
      refreshes.delete(deviceId);
      refreshedAtPeerEpoch.delete(deviceId);
      generations.set(deviceId, (generations.get(deviceId) ?? 0) + 1);
    };

    const cancelAllHosts = () => {
      timers.forEach(clearTimeout);
      timers.clear();
      clearAllCooldownWakes();
      readRetry.clearAll();
      refreshes.clear();
      refreshedAtPeerEpoch.clear();
      for (const id of eligibleHosts.keys()) generations.set(id, (generations.get(id) ?? 0) + 1);
    };

    function refresh(deviceId: string) {
      const host = eligibleHosts.get(deviceId);
      if (!host?.online || !relayAvailable || !current() || isRevoked(deviceId)) return;
      if (readRetry.blocked(deviceId)) return;
      const prePeerEpoch = getRemoteResourcePeerEpoch(deviceId);
      const preNow = Date.now();
      const preRemainingMs = remoteResourceCollectionCooldown.remainingMs(
        {
          ownerScope,
          deviceId,
          collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
          epoch: prePeerEpoch,
        },
        preNow,
      );
      if (preRemainingMs > 0) {
        scheduleCooldownWake(deviceId, preRemainingMs, preNow);
        return;
      }
      clearCooldownWake(deviceId);
      refreshedAtPeerEpoch.set(deviceId, prePeerEpoch);
      const existing = refreshes.get(deviceId);
      const schedule = typeof existing === 'function' ? existing : createCoalescedRefresh<void>();
      refreshes.set(deviceId, schedule);
      const epoch = (generations.get(deviceId) ?? 0) + 1;
      generations.set(deviceId, epoch);
      return schedule(async () => {
        if (
          !relayAvailable
          || !current()
          || refreshes.get(deviceId) !== schedule
          || !eligibleHosts.get(deviceId)?.online
          || isRevoked(deviceId)
          || readRetry.blocked(deviceId)
        ) {
          return;
        }
        const callEpoch = getRemoteResourcePeerEpoch(deviceId);
        const cooldownScope = {
          ownerScope,
          deviceId,
          collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
          epoch: callEpoch,
        };
        const callNow = Date.now();
        const remainingMs = remoteResourceCollectionCooldown.remainingMs(cooldownScope, callNow);
        if (remainingMs > 0) {
          scheduleCooldownWake(deviceId, remainingMs, callNow);
          return;
        }
        clearCooldownWake(deviceId);
        refreshedAtPeerEpoch.set(deviceId, callEpoch);
        const cooldownSince = remoteResourceCollectionCooldown.begin();
        const attempt = readRetry.begin(deviceId);
        try {
          const request: RemoteCollectionListRequest = {
            client: {
              protocolVersion: 1,
              primitives: [
                'status',
                'session-link',
                BOT_GROUP_CHAT_PRIMITIVE,
                BOT_GROUP_READ_ONLY_PRIMITIVE,
                BOT_GROUP_EXECUTION_PRIMITIVE,
              ],
            },
            collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
            limit: 200,
          };
          const result = await deviceLink.invoke(deviceId, REMOTE_RESOURCE_LIST_CHANNEL, [request]);
          readRetry.succeeded(deviceId, attempt);
          if (
            !current()
            || generations.get(deviceId) !== epoch
            || isRevoked(deviceId)
            || getRemoteResourcePeerEpoch(deviceId) !== callEpoch
          ) {
            return;
          }
          const parsed = parseRemoteGroupAssistantSessionLinks(result, deviceId, selfDeviceId);
          remoteResourceCollectionCooldown.clearScope(cooldownScope);
          if (parsed.size > 0) byDevice.set(deviceId, parsed);
          else byDevice.delete(deviceId);
          rebuildSnapshot();
        } catch (error) {
          readRetry.failed(deviceId, attempt, error);
          if (
            current()
            && generations.get(deviceId) === epoch
            && !isRevoked(deviceId)
            && getRemoteResourcePeerEpoch(deviceId) === callEpoch
          ) {
            remoteResourceCollectionCooldown.recordMiss(cooldownScope, error, Date.now(), cooldownSince);
          }
        }
      });
    }

    const recover = (deviceId: string) => {
      readRetry.clear(deviceId);
      void refresh(deviceId);
    };

    const refreshAfterLinkEvent = (deviceId: string) => {
      if (readRetry.acceptLinkEvent(deviceId)) void refresh(deviceId);
    };

    const reconcile = (
      nextDevices: readonly DeviceLinkDeviceView[] | null,
      nextRevoked: ReadonlySet<string>,
    ) => {
      if (!current()) return;
      if (!nextDevices) {
        cancelAllHosts();
        eligibleHosts.clear();
        for (const deviceId of nextRevoked) {
          if (!previousRevoked.has(deviceId)) invalidateRemoteResourcePeer(deviceId);
        }
        let pruned = false;
        for (const knownDeviceId of [...byDevice.keys()]) {
          if (nextRevoked.has(knownDeviceId)) {
            byDevice.delete(knownDeviceId);
            pruned = true;
          }
        }
        if (pruned) rebuildSnapshot();
        previousRevoked = nextRevoked;
        return;
      }
      selfDeviceId = nextDevices.find((device) => device.isSelf)?.deviceId ?? null;
      const nextDevicesById = new Map<string, DeviceLinkDeviceView>();
      const nextEligible = new Map<string, DeviceLinkDeviceView>();
      for (const device of nextDevices) {
        nextDevicesById.set(device.deviceId, device);
        if (!device.isSelf && device.controlEnabled && device.remoteControlEnabled && !nextRevoked.has(device.deviceId)) {
          nextEligible.set(device.deviceId, device);
        }
      }

      const newlyRevoked = new Set<string>();
      for (const deviceId of nextRevoked) {
        if (!previousRevoked.has(deviceId)) {
          newlyRevoked.add(deviceId);
          invalidateRemoteResourcePeer(deviceId);
        }
      }

      for (const deviceId of [...eligibleHosts.keys()]) {
        if (!nextEligible.has(deviceId)) {
          cancelHost(deviceId);
          const nextDevice = nextDevicesById.get(deviceId);
          const isTransientOffline =
            !!nextDevice
            && !nextDevice.isSelf
            && nextDevice.controlEnabled
            && !nextRevoked.has(deviceId)
            && !nextDevice.online;
          if (!isTransientOffline && !newlyRevoked.has(deviceId)) {
            invalidateRemoteResourcePeer(deviceId);
          }
          eligibleHosts.delete(deviceId);
        }
      }

      const toRefresh: string[] = [];
      for (const [deviceId, device] of nextEligible) {
        const rawAppVersion = normalizeRemotePeerAppVersion(device.appVersion);
        const prev = eligibleHosts.get(deviceId);
        const appVersion = rawAppVersion || prev?.appVersion || '';
        eligibleHosts.set(deviceId, { online: device.online, appVersion });
        if (!device.online) {
          if (prev?.online) cancelHost(deviceId);
          continue;
        }
        const unrevoked = previousRevoked.has(deviceId) && !nextRevoked.has(deviceId);
        if (!prev) {
          if (unrevoked) invalidateRemoteResourcePeer(deviceId);
          noteRemoteResourcePeerVersion(deviceId, rawAppVersion);
          toRefresh.push(deviceId);
          continue;
        }
        if (!prev.online) {
          noteRemoteResourcePeerVersion(deviceId, rawAppVersion);
          toRefresh.push(deviceId);
          continue;
        }
        if (rawAppVersion && prev.appVersion !== rawAppVersion) {
          noteRemoteResourcePeerVersion(deviceId, rawAppVersion);
          if (refreshedAtPeerEpoch.get(deviceId) !== getRemoteResourcePeerEpoch(deviceId)) {
            toRefresh.push(deviceId);
          }
        }
      }

      let pruned = false;
      for (const knownDeviceId of [...byDevice.keys()]) {
        if (!nextEligible.has(knownDeviceId)) {
          byDevice.delete(knownDeviceId);
          pruned = true;
        }
      }
      if (pruned) rebuildSnapshot();
      previousRevoked = nextRevoked;

      if (relayAvailable) {
        for (const deviceId of toRefresh) recover(deviceId);
      }
    };

    controllerRef.current = { reconcile };

    const offPush = deviceLink.onRemotePush((push, stamp) => {
      if (
        !current()
        || push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL
        || !eligibleHosts.has(push.deviceId)
        || isRevoked(push.deviceId)
        || !isDeviceLinkRemotePushCurrent(push, stamp)
      ) {
        return;
      }
      const changed = parseRemoteResourceChangedPayload(push.payload);
      if (changed && changed.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID) return;
      if (changed?.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID) {
        clearCooldownWake(push.deviceId);
        remoteResourceCollectionCooldown.clearScope({
          ownerScope,
          deviceId: push.deviceId,
          collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
        });
      }
      if (relayAvailable === false || timers.has(push.deviceId)) return;
      timers.set(
        push.deviceId,
        setTimeout(() => {
          timers.delete(push.deviceId);
          readRetry.noteChange(push.deviceId);
          void refresh(push.deviceId);
        }, 500),
      );
    });

    const offPeerEvents = subscribeRemoteResourcePeerEvents(deviceLink, {
      onStatus: (state) => {
        if (!current()) return;
        const wasOnline = relayAvailable === true;
        statusRevision += 1;
        relayAvailable = state.status === 'online';
        if (state.dataPathChangedDeviceId && wasOnline && relayAvailable) {
          const changedId = state.dataPathChangedDeviceId.trim();
          if (changedId && eligibleHosts.get(changedId)?.online) {
            refreshAfterLinkEvent(changedId);
          }
          return;
        }
        if (relayAvailable) {
          if (!wasOnline) readRetry.clearAll();
          for (const [deviceId, host] of eligibleHosts) {
            if (host.online) refreshAfterLinkEvent(deviceId);
          }
        } else {
          cancelAllHosts();
        }
      },
      onPeerReopen: (deviceId) => {
        if (!current() || !relayAvailable) return;
        if (eligibleHosts.get(deviceId)?.online) refreshAfterLinkEvent(deviceId);
      },
      onPeerRestored: (deviceId) => {
        if (!current() || !relayAvailable) return;
        if (eligibleHosts.get(deviceId)?.online) recover(deviceId);
      },
      onResponsiveness: (deviceId, unresponsive, recovered) => {
        if (!current() || !eligibleHosts.get(deviceId)?.online) return;
        if (unresponsive) readRetry.markUnresponsive(deviceId);
        else readRetry.acceptResponsive(deviceId, recovered);
      },
      onOwnershipResume: () => {
        if (!current()) return;
        clearAllCooldownWakes();
        readRetry.clearAll();
        if (!relayAvailable) return;
        for (const [deviceId, host] of eligibleHosts) {
          if (host.online) void refresh(deviceId);
        }
      },
    });

    const revision = statusRevision;
    void deviceLink.getState().then((state) => {
      if (!current() || revision !== statusRevision) return;
      relayAvailable = state.linkStatus === 'online';
      if (relayAvailable) {
        for (const [deviceId, host] of eligibleHosts) {
          if (host.online) void refresh(deviceId);
        }
      }
    }).catch(() => {});

    return () => {
      disposed = true;
      controllerRef.current = null;
      offPush();
      offPeerEvents();
      timers.forEach(clearTimeout);
      clearAllCooldownWakes();
      readRetry.dispose();
    };
  }, [nextOwner, dataOwner]);

  useEffect(() => {
    controllerRef.current?.reconcile(devices, revoked);
  }, [devices, revoked, nextOwner, dataOwner]);
}

export function __resetRemoteGroupAssistantSessionsForTests(): void {
  owner = null;
  byDevice.clear();
  mergedSnapshot = EMPTY_MAP;
  listeners.clear();
  __resetRemoteResourceCollectionCooldownForTests();
}
