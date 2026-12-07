import { useCarPlayLaunchGate } from '@/carplay/useCarPlayLaunchGate';
import { CarPlayCompanionBridge } from '@/carplay/CarPlayCompanionBridge';
import { WatchVoiceBridge } from '@/watch-voice/WatchVoiceBridge';
import { SharedTaskListProvider } from '@/session/SharedTaskList';
import { taskListScreenAnimation } from '@/session/taskListNavigationPolicy';
import { recoverUnownedPrecreatedWorktrees } from '@/session/completePrecreatedWorktreeRecovery';
import { recentTaskKey } from '@/session/recentTasks';
import { TaskListTransitionContext, useTaskListTransition } from '@/session/SessionDrawerNavigationContext';
import { readComposerEntry } from '@/session/composerMorph';
import { RecentMessageHistoriesProvider } from '@/session/RecentMessageHistories';
import { McpAppViewsProvider } from '@/session/McpAppViews';
import { ResidentHomeListProvider } from '@/session/ResidentHomeList';
import { HomeRosterStoreProvider } from '@/session/HomeRosterContext';
import { PluginPromptReadsProvider } from '@/plugins/PluginPromptReadsContext';
import { AndroidUpdateSheet } from '@/update/AndroidUpdateSheet';
import { MobileUpdateNoticeSheet } from '@/update/MobileUpdateNoticeSheet';
import { useMobileReleaseNotice } from '@/update/useMobileReleaseNotice';
import { PeerFileTransport } from '@/device-link/peerFileTransport';
import { noteRootCommitted } from '@/debug/jsErrorGuard';
import { startLocalDiagnostics } from '@/debug/localDiagnostics';
import { startHistoryDiskBackgroundFlush } from '@/session/historyDiskBackgroundFlush';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import { MobileOutboxBridge } from '@/session/MobileOutboxBridge';
import { RemoteHistoryPrefetchBridge } from '@/session/RemoteHistoryPrefetchBridge';
import { UsageWidgetBridge } from '@/widgets/UsageWidgetBridge';
import { AgentActivityBridge } from '@/widgets/AgentActivityBridge';
import { ShortcutsForegroundBridge, ShortcutsRuntimeBridge } from '@/shortcuts/ShortcutsBridge';
import { HandheldModeBridge } from '@/handheld/HandheldModeBridge';
import {
  DarkTheme as NavigationDarkTheme,
  DefaultTheme as NavigationLightTheme,
  Stack,
  ThemeProvider as NavigationThemeProvider,
  useRouter,
  useSegments,
} from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Fragment, useCallback, useEffect, useMemo, useRef, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, AppState, Platform, Pressable, StyleSheet, View } from 'react-native';
import { Text } from '@/components/AppText';
import { CenteredScreen } from '@/components/CenteredScreen';
import { ConnectionNoticeProvider } from '@/components/ConnectionNoticeOverlay';
import { RootErrorBoundary } from '@/components/RootErrorBoundary';
import { fontWeight, lineHeight, radius, spacing, typeScale, useThemedStyles, type ThemeColors } from '@/theme';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AdaptiveWindowProvider } from '@/platform/AdaptiveWindow';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import { AuthProvider, useAuth } from '@/auth/AuthContext';
import { dismissStackToRoot } from '@/utils/navigationReset';
import {
  clearQrAddAccountSession,
  startQrAddAccountSession,
  takeQrLoginIntentForNavigation,
  usePendingQrLoginIntent,
} from '@/auth/qrLoginIntent';
import { useLoginFirstLaunchLight } from '@/auth/loginFirstLaunchGate';
import { loginText } from '@/auth/loginMessages';
import { resolveStartupSplashHandoff } from '@/auth/startupSplashContinuity';
import {
  MobileLoginHandoffProvider,
  useLoginHandoff,
} from '@/auth/MobileLoginHandoffContext';
import {
  DeviceLinkProvider,
  useDeviceLink,
} from '@/device-link/DeviceLinkContext';
import { PushNotificationsBridge } from '@/notifications/PushNotificationsBridge';
import { NotificationActionBridge } from '@/notifications/NotificationActionBridge';
import { useLockedLaunchGate } from '@/notifications/lockedLaunchGate';
import { TaskBadgeBridge } from '@/notifications/TaskBadgeBridge';
import { GestureHandlerRootView } from '@/platform/gestureHandler';
import { OutsideTapProvider } from '@/platform/OutsideTap';
// import 即同步完成 i18next init;必须先于任何 t() 消费方挂载。
import '@/i18n';
import { LocaleProvider } from '@/i18n/useLocale';
import { WallpaperProvider } from '@/theme/WallpaperProvider';
import { supportsAppWallpaper } from '@/theme/wallpaper';
import { ThemeProvider, useTheme } from '@/theme/ThemeProvider';
import {
  isLoginStageSegment,
  resolveStatusBarStyle,
  useAndroidStatusBarSync,
  type ResolvedStatusBarStyle,
} from '@/theme/statusBarSync';
import { createNavigationTheme } from '@/theme/navigationTheme';
import { MobileLoginHandoffStage } from '@/components/MobileLoginHandoffStage';
import {
  StartupSplashOverlay,
  useStartupSplash,
} from '@/components/StartupSplashOverlay';
import { StartupSplashStatusBarBridge } from '@/components/StartupSplashStatusBarBridge';
import { registerDevCacheMenu } from '@/debug/devCacheMenu';
import { migrateLegacySessionMessageCache } from '@/session/mobileSessionMessageCache';
import { startJsStallWatchdog } from '@/debug/jsStallWatchdog';
import { initMobileTapdb } from '@/analytics/mobileTapdb';
import {
  openBundleInstall,
  useBundleUpdatePrompt,
} from '@/update/useBundleUpdatePrompt';
import {
  useForcedUpdate,
  type ForcedUpdateTarget,
} from '@/update/forcedUpdateStore';
import { useForcedUpdateRecheck } from '@/update/useForcedUpdateRecheck';
import { useResumeUpdateCheck } from '@/update/useResumeUpdateCheck';
import { useTestFlightUpdatePrompt } from '@/update/useTestFlightUpdatePrompt';
import {
  markStartupOtaLaunchSuccess,
  useStartupOtaGate,
} from '@/update/useStartupOtaGate';
import { useUpdateChannelGate } from '@/update/useUpdateChannelGate';
import type { UpdateChannel } from '@cindy/maker-shared/update-channel';
import { useStartupEndpointGate } from '@/config/useStartupEndpointGate';
import { IS_OTA_SELFHOST } from '@/config/env';
import { hasLiveNewSessionCreation } from '@/session/newSessionCreation';
import { isExactRemoteSessionClaimed } from '@/session/newSessionWorktree';
import { isPrecreatedWorktreeRegistrationInFlight } from '@/session/precreatedWorktreeRecovery';
import '@/session/mobileColdStartLifecycle';
// 尽早按账号读回模型展示名,输入框首帧即可显示可读名。
import '@/session/modelDisplayNameCache';
import { finishColdStartNavigation } from '@/session/mobileSessionResume';
import { IncomingShareBridge } from '@/session/IncomingShareBridge';
import { usePendingSharedTaskInvitationIntent } from '@/device-link/sharedTaskInvitationIntent';
import { usePendingRelayJoinIntent } from '@/device-link/relayJoinIntent';
import { removeLegacyClipboardInvitationHistory } from '@/device-link/legacyClipboardInvitationHistory';
import { useHomeStartupSplashRelease } from '@/session/useHomeMode';
import { prefetchCachedHomeListState } from '@/session/mobileHomeListCache';
import { prefetchHistoryDiskIndex } from '@/session/remoteHistoryDiskCache';
import { RemoteDesktopHost } from '@/remote-desktop/RemoteDesktopHost';
import { ChatInviteHost } from '@/chat/ChatInviteHost';
import { GiftCardHost } from '@/gift-card/GiftCardHost';
import { TaskArchiveUndoHost } from '@/session/TaskArchiveUndoNotice';
import { MobileVoiceCallHost } from '@/voice-call/MobileVoiceCallHost';

