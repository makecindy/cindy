import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  isSharedTaskPeer,
  parseRemoteResourceChangedPayload,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteResource,
} from '@cindy/device-link';
import {
  createTaskShortcutPeerCooldown,
  normalizeGhostCardTaskShortcut,
  type GhostCardTaskShortcut,
} from '@cindy/maker-shared/ghost-card-action';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { isWindowShown, subscribeWindowShown } from '@/hooks/useWindowVisible';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { extractIpcError } from '@/utils/ipcError';
import { GHOST_CARD_ACTION_ID_RE } from '../../shared/ghost';
import { retainRemoteCardSession } from './ghostCardStore';

export interface RemoteTaskShortcut {
  deviceId: string;
  sessionId: string;
  pluginId: string;
  revision: string;
  callId: string;
  actionId: string;
  label: string;
  icon: GhostCardTaskShortcut['icon'];
}

const MAX_TRACKED_PEERS = 128;
const taskShortcutCooldown = createTaskShortcutPeerCooldown(REMOTE_RESOURCE_GET_CHANNEL, {
  maxEntries: MAX_TRACKED_PEERS,
});
const peerEpochs = new Map<string, number>();
const knownPeerVersions = new Map<string, string>();
const reopenListeners = new Set<(deviceId: string) => void>();
let epochCounter = 0;
let evictedEpochFloor = 0;
let observedDeviceLink: unknown = undefined;
let detachLinkWatch: (() => void) | null = null;

function getPeerEpoch(deviceId: string): number {
  return peerEpochs.get(deviceId) ?? evictedEpochFloor;
}

function bumpPeerEpoch(deviceId: string): void {
  if (!deviceId) return;
  epochCounter += 1;
  peerEpochs.delete(deviceId);
  peerEpochs.set(deviceId, epochCounter);
  while (peerEpochs.size > MAX_TRACKED_PEERS) {
    const oldest = peerEpochs.entries().next().value;
    if (!oldest) break;
    evictedEpochFloor = Math.max(evictedEpochFloor, oldest[1]);
    peerEpochs.delete(oldest[0]);
  }
  taskShortcutCooldown.clearDevice(deviceId);
}

function resetAllPeers(): void {
  epochCounter += 1;
  evictedEpochFloor = epochCounter;
  peerEpochs.clear();
  knownPeerVersions.clear();
  taskShortcutCooldown.clear();
}

function rememberPeerVersion(deviceId: string, version: string): string | undefined {
  const prev = knownPeerVersions.get(deviceId);
  knownPeerVersions.delete(deviceId);
  knownPeerVersions.set(deviceId, version);
  while (knownPeerVersions.size > MAX_TRACKED_PEERS) {
    const oldest = knownPeerVersions.keys().next().value;
    if (oldest === undefined) break;
    knownPeerVersions.delete(oldest);
  }
  return prev;
}

