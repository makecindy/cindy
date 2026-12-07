import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { useAppWallpaper, wallpaperRaisedFill } from '@/theme/wallpaper';
import { useOptionalHeaderHeight } from '@/session/useOptionalHeaderHeight';
import { SessionHeaderNativeBlur } from '@/session/SessionHeaderNativeControls';
import Constants from 'expo-constants';
import { Stack, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import {
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { Text } from '@/components/AppText';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { loginText } from '@/auth/loginMessages';
import { CLASSICAL_REPLY_STYLES, isClassicalReplyStyle } from '@cindy/maker-shared/classical-reply';
import { SUPPORTED_LOCALES, type LocalePreference } from '@/i18n';
import { isClassicalLocale, type ClassicalLocale } from '@/i18n/locale';
import { useLocale } from '@/i18n/useLocale';
import { goBackGuarded } from '@/utils/backGuard';
import { dismissStackToRoot } from '@/utils/navigationReset';
import {
  MainWindowActionGroup,
  StatusDot,
} from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { MobileUserAvatar } from '@/components/MobileUserAvatar';
import {
  NativePullDownMenu,
  SimpleStackHeader,
  simpleScrollInsetProps,
  simpleScrollScreenSafeAreaEdges,
  usesNativePullDownMenu,
} from '@/platform/chrome';
import {
  APP_BINARY_VERSION,
  AUTH_API_BASE_URL,
  AUTH_REGION,
} from '@/config/env';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { buildMobileDeviceName } from '@/device-link/mobileDeviceIdentity';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { useSelfHostedRelay } from '@/device-link/selfHostedRelay';
import { openManualGiftCard } from '@/gift-card/giftCardIntent';
import { buildMobileSettingsOverview } from '@/settings/mobileSettings';
import { SETTINGS_CONTENT_MAX_WIDTH, SettingsPaneHeader, SettingsPaneProvider } from '@/settings/SettingsSubpage';
import { useSessionPaneLayout } from '@/session/ResidentHomeList';
import { isPushSupported } from '@/notifications/pushNotifications';
import { PromptRecommendationSettings } from '@/settings/PromptRecommendationSettings';
import { MobileChoicePickerList } from '@/session/MobileChoicePickerList';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import type { MobileChoiceOption } from '@/session/agentCapabilities';
import {
  ActionInfoRow,
  ChoicePickerRow,
  SettingsGroup,
  SettingsCardFill,
} from '@/session/SettingsGroupRows';
import { useMobileVoiceFloatingTopInset } from '@/voice-call/mobileVoiceCallStore';
import { isHandheldModeSupported, useHandheldSettings } from '@/handheld/handheldMode';
import { confirmLogout } from '@/session/confirmLogout';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, spacing, typeScale } from '@/theme/tokens';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { useGuardedPush } from '@/utils/useGuardedPush';
import { agentActivityNative } from '@/widgets/agentActivityPush';
import AboutSettingsScreen from './settings/about';
import AppearanceSettingsScreen from './settings/appearance';
import ConnectionSettingsScreen from './settings/connection';
import NotificationSettingsScreen from './settings/notifications';
import VoiceSettingsScreen from './settings/voice';

// 显示语言选项:「跟随系统」在前,英语作为第一个显式语言,其余语言按支持列表顺序排列;
// 文言等古典版本在菜单里合为一项放最后,选中后下方出现简繁与文风两行。
// 简体中文 / 繁體中文界面不占额外选项,只在下方多出一行「AI 作答文风」。
const CLASSICAL_OPTION = 'classical';
type LanguageOption = LocalePreference | typeof CLASSICAL_OPTION;
const LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  'system',
  'en',
  ...SUPPORTED_LOCALES.filter((locale) => locale !== 'en' && !isClassicalLocale(locale)),
  CLASSICAL_OPTION,
];
const CLASSICAL_SCRIPTS: readonly { locale: ClassicalLocale; key: 'hans' | 'hant' }[] = [
  { locale: 'zh-Hans-x-lzh', key: 'hans' },
  { locale: 'zh-Hant-x-lzh', key: 'hant' },
];
type ClassicalPicker = 'script' | 'style';
/** Categories with their own page; in the wide-window split they open in the detail column. */
type SettingsCategory = 'notifications' | 'appearance' | 'voice' | 'connection' | 'about';
const CATEGORY_PAGES: Record<SettingsCategory, ComponentType> = {
  about: AboutSettingsScreen,
  appearance: AppearanceSettingsScreen,
  connection: ConnectionSettingsScreen,
  notifications: NotificationSettingsScreen,
  voice: VoiceSettingsScreen,
};

