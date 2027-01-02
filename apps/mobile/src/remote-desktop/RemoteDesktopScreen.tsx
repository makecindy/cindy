import { RemoteKeyboardLayout, RemoteKeyboardPanel, useRemoteKeyboardMotion } from "./RemoteKeyboardLayout";
import { deviceDisplayName } from "@/device-link/deviceName";
import {
  foldDesktopHardware,
  foldDesktopLayout,
  foldDesktopRegion,
} from "./foldDesktopLayout";
import { useAdaptiveWindow } from "@/platform/AdaptiveWindowContext";
import { getSceneAppState, subscribeSceneAppState } from "@/platform/appForegroundState";
import { controlRegion } from "@/platform/windowGeometry";
import { FoldDesktopKeyboard } from "./FoldDesktopKeyboard";
import { remoteClipboardIntent } from "./remoteKeyInput";
import { RemoteKeySurface, type SystemKeyAction } from "./RemoteKeySurface";
import {
  AllWindowsIcon,
  OmarchyMenuIcon,
  PostureClosedIcon,
  PostureFlatIcon,
  PostureOpenIcon,
  ShowDesktopIcon,
  WorkspaceLeftIcon,
  WorkspaceRightIcon,
} from "./RemoteDesktopIcons";
import { FoldTouchpad } from "./FoldTouchpad";
import {
  FoldDesktopBezel,
  FoldDesktopDeck,
  FoldDesktopSkinSwitch,
  retroDesktopViewport,
  foldDesktopSkinColors,
} from "./FoldDesktopSkin";
import { useFoldSkinPreference } from "./useFoldSkinPreference";
import {
  useCallback,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentRef,
} from "react";
import {
  Alert,
  ActivityIndicator,
  Dimensions,
  StatusBar,
  Keyboard,
  type KeyboardEvent,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from "react-native";
import Animated from "react-native-reanimated";
import {
  ChevronDown,
  Keyboard as KeyboardIcon,
  Languages,
  LayoutGrid,
  Monitor,
  Smartphone,
  Search,
  type LucideIcon,
} from "lucide-react-native";
import { useReduceMotionEnabled } from "@/hooks/useReduceMotion";
import { motionDuration } from "@/theme/tokens";
import {
  Stack,
  useLocalSearchParams,
  useRouter,
  useIsFocused,
} from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { connectionDiagnostics } from "./connectionDiagnostics";
import { fittedDisplayModes } from "./fittedDisplayModes";
import { controlFailureAction, remoteDesktopErrorCode } from "./controlFailure";
import { transferClipboardContent } from "./clipboardTransfer";
import * as Clipboard from "expo-clipboard";
import { RemoteDesktopClipboardButton } from "./RemoteDesktopClipboardButton";
import { RemoteDesktopMouseControls } from "./RemoteDesktopMouseControls";
import { useTranslation } from "react-i18next";
import {
  RemoteDesktopViewerSession,
  REMOTE_DESKTOP_CONNECTION_TIMEOUT_MS,
  viewerDisplaySize,
  RemoteDesktopViewerMedia,
  remoteDesktopAttemptEndReason,
  remoteDesktopFailureKey,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_DESKTOP_MAX_FRAME_BYTES,
  REMOTE_DESKTOP_NETWORK,
  REMOTE_DESKTOP_ICE_SERVERS,
  isRemoteDesktopCursor,
  type RemoteDesktopCursor,
  REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS,
  isDesktopInput,
  type DesktopInput,
  type RemoteDesktopCapabilities,
  type RemoteDesktopLease,
  type RemoteDesktopRequest,
  type RemoteDesktopVideoSettings,
  type RemoteDesktopDisplayMode,
  isRemoteDesktopChannelRequest,
  isRemoteDesktopPrivacyStartUnsupported,
  isScopedPeer,
  parseRemoteDesktopChannelReply,
  remoteDesktopChannelTimeoutMs,
} from "@cindy/device-link";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import { deviceConnectionIsDirect } from "@/device-link/deviceManagementConnection";
import { BACKGROUND_TRANSITION_TIMEOUT_MS } from "@/device-link/backgroundConnection";
import { useAuth } from "@/auth/AuthContext";
import { DEVICE_LINK_API_BASE_URL } from "@/config/env";
import { getSelfHostedRelayRouteGeneration } from "@/device-link/selfHostedRelayRouting";
import {
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
  desktopStunServers,
  remoteDesktopVideoIcePath,
  resolveDesktopVideoIceConfig,
  selectDesktopAnswerIce,
  type DesktopVideoIceConfig,
} from "@cindy/device-link";
import { Text } from "@/components/AppText";
import { ErrorNotice, ErrorNoticeAction } from "@/components/ErrorNotice";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";
import { useScreenEdgePadding } from "@/components/screenEdgeInsets";
import { goBackGuarded } from "@/utils/backGuard";
import { mobileDebugEnabled, mobileDebugLog } from "@/debug/mobileDebugLog";
import {
  recordRemoteDesktopMediaFallbackDiagnostic,
  recordTurnConfigDiagnostic,
  remoteDesktopFallbackReason,
} from "@/debug/structuredDiagnosticEvents";
import {
  RTC_DIAGNOSTIC_REVISION,
  createRtcDiagnosticThrottle,
  rtcDiagnosticSummary,
} from "./rtcDiagnostics";
import {
  fontWeight,
  darkColors,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { remotePresentation } from "../../modules/cindy-remote-presentation/src";
import { remoteDesktopViewerHtml } from "./viewerHtml";
import { ANDROID_SIDE_TOOLBAR_WIDTH } from "./geometry";
import {
  NativeRemoteDesktopView,
  nativeMediaCommands,
  type NativeRemoteDesktopHandle,
} from "./NativeRemoteDesktopView";
import { useMouseButtonsPreference } from "./useMouseButtonsPreference";
import { useInputModePreference } from "./useInputModePreference";
import { useAutoUnlockSettings } from "./useAutoUnlockSettings";
import { supportsAutoUnlock } from "./autoUnlockSupport";
import {
  useLockOnExitPreference,
  useIdleTimeoutPreference,
} from "./useLockOnExitPreference";
import { useRemoteDesktopSafety } from "./useRemoteDesktopSafety";
import { useVideoSettingsPreference } from "./useVideoSettingsPreference";
import { useConnectionRoutePreference } from "./useConnectionRoutePreference";
import {
  MobileVideoRoute,
  type MobileVideoPreference,
} from "./videoRoutePreference";
import { createFirstFrameWatch } from "./firstFrameEvidence";
import { usePictureInPicturePreference } from "./usePictureInPicturePreference";
import { LiveScreenSettings } from "./LiveScreenSettings";
import { PermissionGuide } from "./PermissionGuide";
import { navigationChrome } from "@/theme/tokens";
import { RemoteDesktopBackButton } from "./RemoteDesktopBackButton";
import { RemoteDesktopWindows } from "./RemoteDesktopWindows";
import { RemoteDesktopNetworkStatus } from "./RemoteDesktopNetworkStatus";
import { readVideoReceiveQuality } from "@cindy/maker-shared/remote-desktop-quality";
import {
  createNetworkStatsStore,
  useNetworkHasVideoQuality,
  useNetworkLatency,
} from "./networkStatsStore";
import {
  findRememberedMode,
  readRememberedResolution,
  rememberResolution,
} from "./resolutionMemory";
import {
  RemoteDesktopControls,
  RemoteDesktopDisconnect,
} from "./RemoteDesktopControls";
import {
  RemoteDesktopPanel,
  RemoteDesktopToolbar,
} from "./RemoteDesktopChrome";
import type { RemoteDesktopDeviceButton } from "./RemoteDesktopChrome";
import {
  LIVE_SCREEN_ICONS,
  LIVE_SCREEN_NOT_IN_MENU,
  LIVE_SCREEN_POSTURES,
  LIVE_SCREEN_TOOLBAR_BUTTONS,
  parseLiveScreenParam,
} from "./liveScreen";
import {
  LiveScreenControls,
  type LiveScreenAction,
  type LiveScreenPicture,
} from "./LiveScreenControls";

type Mode = "pointer" | "touch" | "pan";
type ChannelOutcome =
  | { kind: "result"; value: unknown }
  | { kind: "relay" }
  | { kind: "error"; code: string };
const KEY_BAR_HEIGHT = 44;
const POSTURE_ICONS: Record<string, LucideIcon> = {
  "posture-closed": PostureClosedIcon,
  "posture-open": PostureOpenIcon,
  "posture-flat": PostureFlatIcon,
};
const LABELS: Record<string, string> = {
  Minus: "− _",
  Equal: "= +",
  BracketLeft: "[ {",
  BracketRight: "] }",
  Backslash: "\\ |",
  Semicolon: "; :",
  Quote: "' \"",
  Comma: ", <",
  Period: ". >",
  Slash: "/ ?",
  Backquote: "` ~",
  Backspace: "⌫",
  Escape: "Esc",
  PageUp: "PgUp",
  PageDown: "PgDn",
  ControlLeft: "Ctrl",
  ControlRight: "Ctrl",
  AltLeft: "Alt",
  AltRight: "Alt",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
  MetaLeft: "Meta",
  MetaRight: "Meta",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
};

const closingViewers = new Map<string, Promise<void>>();

export default function RemoteDesktopScreen() {
  const {
    deviceId: rawId,
    deviceName: rawName,
    handoff: rawHandoff,
    liveScreen: rawScreen,
  } = useLocalSearchParams<{
    deviceId: string;
    deviceName?: string;
    handoff?: string;
    liveScreen?: string;
  }>();
  const deviceId = typeof rawId === "string" ? rawId : "";
  const deviceName = deviceDisplayName(
    deviceId,
    typeof rawName === "string" ? rawName : undefined,
  );
  const handoff =
    typeof rawHandoff === "string" && rawHandoff ? rawHandoff : undefined;
  const router = useRouter();
  const focused = useIsFocused();
  return (
    <>
      <Stack.Screen
        options={{
          headerShown: false,
          gestureEnabled: false,
          statusBarHidden: true,
        }}
      />
      <RemoteDesktopSession
        key={JSON.stringify([deviceId, handoff, rawScreen])}
        deviceId={deviceId}
        deviceName={deviceName}
        handoff={handoff}
        screen={typeof rawScreen === "string" ? rawScreen : undefined}
        focused={focused}
        onBack={() => goBackGuarded(router)}
        onOpenRemoteTerminal={
          !handoff && !rawScreen && deviceId && !isScopedPeer(deviceId)
            ? () =>
                router.push({
                  pathname: "/devices/terminal/[deviceId]",
                  params: { deviceId, deviceName },
                })
            : undefined
        }
      />
    </>
  );
}

export function RemoteDesktopSession({
  deviceId,
  deviceName,
  handoff,
  screen: screenParam,
  focused,
  onBack,
  onRestore,
  onVisibility,
  onEnded,
  onOpenRemoteTerminal,
}: {
  deviceId: string;
  deviceName: string;
  handoff?: string;
  screen?: string;
  focused: boolean;
  onBack(): void;
  onRestore?(): void;
  onVisibility?(visible: boolean): void;
  onEnded?(): void;
  onOpenRemoteTerminal?(): void;
}) {
  const auth = useAuth();
  const screenTarget = parseLiveScreenParam(screenParam);
  const screenPlugin = screenTarget?.plugin;
  const screenId = screenTarget?.id;
  const navigation = useRef({
    onBack,
    onRestore,
    onVisibility,
    onEnded,
    onOpenRemoteTerminal,
  });
  navigation.current = {
    onBack,
    onRestore,
    onVisibility,
    onEnded,
    onOpenRemoteTerminal,
  };
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const link = useDeviceLink();
  const [hostCaps, setHostCaps] = useState<{
    deviceId: string;
    value: RemoteDesktopCapabilities;
  } | null>(null);
  const caps = hostCaps?.deviceId === deviceId ? hostCaps.value : null;
  const capsRef = useRef(hostCaps);
  const security = useAutoUnlockSettings(deviceId, focused, () =>
    capsRef.current?.deviceId === deviceId
      ? capsRef.current.value.platform
      : undefined,
  );
  const securityRef = useRef(security);
  securityRef.current = security;
  const unlockAttempt = useRef<Promise<void>>(Promise.resolve());
  const rememberedFit = useRef<{ lease: string; edge: number } | null>(null);
  const fitEdge = useRef<number | null>(null);
  const hostMode = useRef<{ lease: string; modeId?: string } | null>(null);
  const noteHostMode = (lease: string, modes: RemoteDesktopDisplayMode[]) => {
    if (hostMode.current?.lease !== lease)
      hostMode.current = {
        lease,
        modeId: modes.find((mode) => mode.current)?.id,
      };
  };
  const applyRememberedDisplay = useRef(
    async (
      _lease: RemoteDesktopLease,
      _caps: RemoteDesktopCapabilities,
      _isCurrent: () => boolean,
    ) => false,
  );
  const [lockOnExit, setLockOnExit, lockOnExitLoaded] =
    useLockOnExitPreference(deviceId);
  const [idleTimeoutMinutes, setIdleTimeoutMinutes, idleTimeoutLoaded] =
    useIdleTimeoutPreference(deviceId);
  const idleTimeoutPolicy = useRef(idleTimeoutMinutes);
  idleTimeoutPolicy.current = idleTimeoutMinutes;
  const exitLock = useRef(false);
  const leaving = useRef(false);
  const leaveAttempt = useRef(0);
  const [isLeaving, setIsLeaving] = useState(false);
  const [exitLockPending, setExitLockPending] = useState(false);
  const linkRef = useRef(link);
  linkRef.current = link;
  const { t } = useTranslation();
  const { colors, mode: colorScheme } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const windowSize = useWindowDimensions();
  const edgePadding = useScreenEdgePadding({
    insets,
    windowWidth: windowSize.width,
    windowHeight: windowSize.height,
  });
  const screenSize = windowSize;
  const geometry = useAdaptiveWindow();
  const tableRegion = foldDesktopRegion(geometry);

  const systemSideRail =
    Platform.OS === "ios" &&
    !tableRegion &&
    (geometry.barEdge !== "none" ||
      (geometry.reservedRegionsSupported &&
        geometry.regularWidth &&
        windowSize.width > windowSize.height));
  const orientationSize =
    Platform.OS === "android" ? Dimensions.get("screen") : windowSize;
  const landscape =
    systemSideRail ||
    (!tableRegion && orientationSize.width > orientationSize.height);
  const androidLandscapeInsets =
    Platform.OS === "android" && landscape ? insets : undefined;
  const sideRailWidth = Math.max(60, geometry.insets.right + spacing.md);
  const statusReservation = geometry.regions.filter(
    (r) =>
      r.kind === "occlusion" && r.y === 0 && r.x + r.width >= geometry.width,
  );
  const sideRailTop = Math.max(
    insets.top,
    statusReservation.length
      ? Math.max(...statusReservation.map((r) => r.y + r.height))
      : 120,
  );
  const [interfaceAngle, setInterfaceAngle] = useState<number | null>(null);
  const toolbarOnLeft = systemSideRail
    ? false
    : Platform.OS === "ios" &&
      landscape &&
      (interfaceAngle === 270 ||
        (interfaceAngle === null && insets.right > insets.left));
  const webview = useRef<ComponentRef<typeof WebView>>(null);
  const nativeViewer = useRef<NativeRemoteDesktopHandle>(null);
  const html = useMemo(
    () =>
      remoteDesktopViewerHtml(
        colors.surface,
        colors.textPrimary,
        Boolean(NativeRemoteDesktopView),
      ),
    [],
  );
  const [viewerReadyRevision, setViewerReadyRevision] = useState(0);
  const active = useRef<RemoteDesktopLease | null>(null);
  const [viewOnlySelected, setViewOnlySelected] = useState(false);
  const viewOnlyRef = useRef(false);
  const [followWindow, setFollowWindow] = useState(true);
  const [windowTarget, setWindowTarget] = useState<string | null>(null);
  const windowDisplayRef = useRef<(raw: unknown) => void>(() => {});
  useEffect(() => setFollowWindow(true), [deviceId]);
  useEffect(() => {
    if (!windowTarget) return;
    const timer = setTimeout(() => setWindowTarget(null), 5000);
    return () => clearTimeout(timer);
  }, [windowTarget]);
  const pendingHostControl = useRef<boolean | null>(null);
  const controlInFlight = useRef(false);
  const controlRestoration = useRef<Promise<void> | null>(null);
  const foregroundRestorePending = useRef(false);
  const sceneInputPaused = useRef(false);
  const restorePending = () => foregroundRestorePending.current || sceneInputPaused.current;
  const sceneAllowsInput = (state: ReturnType<typeof getSceneAppState>) =>
    !sceneInputPaused.current && state !== "unknown";
  const finishBackgroundTransition = useRef<(() => void) | null>(null);
  const recovery = useRef({
    enabled: true,
    at: 0,
    delay: 1000,
    displayId: undefined as string | undefined,
    pendingDisplayId: undefined as string | undefined,
    resuming: false,
    returned: false,
  });
  const generation = useRef(0);
  const timing = useRef<ReturnType<typeof connectionDiagnostics> | null>(null);
  const alive = useRef(true);
  const connecting = useRef(false);
  const ready = useRef(false);
  const streaming = useRef(false);
  const mediaAttempt = useRef<string | null>(null);
  const rtcDiagnosticThrottle = useRef(createRtcDiagnosticThrottle());
  const firstFrameWatch = useRef(createFirstFrameWatch());
  const receiveWindow = useRef({
    since: Date.now(),
    bytes: 0,
    frameMs: null as number | null,
    frameAt: 0,
  });
  const networkStats = useMemo(createNetworkStatsStore, []);
  const { getNetworkStats, setNetworkStats } = networkStats;
  const hasVideoQuality = useNetworkHasVideoQuality(networkStats);
  const liveLatencyMs = useNetworkLatency(networkStats, Boolean(screenPlugin));
  const frameBusy = useRef<{ lease: string; revision: number } | null>(null);
  const requestPreview = useRef<() => void>(() => {});
  const previewReady = useRef(false);
  const unlockFrame = useRef<((presented: boolean) => void) | null>(null);
  const inputBusy = useRef<{ lease: string } | null>(null);
  const [lease, setLease] = useState<RemoteDesktopLease | null>(null);
  const [deviceShape, setDeviceShape] = useState<{
    lease: string;
    width: number;
    height: number;
  } | null>(null);
  const deviceShapeRef = useRef(deviceShape);
  deviceShapeRef.current = deviceShape;
  const [windowsOpen, setWindowsOpen] = useState(false);
  useEffect(() => {
    setWindowsOpen(false);
  }, [lease?.lease, lease?.controlling, focused]);
  const [fittedDisplay, setFittedDisplay] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [viewerViewport, setViewerViewport] = useState({ width: 0, height: 0 });
  const viewerViewportRef = useRef(viewerViewport);
  viewerViewportRef.current = viewerViewport;
  const windowSizeRef = useRef(windowSize);
  windowSizeRef.current = windowSize;
  const viewportGeneration = useRef(0);
  const fittedViewport = useRef({ width: 0, height: 0 });
  const matchesViewer = (
    display: { width: number; height: number },
    width: number,
    height: number,
  ) =>
    width > 0 &&
    height > 0 &&
    Math.abs(display.width / display.height - width / height) < 0.003;
  exitLock.current =
    lockOnExitLoaded && lockOnExit && caps?.lockOnExit === true;
  const exitLockPolicy = useRef(false);
  exitLockPolicy.current = lockOnExitLoaded && lockOnExit;
  const [status, setStatus] = useState("connecting");
  const [appState, setAppState] = useState(getSceneAppState);
  const [error, setError] = useState<string | null>(null);
  const [privacyStartUnsupported, setPrivacyStartUnsupported] = useState(false);
  const takeoverPromptOpen = useRef(false);
  const takeoverAction = useRef<() => void>(() => {});
  useEffect(() => {
    if (error === "hostDisconnected")
      Alert.alert(
        t("remoteDesktop.disconnected"),
        t("remoteDesktop.hostDisconnected"),
      );
  }, [error, t]);
  const privacyRequired = useRef(false);
  const protectedWindowsDevice = useRef<string | null>(null);
  const privacyConfirmedDevice = useRef<string | null>(null);
  const [privacyStarting, setPrivacyStarting] = useState(false);
  const [missingDisplayTarget, setMissingDisplayTarget] = useState(false);
  const windowsDesktop = !handoff && !screenPlugin && caps?.platform === "win32";
  const [frameReady, setFrameReady] = useState(false);
  const reduceMotion = useReduceMotionEnabled();
  const mediaReveal = {
    opacity: frameReady ? 1 : 0,
    transitionProperty: "opacity" as const,
    transitionDuration:
      frameReady && reduceMotion === false ? motionDuration.fast : 0,
  };
  const [controlReady, setControlReady] = useState(false);
  const connectionPending = !error && (!lease || !frameReady || !controlReady);
  const showConnectionStatus =
    !isLeaving && (connectionPending || (!error && status === "reconnecting"));
  const showExitLockStatus = isLeaving && exitLockPending;
  const [connectionTakingLong, setConnectionTakingLong] = useState(false);
  useEffect(() => {
    setConnectionTakingLong(false);
    if (frameReady || !showConnectionStatus) return;
    const timer = setTimeout(() => setConnectionTakingLong(true), 8000);
    return () => clearTimeout(timer);
  }, [frameReady, showConnectionStatus, deviceId]);
  const connectionLabel = t(
    privacyStarting
      ? "remoteDesktop.privacyStarting"
      : showExitLockStatus
        ? caps?.exitProtection === "privacy-screen"
          ? "remoteDesktop.protectingOnExit"
          : "remoteDesktop.lockingOnExit"
        : recovery.current.at || status === "reconnecting"
          ? screenPlugin
            ? "remoteDesktop.liveScreenReconnecting"
            : "remoteDesktop.reconnecting"
          : screenPlugin
            ? "remoteDesktop.liveScreenConnecting"
            : "remoteDesktop.connecting",
  );
  const ConnectionIcon = screenPlugin ? Smartphone : Monitor;
  const [busy, setBusy] = useState(false);
  const [inputMode, setInputMode] = useInputModePreference();
  const inputModeRef = useRef(inputMode);
  inputModeRef.current = inputMode;
  const controlling = Boolean(lease?.controlling) && !viewOnlySelected;
  const mode: Mode = controlling ? inputMode : "pan";
  const canInput = controlling && frameReady && sceneAllowsInput(appState);
  const [operations, setOperations] = useState(false);
  const [controlPage, setControlPage] = useState<
    "controls" | "display" | "security"
  >("controls");
  const unlockNotice =
    lease &&
    security.notice &&
    !showConnectionStatus &&
    !showExitLockStatus &&
    !(operations && controlPage === "security")
      ? security.notice
      : null;
  const [toolbarSize, setToolbarSize] = useState({ width: 0, height: 0 });
  const [videoSettings, setVideoSettings, videoPreferencesLoaded] =
    useVideoSettingsPreference();
  const videoSettingsRef = useRef(videoSettings);
  videoSettingsRef.current = videoSettings;
  const [connectionRoute, setConnectionRoute, connectionRouteLoaded] =
    useConnectionRoutePreference(deviceId);
  const connectionRouteRef = useRef(connectionRoute);
  if (!active.current) connectionRouteRef.current = connectionRoute;
  const recentDirect = useRef<{ peer: string; until: number } | null>(null);
  const videoRoute = useMemo(() => new MobileVideoRoute(), [deviceId]);
  const [directFailure, setDirectFailure] = useState(false);
  const [turnAvailable, setTurnAvailable] = useState<boolean | null>(null);
  const audioUnavailable = useRef(false);
  const [settingNotice, setSettingNotice] = useState<string | null>(null);
  const [settingBusy, setSettingBusy] = useState(false);
  const settingInFlight = useRef(false);
  const pendingMediaOffers = useRef(new Map<RemoteDesktopLease, number>());
  const pendingVideoSettings = useRef<RemoteDesktopLease | null>(null);
  const pendingRouteChange = useRef<{ lease: RemoteDesktopLease; route: MobileVideoPreference } | null>(null);
  const [settingsRevision, setSettingsRevision] = useState(0);
  const [canPip, setCanPip] = useState(false);
  const presentation = useRef(false);
  const actualPresentation = useRef(false);
  const [pipEnabled, setPipEnabled] = usePictureInPicturePreference(
    screenPlugin ? "liveScreen" : "desktop",
  );
  const pipEnabledRef = useRef(pipEnabled);
  pipEnabledRef.current = pipEnabled;
  const pipPrepared = useRef(false);
  const presentationGeneration = useRef(0);
  const restoringPresentation = useRef(false);
  const startPresentationRef = useRef<(enter?: boolean) => Promise<void>>(
    async () => {},
  );
  const pendingPresentation = useRef<((active: boolean) => void) | null>(null);
  const presentationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const presentationReturnedToActive = useRef(false);
  const [showMouseButtons, setShowMouseButtons] = useMouseButtonsPreference();
  const [keyboard, setKeyboard] = useState(false);
  const [fullKeys, setFullKeys] = useState(false);
  const [compositionText, setCompositionText] = useState("");
  const [keyboardFocusRequest, setKeyboardFocusRequest] = useState(0);
  const [fieldTap, setFieldTap] = useState<{ lease: string; sequence: number } | null>(null);
  const fullKeysRef = useRef(fullKeys);
  fullKeysRef.current = fullKeys;
  const [nativeKeyboard, setNativeKeyboard] = useState(false);
  const [nativeKeyboardHeight, setNativeKeyboardHeight] = useState(0);
  const keyboardDuration = useRef<number>(motionDuration.fast);
  const [keyboardPanelHeight, setKeyboardPanelHeight] = useState(0);
  const [backControlHeight, setBackControlHeight] = useState(44);
  const sharedBackTop = insets.top - backControlHeight - spacing.md;
  const portraitBackLeft = edgePadding.paddingLeft + spacing.lg;
  const sharedStatusRow =
    Platform.OS === "ios" &&
    !landscape &&
    geometry.reservedRegionsSupported &&
    geometry.regularWidth &&
    statusReservation.length > 0 &&
    sharedBackTop >= spacing.md &&
    !geometry.regions.some(
      (region) =>
        region.x < portraitBackLeft + navigationChrome.target &&
        region.x + region.width > portraitBackLeft &&
        region.y < sharedBackTop + backControlHeight &&
        region.y + region.height > sharedBackTop,
    );
  const landscapeKeyboardOverlay =
    landscape && (Platform.OS === "ios" || fullKeys);
  const [awaitingSystemKeyboard, setAwaitingSystemKeyboard] = useState(false);
  const panelKeys = fullKeys || awaitingSystemKeyboard;
  useEffect(() => {
    if (!keyboard) setKeyboardPanelHeight(0);
  }, [keyboard]);
  useEffect(() => {
    if (!awaitingSystemKeyboard) return;
    const timer = setTimeout(() => setAwaitingSystemKeyboard(false), 800);
    return () => clearTimeout(timer);
  }, [awaitingSystemKeyboard]);
  const keyboardBottom =
    Platform.OS === "ios" && keyboard && !panelKeys ? nativeKeyboardHeight : 0;
  const systemKeyboardHeight = useRef({ portrait: 0, landscape: 0 });
  const foldLayout = foldDesktopLayout(
    geometry,
    keyboardBottom,
    keyboardPanelHeight,
    keyboard,
  );
  const [foldSkin, setFoldSkin] = useFoldSkinPreference();
  const foldSkinAvailable = Boolean(foldLayout);
  const retroDesktop =
    foldSkinAvailable &&
    foldSkin !== "modern" &&
    foldSkin !== "keyboard" &&
    frameReady &&
    !keyboard &&
    (!operations || Boolean(fittedDisplay));
  const keyboardDeck =
    foldSkinAvailable &&
    foldSkin === "keyboard" &&
    frameReady &&
    focused &&
    !keyboard &&
    !operations;
  const physicalDeck = retroDesktop || keyboardDeck;
  const viewerColors = retroDesktop ? darkColors : colors;
  const { media: hardwareMedia, controls: hardwareControls } =
    foldDesktopHardware(geometry);
  const retroViewport =
    retroDesktop && foldLayout
      ? retroDesktopViewport(
          foldSkin === "macbook"
            ? {
                ...hardwareMedia,
                height: foldLayout.media.y + foldLayout.media.height,
              }
            : hardwareMedia,
          foldSkin,
          foldLayout.media,
          !fittedDisplay && lease && lease.display.height > 0
            ? lease.display.width / lease.display.height
            : undefined,
        )
      : null;
  const fullScreenFoldBackground = Boolean(foldLayout);
  const foldControls = foldLayout?.controls ?? controlRegion(geometry);
  const send = useCallback((message: object) => {
    const command = message as Record<string, unknown>;
    if (command.type === "control" || command.type === "stop")
      inputBusy.current = null;
    const owner = active.current;
    const attempt = command.attemptId ?? mediaAttempt.current;
    if (!NativeRemoteDesktopView || command.type !== "iceConfig")
      webview.current?.postMessage(JSON.stringify(message));
    if (
      NativeRemoteDesktopView &&
      nativeMediaCommands.has(String(command.type))
    ) {
      void nativeViewer.current
        ?.receive({
          ...command,
          epoch: command.epoch ?? owner?.lease,
          ...(command.type === "init"
            ? {
                net:
                  owner?.display.id === "wayland-portal"
                    ? {
                        ...REMOTE_DESKTOP_NETWORK,
                        retryMs: [
                          ...Array<number>(15).fill(8000),
                          ...REMOTE_DESKTOP_NETWORK.retryMs,
                        ],
                      }
                    : REMOTE_DESKTOP_NETWORK,
                iceServers: REMOTE_DESKTOP_ICE_SERVERS,
                diagnostics: mobileDebugEnabled(),
              }
            : {}),
        })
        .catch(() => {
          if (
            !owner ||
            active.current !== owner ||
            mediaAttempt.current !== attempt
          )
            return;
          nativeMessage.current({
            nativeEvent: {
              data: JSON.stringify({
                type: "fallback",
                epoch: owner.lease,
                attemptId: attempt,
              }),
            },
          });
        });
    }
  }, []);
  const nativeMessage = useRef<
    (event: { nativeEvent: { data: string } }) => void
  >(() => {});
  useEffect(() => {
    const enabled = keyboard && !fullKeys && focused && canInput;
    if (!enabled) {
      setCompositionText("");
      send({ type: "keyboard", enabled: false });
      Keyboard.dismiss();
      return;
    }
    webview.current?.requestFocus();
    send({ type: "keyboard", enabled: true });
  }, [keyboard, fullKeys, focused, canInput, keyboardFocusRequest, send]);
  const channelRequests = useRef(
    new Map<
      string,
      {
        op: RemoteDesktopRequest["op"];
        settle(outcome: ChannelOutcome): void;
      }
    >(),
  );
  const channelRequestId = useRef(0);
  const canRetainMedia = useCallback(
    () => Boolean(
      active.current &&
      streaming.current &&
      capsRef.current?.deviceId === deviceId &&
      capsRef.current.value.channelRequests === true &&
      capsRef.current.value.signalingContinuity === true
    ),
    [deviceId],
  );
  const abandonChannelRequests = useCallback(() => {
    for (const pending of [...channelRequests.current.values()])
      pending.settle({ kind: "error", code: "INVOKE_TIMEOUT" });
  }, []);
  const sendOverChannel = useCallback(
    (message: RemoteDesktopRequest & { lease: string }, preSend?: () => void) =>
      new Promise<ChannelOutcome>((resolve) => {
        preSend?.();
        const owner = active.current;
        const attempt = mediaAttempt.current;
        const id = `${Date.now().toString(36)}-${++channelRequestId.current}`;
        const timer = setTimeout(
          () => settle({ kind: "error", code: "INVOKE_TIMEOUT" }),
          remoteDesktopChannelTimeoutMs(message),
        );
        const settle = (outcome: ChannelOutcome) => {
          if (channelRequests.current.get(id)?.settle !== settle) return;
          channelRequests.current.delete(id);
          clearTimeout(timer);
          resolve(outcome);
        };
        channelRequests.current.set(id, { op: message.op, settle });
        const viaWebView = () => {
          if (active.current !== owner || mediaAttempt.current !== attempt) {
            settle({ kind: "error", code: "INVOKE_TIMEOUT" });
            return;
          }
          send({ type: "channelRequest", id, request: message });
        };
        const native = NativeRemoteDesktopView ? nativeViewer.current : null;
        if (!native?.sendRequest) {
          viaWebView();
          return;
        }
        void native
          .sendRequest({ epoch: message.lease, id, request: message })
          .catch(() => false)
          .then((sent) => {
            if (!sent && channelRequests.current.has(id)) viaWebView();
          });
      }),
    [send],
  );
  const request = useCallback(
    async <T,>(message: RemoteDesktopRequest, preSend?: () => void) => {
      if (message.op === "start" || message.op === "heartbeat")
        message = {
          ...message,
          lockOnExit: exitLockPolicy.current,
          ...(capsRef.current?.deviceId === deviceId &&
          capsRef.current.value.idleLock
            ? { idleTimeoutMinutes: idleTimeoutPolicy.current }
            : {}),
        };
      const relay = () =>
        linkRef.current.invoke<T>(deviceId, REMOTE_DESKTOP_CHANNEL, [message], {
          preSend,
        });
      const lease = active.current;
      const hostCaps = capsRef.current;
      if (
        !lease ||
        !streaming.current ||
        hostCaps?.deviceId !== deviceId ||
        hostCaps.value.channelRequests !== true ||
        (message.op === "heartbeat" && hostCaps.value.signalingContinuity !== true) ||
        (message.op === "switchDisplay" && hostCaps.value.multiDisplay !== true) ||
        !("lease" in message) ||
        message.lease !== lease.lease ||
        !isRemoteDesktopChannelRequest(message)
      )
        return relay();
      const outcome = await sendOverChannel(message, preSend);
      if (outcome.kind === "result") return outcome.value as T;
      if (
        outcome.kind === "relay" ||
        (message.op === "switchDisplay" &&
          (outcome.code === "INVALID_REQUEST" ||
            outcome.code === "DESKTOP_CHANNEL_UNSUPPORTED"))
      )
        return relay();
      throw Object.assign(new Error(outcome.code), { code: outcome.code });
    },
    [deviceId, sendOverChannel],
  );
  useEffect(() => {
    if (!fieldTap) return;
    const current = active.current;
    if (!current || fieldTap.lease !== current.lease || !caps?.editableClick || !canInput ||
        !focused || appState !== "active" || operations || keyboard || screenPlugin) {
      setFieldTap(null);
      return;
    }
    let valid = true;
    const timer = setTimeout(() => {
      void request<{ editable: boolean }>({ op: "editableClick", ...fieldTap })
        .then((result) => {
          if (valid && result?.editable === true && active.current === current &&
              current.controlling && !viewOnlyRef.current && focusedRef.current &&
              getSceneAppState() === "active") {
            setFullKeys(false);
            setKeyboard(true);
          }
        })
        .catch(() => {})
        .finally(() => { if (valid) setFieldTap(null); });
    }, 90);
    return () => { valid = false; clearTimeout(timer); };
  }, [fieldTap, caps?.editableClick, canInput, focused, appState, operations, keyboard,
      screenPlugin, request, lease?.lease]);
  const viewerSession = useMemo(
    () => ({ current: new RemoteDesktopViewerSession(request) }),
    [request],
  );
  const updateLockOnExit = (enabled: boolean) => {
    setLockOnExit(enabled);
    exitLockPolicy.current = enabled;
    exitLock.current = enabled && caps?.lockOnExit === true;
    const current = active.current;
    if (current)
      void request({ op: "heartbeat", lease: current.lease }).catch(() => {
      });
  };
  const updateIdleTimeout = (minutes: number) => {
    setIdleTimeoutMinutes(minutes);
    idleTimeoutPolicy.current = minutes;
    const current = active.current;
    if (current)
      void request({ op: "heartbeat", lease: current.lease }).catch(() => {});
  };
  const authRef = useRef(auth);
  authRef.current = auth;
  const turnUnavailableCacheRef = useRef<{ key: string; until: number } | null>(null);
  const loadIceConfig = (attemptId: string): Promise<DesktopVideoIceConfig> => {
    const cacheKey = `${DEVICE_LINK_API_BASE_URL}:${getSelfHostedRelayRouteGeneration()}`;
    const cached = turnUnavailableCacheRef.current;
    if (cached && cached.key === cacheKey && Date.now() < cached.until) {
      mobileDebugLog("info", "device-link", "remote desktop ICE config", {
        revision: RTC_DIAGNOSTIC_REVISION,
        attempt: attemptId.slice(0, 8),
        outcome: "empty",
        elapsedMs: 0,
        serverCount: desktopStunServers().length,
        turnUrlCount: 0,
        turnUdpUrlCount: 0,
        turnTcpUrlCount: 0,
        turnTlsUrlCount: 0,
        status: 404,
      });
      return Promise.resolve({ kind: "stun" });
    }
    return resolveDesktopVideoIceConfig(
      () =>
        authRef.current.apiFetch(remoteDesktopVideoIcePath(deviceId), {
          baseUrl: DEVICE_LINK_API_BASE_URL,
          timeoutMs: REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
          cache: "no-store",
        }),
      (result) => {
        if (result.outcome === "empty" && result.status === 404) {
          turnUnavailableCacheRef.current = {
            key: cacheKey,
            until: Date.now() + 10 * 60_000,
          };
        }
        mobileDebugLog("info", "device-link", "remote desktop ICE config", {
          revision: RTC_DIAGNOSTIC_REVISION,
          attempt: attemptId.slice(0, 8),
          ...result,
        });
        if (!(result.outcome === "empty" && result.status === 404)) {
          recordTurnConfigDiagnostic(result);
        }
      },
    );
  };
  const icePrefetch = useRef<{
    at: number;
    owner: string;
    peer: string;
    config: ReturnType<typeof resolveDesktopVideoIceConfig>;
    resolved?: DesktopVideoIceConfig;
  } | null>(null);
  const prefetchIce = (lease: string, source: "connect" | "display") => {
    if (connectionRouteRef.current === "direct") return;
    const previous = icePrefetch.current;
    if (previous?.owner === lease && previous.peer === deviceId && Date.now() - previous.at < 30_000)
      return;
    const config = loadIceConfig(source);
    icePrefetch.current = { at: Date.now(), owner: lease, peer: deviceId, config };
    void config.then((resolved) => {
      if (icePrefetch.current?.config === config) icePrefetch.current.resolved = resolved;
    }, () => {});
  };
  const viewerMedia = useMemo(
    () =>
      new RemoteDesktopViewerMedia({
        request,
        send: (raw) => {
          const message = videoRoute.receiverMessage(raw);
          const ready = icePrefetch.current;
          if ("type" in message && message.type === "answer" &&
            connectionRouteRef.current === "auto" && videoRoute.current === "direct" &&
            ready?.resolved && ready.peer === deviceId && ready.owner === active.current?.lease &&
            Date.now() - ready.at < 30_000 && selectDesktopAnswerIce(ready.resolved).hasTurn) {
            send({ ...message, directFallbackReady: true });
          } else send(message);
        },
        preferUdpRelay: () => videoRoute.preferUdpRelay,
        loadIce: (attemptId) => {
          const prefetched = icePrefetch.current;
          icePrefetch.current = null;
          return prefetched && prefetched.owner === active.current?.lease &&
            prefetched.peer === deviceId && Date.now() - prefetched.at < 30_000
            ? prefetched.config
            : loadIceConfig(attemptId);
        },
        current: () => {
          const lease = active.current,
            caps = capsRef.current?.deviceId === deviceId ? capsRef.current.value : null;
          return lease && caps
            ? {
                lease,
                caps,
                route: videoRoute.route(
                  connectionRouteRef.current,
                  () =>
                    deviceConnectionIsDirect(
                      linkRef.current.getDeviceConnections([deviceId]).get(deviceId),
                    ) ||
                    (recentDirect.current?.peer === deviceId && recentDirect.current.until > Date.now()),
                  caps,
                ),
                settings: {
                  ...videoSettingsRef.current,
                  audio: Boolean(
                    caps.systemAudio &&
                    videoSettingsRef.current.audio &&
                    !audioUnavailable.current,
                  ),
                },
              }
            : null;
        },
        onIceAvailability: (available) => {
          if (alive.current) setTurnAvailable(available);
        },
        onOfferRefused: (refusal) =>
          mobileDebugLog("info", "device-link", "remote desktop offer refused", refusal),
        onAttempt: (attempt) => {
          if (mediaAttempt.current !== attempt) {
            abandonChannelRequests();
            const previous = getNetworkStats();
            if (previous?.videoQuality) setNetworkStats({ ...previous, videoQuality: null });
          }
          mediaAttempt.current = attempt;
        },
        onOfferStart: (lease) =>
          pendingMediaOffers.current.set(
            lease,
            (pendingMediaOffers.current.get(lease) ?? 0) + 1,
          ),
        onOfferSettled: (lease) => {
          const remaining = (pendingMediaOffers.current.get(lease) ?? 1) - 1;
          if (remaining > 0) pendingMediaOffers.current.set(lease, remaining);
          else pendingMediaOffers.current.delete(lease);
          if (alive.current) setSettingsRevision((value) => value + 1);
        },
        onOfferFailure: () => {
          setStatus("compatibility");
          setSettingBusy(false);
          setSettingNotice(t("remoteDesktop.videoSettingsFailed"));
        },
      }),
    [request, send, t, abandonChannelRequests, deviceId, videoRoute],
  );
  const inputAllowed = (controlling: boolean) =>
    controlling && !viewOnlyRef.current && !viewerMedia.waitingForDisplay && sceneAllowsInput(getSceneAppState());
  const safety = useRemoteDesktopSafety(
    deviceId,
    lease,
    !connectionPending && !error,
    focused,
    screenPlugin ? null : caps,
    request,
    exitLock.current,
    Boolean(handoff || screenPlugin),
    viewOnlySelected,
    viewOnlyRef,
  );
  const keyResync = useRef<(() => void) | null>(null);
  const heldKeyCodes = useRef(new Set<string>());
  const copySyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyPasteGate = useRef<Promise<void> | null>(null);
  const keyPasteEpoch = useRef(0);
  const keySurfaceClipboardRef = useRef({
    platform: caps?.platform,
    syncSupported: safety.clipboardSyncSupported,
    syncNow: safety.syncClipboardNow,
  });
  keySurfaceClipboardRef.current = {
    platform: caps?.platform,
    syncSupported: safety.clipboardSyncSupported,
    syncNow: safety.syncClipboardNow,
  };
  const resetKeySurfaceState = useCallback(() => {
    keyPasteEpoch.current++;
    heldKeyCodes.current.clear();
    keyPasteGate.current = null;
    if (copySyncTimer.current) {
      clearTimeout(copySyncTimer.current);
      copySyncTimer.current = null;
    }
  }, []);
  useEffect(() => resetKeySurfaceState, [resetKeySurfaceState]);
  const transferClipboard = async (action: "copy" | "paste") => {
    const current = active.current;
    const epoch = generation.current;
    const check = () => {
      if (
        !alive.current ||
        generation.current !== epoch ||
        active.current !== current ||
        !current?.controlling ||
        viewOnlyRef.current ||
        getSceneAppState() !== "active"
      )
        throw new Error("DESKTOP_LEASE_EXPIRED");
    };
    await safety.withClipboardSyncPaused(async () => {
      check();
      resetKeySurfaceState();
      send({ type: "events", events: [{ kind: "release" }] });
      keyResync.current?.();
      if (
        caps?.clipboardContent &&
        remotePresentation?.readClipboard &&
        remotePresentation?.writeClipboard
      ) {
        await transferClipboardContent(action, current!.lease, request, check);
        return;
      }
      if (action === "paste" && (await Clipboard.hasImageAsync()))
        throw new Error("CLIPBOARD_UPGRADE");
      if (action === "copy") {
        const result = await request<{ text: string }>({
          op: "clipboard",
          lease: current!.lease,
          action,
        });
        check();
        if (typeof result.text !== "string" || !result.text)
          throw new Error("CLIPBOARD_EMPTY");
        if (result.text.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS)
          throw new Error("CLIPBOARD_TOO_LONG");
        if (!(await Clipboard.setStringAsync(result.text)))
          throw new Error("CLIPBOARD_WRITE_FAILED");
      } else {
        const text = await Clipboard.getStringAsync();
        check();
        if (!text) throw new Error("CLIPBOARD_EMPTY");
        if (text.length > REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS)
          throw new Error("CLIPBOARD_TOO_LONG");
        await request({ op: "clipboard", lease: current!.lease, action, text });
        check();
      }
    });
  };
  useEffect(() => {
    let wasVisible = false;
    const updateFrame = (event: KeyboardEvent) => {
      const height = Math.max(
        0,
        Dimensions.get("window").height - event.endCoordinates.screenY,
      );
      const visible = height > 0 || (Platform.OS === "android" && event.endCoordinates.height > 0);
      if (visible) wasVisible = true;
      setNativeKeyboardHeight(height);
      setNativeKeyboard(visible);
      const measured = event.endCoordinates.height;
      if (measured > 0) {
        const { width: w, height: h } = Dimensions.get(
          Platform.OS === "android" ? "screen" : "window",
        );
        systemKeyboardHeight.current[w > h ? "landscape" : "portrait"] =
          measured;
      }
    };
    const show = Keyboard.addListener("keyboardDidShow", (event) => {
      updateFrame(event);
      setAwaitingSystemKeyboard(false);
    });
    const frame =
      Platform.OS === "ios"
        ? Keyboard.addListener("keyboardWillChangeFrame", (event) => {
            keyboardDuration.current = event.duration ?? motionDuration.fast;
            updateFrame(event);
          })
        : null;
    const hide = Keyboard.addListener("keyboardDidHide", () => {
      setNativeKeyboard(false);
      setNativeKeyboardHeight(0);
      if (wasVisible && !fullKeysRef.current) setKeyboard(false);
      wasVisible = false;
    });
    return () => {
      show.remove();
      frame?.remove();
      hide.remove();
    };
  }, []);

  const stop = useCallback(
    (
      preserveFrame = false,
      exiting = false,
      ended = false,
      preserveLease = false,
    ) => {
      timing.current?.("stopped");
      previewReady.current = false;
      timing.current = null;
      generation.current++;
      if (privacyRequired.current) {
        preserveFrame = false;
        preserveLease = false;
        privacyRequired.current = false;
      }
      if (alive.current) setPrivacyStarting(false);
      heldKeyCodes.current.clear();
      if (copySyncTimer.current) clearTimeout(copySyncTimer.current);
      copySyncTimer.current = null;
      keyPasteGate.current = null;
      unlockFrame.current?.(false);
      unlockFrame.current = null;
      presentation.current = false;
      actualPresentation.current = false;
      pipPrepared.current = false;
      foregroundRestorePending.current = false;
      sceneInputPaused.current = false;
      presentationGeneration.current++;
      settingInFlight.current = false;
      pendingPresentation.current?.(false);
      pendingPresentation.current = null;
      if (presentationTimer.current) clearTimeout(presentationTimer.current);
      presentationTimer.current = null;
      void remotePresentation?.playback(false).catch(() => {});
      connecting.current = false;
      pendingHostControl.current = null;
      controlInFlight.current = false;
      controlRestoration.current = null;
      finishBackgroundTransition.current?.();
      finishBackgroundTransition.current = null;
      const previous = active.current;
      abandonChannelRequests();
      icePrefetch.current = null;
      setExitLockPending(Boolean(previous && (exiting || ended) && exitLock.current));
      active.current = null;
      pendingVideoSettings.current = null;
      pendingRouteChange.current = null;
      setTurnAvailable(null);
      setDirectFailure(false);
      if (previous) pendingMediaOffers.current.delete(previous);
      mediaAttempt.current = null;
      viewerMedia.reset();
      videoRoute.rebuild();
      firstFrameWatch.current = createFirstFrameWatch();
      streaming.current = false;
      receiveWindow.current = {
        since: Date.now(),
        bytes: 0,
        frameMs: null,
        frameAt: 0,
      };
      send({ type: "stop", preserveFrame, epoch: previous?.lease });
      if (alive.current) {
        setLease(null);
        setWindowTarget(null);
        setFittedDisplay(null);
        setFrameReady(false);
        setControlReady(false);
        setCanPip(false);
        setSettingBusy(false);
        setNetworkStats(null);
        setStatus("disconnected");
        setKeyboard(false);
        setBusy(false);
      }
      const lockScreen = Boolean((exiting || ended) && exitLock.current);
      return viewerSession
        .current!.stop(lockScreen, preserveLease)
        .then(() => ({ ok: true as const, lockScreen }))
        .catch((cause: unknown) => {
          if (lockScreen)
            Alert.alert(
              t("remoteDesktop.lockOnExit"),
              t("remoteDesktop.lockOnExitFailed"),
            );
          return { ok: false as const, lockScreen, cause };
        });
    },
    [request, send, t, viewerSession, viewerMedia],
  );
  const stopRef = useRef(stop);
  stopRef.current = stop;
  useEffect(
    () => () => {
      const previous = closingViewers.get(deviceId);
      const stopViewer = stopRef.current(false, true);
      const closing = previous
        ? Promise.all([previous, stopViewer]).then(() => {})
        : stopViewer;
      closingViewers.set(deviceId, closing);
      void closing.finally(() => {
        if (closingViewers.get(deviceId) === closing) closingViewers.delete(deviceId);
      });
    },
    [deviceId],
  );
  const fail = useCallback(
    (cause: unknown) => {
      if (!alive.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      const code = remoteDesktopErrorCode(cause);
      console.debug("[remote-desktop] connection failed", {
        code: code ?? "UNKNOWN",
      });
      const reason = code ?? message;
      const privacy = privacyRequired.current;
      const missingTarget = Boolean(
        recovery.current.pendingDisplayId && code === "DESKTOP_DISPLAY_MISSING",
      );
      const blocked = missingTarget
        ? "disconnected"
        : privacy && /TIMEOUT/.test(reason)
        ? "privacyStartTimeout"
        : /DESKTOP_STOPPED/.test(reason)
          ? "hostDisconnected"
          : remoteDesktopFailureKey(reason) ?? (privacy ? "privacyStartFailed" : null);
      const unsupported =
        blocked === "privacyStartFailed" &&
        isRemoteDesktopPrivacyStartUnsupported(cause) &&
        privacyConfirmedDevice.current !== deviceId;
      if (privacy) setOperations(false);
      setMissingDisplayTarget(missingTarget);
      stop(
        !blocked,
        false,
        false,
        !blocked &&
          capsRef.current?.value.idleLock === true &&
          capsRef.current.value.automaticReconnect === true &&
          idleTimeoutPolicy.current > 0,
      );
      setPrivacyStartUnsupported(unsupported);
      setError(blocked);
      if (
        blocked === "connectionBusy" &&
        capsRef.current?.deviceId === deviceId &&
        capsRef.current.value.connectionTakeover === true &&
        !takeoverPromptOpen.current
      ) {
        takeoverPromptOpen.current = true;
        Alert.alert(
          t("remoteDesktop.connectionBusy"),
          t("remoteDesktop.connectionBusyTakeover"),
          [
            {
              text: t("remoteDesktop.close"),
              style: "cancel",
              onPress: () => {
                takeoverPromptOpen.current = false;
              },
            },
            {
              text: t("remoteDesktop.takeoverConnection"),
              style: "destructive",
              onPress: () => {
                takeoverPromptOpen.current = false;
                takeoverAction.current();
              },
            },
          ],
        );
      }
      if (blocked === "hostDisconnected") setOperations(false);
      if (blocked) recovery.current.enabled = false;
      else {
        recovery.current.at = Date.now() + recovery.current.delay;
        recovery.current.delay = Math.min(15_000, recovery.current.delay * 2);
        setStatus("reconnecting");
      }
    },
    [deviceId, stop, t],
  );
  const releaseControl = useCallback(() => {
    const current = active.current;
    if (!current?.controlling) return;
    if (current.privacyActive) {
      fail(new Error("DESKTOP_PRIVACY_UNAVAILABLE"));
      return;
    }
    current.controlling = false;
    send({ type: "control", enabled: false });
    if (alive.current) {
      setWindowTarget(null);
      setKeyboard(false);
      setLease({ ...current });
    }
  }, [fail, send]);
  const resolveControlFailure = (cause: unknown, restoreInput = false) => {
    switch (controlFailureAction(cause)) {
      case "release":
        releaseControl();
        if (restoreInput) restoreInlinePresentationRef.current();
        break;
      case "ignore":
        break;
      default:
        fail(cause);
    }
  };
  const applyConfirmedControl = (
    current: RemoteDesktopLease,
    controlling: boolean,
  ) => {
    if (!controlling && current.privacyActive) {
      if (active.current === current) fail(new Error("DESKTOP_PRIVACY_UNAVAILABLE"));
      return;
    }
    pendingHostControl.current = null;
    if (current.controlling !== controlling) {
      current.controlling = controlling;
      if (!controlling) {
        if (alive.current) {
          setKeyboard(false);
        }
      }
    }
    if (alive.current) setLease({ ...current });
    send({ type: "control", enabled: inputAllowed(controlling) });
  };
  const requestHostControl = (
    current: RemoteDesktopLease,
    enabled: boolean,
  ) => {
    if (controlInFlight.current) return;
    if (enabled) foregroundRestorePending.current = false;
    controlInFlight.current = true;
    pendingHostControl.current = enabled;
    const operation = request<{ controlling: boolean }>({
      op: "control",
      lease: current.lease,
      enabled,
    })
      .then((result) => {
        if (active.current !== current) return;
        applyConfirmedControl(current, result.controlling);
      })
      .catch((cause) => {
        if (active.current !== current) return;
        resolveControlFailure(cause);
      })
      .finally(() => {
        if (active.current !== current) return;
        controlInFlight.current = false;
        if (restorePending())
          restoreInlinePresentationRef.current();
      });
    controlRestoration.current = operation;
    void operation.finally(() => {
      if (controlRestoration.current === operation)
        controlRestoration.current = null;
    });
    return operation;
  };
  const requestHostControlRef = useRef(requestHostControl);
  const restoreInlinePresentation = () => {
    const current = active.current;
    const canControl = capsRef.current?.value.canControl === true;
    if (
      !current ||
      presentation.current ||
      actualPresentation.current ||
      !focusedRef.current ||
      linkRef.current.status !== "online" ||
      getSceneAppState() !== "active"
    )
      return;
    const restoreHost = (!current.controlling && canControl) ||
      pipPrepared.current || foregroundRestorePending.current;
    if (!restoreHost && !sceneInputPaused.current) return;
    if (
      connecting.current ||
      controlInFlight.current ||
      (!canControl && controlRestoration.current !== null) ||
      settingInFlight.current ||
      pendingHostControl.current === false
    ) {
      if (restoreHost) foregroundRestorePending.current = true;
      return;
    }
    if (sceneInputPaused.current) {
      sceneInputPaused.current = false;
      setLease({ ...current });
      if (!restoreHost && inputAllowed(current.controlling))
        send({ type: "control", enabled: true });
    }
    if (!restoreHost) return;
    send({
      type: "pipPolicy",
      enabled: pipEnabledRef.current && frameReady,
      authorized: false,
    });
    if (!canControl) {
      foregroundRestorePending.current = true;
      const transition = presentationGeneration.current;
      const restoration = request({
        op: "presentation",
        lease: current.lease,
        enabled: false,
      })
        .then(() => {
          if (
            active.current !== current ||
            presentationGeneration.current !== transition
          )
            return;
          pipPrepared.current = false;
          foregroundRestorePending.current = false;
        })
        .catch((cause) => {
          if (
            active.current === current &&
            controlFailureAction(cause) !== "ignore"
          )
            fail(cause);
        });
      controlRestoration.current = restoration;
      void restoration.finally(() => {
        if (controlRestoration.current === restoration)
          controlRestoration.current = null;
      });
      return;
    }
    pipPrepared.current = false;
    foregroundRestorePending.current = false;
    requestHostControlRef.current(current, true);
  };
  const restoreInlinePresentationRef = useRef(restoreInlinePresentation);
  restoreInlinePresentationRef.current = restoreInlinePresentation;
  requestHostControlRef.current = requestHostControl;
  const deadlineExpired = useRef(false);
  const connect = useCallback(
    async (displayId?: string, takeover = false) => {
      if (
        connecting.current ||
        deadlineExpired.current ||
        !alive.current ||
        !focusedRef.current ||
        !recovery.current.enabled ||
        linkRef.current.status !== "online" ||
        !ready.current ||
        !videoPreferencesLoaded ||
        !connectionRouteLoaded ||
        !lockOnExitLoaded ||
        !idleTimeoutLoaded ||
        !deviceId ||
        getSceneAppState() !== "active"
      )
        return;
      if (!recovery.current.returned || displayId) recentDirect.current = null;
      stop(!displayId || displayId === recovery.current.displayId);
      if (displayId || connectionRouteRef.current !== "auto") videoRoute.restart();
      if (displayId) {
        recovery.current.pendingDisplayId = displayId;
        recovery.current.resuming = false;
      }
      connecting.current = true;
      const current = generation.current;
      const mark = connectionDiagnostics(current);
      timing.current = mark;
      mark("connect");
      setError(null);
      setPrivacyStartUnsupported(false);
      setMissingDisplayTarget(false);
      setStatus(recovery.current.at ? "reconnecting" : "connecting");
      try {
        await linkRef.current.openLink(deviceId);
        const closing = closingViewers.get(deviceId);
        if (closing) await closing;
        if (current !== generation.current || !focusedRef.current || !alive.current) return;
        mark("link-ready");
        const resuming = displayId ? false : recovery.current.resuming;
        const targetDisplayId = recovery.current.pendingDisplayId;
        const { caps: result, lease: next } =
          await viewerSession.current!.connect({
            displayId: targetDisplayId ?? recovery.current.displayId,
            resume: resuming,
            takeover,
            ...(handoff ? { handoff } : {}),
            ...(screenPlugin && screenId
              ? { screen: { plugin: screenPlugin, id: screenId } }
              : {}),
            control: true,
            requirePrivacy: async (host) => {
              if (host.platform !== "win32" || handoff || screenPlugin) return false;
              privacyRequired.current = true;
              protectedWindowsDevice.current = deviceId;
              const required = await safety.requirePrivacy(host);
              if (current !== generation.current) throw new Error("DESKTOP_VIDEO_STOPPED");
              privacyRequired.current = required;
              if (!required) protectedWindowsDevice.current = null;
              return required;
            },
            onPrivacyStart: () => setPrivacyStarting(true),
            onStart: () => {
              recovery.current.resuming = true;
            },
            isCurrent: () =>
              current === generation.current &&
              alive.current &&
              (!privacyRequired.current ||
                (focusedRef.current && getSceneAppState() === "active")),
            onCapabilities: (result) => {
              mark("capabilities");
              if (targetDisplayId && !result.displays.some((item) => item.id === targetDisplayId))
                throw new Error("DESKTOP_DISPLAY_MISSING");
              if (
                !handoff && !screenPlugin &&
                protectedWindowsDevice.current === deviceId &&
                result.platform !== "win32"
              )
                throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
              capsRef.current = { deviceId, value: result };
              exitLock.current =
                exitLockPolicy.current && result.lockOnExit === true;
              setHostCaps({ deviceId, value: result });
              if (
                (!resuming ||
                  (recovery.current.returned && result.platform !== "linux")) &&
                !handoff &&
                !screenPlugin &&
                result.platform !== "win32" &&
                supportsAutoUnlock(result.platform)
              ) {
                if (result.platform === "linux") {
                  return securityRef.current.maybeUnlock(async () => {
                    if (
                      current !== generation.current ||
                      !focusedRef.current ||
                      !recovery.current.enabled
                    )
                      throw new Error("CREDENTIAL_CANCELLED");
                  });
                }
                const firstFrame = new Promise<boolean>((resolve) => {
                  unlockFrame.current = resolve;
                });
                unlockAttempt.current = securityRef.current.maybeUnlock(
                  async () => {
                    if (
                      !(await firstFrame) ||
                      current !== generation.current ||
                      !focusedRef.current ||
                      !recovery.current.enabled
                    )
                      throw new Error("CREDENTIAL_CANCELLED");
                  },
                );
              }
            },
          });
        if (current !== generation.current) return;
        setPrivacyStarting(false);
        if (privacyRequired.current && next.privacyActive === true)
          privacyConfirmedDevice.current = deviceId;
        else if (!privacyRequired.current)
          privacyConfirmedDevice.current = null;
        const display = next.display;
        if (targetDisplayId) {
          if (display?.id !== targetDisplayId) throw new Error("DESKTOP_DISPLAY_MISSING");
          viewerMedia.displayChanged();
        }
        recovery.current.displayId = display.id;
        mark("capture-started");
        prefetchIce(next.lease, "connect");
        active.current = next;
        recovery.current.returned = false;
        receiveWindow.current = {
          since: Date.now(),
          bytes: 0,
          frameMs: null,
          frameAt: 0,
        };
        setLease({ ...next });
        setStatus("compatibility");
        audioUnavailable.current = false;
        setSettingNotice(null);
        const prepareAudio = async () => {
          if (!NativeRemoteDesktopView && !(result.systemAudio && videoSettingsRef.current.audio)) return;
          try {
            await remotePresentation?.playback(true);
          } catch {
            if (current !== generation.current) return;
            audioUnavailable.current = true;
            setSettingNotice(t("remoteDesktop.audioUnavailable"));
            await remotePresentation?.playback(false).catch(() => {});
          }
        };
        const [changedDisplay] = await Promise.all([
          applyRememberedDisplay.current(
            next,
            result,
            () => current === generation.current && active.current === next,
          ),
          prepareAudio(),
        ]);
        if (current !== generation.current || active.current !== next) return;
        if (changedDisplay) setLease({ ...next });
        send({
          type: "init",
          trickleIce: result.trickleIce === true,
          epoch: next.lease,
          ...(privacyRequired.current && next.privacyActive === true && { privacyActive: true }),
          width: next.display.width,
          height: next.display.height,
          fillHeight: landscape,
          extendedKeys: result.extendedKeys === true,
          macKeyboard: Platform.OS === "ios",
          audio:
            result.systemAudio &&
            videoSettingsRef.current.audio &&
            !audioUnavailable.current,
        });
        previewReady.current = true;
        if (result.platform === "darwin" && !handoff && !screenPlugin)
          requestPreview.current();
        send({
          type: "mode",
          mode: next.controlling && !viewOnlyRef.current ? inputModeRef.current : "pan",
        });
        if (next.controlling)
          send({ type: "control", enabled: inputAllowed(true) });
        else if (result.canControl) {
          try {
            const control = await viewerSession.current!.control(true);
            if (current !== generation.current) return;
            next.controlling = control.controlling;
            setLease({ ...next });
            send({
              type: "control",
              enabled: inputAllowed(control.controlling),
            });
          } catch (cause) {
            if (current === generation.current) resolveControlFailure(cause);
          }
        }
        mark("control-ready");
        setControlReady(true);
      } catch (cause) {
        if (current === generation.current) fail(cause);
      } finally {
        if (current === generation.current) {
          connecting.current = false;
          if (restorePending())
            restoreInlinePresentationRef.current();
        }
      }
    },
    [
      deviceId,
      fail,
      handoff,
      screenPlugin,
      screenId,
      landscape,
      request,
      resolveControlFailure,
      send,
      stop,
      t,
      videoPreferencesLoaded,
      connectionRouteLoaded,
      safety.requirePrivacy,
      lockOnExitLoaded,
      idleTimeoutLoaded,
      viewerSession,
      viewerMedia,
    ],
  );
  const connectRef = useRef(connect);
  connectRef.current = connect;
  const portalAuthorization =
    caps?.displays.some((display) => display.id === "wayland-portal") === true;
  const [timeoutDue, setTimeoutDue] = useState(false);
  const updateConnectionDeadline = useRef<((state: typeof appState) => void) | null>(null);
  useEffect(() => {
    if (!focused || !showConnectionStatus) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reset = () => {
      clearTimeout(timer);
      timer = undefined;
      deadlineExpired.current = false;
      setTimeoutDue(false);
    };
    const update = (state: typeof appState) => {
      if (state !== "active" && state !== "unknown") return reset();
      if (state === "active" && timer === undefined) {
        timer = setTimeout(() => {
          deadlineExpired.current = true;
          update(getSceneAppState());
        }, REMOTE_DESKTOP_CONNECTION_TIMEOUT_MS + (portalAuthorization ? 120_000 : 0));
      }
      setTimeoutDue(deadlineExpired.current && state === "active");
    };
    updateConnectionDeadline.current = update;
    update(getSceneAppState());
    return () => {
      updateConnectionDeadline.current = null;
      reset();
    };
  }, [focused, showConnectionStatus, portalAuthorization]);
  useEffect(() => {
    if (timeoutDue && deadlineExpired.current && focused && showConnectionStatus &&
        recovery.current.enabled && getSceneAppState() === "active")
      fail(new Error("DESKTOP_CONNECTION_TIMEOUT"));
  }, [timeoutDue, focused, showConnectionStatus, fail]);
  useEffect(() => {
    if (
      frameReady &&
      focused &&
      lease &&
      active.current?.lease === lease.lease
    ) {
      unlockFrame.current?.(true);
      unlockFrame.current = null;
    }
  }, [frameReady, focused, lease?.lease]);
  const pause = useCallback(
    (exiting = false) => {
      void stop(true, exiting);
      if (recovery.current.enabled) {
        recovery.current.at = Date.now();
        setStatus("reconnecting");
      }
    },
    [stop],
  );
  const endBackground = (exiting = false) => {
    if (idleTimeoutPolicy.current > 0 && capsRef.current?.value.idleLock) {
      recovery.current.enabled = false;
      void stopRef.current(false, exiting, true);
      setPrivacyStartUnsupported(false);
      setError("backgroundDisconnected");
    } else pause(exiting);
  };
  const pausePresentation = (exiting = false) => {
    if (getSceneAppState() === "background") endBackground(exiting);
    else pause(exiting);
  };
  const leave = async (
    returnToSource = navigation.current.onBack,
    options?: { requireStopConfirmed?: boolean },
  ) => {
    if (leaving.current) return;
    const attempt = ++leaveAttempt.current;
    leaving.current = true;
    setIsLeaving(true);
    recovery.current.enabled = false;
    Keyboard.dismiss();
    const waitForStop = Boolean(
      options?.requireStopConfirmed || exitLock.current,
    );
    const ending = stop(false, true);
    const stopGeneration = generation.current;
    if (waitForStop) {
      const result = await ending;
      if (options?.requireStopConfirmed) {
        if (!alive.current) return;
        const cancelled =
          !focusedRef.current ||
          generation.current !== stopGeneration ||
          getSceneAppState() !== "active";
        if (!result.ok || cancelled) {
          if (leaveAttempt.current === attempt) {
            leaving.current = false;
            setIsLeaving(false);
            setExitLockPending(false);
            if (!active.current && !connecting.current) {
              if (!result.ok) {
                setPrivacyStartUnsupported(false);
                const reason =
                  remoteDesktopErrorCode(result.cause) ??
                  (result.cause instanceof Error
                    ? result.cause.message
                    : String(result.cause));
                const mapped = remoteDesktopFailureKey(reason);
                setError(
                  result.lockScreen
                    ? "lockOnExitFailed"
                    : mapped &&
                        mapped !== "permissionHint" &&
                        mapped !== "disconnected"
                      ? mapped
                      : "connectionError",
                );
              } else if (focusedRef.current) {
                setError((current) => current ?? "disconnected");
              }
            }
          }
          return;
        }
      }
    }
    returnToSource();
  };
  const back = async () => {
    if (pendingPresentation.current) return;
    const returnToSource = navigation.current.onBack;
    const startedAt = performance.now();
    mobileDebugLog("info", "lifecycle", "remote desktop back requested", {
      backgroundRunning: pipEnabledRef.current,
      pipReady: canPip,
      pipActive: actualPresentation.current,
    });
    if (
      !pipEnabledRef.current ||
      !NativeRemoteDesktopView ||
      !active.current ||
      active.current.privacyActive ||
      !canPip
    ) {
      await leave(returnToSource);
      return;
    }
    Keyboard.dismiss();
    if (!actualPresentation.current) {
      const started = new Promise<boolean>((resolve) => {
        pendingPresentation.current = resolve;
      });
      await startPresentationRef.current();
      const entered = await started;
      mobileDebugLog(
        "info",
        "lifecycle",
        "remote desktop back presentation settled",
        {
          entered,
          elapsedMs: Math.round(performance.now() - startedAt),
        },
      );
      if (!alive.current) return;
      if (!entered) {
        await leave(returnToSource);
        return;
      }
    }
    returnToSource();
  };
  const changePrivacy = (enabled: boolean) => {
    if (windowsDesktop) {
      if (enabled && !safety.privacyAvailable) return;
      protectedWindowsDevice.current = enabled ? deviceId : null;
      if (!enabled) privacyConfirmedDevice.current = null;
      recovery.current.enabled = false;
      void stop();
      setOperations(false);
      setPrivacyStartUnsupported(false);
      setError("privacyReconnect");
    }
    safety.onPrivacy(enabled);
  };
  const retry = () => {
    videoRoute.restart();
    securityRef.current.resetConnectionAttempt();
    recovery.current.enabled = true;
    recovery.current.at = Date.now();
    recovery.current.delay = 1000;
    recovery.current.resuming = false;
    setPrivacyStartUnsupported(false);
    setError(null);
    setMissingDisplayTarget(false);
    setStatus("reconnecting");
    if (!ready.current) webview.current?.reload();
    else
      void connectRef.current(
        undefined,
        error === "connectionBusy" && caps?.connectionTakeover === true,
      );
  };
  const connectAvailableDisplay = () => {
    recovery.current.pendingDisplayId = undefined;
    recovery.current.displayId = undefined;
    retry();
  };
  takeoverAction.current = () => {
    videoRoute.restart();
    securityRef.current.resetConnectionAttempt();
    recovery.current.enabled = true;
    recovery.current.at = Date.now();
    recovery.current.delay = 1000;
    recovery.current.resuming = false;
    setPrivacyStartUnsupported(false);
    setError(null);
    setStatus("reconnecting");
    if (!ready.current) webview.current?.reload();
    else void connectRef.current(undefined, true);
  };
  const restartViewer = () => {
    ready.current = false;
    if (!alive.current || !recovery.current.enabled) return;
    fail(new Error("DESKTOP_VIEWER_ERROR"));
  };
  useEffect(() => {
    send({ type: "viewport", fillHeight: landscape });
  }, [landscape, send, viewerReadyRevision]);

  useEffect(() => {
    if (!retroDesktop || !focused) return;
    return () => {
      send({ type: "releaseInput" });
    };
  }, [retroDesktop, foldSkin, focused, send]);

  useEffect(() => {
    alive.current = true;
    const subscription = subscribeSceneAppState((state) => {
      if (state === "unknown") sceneInputPaused.current = true;
      setAppState(state);
      updateConnectionDeadline.current?.(state);
      send({ type: "statsVisibility", hidden: state !== "active" });
      if (state !== "active" && privacyRequired.current && connecting.current) {
        pause();
        return;
      }
      if (state !== "active") {
        const previous = getNetworkStats();
        if (previous?.videoQuality) setNetworkStats({ ...previous, videoQuality: null });
      }
      if (state === "active") presentationReturnedToActive.current = true;
      if (state === "inactive" || state === "unknown") send({ type: "releaseInput" });
      if (state === "unknown") {
        send({ type: "control", enabled: false });
      } else if (state === "inactive") {
        if (
          pipEnabledRef.current &&
          NativeRemoteDesktopView &&
          !securityRef.current.isAuthenticating() &&
          !presentation.current &&
          !settingInFlight.current
        )
          void startPresentationRef.current(false);
      } else if (
        state === "background" &&
        !presentation.current &&
        !pipPrepared.current
      ) {
        securityRef.current.resetConnectionAttempt();
        recovery.current.returned = true;
        endBackground();
      } else if (state === "active" && active.current) {
        send({ type: "resume" });
        restoreInlinePresentationRef.current();
      } else if (
        state === "active" &&
        recovery.current.enabled &&
        !active.current
      )
        void connectRef.current();
    });
    setAppState(getSceneAppState());
    let heartbeatBusy: string | null = null;
    const heartbeat = setInterval(() => {
      const current = active.current;
      if (
        !current &&
        recovery.current.enabled &&
        !deadlineExpired.current &&
        Date.now() >= recovery.current.at
      ) {
        if (
          !focusedRef.current ||
          getSceneAppState() !== "active" ||
          linkRef.current.status !== "online"
        )
          return;
        if (!ready.current && recovery.current.at) {
          webview.current?.reload();
          recovery.current.at = Date.now() + recovery.current.delay;
          recovery.current.delay = Math.min(15_000, recovery.current.delay * 2);
          return;
        }
        void connectRef.current();
        return;
      }
      if (
        !current ||
        heartbeatBusy === current.lease ||
        (NativeRemoteDesktopView &&
          pipPrepared.current &&
          linkRef.current.status !== "online" &&
          !canRetainMedia()) ||
        (presentation.current && getSceneAppState() !== "active")
      )
        return;
      heartbeatBusy = current.lease;
      void request<{ controlling: boolean; shape?: unknown; windowDisplay?: unknown }>({
        op: "heartbeat",
        lease: current.lease,
      })
        .then((result) => {
          const shape = liveScreenShape(result.shape);
          const known = deviceShapeRef.current;
          if (
            shape &&
            active.current === current &&
            !(
              known &&
              known.lease === current.lease &&
              known.width === shape.width &&
              known.height === shape.height
            )
          )
            setDeviceShape({ lease: current.lease, ...shape });
          if (
            active.current !== current ||
            presentation.current ||
            actualPresentation.current ||
            !focusedRef.current ||
            getSceneAppState() !== "active"
          )
            return;
          if (current.privacyActive && result.controlling !== true) {
            fail(new Error("DESKTOP_PRIVACY_UNAVAILABLE"));
            return;
          }
          if (result.controlling === false) {
            if (controlInFlight.current) return;
            pendingHostControl.current = null;
            if (current.controlling) releaseControl();
          } else if (pendingHostControl.current === false) {
            requestHostControlRef.current(current, false);
            return;
          } else if (
            result.controlling === true &&
            !controlInFlight.current &&
            !current.controlling &&
            pendingHostControl.current === true
          ) {
            applyConfirmedControl(current, true);
          }
          restoreInlinePresentationRef.current();
          if (result.controlling && result.windowDisplay)
            windowDisplayRef.current(result.windowDisplay);
        })
        .catch((cause) => {
          if (active.current !== current) return;
          if (current.privacyActive) {
            fail(cause);
            return;
          }
          if (
            cause &&
            typeof cause === "object" &&
            cause.code === "INVOKE_TIMEOUT"
          )
            return;
          if (active.current === current && !presentation.current) fail(cause);
        })
        .finally(() => {
          if (heartbeatBusy === current.lease) heartbeatBusy = null;
        });
    }, 3000);
    requestPreview.current = () => {
      const current = active.current;
      const displayRevision = viewerMedia.displayRevision;
      if (!current || !previewReady.current || streaming.current ||
          (frameBusy.current?.lease === current.lease && frameBusy.current.revision === displayRevision))
        return;
      const pending = { lease: current.lease, revision: displayRevision };
      frameBusy.current = pending;
      const requestedAt = Date.now();
      void request<{
        jpeg: string | null;
        cursor?: RemoteDesktopCursor | null;
      }>({
        op: "frame",
        lease: current.lease,
        cursorOverlay:
          capsRef.current?.deviceId === deviceId &&
          capsRef.current.value.cursorOverlay === true,
      })
        .then((result) => {
          if (
            active.current === current &&
            displayRevision === viewerMedia.displayRevision &&
            !streaming.current &&
            typeof result.jpeg === "string" &&
            result.jpeg.length <=
              Math.ceil(REMOTE_DESKTOP_MAX_FRAME_BYTES / 3) * 4
          ) {
            recovery.current.delay = 1000;
            const meter = receiveWindow.current;
            meter.bytes +=
              Math.floor((result.jpeg.length * 3) / 4) -
              (result.jpeg.endsWith("==")
                ? 2
                : result.jpeg.endsWith("=")
                  ? 1
                  : 0);
            meter.frameMs = Date.now() - requestedAt;
            meter.frameAt = Date.now();
            send({
              type: "frame",
              epoch: current.lease,
              jpeg: result.jpeg,
              ...(displayRevision ? { displayRevision } : {}),
              ...(isRemoteDesktopCursor(result.cursor) || result.cursor === null
                ? { cursor: result.cursor }
                : {}),
            });
          }
        })
        .catch((cause) => {
          if (displayRevision !== viewerMedia.displayRevision) return;
          if (
            streaming.current &&
            cause &&
            typeof cause === "object" &&
            cause.code === "INVOKE_TIMEOUT"
          )
            return;
          if (active.current === current) fail(cause);
        })
        .finally(() => {
          if (frameBusy.current === pending) frameBusy.current = null;
        });
    };
    const frames = setInterval(requestPreview.current, 350);
    const metrics = setInterval(() => {
      if (!active.current) return;
      const now = Date.now();
      if (streaming.current) {
        const previous = getNetworkStats();
        if (
          previous &&
          now - previous.at > 5000 &&
          (previous.bytesPerSecond !== null || previous.latencyMs !== null || previous.videoQuality !== null)
        )
          setNetworkStats({ ...previous, bytesPerSecond: null, latencyMs: null, videoQuality: null });
        return;
      }
      const meter = receiveWindow.current;
      const elapsed = now - meter.since;
      if (elapsed <= 0 || meter.frameAt === 0) return;
      setNetworkStats({
        transport: "screenshots",
        videoQuality: null,
        bytesPerSecond: (meter.bytes * 1000) / elapsed,
        latencyMs: now - meter.frameAt <= 5000 ? meter.frameMs : null,
        at: now,
      });
      meter.since = now;
      meter.bytes = 0;
    }, 1000);
    return () => {
      alive.current = false;
      subscription.remove();
      clearInterval(heartbeat);
      clearInterval(frames);
      requestPreview.current = () => {};
      clearInterval(metrics);
      stop();
    };
  }, [request, fail, send, stop, pause, releaseControl, canRetainMedia, viewerMedia]);
  useEffect(() => {
    mobileDebugLog("info", "lifecycle", "remote desktop focus effect", {
      focused,
      pipActive: actualPresentation.current,
      preparing: presentation.current,
      restoring: restoringPresentation.current,
      backgroundRunning: pipEnabledRef.current,
    });
    if (!focused && actualPresentation.current) {
      navigation.current.onVisibility?.(false);
    } else if (
      !focused &&
      pipEnabledRef.current &&
      NativeRemoteDesktopView &&
      active.current
    ) {
      if (!presentation.current) void startPresentationRef.current();
    } else if (!focused) {
      leaveAttempt.current++;
      leaving.current = true;
      setIsLeaving(true);
      if (active.current) {
        securityRef.current.resetConnectionAttempt();
        recovery.current.returned = true;
      }
      pause(true);
      navigation.current.onEnded?.();
    } else if (focused) {
      navigation.current.onVisibility?.(true);
      if (restoringPresentation.current) {
        send({ type: "restorePresentation" });
        restoringPresentation.current = false;
      } else if (presentation.current) {
        send({ type: "presentation", enabled: false });
      }
      leaveAttempt.current++;
      leaving.current = false;
      setIsLeaving(false);
      setExitLockPending(false);
      restoreInlinePresentationRef.current();
      if (!active.current) void connectRef.current();
    }
  }, [
    focused,
    pause,
    videoPreferencesLoaded,
    connectionRouteLoaded,
    lockOnExitLoaded,
    idleTimeoutLoaded,
  ]);
  useEffect(() => {
    send({
      type: "theme",
      surface: viewerColors.surface,
      foreground: viewerColors.textPrimary,
    });
  }, [viewerColors.surface, viewerColors.textPrimary, send]);
  useEffect(() => {
    send({ type: "mode", mode });
  }, [mode, send]);
  useLayoutEffect(() => {
    send({
      type: "mouseButtons",
      keyboardActive: keyboard && !tableRegion && !screenPlugin,
      keyboardMotionMs: reduceMotion !== false ? 0
        : panelKeys ? motionDuration.fast : keyboardDuration.current,
      native: Platform.OS === "ios",
      fitToInsets: fullScreenFoldBackground || Boolean(fittedDisplay),
      topInset: retroDesktop || (systemSideRail && !screenPlugin)
        ? 0
        : fullScreenFoldBackground
          ? foldLayout!.media.y
          : tableRegion
            ? 0
            : landscape
              ? edgePadding.paddingTop
              : Math.max(
                  edgePadding.paddingTop,
                  (sharedStatusRow
                    ? sharedBackTop
                    : edgePadding.paddingTop + spacing.xs) + backControlHeight,
                ) + spacing.lg,
      bottomInset: retroDesktop
        ? 0
        : fullScreenFoldBackground
          ? Math.max(
              0,
              geometry.height - foldLayout!.media.y - foldLayout!.media.height,
            )
          : tableRegion
            ? 0
            : keyboard && landscapeKeyboardOverlay
              ? keyboardPanelHeight + keyboardBottom
              : !landscape && !screenPlugin
                ? (keyboard
                    ? 0
                    : Math.max(
                        toolbarSize.height,
                        navigationChrome.target +
                          Math.max(spacing.sm, insets.bottom),
                      )) + spacing.lg
                : 0,
      keyboardOpen: keyboard && landscapeKeyboardOverlay,
      portraitKeyboardTopInset:
        keyboard && !landscape && !tableRegion
          ? edgePadding.paddingTop + spacing.xs + backControlHeight + spacing.sm
          : 0,
      rightInset: 0,
      leftInset: 0,
      wheelRightInset:
        Platform.OS === "android" && landscape && !screenPlugin
          ? ANDROID_SIDE_TOOLBAR_WIDTH + spacing.xs
          : 0,
      enabled:
        showMouseButtons &&
        !lease?.screen &&
        focused &&
        !operations &&
        !keyboard &&
        canInput,
      labels: {
        left: t("remoteDesktop.leftClick"),
        right: t("remoteDesktop.rightClick"),
        wheel: t("remoteDesktop.mouseWheel"),
      },
    });
  }, [
    tableRegion?.first.height,
    tableRegion?.first.width,
    fullScreenFoldBackground,
    fittedDisplay,
    systemSideRail,
    screenPlugin,
    foldLayout?.media.y,
    foldLayout?.media.height,
    geometry.height,
    retroDesktop,
    viewerReadyRevision,
    showMouseButtons,
    edgePadding.paddingTop,
    sharedStatusRow,
    sharedBackTop,
    insets.bottom,
    backControlHeight,
    toolbarSize,
    keyboardPanelHeight,
    landscapeKeyboardOverlay,
    keyboardBottom,
    panelKeys,
    reduceMotion,
    landscape,
    focused,
    operations,
    keyboard,
    lease?.lease,
    canInput,
    send,
    t,
  ]);
  useEffect(() => {
    if (link.status !== "online") {
      if (
        presentation.current ||
        (NativeRemoteDesktopView && pipPrepared.current) ||
        canRetainMedia()
      )
        return;
      pause();
      return;
    }
    if (!active.current) void connectRef.current();
    else restoreInlinePresentationRef.current();
  }, [link.status, pause, canRetainMedia]);

  const onMessage = (
    event:
      | Pick<WebViewMessageEvent, "nativeEvent">
      | { nativeEvent: { data: string } },
  ) => {
    if (!alive.current || event.nativeEvent.data.length > 65_536) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (
      message.type === "orientation" &&
      typeof message.angle === "number" &&
      Number.isFinite(message.angle)
    ) {
      const angle = ((message.angle % 360) + 360) % 360;
      if ([0, 90, 180, 270].includes(angle)) setInterfaceAngle(angle);
      return;
    }
    if (message.type === "ready") {
      ready.current = true;
      setViewerReadyRevision((revision) => revision + 1);
      void connectRef.current();
      return;
    }
    const current = active.current;
    if (!current || message.epoch !== current.lease) return;
    if (["iceConfig", "offer", "ice"].includes(String(message.type))) {
      if (pendingRouteChange.current?.lease === current) return;
      if (connectionRouteRef.current === "direct" &&
          capsRef.current?.value.iceTransportPolicy !== true) {
        if (message.type === "iceConfig" || message.type === "offer") {
          send({ type: "fallback", epoch: current.lease, attemptId: message.attemptId, retry: false });
          setDirectFailure(true);
          setSettingBusy(false);
          setStatus("compatibility");
        }
        return;
      }
      void viewerMedia.handle(message).catch((cause) => {
        if (active.current === current) fail(cause);
      });
      return;
    }
    if (
      NativeRemoteDesktopView &&
      typeof message.attemptId === "string" &&
      message.attemptId !== mediaAttempt.current
    )
      return;
    switch (message.type) {
      case "rtcDiagnostic": {
        const summary = rtcDiagnosticThrottle.current(rtcDiagnosticSummary(message));
        if (summary)
          mobileDebugLog(
            "info",
            "device-link",
            "remote desktop RTC diagnostic",
            summary,
          );
        break;
      }
      case "nativeViewport":
        if (NativeRemoteDesktopView)
          void nativeViewer.current?.receive(message).catch(() => {});
        break;
      case "nativeCursor":
        webview.current?.postMessage(JSON.stringify(message));
        break;
      case "viewportChanged":
        if (
          typeof message.width === "number" &&
          typeof message.height === "number" &&
          Number.isFinite(message.width) &&
          Number.isFinite(message.height)
        ) {
          viewportGeneration.current += 1;
          setViewerViewport((previous) =>
            previous.width === message.width &&
            previous.height === message.height
              ? previous
              : {
                  width: message.width as number,
                  height: message.height as number,
                },
          );
        }
        break;
      case "channelClosed":
        if (
          privacyRequired.current &&
          !settingInFlight.current &&
          !viewerMedia.waitingForDisplay &&
          viewerMedia.matches(message.attemptId)
        )
          fail(new Error("DESKTOP_STOPPED"));
        break;
      case "channelRequestState":
        if (typeof message.id === "string" && message.sent !== true)
          channelRequests.current.get(message.id)?.settle({ kind: "relay" });
        break;
      case "channelReply": {
        const reply = parseRemoteDesktopChannelReply({
          ...message,
          type: "reply",
        });
        const pending = reply && channelRequests.current.get(reply.id);
        if (!reply || !pending) break;
        if (reply.ok) pending.settle({ kind: "result", value: reply.result });
        else
          pending.settle(
            reply.error === "DESKTOP_CHANNEL_UNSUPPORTED" ||
              reply.error === "DESKTOP_CHANNEL_BUSY" ||
              (reply.error === "DESKTOP_REPLY_TOO_LARGE" &&
                (pending.op === "displayModes" ||
                  pending.op === "clipboardVersion"))
              ? { kind: "relay" }
              : { kind: "error", code: reply.error },
          );
        break;
      }
      case "viewportSize":
        if (
          typeof message.width === "number" &&
          typeof message.height === "number"
        ) {
          const pending = rememberedFit.current;
          if (viewOnlyRef.current) {
            rememberedFit.current = null;
            if (pending?.lease === current.lease) {
              if (rememberedResolutionLease.current === current.lease)
                rememberedResolutionLease.current = null;
            }
            break;
          }
          rememberedFit.current = null;
          const base = viewerDisplaySize(message.width, message.height);
          const remembered =
            pending?.lease === current.lease && pending.edge && base
              ? fittedDisplayModes(base, base).find(
                  (mode) => Math.max(mode.width, mode.height) === pending.edge,
                )
              : undefined;
          if (remembered) {
            const viewport = { width: message.width, height: message.height };
            setViewerViewport(viewport);
            void fitViewerDisplay(
              remembered.width,
              remembered.height,
              true,
              undefined,
              viewport,
              true,
            );
          } else void fitViewerDisplay(message.width, message.height);
        }
        break;
      case "reconnecting":
        if (viewerMedia.matches(message.attemptId)) {
          firstFrameWatch.current = createFirstFrameWatch();
          setNetworkStats(null);
          setStatus("reconnecting");
        }
        break;
      case "pipCapability":
        setCanPip(message.supported === true);
        break;
      case "presentationDiagnostic":
        mobileDebugLog(
          "info",
          "lifecycle",
          "remote desktop native presentation diagnostic",
          {
            event: message.event,
            domain: message.domain,
            code: message.code,
            nativeState: message.nativeState,
            sceneState: message.sceneState,
            armed: message.armed,
            authorized: message.authorized,
            possible: message.possible,
            active: message.active,
            suspended: message.suspended,
            starting: message.starting,
            inlineVisible: message.inlineVisible,
            sourceHidden: message.sourceHidden,
            inWindow: message.inWindow,
            ancestorsVisible: message.ancestorsVisible,
            opacity: message.opacity,
            width: message.width,
            height: message.height,
            layerWidth: message.layerWidth,
            layerHeight: message.layerHeight,
            sourceX: message.sourceX,
            sourceY: message.sourceY,
            sourceWidth: message.sourceWidth,
            sourceHeight: message.sourceHeight,
            surfaceHidden: message.surfaceHidden,
            surfaceOpacity: message.surfaceOpacity,
            hasFrame: message.hasFrame,
            playbackReady: message.playbackReady,
            inlineFrameReady: message.inlineFrameReady,
            renderedFrames: message.renderedFrames,
            restoring: message.restoring,
            audioCategory: message.audioCategory,
            audioMode: message.audioMode,
            rtcAudioActive: message.rtcAudioActive,
            rtcAudioActivations: message.rtcAudioActivations,
          },
        );
        break;
      case "presentationStarting":
        if (
          pipEnabledRef.current &&
          !presentation.current &&
          !settingInFlight.current
        )
          void startPresentationRef.current(false);
        break;
      case "presentation":
        if (
          NativeRemoteDesktopView &&
          message.active === true &&
          pipEnabledRef.current &&
          !presentation.current &&
          !settingInFlight.current
        )
          void startPresentationRef.current(false);
        mobileDebugLog(
          "info",
          "lifecycle",
          "remote desktop presentation state",
          {
            active: message.active === true,
            previousActive: actualPresentation.current,
            preparing: presentationTimer.current !== null,
            focused: focusedRef.current,
            appState: getSceneAppState(),
          },
        );
        const authorized = !NativeRemoteDesktopView || pipPrepared.current;
        if (
          NativeRemoteDesktopView &&
          message.active !== true &&
          actualPresentation.current &&
          !pipPrepared.current &&
          presentationTimer.current !== null &&
          settingInFlight.current &&
          (getSceneAppState() !== "active" || !focusedRef.current)
        ) {
          pausePresentation(!focusedRef.current);
          if (!focusedRef.current) navigation.current.onEnded?.();
          break;
        }
        if (
          (message.active !== true &&
            actualPresentation.current &&
            !settingInFlight.current) ||
          authorized
        ) {
          if (presentationTimer.current)
            clearTimeout(presentationTimer.current);
          presentationTimer.current = null;
          pendingPresentation.current?.(message.active === true && authorized);
          pendingPresentation.current = null;
        }
        presentation.current = message.active === true;
        actualPresentation.current = presentation.current;
        if (presentation.current && !focusedRef.current)
          navigation.current.onVisibility?.(false);
        if (
          !presentation.current &&
          !focusedRef.current &&
          !restoringPresentation.current
        ) {
          recovery.current.enabled = false;
          if (getSceneAppState() === "background") endBackground(true);
          else void stop(false, true);
          navigation.current.onEnded?.();
        } else if (!presentation.current) {
          restoreInlinePresentationRef.current();
          if (!NativeRemoteDesktopView && !videoSettingsRef.current.audio)
            void remotePresentation?.playback(false).catch(() => {});
          if (
            !NativeRemoteDesktopView &&
            getSceneAppState() === "background"
          )
            endBackground();
        }
        break;
      case "presentationRestore":
        mobileDebugLog(
          "info",
          "lifecycle",
          "remote desktop native restore requested",
          {
            focused: focusedRef.current,
            pipActive: actualPresentation.current,
            restoring: restoringPresentation.current,
            inlineVisible: message.inlineVisible === true,
            sourceHidden: message.sourceHidden === true,
          },
        );
        restoringPresentation.current = true;
        navigation.current.onVisibility?.(true);
        if (focusedRef.current) {
          send({ type: "restorePresentation" });
          restoringPresentation.current = false;
        } else navigation.current.onRestore?.();
        break;
      case "presentationFailed":
        presentationGeneration.current++;
        settingInFlight.current = false;
        mobileDebugLog(
          "warn",
          "lifecycle",
          "remote desktop presentation failed",
          {
            focused: focusedRef.current,
            appState: getSceneAppState(),
            reason: message.reason,
            description: message.description,
            failureReason: message.failureReason,
            underlyingDomain: message.underlyingDomain,
            underlyingCode: message.underlyingCode,
            underlyingDescription: message.underlyingDescription,
            rtcAudioActive: message.rtcAudioActive,
            rtcAudioActivations: message.rtcAudioActivations,
            domain: message.domain,
            code: message.code,
            nativeState: message.nativeState,
            sceneState: message.sceneState,
            possible: message.possible,
            active: message.active,
            authorized: message.authorized,
            armed: message.armed,
            hasFrame: message.hasFrame,
          },
        );
        presentation.current = false;
        actualPresentation.current = false;
        restoreInlinePresentationRef.current();
        pipPrepared.current = false;
        pendingPresentation.current?.(false);
        pendingPresentation.current = null;
        send({ type: "pipPolicy", enabled: false });
        if (presentationTimer.current) clearTimeout(presentationTimer.current);
        presentationTimer.current = null;
        void request({
          op: "presentation",
          lease: current.lease,
          enabled: false,
        }).catch(() => {});
        if (!NativeRemoteDesktopView && !videoSettingsRef.current.audio)
          void remotePresentation?.playback(false).catch(() => {});
        setSettingNotice(t("remoteDesktop.pipUnavailable"));
        setControlPage("controls");
        setOperations(true);
        if (getSceneAppState() === "background")
          endBackground(!focusedRef.current);
        else if (!focusedRef.current) void stop(false, true);
        if (!focusedRef.current) navigation.current.onEnded?.();
        break;
      case "videoFrameReady":
        if (mediaAttempt.current === message.attemptId)
          timing.current?.("video-frame-ready");
        break;
      case "streaming":
      case "framePresented": {
        const waiting = viewerMedia.waitingForDisplay;
        if (message.type === "streaming") {
          if (!viewerMedia.streaming(message.attemptId)) return;
          videoRoute.pictureShown();
          if (NativeRemoteDesktopView)
            send({ type: "nativeVideo", epoch: current.lease, active: true });
          timing.current?.("video-presented");
          setDirectFailure(false);
          setSettingBusy(false);
          recovery.current.delay = 1000;
          streaming.current = true;
          setNetworkStats(null);
          setStatus("live");
        } else {
          if (streaming.current || !viewerMedia.screenshotPresented(message.displayRevision)) return;
          timing.current?.("screenshot-presented");
          if (waiting) setStatus("compatibility");
        }
        recovery.current.pendingDisplayId = undefined;
        setMissingDisplayTarget(false);
        setFrameReady(true);
        if (waiting && canSwitchDisplay())
          send({ type: "control", enabled: inputAllowed(current.controlling) });
        break;
      }
      case "fallback": {
        const reason = viewerMedia.fallbackReason(message);
        if (!viewerMedia.fallback(message)) return;
        if (videoRoute.current === "direct")
          mobileDebugLog("info", "device-link", "remote desktop direct video attempt ended", {
            reason: remoteDesktopAttemptEndReason(reason),
          });
        recentDirect.current = null;
        const directFailed = videoRoute.attemptEnded(
          reason,
          firstFrameWatch.current.silentDirect(message.attemptId),
        );
        if (directFailed && connectionRouteRef.current === "direct" &&
          !pendingRouteChange.current && !screenPlugin)
          setDirectFailure(true);
        recordRemoteDesktopMediaFallbackDiagnostic(
          message.reason,
          firstFrameWatch.current.read(message.attemptId),
        );
        mobileDebugLog("warn", "lifecycle", "remote desktop media fallback", {
          pipActive: actualPresentation.current,
          appState: getSceneAppState(),
          retry: message.retry !== false,
          reason: remoteDesktopFallbackReason(message.reason),
        });
        if (NativeRemoteDesktopView)
          webview.current?.postMessage(
            JSON.stringify({
              type: "nativeVideo",
              epoch: current.lease,
              active: false,
            }),
          );
        setCanPip(false);
        setSettingBusy(false);
        if (streaming.current || !receiveWindow.current.frameAt) {
          receiveWindow.current = {
            since: Date.now(),
            bytes: 0,
            frameMs: null,
            frameAt: 0,
          };
          setNetworkStats(null);
        }
        streaming.current = false;
        abandonChannelRequests();
        setStatus("compatibility");
        if (linkRef.current.status !== "online" && !presentation.current) pause();
        break;
      }
      case "network": {
        const transport = message.transport;
        if (!streaming.current && viewerMedia.matches(message.attemptId))
          firstFrameWatch.current.observe(message);
        if (
          !streaming.current || status === "reconnecting" || getSceneAppState() !== "active" ||
          (message.attemptId !== undefined && !viewerMedia.matches(message.attemptId)) ||
          (transport !== "video" && transport !== "direct" && transport !== "relay")
        )
          return;
        const metric = (value: unknown) =>
          typeof value === "number" && Number.isFinite(value) && value >= 0
            ? value
            : null;
        recentDirect.current = transport === "direct" && (Platform.OS === "ios" || Platform.OS === "android")
          ? { peer: deviceId, until: Date.now() + 15_000 }
          : null;
        setNetworkStats({
          transport,
          videoQuality: readVideoReceiveQuality(message),
          bytesPerSecond: metric(message.bytesPerSecond),
          latencyMs: metric(message.latencyMs),
          at: Date.now(),
        });
        break;
      }
      case "composition": {
        setCompositionText(
          message.active === true && typeof message.text === "string"
            ? message.text
            : "",
        );
        break;
      }
      case "fieldTap": {
        if (caps?.editableClick && canInput && !keyboard && Number.isSafeInteger(message.sequence))
          setFieldTap({ lease: current.lease, sequence: message.sequence as number });
        break;
      }
      case "inputOverflow": {
        if (!current.controlling) break;
        releaseControl();
        if (active.current !== current) break;
        foregroundRestorePending.current = true;
        requestHostControl(current, false);
        break;
      }
      case "windowDisplay":
        windowDisplayRef.current(message);
        break;
      case "input": {
        const ack = {
          type: "ack",
          epoch: current.lease,
          sequence: message.sequence,
        };
        const releaseOnly =
          Array.isArray(message.events) &&
          message.events.length > 0 &&
          message.events.every(
            (event) => isDesktopInput(event) && event.kind === "release",
          );
        if (
          !current.controlling ||
          (!releaseOnly &&
            (!inputAllowed(current.controlling) || inputBusy.current?.lease === current.lease)) ||
          !Number.isSafeInteger(message.sequence) ||
          !Array.isArray(message.events) ||
          message.events.length > 64 ||
          !message.events.every(isDesktopInput)
        ) {
          send(ack);
          return;
        }
        const batch = { lease: current.lease };
        if (!releaseOnly) inputBusy.current = batch;
        const ownsBatch = () =>
          active.current === current &&
          (releaseOnly || inputBusy.current === batch);
        const events = message.events;
        void (async () => {
          if (
            NativeRemoteDesktopView &&
            (await nativeViewer.current?.sendInput(message).catch(() => false))
          )
            return;
          if (
            !ownsBatch() ||
            !current.controlling ||
            (!releaseOnly && !inputAllowed(current.controlling))
          )
            return;
          await request({
            op: "input",
            lease: current.lease,
            sequence: message.sequence as number,
            events,
          });
        })()
          .then(() => {
            if (ownsBatch() && message.fieldTap === true && caps?.editableClick && !keyboard)
              setFieldTap({ lease: current.lease, sequence: message.sequence as number });
          })
          .catch((cause) => {
            if (!ownsBatch()) return;
            resolveControlFailure(cause, true);
          })
          .finally(() => {
            if (!ownsBatch()) return;
            if (!releaseOnly) inputBusy.current = null;
            send(ack);
          });
        break;
      }
    }
  };
  const toggleControl = async () => {
    const current = active.current;
    if (
      !current ||
      busy ||
      controlInFlight.current ||
      settingInFlight.current ||
      presentationTimer.current
    )
      return;
    setPrivacyStartUnsupported(false);
    setError(null);
    const viewOnly = !viewOnlySelected;
    viewOnlyRef.current = viewOnly;
    setViewOnlySelected(viewOnly);
    if (viewOnly) {
      setWindowTarget(null);
      setKeyboard(false);
      send({ type: "control", enabled: false, release: true });
      return;
    }
    if (current.controlling) {
      send({ type: "control", enabled: inputAllowed(true) });
      return;
    }
    setBusy(true);
    try {
      pipPrepared.current = false;
      presentationGeneration.current++;
      send({ type: "pipPolicy", enabled: false });
      if (presentation.current) {
        presentation.current = false;
        send({ type: "presentation", enabled: false });
      }
      if (pendingHostControl.current === false) {
        const released = await request<{ controlling: boolean }>({
          op: "control",
          lease: current.lease,
          enabled: false,
        });
        if (active.current !== current) return;
        applyConfirmedControl(current, released.controlling);
        if (released.controlling) return;
      }
      await requestHostControl(current, true);
    } catch (cause) {
      if (active.current === current) resolveControlFailure(cause);
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const changeVideoSettings = async (
    patch: Partial<RemoteDesktopVideoSettings>,
    applyPending = false,
    forceMediaRebuild = false,
  ) => {
    const settings = { ...videoSettingsRef.current, ...patch };
    const audioChanged = settings.audio !== videoSettingsRef.current.audio;
    if (!active.current || (!forceMediaRebuild && !caps?.videoSettings)) return;
    if (!applyPending && !audioChanged && !forceMediaRebuild) {
      pendingVideoSettings.current = active.current;
      videoSettingsRef.current = settings;
      setVideoSettings(settings);
      return;
    }
    if (
      !active.current ||
      (!forceMediaRebuild && !caps?.videoSettings) ||
      settingInFlight.current ||
      (settingBusy && !forceMediaRebuild)
    )
      return;
    const current = active.current;
    settingInFlight.current = true;
    setSettingBusy(true);
    setSettingNotice(null);
    try {
      if (!presentation.current && !actualPresentation.current)
        pipPrepared.current = false;
      presentationGeneration.current++;
      send({ type: "pipPolicy", enabled: false });
      const wasPresenting = presentation.current;
      if (wasPresenting) {
        if (presentationTimer.current) clearTimeout(presentationTimer.current);
        presentationTimer.current = null;
        presentation.current = false;
        send({ type: "presentation", enabled: false });
        await request({
          op: "presentation",
          lease: current.lease,
          enabled: false,
        });
      }
      if (audioChanged || wasPresenting)
        await remotePresentation?.playback(
          Boolean(NativeRemoteDesktopView) ||
            settings.audio ||
            pipEnabledRef.current,
        );
      if (active.current !== current) return;
      if (audioChanged) audioUnavailable.current = false;
      const latest = { ...videoSettingsRef.current, audio: settings.audio };
      videoSettingsRef.current = latest;
      setVideoSettings(latest);
      pendingVideoSettings.current = null;
      const pending = pendingRouteChange.current;
      if (pending?.lease === current) {
        if (NativeRemoteDesktopView && streaming.current)
          send({ type: "nativeVideo", epoch: current.lease, active: false });
        viewerMedia.retireAttempt();
        viewerMedia.resetPlan();
        connectionRouteRef.current = pending.route;
        if (pending.route === "auto") videoRoute.rebuild();
        else videoRoute.restart();
        pendingRouteChange.current = null;
        icePrefetch.current = null;
        setTurnAvailable(null);
        setDirectFailure(false);
      }
      streaming.current = false;
      setNetworkStats(null);
      abandonChannelRequests();
      setCanPip(false);
      send({ type: "videoSettings", audio: Boolean(caps?.systemAudio && settings.audio) });
    } catch {
      if (active.current === current) {
        if (pendingRouteChange.current?.lease === current) {
          pendingRouteChange.current = null;
          setConnectionRoute(connectionRouteRef.current);
        }
        setSettingNotice(t("remoteDesktop.settingFailed"));
        setSettingBusy(false);
      }
    } finally {
      if (active.current === current) {
        settingInFlight.current = false;
        if (restorePending()) restoreInlinePresentationRef.current();
        if (alive.current) setSettingsRevision((value) => value + 1);
      }
    }
  };
  const changeConnectionRoute = (next: MobileVideoPreference) => {
    if (next === (pendingRouteChange.current?.route ?? connectionRouteRef.current)) return;
    setConnectionRoute(next);
    setDirectFailure(false);
    setTurnAvailable(null);
    if (active.current) {
      pendingRouteChange.current = { lease: active.current, route: next };
      setSettingsRevision((value) => value + 1);
    }
  };
  useEffect(() => {
    const force = pendingRouteChange.current?.lease === active.current;
    const hasPending =
      (pendingVideoSettings.current &&
        pendingVideoSettings.current === active.current) ||
      force;
    if (
      !hasPending ||
      (settingBusy && !force) ||
      settingInFlight.current ||
      pendingMediaOffers.current.has(active.current!) ||
      (status !== "live" && status !== "compatibility")
    )
      return;
    pendingVideoSettings.current = null;
    void changeVideoSettings(videoSettingsRef.current, true, force);
  }, [videoSettings, connectionRoute, settingBusy, settingsRevision, status, lease]);
  nativeMessage.current = onMessage;
  const startPresentation = async (enter = true) => {
    const current = active.current;
    const restoration = controlRestoration.current;
    if (
      !current ||
      current.privacyActive ||
      !caps?.backgroundViewing ||
      (NativeRemoteDesktopView ? !frameReady : !canPip) ||
      !remotePresentation ||
      securityRef.current.isAuthenticating() ||
      (controlInFlight.current && !restoration) ||
      settingInFlight.current
    ) {
      pendingPresentation.current?.(false);
      pendingPresentation.current = null;
      if (
        !focusedRef.current &&
        !presentation.current &&
        !actualPresentation.current
      ) {
        leaveAttempt.current++;
        leaving.current = true;
        setIsLeaving(true);
        pausePresentation(true);
        navigation.current.onEnded?.();
      }
      return;
    }
    settingInFlight.current = true;
    const startedAt = performance.now();
    const alreadyAuthorized = Boolean(
      NativeRemoteDesktopView &&
        pipPrepared.current &&
        !restoration &&
        !foregroundRestorePending.current,
    );
    if (restoration || foregroundRestorePending.current)
      pipPrepared.current = false;
    const finishTransition = linkRef.current.beginBackgroundTransition?.();
    finishBackgroundTransition.current = finishTransition ?? null;
    presentationReturnedToActive.current = false;
    setSettingNotice(null);
    const transition = ++presentationGeneration.current;
    const currentTransition = () =>
      active.current === current &&
      presentationGeneration.current === transition;
    presentation.current = true;
    send({
      type: "pipPolicy",
      enabled: pipEnabledRef.current,
      preparing: true,
      authorized: alreadyAuthorized,
    });
    if (presentationTimer.current) clearTimeout(presentationTimer.current);
    presentationTimer.current = setTimeout(() => {
      if (!currentTransition()) return;
      mobileDebugLog(
        "warn",
        "lifecycle",
        "remote desktop presentation deadline",
        {
          elapsedMs: Math.round(performance.now() - startedAt),
          active: actualPresentation.current,
          authorized: pipPrepared.current,
        },
      );
      pendingPresentation.current?.(false);
      pendingPresentation.current = null;
      setSettingNotice(t("remoteDesktop.pipUnavailable"));
      setControlPage("controls");
      setOperations(true);
      pausePresentation(!focusedRef.current);
      if (!focusedRef.current) navigation.current.onEnded?.();
    }, BACKGROUND_TRANSITION_TIMEOUT_MS);
    try {
      if (restoration) await restoration;
      if (!currentTransition()) return;
      await remotePresentation.playback(true);
      if (!currentTransition()) return;
      if (!alreadyAuthorized)
        await request({
          op: "presentation",
          lease: current.lease,
          enabled: true,
        });
      if (!currentTransition()) return;
      mobileDebugLog(
        "info",
        "lifecycle",
        "remote desktop presentation authorized",
        {
          elapsedMs: Math.round(performance.now() - startedAt),
          enter,
          reused: alreadyAuthorized,
          appState: getSceneAppState(),
        },
      );
      send({ type: "control", enabled: false });
      current.controlling = false;
      setKeyboard(false);
      setLease({ ...current });
      pipPrepared.current = true;
      send({
        type: "pipPolicy",
        enabled: pipEnabledRef.current,
        authorized: true,
      });
      if (actualPresentation.current) {
        if (presentationTimer.current) clearTimeout(presentationTimer.current);
        presentationTimer.current = null;
        pendingPresentation.current?.(true);
        pendingPresentation.current = null;
      }
      if (
        !enter &&
        presentationReturnedToActive.current &&
        getSceneAppState() === "active" &&
        !actualPresentation.current
      ) {
        presentation.current = actualPresentation.current;
        if (presentationTimer.current) clearTimeout(presentationTimer.current);
        presentationTimer.current = null;
        restoreInlinePresentationRef.current();
        return;
      }
      presentation.current = true;
      setOperations(false);
      if (enter && !actualPresentation.current)
        send({ type: "presentation", enabled: true });
    } catch {
      if (!currentTransition()) return;
      pendingPresentation.current?.(false);
      pendingPresentation.current = null;
      if (active.current !== current) return;
      presentation.current = false;
      if (!NativeRemoteDesktopView && !videoSettingsRef.current.audio)
        void remotePresentation?.playback(false).catch(() => {});
      setSettingNotice(t("remoteDesktop.pipUnavailable"));
      pausePresentation(!focusedRef.current);
      if (!focusedRef.current) navigation.current.onEnded?.();
    } finally {
      finishTransition?.();
      if (finishBackgroundTransition.current === finishTransition)
        finishBackgroundTransition.current = null;
      if (presentationGeneration.current === transition)
        settingInFlight.current = false;
      if (currentTransition()) restoreInlinePresentationRef.current();
      if (alive.current) setSettingsRevision((value) => value + 1);
    }
  };
  startPresentationRef.current = startPresentation;
  useEffect(() => {
    if (!NativeRemoteDesktopView || !lease) return;
    send({
      type: "pipPolicy",
      enabled:
        pipEnabled &&
        !lease.privacyActive &&
        frameReady &&
        caps?.backgroundViewing === true &&
        !settingBusy,
    });
  }, [
    pipEnabled,
    frameReady,
    caps?.backgroundViewing,
    settingBusy,
    settingsRevision,
    lease?.lease,
    lease?.controlling,
    send,
  ]);
  const togglePictureInPicture = () => {
    const enabled = !pipEnabledRef.current;
    pipEnabledRef.current = enabled;
    setPipEnabled(enabled);
    if (enabled) {
      if (!NativeRemoteDesktopView) void startPresentationRef.current();
    } else {
      if (presentationTimer.current) {
        pause();
        return;
      }
      presentationGeneration.current++;
      send({ type: "pipPolicy", enabled: false });
      send({ type: "presentation", enabled: false });
      foregroundRestorePending.current ||= pipPrepared.current;
      pipPrepared.current = false;
      const current = active.current;
      if (current)
        void request({
          op: "presentation",
          lease: current.lease,
          enabled: false,
        }).catch(() => {});
      if (!NativeRemoteDesktopView && !videoSettingsRef.current.audio)
        void remotePresentation?.playback(false).catch(() => {});
    }
  };
  const readResolutionModes = async (): Promise<RemoteDesktopDisplayMode[]> => {
    const current = active.current;
    if (!current) return [];
    if (fittedDisplay)
      return fittedDisplayModes(fittedDisplay, current.display);
    const { width, height } = current.display;
    const modes = await request<RemoteDesktopDisplayMode[]>({
      op: "displayModes",
      lease: current.lease,
    });
    noteHostMode(current.lease, modes);
    const reference = modes.find((mode) => mode.current) ?? { width, height };
    return modes.filter((mode) =>
      matchesViewer(mode, reference.width, reference.height),
    );
  };
  const changeResolution = async (mode: RemoteDesktopDisplayMode) => {
    const current = active.current;
    if (!current?.controlling || viewOnlyRef.current || settingInFlight.current) return;
    if (
      (caps?.resolutionRestore ||
        (caps?.viewerDisplay && caps.viewerDisplayRestore)) &&
      (caps?.resolutionRestore ||
        [mode.width, mode.height].every((size) => size >= 320 && size <= 2560))
    ) {
      await fitViewerDisplay(
        mode.width,
        mode.height,
        true,
        !fittedDisplay && caps?.resolutionRestore ? mode.id : undefined,
      );
      return;
    }
    setSettingNotice(t("remoteDesktop.settingUnsupported"));
  };
  const applyDisplay = (
    next: RemoteDesktopLease,
    restore: boolean,
    keepVideo: boolean,
    videoKept?: boolean,
  ) => {
    setLease({ ...next });
    const geometry = {
      width: next.display.width,
      height: next.display.height,
      restore,
    };
    setNetworkStats(null);
    if (videoKept) send({ type: "displayGeometry", ...geometry });
    else {
      if (keepVideo) viewerMedia.retireAttempt();
      streaming.current = false;
      abandonChannelRequests();
      setCanPip(false);
      send({
        type: "videoSettings",
        ...geometry,
        audio: Boolean(caps?.systemAudio && videoSettingsRef.current.audio),
      });
    }
  };
  const canSwitchDisplay = () =>
    !viewerMedia.waitingForDisplay &&
    focusedRef.current &&
    getSceneAppState() === "active" &&
    !presentation.current &&
    !actualPresentation.current &&
    !connecting.current &&
    !settingInFlight.current &&
    !controlInFlight.current;
  const switchDisplay = async (displayId: string, serial?: number) => {
    const current = active.current;
    if (!current?.controlling || viewOnlyRef.current || !canSwitchDisplay())
      return;
    settingInFlight.current = true;
    setSettingBusy(true);
    setWindowTarget(null);
    setSettingNotice(null);
    send({ type: "control", enabled: false });
    try {
      const next = await viewerSession.current.switchDisplay(displayId, serial);
      if (active.current !== current) return;
      if (!next) {
        if (serial === undefined) void connect(displayId);
        else setWindowTarget(displayId);
        return;
      }
      recovery.current.displayId = displayId;
      hostMode.current = null;
      fitEdge.current = null;
      setFittedDisplay(null);
      viewerMedia.displayChanged(next.videoKept);
      if (!next.videoKept) {
        setFrameReady(false);
        setStatus("reconnecting");
        if (NativeRemoteDesktopView)
          send({ type: "nativeVideo", epoch: current.lease, active: false });
      }
      applyDisplay(next, true, false, next.videoKept);
      if (!next.videoKept) requestPreview.current();
    } catch (cause) {
      if (active.current !== current) return;
      if (remoteDesktopErrorCode(cause) === "DESKTOP_DISPLAY_BUSY")
        setWindowTarget(displayId);
      else if (
        serial === undefined &&
        ["DESKTOP_INPUT_UNSUPPORTED", "INVALID_REQUEST", "DESKTOP_CHANNEL_UNSUPPORTED"].includes(remoteDesktopErrorCode(cause) ?? "")
      )
        void connect(displayId);
      else fail(cause);
    } finally {
      if (active.current === current) {
        settingInFlight.current = false;
        setSettingBusy(false);
        if (restorePending())
          restoreInlinePresentationRef.current();
        else if (canSwitchDisplay())
          send({ type: "control", enabled: inputAllowed(current.controlling) });
      }
    }
  };
  const selectDisplay = (displayId: string) => {
    if (viewerMedia.waitingForDisplay) return;
    setOperations(false);
    setFollowWindow(false);
    setWindowTarget(null);
    if ((caps?.windowDisplay || caps?.multiDisplay) && canInput && !privacyRequired.current &&
        !active.current?.privacyActive && !fittedDisplay) void switchDisplay(displayId);
    else void connect(displayId);
  };
  const moveWindowHere = async () => {
    const current = active.current;
    if (!current?.controlling || viewOnlyRef.current || !canSwitchDisplay())
      return;
    const moved = await viewerSession.current.moveWindowHere().catch(() => false);
    if (active.current !== current) return;
    if (moved) setWindowTarget(null);
    setSettingNotice(moved ? null : t("remoteDesktop.moveWindowFailed"));
  };
  windowDisplayRef.current = (raw) => {
    const hint = viewerSession.current.takeWindowDisplay(raw);
    if (
      !hint || !canInput || !focusedRef.current ||
      getSceneAppState() !== "active" || presentation.current ||
      actualPresentation.current
    )
      return;
    if (!followWindow || fittedDisplay || operations || !canSwitchDisplay())
      setWindowTarget(hint.id);
    else void switchDisplay(hint.id, hint.serial);
  };
  const targetDisplay = caps?.displays.find((display) => display.id === windowTarget);
  const fitViewerDisplay = async (
    width: number,
    height: number,
    exactResolution = false,
    modeId?: string,
    viewport?: { width: number; height: number },
    remembered = false,
    restore = false,
  ) => {
    const current = active.current;
    if (
      exactResolution &&
      !modeId &&
      ![width, height].every(
        (value) => Number.isInteger(value) && value >= 320 && value <= 2560,
      )
    ) {
      setSettingNotice(t("remoteDesktop.settingUnsupported"));
      return;
    }
    const size = exactResolution
      ? { width, height }
      : ((fitEdge.current
          ? viewerDisplaySize(width, height, fitEdge.current)
          : null) ?? viewerDisplaySize(width, height));
    if (
      !current?.controlling ||
      viewOnlyRef.current ||
      !(modeId ? caps?.resolutionRestore : caps?.viewerDisplay) ||
      viewerMedia.waitingForDisplay ||
      !size ||
      settingInFlight.current ||
      settingBusy ||
      controlInFlight.current
    )
      return;
    settingInFlight.current = true;
    fittedViewport.current =
      viewport ??
      (exactResolution ? viewerViewportRef.current : { width, height });
    setSettingBusy(true);
    setSettingNotice(null);
    const sourceDisplayId = recovery.current.displayId || current.display.id;
    send({ type: "control", enabled: false });
    const keepVideo = caps?.liveDisplaySwitch === true;
    try {
      if (!keepVideo) viewerMedia.retireAttempt();
      const requestGeneration = viewportGeneration.current;
      if (!keepVideo) prefetchIce(current.lease, "display");
      const { videoKept, ...next } = await viewerSession.current.fitDisplay(
        size.width,
        size.height,
        restore,
        modeId,
        keepVideo,
        caps?.autoControl === true,
      );
      if (active.current !== current) return;
      recovery.current.displayId = sourceDisplayId;
      fitEdge.current =
        modeId || restore ? null : Math.max(size.width, size.height);
      const fittedTo =
        viewport ??
        (exactResolution ? viewerViewportRef.current : { width, height });
      const ownMode =
        hostMode.current?.lease === current.lease &&
        hostMode.current.modeId === modeId;
      void rememberResolution(
        deviceId,
        sourceDisplayId,
        restore || (modeId && ownMode)
          ? null
          : modeId
            ? { kind: "mode", modeId, width, height }
            : fittedTo.width > 0 && fittedTo.height > 0
              ? {
                  kind: "fit",
                  width: size.width,
                  height: size.height,
                  viewport: { ...fittedTo },
                  window: {
                    width: Math.round(windowSizeRef.current.width),
                    height: Math.round(windowSizeRef.current.height),
                  },
                }
              : null,
      );
      if (!exactResolution && viewportGeneration.current === requestGeneration)
        setViewerViewport({ width, height });
      const fittedBase = viewport
        ? viewerDisplaySize(viewport.width, viewport.height)
        : null;
      setFittedDisplay((previous) =>
        modeId || restore
          ? null
          : exactResolution && (previous ?? fittedBase)
            ? (previous ?? fittedBase)
            : { width: next.display.width, height: next.display.height },
      );
      if (current.privacyActive && !next.controlling) {
        fail(new Error("DESKTOP_PRIVACY_UNAVAILABLE"));
        return;
      }
      applyDisplay(next, restore || Boolean(modeId), keepVideo, videoKept);
      const control = next.controlling
        ? { controlling: true }
        : await viewerSession.current.control(true);
      if (active.current === current)
        applyConfirmedControl(current, control.controlling);
    } catch (cause) {
      if (remembered) rememberedDisplayGaveUp.current = true;
      if (active.current === current) {
        setSettingNotice(t("remoteDesktop.settingFailed"));
        if ((cause as { code?: string })?.code === "INVOKE_TIMEOUT")
          fail(cause);
        else resolveControlFailure(cause);
      }
    } finally {
      if (active.current === current) {
        settingInFlight.current = false;
        setSettingBusy(false);
        if (restorePending()) restoreInlinePresentationRef.current();
      }
    }
  };
  const rememberedResolutionLease = useRef<string | null>(null);
  const earlyDisplayFailed = useRef(false);
  const rememberedDisplayGaveUp = useRef(false);
  const earlyDisplayFailureEndsConnection = (
    cause: unknown,
    displayChangeSent: boolean,
  ) => {
    const code = remoteDesktopErrorCode(cause);
    if (code === "DESKTOP_LEASE_EXPIRED" || code === "DESKTOP_STOPPED")
      return true;
    return (
      displayChangeSent &&
      code !== "DESKTOP_VIEW_ONLY" &&
      code !== "DESKTOP_DISPLAY_BUSY" &&
      code !== "DESKTOP_INPUT_BUSY"
    );
  };
  applyRememberedDisplay.current = async (current, hostCaps, isCurrent) => {
    if (
      viewOnlyRef.current ||
      earlyDisplayFailed.current ||
      rememberedDisplayGaveUp.current ||
      !hostCaps.canControl
    )
      return false;
    const remembered = await readRememberedResolution(
      deviceId,
      current.display.id,
    );
    if (!remembered || !isCurrent()) return false;
    const fit = remembered.kind === "fit";
    if (fit ? !hostCaps.viewerDisplay : !hostCaps.resolutionRestore)
      return false;
    if (
      fit &&
      (remembered.window?.width !== Math.round(windowSize.width) ||
        remembered.window?.height !== Math.round(windowSize.height))
    )
      return false;
    let displayChangeSent = false;
    try {
      let modeId: string | undefined;
      if (!fit) {
        const modes = await request<RemoteDesktopDisplayMode[]>({
          op: "displayModes",
          lease: current.lease,
        });
        if (viewOnlyRef.current) {
          if (rememberedResolutionLease.current === current.lease)
            rememberedResolutionLease.current = null;
          return false;
        }
        if (!isCurrent()) return false;
        noteHostMode(current.lease, modes);
        const mode = findRememberedMode(modes, remembered);
        if (!mode) return false;
        rememberedResolutionLease.current = current.lease;
        if (mode.current) return false;
        modeId = mode.id;
      }
      const control = current.controlling
        ? { controlling: true }
        : await viewerSession.current.control(true);
      if (viewOnlyRef.current) {
        if (rememberedResolutionLease.current === current.lease)
          rememberedResolutionLease.current = null;
        return false;
      }
      if (!isCurrent() || !control.controlling) return false;
      displayChangeSent = true;
      await viewerSession.current.fitDisplay(
        remembered.width,
        remembered.height,
        false,
        modeId,
        false,
        hostCaps.autoControl === true,
      );
      if (!isCurrent()) return false;
      if (current.privacyActive && !current.controlling) {
        fail(new Error("DESKTOP_PRIVACY_UNAVAILABLE"));
        return false;
      }
      rememberedResolutionLease.current = current.lease;
      if (fit) {
        fitEdge.current = Math.max(remembered.width, remembered.height);
        fittedViewport.current = remembered.viewport;
        setFittedDisplay(
          viewerDisplaySize(
            remembered.viewport.width,
            remembered.viewport.height,
          ) ?? { width: current.display.width, height: current.display.height },
        );
        setViewerViewport(remembered.viewport);
      }
      return true;
    } catch (cause) {
      earlyDisplayFailed.current = true;
      if (rememberedResolutionLease.current === current.lease)
        rememberedResolutionLease.current = null;
      if (
        isCurrent() &&
        earlyDisplayFailureEndsConnection(cause, displayChangeSent)
      ) {
        rememberedDisplayGaveUp.current = true;
        throw cause;
      }
      return false;
    }
  };
  useEffect(() => {
    const current = active.current;
    if (
      !current?.controlling ||
      viewOnlyRef.current ||
      !controlReady ||
      !frameReady ||
      !(caps?.resolutionRestore || caps?.viewerDisplay) ||
      fittedDisplay ||
      rememberedDisplayGaveUp.current ||
      rememberedResolutionLease.current === current.lease
    )
      return;
    rememberedResolutionLease.current = current.lease;
    const displayId = recovery.current.displayId || current.display.id;
    const { id, width, height } = current.display;
    const unchanged = () =>
      active.current === current &&
      current.display.id === id &&
      current.display.width === width &&
      current.display.height === height;
    void (async () => {
      const remembered = await readRememberedResolution(deviceId, displayId);
      if (viewOnlyRef.current) {
        if (rememberedResolutionLease.current === current.lease)
          rememberedResolutionLease.current = null;
        return;
      }
      if (!remembered) return;
      await unlockAttempt.current;
      if (viewOnlyRef.current) {
        if (rememberedResolutionLease.current === current.lease)
          rememberedResolutionLease.current = null;
        return;
      }
      if (!unchanged()) return;
      if (remembered.kind === "fit") {
        if (!caps?.viewerDisplay) return;
        rememberedFit.current = {
          lease: current.lease,
          edge: Math.max(remembered.width, remembered.height),
        };
        send({ type: "measureViewport" });
        return;
      }
      if (!caps?.resolutionRestore) return;
      const mode = findRememberedMode(await readResolutionModes(), remembered);
      if (viewOnlyRef.current) {
        if (rememberedResolutionLease.current === current.lease)
          rememberedResolutionLease.current = null;
        return;
      }
      if (!mode || mode.current || !unchanged()) return;
      await fitViewerDisplay(
        mode.width,
        mode.height,
        true,
        mode.id,
        undefined,
        true,
      );
      if (
        viewOnlyRef.current &&
        rememberedResolutionLease.current === current.lease
      )
        rememberedResolutionLease.current = null;
    })().catch(() => {});
  }, [
    controlReady,
    frameReady,
    lease?.lease,
    lease?.controlling,
    caps?.resolutionRestore,
    caps?.viewerDisplay,
    fittedDisplay,
    viewOnlySelected,
  ]);
  useEffect(() => {
    if (
      !fittedDisplay ||
      !caps?.viewerDisplay ||
      !focused ||
      appState !== "active" ||
      !controlReady ||
      !frameReady ||
      !lease?.controlling ||
      settingBusy ||
      settingInFlight.current ||
      controlInFlight.current ||
      keyboard ||
      !viewerDisplaySize(viewerViewport.width, viewerViewport.height) ||
      (fittedViewport.current.width === viewerViewport.width &&
        fittedViewport.current.height === viewerViewport.height)
    )
      return;
    const timer = setTimeout(() => {
      void fitViewerDisplay(viewerViewport.width, viewerViewport.height);
    }, 200);
    return () => clearTimeout(timer);
  }, [
    viewerViewport,
    fittedDisplay,
    caps?.viewerDisplay,
    focused,
    appState,
    controlReady,
    frameReady,
    lease?.controlling,
    settingBusy,
    keyboard,
    viewOnlySelected,
  ]);

  const toggleFitDisplay = () => {
    if (viewOnlyRef.current) return;
    if (!fittedDisplay) {
      send({ type: "measureViewport" });
    } else if (caps?.viewerDisplayRestore) {
      void fitViewerDisplay(
        fittedDisplay.width,
        fittedDisplay.height,
        false,
        undefined,
        undefined,
        false,
        true,
      );
    } else {
      setFittedDisplay(null);
      fitEdge.current = null;
      const current = active.current;
      if (current)
        void rememberResolution(
          deviceId,
          recovery.current.displayId || current.display.id,
          null,
        );
    }
  };
  const shortcut = (keys: string[]) =>
    send({
      type: "events",
      events: [
        ...keys.map((code) => ({ kind: "key", code, down: true })),
        ...keys
          .toReversed()
          .map((code) => ({ kind: "key", code, down: false })),
      ],
    });
  const workspaceAction = (
    action: "workspaceLeft" | "workspaceRight" | "omarchyMenu",
  ) => {
    if (!lease || !canInput) return;
    const current = active.current;
    void request({ op: "windowAction", action, lease: lease.lease }).catch(
      () => {
        if (active.current === current)
          Alert.alert(
            t(`remoteDesktop.${action}`),
            t("remoteDesktop.settingFailed"),
          );
      },
    );
  };
  const button = (
    label: string,
    onPress: () => void,
    selected = false,
    disabled = false,
    key = label,
  ) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.button,
        selected && styles.selected,
        disabled && styles.disabled,
      ]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );
  const keyLabel = (code: string) => {
    if (caps?.platform === "darwin") {
      const mac: Record<string, string> = {
        ControlLeft: "Control",
        ControlRight: "Control",
        AltLeft: "Option",
        AltRight: "Option",
        MetaLeft: "Command",
        MetaRight: "Command",
        Enter: "Return",
        Delete: "⌦",
      };
      if (mac[code]) return mac[code];
    }
    if (code === "MetaLeft" || code === "MetaRight")
      return caps?.platform === "win32"
        ? "Win"
        : caps?.platform === "linux"
          ? "Super"
          : "Meta";
    if (code === "Backspace" && caps?.platform !== "darwin") return "Backspace";
    return LABELS[code] ?? code.replace(/^Key|^Digit/, "");
  };
  const openWindows = () => {
    if (caps?.windowActions) {
      setOperations(false);
      Keyboard.dismiss();
      setKeyboard(false);
      setWindowsOpen(true);
      return;
    }
    shortcut(
      caps?.platform === "darwin"
        ? ["ControlLeft", "ArrowUp"]
        : ["MetaLeft", "Tab"],
    );
  };
  const showDesktop = () =>
    caps?.windowActions && lease && canInput
      ? void request({
          op: "windowAction",
          action: "desktop",
          lease: lease.lease,
        }).catch(() =>
          Alert.alert(
            t("remoteDesktop.showDesktop"),
            t("remoteDesktop.settingFailed"),
          ),
        )
      : shortcut(caps?.platform === "darwin" ? ["F11"] : ["MetaLeft", "KeyD"]);
  const toggleOperations = () => {
    Keyboard.dismiss();
    setKeyboard(false);
    send({ type: "events", events: [{ kind: "release" }] });
    setOperations(!operations);
  };
  const foldKeyInputAllowed = () =>
    inputAllowed(Boolean(active.current?.controlling));
  const openFoldInputMethod = () => {
    setOperations(false);
    setKeyboard(true);
    selectKeyboardMode(false);
  };
  const foldUndo = () =>
    shortcut([
      caps?.platform === "darwin" ? "MetaLeft" : "ControlLeft",
      "KeyZ",
    ]);
  const foldRedo = () =>
    shortcut(
      caps?.platform === "darwin"
        ? ["MetaLeft", "ShiftLeft", "KeyZ"]
        : ["ControlLeft", "KeyY"],
    );
  const foldDesktopAction = {
    id: "desktop",
    label: t("remoteDesktop.showDesktop"),
    Icon: ShowDesktopIcon,
    press: showDesktop,
  };
  const foldSystemActions: SystemKeyAction[] = handoff
    ? []
    : caps?.workspaceNavigation
      ? [
          ...(caps.omarchyMenu
            ? [
                {
                  id: "omarchyMenu",
                  label: t("remoteDesktop.omarchyMenu"),
                  Icon: OmarchyMenuIcon,
                  press: () => workspaceAction("omarchyMenu"),
                },
              ]
            : []),
          {
            id: "workspaceLeft",
            label: t("remoteDesktop.workspaceLeft"),
            Icon: WorkspaceLeftIcon,
            press: () => workspaceAction("workspaceLeft"),
          },
          {
            id: "workspaceRight",
            label: t("remoteDesktop.workspaceRight"),
            Icon: WorkspaceRightIcon,
            press: () => workspaceAction("workspaceRight"),
          },
        ]
      : [
          {
            id: "search",
            label:
              caps?.platform === "darwin"
                ? "Spotlight"
                : t("remoteDesktop.keySearch"),
            Icon: Search,
            press: () =>
              shortcut(
                caps?.platform === "darwin"
                  ? ["MetaLeft", "Space"]
                  : caps?.platform === "win32"
                    ? ["MetaLeft", "KeyS"]
                    : ["MetaLeft"],
              ),
          },
          {
            id: "overview",
            label:
              caps?.platform === "darwin"
                ? "Mission Control"
                : t("remoteDesktop.keyTaskView"),
            Icon: LayoutGrid,
            press: () =>
              shortcut(
                caps?.platform === "darwin"
                  ? ["ControlLeft", "ArrowUp"]
                  : ["MetaLeft", "Tab"],
              ),
          },
          ...(caps?.windowActions
            ? [
                {
                  id: "windows",
                  label: t("remoteDesktop.allWindows"),
                  Icon: AllWindowsIcon,
                  press: openWindows,
                },
              ]
            : caps?.platform === "darwin"
              ? [
                  {
                    id: "windows",
                    label: t("remoteDesktop.keyAppWindows"),
                    Icon: AllWindowsIcon,
                    press: () => shortcut(["ControlLeft", "ArrowDown"]),
                  },
                ]
              : []),
          foldDesktopAction,
        ];
  const foldDeckInsets = {
    top: Math.max(0, foldControls.y - hardwareControls.y),
    bottom: Math.max(0, geometry.height - foldControls.y - foldControls.height),
    left: foldControls.x,
    right: Math.max(0, geometry.width - foldControls.x - foldControls.width),
  };
  const [turn, setTurn] = useState<number | null>(null);
  const [picture, setPicture] = useState<LiveScreenPicture>("fit");
  const [zoomEditing, setZoomEditing] = useState(false);
  const deviceTurn = useRef<string | null>(null);
  const hasButton = (id: string) =>
    Boolean(lease?.screen?.buttons.some((b) => b.id === id));
  const turnable =
    hasButton("orientation-portrait") && hasButton("orientation-landscape");
  const rotatable = hasButton("rotate-left") && hasButton("rotate-right");
  const following = turn === null;
  const deviceLandscape = following
    ? orientationSize.width > orientationSize.height
    : turn % 2 === 1;
  const leaseId = lease?.lease;
  const watchesShape = Boolean(lease?.screen) && frameReady;
  useEffect(() => {
    const current = active.current;
    if (!watchesShape || !current?.screen) return;
    let stopped = false;
    let known: { width: number; height: number } | null = null;
    void (async () => {
      while (!stopped && active.current === current) {
        try {
          const result = await request<{ shape?: unknown }>({
            op: "screenShape",
            lease: current.lease,
            ...(known ? { known } : {}),
          });
          const shape = liveScreenShape(result.shape);
          if (stopped || active.current !== current) return;
          if (
            shape &&
            (shape.width !== known?.width || shape.height !== known?.height)
          ) {
            known = shape;
            setDeviceShape({ lease: current.lease, ...shape });
          } else {
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
        } catch (cause) {
          const code = (cause as { code?: unknown })?.code;
          if (code === "INVALID_REQUEST" || code === "DESKTOP_SCREEN_ONLY")
            return;
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      }
    })();
    return () => {
      stopped = true;
    };
  }, [watchesShape, leaseId, request]);
  useEffect(() => {
    if (!lease || !frameReady || !canInput) return;
    if (following) {
      if (!turnable) return;
      const pose = `${lease.lease}:${deviceLandscape}`;
      if (deviceTurn.current !== pose) {
        deviceTurn.current = pose;
        send({
          type: "events",
          events: [
            {
              kind: "press",
              button: deviceLandscape
                ? "orientation-landscape"
                : "orientation-portrait",
            },
          ],
        });
      }
    }
  }, [lease, turnable, following, frameReady, canInput, deviceLandscape, send]);
  const reported = deviceShape?.lease === lease?.lease ? deviceShape : null;
  useEffect(() => {
    if (!lease?.screen || !frameReady) return;
    const { width, height } = lease.display;
    let shape = reported;
    if (!shape) {
      if ((following && !turnable) || width > height === deviceLandscape)
        return;
      shape = { lease: lease.lease, width: height, height: width };
    }
    if (shape.width === width && shape.height === height) return;
    const display = {
      ...lease.display,
      width: shape.width,
      height: shape.height,
    };
    send({ type: "displayGeometry", ...display, restore: true });
    setLease({ ...lease, display });
  }, [lease, reported, following, turnable, frameReady, deviceLandscape, send]);
  const rotateDevice = (direction: "left" | "right") => {
    if (!canInput) return;
    const from = turn ?? (deviceLandscape ? 1 : 0);
    deviceTurn.current = null;
    send({
      type: "events",
      events: [{ kind: "press", button: `rotate-${direction}` }],
    });
    setTurn((from + (direction === "right" ? 1 : 3)) % 4);
  };
  const pictureShape = `${lease?.display.width}x${lease?.display.height}:${landscape}`;
  useEffect(() => {
    if (!frameReady || !lease?.screen) return;
    if (picture === "fill") send({ type: "fill" });
  }, [frameReady, lease?.screen, picture, pictureShape, send]);
  const shapeRef = useRef(pictureShape);
  useEffect(() => {
    if (shapeRef.current === pictureShape) return;
    shapeRef.current = pictureShape;
    if (picture !== "zoom") return;
    setPicture("fit");
    setZoomEditing(false);
  }, [picture, pictureShape]);
  const changePicture = (next: LiveScreenPicture) => {
    setPicture(next);
    setZoomEditing(next === "zoom");
    if (next === "fit") send({ type: "fit" });
    if (next === "fill") send({ type: "fill" });
  };
  const liveScreenTouches = lease?.screen ? lease.screen.maxTouches : null;
  useEffect(() => {
    if (!frameReady) return;
    send(
      liveScreenTouches === null || zoomEditing
        ? { type: "deviceTouch", enabled: false }
        : { type: "deviceTouch", enabled: true, maxTouches: liveScreenTouches },
    );
  }, [
    frameReady,
    liveScreenTouches,
    zoomEditing,
    leaseId,
    viewerReadyRevision,
    send,
  ]);
  const wasZooming = useRef(false);
  useEffect(() => {
    if (zoomEditing) send({ type: "mode", mode: "pan" });
    else if (wasZooming.current && frameReady) send({ type: "mode", mode });
    wasZooming.current = zoomEditing;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoomEditing, leaseId, viewerReadyRevision]);
  const selectKeyboardMode = (computer: boolean) => {
    send({ type: "events", events: [{ kind: "release" }] });
    setAwaitingSystemKeyboard(
      !computer && fullKeys && keyboard && Platform.OS === "ios",
    );
    setFullKeys(computer);
    if (!computer) setKeyboardFocusRequest((value) => value + 1);
  };
  const keyboardCompact =
    (foldLayout ? foldControls.width : windowSize.width) < 560;
  const panelBottomPadding = foldLayout
    ? 0
    : panelKeys
      ? Math.max(spacing.sm, insets.bottom)
      : spacing.xs;
  const rememberedKeyboard =
    systemKeyboardHeight.current[landscape ? "landscape" : "portrait"];
  const keysHeight = rememberedKeyboard
    ? rememberedKeyboard - panelBottomPadding + spacing.xs
    : landscape
      ? 180
      : keyboardCompact
        ? 276
        : 300;
  const keyboardSurfaceHeight = Math.min(
    KEY_BAR_HEIGHT +
      Math.max(
        landscape ? 160 : 220,
        Math.min(landscape ? 240 : 320, keysHeight),
      ),
    foldLayout ? foldControls.height : windowSize.height * 0.7,
  );
  const surfaceHeight = panelKeys ? keyboardSurfaceHeight : KEY_BAR_HEIGHT;
  const sendKeySurface = useCallback(
    (message: object) => {
      const record = message as {
        type?: unknown;
        events?: Array<{ kind?: unknown; code?: unknown; down?: unknown }>;
      };
      if (record.type === "releaseInput") {
        resetKeySurfaceState();
        send(message);
        return;
      }
      const clipboard = keySurfaceClipboardRef.current;
      let intent: "copy" | "paste" | null = null;
      if (record.type === "events" && Array.isArray(record.events)) {
        for (const event of record.events) {
          if (event.kind === "release") {
            resetKeySurfaceState();
            continue;
          }
          if (event.kind === "key" && typeof event.code === "string") {
            if (event.down === true) {
              if (clipboard.syncSupported)
                intent = remoteClipboardIntent(clipboard.platform, heldKeyCodes.current, event.code) ?? intent;
              heldKeyCodes.current.add(event.code);
            } else {
              heldKeyCodes.current.delete(event.code);
            }
          }
        }
      }
      const scheduleCopySync = (
        expectedEpoch: number,
        expectedPasteEpoch: number,
      ) => {
        if (copySyncTimer.current) clearTimeout(copySyncTimer.current);
        copySyncTimer.current = setTimeout(() => {
          copySyncTimer.current = null;
          if (
            alive.current &&
            generation.current === expectedEpoch &&
            keyPasteEpoch.current === expectedPasteEpoch &&
            active.current?.controlling && !viewOnlyRef.current
          )
            void keySurfaceClipboardRef.current.syncNow("copy");
        }, 180);
      };
      if (intent === "paste") {
        const epoch = generation.current;
        const pasteEpoch = keyPasteEpoch.current;
        const previous = keyPasteGate.current ?? Promise.resolve();
        const gate = previous
          .then(() => {
            if (keyPasteEpoch.current !== pasteEpoch) return;
            return Promise.race([
              keySurfaceClipboardRef.current.syncNow("paste").catch(() => {}),
              new Promise<void>((resolve) => setTimeout(resolve, 800)),
            ]);
          })
          .then(() => {
            if (
              alive.current &&
              generation.current === epoch &&
              keyPasteEpoch.current === pasteEpoch &&
              active.current?.controlling && !viewOnlyRef.current
            )
              send(message);
          })
          .finally(() => {
            if (keyPasteGate.current === gate) keyPasteGate.current = null;
          });
        keyPasteGate.current = gate;
        return;
      }
      if (keyPasteGate.current) {
        if (intent === "copy" && copySyncTimer.current) {
          clearTimeout(copySyncTimer.current);
          copySyncTimer.current = null;
        }
        const epoch = generation.current;
        const pasteEpoch = keyPasteEpoch.current;
        const gate = keyPasteGate.current
          .then(() => {
            if (
              alive.current &&
              generation.current === epoch &&
              keyPasteEpoch.current === pasteEpoch &&
              active.current?.controlling && !viewOnlyRef.current
            ) {
              send(message);
              if (intent === "copy") scheduleCopySync(epoch, pasteEpoch);
            }
          })
          .finally(() => {
            if (keyPasteGate.current === gate) keyPasteGate.current = null;
          });
        keyPasteGate.current = gate;
      } else {
        send(message);
        if (intent === "copy")
          scheduleCopySync(generation.current, keyPasteEpoch.current);
      }
    },
    [resetKeySurfaceState, send],
  );
  const switchRemoteInputSource = useCallback(async () => {
    const current = active.current;
    if (
      !current ||
      !current.controlling ||
      viewOnlyRef.current ||
      !frameReady ||
      screenPlugin
    )
      return;
    if (
      capsRef.current?.deviceId === deviceId &&
      capsRef.current.value.switchInputSource
    ) {
      const switched = await viewerSession.current
        ?.switchInputSource()
        .catch(() => false);
      if (switched) return;
    }
    if (
      active.current !== current ||
      !current.controlling ||
      viewOnlyRef.current
    )
      return;
    const keys =
      capsRef.current?.value.platform === "win32"
        ? ["MetaLeft", "Space"]
        : ["ControlLeft", "Space"];
    send({
      type: "events",
      events: [
        ...keys.map((code) => ({ kind: "key" as const, code, down: true })),
        ...[...keys]
          .reverse()
          .map((code) => ({ kind: "key" as const, code, down: false })),
      ],
    });
  }, [deviceId, frameReady, screenPlugin, send, viewerSession]);
  const keySurface = {
    onKeyDown: (code: string) => {
      const feedback = remotePresentation?.keyFeedbackForSkin
        ? remotePresentation.keyFeedbackForSkin(
            retroDesktop ? foldSkin : "modern",
            code,
          )
        : remotePresentation?.keyFeedback?.();
      void feedback?.catch(() => {});
    },
    platform: caps?.platform,
    extendedKeys: caps?.extendedKeys === true,
    onSwitchInputSource: screenPlugin
      ? undefined
      : () => {
          void switchRemoteInputSource();
        },
    enabled: canInput && appState === "active",
    allowInput: foldKeyInputAllowed,
    resyncRef: keyResync,
    send: sendKeySurface,
    systemActions: foldSystemActions,
    undo: foldUndo,
    redo: foldRedo,
    keyLabel,
  };
  const liveScreen = lease?.screen;
  const deviceButtons: RemoteDesktopDeviceButton[] = (
    liveScreen?.buttons ?? []
  ).map((button) => ({
    key: `device-${button.id}`,
    icon: LIVE_SCREEN_ICONS[button.icon] ?? LIVE_SCREEN_ICONS.home,
    label: button.label,
    press: () =>
      send({ type: "events", events: [{ kind: "press", button: button.id }] }),
  }));
  const toolbarDeviceButtons = deviceButtons.slice(
    0,
    LIVE_SCREEN_TOOLBAR_BUTTONS,
  );
  const windowView = Boolean(handoff || liveScreen);
  const toggleKeyboard = () => {
    setOperations(false);
    if (keyboard) {
      Keyboard.dismiss();
      resetKeySurfaceState();
      send({ type: "events", events: [{ kind: "release" }] });
    }
    setKeyboard(!keyboard);
  };
  const shownButton = (id: string) => !LIVE_SCREEN_NOT_IN_MENU.has(id);
  const liveScreenAction = (id: string): LiveScreenAction | undefined => {
    const button = deviceButtons.find((b) => b.key === `device-${id}`);
    return (
      button && {
        key: id,
        icon: button.icon,
        label: button.label,
        onPress: button.press,
      }
    );
  };
  const volumeDown = liveScreenAction("volume-down");
  const volumeUp = liveScreenAction("volume-up");
  const liveScreenActions: LiveScreenAction[] = (liveScreen?.buttons ?? [])
    .filter(
      (b) =>
        shownButton(b.id) &&
        !b.id.startsWith("volume-") &&
        !LIVE_SCREEN_POSTURES.includes(b.id),
    )
    .map((b) => liveScreenAction(b.id)!)
    .filter(Boolean);
  const postureActions = LIVE_SCREEN_POSTURES.flatMap((id) => {
    const action = liveScreenAction(id);
    return action ? [{ ...action, icon: POSTURE_ICONS[id] }] : [];
  });
  const rotation = (direction: "left" | "right") => {
    const action = rotatable && liveScreenAction(`rotate-${direction}`);
    return action
      ? { ...action, onPress: () => rotateDevice(direction) }
      : undefined;
  };
  const rotateLeft = rotation("left");
  const rotateRight = rotation("right");
  const controlDisabled =
    !lease ||
    busy ||
    settingInFlight.current ||
    Boolean(presentationTimer.current) ||
    connecting.current ||
    !caps?.canControl;
  const pipAvailable = Boolean(
    remotePresentation &&
    !lease?.privacyActive &&
    caps?.backgroundViewing &&
    (NativeRemoteDesktopView || canPip),
  );
  const dismissKeyboard = useCallback(() => {
    setKeyboard(false);
    setAwaitingSystemKeyboard(false);
    resetKeySurfaceState();
    send({ type: "events", events: [{ kind: "release" }] });
  }, [resetKeySurfaceState, send]);
  const slideKeyboard = useCallback((fraction: number, settle: boolean) => {
    send({ type: "keyboardSlide", fraction, settle });
  }, [send]);
  const keyboardMotion = useRemoteKeyboardMotion({
    onSlide: slideKeyboard,
    active: keyboard && fullKeys,
    overlay: landscapeKeyboardOverlay || !!foldLayout,
    height: keyboardPanelHeight,
    dismiss: dismissKeyboard,
    systemDock: !keyboard || panelKeys || foldLayout ? "none"
      : landscapeKeyboardOverlay ? "overlay" : "spacer",
  });
  const showDirectFailure = directFailure && connectionRoute === "direct" &&
    lease && status === "compatibility" && !error && !operations && !keyboard &&
    !windowsOpen && !isLeaving && focused && appState === "active";
  const deckClipboard = (
    <RemoteDesktopClipboardButton
      enabled={!connectionPending && canInput}
      supported={caps?.clipboardText === true}
      autoSync={safety.clipboardSyncSupported}
      transfer={transferClipboard}
      tint={colors.textSecondary}
    />
  );
  return (
    <RemoteKeyboardLayout
      spacerStyle={keyboardMotion.spacerStyle}
      style={styles.root}
    >
      {Platform.OS === "android" && focused && <StatusBar hidden />}
      <View style={[styles.body, landscape && styles.landscape]}>
        {retroDesktop && focused && foldLayout && foldSkin === "macbook" ? (
          <FoldDesktopBezel
            region={hardwareMedia}
            skin={foldSkin}
            viewport={retroViewport}
          />
        ) : null}
        <View
          style={[
            styles.canvas,
            {
              marginLeft: landscape ? 0 : edgePadding.paddingLeft,
              marginRight: landscape ? 0 : edgePadding.paddingRight,
            },
            fullScreenFoldBackground
              ? {
                  position: "absolute",
                  top: 0,
                  bottom: 0,
                  left: 0,
                  right: 0,
                  marginLeft: 0,
                  marginRight: 0,
                }
              : foldLayout && {
                  position: "absolute",
                  flex: 0,
                  left: foldLayout.media.x,
                  top: foldLayout.media.y,
                  width: foldLayout.media.width,
                  height: foldLayout.media.height,
                  marginLeft: 0,
                  marginRight: 0,
                },
          ]}
        >
          {retroDesktop && focused && foldLayout && foldSkin !== "macbook" ? (
            <FoldDesktopBezel
              region={hardwareMedia}
              skin={foldSkin}
              viewport={retroViewport}
            />
          ) : null}
          <Animated.View
            testID="remoteDesktop.media"
            pointerEvents={frameReady ? "auto" : "none"}
            style={[
              StyleSheet.absoluteFill,
              mediaReveal,
              retroViewport && {
                left: retroViewport.x,
                right: geometry.width - retroViewport.x - retroViewport.width,
                top: retroViewport.y,
                bottom:
                  geometry.height - retroViewport.y - retroViewport.height,
                borderRadius: foldSkin === "macbook" ? 0 : radius.control,
                overflow: "hidden",
              },
            ]}
          >
            {NativeRemoteDesktopView && (
              <NativeRemoteDesktopView
                ref={nativeViewer}
                inlineVisible={focused}
                onMessage={(event) => nativeMessage.current(event)}
                pointerEvents="none"
                style={[
                  StyleSheet.absoluteFill,
                  {
                    backgroundColor: retroDesktop
                      ? darkColors.surface
                      : colors.surface,
                  },
                ]}
              />
            )}
            <WebView
              ref={webview}
              source={{ html, baseUrl: "https://cindy-desktop.invalid/" }}
              originWhitelist={["*"]}
              onShouldStartLoadWithRequest={(request) =>
                request.url === "about:blank" ||
                request.url === "https://cindy-desktop.invalid/"
              }
              onMessage={onMessage}
              onError={restartViewer}
              onContentProcessDidTerminate={restartViewer}
              onRenderProcessGone={restartViewer}
              keyboardDisplayRequiresUserAction={false}
              hideKeyboardAccessoryView
              textInteractionEnabled={false}
              allowsLinkPreview={false}
              {...(Platform.OS === "ios"
                ? { dataDetectorTypes: "none" as const }
                : {})}
              javaScriptEnabled
              allowsInlineMediaPlayback
              mediaPlaybackRequiresUserAction={false}
              allowsPictureInPictureMediaPlayback
              scrollEnabled={false}
              contentInsetAdjustmentBehavior="never"
              bounces={false}
              allowFileAccess={false}
              allowUniversalAccessFromFileURLs={false}
              allowFileAccessFromFileURLs={false}
              setSupportMultipleWindows={false}
              javaScriptCanOpenWindowsAutomatically={false}
              mixedContentMode="never"
              style={[
                styles.webview,
                NativeRemoteDesktopView && { backgroundColor: "transparent" },
              ]}
              testID="remoteDesktop.viewer"
            />
          </Animated.View>
          {frameReady &&
            Platform.OS === "ios" &&
            !tableRegion &&
            showMouseButtons &&
            !liveScreen &&
            focused &&
            !operations &&
            !keyboard &&
            canInput && (
              <RemoteDesktopMouseControls
                send={send}
                bottom={landscape ? 0 : toolbarSize.height}
                right={
                  landscape
                    ? !toolbarOnLeft
                      ? toolbarSize.width
                      : insets.right
                    : 0
                }
                compact={screenSize.height <= 400}
                labels={{
                  left: t("remoteDesktop.leftClick"),
                  right: t("remoteDesktop.rightClick"),
                  wheel: t("remoteDesktop.mouseWheel"),
                }}
              />
            )}
          {(showConnectionStatus ||
            showDirectFailure ||
            showExitLockStatus ||
            (!lease && error) ||
            unlockNotice) && (
            <View
              pointerEvents="box-none"
              style={[
                styles.connectionStatus,
                !frameReady && error !== "permissionHint"
                  ? styles.initialConnection
                  : {
                      top:
                        edgePadding.paddingTop + spacing.xs + 44 + spacing.lg,
                    },
                error === "permissionHint" && {
                  bottom:
                    (landscape ? insets.bottom : toolbarSize.height) +
                    spacing.md,
                  right: (landscape ? toolbarSize.width : 0) + spacing.md,
                },
              ]}
            >
              {!frameReady && error !== "permissionHint" && (
                <View style={styles.waitingComputer}>
                  <ConnectionIcon
                    size={iconSize.lg}
                    strokeWidth={iconStroke.regular}
                    color={colors.textTertiary}
                  />
                  <Text numberOfLines={2} style={styles.waitingComputerName}>
                    {screenPlugin
                      ? (lease?.screen?.name ??
                        t("remoteDesktop.liveScreenTitle"))
                      : deviceName}
                  </Text>
                  {screenPlugin && (
                    <Text numberOfLines={2} style={styles.waitingLabel}>
                      {deviceName}
                    </Text>
                  )}
                </View>
              )}
              {unlockNotice ? (
                <ErrorNotice
                  message={unlockNotice}
                  testID="remoteDesktop.autoUnlockNotice"
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  onDismiss={security.clearNotice}
                  dismissLabel={t("remoteDesktop.close")}
                  dismissTestID="remoteDesktop.dismissUnlockNotice"
                />
              ) : showDirectFailure ? (
                <ErrorNotice
                  tone="warning"
                  message={t(caps?.iceTransportPolicy === true
                    ? "remoteDesktop.directFailed"
                    : "remoteDesktop.directUnsupported")}
                  testID="remoteDesktop.directFailure"
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  onDismiss={() => setDirectFailure(false)}
                  dismissLabel={t("remoteDesktop.close")}
                  dismissTestID="remoteDesktop.dismissDirectFailure"
                  actions={
                    <ErrorNoticeAction
                      primary
                      label={t("remoteDesktop.switchToAuto")}
                      onPress={() => changeConnectionRoute("auto")}
                    />
                  }
                />
              ) : showConnectionStatus || showExitLockStatus ? (
                <View
                  style={[
                    styles.connectionBadge,
                    !frameReady && styles.initialConnectionBadge,
                  ]}
                  accessibilityRole="progressbar"
                  accessibilityLabel={connectionLabel}
                  accessibilityState={{ busy: true }}
                  testID="remoteDesktop.connectingStatus"
                >
                  {reduceMotion === false && (
                    <ActivityIndicator
                      size="small"
                      color={colors.textSecondary}
                    />
                  )}
                  <Text
                    style={[
                      styles.connectionLabel,
                      !frameReady && styles.waitingLabel,
                    ]}
                  >
                    {connectionLabel}
                  </Text>
                </View>
              ) : (
                error !== "permissionHint" && (
                  <Text
                    accessibilityRole={error ? "alert" : undefined}
                    style={styles.caption}
                  >
                    {t(
                      error === "accessRevoked" || error === "remoteDisabled"
                        ? `deviceLink.remoteError.${error}`
                        : `remoteDesktop.${error === "connectionBusy" && caps?.connectionTakeover ? "connectionBusyTakeover" : (error ?? status)}`,
                    )}
                  </Text>
                )
              )}
              {!frameReady && showConnectionStatus && !showDirectFailure && connectionTakingLong && (
                <Text style={styles.waitingLabel}>
                  {t("remoteDesktop.connectionTakingLong")}
                </Text>
              )}
              {windowsDesktop &&
                (error === "privacyStartFailed" || error === "privacyStartTimeout") && (
                  <Text style={styles.waitingLabel}>
                    {t(
                      error === "privacyStartFailed" && privacyStartUnsupported
                        ? "remoteDesktop.privacyStartUnsupportedHint"
                        : "remoteDesktop.privacyConnectWithoutHint",
                    )}
                  </Text>
                )}
              {error &&
                error !== "permissionHint" &&
                button(
                  t(
                    error === "connectionBusy" && caps?.connectionTakeover
                      ? "remoteDesktop.takeoverConnection"
                      : error === "disabled"
                        ? "remoteDesktop.reconnectAfterPermissions"
                        : missingDisplayTarget
                          ? "remoteDesktop.retrySelectedDisplay"
                          : "remoteDesktop.connect",
                  ),
                  retry,
                )}
              {error &&
                missingDisplayTarget &&
                button(
                  t("remoteDesktop.connectAvailableDisplay"),
                  connectAvailableDisplay,
                )}
              {windowsDesktop &&
                (error === "privacyStartFailed" || error === "privacyStartTimeout") &&
                button(t("remoteDesktop.privacyDisable"), () => changePrivacy(false))}
              {error === "permissionHint" && focused && (
                <ScrollView style={{ flex: 1 }}>
                  <PermissionGuide
                    key={deviceId}
                    initial={caps?.permissions}
                    request={request}
                    reconnect={retry}
                  />
                </ScrollView>
              )}
            </View>
          )}
          {targetDisplay && canInput && !operations && !showConnectionStatus && (
            <Pressable
              accessibilityRole="button"
              onPress={() => selectDisplay(targetDisplay.id)}
              style={{
                position: "absolute",
                alignSelf: "center",
                maxWidth: "90%",
                bottom: spacing.sm + (!keyboard && !landscape ? toolbarSize.height : 0),
                minHeight: 44,
                justifyContent: "center",
                backgroundColor: colors.surfaceElevated,
                borderRadius: radius.control,
                paddingHorizontal: spacing.md,
              }}
            >
              <Text style={{ color: colors.textPrimary }}>
                {t("remoteDesktop.windowOnDisplay", { display: targetDisplay.name })}
              </Text>
            </Pressable>
          )}
          {lease &&
            !showConnectionStatus &&
            viewOnlySelected &&
            !operations && (
              <Text
                style={[
                  styles.viewOnly,
                  {
                    bottom:
                      spacing.sm +
                      (!keyboard && !landscape ? toolbarSize.height : 0),
                    left: spacing.sm,
                  },
                ]}
              >
                {t("remoteDesktop.viewOnly")}
              </Text>
            )}
          {lease &&
            !screenPlugin &&
            !showConnectionStatus &&
            !operations &&
            (!landscape || hasVideoQuality) && (
              <RemoteDesktopNetworkStatus
                active={appState === "active"}
                foreground={viewerColors.textPrimary}
                send={send}
                store={networkStats}
                video={status === "live"}
                top={edgePadding.paddingTop + spacing.sm}
                right={landscape ? spacing.sm + Math.max(insets.right,
                  systemSideRail ? sideRailWidth : toolbarOnLeft ? 0 : toolbarSize.width,
                ) : undefined}
              />
            )}
          {windowsOpen &&
            focused &&
            lease &&
            canInput &&
            caps?.windowActions && (
              <RemoteDesktopWindows
                key={lease.lease}
                lease={lease.lease}
                request={request}
                caption={deviceName}
                landscape={landscape}
                topInset={edgePadding.paddingTop}
                onClose={() => setWindowsOpen(false)}
              />
            )}
          {(operations || Platform.OS === "ios") && (
            <View
              pointerEvents="box-none"
              style={[
                StyleSheet.absoluteFill,
                {
                  bottom:
                    androidLandscapeInsets?.bottom ??
                    (Platform.OS === "ios" || landscape ? 0 : toolbarSize.height),
                  right:
                    Platform.OS === "ios"
                      ? 0
                      : landscape
                        ? toolbarSize.width + (androidLandscapeInsets?.right ?? 0)
                        : 0,
                },
              ]}
            >
              <RemoteDesktopPanel
                railAnchor={
                  systemSideRail
                    ? {
                        right: (sideRailWidth - navigationChrome.target) / 2,
                        top:
                          (sideRailTop +
                            navigationChrome.target +
                            spacing.lg +
                            windowSize.height -
                            insets.bottom -
                            navigationChrome.target *
                              (liveScreen
                                ? toolbarDeviceButtons.length +
                                  (liveScreen.keyboard ? 2 : 1)
                                : handoff
                                  ? 2
                                  : caps?.omarchyMenu
                                    ? 5
                                    : 4)) /
                          2,
                      }
                    : undefined
                }
                toolbarOnLeft={toolbarOnLeft}
                toolbarActionCount={
                  liveScreen
                    ? toolbarDeviceButtons.length +
                      (liveScreen.keyboard ? 2 : 1)
                    : handoff
                      ? 2
                      : caps?.omarchyMenu
                        ? 5
                        : 4
                }
                visible={operations && focused}
                landscape={landscape}
                topInset={edgePadding.paddingTop}
                title={t(
                  liveScreen
                    ? "remoteDesktop.settings"
                    : `remoteDesktop.${controlPage === "controls" ? "operations" : controlPage === "display" ? "displaySettings" : "security"}`,
                )}
                page={controlPage}
                onBack={
                  controlPage === "controls"
                    ? undefined
                    : () => setControlPage("controls")
                }
                caption={`${lease?.window ? t("remoteDesktop.handoffWindow", { app: lease.window.app }) : liveScreen ? liveScreen.name : deviceName} · ${showConnectionStatus ? connectionLabel : t(`remoteDesktop.${status}`)}`}
                onClose={() => setOperations(false)}
                footer={
                  liveScreen ? undefined : (
                    <RemoteDesktopDisconnect onPress={() => void leave()} />
                  )
                }
              >
                {!liveScreen && foldSkinAvailable && controlPage === "controls" ? (
                  <FoldDesktopSkinSwitch
                    skin={foldSkin}
                    onChange={setFoldSkin}
                  />
                ) : null}
                {liveScreen ? (
                  <LiveScreenSettings
                    background={{
                      enabled: pipEnabled,
                      available: pipAvailable,
                      onChange: togglePictureInPicture,
                    }}
                    video={{
                      supported: Boolean(caps?.videoSettings),
                      settings: videoSettings,
                      busy: settingBusy,
                      notice: settingNotice,
                      onChange: (settings) => {
                        void changeVideoSettings(settings);
                      },
                    }}
                    connected={Boolean(lease) && !connectionPending}
                    controlling={Boolean(lease?.controlling)}
                  />
                ) : (
                  <RemoteDesktopControls
                    page={controlPage}
                    onPage={setControlPage}
                    device={
                      liveScreen ? { buttons: [] } : undefined
                    }
                    security={
                      liveScreen
                        ? undefined
                        : {
                            ...security,
                            privacy: safety.privacy,
                            privacyActive: safety.privacyActive,
                            privacyAvailable: safety.privacyAvailable,
                            onPrivacy: (enabled) => {
                              if (!viewOnlyRef.current) changePrivacy(enabled);
                            },
                            hostMute: safety.hostMute,
                            hostMuteAvailable: safety.hostMuteAvailable,
                            onHostMute: safety.onHostMute,
                            safetyNotice: safety.safetyNotice,
                            disabled: viewOnlySelected,
                            notice: security.notice,
                            hostPlatform: caps?.platform,
                            lockOnExit,
                            lockOnExitAvailable:
                              lockOnExitLoaded && caps?.lockOnExit === true,
                            onLockOnExit: updateLockOnExit,
                            idleTimeoutMinutes,
                            idleTimeoutAvailable:
                              idleTimeoutLoaded && caps?.idleLock === true,
                            onIdleTimeout: updateIdleTimeout,
                            hostIdle: caps?.hostIdle === true,
                            exitProtection: caps?.exitProtection,
                          }
                    }
                    onOpenRemoteTerminal={
                      !handoff &&
                      !screenPlugin &&
                      !liveScreen &&
                      !isScopedPeer(deviceId) &&
                      onOpenRemoteTerminal
                        ? () => {
                            const open = navigation.current.onOpenRemoteTerminal;
                            if (
                              !open ||
                              leaving.current ||
                              !active.current ||
                              connecting.current ||
                              connectionPending ||
                              privacyStarting
                            )
                              return;
                            setOperations(false);
                            setKeyboard(false);
                            Keyboard.dismiss();
                            send({
                              type: "events",
                              events: [{ kind: "release" }],
                            });
                            if (
                              active.current.privacyActive ||
                              safety.privacyActive ||
                              (active.current.controlling &&
                                safety.privacy &&
                                safety.privacyAvailable) ||
                              privacyRequired.current ||
                              exitLock.current
                            ) {
                              void leave(open, { requireStopConfirmed: true });
                              return;
                            }
                            open();
                          }
                        : undefined
                    }
                    connected={Boolean(lease) && !connectionPending}
                    controlling={Boolean(lease?.controlling)}
                    viewOnly={viewOnlySelected}
                    controlDisabled={controlDisabled}
                    presentation={{
                      enabled: pipEnabled,
                      canPip: pipAvailable,
                      canAudio: Boolean(caps?.systemAudio),
                      onPip: togglePictureInPicture,
                    }}
                    video={{
                      supported: Boolean(caps?.videoSettings),
                      settings: videoSettings,
                      busy: settingBusy,
                      modesSupported: Boolean(caps?.displayModes),
                      connectionRoute,
                      directSupported: caps?.iceTransportPolicy === true,
                      turnAvailable,
                      onConnectionRoute: changeConnectionRoute,
                      displayGeometry: lease
                        ? `${lease.display.id}:${lease.display.width}:${lease.display.height}:${Boolean(fittedDisplay)}`
                        : undefined,
                      viewerDisplaySupported: caps?.viewerDisplay === true,
                      autoFitEnabled: Boolean(fittedDisplay),
                      onFitDisplay: toggleFitDisplay,
                      notice: audioUnavailable.current
                        ? t("remoteDesktop.audioUnavailable")
                        : settingNotice,
                      onChange: (settings) => {
                        void changeVideoSettings(settings);
                      },
                      readModes: readResolutionModes,
                      onResolution: changeResolution,
                    }}
                    inputMode={inputMode}
                    displays={windowView ? [] : (caps?.displays ?? [])}
                    displayId={recovery.current.displayId ?? lease?.display.id}
                    displaySize={windowView ? undefined : lease?.display}
                    onViewOnly={() => void toggleControl()}
                    onInputMode={(value) => {
                      setInputMode(value);
                      send({ type: "mode", mode: value });
                    }}
                    showMouseButtons={showMouseButtons}
                    onShowMouseButtons={setShowMouseButtons}
                    onDisplay={selectDisplay}
                    windowActions={
                      caps?.windowDisplay && canInput
                        ? {
                            follow: followWindow,
                            onFollow: (enabled) => {
                              setWindowTarget(null);
                              setFollowWindow(enabled);
                            },
                            onMove: moveWindowHere,
                          }
                        : undefined
                    }
                  />
                )}
              </RemoteDesktopPanel>
            </View>
          )}
        </View>
        {tableRegion && frameReady && focused && !keyboard && !operations ? (
          <View
            testID="remoteDesktop.foldControls"
            style={{
              position: "absolute",
              left: physicalDeck ? hardwareControls.x : foldControls.x,
              top: physicalDeck ? hardwareControls.y : foldControls.y,
              width: physicalDeck ? hardwareControls.width : foldControls.width,
              height: physicalDeck
                ? hardwareControls.height
                : foldControls.height,
              paddingBottom: physicalDeck
                ? 0
                : toolbarSize.height + (showMouseButtons ? 80 : 0),
            }}
          >
            {keyboardDeck ? (
              <FoldDesktopKeyboard
                {...keySurface}
                skin={foldSkin}
                onSkinChange={setFoldSkin}
                onInputMethod={openFoldInputMethod}
                onOperations={toggleOperations}
                clipboard={deckClipboard}
                safeInsets={foldDeckInsets}
                bottomReserve={showMouseButtons ? 80 : 0}
              />
            ) : retroDesktop ? (
              <FoldDesktopDeck
                keys={keySurface}
                skin={foldSkin}
                onChange={setFoldSkin}
                safeInsets={foldDeckInsets}
                bottomReserve={toolbarSize.height + (showMouseButtons ? 80 : 0)}
              />
            ) : (
              <>
                {foldSkinAvailable ? (
                  <FoldDesktopSkinSwitch
                    skin={foldSkin}
                    onChange={(value) => {
                      send({ type: "releaseInput" });
                      setFoldSkin(value);
                    }}
                  />
                ) : null}
                <FoldTouchpad send={send} enabled={canInput} />
              </>
            )}
            {showMouseButtons && canInput ? (
              <RemoteDesktopMouseControls
                send={send}
                bottom={keyboardDeck ? 0 : toolbarSize.height}
                right={0}
                compact
                labels={{
                  left: t("remoteDesktop.leftClick"),
                  right: t("remoteDesktop.rightClick"),
                  wheel: t("remoteDesktop.mouseWheel"),
                }}
              />
            ) : null}
          </View>
        ) : null}
        {!keyboard && !keyboardDeck && !screenPlugin && (
          <Animated.View
            key={landscape ? "landscape-toolbar" : "portrait-toolbar"}
            testID="remoteDesktop.toolbarPosition"
            pointerEvents={frameReady ? "box-none" : "none"}
            accessibilityElementsHidden={!frameReady}
            importantForAccessibility={
              frameReady ? "auto" : "no-hide-descendants"
            }
            onLayout={({ nativeEvent: { layout } }) => {
              setToolbarSize((previous) =>
                previous.width === layout.width &&
                previous.height === layout.height
                  ? previous
                  : { width: layout.width, height: layout.height },
              );
            }}
            style={[
              styles.floatingToolbar,
              mediaReveal,
              landscape ? styles.floatingRail : styles.floatingBottom,
              {
                paddingRight: landscape ? spacing.xs : edgePadding.paddingRight,
                paddingLeft: landscape ? 0 : edgePadding.paddingLeft,
                paddingBottom: keyboard || nativeKeyboard ? 0 : insets.bottom,
              },
              androidLandscapeInsets && {
                right: androidLandscapeInsets.right,
                bottom: androidLandscapeInsets.bottom,
                paddingBottom: 0,
              },
              Platform.OS === "ios" && {
                backgroundColor: "transparent",
                ...(landscape
                  ? {
                      top: insets.top,
                      bottom: insets.bottom,
                      left: toolbarOnLeft ? 0 : undefined,
                      right: toolbarOnLeft ? undefined : 0,
                      justifyContent: "center",
                      paddingLeft: toolbarOnLeft ? spacing.lg : 0,
                      paddingRight: toolbarOnLeft ? 0 : spacing.lg,
                      paddingBottom: 0,
                    }
                  : {
                      left: 0,
                      right: 0,
                      top: undefined,
                      bottom: 0,
                      alignItems: "center",
                      justifyContent: "center",
                      paddingLeft: 0,
                      paddingRight: 0,
                      paddingBottom: Math.max(spacing.sm, insets.bottom),
                    }),
              },
              tableRegion && {
                left: foldControls.x,
                right: undefined,
                width: foldControls.width,
                bottom: geometry.height - foldControls.y - foldControls.height,
                paddingBottom: spacing.sm,
              },
              systemSideRail && {
                left: toolbarOnLeft ? 0 : undefined,
                right: toolbarOnLeft ? undefined : 0,
                width: sideRailWidth,
                top: sideRailTop + navigationChrome.target + spacing.lg,
                bottom: insets.bottom,
                paddingLeft: 0,
                paddingRight: 0,
                paddingBottom: 0,
                alignItems: "center",
                justifyContent: "center",
              },
            ]}
          >
            <RemoteDesktopToolbar
              landscape={landscape || systemSideRail}
              windowOnly={windowView}
              device={
                liveScreen
                  ? {
                      buttons: toolbarDeviceButtons,
                      keyboard: liveScreen.keyboard,
                    }
                  : undefined
              }
              onWorkspaceLeft={
                caps?.workspaceNavigation
                  ? () => workspaceAction("workspaceLeft")
                  : undefined
              }
              onWorkspaceRight={
                caps?.workspaceNavigation
                  ? () => workspaceAction("workspaceRight")
                  : undefined
              }
              onOmarchyMenu={
                caps?.omarchyMenu
                  ? () => workspaceAction("omarchyMenu")
                  : undefined
              }
              canControl={canInput}
              keyboard={keyboard}
              operations={operations}
              onWindows={openWindows}
              onDesktop={showDesktop}
              onKeyboard={toggleKeyboard}
              onOperations={toggleOperations}
            />
          </Animated.View>
        )}
      </View>
      {(!screenPlugin ||
        !frameReady ||
        showConnectionStatus ||
        Boolean(error)) && (
        <View
          testID="remoteDesktop.backPosition"
          pointerEvents="auto"
          onLayout={({ nativeEvent: { layout } }) =>
            setBackControlHeight(layout.height)
          }
          style={[
            styles.back,
            {
              top: landscape
                ? insets.top + spacing.lg
                : sharedStatusRow
                  ? sharedBackTop
                  : edgePadding.paddingTop + spacing.xs,
              left: landscape
                ? (Platform.OS === "ios" &&
                  !geometry.reservedRegionsSupported &&
                  insets.top === 0
                    ? 0
                    : insets.left) +
                  spacing.lg +
                  (Platform.OS === "ios" ? spacing.xs : 0)
                : portraitBackLeft,
            },
            systemSideRail && {
              top: sideRailTop,
              left:
                windowSize.width -
                (sideRailWidth + navigationChrome.target) / 2,
              width: navigationChrome.target,
            },
          ]}
        >
          <RemoteDesktopBackButton
            label={t("remoteDesktop.back")}
            onPress={back}
          />
        </View>
      )}
      {keyboard && !panelKeys && compositionText.length > 0 && (
        <Animated.View
          testID="remoteDesktop.imePreedit"
          pointerEvents="none"
          style={[
            styles.imePreeditAnchor,
            landscapeKeyboardOverlay && keyboardMotion.panelStyle,
            {
              bottom:
                (foldLayout
                  ? geometry.height - foldControls.y - foldControls.height
                  : 0) +
                (keyboardPanelHeight || KEY_BAR_HEIGHT) +
                spacing.xs,
            },
            foldLayout && {
              left: foldControls.x,
              right: undefined,
              width: foldControls.width,
            },
          ]}
        >
          <View style={styles.imePreeditPill}>
            <Text
              testID="remoteDesktop.imePreeditText"
              numberOfLines={1}
              ellipsizeMode="head"
              style={styles.imePreeditText}
            >
              {compositionText}
            </Text>
          </View>
        </Animated.View>
      )}
      {keyboard && (
        <RemoteKeyboardPanel
          phoneKeyboard={nativeKeyboard && !panelKeys}
          surfaceHeight={surfaceHeight}
          deckGesture={keyboardMotion.gesture}
          onDismiss={dismissKeyboard}
          onLayout={({ nativeEvent: { layout } }) =>
            setKeyboardPanelHeight(layout.height)
          }
          style={[
            styles.keyboard,
            keyboardMotion.panelStyle,
            landscapeKeyboardOverlay && [
              styles.keyboardOverlay,
              { bottom: 0 },
            ],
            {
              paddingLeft: Math.max(spacing.xs, edgePadding.paddingLeft),
              paddingRight: Math.max(spacing.sm, edgePadding.paddingRight),
              paddingBottom: panelBottomPadding,
            },
            foldLayout && {
              position: "absolute",
              left: foldControls.x,
              width: foldControls.width,
              bottom: geometry.height - foldControls.y - foldControls.height,
              maxHeight: foldControls.height,
              paddingLeft: spacing.xs,
              paddingRight: spacing.sm,
              paddingBottom: 0,
            },
          ]}
        >
          <View
            testID="remoteDesktop.keyboardSurface"
            style={{ height: surfaceHeight }}
          >
            <RemoteKeySurface
              key={panelKeys ? "keys" : "bar"}
              {...keySurface}
              compact={keyboardCompact}
              mode={panelKeys ? "keyboard" : "bar"}
              strip={{
                height: KEY_BAR_HEIGHT,
                left: KEY_BAR_HEIGHT,
                right: KEY_BAR_HEIGHT * 2,
              }}
            />
            <View pointerEvents="box-none" style={styles.keyboardBar}>
              <Pressable
                testID="remoteDesktop.keyboardMode"
                accessibilityRole="button"
                accessibilityLabel={t(
                  fullKeys
                    ? "remoteDesktop.inputMethod"
                    : "remoteDesktop.computerKeyboard",
                )}
                onPress={() => selectKeyboardMode(!fullKeys)}
                style={({ pressed }) => [
                  styles.keyboardBarButton,
                  pressed && mobileInteractionStyles.pressed,
                ]}
              >
                {fullKeys ? (
                  <Languages
                    size={iconSize.action}
                    strokeWidth={iconStroke.regular}
                    color={colors.textSecondary}
                  />
                ) : (
                  <KeyboardIcon
                    size={iconSize.action}
                    strokeWidth={iconStroke.regular}
                    color={colors.textSecondary}
                  />
                )}
              </Pressable>
              <View style={styles.keyboardBarEnd}>
                {deckClipboard}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("remoteDesktop.close")}
                  onPress={dismissKeyboard}
                  style={({ pressed }) => [
                    styles.keyboardBarButton,
                    pressed && mobileInteractionStyles.pressed,
                  ]}
                >
                  <ChevronDown
                    size={iconSize.action}
                    strokeWidth={iconStroke.regular}
                    color={colors.textSecondary}
                  />
                </Pressable>
              </View>
            </View>
          </View>
        </RemoteKeyboardPanel>
      )}
      {screenPlugin && (
        <LiveScreenControls
          platform={liveScreen?.platform}
          name={liveScreen?.name ?? deviceName}
          status={{
            text: showConnectionStatus
              ? connectionLabel
              : status === "live" && liveLatencyMs !== null
                ? `${t(`remoteDesktop.${status}`)} · ${liveLatencyMs} ms`
                : t(`remoteDesktop.${status}`),
            accessibilityLabel:
              !showConnectionStatus && status === "live" && liveLatencyMs !== null
                ? `${t("remoteDesktop.live")} · ${t(
                    getNetworkStats()?.transport === "screenshots"
                      ? "remoteDesktop.frameFetchTime"
                      : "remoteDesktop.networkRoundTrip",
                    { ms: liveLatencyMs },
                  )}`
                : undefined,
            tone:
              status === "live"
                ? "live"
                : status === "disconnected"
                  ? "failed"
                  : "connecting",
          }}
          actions={liveScreenActions}
          volume={
            volumeDown && volumeUp
              ? { down: volumeDown, up: volumeUp }
              : undefined
          }
          posture={postureActions.length ? postureActions : undefined}
          orientation={
            rotateLeft && rotateRight
              ? {
                  following,
                  onFollow: turnable ? () => setTurn(null) : undefined,
                  rotate: { left: rotateLeft, right: rotateRight },
                }
              : undefined
          }
          picture={{
            value: picture,
            editing: zoomEditing,
            onChange: changePicture,
            onDone: () => setZoomEditing(false),
          }}
          inputDisabled={!canInput}
          onSettings={() => {
            Keyboard.dismiss();
            setKeyboard(false);
            setZoomEditing(false);
            send({ type: "events", events: [{ kind: "release" }] });
            setControlPage("controls");
            setOperations(true);
          }}
          onBack={() => void back()}
          insets={{
            top: insets.top,
            bottom: insets.bottom + (keyboard ? keyboardPanelHeight : 0),
            left: insets.left,
            right: insets.right,
          }}
          hidden={operations}
          focused={focused}
          labels={{
            menu: t("remoteDesktop.deviceMenu"),
            orientation: t("remoteDesktop.orientation"),
            follow: t("remoteDesktop.orientationFollow"),
            posture: t("remoteDesktop.posture"),
            picture: t("remoteDesktop.picture"),
            pictures: {
              fit: t("remoteDesktop.pictureFit"),
              fill: t("remoteDesktop.pictureFill"),
              zoom: t("remoteDesktop.pictureZoom"),
            },
            zoomHint: t("remoteDesktop.zoomHint"),
            zoomDone: t("remoteDesktop.zoomDone"),
            volume: t("remoteDesktop.volume"),
            settings: t("remoteDesktop.settings"),
            back: t("remoteDesktop.back"),
          }}
        />
      )}
    </RemoteKeyboardLayout>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.surface },
    caption: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    back: {
      position: "absolute",
    },
    connectionStatus: {
      position: "absolute",
      left: spacing.md,
      right: spacing.md,
      gap: spacing.sm,
    },
    initialConnection: {
      top: 0,
      bottom: 0,
      justifyContent: "center",
      alignItems: "center",
    },
    waitingComputer: {
      alignItems: "center",
      gap: spacing.md,
      paddingHorizontal: spacing.lg,
    },
    waitingComputerName: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.semibold,
      textAlign: "center",
    },
    initialConnectionBadge: {
      backgroundColor: "transparent",
      paddingHorizontal: 0,
      paddingVertical: spacing.xs,
    },
    waitingLabel: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      textAlign: "center",
    },
    connectionBadge: {
      alignSelf: "center",
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      borderRadius: radius.pill,
      backgroundColor: colors.surfaceElevated,
    },
    connectionLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    viewOnly: {
      position: "absolute",
      alignSelf: "center",
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      backgroundColor: colors.surfaceElevated,
      padding: spacing.xs,
      borderRadius: radius.control,
    },
    body: { flex: 1 },
    floatingToolbar: {
      position: "absolute",
      backgroundColor: colors.surfaceTranslucent,
    },
    floatingBottom: { left: 0, right: 0, bottom: 0 },
    floatingRail: { right: 0, top: 0, bottom: 0 },
    landscape: { flexDirection: "row" },
    canvas: { flex: 1, overflow: "hidden" },
    webview: { flex: 1, backgroundColor: colors.surface },
    button: {
      minHeight: 44,
      minWidth: 44,
      flexShrink: 1,
      borderRadius: radius.pill,
      backgroundColor: colors.surfaceElevated,
      paddingHorizontal: spacing.sm,
      justifyContent: "center",
      alignItems: "center",
    },
    selected: {
      backgroundColor: colors.surfaceChip,
      borderWidth: 1,
      borderColor: colors.textPrimary,
    },
    disabled: { opacity: 0.4 },
    buttonText: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    keyboardOverlay: { position: "absolute", left: 0, right: 0 },
    keyboard: {
      backgroundColor: colors.surfaceTranslucent,
      paddingHorizontal: spacing.sm,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    keyboardBar: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      height: KEY_BAR_HEIGHT,
      flexDirection: "row",
      justifyContent: "space-between",
    },
    keyboardBarEnd: { flexDirection: "row" },
    keyboardBarButton: {
      width: KEY_BAR_HEIGHT,
      height: KEY_BAR_HEIGHT,
      alignItems: "center",
      justifyContent: "center",
    },
    imePreeditAnchor: {
      position: "absolute",
      left: spacing.md,
      right: spacing.md,
      alignItems: "center",
      zIndex: 4,
    },
    imePreeditPill: {
      maxWidth: "90%",
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
      borderRadius: radius.pill,
      backgroundColor: colors.surfaceElevated,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    imePreeditText: {
      color: colors.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
    },
  });

function liveScreenShape(
  value: unknown,
): { width: number; height: number } | null {
  if (!value || typeof value !== "object") return null;
  const { width, height } = value as { width?: unknown; height?: unknown };
  return Number.isInteger(width) &&
    Number.isInteger(height) &&
    (width as number) > 0 &&
    (height as number) > 0 &&
    (width as number) <= 16384 &&
    (height as number) <= 16384
    ? { width: width as number, height: height as number }
    : null;
}
