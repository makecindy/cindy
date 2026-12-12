import { useEffect, useSyncExternalStore } from 'react';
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

export function useRemoteGroupAssistantSessionSync(): void {
  const { dataOwnerId, isAuthenticated } = useAuth();
  const devices = useDeviceLinkDeviceList();
  const dataOwner = getDataOwnerGeneration();
  useEffect(startDeviceLinkFirstConnectionWatch, []);
  const revoked = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  useEffect(() => {
    const nextOwner = isAuthenticated ? (dataOwnerId ?? null) : null;
    if (owner !== nextOwner) {
      owner = nextOwner;
      byDevice.clear();
      rebuildSnapshot();
    }
    if (!nextOwner || !devices) return;
    const deviceLink = window.electronAPI?.deviceLink;
    if (!deviceLink) return;
    let disposed = false;
    let relayAvailable: boolean | undefined;
    let statusRevision = 0;
    const selfDeviceId = devices.find((device) => device.isSelf)?.deviceId ?? null;
    const hosts = devices.filter(
      (device) => !device.isSelf && device.controlEnabled && device.remoteControlEnabled && !revoked.has(device.deviceId),
    );
    const byId = new Map(hosts.map((device) => [device.deviceId, device]));
    let pruned = false;
    for (const knownDeviceId of [...byDevice.keys()]) {
      if (!byId.has(knownDeviceId)) {
        byDevice.delete(knownDeviceId);
        pruned = true;
      }
    }
    if (pruned) rebuildSnapshot();

    const generations = new Map<string, number>();
    const refreshes = new Map<string, ReturnType<typeof createCoalescedRefresh<void>>>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const current = () => !disposed && owner === nextOwner && isDataOwnerGenerationCurrent(dataOwner);

    function refresh(deviceId: string) {
      const host = byId.get(deviceId);
      if (!host?.online || !relayAvailable || !current()) return;
      const existing = refreshes.get(deviceId);
      const schedule = typeof existing === 'function' ? existing : createCoalescedRefresh<void>();
      refreshes.set(deviceId, schedule);
      const epoch = (generations.get(deviceId) ?? 0) + 1;
      generations.set(deviceId, epoch);
      return schedule(async () => {
        if (!relayAvailable || !current() || refreshes.get(deviceId) !== schedule) return;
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
          if (!current() || generations.get(deviceId) !== epoch) return;
          const parsed = parseRemoteGroupAssistantSessionLinks(result, deviceId, selfDeviceId);
          if (parsed.size > 0) byDevice.set(deviceId, parsed);
          else byDevice.delete(deviceId);
          rebuildSnapshot();
        } catch {
        }
      });
    }

    const offPush = deviceLink.onRemotePush((push, stamp) => {
      if (
        !current()
        || push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL
        || !byId.has(push.deviceId)
        || !isDeviceLinkRemotePushCurrent(push, stamp)
      ) {
        return;
      }
      const changed = parseRemoteResourceChangedPayload(push.payload);
      if (changed && changed.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID) return;
      if (relayAvailable === false || timers.has(push.deviceId)) return;
      timers.set(
        push.deviceId,
        setTimeout(() => {
          timers.delete(push.deviceId);
          void refresh(push.deviceId);
        }, 500),
      );
    });

    const offStatus = deviceLink.onStatusChanged((state) => {
      if (!current()) return;
      statusRevision += 1;
      relayAvailable = state.status === 'online';
      if (relayAvailable) {
        for (const host of hosts) if (host.online) void refresh(host.deviceId);
      } else {
        timers.forEach(clearTimeout);
        timers.clear();
        refreshes.clear();
        for (const id of byId.keys()) generations.set(id, (generations.get(id) ?? 0) + 1);
      }
    });

    const revision = statusRevision;
    void deviceLink.getState().then((state) => {
      if (!current() || revision !== statusRevision) return;
      relayAvailable = state.linkStatus === 'online';
      if (relayAvailable) {
        for (const host of hosts) if (host.online) void refresh(host.deviceId);
      }
    }).catch(() => {});

    return () => {
      disposed = true;
      offPush();
      offStatus();
      timers.forEach(clearTimeout);
    };
  }, [dataOwnerId, isAuthenticated, devices, revoked, dataOwner]);
}

export function __resetRemoteGroupAssistantSessionsForTests(): void {
  owner = null;
  byDevice.clear();
  mergedSnapshot = EMPTY_MAP;
  listeners.clear();
}
