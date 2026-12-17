import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import * as Application from 'expo-application';
import * as Updates from 'expo-updates';
import { i18n } from '@/i18n';
import { APP_BINARY_VERSION, ENDPOINT_MANIFEST_BASE_URL } from '@/config/env';
import { fetchLatestRelease } from './fetchLatestRelease';
import { createForcedUpdateRechecker } from './forcedUpdateRecheck';
import {
  clearForcedUpdate,
  enterForcedUpdate,
  getForcedUpdateRevision,
  getForcedUpdateTarget,
} from './forcedUpdateStore';
import { resolveUpdateChannelForDevice } from './canaryChannelStore';
import { fetchTestFlightRelease } from './testFlightUpdate';
import { createTestFlightForcedRechecker } from './testFlightForcedUpdateRecheck';
import type { UpdateChannel } from '@cindy/maker-shared/update-channel';

const RECHECK_TICK_MS = 30_000;

export function useForcedUpdateRecheck(
  channel: UpdateChannel = resolveUpdateChannelForDevice(),
): void {
  useEffect(() => {
    let current = true;
    const isTestFlightForced = getForcedUpdateTarget()?.source === 'testflight';
    const rechecker = isTestFlightForced
      ? createTestFlightForcedRechecker({
          fetchLatest: () => fetchTestFlightRelease(ENDPOINT_MANIFEST_BASE_URL),
          getCurrentVersion: () => APP_BINARY_VERSION || null,
          getCurrentBuildNumber: () => Application.nativeBuildVersion ?? null,
          getCurrentRuntimeVersion: () => Updates.runtimeVersion,
          getLocale: () => i18n.language || '',
          onCleared: clearForcedUpdate,
          onStillForced: enterForcedUpdate,
          getRevision: getForcedUpdateRevision,
          getHeldTarget: getForcedUpdateTarget,
          now: () => Date.now(),
          isCurrent: () => current,
          getAppState: () => AppState.currentState ?? 'unknown',
        })
      : createForcedUpdateRechecker({
          fetchLatest: () => fetchLatestRelease(
            Platform.OS === 'android' ? 'android' : 'ios',
            undefined,
            undefined,
            channel,
          ),
          getCurrentRuntimeVersion: () => Updates.runtimeVersion,
          getCurrentVersion: () => APP_BINARY_VERSION || null,
          onCleared: clearForcedUpdate,
          onStillForced: enterForcedUpdate,
          getRevision: getForcedUpdateRevision,
          getHeldTarget: getForcedUpdateTarget,
          now: () => Date.now(),
          isCurrent: () => current,
          getAppState: () => AppState.currentState ?? "unknown",
        });

    const subscription = AppState.addEventListener('change', (next) => {
      void rechecker.handleAppStateChange(next);
    });
    const timer = setInterval(() => {
      if (AppState.currentState !== 'active') return;
      void rechecker.handleTick();
    }, RECHECK_TICK_MS);
    return () => {
      current = false;
      subscription.remove();
      clearInterval(timer);
    };
  }, [channel]);
}