const holdSplash = () => undefined;

/** Geometry changes only the navigation chrome; account/link/history providers
 * above this leaf must not rebuild their children on every rotation update. */
function AdaptiveNavigationStack({ accountGeneration, statusBarStyle }: {
  accountGeneration: number; statusBarStyle: ResolvedStatusBarStyle;
}) {
  const { colors } = useTheme();
  const windowGeometry = useAdaptiveWindow();
  const { instant, run: switchFromTaskList, finish: finishTaskListSwitch } = useTaskListTransition();
  // Establish chrome before push starts, rather than revealing a hidden bar after mount.
  const sessionHeaderShown = Platform.OS === 'ios'
    && (windowGeometry.barEdge !== 'none' || !sessionPaneLayout(windowGeometry).persistent);
  const iosSearchScreenHeaderOptions = useMemo(
    () =>
      Platform.OS === 'ios'
        ? {
            headerShown: true,
            headerTransparent: false,
            headerShadowVisible: false,
            headerBackVisible: false,
            headerStyle: { backgroundColor: colors.surface },
            headerTintColor: colors.textPrimary,
          }
        : undefined,
    [colors.surface, colors.textPrimary],
  );
  return useMemo(() => (
    <TaskListTransitionContext.Provider value={switchFromTaskList}><SharedTaskListProvider key={accountGeneration}><Stack
      key={accountGeneration}
      screenListeners={{ transitionEnd: finishTaskListSwitch, state: finishTaskListSwitch }}
      screenOptions={({ route }) => ({
        animation: taskListScreenAnimation(route.params, instant),
        headerShown: false,
        // Custom titles register after mount and clear on unmount. Never expose route names in between.
        title: '',
        contentStyle: { backgroundColor: colors.surface },
        ...(Platform.OS === 'ios' || Platform.OS === 'android'
          ? { statusBarStyle }
          : null),
        // iOS 26 起返回手势与系统一致,内容区任意位置右滑即可返回;不要设 gestureResponseDistance,
        // 否则会退回只认屏幕前缘起手。内容宽于视口的横向 ScrollView(表格/代码块)由
        // react-native-screens 让滚动优先识别,不会被返回手势抢走。
      })}
    >
      <Stack.Screen name="sessions/[sessionId]" dangerouslySingular={(_name, params) => recentTaskKey(params)} options={{
        headerShown: sessionHeaderShown,
        headerTransparent: true,
        headerShadowVisible: false,
        headerBackVisible: false,
        headerStyle: { backgroundColor: 'transparent' },
      }} />
      <Stack.Screen name="automations/index" options={iosSearchScreenHeaderOptions} />
      <Stack.Screen name="automations/[deviceId]" options={iosSearchScreenHeaderOptions} />
      <Stack.Screen name="plugins" options={iosSearchScreenHeaderOptions} />
      {/* 新建页只在圆钮形变仍可交接时关掉推入动画（形变本身就是入场）；
          交接记录已过期就照常推入，页面进入后再恢复普通返回动画。 */}
      <Stack.Screen name="sessions/new" options={({ route }) => ({
        animation: readComposerEntry((route.params as { composerMorph?: string } | undefined)?.composerMorph) ? 'none' : 'default',
      })} />
      <Stack.Screen
        name="add-account"
        options={{ animation: 'fade', gestureEnabled: false }}
      />
      <Stack.Screen
        name="incoming-share"
        options={{
          presentation: 'modal',
          animation: Platform.OS === 'android' ? 'slide_from_bottom' : 'default',
        }}
      />
    </Stack></SharedTaskListProvider></TaskListTransitionContext.Provider>
  ), [accountGeneration, sessionHeaderShown, iosSearchScreenHeaderOptions, colors.surface, statusBarStyle, instant, switchFromTaskList, finishTaskListSwitch]);
}

