import { useCallback, useEffect, useRef } from 'react';
import { Alert, AppState, Linking, Platform } from 'react-native';
import * as Application from 'expo-application';
import * as Updates from 'expo-updates';
import { i18n } from '@/i18n';
import {
  APP_BINARY_VERSION,
  DESKTOP_PACKAGE_VERSION,
  ENDPOINT_MANIFEST_BASE_URL,
  IS_TESTFLIGHT_BUILD,
  MOBILE_VISUAL_MOCK_ENABLED,
  REVIEW_MODE,
} from '@/config/env';
import type { BundleUpdateCheckOutcome } from './manualUpdateCheck';
import { enterForcedUpdate, type ForcedUpdateTarget } from './forcedUpdateStore';
import { mobileUpdateNoticeStore } from './mobileUpdateNoticeStore';
import {
  createTestFlightUpdateCoordinator,
  DEDICATED_TESTFLIGHT_VERSION,
  evaluateTestFlightUpdate,
  fetchTestFlightRelease,
  shouldCheckTestFlightUpdate,
  TESTFLIGHT_FALLBACK_URL,
  type TestFlightUpdateTarget,
} from './testFlightUpdate';
import {
  readDismissedTestFlightBuild,
  writeDismissedTestFlightBuild,
} from './testFlightUpdateStorage';
import { testFlightUpdateStore } from './testFlightUpdateStore';

let sharedCoordinator: ReturnType<typeof createTestFlightUpdateCoordinator> | null = null;

export function toForcedTestFlightTarget(target: TestFlightUpdateTarget): ForcedUpdateTarget {
  return {
    version: target.formalVersion ?? target.tfVersion,
    runtimeVersion: target.runtimeVersion ?? '',
    installUrl: target.testflightUrl,
    itmsUrl: '',
    releaseNotes: target.releaseNotes,
    source: 'testflight',
    buildNumber: target.buildNumber,
  };
}

export function dismissTestFlightUpdate(buildNumber?: string): void {
  const targetBuild = buildNumber ?? testFlightUpdateStore.getSnapshot().available?.buildNumber;
  if (!targetBuild) return;
  testFlightUpdateStore.dismiss(targetBuild);
  sharedCoordinator?.markDismissed(targetBuild);
}

function getSharedTestFlightCoordinator(): ReturnType<typeof createTestFlightUpdateCoordinator> {
  if (!sharedCoordinator) {
    sharedCoordinator = createTestFlightUpdateCoordinator({
      enabled: true,
      fetchLatest: () => fetchTestFlightRelease(ENDPOINT_MANIFEST_BASE_URL),
      getCurrentVersion: () => APP_BINARY_VERSION || null,
      getCurrentBuildNumber: () => Application.nativeBuildVersion ?? null,
      getCurrentRuntimeVersion: () => Updates.runtimeVersion,
      getLocale: () => i18n.language || '',
      getDismissedBuildNumber: () => testFlightUpdateStore.getSnapshot().dismissedBuildNumber,
      readDismissedBuildNumber: readDismissedTestFlightBuild,
      writeDismissedBuildNumber: writeDismissedTestFlightBuild,
      onStateChange: ({ evaluation, dismissedBuildNumber }) => {
        testFlightUpdateStore.applyEvaluation(evaluation, dismissedBuildNumber);
      },
      onForcedUpdate: (target) => {
        enterForcedUpdate(toForcedTestFlightTarget(target));
      },
      onUpdateAvailable: (target, markDismissed) => {
        promptTestFlightUpdate(target, () => {
          markDismissed();
          testFlightUpdateStore.dismiss(target.buildNumber);
        });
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
    nativeShellChanged: target.nativeShellChanged,
    testflightUrl: target.testflightUrl,
    fallbackNotes: target.releaseNotes?.trim(),
    noticeVersion: target.noticeVersion,
    cdnBaseUrl: ENDPOINT_MANIFEST_BASE_URL || '',
    currentDesktopVersion: DESKTOP_PACKAGE_VERSION || '',
    locale: i18n.language || '',
    onUpdate: () => {
      void openTestFlightUpdate(target);
    },
    onDismiss: onDismiss ?? (() => {
      dismissTestFlightUpdate(target.buildNumber);
    }),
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

function applyVisualMockTestFlightUrl(url: string | null | undefined): void {
  if (!MOBILE_VISUAL_MOCK_ENABLED || !url) return;
  const queryIndex = url.indexOf('?');
  if (queryIndex < 0) return;
  const params = new URLSearchParams(url.slice(queryIndex + 1));
  const mode = params.get('visualTestFlightUpdate');
  if (!mode) return;
  if (mode === 'clear') {
    testFlightUpdateStore.resetForTest();
    return;
  }
  const sameRuntime = mode === 'silent';
  const evaluation = evaluateTestFlightUpdate({
    currentVersion: DEDICATED_TESTFLIGHT_VERSION,
    currentBuildNumber: '2026120701',
    currentRuntimeVersion: 'visual-mock-rt-1',
    locale: i18n.language || 'zh-CN',
    latest: {
      tfVersion: DEDICATED_TESTFLIGHT_VERSION,
      buildNumber: '2026120901',
      formalVersion: '0.1.57',
      runtimeVersion: sameRuntime ? 'visual-mock-rt-1' : 'visual-mock-rt-2',
      testflightUrl: 'https://testflight.apple.com/join/Nt5eWFqx',
      releaseNotesByLocale: {
        'zh-Hans': '• 修复 iOS 端滚动列表、语音输入与语音通话稳定性问题\n• 新增原生音频与通知适配能力，建议前往 TestFlight 更新整包',
        'en-US': '• Improved iOS list scrolling, voice input, and call stability\n• Includes native audio and notification updates via TestFlight',
      },
    },
  });
  testFlightUpdateStore.resetForTest();
  testFlightUpdateStore.applyEvaluation(evaluation, null);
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
    if (!auto || !MOBILE_VISUAL_MOCK_ENABLED) return;
    void Linking.getInitialURL().then(applyVisualMockTestFlightUrl).catch(() => undefined);
    const subscription = Linking.addEventListener('url', (event) => {
      applyVisualMockTestFlightUrl(event.url);
    });
    return () => subscription.remove();
  }, [auto]);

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
