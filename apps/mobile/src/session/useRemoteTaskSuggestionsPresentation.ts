import { useLayoutEffect, useRef } from 'react';
import type { HomeDeviceConnectionState } from './homeDeviceSync';
import type { RemoteTaskSuggestionsMode } from './remoteTaskSuggestionsModel';

export function isTaskSuggestionsSyncPending(
  deviceIds: readonly string[],
  ownedDeviceIds: ReadonlySet<string>,
  connectionStates: Readonly<Record<string, HomeDeviceConnectionState>>,
): boolean {
  return deviceIds.some((id) => !ownedDeviceIds.has(id) || connectionStates[id] === 'syncing');
}

export function useRemoteTaskSuggestionsPresentation({
  scope,
  candidateMode,
  syncing,
}: {
  scope: string;
  candidateMode: RemoteTaskSuggestionsMode;
  syncing: boolean;
}) {
  const displayed = useRef<{ scope: string; mode: RemoteTaskSuggestionsMode } | null>(null);
  const retain = displayed.current?.scope === scope && displayed.current.mode === candidateMode;
  const mode = syncing && !retain ? null : candidateMode;

  useLayoutEffect(() => {
    displayed.current = mode ? { scope, mode } : null;
  }, [scope, mode]);

  return { mode, pending: syncing && candidateMode === 'empty' && !mode };
}
