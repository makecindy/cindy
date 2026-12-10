import { useCallback, useEffect, useRef } from 'react';
import { Alert, AppState, Linking, Platform } from 'react-native';
import * as Application from 'expo-application';
import { i18n } from '@/i18n';
import {
  APP_BINARY_VERSION,
  DESKTOP_PACKAGE_VERSION,
  ENDPOINT_MANIFEST_BASE_URL,
  IS_TESTFLIGHT_BUILD,
  REVIEW_MODE,
} from '@/config/env';
import type { BundleUpdateCheckOutcome } from './manualUpdateCheck';
import { mobileUpdateNoticeStore } from './mobileUpdateNoticeStore';
import {
  createTestFlightUpdateCoordinator,
  fetchTestFlightRelease,
  shouldCheckTestFlightUpdate,
  TESTFLIGHT_FALLBACK_URL,
  type TestFlightUpdateTarget,
} from './testFlightUpdate';

let sharedCoordinator: ReturnType<typeof createTestFlightUpdateCoordinator> | null = null;

function getSharedTestFlightCoordinator(): ReturnType<typeof createTestFlightUpdateCoordinator> {
  if (!sharedCoordinator) {
    sharedCoordinator = createTestFlightUpdateCoordinator({
      enabled: true,
      fetchLatest: () => fetchTestFlightRelease(ENDPOINT_MANIFEST_BASE_URL),
      getCurrentVersion: () => APP_BINARY_VERSION || null,
      getCurrentBuildNumber: () => Application.nativeBuildVersion ?? null,
      getLocale: () => i18n.language || '',
      onUpdateAvailable: (target, markDismissed) => {
        promptTestFlightUpdate(target, markDismissed);
      },
    });
  }
  return sharedCoordinator;
}

export async function openTestFlightUpdate(target: TestFlightUpdateTarget): Promise<void> {
  const primaryUrl = target.testflightUrl || TESTFLIGHT_FALLBACK_URL;
  try {
    await Linking.openURL(primaryUrl);
    return;
  } catch {
    if (primaryUrl !== TESTFLIGHT_FALLBACK_URL) {
      try {
        await Linking.openURL(TESTFLIGHT_FALLBACK_URL);
        return;
      } catch {
      }
    }
    Alert.alert(i18n.t('update.openInstallFailedTitle'), i18n.t('update.openInstallFailedBody'));
  }
}

export function promptTestFlightUpdate(
  target: TestFlightUpdateTarget,
  onDismiss?: () => void,
): void {
  mobileUpdateNoticeStore.showTestFlightUpdate({
    tfVersion: target.tfVersion,
    buildNumber: target.buildNumber,
    formalVersion: target.formalVersion,
    currentBuildNumber: Application.nativeBuildVersion ?? undefined,
    testflightUrl: target.testflightUrl,
    fallbackNotes: target.releaseNotes?.trim(),
    noticeVersion: target.noticeVersion,
    cdnBaseUrl: ENDPOINT_MANIFEST_BASE_URL || '',
    currentDesktopVersion: DESKTOP_PACKAGE_VERSION || '',
    locale: i18n.language || '',
    onUpdate: () => {
      void openTestFlightUpdate(target);
    },
    onDismiss,
  });
}

interface Options {
  auto?: boolean;
  enabled?: boolean;
}

export function isDedicatedTestFlightUpdateEnabled(): boolean {
  return shouldCheckTestFlightUpdate({
    platform: Platform.OS,
    isTestFlightBuild: IS_TESTFLIGHT_BUILD,
    isReviewMode: REVIEW_MODE,
    appBinaryVersion: APP_BINARY_VERSION,
    cdnBaseUrl: ENDPOINT_MANIFEST_BASE_URL,
  });
}

export function useTestFlightUpdatePrompt({
  auto = false,
  enabled = true,
}: Options = {}) {
  const gateEnabled = isDedicatedTestFlightUpdateEnabled();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!auto || !enabled || !gateEnabled) return;
    const coordinator = getSharedTestFlightCoordinator();
    const isCurrent = () => mountedRef.current;
    void coordinator.runCheck('startup', { isCurrent });

    let prevState = AppState.currentState;
    const subscription = AppState.addEventListener('change', (nextState) => {
      const resumed = prevState !== 'active' && nextState === 'active';
      prevState = nextState;
      if (resumed) {
        void coordinator.runCheck('resume', { isCurrent });
      }
    });
    return () => subscription.remove();
  }, [auto, enabled, gateEnabled]);

  const checkNow = useCallback(async (): Promise<BundleUpdateCheckOutcome> => {
    if (!gateEnabled) return 'skipped';
    return await getSharedTestFlightCoordinator().runCheck('manual', {
      isCurrent: () => mountedRef.current,
    });
  }, [gateEnabled]);

  return { enabled: gateEnabled, checkNow };
}
