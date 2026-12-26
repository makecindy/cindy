import { useLayoutEffect, useRef } from 'react';
import type { RemoteTaskSuggestionsMode } from './remoteTaskSuggestionsModel';

export function isTaskSuggestionsSyncPending(
  deviceIds: readonly string[],
  ownedDeviceIds: ReadonlySet<string>,
  connectionStates: Readonly<Record<string, 'idle' | 'syncing' | 'failed'>>,
): boolean {
  return deviceIds.some((id) => !ownedDeviceIds.has(id) || connectionStates[id] === 'syncing');
}

export function useRemoteTaskSuggestionsPresentation({
  scope,
  candidateMode,
  syncing,
  listLoading = false,
}: {
  scope: string;
  candidateMode: RemoteTaskSuggestionsMode;
  syncing: boolean;
  listLoading?: boolean;
}) {
  const displayed = useRef<{ scope: string; mode: RemoteTaskSuggestionsMode } | null>(null);
  const eligible = listLoading && candidateMode === 'empty' ? null : candidateMode;
  const retain = displayed.current?.scope === scope && displayed.current.mode === eligible;
  const mode = syncing && !retain ? null : eligible;

  useLayoutEffect(() => {
    displayed.current = mode ? { scope, mode } : null;
  }, [scope, mode]);

  return { mode, pending: syncing && candidateMode === 'empty' && !mode };
}
