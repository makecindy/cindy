import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import * as Updates from 'expo-updates';
import {
  APP_BINARY_VERSION,
  IS_OTA_SELFHOST,
  IS_TESTFLIGHT_BUILD,
  REVIEW_MODE,
} from '@/config/env';
import { shouldCheckBundleUpdate } from './bundleUpdate';
import { isGooglePlayInstallation } from './androidInstallSource';
import { fetchLatestRelease } from './fetchLatestRelease';
import { createResumeUpdateChecker } from './resumeUpdateCheck';
import { downloadAndroidBundleUpdate, promptBundleUpdate } from './useBundleUpdatePrompt';
import { resolveUpdateChannelForDevice } from './canaryChannelStore';
import { runSelfHostedOtaRequest } from './otaRequestCoordinator';
import { isDedicatedTestFlightBinary } from './testFlightUpdate';
import type { UpdateChannel } from '@cindy/maker-shared/update-channel';

export function useResumeUpdateCheck(
  channel: UpdateChannel = resolveUpdateChannelForDevice({
    defaultToBeta: isDedicatedTestFlightBinary({
      platform: Platform.OS,
      isTestFlightBuild: IS_TESTFLIGHT_BUILD,
      isReviewMode: REVIEW_MODE,
      appBinaryVersion: APP_BINARY_VERSION,
    }),
  }),
): void {
  const bundleCheckEnabled = shouldCheckBundleUpdate({
    isSelfHosted: IS_OTA_SELFHOST,
    isReviewMode: REVIEW_MODE,
    isTestFlightBuild: IS_TESTFLIGHT_BUILD,
    isGooglePlayInstallation: isGooglePlayInstallation(),
  });

  useEffect(() => {
    if (!IS_OTA_SELFHOST) return;
    if (REVIEW_MODE) return;

    let current = true;
    const checker = createResumeUpdateChecker({
      otaEnabled: IS_OTA_SELFHOST && !__DEV__ && Updates.isEnabled,
      withOtaClient: (operation) => runSelfHostedOtaRequest(channel, operation),
      checkForUpdateAsync: () => Updates.checkForUpdateAsync(),
      fetchUpdateAsync: () => Updates.fetchUpdateAsync(),
      bundleCheckEnabled,
      fetchLatest: () => fetchLatestRelease(
        Platform.OS === 'android' ? 'android' : 'ios',
        undefined,
        undefined,
        channel,
      ),
      getCurrentRuntimeVersion: () => Updates.runtimeVersion,
      getCurrentVersion: () => APP_BINARY_VERSION || null,
      onForcedUpdate: promptBundleUpdate,
      onAvailableUpdate: downloadAndroidBundleUpdate,
      now: () => Date.now(),
      isCurrent: () => current,
    });

    const subscription = AppState.addEventListener('change', (next) => {
      void checker.handleAppStateChange(next);
    });
    return () => {
      current = false;
      subscription.remove();
    };
  }, [bundleCheckEnabled, channel]);
}