function syncPeerLinkWatch(api: NonNullable<Window['electronAPI']>['deviceLink'] | undefined): void {
  if (api === observedDeviceLink) return;
  detachLinkWatch?.();
  detachLinkWatch = null;
  observedDeviceLink = api;
  resetAllPeers();
  if (!api) return;
  const offs = [
    api.onPeerLinkReopened?.((event) => {
      if (observedDeviceLink !== api) return;
      bumpPeerEpoch(event.deviceId);
      for (const listener of [...reopenListeners]) listener(event.deviceId);
    }),
    api.onPeerLinkReset?.((event) => {
      if (observedDeviceLink !== api) return;
      knownPeerVersions.delete(event.deviceId);
      bumpPeerEpoch(event.deviceId);
    }),
    api.onAccessRevoked?.((event) => {
      if (observedDeviceLink !== api) return;
      knownPeerVersions.delete(event.deviceId);
      bumpPeerEpoch(event.deviceId);
    }),
    api.onControlTargetChanged?.((event) => {
      if (observedDeviceLink !== api) return;
      knownPeerVersions.delete(event.deviceId);
      bumpPeerEpoch(event.deviceId);
    }),
    api.onPresenceChanged?.((presence) => {
      if (observedDeviceLink !== api) return;
      if (!presence.online || presence.remoteControlEnabled === false) {
        knownPeerVersions.delete(presence.deviceId);
        bumpPeerEpoch(presence.deviceId);
        return;
      }
      if (typeof presence.appVersion === 'string' && presence.appVersion) {
        const prev = rememberPeerVersion(presence.deviceId, presence.appVersion);
        if (prev !== undefined && prev !== presence.appVersion) {
          bumpPeerEpoch(presence.deviceId);
          for (const listener of [...reopenListeners]) listener(presence.deviceId);
        }
      }
    }),
    api.onStatusChanged?.((payload) => {
      if (observedDeviceLink !== api) return;
      if (payload?.status !== 'online') resetAllPeers();
    }),
    api.onOwnershipChanged?.(() => {
      if (observedDeviceLink !== api) return;
      resetAllPeers();
    }),
  ];
  detachLinkWatch = () => {
    for (const off of offs) off?.();
  };
}

subscribeDataOwnerGeneration(() => {
  resetAllPeers();
});

export function __resetRemoteTaskShortcutsForTest(): void {
  detachLinkWatch?.();
  detachLinkWatch = null;
  observedDeviceLink = undefined;
  reopenListeners.clear();
  peerEpochs.clear();
  knownPeerVersions.clear();
  epochCounter = 0;
  evictedEpochFloor = 0;
  taskShortcutCooldown.clear();
}

function shortcuts(raw: unknown, deviceId: string, sessionId: string): RemoteTaskShortcut[] {
  const resource = raw as Partial<RemoteResource> | null;
  if (resource?.ref?.collectionId !== 'plugin-results' || resource.ref.kind !== 'card' ||
      resource.ref.id !== sessionId || !Array.isArray(resource.blocks)) return [];
  const seen = new Set<string>();
  return resource.blocks.slice(0, 16).flatMap<RemoteTaskShortcut>(block => {
    if (block?.primitive !== 'plugin-card-actions' || typeof block.id !== 'string' ||
        !block.id || block.id.length > 128 || seen.has(block.id)) return [];
    const data = block.data as Record<string, unknown> | null;
    if (typeof data?.pluginId !== 'string' || !data.pluginId || typeof data.revision !== 'string' ||
        !data.revision || !Array.isArray(data.items) || data.items.length !== 1) return [];
    const item = data.items[0];
    const shortcut = normalizeGhostCardTaskShortcut(item?.taskShortcut?.icon, item?.taskShortcut?.title);
    if (!shortcut || typeof item.id !== 'string' || !GHOST_CARD_ACTION_ID_RE.test(item.id) ||
        typeof item.label !== 'string' || !item.label.trim() || item.label.length > 2048 ||
        item.disabled !== false || item.prompt !== undefined || item.url !== undefined ||
        item.submit || item.toggle || item.clearAction) return [];
    seen.add(block.id);
    const label = item.label.trim().slice(0, 80);
    return [{
      deviceId, sessionId, pluginId: data.pluginId, revision: data.revision,
      callId: block.id, actionId: item.id, icon: shortcut.icon,
      label: shortcut.title && shortcut.title !== label ? label + ' · ' + shortcut.title : label,
    }];
  });
}