function NavigationGate() {
  const pendingSharedTaskInvitation = usePendingSharedTaskInvitationIntent();
  // 登录前扫了「加入中转」二维码:登录完成后回到加入页继续(加入码只在内存里)。
  const pendingRelayJoin = Boolean(usePendingRelayJoinIntent()?.link);
  // 手机相机或官网落地页拉起的扫码登录意图（只在内存，不进路由参数）。
  const pendingQrLogin = usePendingQrLoginIntent();
  const { t } = useTranslation();
  const auth = useAuth();
  const router = useRouter();
  const segments = useSegments();
  useEffect(() => { void removeLegacyClipboardInvitationHistory(); }, []);
  const { mode, colors, preferenceReady } = useTheme();
  const { releaseSplash, splashActive, nativeBridgeActive, splashStatusBarStyle } = useStartupSplash();
  // 状态栏样式由 react-native-screens 的 screenOptions 统一驱动（iOS 走 VC-based 通道，
  // Android 经 ScreenWindowTraits -> WindowInsetsControllerCompat 在每次切页时同步，
  // 防止远程桌面等全屏页设置 statusBarHidden 后把 didSetStatusBarAppearance 置位并让
  // 其余页面回退成默认 light 白字）。iOS 27 起 UIKit 不再接受 RN StatusBar 全局 API，
  // 因此组件式 <StatusBar> 与 useAndroidStatusBarSync 仅在 Android 生效：覆盖启动闸门、
  // Modal extraWindows，以及澎湃 OS / Android 15+ 回前台与主题切换后的窗口外观重置。
  const firstLaunchGate = useLoginFirstLaunchLight();
  const splashHandoff = resolveStartupSplashHandoff(firstLaunchGate, mode);
  const stageTheme = splashHandoff.targetTheme ?? mode;
  const statusBarStyle = resolveStatusBarStyle({
    platform: Platform.OS,
    mode,
    splashActive,
    showNativeBridge: splashHandoff.showNativeBridge || nativeBridgeActive,
    stageTheme,
    inAuthGroup: isLoginStageSegment(segments[0]),
    customSplashStatusBarStyle: splashStatusBarStyle,
  });
  useAndroidStatusBarSync(statusBarStyle);
  const navigationTheme = useMemo(
    () =>
      createNavigationTheme(
        mode === 'dark' ? NavigationDarkTheme : NavigationLightTheme,
        colors,
      ),
    [mode, colors],
  );

  // 登录与本机首页偏好（伙伴段收起状态）就绪后再释放常驻 splash；深链同样在这里释放。
  // 显示模式偏好读回前不释放，避免已选浅色 / 深色的用户先看到系统外观再切换。
  useHomeStartupSplashRelease(preferenceReady ? releaseSplash : holdSplash);
  useEffect(() => {
    if (auth.isAuthenticated && auth.user?.id) {
      prefetchCachedHomeListState(auth.user.id);
      prefetchHistoryDiskIndex();
    }
  }, [auth.isAuthenticated, auth.user?.id]);

  useEffect(() => {
    if (auth.recoveringSession && preferenceReady) releaseSplash();
  }, [auth.recoveringSession, preferenceReady, releaseSplash]);

  // 启动链走完 = 本次热更 reload(如果有)确实落地:清掉 reload 闸门记录。
  // 只在目标 update 已成为当前运行版本时才清,判定在 markStartupOtaLaunchSuccess 内。
  useEffect(() => {
    if (auth.initialized) markStartupOtaLaunchSuccess();
  }, [auth.initialized]);

  // 同步启动图退场态，并在已登录且无登录/深链意图阻塞时检查冷热更后的移动端专属更新公告。
  useMobileReleaseNotice({
    splashActive,
    authenticated: auth.isAuthenticated,
    inAuthGroup: isLoginStageSegment(segments[0]),
    blockedByIntent: Boolean(pendingSharedTaskInvitation || pendingRelayJoin || pendingQrLogin),
  });

  useEffect(() => {
    if (!auth.initialized) return;
    if (segments.length && segments.join('/') !== 'index') finishColdStartNavigation();
    const inAuthGroup = segments[0] === '(auth)';
    // 供应商分享链接的提示页只说明「请在电脑上打开」,不读账号数据,未登录也直接显示。
    // 加入中转页未登录时只提示先登录(不发任何请求),同样直接显示。
    // 扫码页可直接显示；收到外部扫码请求时回到登录页确认协议。
    if (
      !auth.isAuthenticated &&
      !inAuthGroup &&
      (pendingQrLogin?.payload || (
        segments[0] !== 'provider-share' &&
        segments[0] !== 'relay-join' &&
        segments[0] !== 'qr-scan'
      ))
    ) {
      dismissStackToRoot(router);
      router.replace('/login');
      return;
    }
    if (auth.isAuthenticated && inAuthGroup) {
      dismissStackToRoot(router);
      if (pendingSharedTaskInvitation) router.replace('/shared-session');
      else if (pendingRelayJoin) router.replace('/relay-join');
      else router.replace('/');
    } else if (auth.isAuthenticated && pendingSharedTaskInvitation && segments.join('/') !== 'shared-session') {
      router.replace('/shared-session');
    }
  }, [auth.initialized, auth.isAuthenticated, pendingQrLogin, pendingRelayJoin, pendingSharedTaskInvitation, router, segments]);

  // 离开 /add-account 路由（例如 Android 系统返回键直接弹出页面）时清除扫码来源标记；
  // 仅在确实进入过 /add-account 后再离开时清除，避免 router.push('/add-account') 尚未提交
  // segments 时提前清掉标记。
  const wasOnAddAccountRef = useRef(false);
  useEffect(() => {
    const onAddAccount = segments[0] === 'add-account';
    if (onAddAccount) {
      wasOnAddAccountRef.current = true;
    } else if (wasOnAddAccountRef.current) {
      wasOnAddAccountRef.current = false;
      clearQrAddAccountSession();
    }
  }, [segments]);

  // 消费系统相机或官网深链带来的扫码登录请求：
  // - 未登录：登录页在协议门放行后接手；
  // - 已登录：保护当前会话，以添加账号模式打开 /add-account 发起 qr-claim，
  //   电脑允许后同账号无缝保留、不同账号自动添加并切换。
  useEffect(() => {
    if (!auth.initialized || auth.recoveringSession || !pendingQrLogin) return;
    const intent = takeQrLoginIntentForNavigation(pendingQrLogin.id, auth.isAuthenticated);
    if (!intent) return;
    if (!intent.payload) {
      Alert.alert(t('settings.qrLogin.wrongCode'));
      return;
    }
    startQrAddAccountSession();
    void auth.beginQrLogin(intent.payload);
    if (segments[0] !== 'add-account') router.push('/add-account');
  }, [auth, pendingQrLogin, router, segments, t]);

  useEffect(() => {
    if (!auth.isAuthenticated || !auth.accountDeletionRestored) return;
    auth.consumeAccountDeletionRestored();
    Alert.alert(
      loginText('accountDeletionRestoredTitle'),
      loginText('accountDeletionRestoredCopy'),
    );
  }, [
    auth.accountDeletionRestored,
    auth.consumeAccountDeletionRestored,
    auth.isAuthenticated,
  ]);

  if (auth.recoveringSession) return <CenteredScreen title={loginText('restoringSession')} />;
  if (!auth.initialized) return null;

  return (
    <NavigationThemeProvider value={navigationTheme}>
      <IncomingShareBridge />
      <ShortcutsForegroundBridge />
      {/* Android 专用:同步 RN StatusBar 栈与 Modal extraWindows;iOS 不得挂载 */}
      {Platform.OS === 'android' ? (
        <StatusBar style={statusBarStyle} />
      ) : null}
      <RemoteDesktopHost>
        <McpAppViewsProvider>
        <RecentMessageHistoriesProvider key={auth.accountGeneration}>
        <ResidentHomeListProvider>
        <HomeRosterStoreProvider>
        <PluginPromptReadsProvider>
        <AdaptiveNavigationStack accountGeneration={auth.accountGeneration} statusBarStyle={statusBarStyle} />
        </PluginPromptReadsProvider>
        </HomeRosterStoreProvider>
        </ResidentHomeListProvider>
        </RecentMessageHistoriesProvider>
        </McpAppViewsProvider>
      </RemoteDesktopHost>
      <TaskArchiveUndoHost />
      <MobileVoiceCallHost />
      <ChatInviteHost ready={auth.initialized && auth.isAuthenticated
        && segments[0] !== '(auth)' && segments[0] !== 'add-account'} />
      <GiftCardHost ready={auth.initialized && auth.isAuthenticated
        && segments[0] !== '(auth)' && segments[0] !== 'add-account'} />
    </NavigationThemeProvider>
  );
}

