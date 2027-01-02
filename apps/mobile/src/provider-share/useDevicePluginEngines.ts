import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { useDeviceLinkPeerRecovery } from '@/device-link/deviceLinkStateStore';
import {
  connectionRecoverySyncRetryDelayMs,
  formatRemoteError,
  isAutoRecoveringRemoteError,
} from '@/device-link/remoteStatus';
import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { coldStartRelayKey } from '@/session/mobileColdStartCache';
import {
  usePluginEngineInvalidationVersion,
  type MobilePluginEngine,
} from '@/session/pluginEngines';

const EMPTY_ENGINES: MobilePluginEngine[] = [];
const MAX_PLUGIN_ENGINE_RECOVERY_ATTEMPTS = 8;

export interface UseDevicePluginEnginesResult {
  engines: MobilePluginEngine[];
  loading: boolean;
  error: string | null;
  ready: boolean;
  refresh(): void;
}

interface CatalogState {
  deviceId: string | undefined;
  engines: MobilePluginEngine[];
  loading: boolean;
  error: string | null;
  ready: boolean;
}

const INITIAL_STATE: CatalogState = {
  deviceId: undefined,
  engines: EMPTY_ENGINES,
  loading: false,
  error: null,
  ready: false,
};

export function useDevicePluginEngines(
  rawDeviceId?: string,
  active = false,
  enabled = true,
): UseDevicePluginEnginesResult {
  const deviceId = enabled ? rawDeviceId : undefined;
  const maker = useMobileMakerTransport(deviceId ?? '');
  const { connectionEpoch, status, recovering } = useDeviceLinkPeerRecovery(deviceId);
  const invalidationVersion = usePluginEngineInvalidationVersion(deviceId);
  const peerReady = !!deviceId && status === 'online' && !recovering;
  const [foreground, setForeground] = useState(() => AppState.currentState === 'active');
  const [scopeVersion, setScopeVersion] = useState(0);
  const [refreshToken, setRefreshToken] = useState(0);
  const [state, setState] = useState<CatalogState>(INITIAL_STATE);
  const epochRef = useRef(0);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => setForeground(next === 'active'));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    const bump = () => {
      epochRef.current += 1;
      setState(INITIAL_STATE);
      setScopeVersion((value) => value + 1);
    };
    const offOwner = subscribeMobileAuthOwner(bump);
    const offRelay = subscribeSelfHostedRelayRoute(bump);
    return () => {
      offOwner();
      offRelay();
    };
  }, []);

  useEffect(() => {
    if (!deviceId) {
      epochRef.current += 1;
      setState(INITIAL_STATE);
      return;
    }
    if (!peerReady) {
      epochRef.current += 1;
      setState((previous) => ({
        deviceId,
        engines: previous.deviceId === deviceId ? previous.engines : EMPTY_ENGINES,
        loading: false,
        error: null,
        ready: false,
      }));
      return;
    }
    if (!active || !foreground) return;

    const round = ++epochRef.current;
    const owner = getMobileAuthOwner();
    const relayKey = coldStartRelayKey(getActiveSelfHostedRelay());
    const relayGeneration = getSelfHostedRelayRouteGeneration();
    const isCurrent = () => (
      round === epochRef.current
      && isMobileAuthOwnerCurrent(owner)
      && coldStartRelayKey(getActiveSelfHostedRelay()) === relayKey
      && getSelfHostedRelayRouteGeneration() === relayGeneration
    );

    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const load = () => {
      if (!isCurrent()) return;
      setState((previous) => ({
        deviceId,
        engines: previous.deviceId === deviceId ? previous.engines : EMPTY_ENGINES,
        loading: true,
        error: null,
        ready: false,
      }));
      void maker.listPluginEngines().then(
        (engines) => {
          if (!isCurrent()) return;
          setState({
            deviceId,
            engines,
            loading: false,
            error: null,
            ready: true,
          });
        },
        (reason: unknown) => {
          if (!isCurrent()) return;
          if (isAutoRecoveringRemoteError(reason) && retries < MAX_PLUGIN_ENGINE_RECOVERY_ATTEMPTS) {
            const delay = connectionRecoverySyncRetryDelayMs(retries++);
            timer = setTimeout(load, delay);
            return;
          }
          setState((previous) => ({
            deviceId,
            engines: previous.deviceId === deviceId ? previous.engines : EMPTY_ENGINES,
            loading: false,
            error: formatRemoteError(reason),
            ready: false,
          }));
        },
      );
    };

    load();
    return () => {
      if (epochRef.current === round) epochRef.current += 1;
      clearTimeout(timer);
    };
  }, [active, connectionEpoch, deviceId, foreground, invalidationVersion, maker, peerReady, refreshToken, scopeVersion]);

  const refresh = useCallback(() => {
    setRefreshToken((value) => value + 1);
  }, []);

  if (!deviceId || state.deviceId !== deviceId) {
    return {
      engines: EMPTY_ENGINES,
      loading: !!deviceId && active && foreground && peerReady,
      error: null,
      ready: false,
      refresh,
    };
  }

  return {
    engines: state.engines,
    loading: state.loading,
    error: state.error,
    ready: state.ready,
    refresh,
  };
}
