import { useCallback, useEffect, useRef, useState } from 'react';

import { isTestFlightBuild } from '@/platform/appDistribution';
import { runStartupEndpointResolve } from './clientEndpointStartup';
import {
  BUILD_AUTH_REGION,
  DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL,
  ENDPOINT_MANIFEST_BASE_URL,
  resolveEnvFlag,
} from './env';
import {
  DEV_SERVER_ENVIRONMENT_SWITCH_ENABLED,
  buildDevServerEndpointStartupSteps,
  hydrateDevServerEnvironment,
  runDevServerEndpointStartupSteps,
  setDevServerEnvironment,
} from './devServerEnvironment';

export type StartupEndpointGateStatus = 'pending' | 'ready' | 'error';

export interface StartupEndpointGate {
  status: StartupEndpointGateStatus;
  reason: string | null;
  canResetToDev: boolean;
  resetToDev: () => void;
  retry: () => void;
}

export function useStartupEndpointGate(): StartupEndpointGate {
  const defaultEndpointGateEnabled =
    !__DEV__ || resolveEnvFlag(process.env.EXPO_PUBLIC_ENDPOINTS_CDN);
  const enabled =
    defaultEndpointGateEnabled || DEV_SERVER_ENVIRONMENT_SWITCH_ENABLED;
  const [status, setStatus] = useState<StartupEndpointGateStatus>(
    enabled ? 'pending' : 'ready',
  );
  const [reason, setReason] = useState<string | null>(null);
  const [canResetToDev, setCanResetToDev] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const running = useRef(false);

  useEffect(() => {
    if (!enabled || status === 'ready' || running.current) return;
    if (status === 'error') return;
    running.current = true;
    let cancelled = false;
    void (async () => {
      const environment = DEV_SERVER_ENVIRONMENT_SWITCH_ENABLED
        ? await hydrateDevServerEnvironment()
        : 'dev';
      const steps = buildDevServerEndpointStartupSteps({
        buildManifestBaseUrl: ENDPOINT_MANIFEST_BASE_URL,
        defaultEndpointGateEnabled,
        environment,
        releaseManifestBaseUrl: DEV_RELEASE_ENDPOINT_MANIFEST_BASE_URL,
        switchEnabled: DEV_SERVER_ENVIRONMENT_SWITCH_ENABLED,
      });
      return runDevServerEndpointStartupSteps(steps, (step) =>
        runStartupEndpointResolve({
          expectedRegion: BUILD_AUTH_REGION,
          manifestBaseUrl: step.manifestBaseUrl,
          preserveBuildReleaseMetadata: step.preserveBuildReleaseMetadata,
          resolveIsTestFlight: isTestFlightBuild,
        }),
      );
    })().then((outcome) => {
      running.current = false;
      if (cancelled) return;
      if (outcome.ok) {
        setCanResetToDev(false);
        setStatus('ready');
      } else {
        setReason(outcome.reason);
        setCanResetToDev(outcome.canResetToDev);
        setStatus('error');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [defaultEndpointGateEnabled, enabled, status, attempt]);

  const retry = useCallback(() => {
    setReason(null);
    setCanResetToDev(false);
    setStatus('pending');
    setAttempt((n) => n + 1);
  }, []);

  const resetToDev = useCallback(() => {
    if (running.current) return;
    running.current = true;
    setReason(null);
    setCanResetToDev(false);
    setStatus('pending');
    void setDevServerEnvironment('dev')
      .then(() => {
        running.current = false;
        setAttempt((n) => n + 1);
      })
      .catch(() => {
        running.current = false;
        setReason('environment-reset-failed');
        setCanResetToDev(true);
        setStatus('error');
      });
  }, []);

  return { status, reason, canResetToDev, resetToDev, retry };
}