/**
 * handoff reporter 桥(PR4b Step 5b WHAT2,reporter 拓扑写死):
 * endpoint gate 在 root 层直接上报——挂在 Provider 内、随 status 变化派发
 * (pending→error→retry(pending)→ready 全程可上报,reducer 侧 ready 后单向锁定)。
 */
function EndpointHandoffBridge({
  status,
}: {
  status: 'pending' | 'ready' | 'error';
}) {
  const handoff = useLoginHandoff();
  const dispatch = handoff.dispatch;
  useEffect(() => {
    dispatch({ type: 'endpoint', status });
  }, [dispatch, status]);
  return null;
}

/** auth-init 上报桥(挂 AuthProvider 内;initialized 置位即上报含登录态)。 */
function AuthHandoffBridge() {
  const auth = useAuth();
  const handoff = useLoginHandoff();
  const dispatch = handoff.dispatch;
  useEffect(() => {
    if (!auth.initialized) return;
    dispatch({ type: 'auth-init', authenticated: auth.isAuthenticated });
  }, [auth.initialized, auth.isAuthenticated, dispatch]);
  return null;
}

/**
 * 预创建 worktree 恢复桥：
 * 手机在 worktree:create 前已持久化 recoveryKey reservation；进程可能在 create
 * 或 create-session 回包前被系统杀掉，这时页面 task 已不存在，不能等用户再次
 * 进入新建页才补偿。根部在同账号链路上线 / 回前台时读取小型恢复账本；当前
 * 进程仍有创建 task 的记录先跳过，避免与正常管线竞争，冷启动后再由被控端的
 * 登记匹配与 ownership guard 做最后裁决。
 */
