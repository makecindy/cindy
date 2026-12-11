import * as Updates from 'expo-updates';
import { useUpdates } from 'expo-updates';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Platform, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  officialCommunityGroupDeepLink,
  officialCommunityGroupShareUrl,
} from '@cindy/maker-shared/official-community-group';
import { useAuth } from '@/auth/AuthContext';
import { receiveChatInviteLink } from '@/chat/chatInviteIntent';
import {
  clearAnalyticsEnabledOverride,
  getAnalyticsConsentState,
  hydrateAnalyticsConsent,
  setAnalyticsEnabled,
  subscribeAnalyticsConsent,
} from '@/analytics/analyticsConsentStore';
import { initMobileTapdb, setTapdbUser, stopMobileTapdbReporting } from '@/analytics/mobileTapdb';
import { Text } from '@/components/AppText';
import {
  APP_BINARY_VERSION,
  AUTH_REGION,
  DESKTOP_PACKAGE_VERSION,
  ENDPOINT_MANIFEST_BASE_URL,
  IS_OTA_SELFHOST,
  IS_TESTFLIGHT_BUILD,
  REVIEW_MODE,
} from '@/config/env';
import { LEGAL_LINKS } from '@/config/legalLinks';
import { useLocale } from '@/i18n/useLocale';
import {
  resolveMobileDownloadPageUrl,
  shouldShowIosBetaWebsiteHint,
} from '@/settings/betaPreviewHint';
import { AutoDiagnosticsGroup } from '@/settings/AutoDiagnosticsGroup';
import { SettingsSubpage } from '@/settings/SettingsSubpage';
import {
  ActionInfoRow,
  InfoRow,
  SettingsGroup,
  SettingsSwitchRow,
  useSettingsRowStyles,
} from '@/session/SettingsGroupRows';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { isGooglePlayInstallation } from '@/update/androidInstallSource';
import { shouldCheckBundleUpdate } from '@/update/bundleUpdate';
import {
  manualUpdateCheckMessage,
  runManualUpdateCheck,
  type ManualUpdateCheckOutcome,
} from '@/update/manualUpdateCheck';
import { mobileUpdateNoticeStore } from '@/update/mobileUpdateNoticeStore';
import { runSelfHostedOtaRequest } from '@/update/otaRequestCoordinator';
import {
  reconcileTestFlightManualOutcome,
  type TestFlightCheckOutcome,
} from '@/update/testFlightUpdate';
import { useTestFlightUpdateState } from '@/update/testFlightUpdateStore';
import { TestFlightUpdateBadge } from '@/update/TestFlightUpdateIndicators';
import { hasPrivacyConsent } from '@/update/updateConsentGate';
import { useBetaChannel } from '@/update/useBetaChannel';
import { useBundleUpdatePrompt } from '@/update/useBundleUpdatePrompt';
import {
  promptTestFlightUpdate,
  useTestFlightUpdatePrompt,
} from '@/update/useTestFlightUpdatePrompt';
import { useUpdateChannelGate } from '@/update/useUpdateChannelGate';
import { useGuardedPush } from '@/utils/useGuardedPush';

type UpdatePhase = 'idle' | 'checking' | 'downloading' | 'uptodate' | 'error';