function hasRunningRemoteTasks(): boolean {
  return remoteSessionStore.getSessions().some((session) => remoteSessionStore.isSessionRunning(session.id));
}

/**
 * 设置首页。只放分类入口与最常改的一两项,具体设置在各自的二级页(app/settings/*):
 * 通知、外观、语音、连接、关于 Cindy;系统返回只退回这里。
 *
 * 卡片里只放「名称 + 取值 / 开关 / 箭头」;成句说明与操作结果写在分组下方的 footer。
 *
 * 宽屏(与任务列表常驻侧栏同一判断)分两栏:左栏是这一页,右栏显示选中的分类页;
 * 分类页里再往下的页面(壁纸、开发者等)照常整页打开,返回后回到原来的分类。
 */
export default function SettingsScreen() {
  const styles = useThemedStyles(makeStyles);
  const { colors, mode, preference: themePreference } = useTheme();
  const appWallpaper = useAppWallpaper();
  const { selected: wallpaper, appearance } = appWallpaper;
  const headerHeight = useOptionalHeaderHeight();
  const router = useRouter();
  const push = useGuardedPush();
  const auth = useAuth();
  const { t } = useTranslation();
  const { locale, effectiveLocale, setLocale, classicalStyle, setClassicalStyle } = useLocale();
  const classical = isClassicalLocale(locale) ? locale : null;
  const languageOption: LanguageOption = classical ? CLASSICAL_OPTION : locale;
  const windowDimensions = useWindowDimensions();
  const safeAreaInsets = useSafeAreaInsets();
  const { status } = useDeviceLink();
  const selfHostedRelay = useSelfHostedRelay();
  const [loggingOut, setLoggingOut] = useState(false);
  const [accountDeletionAvailable, setAccountDeletionAvailable] =
    useState(false);
  const [languagePickerOpen, setLanguagePickerOpen] = useState(false);
  const [languagePickerSnap, setLanguagePickerSnap] = useState<ContextSheetSnap>('half');
  const [classicalPicker, setClassicalPicker] = useState<ClassicalPicker | null>(null);
  const [classicalPickerSnap, setClassicalPickerSnap] = useState<ContextSheetSnap>('half');
  const floatingVoiceTopInset = useMobileVoiceFloatingTopInset();
  const paneLayout = useSessionPaneLayout();
  const split = paneLayout.persistent;

  // 首页只显示账号头部,不显示本机名称,所以不读设备清单;名称在「连接」页读取并修改。
  const deviceName = buildMobileDeviceName({
    constantsDeviceName: Constants.deviceName,
    platform: Platform.OS,
  });
  const overview = useMemo(
    () => buildMobileSettingsOverview({
      authBaseUrl: AUTH_API_BASE_URL,
      authRegion: AUTH_REGION,
      deviceId: auth.deviceId,
      deviceName,
      platform: Platform.OS,
      relayStatus: status,
      userEmail: auth.user?.email,
      userId: auth.user?.id,
      userName: auth.user?.name,
    }),
    // t 依赖:buildMobileSettingsOverview 内部走 i18n.t,语言切换时(t 身份变化)重建展示模型。
    [auth.deviceId, auth.user?.email, auth.user?.id, auth.user?.name, deviceName, status, t],
  );

  const languagePickerOptions = useMemo<readonly MobileChoiceOption[]>(
    () => LANGUAGE_OPTIONS.map((option) => ({
      id: option,
      label: t(`settings.language.options.${option}`),
    })),
    [t],
  );
  const choicePickerHeights = useMemo(
    () => computeContextSheetSnapHeights({
      safeAreaTopInset: safeAreaInsets.top,
      screenHeight: windowDimensions.height,
    }),
    [safeAreaInsets.top, windowDimensions.height],
  );
  const openLanguagePicker = useCallback(() => {
    setLanguagePickerSnap('half');
    setLanguagePickerOpen(true);
  }, []);
  const selectLanguage = useCallback((next: string) => {
    const nextOption = LANGUAGE_OPTIONS.find((option) => option === next);
    if (!nextOption) return;
    setLanguagePickerOpen(false);
    if (nextOption !== CLASSICAL_OPTION) {
      setLocale(nextOption);
      return;
    }
    if (classical) return;
    // First switch keeps the script the user already reads.
    setLocale(effectiveLocale === 'zh-TW' ? 'zh-Hant-x-lzh' : 'zh-Hans-x-lzh');
  }, [classical, effectiveLocale, setLocale]);
  const classicalScriptOptions = useMemo<readonly MobileChoiceOption[]>(
    () => CLASSICAL_SCRIPTS.map((script) => ({
      id: script.locale,
      label: t(`settings.language.classical.script.${script.key}`),
    })),
    [t],
  );
  const classicalStyleOptions = useMemo<readonly MobileChoiceOption[]>(
    () => CLASSICAL_REPLY_STYLES.lzh.map((style) => ({
      id: style.id,
      label: t(`settings.language.classical.styles.${style.id}`),
    })),
    [t],
  );
  const openClassicalPicker = useCallback((picker: ClassicalPicker) => {
    setClassicalPickerSnap('half');
    setClassicalPicker(picker);
  }, []);
  const selectClassicalScript = useCallback((next: string) => {
    const script = CLASSICAL_SCRIPTS.find((candidate) => candidate.locale === next);
    setClassicalPicker(null);
    if (script) setLocale(script.locale);
  }, [setLocale]);
  const selectClassicalStyle = useCallback((next: string) => {
    setClassicalPicker(null);
    if (isClassicalReplyStyle(next)) setClassicalStyle(next);
  }, [setClassicalStyle]);

  useEffect(() => {
    if (!auth.isAuthenticated) {
      setAccountDeletionAvailable(false);
      return;
    }
    let cancelled = false;
    setAccountDeletionAvailable(false);
    void auth
      .getAccountDeletionAvailability()
      .then((availability) => {
        if (!cancelled) {
          setAccountDeletionAvailable(availability.available);
        }
      })
      .catch(() => {
        if (!cancelled) setAccountDeletionAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auth.getAccountDeletionAvailability, auth.isAuthenticated]);

  const logoutMountedRef = useRef(true);
  useEffect(() => () => { logoutMountedRef.current = false; }, []);

  const logout = useCallback(async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await auth.logout();
      if (!logoutMountedRef.current) return;
      dismissStackToRoot(router);
      router.replace('/login');
    } catch (error) {
      if (logoutMountedRef.current) {
        Alert.alert(t('devices.list.alert.actionFailed'), formatRemoteError(error));
      }
    } finally {
      if (logoutMountedRef.current) setLoggingOut(false);
    }
  }, [auth, loggingOut, router, t]);

  // 退出登录先确认(与首页抽屉同一套 confirmLogout 文案):运行中任务要额外说明。
  const requestLogout = useCallback(() => {
    if (loggingOut) return;
    confirmLogout(t, hasRunningRemoteTasks(), () => void logout());
  }, [loggingOut, logout, t]);


  const openAccountDeletion = useCallback(() => {
    router.push('/account-deletion');
  }, [router]);

  const openVoiceSettings = useCallback(() => {
    if (split) setSelectedCategory('voice');
    else push('/settings/voice');
  }, [push, split]);

  // 掌机模式:只有带 cindy-handheld 原生模块的 Android 包显示入口。
  const handheldSupported = isHandheldModeSupported();
  const handheld = useHandheldSettings();
  const openHandheldSettings = useCallback(() => {
    push('/settings/handheld');
  }, [push]);

  // 首页取值只做提示:具体开关都在二级页。
  const appVersion = APP_BINARY_VERSION || '0.0.0';
  const relayName = selfHostedRelay?.name ?? t('relay.settings.official');
  const notificationsAvailable = isPushSupported() || Boolean(agentActivityNative);
  const [selectedCategory, setSelectedCategory] = useState<SettingsCategory>(
    notificationsAvailable ? 'notifications' : 'appearance',
  );
  // 窄屏进入二级页;宽屏只切换右栏,不改变导航栈。
  const openCategory = useCallback((category: SettingsCategory) => {
    if (split) setSelectedCategory(category);
    else push(`/settings/${category}`);
  }, [push, split]);
  const categoryRow = (category: SettingsCategory) => (
    split ? { chevron: false, selected: selectedCategory === category } : {}
  );

  const homeContent = (
      <>
        {/* 账号头部:身份 + 连接状态一次性呈现,下面分组不再重复 */}
        <View style={styles.headerCard} testID="settings.accountHeader">
          <MobileUserAvatar imageUrl={auth.user?.avatar} name={overview.header.name} size="large" />
          <View style={styles.headerTexts}>
            <Text style={styles.headerName} numberOfLines={1}>{overview.header.name}</Text>
            {overview.header.email ? (
              <Text style={styles.headerEmail} numberOfLines={1}>{overview.header.email}</Text>
            ) : null}
            <View style={styles.headerStatusRow}>
              <StatusDot tone={overview.header.relayTone} pulsing={status === 'connecting'} />
              <Text style={styles.headerStatusText} numberOfLines={1}>
                {`${overview.header.relayLabel} · ${overview.header.relayDetail}`}
              </Text>
            </View>
          </View>
        </View>

        {/* 常用:通知、外观、语音各有二级页;语言是单行选择器,放在组末直接改,说明紧接在下方。 */}
        <SettingsGroup footer={t('settings.language.hint')} testID="settings.general">
          {notificationsAvailable ? (
            <ActionInfoRow
              accessibilityLabel={t('settings.notifications.sectionTitle')}
              label={t('settings.notifications.sectionTitle')}
              onPress={() => openCategory('notifications')}
              testID="settings.notifications.row"
              {...categoryRow('notifications')}
            />
          ) : null}
          <ActionInfoRow
            accessibilityLabel={t('settings.appearance.title')}
            label={t('settings.appearance.title')}
            onPress={() => openCategory('appearance')}
            testID="settings.appearance.row"
            {...categoryRow('appearance')}
            value={t(`settings.appearance.options.${themePreference}`)}
          />
          <ActionInfoRow
            accessibilityLabel={t('settings.voice.openAccessibility')}
            label={t('settings.voice.sectionTitle')}
            onPress={openVoiceSettings}
            testID="settings.voice.row"
            {...categoryRow('voice')}
          />
          {handheldSupported ? (
            <ActionInfoRow
              accessibilityLabel={t('settings.handheld.openAccessibility')}
              label={t('settings.handheld.label')}
              onPress={openHandheldSettings}
              testID="settings.handheld.row"
              value={t(handheld.settings.enabled ? 'settings.handheld.on' : 'settings.handheld.off')}
            />
          ) : null}
          <NativePullDownMenu
            actions={LANGUAGE_OPTIONS.map((option) => ({
              id: option,
              state: option === languageOption ? 'on' : 'off',
              title: t(`settings.language.options.${option}`),
            }))}
            onAction={selectLanguage}
          >
            <ChoicePickerRow
              expanded={languagePickerOpen}
              label={t('settings.language.title')}
              onPress={usesNativePullDownMenu() ? () => undefined : openLanguagePicker}
              testID="settings.language.picker"
              value={t(`settings.language.options.${languageOption}`)}
            />
          </NativePullDownMenu>
          {classical ? (
            <NativePullDownMenu
              actions={CLASSICAL_SCRIPTS.map((script) => ({
                id: script.locale,
                state: script.locale === classical ? 'on' : 'off',
                title: t(`settings.language.classical.script.${script.key}`),
              }))}
              onAction={selectClassicalScript}
            >
              <ChoicePickerRow
                expanded={classicalPicker === 'script'}
                label={t('settings.language.classical.scriptAriaLabel')}
                onPress={usesNativePullDownMenu() ? () => undefined : () => openClassicalPicker('script')}
                testID="settings.language.classicalScript"
                value={t(`settings.language.classical.script.${classical === 'zh-Hant-x-lzh' ? 'hant' : 'hans'}`)}
              />
            </NativePullDownMenu>
          ) : null}
          {classical ? (
            <NativePullDownMenu
              actions={CLASSICAL_REPLY_STYLES.lzh.map((style) => ({
                id: style.id,
                state: style.id === classicalStyle ? 'on' : 'off',
                title: t(`settings.language.classical.styles.${style.id}`),
              }))}
              onAction={selectClassicalStyle}
            >
              <ChoicePickerRow
                expanded={classicalPicker === 'style'}
                label={t('settings.language.classical.styleAriaLabel')}
                onPress={usesNativePullDownMenu() ? () => undefined : () => openClassicalPicker('style')}
                testID="settings.language.classicalStyle"
                value={t(`settings.language.classical.styles.${classicalStyle}`)}
              />
            </NativePullDownMenu>
          ) : null}
        </SettingsGroup>

        <PromptRecommendationSettings />

        {/* 连接:中转服务、Agent-Net 与这台手机的名称都在二级页。 */}
        <SettingsGroup testID="settings.connectionGroup">
          <ActionInfoRow
            accessibilityLabel={t('settings.connection.title')}
            label={t('settings.connection.title')}
            onPress={() => openCategory('connection')}
            testID="settings.connection.row"
            {...categoryRow('connection')}
            value={relayName}
          />
        </SettingsGroup>

        {/* 分享与兑换:共享任务、供应商分享各有管理页;礼品卡与外部链接共用根级兑换面板,这里只负责打开。 */}
        <SettingsGroup testID="settings.sharing" title={t('settings.sharing.title')}>
          <ActionInfoRow
            accessibilityLabel={t('sharedTask.manageSharing')}
            label={t('sharedTask.title')}
            onPress={() => router.push({ pathname: '/shared-session', params: { mode: 'manage' } })}
            testID="settings.sharedTasks.row"
          />
          <ActionInfoRow
            accessibilityLabel={t('providerShare.manage.list.title')}
            label={t('providerShare.link.title')}
            onPress={() => router.push('/provider-shares')}
            testID="settings.providerShares.row"
          />
          <ActionInfoRow
            accessibilityLabel={t('giftCard.action')}
            chevron={false}
            label={t('giftCard.action')}
            onPress={openManualGiftCard}
            testID="settings.giftCard.redeem"
          />
        </SettingsGroup>

        {/* 关于 Cindy:版本与更新、法律信息、使用统计、开发者都在二级页。 */}
        <SettingsGroup testID="settings.version">
          <ActionInfoRow
            accessibilityLabel={t('settings.aboutCindy.title')}
            label={t('settings.aboutCindy.title')}
            onPress={() => openCategory('about')}
            testID="settings.about.row"
            {...categoryRow('about')}
            value={appVersion}
          />
        </SettingsGroup>

        {/* 账号操作:退出保持明确(先确认),说明写在按钮下方;注销账号仅保留低调的次要文字入口。 */}
        <View style={styles.dangerArea} testID="settings.accountActions">
          <MainWindowActionGroup
            dangerActions={[
              {
                accessibilityLabel: loggingOut ? t('settings.account.loggingOutAccessibility') : t('settings.account.logout'),
                busy: loggingOut,
                label: t('settings.account.logout'),
                onPress: requestLogout,
                testID: 'settings.logoutButton',
                tone: 'danger',
              },
            ]}
            testID="settings.logoutActions"
          />
          <Text style={styles.dangerHint}>
            {t('settings.account.logoutHint')}
          </Text>
          {accountDeletionAvailable ? (
            <Pressable
              accessibilityLabel={loginText('accountDeletionSettingsAction')}
              accessibilityRole="button"
              onPress={openAccountDeletion}
              style={({ pressed }) => [
                styles.accountDeletionLink,
                pressed && styles.pressed,
              ]}
              testID="settings.deleteAccountButton"
            >
              <Text style={styles.accountDeletionLinkText}>
                {loginText('accountDeletionSettingsAction')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </>
  );

  const cardFill = wallpaper === 'none' ? undefined : wallpaperRaisedFill(colors.surfaceElevated, mode, appearance);
  const sheets = (
    <>
      <SheetModal
        backdropTestID="settings.languagePicker.backdrop"
        nativePresentation
        onBackdropPress={() => setLanguagePickerOpen(false)}
        onRequestClose={() => setLanguagePickerOpen(false)}
        visible={languagePickerOpen}
      >
        <SheetSurface
          bottomInset={safeAreaInsets.bottom}
          heights={choicePickerHeights}
          onClose={() => setLanguagePickerOpen(false)}
          onSnapChange={setLanguagePickerSnap}
          snap={languagePickerSnap}
          testID="settings.languagePicker"
          title={t('settings.language.title')}
        >
          <MobileChoicePickerList
            activeId={languageOption}
            onSelect={selectLanguage}
            options={languagePickerOptions}
            testID="settings.languagePicker.option"
          />
        </SheetSurface>
      </SheetModal>
      <SheetModal
        backdropTestID="settings.classicalPicker.backdrop"
        nativePresentation
        onBackdropPress={() => setClassicalPicker(null)}
        onRequestClose={() => setClassicalPicker(null)}
        visible={classicalPicker !== null}
      >
        <SheetSurface
          bottomInset={safeAreaInsets.bottom}
          heights={choicePickerHeights}
          onClose={() => setClassicalPicker(null)}
          onSnapChange={setClassicalPickerSnap}
          snap={classicalPickerSnap}
          testID="settings.classicalPicker"
          title={t(classicalPicker === 'script'
            ? 'settings.language.classical.scriptAriaLabel'
            : 'settings.language.classical.styleAriaLabel')}
        >
          <MobileChoicePickerList
            activeId={classicalPicker === 'script' ? (classical ?? '') : classicalStyle}
            onSelect={classicalPicker === 'script' ? selectClassicalScript : selectClassicalStyle}
            options={classicalPicker === 'script' ? classicalScriptOptions : classicalStyleOptions}
            testID="settings.classicalPicker.option"
          />
        </SheetSurface>
      </SheetModal>
    </>
  );

  if (split) {
    // 双栏:系统顶栏收起,两栏各自画标题行;整屏共用一张壁纸,两栏之间没有接缝。
    // 与单栏同一套底边规则(iOS 由滚动视图自动避开底部安全区,其他平台连底边一起留出),
    // 只是顶栏收起后由这里留出顶部;退出登录和右栏末行不会被导航栏挡住。
    const sideEdges = simpleScrollScreenSafeAreaEdges();
    return (
      <SafeAreaView edges={sideEdges ? ['top', ...sideEdges] : undefined} style={styles.safeArea} testID="settings.screen">
        <Stack.Screen options={{ headerShown: false }} />
        <WallpaperBackdrop scope="app" />
        <SettingsCardFill.Provider value={cardFill}>
          <View style={[styles.split, floatingVoiceTopInset > 0 && { paddingTop: floatingVoiceTopInset }]}>
            <View style={{ width: paneLayout.sidebarWidth }} testID="settings.sidebar">
              <SettingsPaneHeader
                backTestID="settings.backButton"
                onBack={() => goBackGuarded(router)}
                title={t('settings.title')}
                titleTestID="settings.title"
              />
              <ScrollView {...simpleScrollInsetProps} contentContainerStyle={styles.content} testID="settings.scroll">
                {homeContent}
              </ScrollView>
            </View>
            {/* 折叠屏的折痕本身就是分隔:留出等宽空白,不画线。 */}
            <View style={paneLayout.sidebarGap > 0 ? { width: paneLayout.sidebarGap } : styles.splitDivider} />
            <View style={styles.detail} testID="settings.detail">
              <SettingsPaneProvider value>
                <CategoryPage category={selectedCategory} key={selectedCategory} />
              </SettingsPaneProvider>
            </View>
          </View>
        </SettingsCardFill.Provider>
        {sheets}
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={styles.safeArea} testID="settings.screen">
      <WallpaperBackdrop scope="app" />
      <SimpleStackHeader
        wallpaper={appWallpaper}
        scrollEdge
        backTestID="settings.backButton"
        onBack={() => goBackGuarded(router)}
        title={t('settings.title')}
        titleTestID="settings.title"
      />

      <SettingsCardFill.Provider value={cardFill}>
      <ScrollView
        {...simpleScrollInsetProps}
        contentContainerStyle={[
          styles.content,
          styles.singleColumn,
          floatingVoiceTopInset > 0 && { paddingTop: spacing.lg + floatingVoiceTopInset },
        ]}
        testID="settings.scroll"
      >
        {homeContent}
      </ScrollView>
      </SettingsCardFill.Provider>
      {wallpaper !== 'none' && headerHeight > 0 && <SessionHeaderNativeBlur height={headerHeight} />}
      {sheets}
    </SafeAreaView>
  );
}

function CategoryPage({ category }: { category: SettingsCategory }) {
  const Page = CATEGORY_PAGES[category];
  return <Page />;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  safeArea: { backgroundColor: colors.surface, flex: 1 },
  content: {
    gap: spacing.xl,
    paddingBottom: spacing.xxl,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
  },
  singleColumn: { alignSelf: 'center', maxWidth: SETTINGS_CONTENT_MAX_WIDTH, width: '100%' },
  // —— 双栏 ——
  split: { flex: 1, flexDirection: 'row' },
  splitDivider: { backgroundColor: colors.border, width: StyleSheet.hairlineWidth },
  detail: { flex: 1, minWidth: 0 },
  // —— 账号头部 ——
  headerCard: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.sm,
  },
  headerTexts: { flex: 1, gap: spacing.xs, minWidth: 0 },
  headerName: { color: colors.textPrimary, fontSize: typeScale.title, lineHeight: lineHeight.title, fontWeight: fontWeight.semibold },
  headerEmail: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  headerStatusRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs },
  headerStatusText: { color: colors.textSecondary, flex: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, minWidth: 0 },
  // —— 退出 ——
  dangerArea: { gap: spacing.md, paddingTop: spacing.sm },
  dangerHint: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, paddingHorizontal: spacing.md },
  accountDeletionLink: {
    alignItems: 'center',
    alignSelf: 'center',
    justifyContent: 'center',
    minHeight: 44,
    paddingHorizontal: spacing.md,
  },
  accountDeletionLinkText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  pressed: mobileInteractionStyles.pressed,
});
