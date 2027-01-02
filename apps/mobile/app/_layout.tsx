import { useCarPlayLaunchGate } from '@/carplay/useCarPlayLaunchGate';
import { CarPlayCompanionBridge } from '@/carplay/CarPlayCompanionBridge';
import { WatchVoiceBridge } from '@/watch-voice/WatchVoiceBridge';
import { VoiceKeyboardBridge } from '@/voice-keyboard/VoiceKeyboardBridge';
import { OwnedSharedTasksProvider } from '@/session/OwnedSharedTasksProvider';
import { SharedTaskListProvider } from '@/session/SharedTaskList';
import { rootStackScreenAnimation } from '@/session/taskListNavigationPolicy';
import { recoverUnownedPrecreatedWorktrees } from '@/session/completePrecreatedWorktreeRecovery';
import { recentTaskKey } from '@/session/recentTasks';
import { TaskListTransitionContext, useTaskListTransition } from '@/session/SessionDrawerNavigationContext';
import { readComposerEntry } from '@/session/composerMorph';
import { RecentMessageHistoriesProvider } from '@/session/RecentMessageHistories';
import { McpAppViewsProvider } from '@/session/McpAppViews';
import { ResidentHomeListProvider } from '@/session/ResidentHomeList';
import { SessionPaneMotionProvider } from '@/session/sessionPaneMotion';
import { sessionPanesCanSlide } from '@/session/NativeResidentHistory';
import { HomeRosterStoreProvider } from '@/session/HomeRosterContext';
import { PluginPromptReadsProvider } from '@/plugins/PluginPromptReadsContext';
import { AndroidUpdateSheet } from '@/update/AndroidUpdateSheet';
import { MobileUpdateNoticeSheet } from '@/update/MobileUpdateNoticeSheet';
import { useMobileReleaseNotice } from '@/update/useMobileReleaseNotice';
import { PeerFileTransport } from '@/device-link/peerFileTransport';
import { FileDownloadBridge } from '@/session/FileDownloadBridge';
import { CloudComputerEntryPrefetchBridge } from '@/device-link/CloudComputerEntryPrefetchBridge';
import { noteRootCommitted } from '@/debug/jsErrorGuard';
import { startLocalDiagnostics } from '@/debug/localDiagnostics';
import { startMobileStructuredDiagnostics } from '@/debug/mobileStructuredDiagnostics';
import { StructuredDiagnosticsBridge } from '@/debug/StructuredDiagnosticsBridge';
import { startHistoryDiskBackgroundFlush } from '@/session/historyDiskBackgroundFlush';
import { beginBackgroundWork } from '@/notifications/backgroundWork';
import { MobileOutboxBridge } from '@/session/MobileOutboxBridge';
import { RemoteHistoryPrefetchBridge } from '@/session/RemoteHistoryPrefetchBridge';
import { UsageWidgetBridge } from '@/widgets/UsageWidgetBridge';
import { AgentActivityBridge } from '@/widgets/AgentActivityBridge';
import { ShortcutsForegroundBridge, ShortcutsRuntimeBridge } from '@/shortcuts/ShortcutsBridge';
import { HandheldModeBridge } from '@/handheld/HandheldModeBridge';
import { DeferredStartupMount } from '@/session/useDeferredStartupMount';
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
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { dismissStackToRoot } from '@/utils/navigationReset';
import { clearQrAddAccountSession, usePendingQrLoginIntent } from '@/auth/qrLoginIntent';
import { useQrLoginLinkNavigation } from '@/auth/useQrLoginLinkNavigation';
import { useLoginFirstLaunchLight } from '@/auth/loginFirstLaunchGate';
import { loginText } from '@/auth/loginMessages';
import { resolveStartupSplashHandoff } from '@/auth/startupSplashContinuity';
import {
  MobileLoginHandoffProvider,
  useLoginHandoff,
} from '@/auth/MobileLoginHandoffContext';
import { DeviceLinkProvider } from '@/device-link/DeviceLinkContext';
import { useDeviceLinkPeerConnection } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { PushNotificationsBridge } from '@/notifications/PushNotificationsBridge';
import { NotificationActionBridge } from '@/notifications/NotificationActionBridge';
import { useLockedLaunchGate } from '@/notifications/lockedLaunchGate';
import { TaskBadgeBridge } from '@/notifications/TaskBadgeBridge';
import { GestureHandlerRootView } from '@/platform/gestureHandler';
import { OutsideTapProvider } from '@/platform/OutsideTap';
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
import { MobileVoiceOverlayHost } from '@/session/MobileVoiceOverlayHost';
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
import { DEDICATED_TESTFLIGHT_VERSION } from '@/update/testFlightUpdate';
import {
  openTestFlightUpdate,
  useTestFlightUpdatePrompt,
} from '@/update/useTestFlightUpdatePrompt';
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
import '@/session/modelDisplayNameCache';
import { finishColdStartNavigation } from '@/session/mobileSessionResume';
import { IncomingShareBridge } from '@/session/IncomingShareBridge';
import { usePendingSharedTaskInvitationIntent } from '@/device-link/sharedTaskInvitationIntent';
import { usePendingRelayJoinIntent } from '@/device-link/relayJoinIntent';
import { removeLegacyClipboardInvitationHistory } from '@/device-link/legacyClipboardInvitationHistory';
import { useHomeStartupSplashRelease } from '@/session/useHomeMode';
import { getHomeDeviceDirectoryScopeKey, prefetchCachedHomeListState } from '@/session/mobileHomeListCache';
import { prefetchChatHistoryDisk } from '@/chat/chatHistoryStore';
import { prefetchHistoryDiskIndex } from '@/session/remoteHistoryDiskCache';
import {
  resolveMobileOnboardingRedirect,
  useMobileOnboardingState,
} from '@/onboarding/mobileOnboardingStore';
import { useUnassignedIncomingShareBatches } from '@/session/incomingShare';
import { RemoteDesktopHost } from '@/remote-desktop/RemoteDesktopHost';
import { ChatInviteHost } from '@/chat/ChatInviteHost';
import { GiftCardHost } from '@/gift-card/GiftCardHost';
import { TaskArchiveUndoHost } from '@/session/TaskArchiveUndoNotice';
import { MobileVoiceCallHost } from '@/voice-call/MobileVoiceCallHost';