export default function AboutSettingsScreen() {
  const styles = useThemedStyles(makeStyles);
  const rowStyles = useSettingsRowStyles();
  const push = useGuardedPush();
  const auth = useAuth();
  const { t } = useTranslation();
  const { effectiveLocale } = useLocale();
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>('idle');
  const [updateOutcome, setUpdateOutcome] = useState<ManualUpdateCheckOutcome | null>(null);
  const [analyticsEnabled, setAnalyticsEnabledState] = useState(true);
  const [analyticsCustomized, setAnalyticsCustomized] = useState(false);
  const [analyticsBusy, setAnalyticsBusy] = useState(false);
  const [analyticsReady, setAnalyticsReady] = useState(false);
  const [analyticsMessage, setAnalyticsMessage] = useState<string | null>(null);
  const { enabled: betaEnabled, ready: betaReady } = useBetaChannel();
  const showBetaBadge = betaReady && betaEnabled;
  const updateCheckInFlightRef = useRef(false);

  const appVersion = APP_BINARY_VERSION || '0.0.0';
  const updatesEnabled = Updates.isEnabled;
  const { currentlyRunning } = useUpdates();
  const updateChannel = useUpdateChannelGate(IS_OTA_SELFHOST);
  const { checkNow: checkBundleUpdate } = useBundleUpdatePrompt({
    auto: false,
    channel: updateChannel.channel,
  });
  const {
    enabled: tfUpdateCheckEnabled,
    checkNow: checkTestFlightUpdate,
  } = useTestFlightUpdatePrompt({ auto: false });
  const tfUpdateState = useTestFlightUpdateState();
  const tfAvailableTarget = tfUpdateState.available;
  const playManagedUpdates = Platform.OS === 'android' && isGooglePlayInstallation();
  const bundleCheckEnabled = shouldCheckBundleUpdate({
    isSelfHosted: IS_OTA_SELFHOST,
    isReviewMode: REVIEW_MODE,
    isTestFlightBuild: IS_TESTFLIGHT_BUILD,
    isGooglePlayInstallation: playManagedUpdates,
  });
  const updateCheckEnabled = bundleCheckEnabled || updatesEnabled;
  const manualUpdateCheckAvailable = updateCheckEnabled || tfUpdateCheckEnabled;
  const updateMessage = useMemo(
    () => updateOutcome && manualUpdateCheckMessage(updateOutcome, {
      isTestFlightBuild: IS_TESTFLIGHT_BUILD,
      isGooglePlayInstallation: playManagedUpdates,
      t,
    }),
    [playManagedUpdates, t, updateOutcome],
  );

  const openPrivacyPolicy = useCallback(() => {
    void Linking.openURL(LEGAL_LINKS.privacyPolicy).catch(() => undefined);
  }, []);

  const openUserAgreement = useCallback(() => {
    void Linking.openURL(LEGAL_LINKS.termsOfService).catch(() => undefined);
  }, []);

  const checkForUpdate = useCallback(async () => {
    if (REVIEW_MODE || !manualUpdateCheckAvailable || updateCheckInFlightRef.current) return;
    updateCheckInFlightRef.current = true;
    setUpdateOutcome(null);
    try {
      let tfOutcome: TestFlightCheckOutcome = 'skipped';
      if (tfUpdateCheckEnabled) {
        setUpdatePhase('checking');
        tfOutcome = await checkTestFlightUpdate();
        if (tfOutcome === 'update-available') {
          setUpdateOutcome({ kind: 'bundle-update-available' });
          setUpdatePhase('idle');
          return;
        }
        if (tfOutcome === 'busy') {
          setUpdateOutcome({ kind: 'busy' });
          setUpdatePhase('idle');
          return;
        }
      }
      const manualOutcome = await runManualUpdateCheck({
        checkBundleUpdate: bundleCheckEnabled ? checkBundleUpdate : undefined,
        otaEnabled: updatesEnabled,
        ...(IS_OTA_SELFHOST
          ? {
              withOtaClient: (operation) => runSelfHostedOtaRequest(
                updateChannel.channel,
                operation,
              ),
            }
          : { isConsented: hasPrivacyConsent }),
        checkOtaUpdate: () => Updates.checkForUpdateAsync(),
        fetchOtaUpdate: () => Updates.fetchUpdateAsync(),
        reload: () => Updates.reloadAsync(),
        isEmergencyLaunch: () => currentlyRunning.isEmergencyLaunch,
        onPhase: (phase) => setUpdatePhase(phase),
      });
      const outcome = reconcileTestFlightManualOutcome(tfOutcome, manualOutcome);
      setUpdateOutcome(outcome);
      if (outcome.kind === 'bundle-update-available') {
        setUpdatePhase('idle');
      } else if (outcome.kind === 'up-to-date') {
        setUpdatePhase('uptodate');
      } else if (outcome.kind === 'ota-unavailable') {
        setUpdatePhase('uptodate');
      } else if (outcome.kind === 'reloading') {
        setUpdatePhase('downloading');
      } else if (outcome.kind === 'restart-required') {
        setUpdatePhase('uptodate');
      } else if (outcome.kind === 'busy') {
        setUpdatePhase('idle');
      } else {
        setUpdatePhase('error');
      }
    } finally {
      updateCheckInFlightRef.current = false;
    }
  }, [
    bundleCheckEnabled,
    checkBundleUpdate,
    checkTestFlightUpdate,
    currentlyRunning.isEmergencyLaunch,
    manualUpdateCheckAvailable,
    t,
    tfUpdateCheckEnabled,
    updateChannel.channel,
    updatesEnabled,
  ]);

  useEffect(() => {
    let cancelled = false;
    const sync = () => {
      if (cancelled) return;
      const snapshot = getAnalyticsConsentState();
      setAnalyticsEnabledState(snapshot.enabled);
      setAnalyticsCustomized(snapshot.enabledCustomized);
    };
    void hydrateAnalyticsConsent()
      .then(sync)
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setAnalyticsReady(true);
      });
    const unsubscribe = subscribeAnalyticsConsent(sync);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  const resumeAnalyticsReporting = useCallback(async () => {
    const status = await initMobileTapdb();
    if (!status.ok) return;
    await setTapdbUser(auth.user?.tapdbUsageAlias);
  }, [auth.user?.id]);

  const toggleAnalytics = useCallback(async () => {
    if (analyticsBusy) return;
    setAnalyticsBusy(true);
    setAnalyticsMessage(null);
    try {
      await hydrateAnalyticsConsent();
      const next = !getAnalyticsConsentState().enabled;
      if (!next) await stopMobileTapdbReporting();
      await setAnalyticsEnabled(next);
      if (next) await resumeAnalyticsReporting();
    } catch {
      setAnalyticsMessage(t('settings.legal.analyticsSaveFailed'));
    } finally {
      setAnalyticsBusy(false);
    }
  }, [analyticsBusy, resumeAnalyticsReporting, t]);

  const resetAnalytics = useCallback(async () => {
    if (analyticsBusy) return;
    setAnalyticsBusy(true);
    setAnalyticsMessage(null);
    try {
      await clearAnalyticsEnabledOverride();
      if (getAnalyticsConsentState().enabled) await resumeAnalyticsReporting();
      else await stopMobileTapdbReporting();
    } catch {
      setAnalyticsMessage(t('settings.legal.analyticsSaveFailed'));
    } finally {
      setAnalyticsBusy(false);
    }
  }, [analyticsBusy, resumeAnalyticsReporting, t]);

  const updateBusy = updatePhase === 'checking' || updatePhase === 'downloading';
  const updateActionLabel = t(
    IS_TESTFLIGHT_BUILD || playManagedUpdates
      ? 'settings.version.testFlightCheckAction'
      : 'settings.version.checkAction',
  );
  const updateMethodHint = IS_TESTFLIGHT_BUILD
    ? t('settings.version.testFlightUpdateManaged')
    : playManagedUpdates
      ? t('settings.version.googlePlayUpdateManaged')
      : REVIEW_MODE
        ? null
        : updatesEnabled
          ? t('settings.version.updateMethodInApp')
          : bundleCheckEnabled
            ? t('settings.version.updateMethodPackage')
            : t('settings.version.updateMethodUnavailable');
  const showUpdateCheck = !REVIEW_MODE && updateCheckEnabled;
  const showManualUpdateCheck = showUpdateCheck || (!REVIEW_MODE && tfUpdateCheckEnabled);
  const showReleaseNotes = !REVIEW_MODE && IS_OTA_SELFHOST && Boolean(ENDPOINT_MANIFEST_BASE_URL);
  const openReleaseNotes = useCallback(() => {
    if (!showReleaseNotes) return;
    mobileUpdateNoticeStore.openChangelog({
      cdnBaseUrl: ENDPOINT_MANIFEST_BASE_URL,
      locale: effectiveLocale,
    });
  }, [effectiveLocale, showReleaseNotes]);
  const showIosBetaWebsiteHint = shouldShowIosBetaWebsiteHint({
    platform: Platform.OS,
    isReviewMode: REVIEW_MODE,
    isTestFlightBuild: IS_TESTFLIGHT_BUILD,
  });
  const openIosBetaWebsite = useCallback(() => {
    void Linking.openURL(resolveMobileDownloadPageUrl()).catch(() => undefined);
  }, []);
  const openOfficialGroup = useCallback(() => {
    if (auth.isAuthenticated) {
      receiveChatInviteLink(officialCommunityGroupDeepLink(AUTH_REGION));
      return;
    }
    void Linking.openURL(officialCommunityGroupShareUrl(AUTH_REGION)).catch(() => undefined);
  }, [auth.isAuthenticated]);

  const openDeveloperSettings = useCallback(() => {
    push('/settings/developer');
  }, [push]);
  return (
    <SettingsSubpage testID="settings.about" title={t('settings.aboutCindy.title')}>
      <SettingsGroup
        footer={updateMethodHint}
        footerAction={showIosBetaWebsiteHint ? {
          accessibilityLabel: t('settings.version.tryBetaHintAccessibility'),
          accessibilityRole: 'link',
          label: t('settings.version.tryBetaHint'),
          onPress: openIosBetaWebsite,
          testID: 'settings.version.betaWebsiteHint',
        } : null}
        footerTestID="settings.updateMethod"
        messages={[updateMessage ? { text: updateMessage, testID: 'settings.updateMessage' } : null]}
        testID="settings.version"
        title={t('settings.version.sectionTitle')}
      >
        <View key="current-version" style={rowStyles.row}>
          <View style={rowStyles.rowLine}>
            <Text style={rowStyles.rowLabel}>{t('settings.version.currentLabel')}</Text>
            {showBetaBadge ? (
              <View style={styles.betaChannelBadge} testID="settings.betaChannelBadge">
                <Text style={styles.betaChannelBadgeText}>{t('settings.betaChannel.badge')}</Text>
              </View>
            ) : null}
            <Text style={rowStyles.rowValue} numberOfLines={1} testID="settings.appVersion">{appVersion}</Text>
          </View>
        </View>
        {IS_OTA_SELFHOST && DESKTOP_PACKAGE_VERSION ? (
          <InfoRow
            key="desktop-version"
            label={t('settings.version.pairedDesktopLabel')}
            testID="settings.desktopVersion"
            value={DESKTOP_PACKAGE_VERSION}
          />
        ) : null}
        {tfAvailableTarget ? (
          <ActionInfoRow
            accessibilityLabel={`${t('update.testFlight.drawerTitle')}, ${tfAvailableTarget.formalVersion ?? tfAvailableTarget.buildNumber}`}
            key="testflight-update"
            label={t('update.testFlight.drawerTitle')}
            onPress={() => promptTestFlightUpdate(tfAvailableTarget)}
            testID="settings.testFlightUpdateRow"
            trailing={<TestFlightUpdateBadge />}
            value={tfAvailableTarget.formalVersion ?? tfAvailableTarget.buildNumber}
          />
        ) : null}
        {showManualUpdateCheck ? (
          <ActionInfoRow
            accessibilityLabel={updateBusy
              ? t(
                IS_TESTFLIGHT_BUILD || playManagedUpdates
                  ? 'settings.version.testFlightCheckingAccessibility'
                  : 'settings.version.checkingAccessibility',
              )
              : updateActionLabel}
            chevron={false}
            disabled={updateBusy}
            key="check-update"
            label={updateActionLabel}
            onPress={() => void checkForUpdate()}
            testID="settings.checkUpdateButton"
            value={updateBusy ? t('settings.version.checking') : ''}
          />
        ) : null}
        {showReleaseNotes ? (
          <ActionInfoRow
            accessibilityLabel={t('settings.version.releaseNotesAction')}
            key="release-notes"
            label={t('settings.version.releaseNotesAction')}
            onPress={openReleaseNotes}
            testID="settings.releaseNotesButton"
          />
        ) : null}
      </SettingsGroup>

      {!REVIEW_MODE ? (
        <SettingsGroup
          footer={t('settings.community.officialGroupHint')}
          testID="settings.communityGroup"
          title={t('settings.community.sectionTitle')}
        >
          <ActionInfoRow
            accessibilityLabel={t('settings.community.officialGroupLabel')}
            key="official-group"
            label={t('settings.community.officialGroupLabel')}
            onPress={openOfficialGroup}
            testID="settings.officialGroupRow"
          />
        </SettingsGroup>
      ) : null}

      <SettingsGroup title={t('settings.legal.sectionTitle')}>
        <ActionInfoRow
          accessibilityLabel={t('settings.legal.openPrivacyPolicy')}
          accessibilityRole="link"
          key="privacy-policy"
          label={t('settings.legal.privacyPolicy')}
          onPress={openPrivacyPolicy}
          testID="settings.privacyPolicy"
          value={t('settings.legal.view')}
        />
        <ActionInfoRow
          accessibilityLabel={t('settings.legal.openUserAgreement')}
          accessibilityRole="link"
          key="user-agreement"
          label={t('settings.legal.userAgreement')}
          onPress={openUserAgreement}
          testID="settings.userAgreement"
          value={t('settings.legal.view')}
        />
        {AUTH_REGION === 'cn' ? (
          <InfoRow
            key="app-filing-number"
            label={t('settings.legal.appFilingNumber')}
            testID="settings.appFilingNumber"
            value="沪ICP备11033765号-89A"
          />
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        footer={t('settings.legal.analyticsHint')}
        messages={[analyticsMessage ? { text: analyticsMessage, testID: 'settings.analyticsMessage' } : null]}
      >
        <SettingsSwitchRow
          accessibilityLabel={t('settings.legal.analytics')}
          disabled={analyticsBusy || !analyticsReady}
          key="analytics-toggle"
          label={t('settings.legal.analytics')}
          onValueChange={() => void toggleAnalytics()}
          switchTestID="settings.analyticsToggle"
          testID="settings.analyticsToggleRow"
          value={analyticsEnabled}
        />
      </SettingsGroup>
      {analyticsCustomized ? (
        <SettingsGroup>
          <ActionInfoRow
            accessibilityLabel={t('settings.legal.analyticsReset')}
            chevron={false}
            onPress={() => void resetAnalytics()}
            label={t('settings.legal.analyticsReset')}
            testID="settings.analyticsReset"
            value={t('settings.legal.analyticsResetAction')}
          />
        </SettingsGroup>
      ) : null}

      <AutoDiagnosticsGroup />

      <SettingsGroup testID="settings.debugGroup">
        <ActionInfoRow
          accessibilityLabel={t('settings.developer.title')}
          key="developer"
          label={t('settings.developer.title')}
          onPress={openDeveloperSettings}
          testID="settings.developerRow"
        />
      </SettingsGroup>
    </SettingsSubpage>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  betaChannelBadge: {
    backgroundColor: colors.betaChannelBadgeBackground,
    borderRadius: radius.pill,
    flexShrink: 0,
    paddingHorizontal: spacing.sm,
  },
  betaChannelBadgeText: {
    color: colors.betaChannelBadgeForeground,
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
    fontWeight: fontWeight.semibold,
  },
});
