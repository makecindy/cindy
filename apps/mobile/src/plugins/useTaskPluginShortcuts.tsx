import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Keyboard } from 'react-native';
import { useIsFocused } from 'expo-router';
import { REMOTE_RESOURCE_GET_CHANNEL, type RemoteResourceBlock } from '@cindy/device-link';
import {
  createTaskShortcutPeerCooldown,
  isTaskShortcutUnavailableError,
  normalizeGhostCardTaskShortcut,
  type GhostCardTaskShortcut,
} from '@cindy/maker-shared/ghost-card-action';
import { useAuth } from '@/auth/AuthContext';
import * as authOwnerModule from '@/auth/authOwnerGeneration';
import { useDeviceLinkPeerDetail } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { startFocusedTopicSubscription } from '@/device-link/focusedTopicSubscription';
import { getRemoteResource } from '@/device-link/remoteResources';
import { PluginCardActions } from './PluginCardActions';

const taskShortcutCooldown = createTaskShortcutPeerCooldown(REMOTE_RESOURCE_GET_CHANNEL);

const subscribeMobileAuthOwnerSafe = (listener: () => void): (() => void) => {
  if (!Object.prototype.hasOwnProperty.call(authOwnerModule, 'subscribeMobileAuthOwner')) return () => {};
  const subscribe = authOwnerModule.subscribeMobileAuthOwner;
  return typeof subscribe === 'function' ? subscribe(listener) : () => {};
};

subscribeMobileAuthOwnerSafe(() => {
  taskShortcutCooldown.clear();
});

function readAuthOwnerSnapshot(): string {
  const owner = authOwnerModule.getMobileAuthOwner();
  return `${owner?.accountKey ?? ''}\u0000${owner?.generation ?? 0}\u0000${owner?.switching ? '1' : '0'}`;
}

export function __resetTaskPluginShortcutsForTest(): void {
  taskShortcutCooldown.clear();
}

type Entry = {
  id: string;
  label: string;
  icon: GhostCardTaskShortcut['icon'];
  callId: string;
  data: { pluginId: string; revision: string; items: [{ id: string; label: string; disabled: false }] };
};

function entries(blocks: readonly RemoteResourceBlock[]): Entry[] {
  return blocks.slice(0, 16).flatMap<Entry>(block => {
    if (block.primitive !== 'plugin-card-actions' || !block.id) return [];
    const data = block.data as Record<string, unknown> | null;
    if (!data || typeof data.pluginId !== 'string' || !data.pluginId ||
        typeof data.revision !== 'string' || !data.revision || !Array.isArray(data.items) || data.items.length !== 1) return [];
    const item = data.items[0];
    const shortcut = normalizeGhostCardTaskShortcut(item?.taskShortcut?.icon, item?.taskShortcut?.title);
    if (!shortcut ||
        typeof item.id !== 'string' || !item.id || typeof item.label !== 'string' ||
        !item.label.trim() || item.label.length > 2048 || item.disabled !== false ||
        item.prompt !== undefined || item.url !== undefined || item.submit || item.toggle) return [];
    const label = item.label.trim().slice(0, 80);
    const { icon, title: name } = shortcut;
    return [{
      id: JSON.stringify([data.pluginId, block.id, item.id]),
      label: name && name !== label ? label + ' · ' + name : label,
      icon, callId: block.id,
      data: { pluginId: data.pluginId, revision: data.revision, items: [{ id: item.id, label, disabled: false }] },
    }];
  });
}

