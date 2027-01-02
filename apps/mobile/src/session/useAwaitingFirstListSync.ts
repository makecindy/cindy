import { useLayoutEffect, useRef } from 'react';
import { isHomeDeviceSyncFailed, type HomeDeviceConnectionState } from './homeDeviceSync';
import { isTaskSuggestionsSyncPending } from './useRemoteTaskSuggestionsPresentation';

const NO_DEVICES: ReadonlySet<string> = new Set();

export function useAwaitingFirstListSync({
  scope,
  scopeChanging,
  deviceIds,
  ownedDeviceIds,
  connectionStates,
}: {
  scope: string;
  scopeChanging: boolean;
  deviceIds: readonly string[];
  ownedDeviceIds: ReadonlySet<string>;
  connectionStates: Readonly<Record<string, HomeDeviceConnectionState>>;
}): boolean {
  const synced = useRef({ scope, deviceIds: new Set<string>() });
  const syncedDeviceIds = synced.current.scope === scope ? synced.current.deviceIds : NO_DEVICES;

  useLayoutEffect(() => {
    if (synced.current.scope !== scope) synced.current = { scope, deviceIds: new Set() };
    const known = synced.current.deviceIds;
    const present = new Set(deviceIds);
    for (const id of known) if (!present.has(id)) known.delete(id);
    if (scopeChanging) return;
    for (const id of deviceIds) {
      const state = connectionStates[id];
      if (ownedDeviceIds.has(id) && state !== 'syncing' && !isHomeDeviceSyncFailed(state)) known.add(id);
    }
  }, [scope, scopeChanging, deviceIds, ownedDeviceIds, connectionStates]);

  return scopeChanging || isTaskSuggestionsSyncPending(
    deviceIds.filter((id) => !syncedDeviceIds.has(id)), ownedDeviceIds, connectionStates,
  );
}
