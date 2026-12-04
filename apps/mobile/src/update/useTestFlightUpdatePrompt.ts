// TestFlight 专用外测包(0.999.0)应用内更新提示 hook。
//
// 仅在 iOS + IS_TESTFLIGHT_BUILD + APP_BINARY_VERSION === '0.999.0' + 非审核模式下工作；
// 所有 CN / Global 正式包(含苹果审核沙盒、App Store、自建包、Android)在入口即返回 no-op，
// 不订阅 AppState、不发起任何网络请求、不弹窗。

import { useCallback, useEffect, useRef } from 'react';
import { Alert, AppState, Linking, Platform } from 'react-native';
import * as Application from 'expo-application';
import { i18n } from '@/i18n';
import {
  APP_BINARY_VERSION,
  ENDPOINT_MANIFEST_BASE_URL,
  IS_TESTFLIGHT_BUILD,
  REVIEW_MODE,
} from '@/config/env';
import type { BundleUpdateCheckOutcome } from './manualUpdateCheck';
import {
  createTestFlightUpdateCoordinator,
  fetchTestFlightRelease,
  shouldCheckTestFlightUpdate,
  TESTFLIGHT_FALLBACK_URL,
  type TestFlightUpdateTarget,
} from './testFlightUpdate';

// 跨 hook 实例(启动/恢复与设置页)共享「稍后」防打扰状态，避免设置页点完稍后切回前台又弹。
let sessionDismissedBuildNumber = '';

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
        // fall through to alert
      }
    }
    Alert.alert(i18n.t('update.openInstallFailedTitle'), i18n.t('update.openInstallFailedBody'));
  }
}

export function promptTestFlightUpdate(
  target: TestFlightUpdateTarget,
  onDismiss?: () => void,
): void {
  const versionLabel = target.formalVersion
    ? `${target.formalVersion} (${target.buildNumber})`
    : target.buildNumber;
  const notes = target.releaseNotes?.trim();
  const message = [
    i18n.t('update.testFlightAvailableBody', { version: versionLabel }),
    notes ? i18n.t('update.releaseNotes', { notes }) : '',
  ].join('');

  Alert.alert(i18n.t('update.newVersionTitle'), message, [
    {
      text: i18n.t('update.later'),
      style: 'cancel',
      onPress: () => {
        sessionDismissedBuildNumber = target.buildNumber;
        onDismiss?.();
      },
    },
    {
      text: i18n.t('update.openTestFlight'),
      onPress: () => {
        void openTestFlightUpdate(target);
      },
    },
  ]);
}

interface Options {
  /** 启动及回到前台时自动检查(根布局传 true；设置页传 false，仅手动触发)。 */
  auto?: boolean;
  /** 启动期等 OTA 门就绪后再检查，避免热更即将 reload 时闪弹窗。 */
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
  const coordinatorRef = useRef<ReturnType<typeof createTestFlightUpdateCoordinator> | null>(null);

  if (!coordinatorRef.current) {
    coordinatorRef.current = createTestFlightUpdateCoordinator({
      enabled: gateEnabled,
      fetchLatest: () => fetchTestFlightRelease(ENDPOINT_MANIFEST_BASE_URL),
      getCurrentVersion: () => APP_BINARY_VERSION || null,
      getCurrentBuildNumber: () => Application.nativeBuildVersion ?? null,
      getLocale: () => i18n.language || '',
      onUpdateAvailable: (target, markDismissed) => {
        if (sessionDismissedBuildNumber === target.buildNumber && auto) {
          return;
        }
        promptTestFlightUpdate(target, markDismissed);
      },
      isCurrent: () => mountedRef.current,
    });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!auto || !enabled || !gateEnabled) return;
    void coordinatorRef.current?.runCheck('startup');

    let prevState = AppState.currentState;
    const subscription = AppState.addEventListener('change', (nextState) => {
      const resumed = prevState !== 'active' && nextState === 'active';
      prevState = nextState;
      if (resumed) {
        void coordinatorRef.current?.runCheck('resume');
      }
    });
    return () => subscription.remove();
  }, [auto, enabled, gateEnabled]);

  const checkNow = useCallback(async (): Promise<BundleUpdateCheckOutcome> => {
    if (!gateEnabled) return 'skipped';
    const coordinator = createTestFlightUpdateCoordinator({
      enabled: gateEnabled,
      fetchLatest: () => fetchTestFlightRelease(ENDPOINT_MANIFEST_BASE_URL),
      getCurrentVersion: () => APP_BINARY_VERSION || null,
      getCurrentBuildNumber: () => Application.nativeBuildVersion ?? null,
      getLocale: () => i18n.language || '',
      onUpdateAvailable: (target, markDismissed) => {
        promptTestFlightUpdate(target, markDismissed);
      },
      isCurrent: () => mountedRef.current,
    });
    const outcome = await coordinator.runCheck('manual');
    // 手动检查时如果 tf-release.json 拉取失败，不阻断后续 JS OTA 检查
    return outcome === 'error' ? 'up-to-date' : outcome;
  }, [gateEnabled]);

  return { enabled: gateEnabled, checkNow };
}
