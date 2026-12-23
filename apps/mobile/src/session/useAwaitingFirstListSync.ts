import { useLayoutEffect, useRef } from 'react';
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
  connectionStates: Readonly<Record<string, 'idle' | 'syncing' | 'failed'>>;
}): boolean {
  const synced = useRef({ scope, deviceIds: new Set<string>() });
  const syncedDeviceIds = synced.current.scope === scope ? synced.current.deviceIds : NO_DEVICES;

  useLayoutEffect(() => {
    if (synced.current.scope !== scope) synced.current = { scope, deviceIds: new Set() };
    if (scopeChanging) return;
    for (const id of deviceIds) {
      // HomeSurface stores an idle computer by deleting its key, so idle reads as undefined.
      const state = connectionStates[id];
      if (ownedDeviceIds.has(id) && state !== 'syncing' && state !== 'failed') synced.current.deviceIds.add(id);
    }
  }, [scope, scopeChanging, deviceIds, ownedDeviceIds, connectionStates]);

  return scopeChanging || isTaskSuggestionsSyncPending(
    deviceIds.filter((id) => !syncedDeviceIds.has(id)), ownedDeviceIds, connectionStates,
  );
}
