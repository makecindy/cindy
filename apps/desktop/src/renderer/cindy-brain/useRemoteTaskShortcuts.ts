import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  isSharedTaskPeer,
  parseRemoteResourceChangedPayload,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_GET_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type RemoteResource,
} from '@cindy/device-link';
import { createTaskShortcutCooldown, normalizeGhostCardTaskShortcut, type GhostCardTaskShortcut } from '@cindy/maker-shared/ghost-card-action';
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
    const api = window.electronAPI.deviceLink;
    const release = retainRemoteCardSession(deviceId, sessionId);
    let disposed = false;
    let reading = false;
    let dirty = false;
    let cooldown = createTaskShortcutCooldown(REMOTE_RESOURCE_GET_CHANNEL);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isCurrent = () => !disposed && isDataOwnerGenerationCurrent(owner) && isWindowShown();
    const read = async () => {
      timer = undefined;
      if (!isCurrent() || cooldown.active()) return;
      const link = cooldown;
      reading = true;
      dirty = false;
      try {
        const result = await api.invoke(deviceId, REMOTE_RESOURCE_GET_CHANNEL, [{
          client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['plugin-card-actions'] },
          ref: { collectionId: 'plugin-results', kind: 'card', id: sessionId },
          query: 'task-shortcuts',
        }]);
        if (!isCurrent() || link !== cooldown || dirty) return;
        const items = shortcuts(result, deviceId, sessionId);
        setSnapshot(items.length ? { scope, items, isCurrent, refresh } : undefined);
      } catch (error) {
        if (disposed || !isDataOwnerGenerationCurrent(owner) || link !== cooldown) return;
        if (link.recordMiss(extractIpcError(error)) || (isWindowShown() && !dirty)) setSnapshot(undefined);
      } finally {
        reading = false;
        if (dirty) refresh();
      }
    };
    const refresh = () => {
      if (!isCurrent() || cooldown.active()) return;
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
    const offReopened = api.onPeerLinkReopened?.(event => {
      if (event.deviceId !== deviceId) return;
      cooldown = createTaskShortcutCooldown(REMOTE_RESOURCE_GET_CHANNEL);
      refresh();
    });
    const offShown = subscribeWindowShown(shown => { if (shown) refresh(); });
    void read();
    return () => {
      disposed = true;
      clearTimeout(timer);
      off();
      offReopened?.();
      offShown();
      release();
    };
  }, [scope, enabled, owner, deviceId, sessionId]);

  return snapshot?.scope === scope ? snapshot : undefined;
}