export function useRemoteTaskShortcuts(deviceId: string | null, sessionId: string | null) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const device = useDeviceLinkDeviceList()?.find(item => item.deviceId === deviceId);
  const revoked = useSyncExternalStore(revokedDevicesStore.subscribe, revokedDevicesStore.getSnapshot);
  const unresponsive = useSyncExternalStore(unresponsiveDevicesStore.subscribe, unresponsiveDevicesStore.getSnapshot);
  const enabled = !!(owner.dataOwnerId && deviceId && sessionId && !isSharedTaskPeer(deviceId) &&
    device?.online && !device.isSelf && device.controlEnabled && device.remoteControlEnabled &&
    !revoked.has(deviceId) && !unresponsive.has(deviceId));
  const scope = useMemo(() => ({ owner, deviceId, sessionId, enabled }), [owner, deviceId, sessionId, enabled]);
  const [snapshot, setSnapshot] = useState<{
    scope: typeof scope;
    items: RemoteTaskShortcut[];
    isCurrent: () => boolean;
    refresh: () => void;
  }>();

  useEffect(() => {
    if (!enabled || !deviceId || !sessionId) return;
    const api = typeof window !== 'undefined' ? window.electronAPI?.deviceLink : undefined;
    if (!api?.invoke || !api.onRemotePush) return;
    syncPeerLinkWatch(api);
    const ownerScope = JSON.stringify([owner.dataOwnerId, owner.generation]);
    const release = retainRemoteCardSession(deviceId, sessionId);
    let disposed = false;
    let reading = false;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isCurrent = () => !disposed && isDataOwnerGenerationCurrent(owner) && isWindowShown();
    const read = async () => {
      timer = undefined;
      const requestEpoch = getPeerEpoch(deviceId);
      const cooldownScope = { ownerScope, deviceId, epoch: requestEpoch };
      if (!isCurrent() || taskShortcutCooldown.active(cooldownScope)) return;
      reading = true;
      dirty = false;
      const cooldownSince = taskShortcutCooldown.begin();
      try {
        const result = await api.invoke(deviceId, REMOTE_RESOURCE_GET_CHANNEL, [{
          client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['plugin-card-actions'] },
          ref: { collectionId: 'plugin-results', kind: 'card', id: sessionId },
          query: 'task-shortcuts',
        }]);
        if (!isCurrent() || getPeerEpoch(deviceId) !== requestEpoch || dirty) return;
        taskShortcutCooldown.clearScope(cooldownScope);
        const items = shortcuts(result, deviceId, sessionId);
        setSnapshot(items.length ? { scope, items, isCurrent, refresh } : undefined);
      } catch (error) {
        if (!isDataOwnerGenerationCurrent(owner) || getPeerEpoch(deviceId) !== requestEpoch) return;
        const missed = taskShortcutCooldown.recordMiss(cooldownScope, extractIpcError(error), Date.now(), cooldownSince);
        if (!disposed && (missed || (isWindowShown() && !dirty))) setSnapshot(undefined);
      } finally {
        reading = false;
        if (dirty) {
          dirty = false;
          refresh();
        }
      }
    };
    const refresh = () => {
      if (!isCurrent() || taskShortcutCooldown.active({ ownerScope, deviceId, epoch: getPeerEpoch(deviceId) })) return;
      if (reading) dirty = true;
      else if (!timer) timer = setTimeout(read, 150);
    };
    const off = api.onRemotePush((push, stamp) => {
      if (push.deviceId !== deviceId || push.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL ||
          !isDeviceLinkRemotePushCurrent(push, stamp)) return;
      const change = parseRemoteResourceChangedPayload(push.payload);
      if (change?.collectionId !== 'plugin-results') return;
      if (!change.resourceRefs?.length || change.resourceRefs.some(ref => {
        if (ref.kind !== 'card') return false;
        if (ref.id === sessionId) return true;
        try {
          const ids: unknown = JSON.parse(ref.id);
          return Array.isArray(ids) && ids[0] === sessionId;
        } catch { return false; }
      })) refresh();
    });
    const onReopened = (reopenedDeviceId: string) => {
      if (reopenedDeviceId === deviceId) refresh();
    };
    reopenListeners.add(onReopened);
    const offShown = subscribeWindowShown(shown => { if (shown) refresh(); });
    void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
      off();
      reopenListeners.delete(onReopened);
      offShown();
      release();
    };
  }, [scope, enabled, owner, deviceId, sessionId]);

  return snapshot?.scope === scope ? snapshot : undefined;
}