export function useTaskPluginShortcuts({ deviceId, sessionId, enabled }: {
  deviceId?: string; sessionId?: string; enabled: boolean;
}) {
  const { accountGeneration } = useAuth();
  const authSnapshot = useSyncExternalStore(
    subscribeMobileAuthOwnerSafe,
    readAuthOwnerSnapshot,
    readAuthOwnerSnapshot,
  );
  const authSwitching = authSnapshot.endsWith('\u00001');
  const { status, connectionEpoch, presenceAvailable, devicePresenceEpoch } = useDeviceLinkPeerDetail(deviceId);
  const {
    invoke,
    onRemoteResourceChanged,
    subscribe,
    unsubscribe,
    getConnectionEpoch,
    getDevicePresenceEpoch,
  } = useDeviceLinkActions();
  const focused = useIsFocused();
  const owner = useId();
  const ownerScope = JSON.stringify([authSnapshot, accountGeneration ?? 0]);
  const binding = JSON.stringify([ownerScope, deviceId, sessionId]);
  const active = enabled && focused && !authSwitching && !!deviceId && !!sessionId;
  const peerOnline = status === 'online' && presenceAvailable !== false;
  const [snapshot, setSnapshot] = useState<{ binding: string; items: Entry[] }>();
  const [opened, setOpened] = useState<{ binding: string; entry: Entry }>();
  const current = useRef(binding);
  current.current = binding;
  const epochReaders = useRef({ getConnectionEpoch, getDevicePresenceEpoch });
  epochReaders.current = { getConnectionEpoch, getDevicePresenceEpoch };
  useEffect(() => {
    if (!active || opened?.binding !== binding) setOpened(undefined);
  }, [active, binding, opened]);
  useEffect(() => {
    if (!active || !deviceId || !sessionId || !peerOnline) return;
    let disposed = false, reading = false, dirty = false, failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const readLiveEpoch = () => ({
      epoch: epochReaders.current.getConnectionEpoch?.(deviceId) ?? connectionEpoch,
      peerEpoch: epochReaders.current.getDevicePresenceEpoch?.(deviceId) ?? devicePresenceEpoch,
    });
    const isCurrentEpoch = () => {
      const live = readLiveEpoch();
      return live.epoch === connectionEpoch && live.peerEpoch === devicePresenceEpoch;
    };
    const cooldownScope = { ownerScope, deviceId, epoch: connectionEpoch, peerEpoch: devicePresenceEpoch };
    const schedule = () => {
      if (disposed || AppState.currentState !== 'active' || !isCurrentEpoch() ||
          taskShortcutCooldown.active(cooldownScope)) return;
      if (reading) { dirty = true; return; }
      if (!timer) timer = setTimeout(() => { timer = undefined; void read(); }, 200);
    };
    const read = async () => {
      const authOwner = authOwnerModule.getMobileAuthOwner();
      if (disposed || AppState.currentState !== 'active' ||
          !authOwnerModule.isMobileAuthOwnerCurrent(authOwner) || !isCurrentEpoch() ||
          taskShortcutCooldown.active(cooldownScope)) return;
      reading = true;
      try {
        const result = await getRemoteResource(invoke, { deviceId, deviceName: deviceId },
          { collectionId: 'plugin-results', kind: 'card', id: sessionId },
          undefined, ['plugin-card-actions'], 'task-shortcuts');
        if (disposed || !authOwnerModule.isMobileAuthOwnerCurrent(authOwner) || !isCurrentEpoch()) return;
        taskShortcutCooldown.clearScope(cooldownScope);
        failures = 0;
        setSnapshot({ binding, items: entries(result.blocks ?? []) });
      } catch (error) {
        if (!authOwnerModule.isMobileAuthOwnerCurrent(authOwner) || !isCurrentEpoch()) return;
        if (isTaskShortcutUnavailableError(error, REMOTE_RESOURCE_GET_CHANNEL)) {
          taskShortcutCooldown.recordMiss(cooldownScope, error);
          if (!disposed) setSnapshot(undefined);
          return;
        }
        if (disposed) return;
        failures += 1;
        if (failures <= 3 && !timer) {
          timer = setTimeout(() => { timer = undefined; void read(); }, 2000 * failures);
        }
      } finally {
        reading = false;
        if (dirty) { dirty = false; schedule(); }
      }
    };
    const off = onRemoteResourceChanged((source, payload) => {
      if (source !== deviceId || payload.collectionId !== 'plugin-results') return;
      if (payload.resourceRefs?.length && !payload.resourceRefs.some(ref => {
        if (ref.kind !== 'card') return false;
        if (ref.id === sessionId) return true;
        try {
          const ids: unknown = JSON.parse(ref.id);
          return Array.isArray(ids) && ids[0] === sessionId;
        } catch { return false; }
      })) return;
      schedule();
    });
    const stop = startFocusedTopicSubscription({ deviceId, owner: 'task-shortcuts:' + owner, topic: 'sessions', subscribe, unsubscribe });
    const listener = AppState.addEventListener('change', state => { if (state === 'active') schedule(); });
    void read();
    return () => { disposed = true; off(); stop(); listener.remove(); if (timer) clearTimeout(timer); };
  }, [active, binding, ownerScope, deviceId, sessionId, peerOnline, connectionEpoch, devicePresenceEpoch, invoke, onRemoteResourceChanged, subscribe, unsubscribe, owner]);

  const available = active && status === 'online' && snapshot?.binding === binding ? snapshot.items : [];
  const entry = active && opened?.binding === binding ? opened.entry : undefined;
  return {
    shortcuts: available.map(item => ({
      id: item.id, label: item.label, icon: item.icon,
      onPress: () => {
        if (current.current !== binding || AppState.currentState !== 'active') return;
        Keyboard.dismiss();
        setOpened(previous => previous ?? { binding, entry: item });
      },
    })),
    overlay: entry && deviceId && sessionId ? (
      <PluginCardActions key={entry.id} deviceId={deviceId} sessionId={sessionId}
        callId={entry.callId} data={entry.data} shortcutLabel={entry.label} onDismissShortcut={() => setOpened(undefined)} />
    ) : null,
  };
}
