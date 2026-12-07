import * as Updates from 'expo-updates';
import { useUpdates } from 'expo-updates';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Platform, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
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
import { hasPrivacyConsent } from '@/update/updateConsentGate';
import { useBetaChannel } from '@/update/useBetaChannel';
import { useBundleUpdatePrompt } from '@/update/useBundleUpdatePrompt';
import { useTestFlightUpdatePrompt } from '@/update/useTestFlightUpdatePrompt';
import { useUpdateChannelGate } from '@/update/useUpdateChannelGate';
import { useGuardedPush } from '@/utils/useGuardedPush';

type UpdatePhase = 'idle' | 'checking' | 'downloading' | 'uptodate' | 'error';

/**
 * 关于 Cindy:版本与检查更新、法律信息、使用统计开关,以及「开发者」二级页入口。
 * 卡片里只放「名称 + 取值 / 开关 / 箭头」;成句说明与操作结果写在分组下方的 footer。
 */
export default function AboutSettingsScreen() {
  const styles = useThemedStyles(makeStyles);
  const rowStyles = useSettingsRowStyles();
  const push = useGuardedPush();
  const auth = useAuth();
  const { t } = useTranslation();
  const { effectiveLocale } = useLocale();
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>('idle');
  const [updateOutcome, setUpdateOutcome] = useState<ManualUpdateCheckOutcome | null>(null);
  // 使用统计(TapDB)开关。真相在 analyticsConsentStore,这里只是视图态。
  const [analyticsEnabled, setAnalyticsEnabledState] = useState(true);
  const [analyticsCustomized, setAnalyticsCustomized] = useState(false);
  const [analyticsBusy, setAnalyticsBusy] = useState(false);
  // hydration 完成前开关必须禁用:此时显示的是 fail-closed 默认值,可能与盘上
  // 相反;放行点击会让 toggleAnalytics 对着真值取反,做出与所见相反的动作。
  const [analyticsReady, setAnalyticsReady] = useState(false);
  const [analyticsMessage, setAnalyticsMessage] = useState<string | null>(null);
  // beta 测试渠道(设备级)开关在二级页「开发者」;这里只读状态,显示版本旁的徽标。
  const { enabled: betaEnabled, ready: betaReady } = useBetaChannel();
  const showBetaBadge = betaReady && betaEnabled;
  const updateCheckInFlightRef = useRef(false);

  // 整包版本必须读原生烧进的值(CFBundleShortVersionString / versionName):
  // OTA 热更会把 manifest 里内嵌的 expoClient.version 覆盖给 Constants.expoConfig.version,
  // 而热更不改原生包,若读 expoConfig 会在热更后回退成打热更时主仓 app.json 的旧值。
  // APP_BINARY_VERSION 优先取原生层、热更后不漂移(与 mobileTapdb / env 上报同口径)。
  const appVersion = APP_BINARY_VERSION || '0.0.0';
  const updatesEnabled = Updates.isEnabled;
  // 当前运行的 OTA bundle 信息:检查更新时判断应急启动;版本细节展示在二级页「开发者」。
  const { currentlyRunning } = useUpdates();
  const updateChannel = useUpdateChannelGate(IS_OTA_SELFHOST);
  // 允许整包分发时统一入口先查整包;TestFlight 等禁用整包的环境直接进入 JS OTA。
  const { checkNow: checkBundleUpdate } = useBundleUpdatePrompt({
    auto: false,
    channel: updateChannel.channel,
  });
  const {
    enabled: tfUpdateCheckEnabled,
    checkNow: checkTestFlightUpdate,
  } = useTestFlightUpdatePrompt({ auto: false });
  const playManagedUpdates = Platform.OS === 'android' && isGooglePlayInstallation();
  const bundleCheckEnabled = shouldCheckBundleUpdate({
    isSelfHosted: IS_OTA_SELFHOST,
    isReviewMode: REVIEW_MODE,
    isTestFlightBuild: IS_TESTFLIGHT_BUILD,
    isGooglePlayInstallation: playManagedUpdates,
  });
  const updateCheckEnabled = bundleCheckEnabled || updatesEnabled;
  const manualUpdateCheckAvailable = updateCheckEnabled || tfUpdateCheckEnabled;
  // 保存未翻译的结果，语言切换触发重渲染时用当前 t() 重新生成提示。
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
    // 审核模式:入口按钮已隐藏,这里再挡一层(状态由代码保证,不依赖 UI 层记得隐藏)。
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
        // 自建线由事务协调器覆盖共享 UUID，因此不再借用 analytics consent；EAS /
        // TestFlight 仍保留原同意闸门，TapDB 的 consent 状态也完全不在这里修改。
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
        // 更新已经拿到了,只是本进程重启不了 —— 不是失败态,提示文案负责说明要手动重开。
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

  // 使用统计开关的当前值。store 是本机唯一真相,订阅它以免多个入口写入后本页陈旧。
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
      // 读失败也放开:store 已 fail closed 到已 hydrate 的默认态,此后的交互
      // 操作的是真值,不再有「对陈旧显示取反」的问题。
      .finally(() => {
        if (!cancelled) setAnalyticsReady(true);
      });
    const unsubscribe = subscribeAnalyticsConsent(sync);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  /* ── 使用统计(TapDB)开关 ──
     语义是 opt-out:用户在登录页同意《隐私政策》后默认开启,这里随时可关。
     关闭后立即解绑账号标识、不再主动上报;原生 SDK 不支持反初始化,本次进程内
     已初始化的实例要到下次冷启动才彻底不再初始化(见 analytics/mobileTapdb)。

     关闭路径**先停上报再落盘**:写盘失败时本次运行已经不再上报(偏安全的一侧),
     而开关值不变,如实反映「重启后仍是开启」。 */
  /* 重新开启统计时必须**重新绑定当前账号**。关闭路径已经调过 clearNativeTapdbUser(),
     而 AuthContext 里负责绑定的 effect 依赖 [initialized, user?.id] —— 拨开关不会
     让这两个值变化,所以它不会再跑。不补这一下的话,账号维度的用量会一直空到下次
     重启或下一次登录态变化。 */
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
      // 必须先 hydrate 再取反:AsyncStorage 读慢时 getAnalyticsConsentState() 返回的
      // 是 fail-closed 默认值,直接取反会算错方向,对着一个陈旧值执行 stop/start。
      await hydrateAnalyticsConsent();
      const next = !getAnalyticsConsentState().enabled;
      if (!next) await stopMobileTapdbReporting();
      await setAnalyticsEnabled(next);
      if (next) await resumeAnalyticsReporting();
    } catch {
      // 只可能是本机存储异常(无服务端往返)。开关值由 store 回推,保持落盘前的
      // 真值;这里显式告诉用户没存住,而不是让它看起来「点了没反应」。
      setAnalyticsMessage(t('settings.legal.analyticsSaveFailed'));
    } finally {
      setAnalyticsBusy(false);
    }
  }, [analyticsBusy, resumeAnalyticsReporting, t]);

  /* 恢复默认:只删掉开关 override 让它重新跟随版本默认值,同意事实不动
     (configuration-and-overrides §4)。仅在用户显式拨过开关时出现。 */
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
  // 「版本」分组下方的说明:TestFlight / Google Play 由商店管理安装包;其余说明 App 内的更新方式。
  // 检查不了时直接不显示「检查更新」行,原因就写在这里。OTA 版本号等技术细节在「开发者」里。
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
  const openDeveloperSettings = useCallback(() => {
    push('/settings/developer');
  }, [push]);
  return (
    <SettingsSubpage testID="settings.about" title={t('settings.aboutCindy.title')}>
      {/* 版本:当前版本 + 统一检查入口(允许整包分发时先查整包,否则直接查热更);
          更新方式与检查结果写在分组下方。检查不可用或审核模式时不显示检查行。 */}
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
        {/* 二级版本号:自建线打包所配对的桌面产品线版本(0.0.x),不是在线电脑的实时版本;仅自建线且已注入时显示 */}
        {IS_OTA_SELFHOST && DESKTOP_PACKAGE_VERSION ? (
          <InfoRow
            key="desktop-version"
            label={t('settings.version.pairedDesktopLabel')}
            testID="settings.desktopVersion"
            value={DESKTOP_PACKAGE_VERSION}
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

      {/* 法律信息:隐私政策/用户协议始终显示(链接区域分流走 legalLinks 单点);App 备案号仅国内版显示。
          使用统计开关(合规要求关闭途径可被找到)单独成组,说明与保存失败紧接在开关下方的 footer;
          「恢复默认」再单独成组,避免 footer 被夹在开关和它之间。 */}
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

      {/* 开发者:Debug 日志、Beta 渠道、标识与更新信息在二级页,按用途分组。 */}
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
  // —— 版本 ——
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