function PrecreatedWorktreeRecoveryBridge() {
  const auth = useAuth();
  const {
    status: deviceLinkStatus,
    connectionEpoch,
    openLink,
    invoke,
  } = useDeviceLink();
  const inFlightRef = useRef<{
    accountId: string;
    promise: Promise<void>;
  } | null>(null);
  const accountId = auth.user?.id?.trim() ?? '';
  const ownerGenerationRef = useRef({ accountId: '', generation: 0 });
  if (ownerGenerationRef.current.accountId !== accountId) {
    ownerGenerationRef.current = {
      accountId,
      generation: ownerGenerationRef.current.generation + 1,
    };
  }
  const ownerGeneration = ownerGenerationRef.current.generation;

  const runRecovery = useCallback(async () => {
    if (
      !auth.initialized
      || !auth.isAuthenticated
      || !accountId
      || deviceLinkStatus !== 'online'
    ) {
      return;
    }
    // 连接重建与账号切换可能在同一时间触发多个恢复请求。相同账号复用
    // 当前运行；切换账号则等待旧账本完成后再处理新账号，不能因为一次
    // 竞态把新账号的恢复永久跳过。
    while (inFlightRef.current) {
      const previous = inFlightRef.current;
      await previous.promise;
      if (previous.accountId === accountId) return;
      if (inFlightRef.current === previous) {
        inFlightRef.current = null;
      }
    }
    const run = recoverUnownedPrecreatedWorktrees(accountId, {
      openLink,
      discardPrecreated: (deviceId, input) => invoke(
        deviceId,
        'worktree:discard-precreated',
        [input],
      ),
      cancelPrecreated: (deviceId, input) => invoke(deviceId, 'worktree:cancel-precreated', [input]),
      isSessionClaimed: (deviceId, sessionId) => isExactRemoteSessionClaimed(
        sessionId,
        (id) => invoke(deviceId, 'local-db:sessions:get', [id]),
      ),
      shouldDefer: (record) => (
        hasLiveNewSessionCreation(record.sessionId)
        || isPrecreatedWorktreeRegistrationInFlight(record.sessionId)
      ),
      // Account selection updates user/token while the AuthProvider stays mounted.
      // Fence this run against that owner generation so stable Device Link callbacks
      // cannot retarget an old account's recovery to the new client.
      isCurrent: () => (
        ownerGenerationRef.current.accountId === accountId
        && ownerGenerationRef.current.generation === ownerGeneration
      ),
    });
    const tracked = {
      accountId,
      promise: run.then(() => undefined, () => undefined),
    };
    inFlightRef.current = tracked;
    await tracked.promise;
    if (inFlightRef.current === tracked) {
      inFlightRef.current = null;
    }
  }, [
    accountId,
    auth.initialized,
    auth.isAuthenticated,
    connectionEpoch,
    deviceLinkStatus,
    invoke,
    openLink,
    ownerGeneration,
  ]);

  useEffect(() => {
    void runRecovery();
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') void runRecovery();
    });
    return () => subscription.remove();
  }, [runRecovery]);

  return null;
}

