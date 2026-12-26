import { useCallback, useEffect, useRef, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';

import { createLogger } from '@/lib/logger';
import { pluginEnableStateFor } from '@/lib/makerTransport';
import { extractIpcError } from '@/utils/ipcError';
import { normalizeWorkingDirForProjectSettings } from '../../../../shared/workingDir';

const log = createLogger('useCollabProjectPolicy');

interface PolicyState {
  queryKey: string | null;
  enabled: boolean | null;
  unavailable: boolean;
  unsupported: boolean;
}

export interface CollabProjectPolicy {
  enabled: boolean;
  loading: boolean;
  unavailable: boolean;
  unsupported: boolean;
  refresh: () => Promise<PolicyResult>;
}

type PolicyResult = {
  enabled: boolean;
  unavailable: boolean;
  unsupported: boolean;
};

type ProjectRefreshTracker = {
  latestPromise: Promise<PolicyResult>;
  inFlight: number;
};

export function useCollabProjectPolicy(
  workingDir: string | null | undefined,
  eligible: boolean,
  opts?: { skipQuery?: boolean; deviceId?: string | null; workspaceKind?: string | null },
): CollabProjectPolicy {
  const skipQuery = opts?.skipQuery === true;
  const requestedWorkingDir =
    !eligible
      ? null
      : skipQuery
        ? ''
        : typeof workingDir === 'string'
          ? normalizeWorkingDirForProjectSettings(workingDir)
          : null;
  const requestedDeviceId =
    eligible && typeof opts?.deviceId === 'string' && opts.deviceId.trim() !== ''
      ? opts.deviceId
      : null;
  const requestedWorkspaceKind =
    eligible && (opts?.workspaceKind === 'project' || opts?.workspaceKind === 'dialogue')
      ? opts.workspaceKind
      : undefined;
  const requestKey =
    requestedWorkingDir == null
      ? null
      : `${requestedDeviceId ?? ''}\u0000${requestedWorkspaceKind ?? ''}\u0000${requestedWorkingDir}`;
  const [state, setState] = useState<PolicyState>({
    queryKey: null,
    enabled: requestKey == null ? false : null,
    unavailable: false,
    unsupported: false,
  });
  const requestIdRef = useRef(0);
  const refreshTrackersByKeyRef = useRef(new Map<string, ProjectRefreshTracker>());
  const refresh = useCallback((): Promise<PolicyResult> => {
    const requestId = ++requestIdRef.current;
    if (requestKey == null || requestedWorkingDir == null) {
      setState({ queryKey: null, enabled: false, unavailable: false, unsupported: false });
      return Promise.resolve({ enabled: false, unavailable: false, unsupported: false });
    }

    if (isSharedTaskPeer(requestedDeviceId)) {
      setState((previous) =>
        previous.queryKey === requestKey && previous.enabled === null && previous.unavailable && !previous.unsupported
          ? previous
          : { queryKey: requestKey, enabled: null, unavailable: true, unsupported: false },
      );
      return Promise.resolve({ enabled: false, unavailable: true, unsupported: false });
    }

    let requestPromise!: Promise<PolicyResult>;
    requestPromise = (async () => {
      setState((previous) =>
        previous.queryKey === requestKey
          ? { ...previous, unavailable: false, unsupported: false }
          : { queryKey: requestKey, enabled: null, unavailable: false, unsupported: false },
      );
      try {
        const next = await pluginEnableStateFor(
          requestedDeviceId,
          'collab',
          requestedWorkingDir === '' ? undefined : requestedWorkingDir,
          requestedWorkspaceKind,
        );
        const unsupported =
          requestedDeviceId !== null &&
          requestedWorkspaceKind === 'dialogue' &&
          next.collabWorkspaceKind !== 'dialogue';
        if (unsupported) {
          log.info('remote device does not support dialogue collaboration policy', {
            deviceId: requestedDeviceId,
          });
        }
        const result = {
          enabled: unsupported ? false : next.effectiveEnabled,
          unavailable: false,
          unsupported,
        };
        if (requestId !== requestIdRef.current) {
          const latest = refreshTrackersByKeyRef.current.get(requestKey)?.latestPromise;
          return latest && latest !== requestPromise ? latest : result;
        }
        setState({
          queryKey: requestKey,
          enabled: unsupported ? null : result.enabled,
          unavailable: false,
          unsupported,
        });
        return result;
      } catch (err) {
        const unsupported = extractIpcError(err)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED';
        log[unsupported ? 'info' : 'warn']('failed to read collab policy', {
          workingDir: requestedWorkingDir,
          deviceId: requestedDeviceId,
          unsupported,
          err,
        });
        const result = { enabled: false, unavailable: !unsupported, unsupported };
        if (requestId !== requestIdRef.current) {
          const latest = refreshTrackersByKeyRef.current.get(requestKey)?.latestPromise;
          return latest && latest !== requestPromise ? latest : result;
        }
        setState({
          queryKey: requestKey,
          enabled: null,
          unavailable: result.unavailable,
          unsupported,
        });
        return result;
      }
    })();
    const tracker = refreshTrackersByKeyRef.current.get(requestKey) ?? {
      latestPromise: requestPromise,
      inFlight: 0,
    };
    tracker.latestPromise = requestPromise;
    tracker.inFlight += 1;
    refreshTrackersByKeyRef.current.set(requestKey, tracker);
    void requestPromise.finally(() => {
      tracker.inFlight -= 1;
      if (tracker.inFlight === 0 && refreshTrackersByKeyRef.current.get(requestKey) === tracker) {
        refreshTrackersByKeyRef.current.delete(requestKey);
      }
    });
    return requestPromise;
  }, [requestKey, requestedDeviceId, requestedWorkingDir, requestedWorkspaceKind]);

  useEffect(() => {
    if (!eligible) return;
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('cindy:project-plugin-state-changed', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('cindy:project-plugin-state-changed', refresh);
    };
  }, [eligible, refresh]);

  useEffect(() => {
    void refresh();
    return () => {
      requestIdRef.current += 1;
    };
  }, [refresh]);

  const current =
    requestKey == null ? false : state.queryKey === requestKey ? state.enabled : null;
  const settledForKey = requestKey != null && state.queryKey === requestKey && current === null;
  const unavailable = settledForKey && state.unavailable;
  const unsupported = settledForKey && state.unsupported;
  return {
    enabled: current === true,
    loading: current === null && !unavailable && !unsupported,
    unavailable,
    unsupported,
    refresh,
  };
}
