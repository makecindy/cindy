import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProviderView } from '@cindy/model-providers';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { classifySshCodexReadinessError, type SshCodexCatalog } from '@/lib/sshCodexCatalog';

const EMPTY: ProviderView[] = [];
export function useSshCodexProviders(hostId?: string | null) {
  const owner = getDataOwnerGeneration();
  const key = JSON.stringify([hostId, owner.dataOwnerId, owner.generation]);
  const sequence = useRef(0);
  const disconnectRevision = useRef(0);
  const [state, setState] = useState<Omit<SshCodexCatalog, 'refresh'> & { key: string }>({
    key: '', providers: EMPTY, status: 'loading',
  });
  const refresh = useCallback(async () => {
    if (!hostId) return false;
    const request = ++sequence.current;
    const requestOwner = getDataOwnerGeneration();
    const revision = disconnectRevision.current;
    setState({ key, providers: EMPTY, status: 'loading' });
    return window.electronAPI.remoteSsh.listCodexModels(hostId).then((providers) => {
      if (sequence.current !== request || !isDataOwnerGenerationCurrent(requestOwner) ||
          disconnectRevision.current !== revision) return false;
      setState({ key, providers, status: 'ready' });
      return true;
    }).catch(error => {
      if (sequence.current === request && isDataOwnerGenerationCurrent(requestOwner)) {
        setState({ key, providers: EMPTY, status: 'error', readinessError: classifySshCodexReadinessError(error) });
      }
      return false;
    });
  }, [hostId, key]);
  useEffect(() => {
    if (!hostId) return;
    const initialRefresh = refresh();
    const initialRequest = sequence.current;
    let disposed = false;
    // The push subscription does not replay the current connection state.
    // The first ready may finish a connection already in progress on mount.
    let wasReady: boolean | null = null;
    const stop = window.electronAPI.remoteSsh.onStatusChanged((snapshot) => {
      if (snapshot.config.id !== hostId) return;
      if (snapshot.status === 'ready') {
        if (wasReady === null) {
          void initialRefresh.then((success) => {
            if (!success && !disposed && wasReady && sequence.current === initialRequest) void refresh();
          });
        } else if (!wasReady) void refresh();
        wasReady = true;
      }
      else {
        wasReady = false;
        // A transport failure can publish status before its typed IPC
        // rejection arrives. Invalidate models and keep that rejection usable.
        ++disconnectRevision.current;
        setState(previous => previous.key === key && previous.status === 'error'
          ? previous : { key, providers: EMPTY, status: 'error' });
      }
    });
    return () => { disposed = true; ++sequence.current; stop(); };
  }, [hostId, key, refresh]);
  const retry = useCallback(() => { void refresh(); }, [refresh]);
  return {
    providers: state.key === key ? state.providers : EMPTY,
    status: state.key === key ? state.status : 'loading' as const,
    readinessError: state.key === key ? state.readinessError : undefined,
    refresh: retry,
  };
}