function RootAfterUpdateChannel({ channel }: { channel: UpdateChannel }) {
  // 自建变体:启动即生效的 JS 热更门(冷启动 check→fetch→reload,本次启动就跑上最新 JS)。
  // 内部 gate 自建 + 非 dev + updates 可用,其余直接 ready=true 不阻塞。见 useStartupOtaGate。
  const otaReady = useStartupOtaGate(channel);
  // 通知按钮会在锁屏时把 App 拉到后台启动:此时钥匙串读不出凭证,先不挂载业务树,
  // 等用户打开 App 再启动(见 useLockedLaunchGate)。手机已解锁时只多一次钥匙串读取。
  const credentialsReadable = useLockedLaunchGate();
  const carPlayCredentialsReadable = useCarPlayLaunchGate();
  // handoff reporter:OTA 门就绪在本层上报(reload 期间保持 pending,readiness 不推进)
  const handoff = useLoginHandoff();
  const dispatchHandoff = handoff.dispatch;
  useEffect(() => {
    if (otaReady) dispatchHandoff({ type: 'ota-ready' });
  }, [otaReady, dispatchHandoff]);
  // 符合整包分发策略的自建变体:启动时检查整包更新(runtimeVersion 变化 → 引导安装)。
  // TestFlight / 审核 / EAS 包为 no-op。JS 热更由上面的门 + expo-updates 处理,与此互补。
  useBundleUpdatePrompt({ auto: true, channel });
  // 自建变体:后台切回前台时静默补一次检查(OTA 静默 fetch 不 reload、整包仅强更提示)。
  // TestFlight 保留 OTA、跳过整包分支；非自建为 no-op。见 useResumeUpdateCheck。
  useResumeUpdateCheck(channel);
  // 专用 0.999.0 TestFlight 外测包: 检查独立 tf-release.json 并在有新 build 时引导跳官方 TestFlight。
  // 正式包(含苹果审核沙盒)、自建包与 Android 均为严格 no-op(0 请求、0 监听)。
  useTestFlightUpdatePrompt({ auto: true, enabled: otaReady });
  // 热更门未就绪(自建变体冷启动正在 check/fetch/reload)时不挂载业务树,避免闪旧 UI;
  // 期间根部常驻 splash 覆盖层在上面顶着,这里返回 null 即可。
  if (!otaReady) {
    return null;
  }
  // 与上面的门一样只返回 null，不另画启动画面:此时 App 在后台，没有人在看。
  if (!(carPlayCredentialsReadable ?? credentialsReadable)) return null;
  return (
    <AuthProvider>
      <AuthHandoffBridge />
      {/* 任务完成推送:注册同步 + 通知点击路由 + 前台横幅压制(不渲染 UI) */}
      <PushNotificationsBridge />
      <DeviceLinkProvider>
        {/* 通知按钮(允许一次 / 拒绝 / 回复)在后台经这里取得设备连接(不渲染 UI) */}
        <NotificationActionBridge />
        <CarPlayCompanionBridge />
        <WatchVoiceBridge />
        <TaskBadgeBridge />
        <PeerFileTransport />
        <PrecreatedWorktreeRecoveryBridge />
        <MobileOutboxBridge />
        <RemoteHistoryPrefetchBridge />
        <UsageWidgetBridge />
        <AgentActivityBridge />
        <ShortcutsRuntimeBridge />
        {/* 掌机模式:手柄语音键 / 焦点导航 / 副屏(仅含 cindy-handheld 的 Android 原生包,不渲染 UI) */}
        <HandheldModeBridge />
        {/* 渲染兜底:启动稳定后,页面树里任何一处渲染报错都落到这里,显示可重新加载的错误页而不是
            让 App 退出。只包页面树、留在 AuthProvider / DeviceLinkProvider 里面:重新加载只重挂页面,
            不会重建登录与设备连接——重建 AuthProvider 会让可能仍在途的令牌刷新与新实例的刷新
            各用同一个会轮换的令牌,被服务端拒绝时会清掉登录状态(登出)。 */}
        <RootErrorBoundary fallback={renderErrorFallback}>
          <NavigationGate />
        </RootErrorBoundary>
      </DeviceLinkProvider>
    </AuthProvider>
  );
}

/**
 * 端点闸门之后的应用主体:OTA 检查更新与业务树都在这里——保证「拉端点清单」
 * 严格先于「检查更新」(本组件只在端点闸门 ready 后才挂载)。
 */
function RootAfterEndpoints() {
  // 更新检查早于 AuthProvider，必须先恢复上次登录同步到本机的 canary 快照 + 设备 beta 开关。
  // 未持久化/读取失败一律 release；读取完成前不允许发任何 /manifest 或 /latest 请求。
  const channelGate = useUpdateChannelGate(IS_OTA_SELFHOST);
  // 未就绪期间由根部常驻 splash 覆盖层顶着,不再各自渲染 splash 实例(避免交接闪帧)。
  if (!channelGate.ready) return null;
  return <RootAfterUpdateChannel channel={channelGate.channel} />;
}

const PlatformWallpaperProvider = supportsAppWallpaper(Platform.OS) ? WallpaperProvider : Fragment;

