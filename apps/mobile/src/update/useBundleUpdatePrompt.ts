import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Linking, Platform } from 'react-native';
import * as Application from 'expo-application';
import * as Updates from 'expo-updates';
import { i18n } from '@/i18n';
import {
  APP_BINARY_VERSION,
  DESKTOP_PACKAGE_VERSION,
  ENDPOINT_MANIFEST_BASE_URL,
  IS_OTA_SELFHOST,
  IS_TESTFLIGHT_BUILD,
  REVIEW_MODE,
} from '@/config/env';
import { fetchLatestRelease } from './fetchLatestRelease';
import { androidInstaller } from './androidInstaller';
import { isGooglePlayInstallation } from './androidInstallSource';
import {
  evaluateBundleUpdate,
  preferredInstallUrl,
  shouldCheckBundleUpdate,
} from './bundleUpdate';
import type { BundleUpdateCheckOutcome } from './manualUpdateCheck';
import { enterForcedUpdate } from './forcedUpdateStore';
import { resolveUpdateChannelForDevice } from './canaryChannelStore';
import { mobileUpdateNoticeStore } from './mobileUpdateNoticeStore';
import type { UpdateChannel } from '@cindy/maker-shared/update-channel';

type CheckState = 'idle' | 'checking' | 'up-to-date' | 'update-available' | 'error';

interface Options {
  auto?: boolean;
  notifyWhenUpToDate?: boolean;
  channel?: UpdateChannel;
}

async function openInstall(url: string): Promise<void> {
  try {
    await Linking.openURL(url);
    if (url.startsWith('itms-services://')) {
      Alert.alert(i18n.t('update.installHintTitle'), i18n.t('update.installHintBody'));
    }
  } catch {
    Alert.alert(i18n.t('update.openInstallFailedTitle'), i18n.t(
      Platform.OS === 'android' ? 'update.android.browserFailed' : 'update.openInstallFailedBody',
    ));
  }
}

async function openGooglePlay(packageName: string): Promise<void> {
  const id = encodeURIComponent(packageName);
  try {
    await Linking.openURL(`market://details?id=${id}`);
  } catch {
    await openInstall(`https://play.google.com/store/apps/details?id=${id}`);
  }
}

type BundleInstallTarget = {
  version?: string;
  itmsUrl?: string;
  installUrl?: string;
  releaseNotes?: string;
  noticeVersion?: string;
};

function startAndroidInstall(target: BundleInstallTarget, confirm: boolean, automatic = false): boolean {
  if (Platform.OS !== 'android' || isGooglePlayInstallation() || !target.version || !target.installUrl) return false;
  const releaseNotes = target.releaseNotes?.trim();
  const noticeVersion = target.noticeVersion?.trim();
  return androidInstaller.start({
    version: target.version,
    installUrl: target.installUrl,
    ...(releaseNotes ? { releaseNotes } : {}),
    ...(noticeVersion ? { noticeVersion } : {}),
  }, { confirm, ...(automatic ? { automatic: true } : {}) });
}

export function downloadAndroidBundleUpdate(evaluation: ReturnType<typeof evaluateBundleUpdate>): void {
  if (evaluation.target && !evaluation.forced) startAndroidInstall(evaluation.target, true, true);
}

export function openBundleInstall(target: BundleInstallTarget): void {
  if (Platform.OS === 'android' && isGooglePlayInstallation()) {
    const packageName = Application.applicationId;
    if (packageName) void openGooglePlay(packageName);
    return;
  }
  if (startAndroidInstall(target, false)) return;
  const url = preferredInstallUrl(target);
  if (url) void openInstall(url);
}

export function promptBundleUpdate(evaluation: ReturnType<typeof evaluateBundleUpdate>, automatic = false): void {
  if (!evaluation.target) return;
  const url = preferredInstallUrl(evaluation.target);
  if (!url) return;

  if (evaluation.forced) {
    enterForcedUpdate(evaluation.target);
    return;
  }
  if (startAndroidInstall(evaluation.target, true, automatic)) return;

  const target = evaluation.target;
  mobileUpdateNoticeStore.showBundleUpdate({
    version: target.version,
    currentVersion: APP_BINARY_VERSION || '',
    preferredUrl: url,
    fallbackNotes: target.releaseNotes?.trim(),
    noticeVersion: target.noticeVersion,
    cdnBaseUrl: ENDPOINT_MANIFEST_BASE_URL || '',
    currentDesktopVersion: DESKTOP_PACKAGE_VERSION || '',
    locale: i18n.language || '',
    onUpdate: () => openBundleInstall(target),
  });
}

export function useBundleUpdatePrompt({
  auto = true,
  notifyWhenUpToDate = false,
  channel = resolveUpdateChannelForDevice(),
}: Options = {}) {
  const [state, setState] = useState<CheckState>('idle');
  const bundleCheckEnabled = shouldCheckBundleUpdate({
    isSelfHosted: IS_OTA_SELFHOST,
    isReviewMode: REVIEW_MODE,
    isTestFlightBuild: IS_TESTFLIGHT_BUILD,
    isGooglePlayInstallation: isGooglePlayInstallation(),
  });
  const inFlightChannels = useRef(new Set<UpdateChannel>());
  const channelEpochRef = useRef(0);
  const previousChannelRef = useRef(channel);
  if (previousChannelRef.current !== channel) {
    previousChannelRef.current = channel;
    channelEpochRef.current += 1;
  }

  const checkNow = useCallback(async (): Promise<BundleUpdateCheckOutcome> => {
    if (!bundleCheckEnabled) return 'skipped';
    if (inFlightChannels.current.has(channel)) return 'busy';
    inFlightChannels.current.add(channel);
    const requestEpoch = channelEpochRef.current;
    setState('checking');
    try {
      const latest = await fetchLatestRelease(
        Platform.OS === 'android' ? 'android' : 'ios',
        undefined,
        undefined,
        channel,
      );
      if (requestEpoch !== channelEpochRef.current) return 'skipped';
      const evaluation = evaluateBundleUpdate({
        currentRuntimeVersion: Updates.runtimeVersion,
        currentVersion: APP_BINARY_VERSION || null,
        latest,
      });
      if (evaluation.needsUpdate) {
        setState('update-available');
        promptBundleUpdate(evaluation, auto);
        return 'update-available';
      } else {
        setState('up-to-date');
        if (notifyWhenUpToDate) Alert.alert(i18n.t('update.upToDateTitle'), i18n.t('update.upToDateBody'));
        return 'up-to-date';
      }
    } catch {
      if (requestEpoch !== channelEpochRef.current) return 'skipped';
      setState('error');
      if (notifyWhenUpToDate) Alert.alert(i18n.t('update.checkFailedTitle'), i18n.t('update.checkFailedBody'));
      return 'error';
    } finally {
      inFlightChannels.current.delete(channel);
    }
  }, [auto, bundleCheckEnabled, channel, notifyWhenUpToDate]);

  useEffect(() => {
    if (!auto || !bundleCheckEnabled) return;
    void checkNow();
    return () => {
      channelEpochRef.current += 1;
      androidInstaller.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto, bundleCheckEnabled, channel]);

  return { state, checkNow };
}
