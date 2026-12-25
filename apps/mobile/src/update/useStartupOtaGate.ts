import { useEffect, useRef, useState } from 'react';
import * as Updates from 'expo-updates';
import { IS_OTA_SELFHOST, REVIEW_MODE } from '@/config/env';
import {
  runEmergencyOtaRecovery,
  runStartupOtaUpdate,
  type StartupOtaOutcome,
} from './startupOtaUpdate';
import type { UpdateChannel } from '@cindy/maker-shared/update-channel';
import { runSelfHostedOtaRequest, type OtaRequestClient } from './otaRequestCoordinator';
import {
  clearOtaReloadGuardIfLaunched,
  readOtaReloadGuard,
  recordOtaReload,
  shouldBlockOtaReload,
} from './otaReloadGuard';

export function markStartupOtaLaunchSuccess(): void {
  void clearOtaReloadGuardIfLaunched(Updates.updateId);
}

function logStartupOtaLaunch(outcome: StartupOtaOutcome): void {
  console.info(
    '[ota] startup gate',
    JSON.stringify({
      outcome,
      updateId: Updates.updateId,
      isEmbeddedLaunch: Updates.isEmbeddedLaunch,
      isEmergencyLaunch: Updates.isEmergencyLaunch,
      emergencyLaunchReason: Updates.emergencyLaunchReason,
      createdAt: Updates.createdAt?.toISOString() ?? null,
      runtimeVersion: Updates.runtimeVersion,
    }),
  );
}

export function useStartupOtaGate(channel: UpdateChannel = 'release'): boolean {
  const baseEnabled = IS_OTA_SELFHOST && !__DEV__ && Updates.isEnabled && !REVIEW_MODE;
  const [ready, setReady] = useState(!baseEnabled);
  const started = useRef(false);

  useEffect(() => {
    if (!baseEnabled) return;
    if (started.current) return;
    started.current = true;
    let cancelled = false;
    const otaDeps = (client: OtaRequestClient) => ({
      enabled: true,
      configureUpdateUrl: () => undefined,
      checkForUpdateAsync: client.checkForUpdateAsync,
      fetchUpdateAsync: client.fetchUpdateAsync,
      reloadAsync: client.reloadAsync,
      isEmergencyLaunch: () => Updates.isEmergencyLaunch,
      currentUpdateId: () => Updates.updateId,
      isReloadBlocked: async (targetUpdateId: string) =>
        shouldBlockOtaReload(await readOtaReloadGuard(), targetUpdateId),
      recordReload: recordOtaReload,
    });

    void runSelfHostedOtaRequest(
      channel,
      (client) => runStartupOtaUpdate(otaDeps(client)),
    ).then((outcome) => {
      logStartupOtaLaunch(outcome);
      if (outcome === 'emergency-launch') {
        void runSelfHostedOtaRequest(
          channel,
          (client) => runEmergencyOtaRecovery(otaDeps(client)),
        ).then((recovery) => {
          console.info('[ota] emergency recovery', JSON.stringify({ recovery }));
        }).catch(() => undefined);
      }
      if (!cancelled && outcome !== 'reloading') setReady(true);
    }).catch(() => {
      logStartupOtaLaunch('error');
      if (!cancelled) setReady(true);
    });
    return () => { cancelled = true; };
  }, [baseEnabled, channel]);

  return ready;
}