function RootLayout() {
  useEffect(() => startLocalDiagnostics(), []);
  // 离开任务时只暂存历史快照，切到非活跃/后台时借助系统后台任务额度落盘（见 parkHistoryDiskWrite）。
  useEffect(() => startHistoryDiskBackgroundFlush({ beginWork: beginBackgroundWork }), []);
  // JS 报错兜底的启动窗口从根布局首次提交起算(见 jsErrorGuard):窗口内报错照旧致命,
  // 留给热更新的错误恢复回滚;窗口之后才显示错误页 / 继续运行。
  useEffect(() => {
    noteRootCommitted();
  }, []);
  // Dev-only:注册开发者菜单的"清缓存 + reload"项(内部 __DEV__ gate,生产为 no-op)。
  useEffect(() => {
    registerDevCacheMenu();
  }, []);
  // 旧版写在 AsyncStorage 的消息缓存会把安卓 6 MiB 库占满、导致发送失败(#5403);
  // 消息缓存已改存文件,启动时把剩余旧副本迁过去、腾出库空间。
  useEffect(() => {
    void migrateLegacySessionMessageCache().catch(() => undefined);
  }, []);
  // Dev-only:JS 停摆探测器,把 JS 线程忙死的时间边界钉进 Metro 日志流(内部 __DEV__ gate)。
  useEffect(() => startJsStallWatchdog(), []);
  // 使用统计(TapDB):这里只是"尝试"初始化——用户没同意过《隐私政策》时同意闸会
  // 直接挡回 not_consented,原生 SDK 一个字节都不会读写(见 analytics/mobileTapdb)。
  useEffect(() => {
    void initMobileTapdb();
  }, []);
  // 远程端点清单闸门(阻断式):冷启动第一步、先于 OTA 检查更新拉取 OSS 清单,
  // 回写 env live binding。拉不到 / 清单非法 → 错误屏等用户重试,无缓存与超时兜底;
  // __DEV__ 直接放行。ready 前 RootAfterEndpoints(含 OTA 门与业务树)不挂载。
  const endpointGate = useStartupEndpointGate();
  // 强更阻断态(自建线整包更新命中 minVersion 门槛):模块级 store,启动检查 / 设置页手动
  // 检查 / resume 静默检查三条路径中任一命中即置位。置位后整棵业务树不挂载。
  const forcedUpdate = useForcedUpdate();
  // 所有 hook 已在上方调用,下面条件返回不违反 hooks 规则。
  // GestureHandlerRootView 必须在根部常驻(RNGH 官方要求;缺失时 Android 手势整体不响应)。
  // 各分支都包同一层,避免闸门状态切换时 root 重挂。
  let body: ReactElement | null;
  if (endpointGate.status === 'error') {
    // 白底体系(PR4a):错误屏包 MobileLoginHandoffStage(品牌显示),阻断内容层
    // 透明置于其上——阻断语义不变:没有"跳过 / 稍后再说",只有重试。
    body = (
      <MobileLoginHandoffStage staticBrand>
        <StartupGateBlockedContent
          title={loginText('endpointGateTitle')}
          subtitle={loginText('endpointGateSubtitle').replace(
            '{reason}',
            endpointGate.reason ?? 'unknown',
          )}
          actionLabel={loginText(
            endpointGate.canResetToDev ? 'endpointGateResetToDev' : 'retry',
          )}
          onAction={
            endpointGate.canResetToDev
              ? endpointGate.resetToDev
              : endpointGate.retry
          }
        />
      </MobileLoginHandoffStage>
    );
  } else if (forcedUpdate) {
    // 强更闸门:与端点错误屏同一套阻断体系(白底品牌宿主 + 唯一出口),没有"稍后 / 跳过"
    // ——点「去更新」跳出去安装,回到 App 仍是这一屏,直到装上不低于门槛的版本。
    // 业务树整体不挂载,含 AuthProvider / DeviceLinkProvider / 预创建 worktree 恢复桥:
    // 强更期间不该发起任何 Device Link 调用;恢复账本是持久化的,阻断解除后下次启动照常补偿。
    body = (
      <MobileLoginHandoffStage staticBrand>
        <ForcedUpdateGateContent target={forcedUpdate} />
      </MobileLoginHandoffStage>
    );
  } else if (endpointGate.status === 'pending') {
    // pending 期间由 StartupSplashOverlay 顶着,不渲染业务内容。
    body = null;
  } else {
    body = <RootAfterEndpoints />;
  }
  return (
    <GestureHandlerRootView style={styles.gestureRoot}>
      <OutsideTapProvider>
      <SafeAreaProvider>
        <AdaptiveWindowProvider>
        <ThemeProvider>
        <PlatformWallpaperProvider>
          {/* 语言 Provider 常驻 root:恢复持久化 override,覆盖含 (auth) 在内的全部屏幕 */}
          <LocaleProvider>
            {/* handoff Provider 常驻 root(PR4b):闸门屏切换不重置衔接状态机 */}
            <MobileLoginHandoffProvider>
              <EndpointHandoffBridge status={endpointGate.status} />
              {/* 启动闸门全程共用这一个 splash 实例;需要用户交互的闸门屏
                  (端点错误 / 强更阻断)才隐藏它 */}
              <StartupSplashOverlay
                hidden={endpointGate.status === 'error' || forcedUpdate !== null}
              >
                <StartupSplashStatusBarBridge
                  blocked={endpointGate.status === 'error' || forcedUpdate !== null}
                />
                <ConnectionNoticeProvider>{body}</ConnectionNoticeProvider>
                <AndroidUpdateSheet />
                <MobileUpdateNoticeSheet />
              </StartupSplashOverlay>
            </MobileLoginHandoffProvider>
          </LocaleProvider>
        </PlatformWallpaperProvider>
        </ThemeProvider>
        </AdaptiveWindowProvider>
      </SafeAreaProvider>
      </OutsideTapProvider>
    </GestureHandlerRootView>
  );
}

