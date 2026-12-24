import { useLayoutEffect, useReducer, useRef, useSyncExternalStore } from 'react';

import {
  getDataOwnerGeneration, isDataOwnerPushCurrent, subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import type { PluginTaskTabState } from '../plugins/plugin-task';
import { getBucket, subscribe } from '../store';
import { buildTabAvailabilities, projectAvailableTabs, type TabAvailabilityInput } from '../tabAvailability';
import type { TabState } from '../types';
import type { TabBodyHostDescriptor } from './useRetainedBrowserTabHosts';

const MAX_BACKGROUND = 2;
const IDLE_MS = 60_000;

interface TaskHost extends TabBodyHostDescriptor {
  hostKey: string;
  scope: string;
  target: string | null;
  device: string | null | undefined;
  expires: number;
  visit: number;
}

function identity(host: TabBodyHostDescriptor) {
  const state = host.tab.state as PluginTaskTabState;
  const target = state.targetSessionId ?? host.sessionId;
  const device = state.targetSessionId ? state.targetDeviceId : host.deviceLinkDeviceId;
  // The native panel lease is shared by all tabs for the same instance and task.
  const scope = JSON.stringify([state.instanceId, target, state.resourceViewId]);
  const hostKey = JSON.stringify([host.sessionId, host.tab.id, host.remoteHostId,
    host.deviceLinkDeviceId ?? null, device, scope]);
  return { hostKey, scope, target, device };
}

export function useRetainedPluginTaskHosts(
  current: TabBodyHostDescriptor | undefined,
  context: TabAvailabilityInput & { sessionId: string | null },
  ownsTab: (id: string) => boolean,
): TaskHost[] {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const previous = useRef<TaskHost[]>([]);
  const lastOwner = useRef(owner);
  const invalidTab = useRef<TabState | undefined>(undefined);
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  useLayoutEffect(() => {
    const remove = (id: string, device: string | null) => {
      const kept = previous.current.filter(host =>
        !(host.target === id && host.device === device) &&
        !(host.sessionId === id && host.deviceLinkDeviceId === device));
      if (kept.length === previous.current.length) return;
      const foreground = previous.current.find(host => host.expires === Infinity);
      if (foreground && !kept.includes(foreground)) invalidTab.current = foreground.tab;
      previous.current = kept;
      refresh();
    };
    const offStore = subscribe(id => {
      if (previous.current.some(host => host.expires !== Infinity && host.sessionId === id)) refresh();
    });
    const offLocal = window.electronAPI?.localDb?.sessionsPush?.onPatched?.(({ sessionId, patch }, stamp) => {
      if (patch?.status === 'deleted' && isDataOwnerPushCurrent(stamp)) remove(sessionId, null);
    });
    const offRemote = window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
      if (push.channel !== 'local-db:sessions:patched' || !push.deviceId) return;
      const data = push.payload as { sessionId?: string; patch?: { status?: string } } | null;
      if (data?.sessionId && data.patch?.status === 'deleted' && isDeviceLinkRemotePushCurrent(push, stamp)) {
        remove(data.sessionId, push.deviceId);
      }
    });
    return () => { offStore(); offLocal?.(); offRemote?.(); };
  }, []);

  const ownerChanged = lastOwner.current !== owner;
  const old = ownerChanged ? [] : previous.current;
  const invalid = ownerChanged ? previous.current.find(host => host.expires === Infinity)?.tab : invalidTab.current;
  const now = Date.now();
  const active = current && current.tab !== invalid ? {
    ...current, ...identity(current), expires: Infinity,
    visit: Math.max(0, ...old.map(host => host.visit)) + 1,
  } : undefined;
  // Keep DOM order stable. Moving a webview can disconnect its guest.
  const hosts: TaskHost[] = [];
  for (const host of old) {
    if (host.hostKey === active?.hostKey) {
      hosts.push(active);
      continue;
    }
    if (host.scope === active?.scope || host.expires <= now || !host.sessionId ||
        !ownsTab(host.tab.id) || host.remoteHostId !== context.remoteHostId ||
        (host.sessionId === context.sessionId && host.deviceLinkDeviceId !== context.deviceLinkDeviceId)) continue;
    const bucket = getBucket(host.sessionId);
    const tab = bucket.hydrated && bucket.tabs.find(candidate => candidate.id === host.tab.id);
    if (!tab || tab.kind !== 'plugin-task') continue;
    const availability = buildTabAvailabilities({ ...context, deviceLinkDeviceId: host.deviceLinkDeviceId });
    if (!projectAvailableTabs([tab], null, availability.session).tabs.length ||
        identity({ ...host, tab }).hostKey !== host.hostKey) continue;
    hosts.push({ ...host, tab, expires: host.expires === Infinity ? now + IDLE_MS : host.expires });
  }
  if (active && !hosts.includes(active)) hosts.push(active);
  if (hosts.length > MAX_BACKGROUND + (active ? 1 : 0)) {
    hosts.splice(hosts.indexOf(hosts.reduce((a, b) => a.visit < b.visit ? a : b)), 1);
  }
  const deadline = Math.min(...hosts.map(host => host.expires));
  useLayoutEffect(() => {
    previous.current = hosts;
    lastOwner.current = owner;
    invalidTab.current = current?.tab === invalid ? invalid : undefined;
  });
  useLayoutEffect(() => {
    if (deadline === Infinity) return;
    const timer = setTimeout(refresh, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);
  return hosts;
}