const holdSplash = () => undefined;

function AdaptiveNavigationStack({ accountGeneration, statusBarStyle }: {
  accountGeneration: number; statusBarStyle: ResolvedStatusBarStyle;
}) {
  const { colors } = useTheme();
  const windowGeometry = useAdaptiveWindow();
  const { instant, run: switchFromTaskList, finish: finishTaskListSwitch } = useTaskListTransition();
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
        animation: rootStackScreenAnimation(Platform.OS, route.params, instant),
        headerShown: false,
        title: '',
        contentStyle: { backgroundColor: colors.surface },
        ...(Platform.OS === 'ios' || Platform.OS === 'android'
          ? { statusBarStyle }
          : null),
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
      <Stack.Screen name="settings/wallpaper" options={{ fullScreenGestureEnabled: false }} />
      <Stack.Screen name="sessions/new" options={({ route }) => ({
        animation: Platform.OS === 'android'
          || readComposerEntry((route.params as { composerMorph?: string } | undefined)?.composerMorph)
          ? 'none' : 'default',
      })} />
      <Stack.Screen
        name="add-account"
        options={{ animation: 'fade', gestureEnabled: false }}
      />
      <Stack.Screen
        name="onboarding"
        options={{ animation: 'none', gestureEnabled: false, headerShown: false }}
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
  const pendingRelayJoin = Boolean(usePendingRelayJoinIntent()?.link);
  const pendingQrLogin = usePendingQrLoginIntent();
  const hasPendingIncomingShare = useUnassignedIncomingShareBatches().length > 0;
  const auth = useAuth();
  const router = useRouter();
  const segments = useSegments();
  const mobileOnboardingState = useMobileOnboardingState(auth.user?.id ?? null);
  useEffect(() => { void removeLegacyClipboardInvitationHistory(); }, []);
  const { mode, colors, preferenceReady } = useTheme();
  const { releaseSplash, splashActive, nativeBridgeActive, splashStatusBarStyle } = useStartupSplash();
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

  useHomeStartupSplashRelease(preferenceReady ? releaseSplash : holdSplash);
  useEffect(() => {
    if (auth.isAuthenticated && auth.user?.id) {
      const owner = getMobileAuthOwner();
      const scopeKey = owner.accountKey ? getHomeDeviceDirectoryScopeKey(owner.accountKey) : auth.user.id;
      prefetchCachedHomeListState(auth.user.id, scopeKey);
      prefetchHistoryDiskIndex();
      prefetchChatHistoryDisk();
    }
  }, [auth.isAuthenticated, auth.user?.id]);

  useEffect(() => {
    if (auth.recoveringSession && preferenceReady) releaseSplash();
  }, [auth.recoveringSession, preferenceReady, releaseSplash]);

  useEffect(() => {
    if (auth.initialized) markStartupOtaLaunchSuccess();
  }, [auth.initialized]);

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

  useEffect(() => {
    const blockedByIntent = Boolean(
      pendingSharedTaskInvitation ||
        pendingRelayJoin ||
        pendingQrLogin ||
        hasPendingIncomingShare,
    );
    const redirect = resolveMobileOnboardingRedirect({
      initialized: auth.initialized,
      isAuthenticated: auth.isAuthenticated,
      onboardingState: mobileOnboardingState,
      segments,
      blockedByIntent,
    });
    if (redirect === '/onboarding') {
      dismissStackToRoot(router);
      router.replace('/onboarding');
    } else if (redirect === '/') {
      router.replace('/');
    }
  }, [
    auth.initialized,
    auth.isAuthenticated,
    hasPendingIncomingShare,
    mobileOnboardingState,
    pendingQrLogin,
    pendingRelayJoin,
    pendingSharedTaskInvitation,
    router,
    segments,
  ]);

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

  useQrLoginLinkNavigation();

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
      <DeferredStartupMount waitForSplash={false}>
        <ShortcutsForegroundBridge />
      </DeferredStartupMount>
      {Platform.OS === 'android' ? (
        <StatusBar style={statusBarStyle} />
      ) : null}
      <RemoteDesktopHost>
        <McpAppViewsProvider>
        <SessionPaneMotionProvider key={auth.accountGeneration} enabled={sessionPanesCanSlide}>
        <RecentMessageHistoriesProvider>
        <ResidentHomeListProvider>
        <HomeRosterStoreProvider>
        <PluginPromptReadsProvider>
        <OwnedSharedTasksProvider>
          <AdaptiveNavigationStack accountGeneration={auth.accountGeneration} statusBarStyle={statusBarStyle} />
        </OwnedSharedTasksProvider>
        </PluginPromptReadsProvider>
        </HomeRosterStoreProvider>
        </ResidentHomeListProvider>
        </RecentMessageHistoriesProvider>
        </SessionPaneMotionProvider>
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

function PrecreatedWorktreeRecoveryBridge() {
  const auth = useAuth();
  const { openLink, invoke } = useDeviceLinkActions();
  const { status: deviceLinkStatus, connectionEpoch } = useDeviceLinkPeerConnection();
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

function DeferredStartupBridges() {
  return (
    <DeferredStartupMount>
      <CarPlayCompanionBridge />
      <WatchVoiceBridge />
      <RemoteHistoryPrefetchBridge />
      <CloudComputerEntryPrefetchBridge />
      <UsageWidgetBridge />
      <AgentActivityBridge />
      <ShortcutsRuntimeBridge />
      <HandheldModeBridge />
    </DeferredStartupMount>
  );
}

function RootAfterUpdateChannel({ channel }: { channel: UpdateChannel }) {
  const otaReady = useStartupOtaGate(channel);
  const credentialsReadable = useLockedLaunchGate();
  const carPlayCredentialsReadable = useCarPlayLaunchGate();
  const handoff = useLoginHandoff();
  const dispatchHandoff = handoff.dispatch;
  useEffect(() => {
    if (otaReady) dispatchHandoff({ type: 'ota-ready' });
  }, [otaReady, dispatchHandoff]);
  useBundleUpdatePrompt({ auto: true, channel });
  useResumeUpdateCheck(channel);
  useTestFlightUpdatePrompt({ auto: true, enabled: otaReady });
  if (!otaReady) {
    return null;
  }
  if (!(carPlayCredentialsReadable ?? credentialsReadable)) return null;
  return (
    <AuthProvider>
      <AuthHandoffBridge />
      <PushNotificationsBridge />
      <VoiceKeyboardBridge />
      <DeviceLinkProvider>
        <NotificationActionBridge />
        <TaskBadgeBridge />
        <PeerFileTransport />
        <FileDownloadBridge />
        <PrecreatedWorktreeRecoveryBridge />
        <MobileOutboxBridge />
        <StructuredDiagnosticsBridge />
        <DeferredStartupBridges />
        <RootErrorBoundary fallback={renderErrorFallback}>
          <NavigationGate />
        </RootErrorBoundary>
      </DeviceLinkProvider>
    </AuthProvider>
  );
}

function RootAfterEndpoints() {
  const channelGate = useUpdateChannelGate(IS_OTA_SELFHOST);
  if (!channelGate.ready) return null;
  return <RootAfterUpdateChannel channel={channelGate.channel} />;
}

const PlatformWallpaperProvider = supportsAppWallpaper(Platform.OS) ? WallpaperProvider : Fragment;

function RootLayout() {
  useEffect(() => startLocalDiagnostics(), []);
  useEffect(() => startMobileStructuredDiagnostics(), []);
  useEffect(() => startHistoryDiskBackgroundFlush({ beginWork: beginBackgroundWork }), []);
  useEffect(() => {
    noteRootCommitted();
  }, []);
  useEffect(() => {
    registerDevCacheMenu();
  }, []);
  useEffect(() => {
    void migrateLegacySessionMessageCache().catch(() => undefined);
  }, []);
  useEffect(() => startJsStallWatchdog(), []);
  useEffect(() => {
    void initMobileTapdb();
  }, []);
  const endpointGate = useStartupEndpointGate();
  const forcedUpdate = useForcedUpdate();
  let body: ReactElement | null;
  if (endpointGate.status === 'error') {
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
    body = (
      <MobileLoginHandoffStage staticBrand>
        <ForcedUpdateGateContent target={forcedUpdate} />
      </MobileLoginHandoffStage>
    );
  } else if (endpointGate.status === 'pending') {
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
          <LocaleProvider>
            <MobileLoginHandoffProvider>
              <EndpointHandoffBridge status={endpointGate.status} />
              <StartupSplashOverlay
                hidden={endpointGate.status === 'error' || forcedUpdate !== null}
              >
                <StartupSplashStatusBarBridge
                  blocked={endpointGate.status === 'error' || forcedUpdate !== null}
                />
                <ConnectionNoticeProvider>{body}</ConnectionNoticeProvider>
                <AndroidUpdateSheet />
                <MobileUpdateNoticeSheet />
                <MobileVoiceOverlayHost />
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

function ForcedUpdateGateContent({ target }: { target: ForcedUpdateTarget }) {
  const { t } = useTranslation();
  useForcedUpdateRecheck();
  const notes = target.releaseNotes?.trim();
  const isTestFlight = target.source === 'testflight';
  const testFlightVersionLabel = target.buildNumber
    ? (target.version && target.version !== DEDICATED_TESTFLIGHT_VERSION
        ? `${target.version} (${target.buildNumber})`
        : target.buildNumber)
    : target.version;
  const body = isTestFlight
    ? t('update.testFlightAvailableBody', { version: testFlightVersionLabel })
    : t('update.bundleAvailableBody');
  const subtitle = [
    body,
    notes ? t('update.releaseNotes', { notes }) : '',
  ].join('');
  return (
    <StartupGateBlockedContent
      title={t('update.forcedTitle')}
      subtitle={subtitle}
      actionLabel={t('update.goUpdate')}
      onAction={() => {
        if (isTestFlight) {
          void openTestFlightUpdate({
            tfVersion: DEDICATED_TESTFLIGHT_VERSION,
            buildNumber: target.buildNumber ?? '',
            formalVersion: target.version,
            testflightUrl: target.installUrl,
          });
          return;
        }
        openBundleInstall(target);
      }}
    />
  );
}

const makeGateStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: {
      alignItems: 'center',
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