/**
 * 渲染兜底页:与启动闸门同一套阻断内容层(标题 / 说明 / 唯一动作),唯一动作是重新加载——
 * 丢弃出错的页面树并重新挂载它。
 */
function renderErrorFallback(retry: () => void): ReactElement {
  return (
    <MobileLoginHandoffStage staticBrand>
      <StartupGateBlockedContent
        title={loginText('renderErrorTitle')}
        subtitle={loginText('renderErrorSubtitle')}
        actionLabel={loginText('renderErrorAction')}
        onAction={retry}
      />
    </MobileLoginHandoffStage>
  );
}

/**
 * 启动闸门阻断内容层(StartupBlockedScreen 的白底体系消费变体,PR4a):
 * 品牌视觉由 MobileLoginHandoffStage 宿主拥有,本层背景透明、内容沉到下半屏
 * (避开品牌三要素),仅承载标题/说明/唯一动作。端点闸门与强更闸门共用本层
 * ——阻断语义一致:没有"跳过 / 稍后再说",只有一个出口。端点错误屏的文案 key 化
 * Release 覆盖失败时唯一动作改为返回 Dev；其它失败仍为 retry。
 */
function StartupGateBlockedContent({
  title,
  subtitle,
  actionLabel,
  onAction,
}: {
  title: string;
  subtitle?: string;
  actionLabel: string;
  onAction: () => void;
}) {
  const gateStyles = useThemedStyles(makeGateStyles);
  return (
    <View style={gateStyles.root}>
      <Text style={gateStyles.title}>{title}</Text>
      {subtitle ? <Text style={gateStyles.subtitle}>{subtitle}</Text> : null}
      <Pressable
        accessibilityRole="button"
        onPress={onAction}
        style={({ pressed }) => [
          gateStyles.retryButton,
          pressed && gateStyles.retryButtonPressed,
        ]}
      >
        <Text style={gateStyles.retryLabel}>{actionLabel}</Text>
      </Pressable>
    </View>
  );
}

/**
 * 强更闸门内容层:命中 minVersion 门槛时的阻断屏,唯一出口是「去更新」
 * (iOS 跳 itms-services / App Store,Android 跳应用商店或 APK 直下)。
 * 复用既有 update.* 文案(forcedTitle / bundleAvailableBody / releaseNotes / goUpdate),
 * 不新增术语;t() 在此消费,保证语言切换即时生效。
 */
function ForcedUpdateGateContent({ target }: { target: ForcedUpdateTarget }) {
  const { t } = useTranslation();
  // 阻断期间业务树不挂载 → useResumeUpdateCheck 也停了,本进程不会再拉 /latest。
  // 所以阻断屏自带一次"回前台重新核对":服务端撤回误下发的门槛后,用户切出去再回来
  // 即自动解除,不必杀进程冷启动。拉取失败一律维持阻断(不能靠断网绕过)。
  useForcedUpdateRecheck();
  const notes = target.releaseNotes?.trim();
  const subtitle = [
    t('update.bundleAvailableBody'),
    notes ? t('update.releaseNotes', { notes }) : '',
  ].join('');
  return (
    <StartupGateBlockedContent
      title={t('update.forcedTitle')}
      subtitle={subtitle}
      actionLabel={t('update.goUpdate')}
      onAction={() => openBundleInstall(target)}
    />
  );
}

const makeGateStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: {
      alignItems: 'center',
      // 背景透明:品牌层(立绘/字标/渐变)由宿主渲染,本层只放阻断内容
      flex: 1,
      gap: spacing.sm,
      justifyContent: 'flex-end',
      padding: spacing.xl,
      paddingBottom: spacing.xxl * 3,
    },
    title: {
      color: colors.textPrimary,
      fontSize: typeScale.title,
      lineHeight: lineHeight.title,
      fontWeight: fontWeight.semibold,
    },
    subtitle: {
      color: colors.textSecondary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      textAlign: 'center',
    },
    retryButton: {
      backgroundColor: colors.textPrimary,
      borderRadius: radius.control,
      marginTop: spacing.md,
      paddingHorizontal: spacing.xl,
      paddingVertical: spacing.sm,
    },
    retryButtonPressed: {
      opacity: 0.7,
    },
    retryLabel: {
      color: colors.ctaText,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
  });

const styles = StyleSheet.create({
  gestureRoot: {
    flex: 1,
  },
});

export default RootLayout;
