import { GeometryContext } from "@/platform/AdaptiveWindowContext";
import type { WindowGeometry } from "@/platform/windowGeometry";
// @vitest-environment jsdom
import { setStructuredDiagnosticSink } from "@/debug/structuredDiagnosticEvents";
import type { StructuredDiagnosticEventInput } from "@cindy/maker-shared/diagnostic-events";
import {
  act,
  createElement,
  forwardRef,
  Profiler,
  useImperativeHandle,
  useState,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import RemoteDesktopScreen, {
  RemoteDesktopSession,
} from "../RemoteDesktopScreen";
import { RemoteDesktopDisplaySettings } from "../RemoteDesktopDisplaySettings";
import { retroDesktopViewport } from "../FoldDesktopSkin";
import { RemoteDesktopControls } from "../RemoteDesktopControls";
import { AppState } from "react-native";
import {
  getEffectiveAppState,
  noteUserForegroundInteraction,
  reconcileForegroundStateFromNative,
  resetAppForegroundStateForTests,
} from "@/platform/appForegroundState";
import { goBackGuarded } from "@/utils/backGuard";
import { resolveMobileInvokeTimeoutMs } from "@/device-link/invokeTimeouts";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { withTiming } from "react-native-reanimated";
import { darkColors, lightColors, motionDuration } from "@/theme/tokens";
import { sharedTaskHostPeer } from "@cindy/device-link";

const storage = vi.hoisted(() => {
  const items = new Map<string, string>();
  return {
    items,
    getItem: async (key: string) => items.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      items.set(key, value);
    },
    removeItem: async (key: string) => {
      items.delete(key);
    },
    getAllKeys: async () => [...items.keys()],
    multiRemove: async (keys: readonly string[]) => {
      keys.forEach((key) => items.delete(key));
    },
    clear: async () => items.clear(),
  };
});
vi.mock("@/session/useLiquidGlassAvailable", () => ({
  useLiquidGlassAvailable: () => false,
}));
vi.mock("@/session/BlurBackdrop", () => ({ BlurBackdrop: () => null }));
vi.mock("expo-glass-effect", async () => ({
  GlassView: (await import("react-native")).View,
  GlassContainer: (await import("react-native")).View,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: storage,
}));
vi.mock("expo-blur", async () => ({
  BlurView: (await import("react-native")).View,
}));

const motionPreference = vi.hoisted(() => ({ value: false as boolean | null }));
vi.mock("@/hooks/useReduceMotion", () => ({
  useReduceMotionEnabled: () => motionPreference.value,
}));

vi.mock("react-native-reanimated", async () => {
  const { View, ScrollView } = await import("react-native");
  const { useRef } = await import("react");
  return {
    default: { View, ScrollView },
    useAnimatedStyle: (fn: () => unknown) => fn(),
    useAnimatedScrollHandler: (fn: unknown) => fn,
    useSharedValue: (value: number) => useRef({ value }).current,
    runOnJS: (fn: () => void) => fn,
    Easing: { bezier: (...points: number[]) => points },
    withTiming: vi.fn((value: number, _: unknown, done?: (finished: boolean) => void) => {
      done?.(true);
      return value;
    }),
  };
});

const deckPan = vi.hoisted(() => ({
  enabled: vi.fn().mockReturnThis(), activeOffsetY: vi.fn().mockReturnThis(),
  maxPointers: vi.fn().mockReturnThis(), failOffsetX: vi.fn().mockReturnThis(),
  onUpdate: vi.fn().mockReturnThis(), onEnd: vi.fn().mockReturnThis(),
  onFinalize: vi.fn().mockReturnThis(),
}));
vi.mock("@/platform/gestureHandler", () => ({
  GestureDetector: ({ children }: any) => children,
  Gesture: { Pan: () => deckPan },
}));
const liveKeyboard = vi.hoisted(() => ({ value: 0 }));
vi.mock("@/session/useComposerDockKeyboardHeight", () => ({
  useComposerDockKeyboardHeight: () => liveKeyboard,
}));

vi.mock("../useAutoUnlockSettings", () => ({
  useAutoUnlockSettings: (
    _target: string,
    _active: boolean,
    getHost: () => string | undefined,
  ) => {
    fixture.getHost = getHost;
    return {
      autoUnlock: fixture.securityAutoUnlock,
      biometricVerification: true,
      available: true,
      busy: fixture.securityBusy,
      isAuthenticating: () => fixture.securityBusy,
      notice: fixture.securityNotice,
      clearNotice: fixture.clearSecurityNotice,
      onAutoUnlock: vi.fn(),
      onBiometricVerification: vi.fn(),
      maybeUnlock: fixture.maybeUnlock,
      resetConnectionAttempt: fixture.resetUnlockAttempt,
    };
  },
}));
vi.mock("../useLockOnExitPreference", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../useLockOnExitPreference")>();
  return {
    useIdleTimeoutPreference: actual.useIdleTimeoutPreference,
    useRemoteDesktopPreference: actual.useRemoteDesktopPreference,
    useLockOnExitPreference: (deviceId: string) =>
      fixture.lockPreferenceFromStorage
        ? actual.useLockOnExitPreference(deviceId)
        : [
            fixture.lockOnExit,
            (value: boolean) => {
              fixture.lockOnExit = value;
            },
            true,
          ],
  };
});
vi.mock("../usePictureInPicturePreference", () => ({
  usePictureInPicturePreference: (scope = "desktop") => {
    fixture.pipScope = scope;
    const [enabled, setEnabled] = useState(fixture.pipEnabled);
    return [
      enabled,
      (value: boolean) => {
        fixture.pipEnabled = value;
        setEnabled(value);
      },
    ];
  },
}));

const fixture = vi.hoisted(() => ({
  nativeMedia: false,
  iosVersion: 26,
  pipEnabled: false,
  pipScope: "desktop" as string,
  nativeReceive: vi.fn(async (_message: object) => {}),
  nativeInput: vi.fn(async (_message: object) => true),
  nativeRequest: vi.fn(async (_message: object) => true),
  nativeMessage: null as
    null | ((event: { nativeEvent: { data: string } }) => void),
  nativeMenus: false,
  safe: { top: 59, bottom: 34, left: 0, right: 0 },
  securityAutoUnlock: false,
  securityBusy: false,
  securityNotice: null as string | null,
  clearSecurityNotice: vi.fn(),
  themeMode: "light",
  lockOnExit: false,
  lockPreferenceFromStorage: false,
  lockSupported: true,
  idleSupported: false,
  hostIdle: false,
  exitProtection: undefined as undefined | "privacy-screen" | "lock",
  alert: vi.fn(),
  resetUnlockAttempt: vi.fn(),
  maybeUnlock: vi.fn(async (_beforeAuthentication?: () => Promise<void>) => {}),
  hostPlatform: "darwin" as string | undefined,
  deviceId: "computer",
  routerPush: vi.fn(),
  liveScreen: undefined as string | undefined,
  getHost: (() => undefined) as () => string | undefined,
  platform: "ios",
  backPress: null as null | (() => boolean),
  keyboardListeners: {} as Record<string, (event: unknown) => void>,
  views: {} as Record<string, any>,
  viewStyles: new WeakMap<HTMLElement, unknown>(),
  invoke: vi.fn(),
  finishBackgroundTransition: vi.fn(),
  beginBackgroundTransition: vi.fn(),
  apiFetch: vi.fn(),
  openLink: vi.fn(),
  foregroundSnapshot: vi.fn(),
  post: vi.fn(),
  reload: vi.fn(),
  message: null as null | ((e: unknown) => void),
  size: { width: 390, height: 844 },
  displaySize: null as { width: number; height: number } | null,
  canControl: true,
  systemAudio: false,
  playback: vi.fn(async (_enabled: boolean) => {}),
  keyFeedback: vi.fn(async () => {}),
  keyFeedbackForSkin: vi.fn(async (_skin: string, _code: string) => {}),
  trickleIce: false,
  iceRegion: false,
  iceTransportPolicy: false,
  linkReading: null as null | { path: "direct" | "relay" | "deviceLink"; transport?: string; rttMs: number | null },
  focused: true,
  status: "online",
  appState: null as null | ((state: string) => void),
  crashed: null as null | (() => void),
  webViewProps: null as null | Record<string, unknown>,
  retryPermissions: null as null | (() => void),
}));
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const view = (tag: string) => (p: any) => {
    if (p.testID) fixture.views[p.testID] = p;
    return createElement(
      tag,
      {
        ref: (node: HTMLElement | null) => {
          if (node && p.style) fixture.viewStyles.set(node, p.style);
        },
        onClick: p.onPress,
        disabled: p.disabled,
        "aria-label": p.accessibilityLabel,
        "aria-selected": p.accessibilityState?.selected,
        "data-testid": p.testID,
      },
      p.children,
    );
  };
  return {
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => false,
      addEventListener: () => ({ remove() {} }),
    },
    Alert: { alert: fixture.alert },
    View: view("div"),
    Image: view("div"),
    PixelRatio: { get: () => 3, roundToNearestPixel: (value: number) => Math.round(value * 3) / 3 },
    Modal: (p: any) =>
      p.visible ? createElement("div", {}, p.children) : null,
    Pressable: view("button"),
    ScrollView: view("div"),
    KeyboardAvoidingView: view("div"),
    StatusBar: () => null,
    ActivityIndicator: () => null,
    StyleSheet: {
      create: (s: unknown) => s,
      absoluteFill: {},
      hairlineWidth: 1,
    },
    AppState: {
      currentState: "active",
      addEventListener: (_event: string, listener: (state: string) => void) => {
        fixture.appState = listener;
        return { remove() {} };
      },
    },
    BackHandler: {
      addEventListener: (_event: string, listener: () => boolean) => {
        fixture.backPress = listener;
        return {
          remove: () => {
            if (fixture.backPress === listener) fixture.backPress = null;
          },
        };
      },
    },
    Keyboard: {
      dismiss() {},
      addListener: (name: string, listener: (event: unknown) => void) => {
        fixture.keyboardListeners[name] = listener;
        return { remove() {} };
      },
    },
    Dimensions: {
      addEventListener: () => ({ remove() {} }),
      get: (kind: string) =>
        kind === "screen"
          ? (fixture.displaySize ?? fixture.size)
          : fixture.size,
    },
    useWindowDimensions: () => fixture.size,
    Animated: {
      View: view("div"),
      Value: class {
        setValue() {}
      },
      ValueXY: class {
        setValue() {}
        getTranslateTransform() {
          return [];
        }
      },
      spring: () => ({ start() {} }),
    },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    Platform: {
      get Version() {
        return fixture.iosVersion;
      },
      isPad: false,
      get OS() {
        return fixture.platform;
      },
    },
  };
});
vi.mock("@/components/AppText", () => ({
  Text: (p: any) =>
    createElement("span", { "aria-label": p.accessibilityLabel }, p.children),
  TextInput: () => createElement("input"),
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useIsFocused: () => fixture.focused,
  useRouter: () => ({ push: fixture.routerPush }),
  useLocalSearchParams: () => ({
    deviceId: fixture.deviceId,
    deviceName: "My Mac",
    liveScreen: fixture.liveScreen,
  }),
}));
vi.mock("@/utils/backGuard", () => ({ goBackGuarded: vi.fn() }));
vi.mock("react-native-safe-area-context", async () => {
  const { createContext } = await import("react");
  return {
    SafeAreaInsetsContext: createContext(fixture.safe),
    useSafeAreaInsets: () => fixture.safe,
  };
});
vi.mock("react-i18next", () => {
  const t = (key: string, options?: { value?: string }) =>
    key === "remoteDesktop.packetLoss" ? `${key} ${options?.value}` : key;
  return { useTranslation: () => ({ t, i18n: { resolvedLanguage: "en" } }) };
});
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "CindyBackgroundWork"
      ? { getForegroundState: fixture.foregroundSnapshot }
      : null,
}));
vi.mock("../../../modules/cindy-remote-presentation/src", () => ({
  remotePresentation: {
    playback: fixture.playback,
    keyFeedback: fixture.keyFeedback,
    keyFeedbackForSkin: fixture.keyFeedbackForSkin,
    rotate: vi.fn(async () => {}),
  },
}));
vi.mock("expo-clipboard", () => ({
  getStringAsync: vi.fn(),
  setStringAsync: vi.fn(),
}));
vi.mock("@expo/ui/community/segmented-control", () => ({
  default: (props: any) =>
    createElement(
      "div",
      {},
      props.values.map((value: string, index: number) =>
        createElement(
          "button",
          {
            key: value,
            "aria-label": value,
            "aria-selected": props.selectedIndex === index,
            disabled: props.enabled === false,
            onClick: () =>
              props.onChange({ nativeEvent: { selectedSegmentIndex: index } }),
          },
          value,
        ),
      ),
    ),
}));
vi.mock("@/platform/chrome/NativePullDownMenu", () => ({
  usesNativePullDownMenu: () => fixture.nativeMenus,
  NativePullDownMenu: (p: any) =>
    createElement(
      "div",
      {},
      p.children,
      fixture.nativeMenus &&
        p.actions.map((action: any) =>
          createElement(
            "button",
            {
              key: action.id,
              "data-testid": `native-menu.${action.id}`,
              "data-subtitle": action.subtitle,
              disabled: action.disabled,
              onClick: () => p.onAction(action.id),
            },
            action.title,
          ),
        ),
    ),
}));
vi.mock("lucide-react-native", () => ({
  CircleAlert: () => null,
  Smartphone: () => null,
  Tablet: () => null,
  ArrowBigUp: () => null,
  ArrowBigUpDash: () => null,
  ArrowRightToLine: () => null,
  ChevronUp: () => null,
  Command: () => null,
  CornerDownLeft: () => null,
  Delete: () => null,
  Ellipsis: () => null,
  Languages: () => null,
  LayoutGrid: () => null,
  Redo2: () => null,
  Search: () => null,
  Undo2: () => null,
  Option: () => null,
  createLucideIcon: () => () => null,
  Clipboard: () => null,
  ArrowLeft: () => null,
  ArrowRight: () => null,
  Menu: () => null,
  RotateCw: () => null,
  Volume2: () => null,
  VolumeX: () => null,
  PictureInPicture2: () => null,
  Check: () => null,
  ClipboardList: () => null,
  ClipboardPaste: () => null,
  ChevronDown: () => null,
  RotateCcw: () => null,
  ChevronRight: () => null,
  Eye: () => null,
  LogOut: () => null,
  Fullscreen: () => null,
  MousePointer2: () => null,
  Move: () => null,
  ChevronLeft: () => null,
  PanelsTopLeft: () => null,
  Monitor: () => null,
  Shield: () => null,
  Terminal: () => null,
  LockKeyhole: () => null,
  ScanFace: () => null,
  Keyboard: () => null,
  Globe: () => null,
  SlidersHorizontal: () => null,
  X: () => null,
  Camera: () => null,
  Copy: () => null,
  House: () => null,
  Lock: () => null,
  Mic: () => null,
  Play: () => null,
  Power: () => null,
  Vibrate: () => null,
  Volume1: () => null,
}));
vi.mock("@/platform/chrome/NativeSwitch", () => ({
  NativeSwitch: (p: any) =>
    createElement("button", {
      "aria-label": p.accessibilityLabel,
      "aria-checked": p.value,
      "data-testid": p.testID,
      disabled: p.disabled,
      onClick: () => p.onValueChange(!p.value),
    }),
}));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    monoFont: "Menlo",
    ThemeOverrideProvider: ({ children }: any) => children,
    useTheme: () => ({
      colors:
        fixture.themeMode === "dark" ? tokens.darkColors : tokens.lightColors,
      mode: fixture.themeMode,
    }),
    useThemedStyles: (make: any) =>
      make(
        fixture.themeMode === "dark" ? tokens.darkColors : tokens.lightColors,
      ),
  };
});
vi.mock("../retroMacArtwork", () => {
  const deck = { deck: 1, control: 2 };
  return {
    retroMacArtwork: {
      display: 1,
      compact: 2,
      edge: 3,
      keycap: 4,
      iceKeycap: 11,
      darkKeycap: 5,
      trackpoint: 6,
      displays: { macii: 7, powerbook: 8, thinkpad: 9, iceblue: 10 },
      decks: { classic: deck, macii: deck, powerbook: deck, thinkpad: deck, iceblue: deck },
    },
  };
});
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({
    status: fixture.status,
    invoke: fixture.invoke,
    beginBackgroundTransition: fixture.beginBackgroundTransition,
    openLink: fixture.openLink,
    getDeviceConnections: (ids: string[]) =>
      new Map(fixture.linkReading ? ids.map((id) => [id, fixture.linkReading]) : []),
  }),
}));
vi.mock("@/auth/AuthContext", () => ({
  useAuth: () => ({ apiFetch: fixture.apiFetch }),
}));
vi.mock("@/config/env", () => ({
  DEVICE_LINK_API_BASE_URL: "https://relay.example.test",
}));
vi.mock("../PermissionGuide", () => ({
  PermissionGuide: (p: any) => {
    fixture.retryPermissions = p.reconnect;
    return createElement("span", {}, "permission guide");
  },
}));
vi.mock("react-native-webview", () => ({
  WebView: forwardRef((p: any, ref) => {
    fixture.webViewProps = p;
    fixture.message = p.onMessage;
    fixture.crashed = p.onContentProcessDidTerminate;
    useImperativeHandle(ref, () => ({
      postMessage: fixture.post,
      requestFocus() {},
      reload: fixture.reload,
    }));
    return createElement("div", { "data-testid": p.testID });
  }),
}));
vi.mock("../NativeRemoteDesktopView", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../NativeRemoteDesktopView")>();
  const Native = forwardRef((props: any, ref) => {
    fixture.nativeMessage = props.onMessage;
    useImperativeHandle(ref, () => ({
      receive: fixture.nativeReceive,
      sendInput: fixture.nativeInput,
      sendRequest: fixture.nativeRequest,
    }));
    return createElement("div", {
      "data-native-inline": String(props.inlineVisible),
    });
  });
  return {
    ...actual,
    get NativeRemoteDesktopView() {
      return fixture.nativeMedia ? Native : null;
    },
  };
});

let root: Root;
let host: HTMLDivElement;
let mounted: boolean;
const display = { id: "display", width: 1920, height: 1080 };
const requests = () => fixture.invoke.mock.calls.map((call) => call[2][0]);
const viewerMessage = (value: object) => act(async () => {
  fixture.message!({ nativeEvent: { data: JSON.stringify({ epoch: "lease", ...value }) } });
});
const sent = () => fixture.post.mock.calls.map(([data]) => JSON.parse(data));
const visibleInputHint = () =>
  host.querySelector('[data-testid="remoteDesktop.inputHintSlot"]')
    ?.lastElementChild?.textContent;
const button = (key: string) =>
  host.querySelector<HTMLButtonElement>(`[aria-label="remoteDesktop.${key}"]`)!;
beforeEach(async () => {
  motionPreference.value = false;
  liveKeyboard.value = 0;
  storage.items.clear();
  storage.items.set("cindy.mobile.remote-desktop.privacy-screen.v1.computer", "false");
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  fixture.beginBackgroundTransition.mockImplementation(
    () => fixture.finishBackgroundTransition,
  );
  fixture.foregroundSnapshot.mockReset().mockResolvedValue(null);
  fixture.nativeMedia = false;
  fixture.iosVersion = 26;
  fixture.pipEnabled = false;
  fixture.nativeReceive.mockReset().mockResolvedValue(undefined);
  fixture.nativeInput.mockReset().mockResolvedValue(true);
  fixture.nativeRequest.mockReset().mockResolvedValue(true);
  fixture.platform = "ios";
  fixture.safe = { top: 59, bottom: 34, left: 0, right: 0 };
  fixture.hostPlatform = "darwin";
  fixture.deviceId = "computer";
  fixture.liveScreen = undefined;
  fixture.securityAutoUnlock = false;
  fixture.securityBusy = false;
  fixture.securityNotice = null;
  fixture.clearSecurityNotice.mockReset();
  fixture.maybeUnlock.mockReset().mockResolvedValue(undefined);
  fixture.themeMode = "light";
  fixture.lockOnExit = false;
  fixture.lockPreferenceFromStorage = false;
  fixture.lockSupported = true;
  fixture.idleSupported = false;
  fixture.hostIdle = false;
  fixture.exitProtection = undefined;
  fixture.views = {};
  fixture.backPress = null;
  fixture.keyboardListeners = {};
  fixture.webViewProps = null;
  vi.useFakeTimers();
  fixture.focused = true;
  fixture.status = "online";
  AppState.currentState = "active";
  fixture.canControl = true;
  fixture.trickleIce = false;
  fixture.iceRegion = false;
  fixture.iceTransportPolicy = false;
  fixture.linkReading = null;
  fixture.size = { width: 390, height: 844 };
  fixture.displaySize = null;
  fixture.openLink.mockResolvedValue({});
  fixture.apiFetch
    .mockReset()
    .mockResolvedValue({ iceServers: [], expiresAt: null });
  fixture.systemAudio = false;
  fixture.playback.mockReset().mockResolvedValue(undefined);
  fixture.invoke.mockImplementation(async (_device, _channel, [request]) => {
    switch (request.op) {
      case "capabilities":
        return {
          version: 1,
          lockOnExit: fixture.lockSupported,
          idleLock: fixture.idleSupported,
          ...(fixture.hostIdle ? { hostIdle: true } : {}),
          ...(fixture.exitProtection ? { exitProtection: fixture.exitProtection } : {}),
          trickleIce: fixture.trickleIce,
          iceRegion: fixture.iceRegion,
          iceTransportPolicy: fixture.iceTransportPolicy,
          automaticReconnect: true,
          connectionTakeover: true,
          backgroundViewing: true,
          enabled: true,
          canControl: fixture.canControl,
          systemAudio: fixture.systemAudio,
          videoSettings: fixture.systemAudio,
          platform: fixture.hostPlatform,
          displays: [display],
        };
      case "start":
        return {
          lease: "lease",
          controlling: false,
          display: { ...display, id: request.displayId },
        };
      case "control":
        return { controlling: request.enabled };
      default:
        return {};
    }
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  mounted = true;
  await act(async () => root.render(<RemoteDesktopScreen />));
});
afterEach(() => {
  if (mounted) act(() => root.unmount());
  resetAppForegroundStateForTests();
  host.remove();
  vi.useRealTimers();
});
const connect = async () => {
  await act(async () => {
    fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
  });
  act(() => {
    fixture.message!({
      nativeEvent: { data: '{"type":"framePresented","epoch":"lease"}' },
    });
  });
};

describe("Windows privacy before desktop delivery", () => {
  const key = "cindy.mobile.remote-desktop.privacy-screen.v1.computer";
  async function prepare(native: boolean, supported = true, confirm: () => Promise<unknown> = async () => true) {
    act(() => root.render(null));
    storage.items.delete(key);
    fixture.hostPlatform = "win32";
    fixture.platform = native ? "ios" : "android";
    fixture.nativeMedia = native;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const value = await original(...args);
      const request = args[2][0];
      if (request.op === "capabilities")
        return { ...value, autoControl: true, privacyScreen: true, privacyScreenOnStart: supported };
      if (request.op === "start" && request.privacyScreenOnStart)
        return { ...value, controlling: true, privacyActive: await confirm() };
      return value;
    });
    act(() => root.render(<RemoteDesktopScreen />));
    await viewerMessage({ type: "ready" });
  }

  function expectNoDelivery() {
    expect(sent().filter(({ type }) => ["init", "control", "frame", "answer"].includes(type))).toEqual([]);
    expect(fixture.nativeReceive).not.toHaveBeenCalledWith(expect.objectContaining({ type: "init" }));
    expect(fixture.nativeInput).not.toHaveBeenCalled();
    expect(fixture.maybeUnlock).not.toHaveBeenCalled();
    expect(requests().filter(({ op }) => ["frame", "input", "offer", "control"].includes(op))).toEqual([]);
  }

  it.each([false, true])("waits for the current protected lease before init (native=%s)", async (native) => {
    let accept!: (value: boolean) => void;
    await prepare(native, true, () => new Promise<boolean>((resolve) => { accept = resolve; }));
    expect(host.textContent).toContain("remoteDesktop.privacyStarting");
    expect(requests()).toContainEqual(expect.objectContaining({ op: "start", control: true, privacyScreenOnStart: true }));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expectNoDelivery();
    await act(async () => accept(true));
    expect(sent()).toContainEqual(expect.objectContaining({ type: "init" }));
    if (native) expect(fixture.nativeReceive).toHaveBeenCalledWith(expect.objectContaining({ type: "init" }));
    await viewerMessage({ type: "framePresented" });
    expect(requests().some(({ op }) => op === "privacyScreen")).toBe(false);
  });

  it.each([false, true])("tags protected screenshot frames with their source lease (native=%s)", async (native) => {
    await prepare(native);
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "frame" ? Promise.resolve({ jpeg: "QUJD" }) : original(...args),
    );
    await act(async () => vi.advanceTimersByTimeAsync(350));
    expect(sent().filter(({ type }) => type === "frame")).toEqual([
      { type: "frame", epoch: "lease", jpeg: "QUJD" },
    ]);
  });

  it("fails closed on an older host until privacy is explicitly deselected and connect is pressed", async () => {
    await prepare(false, false);
    expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
    expectNoDelivery();
    await act(async () => button("privacyDisable").click());
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests().some(({ op }) => op === "start")).toBe(false);
    expect(storage.items.get(key)).toBe("false");
    await act(async () => button("connect").click());
    const starts = requests().filter(({ op }) => op === "start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).not.toHaveProperty("privacyScreenOnStart");
    expect(sent()).toContainEqual(expect.objectContaining({ type: "init" }));
  });

  describe("iOS reconnecting without the Windows lock-screen service", () => {
    async function mountWindowsSession(lockState: "locked" | "unavailable") {
      act(() => root.render(null));
      storage.items.delete(key);
      fixture.hostPlatform = "win32";
      fixture.nativeMedia = true;
      const { createWindowsViewerHost } = await vi.importActual<{
        createWindowsViewerHost(lockState: "locked" | "unavailable"): {
          controller: { request(peer: string, message: unknown): Promise<unknown>; stopByUser(): void };
          readDesktopLockState(): Promise<string>;
          lockProbe: ReturnType<typeof vi.fn>;
          spawn: ReturnType<typeof vi.fn>;
        };
      }>("../../../../desktop/src/main/remote-desktop/__tests__/windowsViewerHost");
      const windows = createWindowsViewerHost(lockState);
      fixture.invoke.mockImplementation((_device, _channel, [request]) => windows.controller.request("phone", request));
      act(() => root.render(
        <RemoteDesktopSession deviceId="computer" deviceName="Windows" focused onBack={vi.fn()} />,
      ));
      await viewerMessage({ type: "ready" });
      expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
      expectNoDelivery();
      await act(async () => button("privacyDisable").click());
      expect(requests().some(({ op }) => op === "start")).toBe(false);
      return windows;
    }
    afterEach(() => { vi.unstubAllGlobals(); });

    it("keeps both unlocked sessions read-only when input probes fail after disabling privacy", async () => {
      const { controller, readDesktopLockState, lockProbe, spawn } = await mountWindowsSession("unavailable");
      for (const attempt of [1, 2]) {
        const requestCount = requests().length;
        fixture.post.mockClear();
        lockProbe.mockResolvedValueOnce({ stdout: "unlocked" });
        await expect(readDesktopLockState()).resolves.toBe("unlocked");
        await act(async () => button("connect").click());
        await act(async () => vi.advanceTimersByTimeAsync(350));
        lockProbe.mockResolvedValueOnce({ stdout: "unlocked" });
        await expect(readDesktopLockState()).resolves.toBe("unlocked");
        const frame = sent().find(({ type }) => type === "frame");
        expect.soft(frame, `connection ${attempt}`).toMatchObject({ jpeg: "QUJD" });
        expect.soft(host.textContent, `connection ${attempt}`).not.toContain("remoteDesktop.lockScreenServiceRequired");
        expect(host.textContent).not.toContain("remoteDesktop.permissionHint");
        expect(host.textContent).not.toContain("remoteDesktop.permissionsTitle");
        expect.soft(requests().slice(requestCount).map(({ op }) => op), `connection ${attempt}`).not.toContain("stop");
        expect(spawn).not.toHaveBeenCalled();
        if (!frame) continue;
        await viewerMessage({ type: "framePresented", epoch: frame.epoch });
        act(() => button("operations").click());
        expect(visibleInputHint()).toBe("remoteDesktop.controlUnavailableHint");
        await expect(controller.request("phone", {
          op: "input", lease: frame.epoch, sequence: 1, events: [{ kind: "move", x: 0.5, y: 0.5 }],
        })).rejects.toThrow();
        act(() => button("operations").click());
        controller.stopByUser();
        await act(async () => vi.advanceTimersByTimeAsync(350));
      }
      const starts = requests().filter(({ op }) => op === "start");
      expect(starts).toHaveLength(2);
      expect(starts.some(({ privacyScreenOnStart }) => privacyScreenOnStart === true)).toBe(false);
    });

    it("still stops without delivering frames or input for a confirmed locked desktop", async () => {
      const { spawn } = await mountWindowsSession("locked");
      await act(async () => button("connect").click());
      await act(async () => vi.advanceTimersByTimeAsync(350));
      expect(host.textContent).toContain("remoteDesktop.lockScreenServiceRequired");
      expect(requests()).toContainEqual(expect.objectContaining({ op: "stop" }));
      expect(sent().some(({ type }) => type === "frame")).toBe(false);
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it("stops an unconfirmed start and does not reconnect without a user action", async () => {
    await prepare(true, true, async () => "true");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expectNoDelivery();
    expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
    expect(host.textContent).toContain("remoteDesktop.privacyConnectWithoutHint");
    expect(host.textContent).not.toContain("remoteDesktop.privacyStartUnsupportedHint");
    expect(requests().filter(({ op }) => op === "start")).toHaveLength(1);
    expect(requests()).toContainEqual(expect.objectContaining({ op: "stop", lease: "lease" }));
    await act(async () => button("privacyDisable").click());
    expect(storage.items.get(key)).toBe("false");
  });

  it("shows the physical Windows disconnect gesture after coverage is confirmed", async () => {
    await prepare(true, true, async () => true);
    await viewerMessage({ type: "framePresented" });
    act(() => button("operations").click());
    act(() => button("security").click());
    expect(host.textContent).toContain("remoteDesktop.windowsPrivacyActive");
    expect(host.textContent).not.toContain("remoteDesktop.privacyActive");
  });

  it.each([false, true])("keeps the current connection when protected startup is unsupported (native=%s)", async (native) => {
    await prepare(native, false);
    await act(async () => button("privacyDisable").click());
    await act(async () => button("connect").click());
    await viewerMessage({ type: "framePresented" });
    act(() => button("operations").click());
    act(() => button("security").click());
    expect(button("privacyScreen").disabled).toBe(true);
    expect(host.textContent).toContain("remoteDesktop.settingUnsupported");
    const before = sent().length;
    await act(async () => button("privacyScreen").click());
    expect(sent().slice(before).some(({ type }) => type === "stop")).toBe(false);
    expect(storage.items.get(key)).toBe("false");
    expect(requests().filter(({ op }) => op === "start")).toHaveLength(1);
    expect(requests().some(({ op }) => op === "stop")).toBe(false);
  });

  it("keeps privacy off if a host advertises protected startup without automatic control", async () => {
    await prepare(false, false);
    await act(async () => button("privacyDisable").click());
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const value = await original(...args);
      return args[2][0].op === "capabilities"
        ? { ...value, privacyScreenOnStart: true, autoControl: false }
        : value;
    });
    await act(async () => button("connect").click());
    await viewerMessage({ type: "framePresented" });
    act(() => button("operations").click());
    act(() => button("security").click());
    expect(button("privacyScreen").disabled).toBe(true);
    expect(storage.items.get(key)).toBe("false");
    expect(requests().some(({ op }) => op === "stop")).toBe(false);
  });

  it("rechecks privacy support before reconnecting after a supported toggle", async () => {
    await prepare(false, false);
    await act(async () => button("privacyDisable").click());
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const value = await original(...args);
      return args[2][0].op === "capabilities" ? { ...value, privacyScreenOnStart: true } : value;
    });
    await act(async () => button("connect").click());
    await viewerMessage({ type: "framePresented" });
    act(() => button("operations").click());
    act(() => button("security").click());
    expect(host.textContent).not.toContain("remoteDesktop.privacyScreenHint");
    expect(host.textContent).toContain("remoteDesktop.windowsPrivacyScreenHint");
    expect(button("privacyScreen").disabled).toBe(false);
    fixture.invoke.mockImplementation(original);
    await act(async () => button("privacyScreen").click());
    expect(storage.items.get(key)).toBe("true");
    expect(host.textContent).toContain("remoteDesktop.privacyReconnect");
    expect(sent()).toContainEqual(expect.objectContaining({ type: "stop", preserveFrame: false, epoch: "lease" }));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests().filter(({ op }) => op === "start")).toHaveLength(1);
    await act(async () => button("connect").click());
    expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
    expect(host.textContent).toContain("remoteDesktop.privacyStartUnsupportedHint");
    expect(host.textContent).not.toContain("remoteDesktop.privacyConnectWithoutHint");
    expect(requests().filter(({ op }) => op === "start")).toHaveLength(1);
  });

  it.each([
    { privacyScreenOnStart: false },
    { platform: undefined },
    { platform: "linux" },
  ])("stops when a protected Windows host loses its identity or capability on resume (%j)", async (change) => {
    await prepare(false);
    await viewerMessage({ type: "framePresented" });
    fixture.status = "offline";
    act(() => root.render(<RemoteDesktopScreen />));
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const value = await original(...args);
      return args[2][0].op === "capabilities" ? { ...value, ...change } : value;
    });
    fixture.status = "online";
    await act(async () => root.render(<RemoteDesktopScreen />));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests().filter(({ op }) => op === "start")).toHaveLength(1);
    expect(sent().filter(({ type }) => type === "init")).toHaveLength(1);
    expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
    await act(async () => button("connect").click());
    expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
    expect(requests().filter(({ op }) => op === "start")).toHaveLength(1);
    expect(fixture.maybeUnlock).not.toHaveBeenCalled();
    fixture.invoke.mockImplementation(original);
    await act(async () => button("connect").click());
    const starts = requests().filter(({ op }) => op === "start");
    expect(starts).toHaveLength(2);
    expect(starts[1]).toMatchObject({ privacyScreenOnStart: true });
  });

  it("ignores a successful reply from the previous device after switching routes", async () => {
    let accept!: (value: boolean) => void;
    await prepare(false, true, () => new Promise<boolean>((resolve) => { accept = resolve; }));
    fixture.deviceId = "other-computer";
    await act(async () => root.render(<RemoteDesktopScreen />));
    await act(async () => accept(true));
    expectNoDelivery();
    expect(fixture.invoke.mock.calls.some(([device, , args]) =>
      device === "computer" && args[0].op === "stop" && args[0].lease === "lease",
    )).toBe(true);
  });

  it("does not interpret a failed storage read as an ordinary session", async () => {
    const read = storage.getItem;
    const spy = vi.spyOn(storage, "getItem").mockImplementation((item) =>
      item === key ? Promise.reject(new Error("unavailable")) : read(item),
    );
    try {
      await prepare(false, false);
      expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
      expect(host.textContent).toContain("remoteDesktop.privacyConnectWithoutHint");
      expect(host.textContent).not.toContain("remoteDesktop.privacyStartUnsupportedHint");
      expect(requests().some(({ op }) => op === "start")).toBe(false);
      expectNoDelivery();
    } finally {
      spy.mockRestore();
    }
  });

  it("discards a protected lease that arrives after Back", async () => {
    let accept!: (value: boolean) => void;
    await prepare(true, true, () => new Promise<boolean>((resolve) => { accept = resolve; }));
    act(() => button("back").click());
    await act(async () => accept(true));
    expectNoDelivery();
    expect(requests()).toContainEqual(expect.objectContaining({ op: "stop", lease: "lease" }));
  });

  it.each([false, true])("clears the current protected channel immediately and ignores retired callbacks (native=%s)", async (native) => {
    await prepare(native);
    const init = expect.objectContaining({ type: "init", epoch: "lease", privacyActive: true });
    expect(sent()).toContainEqual(init);
    if (native) expect(fixture.nativeReceive).toHaveBeenCalledWith(init);
    const channel = { type: "channelClosed", attemptId: "video" };
    await viewerMessage({ ...channel, type: "iceConfig" });
    await viewerMessage({ ...channel, type: "streaming" });
    await viewerMessage({ ...channel, epoch: "retired" });
    await viewerMessage({ ...channel, attemptId: "retired" });
    expect(requests().filter(({ op }) => op === "stop")).toHaveLength(0);
    await viewerMessage(channel);
    const stop = expect.objectContaining({ type: "stop", epoch: "lease", preserveFrame: false });
    expect(sent()).toContainEqual(stop);
    if (native) expect(fixture.nativeReceive).toHaveBeenCalledWith(stop);
    expect(host.textContent).toContain("remoteDesktop.hostDisconnected");
    await viewerMessage(channel);
    await viewerMessage({ ...channel, type: "streaming" });
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    expect(requests().filter(({ op }) => op === "stop")).toHaveLength(1);
    expect(requests().filter(({ op }) => op === "start")).toHaveLength(1);
    expect(requests().some(({ op }) => op === "heartbeat")).toBe(false);
    expect(host.textContent).toContain("remoteDesktop.hostDisconnected");
  });

  it("stops and clears the displayed session on control loss", async () => {
    await prepare(false);
    await viewerMessage({ type: "framePresented" });
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "heartbeat" ? Promise.resolve({ controlling: false }) : original(...args),
    );
    await act(async () => vi.advanceTimersByTimeAsync(9000));
    expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
    expect(sent()).toContainEqual(expect.objectContaining({ type: "stop", preserveFrame: false, epoch: "lease" }));
    expect(requests().filter(({ op }) => op === "start")).toHaveLength(1);
  });

  it("blocks a slow preference read and ignores the old selection after timeout", async () => {
    const read = storage.getItem;
    let finish!: (value: string) => void;
    const spy = vi.spyOn(storage, "getItem").mockImplementation((item) =>
      item === key ? new Promise<string>((resolve) => { finish = resolve; }) : read(item),
    );
    try {
      await prepare(false);
      await act(async () => vi.advanceTimersByTimeAsync(8100));
      expect(host.textContent).toContain("remoteDesktop.privacyStartTimeout");
      await act(async () => button("privacyDisable").click());
      await act(async () => finish("true"));
      expect(requests().some(({ op }) => op === "start")).toBe(false);
      await act(async () => button("connect").click());
      expect(requests().find(({ op }) => op === "start")).not.toHaveProperty("privacyScreenOnStart");
      expect(sent()).toContainEqual(expect.objectContaining({ type: "init" }));
    } finally {
      spy.mockRestore();
    }
  });

  it("leaves a timeout blocked without probing video", async () => {
    await prepare(false, true, async () => { throw new Error("DESKTOP_PRIVACY_TIMEOUT"); });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expectNoDelivery();
    expect(host.textContent).toContain("remoteDesktop.privacyStartTimeout");
    expect(host.textContent).toContain("remoteDesktop.privacyConnectWithoutHint");
    expect(host.textContent).not.toContain("remoteDesktop.privacyStartUnsupportedHint");
    expect(requests().filter(({ op }) => op === "start")).toHaveLength(1);
  });

  it("explains unsupported pre-connect privacy on Windows while keeping resume downgrade strict", async () => {
    await prepare(false, false);
    expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
    expect(host.textContent).toContain("remoteDesktop.privacyStartUnsupportedHint");
    expect(host.textContent).not.toContain("remoteDesktop.privacyConnectWithoutHint");

    await prepare(false, true);
    await viewerMessage({ type: "framePresented" });
    fixture.status = "offline";
    act(() => root.render(<RemoteDesktopScreen />));
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const value = await original(...args);
      return args[2][0].op === "capabilities" ? { ...value, privacyScreenOnStart: false } : value;
    });
    fixture.status = "online";
    await act(async () => root.render(<RemoteDesktopScreen />));
    expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
    expect(host.textContent).toContain("remoteDesktop.privacyConnectWithoutHint");
    expect(host.textContent).not.toContain("remoteDesktop.privacyStartUnsupportedHint");
    await act(async () => button("connect").click());
    expect(host.textContent).toContain("remoteDesktop.privacyStartFailed");
    expect(host.textContent).toContain("remoteDesktop.privacyConnectWithoutHint");
    expect(host.textContent).not.toContain("remoteDesktop.privacyStartUnsupportedHint");
  });
});

describe("remote desktop controls", () => {
  it("guides a disabled host and checks again before connecting", async () => {
    let enabled = false;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const result = await original(...args);
      return args[2][0].op === "capabilities" ? { ...result, enabled } : result;
    });
    await act(async () => {
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
    });
    expect(host.textContent).toContain("remoteDesktop.disabled");
    expect(button("connect")).toBeNull();
    expect(button("reconnectAfterPermissions")).not.toBeNull();
    expect(requests().some((request) => request.op === "start")).toBe(false);
    enabled = true;
    await act(async () => button("reconnectAfterPermissions").click());
    expect(host.textContent).not.toContain("remoteDesktop.disabled");
    expect(requests().some((request) => request.op === "start")).toBe(true);
  });

  it("keeps the MacBook opening stable across host display ratios", async () => {
    await act(async () => {});
    const panel = { x: 0, y: 0, width: 669, height: 455 };
    const reference = retroDesktopViewport(panel, "macbook", panel, 1.54);
    expect(reference.y).toBe(0);
    expect(reference.width).toBe(669);
    expect(reference.height).toBeLessThan(panel.height);
    for (const ratio of [16 / 9, 4 / 3, 21 / 9, 9 / 16, undefined]) {
      expect(retroDesktopViewport(panel, "macbook", panel, ratio)).toEqual(
        reference,
      );
    }
  });
  it.each([false, true])(
    "allows the Wayland consent window while keeping the overall wait bounded (native=%s)",
    async (native) => {
      fixture.nativeMedia = native;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const result = await original(...args);
        if (args[2][0].op === "capabilities")
          return {
            ...result,
            displays: [{ ...display, id: "wayland-portal" }],
          };
        return result;
      });
      await act(async () => {
        fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
      });
      if (native) {
        const init = fixture.nativeReceive.mock.calls
          .map(([message]) => message as Record<string, any>)
          .find((message) => message.type === "init");
        expect(init?.net.retryMs).toEqual([
          ...Array(15).fill(8000),
          1000,
          3000,
          8000,
        ]);
      }
      await act(async () => vi.advanceTimersByTimeAsync(90_000));
      expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
      await act(async () => vi.advanceTimersByTimeAsync(90_000));
      expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
    },
  );

  it("bounds repeated failures without renewing the deadline on each retry", async () => {
    fixture.openLink.mockRejectedValue(new Error("INVOKE_TIMEOUT"));
    await act(async () => {
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
    });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
    const attempts = fixture.openLink.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fixture.openLink).toHaveBeenCalledTimes(attempts);
    fixture.openLink.mockResolvedValue({});
    await act(async () => button("connect").click());
    act(() =>
      fixture.message!({
        nativeEvent: {
          data: '{"type":"framePresented","epoch":"lease"}',
        },
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
  });

  it("shows lockScreenServiceRequired immediately without PermissionGuide or auto-reconnect", async () => {
    fixture.hostPlatform = "win32";
    const baseInvoke = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (device, channel, args) => {
      const [request] = (args as [Record<string, unknown>]) ?? [];
      if (request?.op === "offer")
        throw new Error("DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED");
      return baseInvoke(device, channel, args);
    });
    await act(async () => {
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
    });
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: '{"type":"iceConfig","epoch":"lease","attemptId":"attempt-1"}',
        },
      });
    });
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: '{"type":"offer","epoch":"lease","attemptId":"attempt-1","sdp":"sdp"}',
        },
      });
    });
    expect(host.textContent).toContain("remoteDesktop.lockScreenServiceRequired");
    expect(host.textContent).not.toContain("remoteDesktop.permissionHint");
    expect(host.textContent).not.toContain("remoteDesktop.permissionsTitle");
    expect(button("connect")).not.toBeNull();
    const starts = requests().filter((r) => r.op === "start").length;
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(starts);
    expect(requests().filter((r) => r.op === "frame")).toHaveLength(0);
  });

  it("waits for a manual retry when Windows rejects the explicit control request", async () => {
    fixture.hostPlatform = "win32";
    const invoke = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      if (args[2][0].op === "control")
        throw new Error("DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED");
      return invoke(...args);
    });
    await viewerMessage({ type: "ready" });
    expect(requests()).toContainEqual({ op: "control", lease: "lease", enabled: true });
    expect(host.textContent).toContain("remoteDesktop.lockScreenServiceRequired");
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().filter((r) => r.op === "control")).toHaveLength(1);

    fixture.invoke.mockImplementation(invoke);
    await act(async () => button("connect").click());
    expect(requests().filter((r) => r.op === "control")).toHaveLength(2);
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
    expect(host.textContent).not.toContain("remoteDesktop.lockScreenServiceRequired");
  });

  it("times out while waiting for the first frame and ignores late presentation", async () => {
    await act(async () => {
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
    });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
    expect(requests().filter((r) => r.op === "stop")).toEqual([
      { op: "stop", lease: "lease" },
    ]);
    act(() =>
      fixture.message!({
        nativeEvent: {
          data: '{"type":"framePresented","epoch":"lease"}',
        },
      }),
    );
    expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
  });

  it.each([true, false])(
    "connects after native foreground recovery with a stale background event (mounted: %s)",
    async (mountedDuringSleep) => {
      await connect();
      if (!mountedDuringSleep) act(() => root.render(null));
      await act(async () => {
        AppState.currentState = "background";
        if (mountedDuringSleep) fixture.appState!("background");
      });
      fixture.status = "offline";
      if (mountedDuringSleep) act(() => root.render(<RemoteDesktopScreen />));
      vi.setSystemTime(Date.now() + 30 * 60_000);
      fixture.foregroundSnapshot.mockResolvedValue({
        appState: "background", windowSceneState: "foregroundActive",
      });
      await act(async () => {
        await reconcileForegroundStateFromNative("network-path");
      });
      expect(getEffectiveAppState()).toBe("active");
      expect(AppState.currentState).toBe("background");
      expect(fixture.openLink).toHaveBeenCalledTimes(1);
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const result = await original(...args);
        return args[2][0].op === "start" ? { ...result, lease: "renewed" } : result;
      });
      fixture.status = "online";
      await act(async () => root.render(<RemoteDesktopScreen />));
      if (!mountedDuringSleep) await viewerMessage({ type: "ready" });
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(fixture.openLink).toHaveBeenCalledTimes(2);
      expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
      await viewerMessage({ type: "framePresented" });
      const pending = mountedDuringSleep ? "remoteDesktop.reconnecting" : "remoteDesktop.connecting";
      expect(host.textContent).toContain(pending);
      await viewerMessage({ type: "framePresented", epoch: "renewed" });
      expect(host.textContent).not.toContain(pending);
    },
  );

  it("allows a fresh connection after a cold viewer restart with normal AppState", async () => {
    await connect();
    await act(async () => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    vi.setSystemTime(Date.now() + 30 * 60_000);
    act(() => root.render(null));
    resetAppForegroundStateForTests();
    AppState.currentState = "active";
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(fixture.openLink).toHaveBeenCalledTimes(2);
    expect(requests().filter((r) => r.op === "start").at(-1)).toEqual({
      op: "start", displayId: "display", lockOnExit: false,
    });
  });

  it("bounds native foreground recovery and allows explicit retry after a timeout", async () => {
    await connect();
    await act(async () => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    vi.setSystemTime(Date.now() + 30 * 60_000);
    fixture.foregroundSnapshot.mockResolvedValue({
      appState: "background", windowSceneState: "foregroundActive",
    });
    fixture.openLink.mockRejectedValue(new Error("INVOKE_TIMEOUT"));
    await act(async () => {
      noteUserForegroundInteraction("touch");
    });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
    const attempts = fixture.openLink.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fixture.openLink).toHaveBeenCalledTimes(attempts);
    fixture.openLink.mockResolvedValue({});
    await act(async () => button("connect").click());
    await viewerMessage({ type: "framePresented" });
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
    expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
  });

  const reconcileViewerScene = async () => {
    AppState.currentState = "background";
    fixture.foregroundSnapshot.mockResolvedValue({
      appState: "background", windowSceneState: "foregroundActive",
    });
    await act(async () => {
      await reconcileForegroundStateFromNative("network-path");
    });
  };
  const connectReconciledViewer = async () => {
    await reconcileViewerScene();
    await connect();
  };
  const sceneTick = async (windowSceneState?: string) => {
    fixture.foregroundSnapshot.mockResolvedValueOnce(
      windowSceneState ? { appState: "active", windowSceneState } : null,
    );
    await act(async () => vi.advanceTimersByTimeAsync(5000));
  };
  it("keeps the first frame deadline across a batched suspension check", async () => {
    await reconcileViewerScene();
    await viewerMessage({ type: "ready" });
    await act(async () => vi.advanceTimersByTimeAsync(59_000));
    expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
    expect(requests().filter((r) => r.op === "stop")).toEqual([{ op: "stop", lease: "lease" }]);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fixture.openLink).toHaveBeenCalledTimes(1);
    await act(async () => button("connect").click());
    await viewerMessage({ type: "framePresented" });
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
    expect(fixture.openLink).toHaveBeenCalledTimes(2);
  });

  it("does not renew the first frame deadline when a missing scene returns early", async () => {
    await reconcileViewerScene();
    await viewerMessage({ type: "ready" });
    await act(async () => vi.advanceTimersByTimeAsync(40_000));
    await sceneTick();
    await sceneTick("foregroundActive");
    await act(async () => vi.advanceTimersByTimeAsync(9999));
    expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
  });

  it("does not start another handshake after the deadline while awaiting foreground", async () => {
    await reconcileViewerScene();
    fixture.openLink.mockRejectedValue(new Error("INVOKE_TIMEOUT"));
    await viewerMessage({ type: "ready" });
    await act(async () => vi.advanceTimersByTimeAsync(50_000));
    await sceneTick();
    await sceneTick();
    const attempts = fixture.openLink.mock.calls.length;
    await sceneTick("foregroundActive");
    expect(fixture.openLink).toHaveBeenCalledTimes(attempts);
    expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
  });

  it.each([
    ["framePresented", "lease", true],
    ["streaming", "lease", true],
    ["framePresented", "old-lease", false],
  ] as const)("checks the committed first frame deadline after batched %s from %s", async (type, epoch, ready) => {
    await reconcileViewerScene();
    await viewerMessage({ type: "ready" });
    await act(async () => vi.advanceTimersByTimeAsync(50_000));
    await sceneTick();
    await sceneTick();
    fixture.foregroundSnapshot.mockImplementationOnce(async () => {
      fixture.message!({ nativeEvent: { data: JSON.stringify({ type, epoch }) } });
      return { appState: "background", windowSceneState: "foregroundActive" };
    });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests().filter((r) => r.op === "stop")).toEqual(
      ready ? [] : [{ op: "stop", lease: "lease" }],
    );
    expect(host.textContent?.includes("remoteDesktop.connectionTimeout")).toBe(!ready);
    expect(fixture.openLink).toHaveBeenCalledTimes(1);
  });

  it.each(["active", "frame", "background"])(
    "settles a first frame deadline that expired without scene proof (%s)",
    async (outcome) => {
      await reconcileViewerScene();
      await viewerMessage({ type: "ready" });
      await act(async () => vi.advanceTimersByTimeAsync(50_000));
      await sceneTick();
      await sceneTick();
      expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
      expect(requests().some((r) => r.op === "stop")).toBe(false);
      if (outcome === "frame") await viewerMessage({ type: "framePresented" });
      if (outcome === "background") {
        await sceneTick("background");
        await act(async () => {
          AppState.currentState = "active";
          fixture.appState!("active");
        });
        await act(async () => vi.advanceTimersByTimeAsync(59_000));
        expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
        await act(async () => vi.advanceTimersByTimeAsync(1000));
      } else {
        await sceneTick("foregroundActive");
      }
      if (outcome === "frame") {
        expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
        expect(requests().some((r) => r.op === "stop")).toBe(false);
      } else {
        expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
      }
    },
  );

  const sceneKey = (sequence: number) => viewerMessage({
    type: "input", sequence, events: [{ kind: "key", code: "KeyA", down: true }],
  });

  it.each([null, "none"])("keeps a protected lease through a missing scene (%s) until confirmed background", async (scene) => {
    fixture.idleSupported = true;
    fixture.lockOnExit = true;
    await connectReconciledViewer();
    expect(requests().find((r) => r.op === "start")).toMatchObject({
      idleTimeoutMinutes: 5, lockOnExit: true,
    });
    await sceneTick(scene ?? undefined);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(sent().filter((m) => m.type === "control").at(-1)?.enabled).toBe(false);
    await sceneKey(1);
    expect(requests().filter((r) => r.op === "input")).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(sent().filter((m) => m.type === "control").at(-1)?.enabled).toBe(true);
    await sceneKey(2);
    expect(requests().filter((r) => r.op === "input")).toHaveLength(1);
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    fixture.foregroundSnapshot.mockResolvedValue({ appState: "background", windowSceneState: "background" });
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(requests().filter((r) => r.op === "stop")).toEqual([
      { op: "stop", lease: "lease", lockScreen: true },
    ]);
    expect(host.textContent).toContain("remoteDesktop.backgroundDisconnected");
  });

  it("keeps the scene pause through inactive and allows releases until the same lease resumes", async () => {
    await connectReconciledViewer();
    expect(button("keyboard").disabled).toBe(false);
    await sceneTick();
    await sceneTick("foregroundInactive");
    await sceneKey(1);
    expect(requests().filter((r) => r.op === "input")).toEqual([]);
    expect(button("keyboard").disabled).toBe(true);
    await viewerMessage({ type: "input", sequence: 2, events: [{ kind: "release" }] });
    expect(requests().filter((r) => r.op === "input")).toMatchObject([
      { lease: "lease", events: [{ kind: "release" }] },
    ]);
    await sceneTick("foregroundActive");
    expect(button("keyboard").disabled).toBe(false);
    await sceneKey(3);
    expect(requests().filter((r) => r.op === "input")).toHaveLength(2);
    expect(requests().filter((r) => r.op === "start" || r.op === "stop")).toHaveLength(1);
  });

  it.each(["success", "failure", "inactive", "background"])(
    "defers scene input until the current sound setting settles (%s)",
    async (outcome) => {
      fixture.systemAudio = true;
      await connectReconciledViewer();
      const previousControl = requests().filter((r) => r.op === "control");
      const playback = Promise.withResolvers<void>();
      fixture.playback.mockImplementationOnce(() => playback.promise);
      act(() => button("operations").click());
      await act(async () => button("sound").click());
      await sceneTick();
      await sceneTick("foregroundActive");
      const controls = () => sent().filter((m) => m.type === "control").map((m) => m.enabled);
      expect(controls().at(-1)).toBe(false);
      await sceneKey(1);
      expect(requests().filter((r) => r.op === "input")).toHaveLength(0);
      if (outcome === "background") await sceneTick("background");
      if (outcome === "inactive") await sceneTick("foregroundInactive");
      await act(async () => {
        if (outcome === "failure") playback.reject(new Error("playback failed"));
        else playback.resolve();
      });
      if (outcome === "inactive") {
        expect(controls().at(-1)).toBe(false);
        await sceneTick("foregroundActive");
      }
      expect(controls().at(-1)).toBe(outcome !== "background");
      expect(requests().filter((r) => r.op === "control")).toEqual(previousControl);
      if (outcome === "background") {
        expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
      } else {
        await sceneKey(2);
        expect(requests().filter((r) => r.op === "input")).toHaveLength(1);
        expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
      }
    },
  );

  it("does not resume on touch alone while the native window is backgrounded", async () => {
    await connect();
    await act(async () => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    vi.setSystemTime(Date.now() + 30 * 60_000);
    fixture.foregroundSnapshot.mockResolvedValue({
      appState: "background", windowSceneState: "background",
    });
    await act(async () => {
      expect(noteUserForegroundInteraction("touch")).toBe(true);
    });
    await act(async () => vi.advanceTimersByTimeAsync(9000));
    expect(fixture.openLink).toHaveBeenCalledTimes(1);
  });

  it("keeps a busy host blocked across a cold viewer restart without takeover", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "start" ? Promise.reject(new Error("DESKTOP_BUSY")) : original(...args),
    );
    for (const attempt of [1, 2]) {
      await viewerMessage({ type: "ready" });
      await act(async () => vi.advanceTimersByTimeAsync(65_000));
      expect(host.textContent).toContain("remoteDesktop.connectionBusy");
      expect(requests().filter((r) => r.op === "start")).toHaveLength(attempt);
      expect(requests().some((r) => r.takeover || r.op === "stop" || r.op === "control")).toBe(false);
      act(() => root.render(null));
      if (attempt === 1) await act(async () => root.render(<RemoteDesktopScreen />));
    }
  });

  it("cancels the deadline after a frame and gives background resume a fresh budget", async () => {
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(150_000));
    expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
    await act(async () => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    await act(async () => vi.advanceTimersByTimeAsync(150_000));
    expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
    await act(async () => {
      AppState.currentState = "active";
      fixture.appState!("active");
    });
    await act(async () => vi.advanceTimersByTimeAsync(59_000));
    expect(host.textContent).not.toContain("remoteDesktop.connectionTimeout");
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(host.textContent).toContain("remoteDesktop.connectionTimeout");
  });

  it("uses advertised Omarchy actions instead of the legacy desktop buttons", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const result = await original(...args);
      return args[2][0].op === "capabilities"
        ? {
            ...result,
            platform: "linux",
            workspaceNavigation: true,
            omarchyMenu: true,
          }
        : result;
    });
    await connect();
    for (const action of ["workspaceLeft", "workspaceRight", "omarchyMenu"])
      await act(async () => button(action).click());
    expect(requests().filter((r) => r.op === "windowAction")).toEqual(
      ["workspaceLeft", "workspaceRight", "omarchyMenu"].map((action) => ({
        op: "windowAction",
        action,
        lease: "lease",
      })),
    );
    expect(button("showDesktop")).toBeNull();
    expect(button("allWindows")).toBeNull();
  });

  const nativePresentation = async (
    type: string,
    values: Record<string, unknown> = {},
  ) => {
    await act(async () =>
      fixture.nativeMessage!({
        nativeEvent: {
          data: JSON.stringify({ type, epoch: "lease", ...values }),
        },
      }),
    );
  };
  it.each(["started", "timeout"])(
    "prepares automatic PiP after a missing scene without reopening input (%s)",
    async (outcome) => {
      fixture.nativeMedia = true;
      fixture.idleSupported = true;
      fixture.lockOnExit = true;
      act(() => root.render(<RemoteDesktopScreen />));
      await connectReconciledViewer();
      await nativePresentation("pipCapability", { supported: true });
      act(() => button("operations").click());
      await act(async () => button("smallWindow").click());
      expect(fixture.pipEnabled).toBe(true);
      const starts = () => requests().filter((r) => r.op === "presentation" && r.enabled);
      const stops = () => requests().filter((r) => r.op === "stop");
      await sceneTick();
      expect(starts()).toHaveLength(0);
      await sceneTick("foregroundInactive");
      await sceneKey(1);
      expect(fixture.nativeInput).not.toHaveBeenCalled();
      expect(requests().filter((r) => r.op === "input")).toHaveLength(0);
      await act(async () => fixture.appState!("background"));
      expect(stops()).toEqual([]);
      expect(starts()).toEqual([{ op: "presentation", lease: "lease", enabled: true }]);
      if (outcome === "started") await nativePresentation("presentation", { active: true });
      await act(async () => vi.advanceTimersByTimeAsync(4500));
      expect(stops()).toEqual(outcome === "started" ? [] : [
        { op: "stop", lease: "lease", lockScreen: true },
      ]);
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    },
  );

  const retainedViewer = async () => {
    fixture.nativeMedia = true;
    const callbacks = {
      onBack: vi.fn(),
      onRestore: vi.fn(),
      onVisibility: vi.fn(),
      onEnded: vi.fn(),
    };
    const render = (focused: boolean) =>
      act(() =>
        root.render(
          <RemoteDesktopSession
            deviceId="computer"
            deviceName="My Mac"
            focused={focused}
            {...callbacks}
          />,
        ),
      );
    render(true);
    await connect();
    await nativePresentation("pipCapability", { supported: true });
    act(() => button("operations").click());
    await act(async () => button("smallWindow").click());
    await act(async () => {
      AppState.currentState = "inactive";
      fixture.appState!("inactive");
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    await nativePresentation("presentation", { active: true });
    await act(async () => {
      AppState.currentState = "active";
      fixture.appState!("active");
    });
    return { ...callbacks, render };
  };
  it.each(["unsupported", "no-frame", "control-busy", "settings-busy"])(
    "settles detached native PiP admission without stranding the lease: %s",
    async (reason) => {
      fixture.nativeMedia = true;
      fixture.pipEnabled = true;
      fixture.systemAudio = true;
      fixture.lockOnExit = true;
      const invoke = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const result = await invoke(...args);
        return args[2][0].op === "capabilities" && reason === "unsupported"
          ? { ...result, backgroundViewing: false }
          : result;
      });
      const onEnded = vi.fn();
      const render = (focused: boolean) =>
        root.render(
          <RemoteDesktopSession
            deviceId="computer"
            deviceName="My Mac"
            focused={focused}
            onEnded={onEnded}
            onBack={() => {}}
          />,
        );
      await act(async () => render(true));
      if (reason === "no-frame") {
        await act(async () =>
          fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } }),
        );
      } else await connect();
      let finish: (() => void) | undefined;
      if (reason === "control-busy") {
        const original = fixture.invoke.getMockImplementation()!;
        fixture.invoke.mockImplementation((...args) => {
          const op = args[2][0].op;
          if (op === "control") {
            return new Promise((resolve) => {
              finish = () => resolve({ controlling: false });
            });
          }
          return original(...args);
        });
      } else if (reason === "settings-busy") {
        fixture.playback.mockImplementation((enabled) =>
          enabled
            ? new Promise((resolve) => {
                finish = () => resolve();
              })
            : Promise.resolve(),
        );
      }
      if (reason === "control-busy") {
        await act(async () =>
          fixture.message!({
            nativeEvent: {
              data: JSON.stringify({ type: "inputOverflow", epoch: "lease" }),
            },
          }),
        );
        expect(finish).toBeDefined();
      } else if (reason === "settings-busy") {
        act(() => button("operations").click());
        await act(async () => button("sound").click());
        expect(finish).toBeDefined();
      }
      await act(async () => render(false));
      if (reason === "control-busy") {
        expect(onEnded).not.toHaveBeenCalled();
        expect(requests().filter((r) => r.op === "presentation")).toHaveLength(
          0,
        );
        await act(async () => finish?.());
        await nativePresentation("presentation", { active: true });
        expect(
          requests().filter((r) => r.op === "presentation" && r.enabled),
        ).toHaveLength(1);
        expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
        return;
      }
      expect(onEnded).toHaveBeenCalledOnce();
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
      expect(requests().find((r) => r.op === "stop")).toMatchObject({
        lockScreen: true,
      });
      expect(
        requests().filter((r) => r.op === "presentation" && r.enabled),
      ).toHaveLength(0);
      fixture.invoke.mockClear();
      await act(async () => {
        finish?.();
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(
        requests().filter((r) =>
          ["heartbeat", "start", "presentation"].includes(r.op),
        ),
      ).toHaveLength(0);
      expect(fixture.pipEnabled).toBe(true);
    },
  );
  it("arms automatic native PiP in foreground without releasing control", async () => {
    fixture.nativeMedia = true;
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    await nativePresentation("pipCapability", { supported: true });
    act(() => button("operations").click());
    await act(async () => button("smallWindow").click());
    expect(sent()).toContainEqual(
      expect.objectContaining({ type: "pipPolicy", enabled: true }),
    );
    expect(requests().filter((r) => r.op === "presentation")).toHaveLength(0);
    expect(
      requests()
        .filter((r) => r.op === "control")
        .at(-1),
    ).toMatchObject({ enabled: true });
  });

  it("does not confuse a fast native Home handoff with a cancelled gesture", async () => {
    fixture.nativeMedia = true;
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    await nativePresentation("pipCapability", { supported: true });
    act(() => button("operations").click());
    await act(async () => button("smallWindow").click());
    const controls = requests().filter((r) => r.op === "control").length;
    await nativePresentation("presentationStarting");
    expect(
      sent()
        .filter((m) => m.type === "pipPolicy" && "authorized" in m)
        .at(-1),
    ).toMatchObject({ authorized: true });
    expect(requests().filter((r) => r.op === "control")).toHaveLength(controls);
    await act(async () => {
      AppState.currentState = "inactive";
      fixture.appState!("inactive");
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    await nativePresentation("presentation", { active: true });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(
      requests().filter((r) => r.op === "presentation" && r.enabled),
    ).toHaveLength(1);
  });

  it.each(["grant", "timeout", "reject", "close"])(
    "keeps authorization bounded when native PiP starts before the host reply: %s",
    async (outcome) => {
      fixture.nativeMedia = true;
      act(() => root.render(<RemoteDesktopScreen />));
      await connect();
      await nativePresentation("pipCapability", { supported: true });
      act(() => button("operations").click());
      await act(async () => button("smallWindow").click());
      let grant!: (value: unknown) => void;
      let reject!: (cause: Error) => void;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "presentation" && args[2][0].enabled
          ? new Promise((resolve, fail) => {
              grant = resolve;
              reject = fail;
            })
          : original(...args),
      );
      await nativePresentation("presentationStarting");
      expect(fixture.beginBackgroundTransition).toHaveBeenCalledTimes(1);
      expect(fixture.finishBackgroundTransition).not.toHaveBeenCalled();
      await act(async () => {
        AppState.currentState = "inactive";
        fixture.appState!("inactive");
      });
      await nativePresentation("presentation", { active: true });
      await act(async () => {
        AppState.currentState = "background";
        fixture.appState!("background");
        await vi.advanceTimersByTimeAsync(800);
      });
      expect(
        requests().filter((r) => r.op === "presentation" && r.enabled),
      ).toHaveLength(1);
      expect(
        sent().filter((m) => m.type === "pipPolicy" && m.authorized),
      ).toHaveLength(0);
      if (outcome === "grant") {
        await act(async () => grant({}));
        expect(sent()).toContainEqual(
          expect.objectContaining({ type: "pipPolicy", authorized: true }),
        );
        expect(
          sent().filter((m) => m.type === "presentation" && m.enabled),
        ).toHaveLength(0);
        await act(async () => vi.advanceTimersByTimeAsync(5000));
        expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
      } else {
        if (outcome === "timeout")
          await act(async () => vi.advanceTimersByTimeAsync(4000));
        if (outcome === "reject")
          await act(async () => reject(new Error("denied")));
        if (outcome === "close")
          await nativePresentation("presentation", { active: false });
        expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
        await act(async () => grant({}));
        expect(
          sent().filter((m) => m.type === "pipPolicy" && m.authorized),
        ).toHaveLength(0);
      }
      expect(fixture.finishBackgroundTransition).toHaveBeenCalled();
    },
  );

  it("reveals media and toolbar only after the first presented frame", async () => {
    expect(fixture.views["remoteDesktop.media"].pointerEvents).toBe("none");
    expect(
      fixture.views["remoteDesktop.toolbarPosition"]
        .accessibilityElementsHidden,
    ).toBe(true);
    expect(host.textContent).toContain("My Mac");
    expect(fixture.views["remoteDesktop.connectingStatus"].style).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ backgroundColor: "transparent" }),
      ]),
    );
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(host.textContent).toContain("remoteDesktop.connectionTakingLong");
    await connect();
    expect(fixture.views["remoteDesktop.media"].pointerEvents).toBe("auto");
    expect(
      fixture.views["remoteDesktop.toolbarPosition"]
        .accessibilityElementsHidden,
    ).toBe(false);
    expect(host.textContent).not.toContain(
      "remoteDesktop.connectionTakingLong",
    );
  });

  it("changes only the background preference while controlling and during sound renegotiation", async () => {
    fixture.nativeMedia = true;
    fixture.systemAudio = true;
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    await nativePresentation("pipCapability", { supported: true });
    act(() => button("operations").click());
    const controls = requests().filter((r) => r.op === "control").length;
    await act(async () => button("smallWindow").click());
    expect(fixture.pipEnabled).toBe(true);
    expect(requests().filter((r) => r.op === "presentation")).toHaveLength(0);
    expect(requests().filter((r) => r.op === "control")).toHaveLength(controls);
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
    await act(async () => button("sound").click());
    await nativePresentation("pipCapability", { supported: false });
    await act(async () => button("smallWindow").click());
    expect(fixture.pipEnabled).toBe(false);
    expect(button("smallWindow").disabled).toBe(false);
    await act(async () => button("smallWindow").click());
    expect(fixture.pipEnabled).toBe(true);
    expect(
      requests().filter((r) => r.op === "presentation" && r.enabled),
    ).toHaveLength(0);
    expect(requests().filter((r) => r.op === "control")).toHaveLength(controls);
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
  });
  it("keeps phone-side sound changes working while viewing only", async () => {
    fixture.nativeMedia = true;
    fixture.systemAudio = true;
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("operations").click());
    await act(async () => button("viewOnly").click());
    fixture.post.mockClear();
    await act(async () => button("sound").click());
    expect(sent()).toContainEqual(expect.objectContaining({ type: "videoSettings" }));
  });
  it("keeps native PiP available after muting, restoring fullscreen and disabling PiP", async () => {
    fixture.nativeMedia = true;
    fixture.systemAudio = true;
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    await nativePresentation("pipCapability", { supported: true });
    act(() => button("operations").click());
    fixture.playback.mockClear();
    await act(async () => button("sound").click());
    expect(fixture.playback).toHaveBeenLastCalledWith(true);
    expect(
      sent()
        .filter((m) => m.type === "videoSettings")
        .at(-1),
    ).toMatchObject({ audio: false });
    await nativePresentation("streaming");
    await nativePresentation("pipCapability", { supported: true });
    expect(button("smallWindow").disabled).toBe(false);
    await act(async () => button("smallWindow").click());
    await act(async () => button("back").click());
    await nativePresentation("presentation", { active: true });
    await nativePresentation("presentation", { active: false });
    act(() => button("operations").click());
    await act(async () => button("smallWindow").click());
    await nativePresentation("presentation", { active: false });
    await nativePresentation("presentationFailed");
    expect(fixture.playback).not.toHaveBeenCalledWith(false);
    expect(fixture.pipEnabled).toBe(false);
    expect(button("smallWindow").disabled).toBe(false);
    act(() => root.unmount());
    mounted = false;
    expect(fixture.playback).toHaveBeenLastCalledWith(false);
  });
  it.each(["failure", "timeout", "reject", "close"])(
    "locks after protected background PiP preparation ends with %s",
    async (outcome) => {
      fixture.nativeMedia = true;
      fixture.idleSupported = true;
      fixture.lockOnExit = true;
      act(() => root.render(<RemoteDesktopScreen />));
      await connect();
      await nativePresentation("pipCapability", { supported: true });
      act(() => button("operations").click());
      await act(async () => button("smallWindow").click());
      let grant!: (value: unknown) => void;
      let reject!: (cause: Error) => void;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "presentation" && args[2][0].enabled
          ? new Promise((resolve, fail) => {
              grant = resolve;
              reject = fail;
            })
          : original(...args),
      );
      await nativePresentation("presentationStarting");
      await nativePresentation("presentation", { active: true });
      await act(async () => {
        AppState.currentState = "background";
        fixture.appState!("background");
      });
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
      if (outcome === "failure") await nativePresentation("presentationFailed");
      if (outcome === "timeout")
        await act(async () => vi.advanceTimersByTimeAsync(4000));
      if (outcome === "reject")
        await act(async () => reject(new Error("denied")));
      if (outcome === "close")
        await nativePresentation("presentation", { active: false });
      expect(requests().filter((r) => r.op === "stop")).toEqual([
        { op: "stop", lease: "lease", lockScreen: true },
      ]);
      await act(async () => grant({}));
      await act(async () => {
        AppState.currentState = "active";
        fixture.appState!("active");
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
      expect(
        sent().filter((m) => m.type === "pipPolicy" && m.authorized),
      ).toHaveLength(0);
    },
  );
  it("prepares native video playback even when the host has no audio", async () => {
    fixture.nativeMedia = true;
    fixture.systemAudio = false;
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(fixture.playback).toHaveBeenCalledWith(true);
    expect(sent().find((m) => m.type === "init")).toMatchObject({
      audio: false,
    });
  });
  it.each([true, false])(
    "restores browser PiP's prior control choice (%s) without clearing the preference",
    async (controlling) => {
      await connect();
      const web = async (
        type: string,
        values: Record<string, unknown> = {},
      ) => {
        await act(async () =>
          fixture.message!({
            nativeEvent: {
              data: JSON.stringify({ type, epoch: "lease", ...values }),
            },
          }),
        );
      };
      await web("pipCapability", { supported: true });
      act(() => button("operations").click());
      if (!controlling) await act(async () => button("viewOnly").click());
      await act(async () => button("smallWindow").click());
      await web("presentation", { active: true });
      fixture.invoke.mockClear();
      await web("presentation", { active: false });
      await web("presentation", { active: false });
      expect(fixture.pipEnabled).toBe(true);
      expect(
        requests().filter((r) => r.op === "control" && r.enabled),
      ).toHaveLength(1);
      expect(
        sent()
          .filter((m) => m.type === "control")
          .at(-1),
      ).toEqual({
        type: "control",
        enabled: controlling,
      });
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    },
  );
  it("keeps the background option and restores control after returning fullscreen", async () => {
    const viewer = await retainedViewer();
    const controls = requests().filter(
      (r) => r.op === "control" && r.enabled,
    ).length;
    await nativePresentation("presentationRestore");
    await nativePresentation("presentation", { active: false });
    expect(fixture.pipEnabled).toBe(true);
    expect(sent()).toContainEqual(
      expect.objectContaining({ type: "restorePresentation" }),
    );
    expect(
      requests().filter((r) => r.op === "presentation" && !r.enabled),
    ).toHaveLength(0);
    expect(viewer.onEnded).not.toHaveBeenCalled();
    expect(
      requests().filter((r) => r.op === "control" && r.enabled),
    ).toHaveLength(controls + 1);
    act(() => button("operations").click());
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });
  it("clears host background viewing immediately on a view-only fullscreen return", async () => {
    fixture.canControl = false;
    fixture.hostPlatform = "linux";
    await retainedViewer();
    expect(
      requests().filter((r) => r.op === "presentation" && r.enabled),
    ).toHaveLength(1);
    await nativePresentation("presentation", { active: false });
    const foregroundRequests = () =>
      requests().filter((r) => r.op === "presentation" && !r.enabled);
    expect(foregroundRequests()).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(9000));
    expect(foregroundRequests()).toHaveLength(1);
    expect(requests().filter((r) => r.op === "control")).toHaveLength(0);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });
  const browserPresentation = async (
    type: string,
    values: Record<string, unknown> = {},
  ) => {
    await act(async () =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type, epoch: "lease", ...values }),
        },
      }),
    );
  };
  const viewOnlyPip = async (platform: "ios" | "android") => {
    fixture.canControl = false;
    fixture.hostPlatform = "linux";
    fixture.platform = platform;
    if (platform === "ios") {
      await retainedViewer();
      return nativePresentation;
    }
    await connect();
    await browserPresentation("pipCapability", { supported: true });
    act(() => button("operations").click());
    await act(async () => button("smallWindow").click());
    await browserPresentation("presentation", { active: true });
    return browserPresentation;
  };
  it.each([
    { platform: "ios" as const, code: "INVOKE_TIMEOUT" },
    { platform: "android" as const, code: "DESKTOP_INPUT_BUSY" },
  ])(
    "keeps view-only video and retries fullscreen on the heartbeat: $platform/$code",
    async ({ platform, code }) => {
      const present = await viewOnlyPip(platform);
      const original = fixture.invoke.getMockImplementation()!;
      let attempts = 0;
      fixture.invoke.mockImplementation((...args) => {
        const req = args[2][0];
        if (req.op === "presentation" && !req.enabled && ++attempts === 1)
          return Promise.reject(Object.assign(new Error(code), { code }));
        return original(...args);
      });
      const messages = sent().length;
      await present("presentation", { active: false });
      expect(attempts).toBe(1);
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
      expect(sent().slice(messages).some((m) => m.type === "stop")).toBe(false);
      expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(attempts).toBe(2);
      expect(
        requests().filter((r) => r.op === "presentation" && !r.enabled),
      ).toEqual([
        { op: "presentation", lease: "lease", enabled: false },
        { op: "presentation", lease: "lease", enabled: false },
      ]);
      await act(async () => vi.advanceTimersByTimeAsync(6000));
      expect(attempts).toBe(2);
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
      expect(requests().filter((r) => r.op === "control")).toHaveLength(0);
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    },
  );
  it.each([
    { code: "INVOKE_TIMEOUT", outcome: "grant" },
    { code: "DESKTOP_INPUT_BUSY", outcome: "timeout" },
  ])(
    "requires fresh PiP authorization after a settled view-only restore: $code/$outcome",
    async ({ code, outcome }) => {
      const present = await viewOnlyPip("ios");
      const original = fixture.invoke.getMockImplementation()!;
      let finish!: () => void;
      fixture.invoke.mockImplementation((...args) => {
        const req = args[2][0];
        if (req.op === "presentation") {
          if (!req.enabled) return Promise.reject(new Error(code));
          return new Promise((resolve) => { finish = () => resolve({}); });
        }
        return original(...args);
      });
      await present("presentation", { active: false });
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
      const heartbeats = requests().filter((r) => r.op === "heartbeat").length;
      await act(async () => {
        AppState.currentState = "inactive";
        fixture.appState!("inactive");
        AppState.currentState = "background";
        fixture.appState!("background");
      });
      await present("presentation", { active: true });
      expect(requests().filter((r) => r.op === "heartbeat")).toHaveLength(heartbeats);
      expect(requests().filter((r) => r.op === "presentation" && r.enabled)).toEqual([
        { op: "presentation", lease: "lease", enabled: true },
        { op: "presentation", lease: "lease", enabled: true },
      ]);
      expect(sent().filter((m) => m.type === "pipPolicy").at(-1)).toMatchObject({
        preparing: true, authorized: false,
      });
      if (outcome === "grant") await act(async () => finish());
      await act(async () => vi.advanceTimersByTimeAsync(4100));
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(
        outcome === "grant" ? 0 : 1,
      );
      if (outcome === "timeout") await act(async () => finish());
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
      expect(requests().filter((r) => r.op === "control")).toHaveLength(0);
    },
  );
  it("keeps one view-only restore in flight across duplicate PiP events and heartbeats", async () => {
    const present = await viewOnlyPip("ios");
    const original = fixture.invoke.getMockImplementation()!;
    let reject!: (cause: Error) => void;
    let attempts = 0;
    fixture.invoke.mockImplementation((...args) => {
      const req = args[2][0];
      if (req.op === "presentation" && !req.enabled && ++attempts === 1)
        return new Promise((_resolve, fail) => { reject = fail; });
      return original(...args);
    });
    await present("presentation", { active: false });
    await present("presentation", { active: false });
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(attempts).toBe(1);
    await act(async () => reject(new Error("INVOKE_TIMEOUT")));
    expect(attempts).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(attempts).toBe(2);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });
  it.each(["DESKTOP_LEASE_EXPIRED", "DESKTOP_STOPPED"])(
    "still stops a view-only lease on definitive fullscreen rejection: %s",
    async (code) => {
      const present = await viewOnlyPip("ios");
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "presentation" && !args[2][0].enabled
          ? Promise.reject(new Error(code))
          : original(...args),
      );
      await present("presentation", { active: false });
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
      expect(requests().filter((r) => r.op === "control")).toHaveLength(0);
      expect(sent()).toContainEqual(
        expect.objectContaining({ type: "stop", epoch: "lease" }),
      );
    },
  );
  it.each(["success", "failure"])(
    "ignores an old view-only restore %s while a new lease is restoring",
    async (outcome) => {
      await viewOnlyPip("android");
      const original = fixture.invoke.getMockImplementation()!;
      let finishOld!: () => void;
      let rejectNew!: (cause: Error) => void;
      let newAttempts = 0;
      let newPipAuthorized = false;
      fixture.invoke.mockImplementation((...args) => {
        const req = args[2][0];
        if (req.op === "start")
          return Promise.resolve(original(...args)).then((result) => ({
            ...result, lease: "lease-2",
          }));
        if (req.op === "presentation" && req.lease === "lease-2" && req.enabled)
          newPipAuthorized = true;
        if (req.op === "presentation" && !req.enabled) {
          if (req.lease === "lease")
            return new Promise((resolve, reject) => {
              finishOld = () => outcome === "success"
                ? resolve({}) : reject(new Error("DESKTOP_STOPPED"));
            });
          if (newPipAuthorized && ++newAttempts === 1)
            return new Promise((_resolve, reject) => { rejectNew = reject; });
        }
        return original(...args);
      });
      await browserPresentation("presentation", { active: false });
      fixture.status = "offline";
      await act(async () => root.render(<RemoteDesktopScreen />));
      fixture.status = "online";
      await act(async () => root.render(<RemoteDesktopScreen />));
      await browserPresentation("framePresented", { epoch: "lease-2" });
      await browserPresentation("pipCapability", { supported: true, epoch: "lease-2" });
      if (!button("smallWindow")) act(() => button("operations").click());
      await act(async () => button("smallWindow").click());
      await act(async () => button("smallWindow").click());
      expect(requests()).toContainEqual({
        op: "presentation", lease: "lease-2", enabled: true,
      });
      await browserPresentation("presentation", { active: true, epoch: "lease-2" });
      await browserPresentation("presentation", { active: false, epoch: "lease-2" });
      expect(newAttempts).toBe(1);
      const stops = requests().filter((r) => r.op === "stop").length;
      await act(async () => finishOld());
      await browserPresentation("presentation", { active: false, epoch: "lease-2" });
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(newAttempts).toBe(1);
      await act(async () => rejectNew(new Error("INVOKE_TIMEOUT")));
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(newAttempts).toBe(2);
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(stops);
      expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
      expect(requests().filter((r) => r.op === "control")).toHaveLength(0);
    },
  );
  it.each([false, true])("keeps Windows PiP inert and restores the previous input choice (view only: %s)", async (viewOnly) => {
    fixture.hostPlatform = "win32";
    await retainedViewer();
    const input = (sequence: number) => viewerMessage({
      type: "input",
      sequence,
      events: [true, false].map((down) => ({ kind: "button", button: 2, down, x: 0.5, y: 0.5 })),
    });
    await input(1);
    expect(fixture.nativeInput).not.toHaveBeenCalled();
    if (viewOnly) {
      act(() => button("operations").click());
      await act(async () => button("viewOnly").click());
    }
    await nativePresentation("presentation", { active: false });
    await input(2);
    expect(fixture.nativeInput.mock.calls.map(([message]) => (message as { sequence: number }).sequence))
      .toEqual(viewOnly ? [] : [2]);
    expect(requests().filter((r) => r.op === "input")).toEqual([]);
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });

  it("does not select view-only or label the viewer as view-only during actual PiP", async () => {
    await retainedViewer();
    expect(host.textContent).not.toContain("remoteDesktop.viewOnly");
    act(() => button("operations").click());
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
    expect(visibleInputHint()).toBe("remoteDesktop.controlUnavailableHint");
    await act(async () => button("viewOnly").click());
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("true");
    await nativePresentation("presentation", { active: false });
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("true");
    expect(visibleInputHint()).toBe("remoteDesktop.viewOnlyHint");
  });
  it.each([
    "INVOKE_TIMEOUT",
    "DESKTOP_INPUT_BUSY",
    "DESKTOP_INPUT_UNAVAILABLE",
    "refused",
  ])(
    "recovers fullscreen input on the existing heartbeat after %s",
    async (failure) => {
      await retainedViewer();
      const original = fixture.invoke.getMockImplementation()!;
      let attempts = 0;
      fixture.invoke.mockImplementation((...args) => {
        const req = args[2][0];
        if (req.op === "heartbeat")
          return Promise.resolve({ controlling: attempts > 1 });
        if (req.op === "control" && req.enabled && ++attempts === 1)
          return failure === "refused"
            ? Promise.resolve({ controlling: false })
            : Promise.reject(new Error(failure));
        return original(...args);
      });
      await nativePresentation("presentation", { active: false });
      expect(attempts).toBe(1);
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(attempts).toBe(2);
      expect(
        sent()
          .filter((m) => m.type === "control")
          .at(-1),
      ).toEqual({
        type: "control",
        enabled: true,
      });
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    },
  );
  it("does not recover input in PiP, but recovers in fullscreen without overriding view only", async () => {
    await retainedViewer();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "heartbeat"
        ? Promise.resolve({ controlling: false })
        : original(...args),
    );
    const controls = () =>
      requests().filter((r) => r.op === "control" && r.enabled).length;
    const before = controls();
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(controls()).toBe(before);
    act(() => button("operations").click());
    await act(async () => button("viewOnly").click());
    await nativePresentation("presentation", { active: false });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(controls()).toBeGreaterThan(before);
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("true");
    expect(
      sent()
        .filter((m) => m.type === "control")
        .at(-1)?.enabled,
    ).toBe(false);
  });
  it.each(["DESKTOP_STOPPED", "DESKTOP_ACCESSIBILITY_PERMISSION"])(
    "respects a terminal host refusal during fullscreen recovery: %s",
    async (code) => {
      await retainedViewer();
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "control"
          ? Promise.reject(new Error(code))
          : original(...args),
      );
      await nativePresentation("presentation", { active: false });
      const attempts = requests().filter((r) => r.op === "control").length;
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(requests().filter((r) => r.op === "control")).toHaveLength(
        attempts,
      );
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    },
  );
  it("serializes heartbeat recovery with a new Home transition and ignores its late reply after exit", async () => {
    await retainedViewer();
    const original = fixture.invoke.getMockImplementation()!;
    let attempts = 0;
    let finish!: (value: unknown) => void;
    fixture.invoke.mockImplementation((...args) => {
      const req = args[2][0];
      if (req.op === "heartbeat")
        return Promise.resolve({ controlling: false });
      if (req.op === "control" && req.enabled) {
        if (++attempts === 1)
          return Promise.reject(new Error("INVOKE_TIMEOUT"));
        return new Promise((resolve) => {
          finish = resolve;
        });
      }
      return original(...args);
    });
    await nativePresentation("presentation", { active: false });
    await act(async () => vi.advanceTimersByTimeAsync(9000));
    expect(attempts).toBe(2);
    const grants = () =>
      requests().filter((r) => r.op === "presentation" && r.enabled).length;
    const before = grants();
    await act(async () => {
      AppState.currentState = "inactive";
      fixture.appState!("inactive");
    });
    await nativePresentation("presentation", { active: true });
    expect(grants()).toBe(before);
    act(() => button("operations").click());
    await act(async () => button("disconnect").click());
    const messages = sent().length;
    await act(async () => finish({ controlling: true }));
    expect(grants()).toBe(before);
    expect(sent().slice(messages)).not.toContainEqual({
      type: "control",
      enabled: true,
    });
  });
  it("waits for actual PiP before navigating back and keeps the connection mounted", async () => {
    const viewer = await retainedViewer();
    await nativePresentation("presentation", { active: false });
    await act(async () => button("back").click());
    expect(viewer.onBack).not.toHaveBeenCalled();
    await nativePresentation("presentation", { active: true });
    expect(viewer.onBack).toHaveBeenCalledOnce();
    viewer.render(false);
    expect(host.querySelector('[data-native-inline="false"]')).not.toBeNull();
    expect(viewer.onVisibility).toHaveBeenLastCalledWith(false);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    await nativePresentation("presentationRestore");
    expect(viewer.onRestore).toHaveBeenCalledOnce();
    viewer.render(true);
    expect(host.querySelector('[data-native-inline="true"]')).not.toBeNull();
  });
  it("finishes delayed Back using the callback from its original route", async () => {
    const viewer = await retainedViewer();
    await nativePresentation("presentation", { active: false });
    await act(async () => button("back").click());
    const laterBack = vi.fn();
    act(() =>
      root.render(
        <RemoteDesktopSession
          deviceId="computer"
          deviceName="My Mac"
          focused={true}
          onBack={laterBack}
          onRestore={viewer.onRestore}
          onVisibility={viewer.onVisibility}
          onEnded={viewer.onEnded}
        />,
      ),
    );
    await nativePresentation("presentation", { active: true });
    expect(viewer.onBack).toHaveBeenCalledOnce();
    expect(laterBack).not.toHaveBeenCalled();
  });
  it("starts PiP on route blur before hiding and restores the route on system fullscreen", async () => {
    const viewer = await retainedViewer();
    await nativePresentation("presentation", { active: false });
    viewer.onVisibility.mockClear();
    await act(async () => viewer.render(false));
    expect(viewer.onVisibility).not.toHaveBeenCalledWith(false);
    await nativePresentation("presentation", { active: true });
    expect(viewer.onVisibility).toHaveBeenLastCalledWith(false);
    await nativePresentation("presentationRestore");
    expect(viewer.onRestore).toHaveBeenCalledOnce();
    expect(viewer.onVisibility).toHaveBeenLastCalledWith(true);
    viewer.render(true);
    await nativePresentation("presentation", { active: false });
    expect(fixture.pipEnabled).toBe(true);
    expect(viewer.onEnded).not.toHaveBeenCalled();
  });
  it("does not let a control toggle strand an in-flight PiP handoff", async () => {
    await retainedViewer();
    await nativePresentation("presentation", { active: false });
    act(() => button("operations").click());
    let finish!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "presentation"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : original(...args),
    );
    const before = requests().filter((r) => r.op === "control").length;
    await act(async () => button("back").click());
    await act(async () => button("viewOnly").click());
    expect(requests().filter((r) => r.op === "control")).toHaveLength(before);
    await act(async () => finish({}));
    await nativePresentation("presentation", { active: true });
    await nativePresentation("presentation", { active: false });
    expect(
      requests()
        .filter((r) => r.op === "control")
        .at(-1),
    ).toMatchObject({ enabled: true });
    act(() => button("operations").click());
    await act(async () => button("viewOnly").click());
    expect(requests().filter((r) => r.op === "control")).toHaveLength(
      before + 1,
    );
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("true");
  });
  it.each([true, false])(
    "restores the prior control choice (%s) when a Home gesture is cancelled during preparation",
    async (controlling) => {
      fixture.nativeMedia = true;
      act(() => root.render(<RemoteDesktopScreen />));
      await connect();
      await nativePresentation("pipCapability", { supported: true });
      act(() => button("operations").click());
      if (!controlling) await act(async () => button("viewOnly").click());
      await act(async () => button("smallWindow").click());
      const before = requests().filter((r) => r.op === "control").length;
      let finish!: (value: unknown) => void;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "presentation" && args[2][0].enabled
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : original(...args),
      );
      await act(async () => {
        AppState.currentState = "inactive";
        fixture.appState!("inactive");
      });
      await act(async () => {
        AppState.currentState = "active";
        fixture.appState!("active");
      });
      await act(async () => finish({}));
      expect(fixture.pipEnabled).toBe(true);
      expect(button("viewOnly").getAttribute("aria-selected")).toBe(
        String(!controlling),
      );
      expect(requests().filter((r) => r.op === "control")).toHaveLength(
        before + 1,
      );
      expect(
        sent().filter((m) => m.type === "presentation" && m.enabled),
      ).toHaveLength(0);
    },
  );
  it.each(["grant", "timeout"])(
    "keeps a cancelled foreground PiP start bounded until authorization: %s",
    async (outcome) => {
      fixture.nativeMedia = true;
      act(() => root.render(<RemoteDesktopScreen />));
      await connect();
      await nativePresentation("pipCapability", { supported: true });
      act(() => button("operations").click());
      await act(async () => button("smallWindow").click());
      let finish!: (value: unknown) => void;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "presentation" && args[2][0].enabled
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : original(...args),
      );
      await nativePresentation("presentationStarting");
      await act(async () => {
        AppState.currentState = "inactive";
        fixture.appState!("inactive");
      });
      await nativePresentation("presentation", { active: true });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
        AppState.currentState = "active";
        fixture.appState!("active");
      });
      await nativePresentation("presentation", { active: false });
      await nativePresentation("presentation", { active: false });
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
      if (outcome === "grant") await act(async () => finish({}));
      await act(async () => vi.advanceTimersByTimeAsync(1100));
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(
        outcome === "grant" ? 0 : 1,
      );
      expect(fixture.pipEnabled).toBe(true);
      if (outcome === "grant") {
        expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
      } else await act(async () => finish({}));
    },
  );
  it("ends a detached connection when PiP closes without clearing the option", async () => {
    const viewer = await retainedViewer();
    viewer.render(false);
    await nativePresentation("presentation", { active: false });
    expect(viewer.onEnded).toHaveBeenCalledOnce();
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
    expect(fixture.pipEnabled).toBe(true);
  });
  it.each(["smallWindow", "sound"])(
    "restores control when %s stops an active PiP window",
    async (action) => {
      fixture.systemAudio = true;
      await retainedViewer();
      const controls = requests().filter(
        (r) => r.op === "control" && r.enabled,
      ).length;
      act(() => button("operations").click());
      await act(async () => button(action).click());
      await nativePresentation("presentation", { active: false });
      expect(
        requests().filter((r) => r.op === "control" && r.enabled),
      ).toHaveLength(controls + 1);
      expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
    },
  );
  it.each([
    { outcome: "grant", canControl: true },
    { outcome: "timeout", canControl: true },
    { outcome: "grant", canControl: false },
    { outcome: "timeout", canControl: false },
  ])(
    "orders rapid Home entry after pending fullscreen restoration: $outcome, canControl=$canControl",
    async ({ outcome, canControl }) => {
      fixture.canControl = canControl;
      await retainedViewer();
      let finish!: (value: unknown) => void;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        (
          canControl
            ? args[2][0].op === "control" && args[2][0].enabled
            : args[2][0].op === "presentation" && !args[2][0].enabled
        )
          ? new Promise((resolve) => {
              finish = resolve;
            })
          : original(...args),
      );
      await nativePresentation("presentation", { active: false });
      const grants = () =>
        requests().filter((r) => r.op === "presentation" && r.enabled).length;
      const before = grants();
      await act(async () => {
        AppState.currentState = "inactive";
        fixture.appState!("inactive");
        AppState.currentState = "background";
        fixture.appState!("background");
      });
      await nativePresentation("presentation", { active: true });
      expect(grants()).toBe(before);
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
      if (outcome === "timeout") {
        await act(async () => vi.advanceTimersByTimeAsync(4100));
        expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
      }
      await act(async () => finish({ controlling: true }));
      expect(grants()).toBe(before + (outcome === "grant" ? 1 : 0));
      await act(async () => vi.advanceTimersByTimeAsync(4100));
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(
        outcome === "grant" ? 0 : 1,
      );
    },
  );
  it.each([true, false])(
    "restores fullscreen mode after an overlapping sound change, canControl=%s",
    async (canControl) => {
      fixture.canControl = canControl;
      fixture.systemAudio = true;
      await retainedViewer();
      const original = fixture.invoke.getMockImplementation()!;
      let finish!: () => void;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "presentation" && !args[2][0].enabled
          ? new Promise((resolve) => {
              finish = () => resolve({});
            })
          : original(...args),
      );
      act(() => button("operations").click());
      await act(async () => button("sound").click());
      const restores = () =>
        requests().filter((r) =>
          canControl
            ? r.op === "control" && r.enabled
            : r.op === "presentation" && !r.enabled,
        ).length;
      const before = restores();
      await nativePresentation("presentation", { active: false });
      expect(restores()).toBe(before);
      await act(async () => finish());
      expect(restores()).toBe(before + 1);
      expect(visibleInputHint()).toBe(
        canControl
          ? "remoteDesktop.touchHint"
          : "remoteDesktop.controlUnavailableHint",
      );
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    },
  );
  it("preserves authorized native media while fullscreen signaling reconnects", async () => {
    const viewer = await retainedViewer();
    const controls = requests().filter((r) => r.op === "control").length;
    const authorizations = requests().filter(
      (r) => r.op === "presentation" && r.enabled,
    ).length;
    fixture.status = "offline";
    viewer.render(true);
    await nativePresentation("presentation", { active: false });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(requests().filter((r) => r.op === "control")).toHaveLength(controls);
    const beforeReentry = sent().length;
    await act(async () => {
      AppState.currentState = "inactive";
      fixture.appState!("inactive");
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    await nativePresentation("presentation", { active: true });
    expect(sent().slice(beforeReentry)).toContainEqual(
      expect.objectContaining({ type: "pipPolicy", authorized: true }),
    );
    expect(
      requests().filter((r) => r.op === "presentation" && r.enabled),
    ).toHaveLength(authorizations);
    await act(async () => {
      AppState.currentState = "active";
      fixture.appState!("active");
    });
    await nativePresentation("presentation", { active: false });
    fixture.status = "online";
    await act(async () => viewer.render(true));
    expect(requests().filter((r) => r.op === "control")).toHaveLength(
      controls + 1,
    );
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    act(() => button("operations").click());
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
  });

  it("revokes cached presentation permission when disabled during signaling recovery", async () => {
    const viewer = await retainedViewer();
    fixture.status = "offline";
    viewer.render(true);
    await nativePresentation("presentation", { active: false });
    act(() => button("operations").click());
    await act(async () => button("smallWindow").click());
    const beforeBackground = sent().length;
    await act(async () => {
      AppState.currentState = "inactive";
      fixture.appState!("inactive");
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
    expect(
      sent()
        .slice(beforeBackground)
        .some((m) => m.type === "pipPolicy" && m.authorized),
    ).toBe(false);
  });

  it("does not restore control from a preparation reply after disconnect", async () => {
    await retainedViewer();
    await nativePresentation("presentation", { active: false });
    act(() => button("operations").click());
    let finish!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "presentation" && args[2][0].enabled
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : original(...args),
    );
    await act(async () => {
      AppState.currentState = "inactive";
      fixture.appState!("inactive");
    });
    await act(async () => button("disconnect").click());
    const controls = requests().filter((r) => r.op === "control").length;
    await act(async () => finish({}));
    expect(requests().filter((r) => r.op === "control")).toHaveLength(controls);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
  });
  it("explicit disconnect still ends an enabled PiP connection", async () => {
    const viewer = await retainedViewer();
    act(() => button("operations").click());
    await act(async () => button("disconnect").click());
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
    expect(viewer.onBack).toHaveBeenCalledOnce();
    expect(fixture.pipEnabled).toBe(true);
  });
  it("keeps a bounded Home transition while waiting for view-only authorization", async () => {
    await retainedViewer();
    await nativePresentation("presentation", { active: false });
    act(() => button("operations").click());
    await act(async () => button("viewOnly").click());
    let finish!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "presentation"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : original(...args),
    );
    await act(async () => {
      AppState.currentState = "inactive";
      fixture.appState!("inactive");
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(sent()).toContainEqual(
      expect.objectContaining({ type: "pipPolicy", preparing: true }),
    );
    await act(async () => finish({}));
    await nativePresentation("presentation", { active: true });
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });
  it("routes only the chosen ICE group to native and stops the exact old native lease on pause", async () => {
    fixture.nativeMedia = fixture.trickleIce = fixture.iceRegion = true;
    const iceServers = [0, 1, 2, 3].map(i => ({
      urls: [`turns:node${i}.example.test:5349?transport=tcp`], username: "unit", credential: "placeholder",
    }));
    fixture.apiFetch.mockResolvedValue({
      iceServers, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      iceServerGroups: [{ region: "east", indexes: [0, 1] }, { region: "west", indexes: [2, 3] }],
    });
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(fixture.nativeReceive).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "init",
        epoch: "lease",
        net: expect.objectContaining({
          iceConfigMs: 8_000,
          iceConfigBridgeMs: 500,
        }),
      }),
    );
    await act(async () =>
      fixture.nativeMessage!({
        nativeEvent: {
          data: JSON.stringify({
            type: "iceConfig",
            epoch: "lease",
            attemptId: "native-1",
          }),
        },
      }),
    );
    expect(fixture.nativeReceive).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "iceConfig",
        epoch: "lease",
        attemptId: "native-1",
        iceServers: iceServers.slice(0, 2),
      }),
    );
    expect(fixture.apiFetch).toHaveBeenCalledWith(
      "/api/device-link/ice-servers?peerDeviceId=computer",
      expect.objectContaining({ timeoutMs: 8_000 }),
    );
    expect(fixture.apiFetch).toHaveBeenCalledTimes(1);
    expect(sent().some(message => message.type === "iceConfig")).toBe(false);
    act(() => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    expect(fixture.nativeReceive).toHaveBeenCalledWith(
      expect.objectContaining({ type: "stop", epoch: "lease" }),
    );
  });

  it("switches connectionRoute between relay and direct, persists per device, and keeps the lease", async () => {
    fixture.trickleIce = fixture.iceRegion = fixture.iceTransportPolicy = true;
    const iceServers = [
      {
        urls: ["turns:sg.example.test:5349?transport=tcp"],
        username: "unit",
        credential: "placeholder",
      },
    ];
    fixture.apiFetch.mockResolvedValue({
      iceServers,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      iceServerGroups: [{ region: "sg", indexes: [0], iceTransportPolicy: "all" }],
    });
    await connect();
    await act(async () => {
      fixture.message!({
        nativeEvent: { data: JSON.stringify({ type: "iceConfig", epoch: "lease", attemptId: "1" }) },
      });
    });
    await act(async () => {
      fixture.message!({
        nativeEvent: { data: JSON.stringify({ type: "streaming", epoch: "lease", attemptId: "1" }) },
      });
    });
    act(() => button("operations").click());
    act(() => button("displaySettings").click());
    const routeButtons = () =>
      Array.from(
        host.querySelectorAll<HTMLButtonElement>(
          '[data-testid="remoteDesktop.connectionRouteControl"] button',
        ),
      );
    expect(routeButtons()).toHaveLength(4);
    fixture.apiFetch.mockClear();
    fixture.post.mockClear();
    fixture.invoke.mockClear();

    await act(async () => routeButtons()[3]!.click());
    expect(await AsyncStorage.getItem("cindy.mobile.remote-desktop.route.v1.computer")).toBe(
      "relay",
    );
    expect(sent()).toContainEqual(expect.objectContaining({ type: "videoSettings" }));
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);

    await act(async () => {
      fixture.message!({
        nativeEvent: { data: JSON.stringify({ type: "iceConfig", epoch: "lease", attemptId: "2" }) },
      });
    });
    expect(sent().findLast((m) => m.type === "iceConfig")).toMatchObject({
      type: "iceConfig",
      attemptId: "2",
      iceTransportPolicy: "relay",
      iceServers,
    });
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "offer", epoch: "lease", attemptId: "2", sdp: "offer-2" }),
        },
      });
    });
    expect(requests().findLast((r) => r.op === "offer")).toMatchObject({
      op: "offer",
      iceRegion: "sg",
      iceRoute: "relay",
    });
    await act(async () => {
      fixture.message!({
        nativeEvent: { data: JSON.stringify({ type: "streaming", epoch: "lease", attemptId: "2" }) },
      });
    });

    fixture.apiFetch.mockClear();
    fixture.post.mockClear();
    fixture.invoke.mockClear();
    await act(async () => routeButtons()[2]!.click());
    expect(await AsyncStorage.getItem("cindy.mobile.remote-desktop.route.v1.computer")).toBe(
      "direct",
    );
    await act(async () => {
      fixture.message!({
        nativeEvent: { data: JSON.stringify({ type: "iceConfig", epoch: "lease", attemptId: "3" }) },
      });
    });
    expect(fixture.apiFetch).not.toHaveBeenCalled();
    const directIceConfig = sent().findLast((m) => m.type === "iceConfig");
    expect(directIceConfig).toMatchObject({ type: "iceConfig", attemptId: "3" });
    expect(directIceConfig).not.toHaveProperty("iceTransportPolicy");
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "offer", epoch: "lease", attemptId: "3", sdp: "offer-3" }),
        },
      });
    });
    const directOffer = requests().findLast((r) => r.op === "offer");
    expect(directOffer).toMatchObject({ op: "offer", iceRoute: "direct" });
    expect(directOffer).not.toHaveProperty("iceRegion");
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });

  const offerRoute = async (attemptId: string) => {
    await viewerMessage({ type: "iceConfig", attemptId });
    await viewerMessage({ type: "offer", attemptId, sdp: `offer-${attemptId}` });
    return (requests().findLast((r) => r.op === "offer") as { iceRoute?: string } | undefined)
      ?.iceRoute;
  };

  const routeKey = "cindy.mobile.remote-desktop.route.v1.computer";
  const connectWithRoute = async (route: "auto" | "preferDirect" | "direct", native = false, supported = true) => {
    fixture.trickleIce = fixture.iceRegion = true;
    fixture.iceTransportPolicy = supported;
    fixture.nativeMedia = native;
    fixture.apiFetch.mockResolvedValue({
      iceServers: [{
        urls: ["turn:sg.example.test:3478?transport=udp", "turn:sg.example.test:3478?transport=tcp"],
        username: "unit",
        credential: "placeholder",
      }],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      iceServerGroups: [{ region: "sg", indexes: [0], iceTransportPolicy: "all" }],
    });
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "offer") return { sdp: "answer" };
      if (request.op === "frame") return { jpeg: "a".repeat(4000) };
      return original(...args);
    });
    await AsyncStorage.setItem(routeKey, route);
    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
  };

  const routeButtons = () => host.querySelectorAll<HTMLButtonElement>(
    '[data-testid="remoteDesktop.connectionRouteControl"] button',
  );

  it.each([false, true])("isolates a previous relay attempt during a route change (answer pending=%s)", async (pending) => {
    await connectWithRoute("preferDirect");
    expect(await offerRoute("initial")).toBe("direct");
    await viewerMessage({ type: "streaming", attemptId: "initial" });
    act(() => button("operations").click());
    act(() => button("displaySettings").click());
    await act(async () => routeButtons()[3]!.click());
    const original = fixture.invoke.getMockImplementation()!;
    let finish!: () => void;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (pending && request.op === "offer" && request.attemptId === "old")
        return new Promise((resolve) => { finish = () => resolve({ sdp: "answer" }); });
      return original(...args);
    });
    expect(await offerRoute("old")).toBe("relay");
    await act(async () => routeButtons()[1]!.click());
    if (pending) await act(async () => finish());
    const answer = sent().findLast((m) => m.type === "answer" && m.attemptId === "old");
    expect(answer).toMatchObject({ sdp: "answer" });
    expect(answer).not.toHaveProperty("directConnectMs");
    await viewerMessage({ type: "ice", attemptId: "old", exchangeId: 1, candidates: [], after: 0 });
    await viewerMessage({ type: "fallback", attemptId: "old", reason: "transport" });
    expect(await offerRoute("fresh")).toBe("direct");
    expect(sent().findLast((m) => m.type === "answer")).toMatchObject({
      attemptId: "fresh", directConnectMs: 4000,
    });
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });

  it("blocks stored direct-only video on legacy hosts until Auto is explicitly selected", async () => {
    await connectWithRoute("direct", false, false);
    await offerRoute("legacy");
    expect(requests().some((r) => r.op === "offer")).toBe(false);
    expect(fixture.apiFetch).not.toHaveBeenCalled();
    expect(sent().findLast((m) => m.type === "fallback")).toMatchObject({
      attemptId: "legacy", retry: false,
    });
    expect(host.textContent).toContain("remoteDesktop.directUnsupported");
    expect(await AsyncStorage.getItem(routeKey)).toBe("direct");
    await act(async () => button("switchToAuto").click());
    expect(await offerRoute("auto")).toBeUndefined();
    expect(requests().findLast((r) => r.op === "offer")).toMatchObject({ attemptId: "auto" });
    expect(fixture.apiFetch).toHaveBeenCalledOnce();
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(host.textContent).not.toContain("remoteDesktop.directUnsupported");
  });

  it("makes the effective Auto route explicit and disables direct choices on legacy hosts", async () => {
    await connectWithRoute("preferDirect", false, false);
    expect(await offerRoute("legacy")).toBeUndefined();
    expect(sent().findLast((m) => m.type === "iceConfig")).toMatchObject({
      iceServers: [{ urls: expect.arrayContaining(["turn:sg.example.test:3478?transport=tcp"]) }],
    });
    act(() => button("operations").click());
    act(() => button("displaySettings").click());
    expect([...routeButtons()].map((b) => b.disabled)).toEqual([false, true, true, false]);
    expect(host.textContent).toContain("remoteDesktop.directLegacyHint");
    expect(await AsyncStorage.getItem(routeKey)).toBe("preferDirect");
  });

  it.each([false, true])("moves preferred direct video to a relay on the same lease (native=%s)", async (native) => {
    fixture.linkReading = { path: "relay", transport: "udp", rttMs: 26 };
    await connectWithRoute("preferDirect", native);
    const emit = (data: object) => native ? act(async () => {
      fixture.nativeMessage!({ nativeEvent: { data: JSON.stringify({ epoch: "lease", ...data }) } });
    }) : viewerMessage(data);
    const latest = (type: string) => (native
      ? fixture.nativeReceive.mock.calls.map(([message]) => message as Record<string, any>)
      : sent()).findLast((message) => message.type === type);
    const start = async (attemptId: string) => {
      await emit({ type: "iceConfig", attemptId });
      await emit({ type: "offer", attemptId, sdp: "offer" });
      return requests().findLast((request) => request.op === "offer");
    };
    expect(await start("initial")).toMatchObject({ iceRoute: "direct" });
    expect(latest("answer")).toMatchObject({ directConnectMs: 4000 });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(sent().findLast((m) => m.type === "networkStatus")?.text).toContain("remoteDesktop.screenshotRelay");
    await emit({ type: "fallback", attemptId: "initial", reason: "connect-timeout" });
    expect(sent().findLast((m) => m.type === "networkStatus")?.text).toContain("remoteDesktop.screenshotRelay");
    expect(await start("backup")).toMatchObject({ iceRoute: "relay", iceRegion: "sg" });
    expect(latest("iceConfig")).toMatchObject({
      iceTransportPolicy: "relay",
      iceServers: [{ urls: ["turn:sg.example.test:3478?transport=udp"] }],
    });
    expect(latest("answer")).not.toHaveProperty("directConnectMs");
    expect(fixture.apiFetch).toHaveBeenCalledTimes(1);
    await emit({ type: "streaming", attemptId: "backup" });
    await emit({ type: "fallback", attemptId: "initial", reason: "connect-timeout" });
    expect(host.textContent).not.toContain("remoteDesktop.directFailed");
    expect(await AsyncStorage.getItem(routeKey)).toBe("preferDirect");
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().some((r) => r.op === "stop")).toBe(false);
  });

  it.each([false, true])("moves Auto to a relay and says why after two direct attempts without a picture (native=%s)", async (native) => {
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    const recorded: StructuredDiagnosticEventInput[] = [];
    setStructuredDiagnosticSink((event) => void recorded.push(event));
    try {
      await connectWithRoute("auto", native);
      const emit = (data: object) => native ? act(async () => {
        fixture.nativeMessage!({ nativeEvent: { data: JSON.stringify({ epoch: "lease", ...data }) } });
      }) : viewerMessage(data);
      const start = async (attemptId: string) => {
        await emit({ type: "iceConfig", attemptId });
        await emit({ type: "offer", attemptId, sdp: "offer" });
        return requests().findLast((request) => request.op === "offer")?.iceRoute;
      };
      expect(await start("one")).toBe("direct");
      await emit({ type: "network", attemptId: "one", transport: "direct", bytesPerSecond: 0, decodedFps: 0 });
      await emit({ type: "fallback", attemptId: "one", reason: "first-frame-timeout" });
      expect(await start("two")).toBe("direct");
      await emit({ type: "network", attemptId: "two", transport: "direct", bytesPerSecond: 800, decodedFps: 0 });
      await emit({ type: "fallback", attemptId: "two", reason: "first-frame-timeout" });
      expect(await start("three")).toBe("relay");
      await emit({ type: "streaming", attemptId: "three" });
      expect(recorded.filter((event) => event.code === "RTC_MEDIA_FALLBACK").map((event) => event.meta)).toEqual([
        expect.objectContaining({ reason: "first-frame-timeout", channel: "direct", phase: "not-growing" }),
        expect.objectContaining({ reason: "first-frame-timeout", channel: "direct", phase: "receiving" }),
      ]);
      expect(host.textContent).not.toContain("remoteDesktop.directFailed");
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    } finally {
      setStructuredDiagnosticSink(null);
    }
  });

  it("uses relay on the next attempt after two silent samples and an automatic first-frame timeout", async () => {
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    await connectWithRoute("auto");
    const offer = async (attemptId: string) => {
      await viewerMessage({ type: "iceConfig", attemptId });
      await viewerMessage({ type: "offer", attemptId, sdp: "offer" });
      return requests().findLast(r => r.op === "offer")?.iceRoute;
    };
    expect(await offer("silent")).toBe("direct");
    for (let i = 0; i < 2; i++)
      await viewerMessage({ type: "network", attemptId: "silent", transport: "direct", bytesPerSecond: 0, decodedFps: 0 });
    await viewerMessage({ type: "fallback", attemptId: "silent", reason: "first-frame-timeout" });
    expect(await offer("relay")).toBe("relay");
    expect(requests().filter(r => r.op === "start")).toHaveLength(1);
  });

  it("stays direct when a picture was shown between two missing first frames", async () => {
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    await connectWithRoute("auto");
    const start = async (attemptId: string) => {
      await viewerMessage({ type: "iceConfig", attemptId });
      await viewerMessage({ type: "offer", attemptId, sdp: "offer" });
      return requests().findLast((request) => request.op === "offer")?.iceRoute;
    };
    expect(await start("one")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "one", reason: "first-frame-timeout" });
    expect(await start("two")).toBe("direct");
    await viewerMessage({ type: "streaming", attemptId: "two" });
    expect(await start("three")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "three", reason: "first-frame-timeout" });
    expect(await start("four")).toBe("direct");
  });

  it("does not reuse first frame evidence after the viewer reloads", async () => {
    const recorded: StructuredDiagnosticEventInput[] = [];
    setStructuredDiagnosticSink((event) => void recorded.push(event));
    try {
      await connectWithRoute("preferDirect");
      await viewerMessage({ type: "iceConfig", attemptId: "1" });
      await viewerMessage({ type: "network", attemptId: "1", transport: "direct", bytesPerSecond: 800, decodedFps: 0 });
      act(() => fixture.crashed!());
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      await connect();
      await viewerMessage({ type: "iceConfig", attemptId: "1" });
      await viewerMessage({ type: "fallback", attemptId: "1", reason: "first-frame-timeout" });
      expect(recorded.filter((event) => event.code === "RTC_MEDIA_FALLBACK").map((event) => event.meta)).toEqual([
        expect.objectContaining({ reason: "first-frame-timeout", channel: "unknown", phase: "unknown" }),
      ]);
    } finally {
      setStructuredDiagnosticSink(null);
    }
  });

  it("shows screenshots while rebuilding an active native video route", async () => {
    await connectWithRoute("preferDirect", true);
    const emit = (type: string) => act(async () => {
      fixture.nativeMessage!({ nativeEvent: { data: JSON.stringify({
        type, epoch: "lease", attemptId: "initial", sdp: "offer",
      }) } });
    });
    await emit("iceConfig");
    await emit("offer");
    await emit("streaming");
    expect(sent().findLast((m) => m.type === "nativeVideo")).toMatchObject({ active: true });
    act(() => button("operations").click());
    act(() => button("displaySettings").click());
    await act(async () => routeButtons()[3]!.click());
    expect(sent().findLast((m) => m.type === "nativeVideo")).toMatchObject({ active: false });
    expect(requests().some((r) => r.op === "stop")).toBe(false);
  });

  it("probes direct again on a new lease after returning from a relayed session", async () => {
    await connectWithRoute("preferDirect");
    expect(await offerRoute("initial")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "initial", reason: "connect-timeout" });
    expect(await offerRoute("relay")).toBe("relay");
    await viewerMessage({ type: "streaming", attemptId: "relay" });
    await act(async () => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    await act(async () => {
      AppState.currentState = "active";
      fixture.appState!("active");
    });
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
    expect(await offerRoute("returned")).toBe("direct");
  });

  it("restores all relay transports after an unsuccessful UDP attempt", async () => {
    await connectWithRoute("preferDirect");
    expect(await offerRoute("one")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "one", reason: "transport" });
    expect(await offerRoute("two")).toBe("relay");
    await viewerMessage({ type: "fallback", attemptId: "two", reason: "connect-timeout" });
    expect(await offerRoute("three")).toBe("relay");
    expect(sent().findLast((m) => m.type === "iceConfig")).toMatchObject({
      iceTransportPolicy: "relay",
      iceServers: [{
        urls: ["turn:sg.example.test:3478?transport=udp", "turn:sg.example.test:3478?transport=tcp"],
      }],
    });
  });

  it("keeps a TCP-only relay when UDP is unavailable", async () => {
    fixture.trickleIce = fixture.iceTransportPolicy = true;
    fixture.apiFetch.mockResolvedValue({
      iceServers: [{
        urls: ["turns:edge.example.test:5349?transport=tcp"],
        username: "unit",
        credential: "placeholder",
      }],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    await connect();
    act(() => button("operations").click());
    act(() => button("displaySettings").click());
    const prefer = host.querySelectorAll<HTMLButtonElement>(
      '[data-testid="remoteDesktop.connectionRouteControl"] button',
    )[1]!;
    await act(async () => prefer.click());
    expect(await AsyncStorage.getItem(routeKey)).toBe("preferDirect");
    expect(await offerRoute("one")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "one", reason: "connect-timeout" });
    expect(await offerRoute("two")).toBe("relay");
    expect(sent().findLast((m) => m.type === "iceConfig")).toMatchObject({
      iceTransportPolicy: "relay",
      iceServers: [{ urls: ["turns:edge.example.test:5349?transport=tcp"] }],
    });
  });

  it("honors stored direct-only, then switches to Auto without a second direct probe or lease", async () => {
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    await connectWithRoute("direct");
    expect(await offerRoute("one")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "one", reason: "connect-timeout" });
    expect(host.textContent).toContain("remoteDesktop.directFailed");
    expect(await offerRoute("two")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "two", reason: "connect-timeout" });
    expect(fixture.apiFetch).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(routeKey)).toBe("direct");
    await act(async () => button("switchToAuto").click());
    expect(sent().filter((m) => m.type === "videoSettings")).toHaveLength(1);
    expect(await AsyncStorage.getItem(routeKey)).toBeNull();
    expect(await offerRoute("three")).toBeUndefined();
    expect(fixture.apiFetch).toHaveBeenCalledTimes(1);
    expect(sent().findLast((m) => m.type === "answer")).not.toHaveProperty("directConnectMs");
    await viewerMessage({ type: "streaming", attemptId: "three" });
    expect(host.textContent).not.toContain("remoteDesktop.directFailed");
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().some((r) => r.op === "stop")).toBe(false);
  });

  it("does not diagnose capture waits or stale attempts as a direct failure", async () => {
    await connectWithRoute("direct");
    expect(await offerRoute("current")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "old", reason: "connect-timeout" });
    await viewerMessage({ type: "fallback", attemptId: "current", reason: "capture-pending" });
    expect(host.textContent).not.toContain("remoteDesktop.directFailed");
    expect(fixture.apiFetch).not.toHaveBeenCalled();
  });

  it("shortens only the automatic direct attempt when the same session already has a usable relay", async () => {
    fixture.trickleIce = fixture.iceTransportPolicy = true;
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    fixture.apiFetch.mockResolvedValue({
      iceServers: [{ urls: ["turns:sg.example.test:5349?transport=tcp"], username: "unit", credential: "placeholder" }],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    await connect();
    expect(await offerRoute("1")).toBe("direct");
    const answer = sent().findLast((m) => m.type === "answer");
    expect(answer).toMatchObject({ attemptId: "1", directFallbackReady: true, relayAfterDirect: true });
    expect(answer).not.toHaveProperty("directConnectMs");
    await viewerMessage({ type: "fallback", attemptId: "1", reason: "connect-timeout" });
    expect(await offerRoute("2")).toBeUndefined();
    expect(sent().findLast((m) => m.type === "answer")).not.toHaveProperty("directFallbackReady");
    expect(fixture.apiFetch).toHaveBeenCalledTimes(1);
  });

  it("tries direct video first while the device link is direct and lets the service choose after it fails", async () => {
    fixture.trickleIce = fixture.iceTransportPolicy = true;
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    await connect();
    expect(await offerRoute("1")).toBe("direct");
    const answer = sent().findLast((m) => m.type === "answer");
    expect(answer).not.toHaveProperty("directFallbackReady");
    expect(answer).not.toHaveProperty("directConnectMs");
    await viewerMessage({ type: "fallback", attemptId: "1", reason: "connect-timeout" });
    expect(await offerRoute("2")).toBeUndefined();
    await viewerMessage({ type: "fallback", attemptId: "2", reason: "connect-timeout" });
    expect(await offerRoute("3")).not.toBe("direct");
  });

  it.each([
    ["ios", 2000],
    ["ios", 20000],
    ["android", 2000],
    ["android", 20000],
  ] as const)("%s reuses a fresh direct video path after %i ms in the background", async (platform, elapsed) => {
    fixture.platform = platform;
    fixture.trickleIce = fixture.iceTransportPolicy = true;
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    await connect();
    expect(await offerRoute("1")).toBe("direct");
    await viewerMessage({ type: "streaming", attemptId: "1" });
    await viewerMessage({ type: "network", transport: "direct", attemptId: "1" });
    await act(async () => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    fixture.linkReading = { path: "relay", transport: "udp", rttMs: 30 };
    await act(async () => vi.advanceTimersByTimeAsync(elapsed));
    await act(async () => {
      AppState.currentState = "active";
      fixture.appState!("active");
    });
    expect(await offerRoute("2")).toBe(elapsed === 2000 ? "direct" : undefined);
    await viewerMessage({ type: "fallback", attemptId: "2", reason: "connect-timeout" });
    expect(await offerRoute("3")).toBe(elapsed === 2000 ? undefined : "all");
  });

  it("counts a direct Device Link connection and ignores a relayed link or an old computer", async () => {
    fixture.trickleIce = fixture.iceTransportPolicy = true;
    fixture.linkReading = { path: "deviceLink", transport: "webrtc", rttMs: 6 };
    await connect();
    expect(await offerRoute("1")).toBe("direct");
    act(() => root.unmount());
    fixture.invoke.mockClear();
    fixture.linkReading = { path: "relay", transport: "udp", rttMs: 480 };
    root = createRoot(host);
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(await offerRoute("2")).toBeUndefined();
    act(() => root.unmount());
    fixture.invoke.mockClear();
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    fixture.iceTransportPolicy = false;
    root = createRoot(host);
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(await offerRoute("3")).toBeUndefined();
  });

  it("keeps the relay the user picked even while the device link is direct", async () => {
    fixture.trickleIce = fixture.iceTransportPolicy = true;
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    await AsyncStorage.setItem("cindy.mobile.remote-desktop.route.v1.computer", "relay");
    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(<RemoteDesktopScreen />));
    await act(async () => {});
    await connect();
    expect(await offerRoute("1")).not.toBe("direct");
    await AsyncStorage.removeItem("cindy.mobile.remote-desktop.route.v1.computer");
  });

  it("keeps trying direct while the computer waits for screen recording, and again after retry", async () => {
    fixture.trickleIce = fixture.iceTransportPolicy = true;
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    await connect();
    expect(await offerRoute("1")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "1", reason: "capture-pending" });
    expect(await offerRoute("2")).toBe("direct");
    await viewerMessage({ type: "fallback", attemptId: "2", reason: "transport" });
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      if (args[2][0].op === "offer") throw new Error("DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED");
      return original(...args);
    });
    expect(await offerRoute("3")).toBeUndefined();
    expect(button("connect")).not.toBeNull();
    fixture.invoke.mockImplementation(original);
    await act(async () => button("connect").click());
    await connect();
    expect(await offerRoute("4")).toBe("direct");
  });

  it.each([
    { refusal: "DESKTOP_CAPTURE_PENDING", reason: "host", nextRoute: "direct" },
    { refusal: "DESKTOP_CAPTURE_PENDING", reason: "capture-pending", nextRoute: "direct" },
    { refusal: "DESKTOP_CAPTURE_PENDING", reason: "connect-timeout", nextRoute: undefined },
    { refusal: "DESKTOP_VIDEO_TIMEOUT", reason: "host", nextRoute: undefined },
  ])("keeps the correct native video route after $refusal and $reason", async ({ refusal, reason, nextRoute }) => {
    fixture.nativeMedia = fixture.trickleIce = fixture.iceTransportPolicy = true;
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "offer" && request.attemptId === "native-1") throw new Error(refusal);
      return original(...args);
    });
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    const emitNative = (message: object) => act(async () => {
      fixture.nativeMessage!({ nativeEvent: { data: JSON.stringify({ epoch: "lease", ...message }) } });
    });
    const nativeOfferRoute = async (attemptId: string) => {
      await emitNative({ type: "iceConfig", attemptId });
      await emitNative({ type: "offer", attemptId, sdp: "offer" });
      const offer = requests().findLast((request) => request.op === "offer" && request.attemptId === attemptId);
      expect(offer).toBeDefined();
      return offer?.iceRoute;
    };
    expect(await nativeOfferRoute("native-1")).toBe("direct");
    expect(fixture.nativeReceive).toHaveBeenCalledWith(expect.objectContaining({
      type: "fallback", epoch: "lease", attemptId: "native-1", retry: true,
      capturePending: refusal === "DESKTOP_CAPTURE_PENDING",
    }));
    await emitNative({ type: "fallback", attemptId: "native-1", reason, retry: true });
    expect(await nativeOfferRoute("native-2")).toBe(nextRoute);
    await emitNative({ type: "fallback", attemptId: "native-2", reason: "host", retry: true });
    expect(await nativeOfferRoute("native-3")).toBeUndefined();
  });

  it("sends a direct offer refused within two seconds once more after 0.6s", async () => {
    fixture.trickleIce = fixture.iceTransportPolicy = true;
    fixture.linkReading = { path: "direct", transport: "udp", rttMs: 6 };
    const original = fixture.invoke.getMockImplementation()!;
    let offers = 0;
    fixture.invoke.mockImplementation(async (...args) => {
      if (args[2][0].op === "offer" && ++offers === 1) throw new Error("DESKTOP_VIDEO_BUSY");
      return original(...args);
    });
    await connect();
    expect(await offerRoute("1")).toBe("direct");
    expect(requests().filter((r) => r.op === "offer")).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    const sentOffers = requests().filter((r) => r.op === "offer");
    expect(sentOffers).toHaveLength(2);
    expect(sentOffers[1]).toEqual(sentOffers[0]);
    expect(sent().filter((m) => m.type === "fallback" && m.attemptId === "1")).toEqual([]);
    expect(sent()).toContainEqual(expect.objectContaining({ type: "answer", attemptId: "1" }));
  });

  it("starts connecting immediately when connectionRoute finishes loading last", async () => {
    act(() => root.unmount());
    root = createRoot(host);
    let resolveRoute!: (value: string | null) => void;
    const originalGetItem = storage.getItem;
    const getItemSpy = vi
      .spyOn(storage, "getItem")
      .mockImplementation((key: string) =>
        key === "cindy.mobile.remote-desktop.route.v1.computer"
          ? new Promise<string | null>((resolve) => {
              resolveRoute = resolve;
            })
          : originalGetItem(key),
      );
    try {
      fixture.invoke.mockClear();
      act(() => root.render(<RemoteDesktopScreen />));
      await act(async () => {
        fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
      });
      expect(requests().filter((r) => r.op === "capabilities")).toHaveLength(0);
      await act(async () => {
        resolveRoute("direct");
      });
      expect(requests().filter((r) => r.op === "capabilities")).toHaveLength(1);
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    } finally {
      getItemSpy.mockRestore();
    }
  });

  describe("control requests over the media channel", () => {
    const withChannel = (enabled: boolean, signalingContinuity = false) => {
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const result = await original(...args);
        return args[2][0].op === "capabilities" && enabled
          ? { ...(result as object), channelRequests: true, signalingContinuity }
          : result;
      });
    };
    const viewer = (message: object) =>
      act(async () =>
        fixture.message!({
          nativeEvent: { data: JSON.stringify({ epoch: "lease", ...message }) },
        }),
      );
    const live = async () => {
      await connect();
      await viewer({ type: "streaming" });
      act(() => button("operations").click());
      fixture.invoke.mockClear();
      fixture.post.mockClear();
    };
    const relayedControl = () => requests().filter((r) => r.op === "control");
    const release = () => viewer({ type: "inputOverflow" });
    const channelRequest = () =>
      sent().findLast((m) => m.type === "channelRequest");

    it("retries a missing media heartbeat reply before the 12s host deadline", async () => {
      withChannel(true, true);
      await live();
      fixture.status = "offline";
      await act(async () => root.render(<RemoteDesktopScreen />));
      await act(async () => vi.advanceTimersByTimeAsync(9000));
      const heartbeats = sent().filter((m) => m.type === "channelRequest" && m.request.op === "heartbeat");
      expect(heartbeats).toHaveLength(2);
      expect(heartbeats[0].id).not.toBe(heartbeats[1].id);
      await viewer({ type: "channelReply", id: heartbeats[1].id, ok: true, result: { controlling: true } });
      expect(requests().some((r) => r.op === "stop")).toBe(false);
    });

    it.each(["fallback", "DESKTOP_LEASE_EXPIRED"])("stops retained media on %s during signaling loss", async (reason) => {
      withChannel(true, true);
      await live();
      fixture.status = "offline";
      await act(async () => root.render(<RemoteDesktopScreen />));
      expect(requests().some((r) => r.op === "stop")).toBe(false);
      if (reason === "fallback") await viewer({ type: "fallback", reason: "failed" });
      else {
        await act(async () => vi.advanceTimersByTimeAsync(3000));
        const heartbeat = sent().findLast((m) => m.type === "channelRequest" && m.request.op === "heartbeat");
        await viewer({ type: "channelReply", id: heartbeat.id, ok: false, error: reason });
      }
      expect(requests().some((r) => r.op === "stop")).toBe(true);
    });

    it("sends control over the WebView channel and settles from its reply", async () => {
      withChannel(true);
      await live();
      await release();
      expect(channelRequest()).toMatchObject({
        request: { op: "control", lease: "lease", enabled: false },
      });
      expect(relayedControl()).toEqual([]);
      await viewer({
        type: "channelRequestState",
        id: channelRequest().id,
        sent: true,
      });
      await viewer({
        type: "channelReply",
        id: channelRequest().id,
        ok: true,
        result: { controlling: false },
      });
      expect(relayedControl()).toEqual([]);
    });

    it.each([
      [
        "the channel cannot take it",
        { type: "channelRequestState", sent: false },
      ],
      [
        "the host refuses it before running",
        {
          type: "channelReply",
          ok: false,
          error: "DESKTOP_CHANNEL_UNSUPPORTED",
        },
      ],
      [
        "the host is busy",
        { type: "channelReply", ok: false, error: "DESKTOP_CHANNEL_BUSY" },
      ],
    ])("uses the relay when %s", async (_name, answer) => {
      withChannel(true);
      await live();
      await release();
      await viewer({ ...answer, id: channelRequest().id });
      expect(relayedControl()).toEqual([
        { op: "control", lease: "lease", enabled: false },
      ]);
    });

    it("never replays a request the channel already took", async () => {
      withChannel(true);
      await live();
      await release();
      await viewer({
        type: "channelRequestState",
        id: channelRequest().id,
        sent: true,
      });
      await viewer({
        type: "channelReply",
        id: channelRequest().id,
        ok: false,
        error: "DESKTOP_VIEW_ONLY",
      });
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(relayedControl()).toEqual([]);
    });

    it("settles a sent request when the media falls back, without replaying it", async () => {
      withChannel(true);
      await live();
      await release();
      const first = channelRequest().id;
      await viewer({ type: "channelRequestState", id: first, sent: true });
      await viewer({ type: "fallback", reason: "failed" });
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "heartbeat"
          ? Promise.resolve({ controlling: false })
          : original(...args),
      );
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(relayedControl()).toEqual([
        { op: "control", lease: "lease", enabled: true },
      ]);
      expect(channelRequest().id).toBe(first);
    });

    it("keeps the relay for hosts without the capability or before video", async () => {
      withChannel(false);
      await live();
      await release();
      expect(sent().some((m) => m.type === "channelRequest")).toBe(false);
      expect(relayedControl().map((r) => r.enabled)).toEqual([false, true]);
    });

    it("does not replay a delayed native send or accept its reply on a new media attempt", async () => {
      fixture.nativeMedia = true;
      withChannel(true);
      act(() => root.render(<RemoteDesktopScreen />));
      await connect();
      const nativeEvent = (type: string, attemptId: string, extra = {}) =>
        act(async () => fixture.nativeMessage!({ nativeEvent: { data: JSON.stringify({
          type, epoch: "lease", attemptId, ...extra,
        }) } }));
      await nativeEvent("iceConfig", "native-1");
      await nativeEvent("streaming", "native-1");
      let finish!: (sent: boolean) => void;
      fixture.nativeRequest.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve; }));
      await release();
      const pending = fixture.nativeRequest.mock.calls.at(-1)![0] as { id: string };
      await nativeEvent("iceConfig", "native-2");
      fixture.invoke.mockClear();
      fixture.post.mockClear();
      await act(async () => finish(false));
      await nativeEvent("channelReply", "native-1", { id: pending.id, ok: true, result: { controlling: false } });
      expect(sent().some((m) => m.type === "channelRequest")).toBe(false);
      expect(relayedControl()).toEqual([]);
    });

    it("prefers the native receiver on iOS and falls back to the WebView", async () => {
      fixture.nativeMedia = true;
      withChannel(true);
      act(() => root.render(<RemoteDesktopScreen />));
      await connect();
      for (const type of ["iceConfig", "streaming"])
        await act(async () =>
          fixture.nativeMessage!({
            nativeEvent: {
              data: JSON.stringify({
                type,
                epoch: "lease",
                attemptId: "native-1",
              }),
            },
          }),
        );
      act(() => button("operations").click());
      fixture.invoke.mockClear();
      fixture.post.mockClear();
      await release();
      const native = fixture.nativeRequest.mock.calls.at(-1)?.[0] as {
        id: string;
        epoch: string;
        request: unknown;
      };
      expect(native).toMatchObject({
        epoch: "lease",
        request: { op: "control", lease: "lease", enabled: false },
      });
      expect(sent().some((m) => m.type === "channelRequest")).toBe(false);
      fixture.nativeRequest.mockResolvedValue(false);
      await act(async () =>
        fixture.nativeMessage!({
          nativeEvent: {
            data: JSON.stringify({
              type: "channelReply",
              epoch: "lease",
              id: native.id,
              ok: true,
              result: { controlling: false },
            }),
          },
        }),
      );
      expect(channelRequest()).toMatchObject({
        request: { op: "control", lease: "lease", enabled: true },
      });
      expect(relayedControl()).toEqual([]);
    });
  });

  it("uses native input transport with RPC fallback and rejects stale native streaming", async () => {
    fixture.nativeMedia = true;
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    await act(async () =>
      fixture.nativeMessage!({
        nativeEvent: {
          data: JSON.stringify({
            type: "iceConfig",
            epoch: "lease",
            attemptId: "native-2",
          }),
        },
      }),
    );
    act(() =>
      fixture.nativeMessage!({
        nativeEvent: {
          data: JSON.stringify({
            type: "streaming",
            epoch: "lease",
            attemptId: "native-1",
          }),
        },
      }),
    );
    expect(sent().some((m) => m.type === "nativeVideo" && m.active)).toBe(
      false,
    );
    act(() =>
      fixture.nativeMessage!({
        nativeEvent: {
          data: JSON.stringify({
            type: "streaming",
            epoch: "lease",
            attemptId: "native-2",
          }),
        },
      }),
    );
    expect(sent()).toContainEqual({
      type: "nativeVideo",
      epoch: "lease",
      active: true,
    });
    const input = {
      type: "input",
      epoch: "lease",
      sequence: 1,
      events: [{ kind: "move", x: 0.5, y: 0.5 }],
    };
    await act(async () =>
      fixture.message!({ nativeEvent: { data: JSON.stringify(input) } }),
    );
    expect(fixture.nativeInput).toHaveBeenCalledWith(input);
    expect(requests().filter((r) => r.op === "input")).toHaveLength(0);
    fixture.nativeInput.mockResolvedValue(false);
    await act(async () =>
      fixture.message!({
        nativeEvent: { data: JSON.stringify({ ...input, sequence: 2 }) },
      }),
    );
    expect(requests()).toContainEqual({
      op: "input",
      lease: "lease",
      sequence: 2,
      events: input.events,
    });
  });
  it("retries an initial capabilities timeout normally on a legacy host", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    let attempts = 0;
    fixture.invoke.mockImplementation(async (...args) => {
      if (args[2][0].op === "capabilities") {
        attempts++;
        if (attempts === 1)
          throw Object.assign(new Error("timeout"), { code: "INVOKE_TIMEOUT" });
        return { ...(await original(...args)), automaticReconnect: undefined };
      }
      return original(...args);
    });
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(host.textContent).not.toContain("remoteDesktop.upgrade");
    expect(requests().filter((request) => request.op === "start")).toEqual([
      { op: "start", displayId: "display", lockOnExit: false },
    ]);
  });
  it("keeps the video when a fallback input is rejected because control was released", async () => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "input"
        ? Promise.reject(new Error("DESKTOP_VIEW_ONLY"))
        : original(...args),
    );
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "input",
            epoch: "lease",
            sequence: 1,
            events: [{ kind: "move", x: 0.5, y: 0.5 }],
          }),
        },
      });
    });
    expect(sent()).toContainEqual({ type: "control", enabled: false });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });
  it("reports unavailable host input without selecting view-only or replacing the video lease", async () => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "heartbeat"
        ? Promise.resolve({ controlling: false })
        : args[2][0].op === "control"
          ? Promise.reject(new Error("DESKTOP_INPUT_UNAVAILABLE"))
          : original(...args),
    );
    await act(async () => vi.advanceTimersByTimeAsync(3100));
    expect(
      fixture.post.mock.calls.map(([json]) => JSON.parse(json)),
    ).toContainEqual({ type: "control", enabled: false });
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    act(() => button("operations").click());
    expect(visibleInputHint()).toBe("remoteDesktop.controlUnavailableHint");
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
  });
  it("keeps iOS data detection disabled without passing its prop to Android", async () => {
    await act(async () => {});
    expect(fixture.webViewProps).toMatchObject({ dataDetectorTypes: "none" });

    fixture.platform = "android";
    await act(async () => root.render(<RemoteDesktopScreen />));

    expect(fixture.webViewProps).not.toHaveProperty("dataDetectorTypes");
  });

  it("fetches ICE configuration only through native auth and sends sanitized short-term credentials", async () => {
    const iceServers = [
      {
        urls: ["turn:relay.example.test:3478"],
        username: "temporary",
        credential: "test-only",
      },
    ];
    fixture.apiFetch.mockResolvedValue({
      iceServers,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      secret: "must-not-cross-bridge",
    });
    await connect();
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "iceConfig",
            epoch: "lease",
            attemptId: "1",
            url: "https://untrusted.example.test",
          }),
        },
      });
    });
    expect(fixture.apiFetch).toHaveBeenCalledWith(
      "/api/device-link/ice-servers?peerDeviceId=computer",
      {
        baseUrl: "https://relay.example.test",
        timeoutMs: 8000,
        cache: "no-store",
      },
    );
    expect(sent().find((m) => m.type === "iceConfig")).toEqual({
      type: "iceConfig",
      epoch: "lease",
      attemptId: "1",
      iceServers,
    });
    expect(JSON.stringify(sent())).not.toContain("must-not-cross-bridge");
  });

  it("drops a late ICE config response after the screen exits", async () => {
    let finish!: (value: unknown) => void;
    fixture.apiFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await connect();
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "iceConfig",
            epoch: "lease",
            attemptId: "1",
          }),
        },
      });
    });
    act(() => root.unmount());
    mounted = false;
    await act(async () => finish({ iceServers: [], expiresAt: null }));
    expect(sent().filter((m) => m.type === "iceConfig")).toHaveLength(0);
  });

  it("keeps native pickers interactive while settings are applying", () => {
    const onChange = vi.fn();
    const renderSettings = (busy: boolean) => {
      act(() =>
        root.render(
          <RemoteDesktopDisplaySettings
            connected
            controlling
            displayControl={null}
            video={{
              supported: true,
              busy,
              modesSupported: false,
              settings: { fps: 30, quality: "auto", audio: false },
              onChange,
              readModes: async () => [],
              onResolution: async () => {},
            }}
          />,
        ),
      );
    };
    renderSettings(true);
    expect(fixture.views["remoteDesktop.frameRateControl"].pointerEvents).toBe(
      "auto",
    );
    expect(
      fixture.views["remoteDesktop.qualityControl"].accessibilityState,
    ).toEqual({ disabled: false });
    const pickerButton = host.querySelector("button")!;
    expect(pickerButton.disabled).toBe(false);
    act(() => pickerButton.click());
    expect(onChange).toHaveBeenCalledOnce();
    renderSettings(false);
    expect(fixture.views["remoteDesktop.frameRateControl"].pointerEvents).toBe(
      "auto",
    );
    act(() => host.querySelector("button")!.click());
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("renders connectionRoute selector and surfaces the no-TURN hint in relay mode", () => {
    const onConnectionRoute = vi.fn();
    const renderRoute = (
      connectionRoute: "auto" | "preferDirect" | "direct" | "relay",
      turnAvailable: boolean | null,
    ) => {
      act(() =>
        root.render(
          <RemoteDesktopDisplaySettings
            connected
            controlling={false}
            displayControl={null}
            video={{
              supported: false,
              busy: false,
              modesSupported: false,
              connectionRoute,
              turnAvailable,
              onConnectionRoute,
              settings: { fps: 30, quality: "auto", audio: false },
              onChange: vi.fn(),
              readModes: async () => [],
              onResolution: async () => {},
            }}
          />,
        ),
      );
    };
    renderRoute("auto", null);
    expect(host.textContent).toContain("remoteDesktop.connectionRouteHint");
    expect(
      fixture.views["remoteDesktop.connectionRouteControl"].pointerEvents,
    ).toBe("auto");
    const routeButtons = Array.from(
      host.querySelectorAll<HTMLButtonElement>(
        '[data-testid="remoteDesktop.connectionRouteControl"] button',
      ),
    );
    expect(routeButtons.map((item) => item.textContent)).toEqual([
      "remoteDesktop.routeAuto", "remoteDesktop.routePreferDirect",
      "remoteDesktop.routeDirect", "remoteDesktop.routeRelay",
    ]);
    act(() => routeButtons[3]!.click());
    expect(onConnectionRoute).toHaveBeenCalledExactlyOnceWith("relay");
    act(() => routeButtons[1]!.click());
    expect(onConnectionRoute).toHaveBeenLastCalledWith("preferDirect");
    renderRoute("preferDirect", null);
    expect(host.textContent).toContain("remoteDesktop.routePreferDirectHint");
    renderRoute("direct", null);
    expect(host.textContent).toContain("remoteDesktop.routeDirectHint");
    renderRoute("relay", false);
    expect(host.textContent).toContain(
      "remoteDesktop.connectionRouteRelayUnavailable",
    );
  });

  it("offers viewer sizing only with host support and active control", () => {
    const onFitDisplay = vi.fn();
    const renderSettings = (
      supported: boolean,
      controlling: boolean,
      busy = false,
    ) => {
      act(() =>
        root.render(
          <RemoteDesktopControls
            connected
            controlling={controlling}
            page="controls"
            onPage={vi.fn()}
            controlDisabled={false}
            inputMode="touch"
            displays={[]}
            onViewOnly={vi.fn()}
            onInputMode={vi.fn()}
            showMouseButtons={false}
            onShowMouseButtons={vi.fn()}
            onDisplay={vi.fn()}
            presentation={{ canPip: true, canAudio: true, onPip: vi.fn() }}
            video={{
              supported: true,
              busy,
              modesSupported: false,
              viewerDisplaySupported: supported,
              onFitDisplay,
              notice: null,
              settings: { fps: 30, quality: "auto", audio: false },
              onChange: vi.fn(),
              readModes: async () => [],
              onResolution: async () => {},
            }}
          />,
        ),
      );
    };
    const button = () =>
      host.querySelector<HTMLButtonElement>(
        '[aria-label="remoteDesktop.fitViewerDisplay"]',
      );
    renderSettings(false, true);
    expect(button()?.disabled).toBe(true);
    renderSettings(true, false);
    expect(button()?.disabled).toBe(true);
    renderSettings(true, true, true);
    expect(button()?.disabled).toBe(true);
    renderSettings(true, true);
    act(() => button()?.click());
    expect(onFitDisplay).toHaveBeenCalledOnce();
  });
  it.each([false, true])(
    "changes 4K system resolution without reconnecting (rotated monitor: %s)",
    async (rotated) => {
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const request = args[2][0];
        if (request.op === "start" && rotated)
          return {
            ...(await original(...args)),
            display: {
              ...display,
              width: display.height,
              height: display.width,
            },
          };
        if (request.op === "capabilities")
          return {
            ...(await original(...args)),
            viewerDisplay: true,
            viewerDisplayRestore: true,
            resolutionRestore: true,
            videoSettings: true,
            displayModes: true,
          };
        if (request.op === "displayModes")
          return [
            { id: "current", width: 1920, height: 1080, current: true },
            { id: "4k", width: 3840, height: 2160, current: false },
            { id: "4:3", width: 1024, height: 768, current: false },
          ];
        if (request.op === "resolution")
          return {
            lease: "lease",
            display: { id: "display", width: 3840, height: 2160 },
            controlling: false,
          };
        return original(...args);
      });
      await connect();
      act(() => button("operations").click());
      await act(async () => button("displaySettings").click());
      act(() => button("resolution").click());
      const mode = Array.from(
        host.querySelectorAll<HTMLButtonElement>("button"),
      ).find((item) => item.textContent === "3840 × 2160")!;
      expect(mode).toBeDefined();
      expect(host.textContent).toContain("1920 × 1080");
      expect(host.textContent).not.toContain("1024 × 768");
      const before = requests().length;
      await act(async () => mode.click());
      expect(requests()[before]).toMatchObject({ op: "resolution" });
      expect(requests()).toContainEqual({
        op: "resolution",
        lease: "lease",
        modeId: "4k",
        temporary: true,
      });
      expect(requests().some((request) => request.op === "viewerDisplay")).toBe(
        false,
      );
      expect(requests().some((request) => request.op === "stop")).toBe(false);
      expect(sent()).toContainEqual(
        expect.objectContaining({
          type: "videoSettings",
          width: 3840,
          restore: true,
        }),
      );
    },
  );

  it("does not send display changes while viewing only and resumes them after control returns", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          viewerDisplay: true,
          viewerDisplayRestore: true,
          resolutionRestore: true,
          displayModes: true,
          videoSettings: true,
        };
      if (request.op === "displayModes")
        return [
          { id: "current", width: 1920, height: 1080, current: true },
          { id: "4k", width: 3840, height: 2160, current: false },
        ];
      if (request.op === "control" && request.enabled)
        return { controlling: true };
      return original(...args);
    });
    await connect();
    act(() => button("operations").click());
    expect(button("fitViewerDisplay").disabled).toBe(false);
    await act(async () => button("viewOnly").click());
    await act(async () => button("displaySettings").click());
    const frameRateButtons = Array.from(
      host.querySelectorAll<HTMLButtonElement>(
        '[data-testid="remoteDesktop.frameRateControl"] button',
      ),
    );
    const qualityButtons = Array.from(
      host.querySelectorAll<HTMLButtonElement>(
        '[data-testid="remoteDesktop.qualityControl"] button',
      ),
    );
    expect(frameRateButtons.every((item) => !item.disabled)).toBe(true);
    expect(qualityButtons.every((item) => !item.disabled)).toBe(true);
    const before = requests().length;
    expect(button("resolution").disabled).toBe(true);
    await act(async () => button("resolution").click());
    expect(requests()).toHaveLength(before);
    act(() => button("back").click());
    expect(button("fitViewerDisplay").disabled).toBe(true);
    await act(async () => button("fitViewerDisplay").click());
    expect(requests()).toHaveLength(before);
    await act(async () => button("viewOnly").click());
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
    expect(button("fitViewerDisplay").disabled).toBe(false);
  });

  it.each([
    ["host kept the stream", true, true],
    ["host could not keep it", true, false],
    ["host lacks the capability", false, false],
  ])(
    "switches system resolution when the %s",
    async (_name, capability, kept) => {
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const request = args[2][0];
        if (request.op === "capabilities")
          return {
            ...(await original(...args)),
            resolutionRestore: true,
            videoSettings: true,
            displayModes: true,
            ...(capability ? { liveDisplaySwitch: true } : {}),
          };
        if (request.op === "displayModes")
          return [
            { id: "current", width: 1920, height: 1080, current: true },
            { id: "4k", width: 3840, height: 2160, current: false },
          ];
        if (request.op === "resolution")
          return {
            lease: "lease",
            display: { id: "display", width: 3840, height: 2160 },
            controlling: false,
            ...(kept ? { videoKept: true } : {}),
          };
        return original(...args);
      });
      await connect();
      act(() => button("operations").click());
      await act(async () => button("displaySettings").click());
      act(() => button("resolution").click());
      fixture.post.mockClear();
      await act(async () =>
        Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
          .find((item) => item.textContent === "3840 × 2160")!
          .click(),
      );
      expect(
        requests().filter((request) => request.op === "resolution"),
      ).toEqual([
        {
          op: "resolution",
          lease: "lease",
          modeId: "4k",
          temporary: true,
          ...(capability ? { keepVideo: true } : {}),
        },
      ]);
      const types = sent().map((message) => message.type);
      if (kept) {
        expect(sent()).toContainEqual({
          type: "displayGeometry",
          width: 3840,
          height: 2160,
          restore: true,
        });
        expect(types).not.toContain("videoSettings");
      } else {
        expect(types).toContain("videoSettings");
        expect(types).not.toContain("displayGeometry");
      }
      expect(
        requests().filter((r) => r.op === "control" && r.enabled),
      ).toHaveLength(2);
    },
  );

  it("looks up ICE servers while the display changes and reuses them for the new video", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    let finishDisplay!: () => void;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          viewerDisplay: true,
          viewerDisplayRestore: true,
          videoSettings: true,
        };
      if (request.op === "viewerDisplay") {
        await new Promise<void>((resolve) => {
          finishDisplay = resolve;
        });
        return {
          lease: "lease",
          controlling: false,
          display: { ...display, id: "virtual", width: 986, height: 1920 },
        };
      }
      return original(...args);
    });
    await connect();
    await viewerMessage({ type: "iceConfig", attemptId: "1" });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    fixture.apiFetch.mockClear();
    await act(async () =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "viewportSize",
            epoch: "lease",
            width: 390,
            height: 760,
          }),
        },
      }),
    );
    expect(fixture.apiFetch).toHaveBeenCalledTimes(1);
    await act(async () => finishDisplay());
    await act(async () =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "iceConfig",
            epoch: "lease",
            attemptId: "2",
          }),
        },
      }),
    );
    expect(fixture.apiFetch).toHaveBeenCalledTimes(1);
    expect(
      sent()
        .filter((m) => m.type === "iceConfig")
        .at(-1),
    ).toMatchObject({
      attemptId: "2",
    });
  });

  it("restores the remembered system resolution on the next connection", async () => {
    let hostMode = "current";
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          resolutionRestore: true,
          videoSettings: true,
          displayModes: true,
        };
      if (request.op === "displayModes")
        return [
          {
            id: "current",
            width: 1920,
            height: 1080,
            current: hostMode === "current",
          },
          { id: "4k", width: 3840, height: 2160, current: hostMode === "4k" },
        ];
      if (request.op === "resolution") {
        hostMode = request.modeId;
        return {
          lease: "lease",
          display: { id: "display", width: 3840, height: 2160 },
          controlling: false,
        };
      }
      if (request.op === "stop") hostMode = "current";
      return original(...args);
    });
    const resolutionRequests = () =>
      requests().filter((request) => request.op === "resolution");
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(resolutionRequests()).toEqual([]);
    act(() => button("operations").click());
    await act(async () => button("displaySettings").click());
    act(() => button("resolution").click());
    const mode = Array.from(
      host.querySelectorAll<HTMLButtonElement>("button"),
    ).find((item) => item.textContent === "3840 × 2160")!;
    await act(async () => mode.click());
    expect(resolutionRequests()).toHaveLength(1);

    await act(async () => root.unmount());
    expect(hostMode).toBe("current");
    fixture.invoke.mockClear();
    fixture.post.mockClear();
    root = createRoot(host);
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(resolutionRequests()).toEqual([
      { op: "resolution", lease: "lease", modeId: "4k", temporary: true },
    ]);
    expect(sent().find((message) => message.type === "init")).toMatchObject({
      width: 3840,
      height: 2160,
    });
    expect(
      sent().filter((message) => message.type === "videoSettings"),
    ).toEqual([]);

    await act(async () => root.unmount());
    hostMode = "4k";
    fixture.invoke.mockClear();
    root = createRoot(host);
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(resolutionRequests()).toEqual([]);
  });

  it("forgets the remembered resolution when the computer's own mode is chosen again", async () => {
    await AsyncStorage.setItem(
      "cindy.mobile.remote-desktop.resolution.v1.computer.display",
      JSON.stringify({ kind: "mode", modeId: "4k", width: 3840, height: 2160 }),
    );
    let hostMode = "current";
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          resolutionRestore: true,
          videoSettings: true,
          displayModes: true,
        };
      if (request.op === "displayModes")
        return [
          {
            id: "current",
            width: 1920,
            height: 1080,
            current: hostMode === "current",
          },
          { id: "4k", width: 3840, height: 2160, current: hostMode === "4k" },
        ];
      if (request.op === "resolution") {
        hostMode = request.modeId;
        const size =
          request.modeId === "4k"
            ? { width: 3840, height: 2160 }
            : { width: 1920, height: 1080 };
        return {
          lease: "lease",
          display: { id: "display", ...size },
          controlling: false,
        };
      }
      if (request.op === "stop") hostMode = "current";
      return original(...args);
    });
    const ops = (op: string) =>
      requests().filter((request) => request.op === op);
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(ops("resolution")).toMatchObject([{ modeId: "4k" }]);
    act(() => button("operations").click());
    await act(async () => button("displaySettings").click());
    act(() => button("resolution").click());
    await act(async () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
        .find((item) => item.textContent === "1920 × 1080")!
        .click(),
    );
    expect(ops("resolution").at(-1)).toMatchObject({ modeId: "current" });

    await act(async () => root.unmount());
    fixture.invoke.mockClear();
    root = createRoot(host);
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(ops("start")).toHaveLength(1);
    expect(ops("displayModes")).toEqual([]);
    expect(ops("resolution")).toEqual([]);
  });

  it("fits this screen again on the next connection until restored", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          viewerDisplay: true,
          viewerDisplayRestore: true,
          videoSettings: true,
          displayModes: true,
        };
      if (request.op === "restoreViewerDisplay")
        return { lease: "lease", controlling: false, display };
      if (request.op === "viewerDisplay")
        return {
          lease: "lease",
          controlling: false,
          display: {
            ...display,
            id: "virtual",
            width: request.width,
            height: request.height,
          },
        };
      return original(...args);
    });
    const viewportSize = (width = 390, height = 760) =>
      act(async () =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: "viewportSize",
              epoch: "lease",
              width,
              height,
            }),
          },
        }),
      );
    const measured = () =>
      sent().filter((message) => message.type === "measureViewport");
    const reconnect = async () => {
      await act(async () => root.unmount());
      fixture.invoke.mockClear();
      fixture.post.mockClear();
      root = createRoot(host);
      act(() => root.render(<RemoteDesktopScreen />));
      await connect();
      await act(async () => vi.advanceTimersByTimeAsync(0));
    };
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(measured()).toEqual([]);
    await viewportSize();
    const fitted = () =>
      requests().filter((request) => request.op === "viewerDisplay");
    expect(fitted()).toHaveLength(1);
    act(() => button("operations").click());
    act(() => button("displaySettings").click());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    act(() => button("resolution").click());
    await act(async () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
        .find((item) => item.textContent === "658 × 1280")!
        .click(),
    );
    expect(fitted().at(-1)).toMatchObject({ width: 658, height: 1280 });

    await reconnect();
    expect(measured()).toEqual([]);
    expect(fitted()).toEqual([
      { op: "viewerDisplay", lease: "lease", width: 658, height: 1280 },
    ]);
    expect(sent().find((message) => message.type === "init")).toMatchObject({
      width: 658,
      height: 1280,
    });
    expect(
      sent().filter((message) => message.type === "videoSettings"),
    ).toEqual([]);
    expect(
      sent()
        .filter((message) => message.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ fitToInsets: true });
    act(() => button("operations").click());
    expect(button("fitViewerDisplay").getAttribute("aria-selected")).toBe(
      "true",
    );

    fixture.size = { width: 844, height: 390 };
    await reconnect();
    expect(fitted()).toEqual([]);
    expect(measured()).toHaveLength(1);
    await viewportSize(760, 390);
    expect(fitted()).toEqual([
      { op: "viewerDisplay", lease: "lease", width: 1280, height: 658 },
    ]);

    act(() => button("operations").click());
    await act(async () => button("fitViewerDisplay").click());
    expect(
      requests().filter((request) => request.op === "restoreViewerDisplay"),
    ).toHaveLength(1);
    await reconnect();
    expect(measured()).toEqual([]);
  });

  it("remembers the requested fit when a HiDPI host answers with a smaller mode", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          viewerDisplay: true,
          viewerDisplayRestore: true,
          videoSettings: true,
        };
      if (request.op === "viewerDisplay")
        return {
          lease: "lease",
          controlling: false,
          display: {
            ...display,
            id: "virtual",
            width: request.width / 2,
            height: request.height / 2,
          },
          viewerDisplayRequest: {
            width: request.width,
            height: request.height,
          },
        };
      return original(...args);
    });
    const fitted = () =>
      requests().filter((request) => request.op === "viewerDisplay");
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "viewportSize",
            epoch: "lease",
            width: 390,
            height: 760,
          }),
        },
      }),
    );
    const [first] = fitted();
    expect(first).toBeDefined();
    await act(async () => root.unmount());
    fixture.invoke.mockClear();
    fixture.post.mockClear();
    root = createRoot(host);
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(fitted()).toEqual([first]);
  });

  it.each([
    ["a different window in the same orientation", { width: 600, height: 844 }],
    ["no recorded window", undefined],
  ])(
    "measures after the first frame instead of reusing a fit for %s",
    async (_name, window) => {
      await AsyncStorage.setItem(
        "cindy.mobile.remote-desktop.resolution.v1.computer.display",
        JSON.stringify({
          kind: "fit",
          width: 658,
          height: 1280,
          viewport: { width: 390, height: 760 },
          ...(window ? { window } : {}),
        }),
      );
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const request = args[2][0];
        if (request.op === "capabilities")
          return {
            ...(await original(...args)),
            viewerDisplay: true,
            viewerDisplayRestore: true,
            videoSettings: true,
          };
        return original(...args);
      });
      await connect();
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(
        requests().filter((request) => request.op === "viewerDisplay"),
      ).toEqual([]);
      expect(sent().find((message) => message.type === "init")).toMatchObject({
        width: display.width,
        height: display.height,
      });
      expect(
        sent().filter((message) => message.type === "measureViewport"),
      ).toHaveLength(1);
    },
  );

  it("holds a remembered fit measured during view-only mode until control returns", async () => {
    await AsyncStorage.setItem(
      "cindy.mobile.remote-desktop.resolution.v1.computer.display",
      JSON.stringify({
        kind: "fit",
        width: 658,
        height: 1280,
        viewport: { width: 390, height: 760 },
      }),
    );
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          viewerDisplay: true,
          viewerDisplayRestore: true,
          videoSettings: true,
        };
      if (request.op === "viewerDisplay")
        return {
          lease: "lease",
          controlling: true,
          videoKept: true,
          display: { ...display, id: "virtual", width: request.width, height: request.height },
        };
      return original(...args);
    });
    const fits = () => requests().filter(({ op }) => op === "viewerDisplay");
    const measurements = () => sent().filter(({ type }) => type === "measureViewport");
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(measurements()).toHaveLength(1);
    act(() => button("operations").click());
    await act(async () => button("viewOnly").click());
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("true");
    await viewerMessage({ type: "viewportSize", width: 390, height: 760 });
    expect(fits()).toEqual([]);
    await act(async () => button("viewOnly").click());
    expect(measurements()).toHaveLength(2);
    await viewerMessage({ type: "viewportSize", width: 390, height: 760 });
    expect(fits()).toHaveLength(1);
  });

  it("does not retry a remembered fit that failed after the first frame", async () => {
    await AsyncStorage.setItem(
      "cindy.mobile.remote-desktop.resolution.v1.computer.display",
      JSON.stringify({
        kind: "fit",
        width: 658,
        height: 1280,
        viewport: { width: 390, height: 760 },
        window: { width: 600, height: 844 },
      }),
    );
    let starts = 0;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "start" && ++starts > 1)
        return { ...(await original(...args)), lease: "lease-2" };
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          viewerDisplay: true,
          viewerDisplayRestore: true,
          videoSettings: true,
        };
      if (request.op === "viewerDisplay")
        throw Object.assign(new Error("DESKTOP_DISPLAY_MODE_FAILED"), {
          code: "DESKTOP_DISPLAY_MODE_FAILED",
        });
      return original(...args);
    });
    const measured = () =>
      sent().filter((message) => message.type === "measureViewport");
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(measured()).toHaveLength(1);
    await act(async () =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "viewportSize",
            epoch: "lease",
            width: 390,
            height: 760,
          }),
        },
      }),
    );
    expect(
      requests().filter((request) => request.op === "viewerDisplay"),
    ).toHaveLength(1);
    fixture.invoke.mockClear();
    fixture.post.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    await act(async () => {
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
    });
    act(() => {
      fixture.message!({
        nativeEvent: { data: '{"type":"framePresented","epoch":"lease-2"}' },
      });
    });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(starts).toBeGreaterThan(1);
    expect(sent().find((message) => message.type === "init")).toMatchObject({
      epoch: "lease-2",
    });
    expect(measured()).toEqual([]);
    expect(
      requests().filter((request) => request.op === "viewerDisplay"),
    ).toEqual([]);
  });

  it.each([
    ["control", "INVOKE_TIMEOUT", true],
    ["control", "DESKTOP_INPUT_BUSY", true],
    ["control", "DESKTOP_VIEW_ONLY", true],
    ["viewerDisplay", "DESKTOP_VIEW_ONLY", true],
    ["viewerDisplay", "DESKTOP_DISPLAY_BUSY", true],
    ["viewerDisplay", "DESKTOP_INPUT_BUSY", true],
    ["viewerDisplay", "DESKTOP_VIEWER_DISPLAY_UNAVAILABLE", false],
    ["viewerDisplay", "DESKTOP_DISPLAY_MODE_FAILED", false],
    ["viewerDisplay", "INVOKE_TIMEOUT", false],
    ["viewerDisplay", "DESKTOP_LEASE_EXPIRED", false],
  ] as const)(
    "an early %s failure (%s) keeps the connection: %s",
    async (failingOp, code, keeps) => {
      await AsyncStorage.setItem(
        "cindy.mobile.remote-desktop.resolution.v1.computer.display",
        JSON.stringify({
          kind: "fit",
          width: 658,
          height: 1280,
          viewport: { width: 390, height: 760 },
          window: { width: 390, height: 844 },
        }),
      );
      let failures = 1;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const request = args[2][0];
        if (request.op === "capabilities")
          return {
            ...(await original(...args)),
            viewerDisplay: true,
            viewerDisplayRestore: true,
            videoSettings: true,
          };
        if (request.op === failingOp && failures > 0) {
          failures--;
          throw Object.assign(new Error(code), { code });
        }
        if (request.op === "viewerDisplay")
          return {
            lease: "lease",
            controlling: false,
            display: { ...display, id: "virtual", width: 658, height: 1280 },
          };
        return original(...args);
      });
      await connect();
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(failures).toBe(0);
      const init = sent().find((message) => message.type === "init");
      if (!keeps) {
        expect(init).toBeUndefined();
        fixture.invoke.mockClear();
        fixture.post.mockClear();
        await act(async () => vi.advanceTimersByTimeAsync(20_000));
        await connect();
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(
          requests().filter((request) => request.op === "start").length,
        ).toBeGreaterThan(0);
        expect(sent().find((message) => message.type === "init")).toMatchObject(
          { width: display.width, height: display.height },
        );
        expect(
          requests().filter((request) => request.op === "viewerDisplay"),
        ).toEqual([]);
        expect(
          sent().filter((message) => message.type === "measureViewport"),
        ).toEqual([]);
        return;
      }
      expect(init).toMatchObject({
        width: display.width,
        height: display.height,
      });
      expect(requests().filter((request) => request.op === "stop")).toEqual([]);
      expect(
        sent().filter((message) => message.type === "measureViewport"),
      ).toHaveLength(1);
    },
  );

  it.each([
    [false, 390, 760, 658, 1280],
    [true, 760, 390, 1280, 658],
  ])(
    "keeps fitted resolution choices until explicit restore (native menu: %s)",
    async (nativeMenus, width, height, modeWidth, modeHeight) => {
      fixture.nativeMenus = nativeMenus;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const request = args[2][0];
        if (request.op === "capabilities")
          return {
            ...(await original(...args)),
            viewerDisplay: true,
            viewerDisplayRestore: true,
            resolutionRestore: true,
            videoSettings: true,
            displayModes: true,
          };
        if (request.op === "displayModes")
          return [
            { id: "4k", width: 3840, height: 2160, current: false },
            { id: "4:3", width: 1024, height: 768, current: false },
          ];
        if (request.op === "restoreViewerDisplay")
          return { lease: "lease", controlling: false, display };
        if (request.op === "viewerDisplay")
          return {
            lease: "lease",
            controlling: false,
            display: {
              ...display,
              id: "virtual",
              width: request.width,
              height: request.height,
            },
          };
        return original(...args);
      });
      await connect();
      act(() => button("operations").click());
      act(() => button("displaySettings").click());
      await act(async () =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: "viewportSize",
              epoch: "lease",
              width,
              height,
            }),
          },
        }),
      );
      act(() => button("resolution").click());
      const mode = Array.from(
        host.querySelectorAll<HTMLButtonElement>("button"),
      ).find((item) => item.textContent === `${modeWidth} × ${modeHeight}`)!;
      expect(mode).toBeDefined();
      expect(host.textContent).not.toContain("3840 × 2160");
      await act(async () => mode.click());
      expect(
        requests()
          .filter((request) => request.op === "viewerDisplay")
          .at(-1),
      ).toEqual({
        op: "viewerDisplay",
        lease: "lease",
        width: modeWidth,
        height: modeHeight,
      });
      expect(
        requests().filter(
          (request) =>
            request.op === "resolution" ||
            request.op === "restoreViewerDisplay" ||
            request.op === "stop",
        ),
      ).toHaveLength(0);
      expect(
        requests().filter((request) => request.op === "start"),
      ).toHaveLength(1);
      expect(host.textContent).not.toContain(
        "remoteDesktop.resolutionControlHint",
      );
      act(() => button("resolution").click());
      expect(host.textContent).not.toContain("3840 × 2160");
      expect(host.textContent).toContain(`${modeWidth} × ${modeHeight}`);
      act(() => button("back").click());
      expect(button("fitViewerDisplay").disabled).toBe(false);
      await act(async () => button("fitViewerDisplay").click());
      expect(
        requests().filter((request) => request.op === "restoreViewerDisplay"),
      ).toHaveLength(1);
      expect(button("fitViewerDisplay").disabled).toBe(false);
      act(() => button("displaySettings").click());
      await act(async () => vi.advanceTimersByTimeAsync(0));
      if (!nativeMenus) act(() => button("resolution").click());
      expect(host.textContent).toContain("3840 × 2160");
      expect(host.textContent).not.toContain("1024 × 768");
      expect(host.textContent).not.toContain(`${modeWidth} × ${modeHeight}`);
      await act(async () => root.unmount());
      mounted = false;
      expect(
        requests().filter((request) => request.op === "stop"),
      ).toHaveLength(1);
    },
  );
  it.each([true, false])(
    "automatically follows the latest viewport until disabled (restore: %s)",
    async (canRestore) => {
      const original = fixture.invoke.getMockImplementation()!;
      let finishDisplay: (() => void) | undefined;
      let holdDisplay = false;
      fixture.invoke.mockImplementation(async (...args) => {
        const request = args[2][0];
        if (request.op === "capabilities")
          return {
            ...(await original(...args)),
            viewerDisplay: true,
            viewerDisplayRestore: canRestore,
            videoSettings: true,
            displayModes: true,
            liveDisplaySwitch: true,
            autoControl: true,
          };
        if (request.op === "viewerDisplay") {
          if (holdDisplay) {
            holdDisplay = false;
            await new Promise<void>((resolve) => {
              finishDisplay = resolve;
            });
          }
          return {
            lease: "lease",
            controlling: true,
            videoKept: true,
            display: {
              ...display,
              id: "virtual",
              width: request.width,
              height: request.height,
            },
          };
        }
        if (request.op === "restoreViewerDisplay")
          return {
            lease: "lease",
            controlling: true,
            display,
            videoKept: true,
          };
        if (request.op === "displayModes") return [];
        return original(...args);
      });
      const viewport = (
        width: number,
        height: number,
        type = "viewportChanged",
      ) =>
        act(async () =>
          fixture.message!({
            nativeEvent: {
              data: JSON.stringify({
                type,
                epoch: "lease",
                width,
                height,
              }),
            },
          }),
        );
      const fits = () =>
        requests().filter((request) => request.op === "viewerDisplay");
      await connect();
      act(() => button("operations").click());
      expect(button("rotate")).toBeNull();
      await viewport(390, 760);
      expect(fits()).toHaveLength(0);
      act(() => button("fitViewerDisplay").click());
      expect(sent()).toContainEqual({ type: "measureViewport" });
      await viewport(390, 760, "viewportSize");
      expect(fits()).toHaveLength(1);
      expect(button("fitViewerDisplay").getAttribute("aria-selected")).toBe(
        "true",
      );
      await viewport(844, 390);
      expect(fits()).toHaveLength(1);
      await act(async () => vi.advanceTimersByTimeAsync(50));
      await viewport(780, 390);
      await act(async () => vi.advanceTimersByTimeAsync(50));
      await viewport(760, 390);
      expect(fits()).toHaveLength(1);
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(fits()).toHaveLength(2);
      expect(fits().at(-1)).toMatchObject({ width: 1920, height: 986 });
      await viewport(760, 390);
      expect(fits()).toHaveLength(2);
      holdDisplay = true;
      await viewport(600, 400);
      await act(async () => vi.advanceTimersByTimeAsync(200));
      await viewport(480, 360);
      await viewport(400, 300);
      expect(fits()).toHaveLength(3);
      await act(async () => finishDisplay?.());
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(fits()).toHaveLength(4);
      expect(fits().at(-1)).toMatchObject({ width: 1920, height: 1440 });
      expect(
        requests().filter((r) => r.op === "restoreViewerDisplay"),
      ).toHaveLength(0);
      await viewport(390, 760);
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(fits()).toHaveLength(5);
      expect(fits().at(-1)).toMatchObject({ width: 986, height: 1920 });
      await viewport(760, 390);
      await act(async () => button("fitViewerDisplay").click());
      expect(button("fitViewerDisplay").getAttribute("aria-selected")).toBe(
        "false",
      );
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(
        requests().filter((r) => r.op === "restoreViewerDisplay"),
      ).toHaveLength(canRestore ? 1 : 0);
      await viewport(390, 760);
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(fits()).toHaveLength(5);
      expect(await AsyncStorage.getAllKeys()).not.toContain(
        "cindy.mobile.remote-desktop.resolution.v1.computer.display",
      );
    },
  );
  it("defers auto-fit while viewing only and reapplies after a rotated viewport returns to control", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          viewerDisplay: true,
          viewerDisplayRestore: true,
          videoSettings: true,
          autoControl: true,
        };
      if (request.op === "viewerDisplay")
        return {
          lease: "lease",
          controlling: true,
          videoKept: true,
          display: { ...display, id: "virtual", width: request.width, height: request.height },
        };
      return original(...args);
    });
    const viewport = (width: number, height: number, type = "viewportSize") =>
      act(async () => fixture.message!({ nativeEvent: { data: JSON.stringify({ type, epoch: "lease", width, height }) } }));
    await connect();
    act(() => button("operations").click());
    await viewport(390, 760);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await viewport(390, 760);
    const fits = () => requests().filter((request) => request.op === "viewerDisplay");
    const initialFits = fits().length;
    expect(initialFits).toBeGreaterThan(0);
    await act(async () => button("viewOnly").click());
    await viewport(760, 390, "viewportChanged");
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(fits()).toHaveLength(initialFits);
    await act(async () => button("viewOnly").click());
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(fits()).toHaveLength(initialFits + 1);
  });
  it("keeps the chosen resolution across rotation and ignores keyboard coverage", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          viewerDisplay: true,
          viewerDisplayRestore: true,
          videoSettings: true,
          displayModes: true,
          liveDisplaySwitch: true,
          autoControl: true,
        };
      if (request.op === "viewerDisplay")
        return {
          lease: "lease",
          controlling: true,
          videoKept: true,
          display: {
            ...display,
            id: "virtual",
            width: request.width,
            height: request.height,
          },
        };
      return original(...args);
    });
    const viewport = (width: number, height: number, type: string) =>
      act(async () =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({ type, epoch: "lease", width, height }),
          },
        }),
      );
    const fits = () =>
      requests().filter((request) => request.op === "viewerDisplay");
    await connect();
    act(() => button("operations").click());
    act(() => button("fitViewerDisplay").click());
    await viewport(390, 760, "viewportSize");
    expect(fits()).toHaveLength(1);
    act(() => button("displaySettings").click());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    act(() => button("resolution").click());
    await act(async () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
        .find((item) => item.textContent === "658 × 1280")!
        .click(),
    );
    expect(fits().at(-1)).toMatchObject({ width: 658, height: 1280 });
    act(() => button("keyboard").click());
    await viewport(390, 420, "viewportChanged");
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(fits()).toHaveLength(2);
    act(() => button("close").click());
    await viewport(390, 760, "viewportChanged");
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(fits()).toHaveLength(2);
    await viewport(760, 390, "viewportChanged");
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(fits()).toHaveLength(3);
    expect(fits().at(-1)).toMatchObject({ width: 1280, height: 656 });
  });
  it.each(["streaming", "fallback"])(
    "coalesces continuous quality choices until %s",
    async (terminal) => {
      fixture.systemAudio = true;
      await connect();
      const message = async (value: object) =>
        act(async () => {
          fixture.message!({
            nativeEvent: { data: JSON.stringify({ epoch: "lease", ...value }) },
          });
        });
      await message({ type: "streaming" });
      act(() => button("operations").click());
      act(() => button("displaySettings").click());
      const select = async (control: string, index: number) =>
        act(async () => {
          host
            .querySelectorAll<HTMLButtonElement>(
              `[data-testid="remoteDesktop.${control}Control"] button`,
            )
            [index].click();
        });
      const changes = () => sent().filter((m) => m.type === "videoSettings");
      fixture.playback.mockClear();
      await select("frameRate", 1);
      expect(changes()).toHaveLength(1);
      await select("quality", 1);
      await select("quality", 2);
      expect(button("hd").getAttribute("aria-selected")).toBe("true");
      expect(changes()).toHaveLength(1);
      expect(fixture.playback).not.toHaveBeenCalled();
      await message({ type: terminal });
      expect(changes()).toHaveLength(2);
      await message({ type: "iceConfig", attemptId: "latest" });
      await message({ type: "offer", sdp: "sdp", attemptId: "latest" });
      expect(
        requests()
          .filter((r) => r.op === "offer")
          .at(-1).settings,
      ).toMatchObject({ fps: 60, quality: "hd", bitrate: 20000000 });
      await message({ type: "streaming" });
      expect(changes()).toHaveLength(2);
      await select("quality", 1);
      await select("quality", 2);
      expect(changes()).toHaveLength(3);
      act(() => root.unmount());
      mounted = false;
      await message({ type: "streaming" });
      expect(changes()).toHaveLength(3);
    },
  );
  it("waits for an outstanding host offer even after the viewer falls back", async () => {
    fixture.systemAudio = true;
    await connect();
    const message = async (value: object) =>
      act(async () => {
        fixture.message!({
          nativeEvent: { data: JSON.stringify({ epoch: "lease", ...value }) },
        });
      });
    let finish!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "offer"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : original(...args),
    );
    await message({ type: "iceConfig", attemptId: "pending" });
    await message({ type: "offer", sdp: "sdp", attemptId: "pending" });
    await message({ type: "streaming" });
    act(() => button("operations").click());
    act(() => button("displaySettings").click());
    await act(async () => button("hd").click());
    await message({ type: "fallback" });
    expect(sent().filter((m) => m.type === "videoSettings")).toHaveLength(0);
    await act(async () => finish({ sdp: "answer" }));
    expect(sent().filter((m) => m.type === "videoSettings")).toHaveLength(1);
  });
  it("preserves FPS and quality selected in the same render batch", async () => {
    fixture.systemAudio = true;
    await connect();
    act(() => button("operations").click());
    act(() => button("displaySettings").click());
    await act(async () => {
      host
        .querySelectorAll<HTMLButtonElement>(
          '[data-testid="remoteDesktop.frameRateControl"] button',
        )[1]
        .click();
      button("hd").click();
    });
    expect(
      host
        .querySelectorAll<HTMLButtonElement>(
          '[data-testid="remoteDesktop.frameRateControl"] button',
        )[1]
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(button("hd").getAttribute("aria-selected")).toBe("true");
  });
  it("cancels the PiP timeout when queued quality changes exit PiP", async () => {
    fixture.systemAudio = true;
    await connect();
    const message = async (value: object) =>
      act(async () => {
        fixture.message!({
          nativeEvent: { data: JSON.stringify({ epoch: "lease", ...value }) },
        });
      });
    await message({ type: "streaming" });
    await message({ type: "pipCapability", supported: true });
    let finish!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "presentation" && args[2][0].enabled
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : original(...args),
    );
    act(() => button("operations").click());
    await act(async () => button("smallWindow").click());
    act(() => button("displaySettings").click());
    await act(async () => button("hd").click());
    await act(async () => finish({}));
    expect(sent().filter((m) => m.type === "videoSettings")).toHaveLength(1);
    await message({ type: "streaming" });
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    act(() => button("operations").click());
    expect(host.textContent).not.toContain("remoteDesktop.pipUnavailable");
  });
  it("surfaces automatic unlock failure on the remote picture without a modal", async () => {
    await connect();
    fixture.securityNotice = "remoteDesktop.credentialUnlockUnavailable";
    act(() => root.render(<RemoteDesktopScreen />));
    const notice = host.querySelector(
      '[data-testid="remoteDesktop.autoUnlockNotice"]',
    );
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain(
      "remoteDesktop.credentialUnlockUnavailable",
    );
    expect(
      fixture.views["remoteDesktop.autoUnlockNotice"]?.accessibilityRole,
    ).toBe("alert");
    expect(fixture.alert).not.toHaveBeenCalled();
    fixture.clearSecurityNotice.mockImplementation(() => {
      fixture.securityNotice = null;
    });
    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-testid="remoteDesktop.dismissUnlockNotice"]',
        )!
        .click(),
    );
    act(() => root.render(<RemoteDesktopScreen />));
    expect(
      host.querySelector('[data-testid="remoteDesktop.autoUnlockNotice"]'),
    ).toBeNull();
    fixture.securityNotice = "remoteDesktop.credentialUnlockUnavailable";
    act(() => root.render(<RemoteDesktopScreen />));
    act(() => button("operations").click());
    act(() => button("security").click());
    expect(
      host.querySelector('[data-testid="remoteDesktop.autoUnlockNotice"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-testid="remoteDesktop.panelScroll"]')
        ?.textContent,
    ).toContain("remoteDesktop.credentialUnlockUnavailable");
  });
  it("does not reuse Mac eligibility when the route changes to another host", async () => {
    await connect();
    expect(fixture.getHost()).toBe("darwin");
    act(() => button("operations").click());
    act(() => button("security").click());
    expect(
      host.querySelector('[data-testid="remoteDesktop.autoUnlock"]'),
    ).not.toBeNull();
    fixture.deviceId = "other-computer";
    act(() => root.render(<RemoteDesktopScreen />));
    expect(fixture.getHost()).toBeUndefined();
    expect(
      host.querySelector('[data-testid="remoteDesktop.autoUnlock"]'),
    ).toBeNull();
  });
  it.each([
    ["android", "darwin"],
    ["ios", "win32"],
    ["ios", undefined],
  ])(
    "hides unsupported unlock settings for %s / %s while retaining exit locking",
    async (controller, remote) => {
      fixture.platform = controller!;
      fixture.hostPlatform = remote;
      await connect();
      expect(fixture.maybeUnlock).not.toHaveBeenCalled();
      act(() => button("operations").click());
      act(() => button("security").click());
      expect(
        host.querySelector('[data-testid="remoteDesktop.autoUnlock"]'),
      ).toBeNull();
      expect(
        host.querySelector(
          '[data-testid="remoteDesktop.biometricVerification"]',
        ),
      ).toBeNull();
      expect(host.textContent).not.toContain(
        "remoteDesktop.autoUnlockStorageHint",
      );
      expect(host.textContent).not.toContain(
        "remoteDesktop.autoUnlockUnavailable",
      );
      expect(
        host.querySelector('[data-testid="remoteDesktop.lockOnExit"]'),
      ).not.toBeNull();
    },
  );
  it.each([
    [false, undefined, "remoteDesktop.lockOnExitHint", true, false],
    [true, "lock", "remoteDesktop.lockOnExitHint", false, true],
    [true, "privacy-screen", "remoteDesktop.lockOnExitHintPrivacy", false, false],
  ] as const)(
    "follows host idle %s / protection %s in the security panel",
    async (hostIdle, protection, exitHint, idleShown, guidance) => {
      fixture.idleSupported = true;
      fixture.hostIdle = hostIdle;
      fixture.exitProtection = protection;
      await connect();
      act(() => button("operations").click());
      act(() => button("security").click());
      expect(
        host.querySelector('[data-testid="remoteDesktop.idleLock"]') !== null,
      ).toBe(idleShown);
      expect(host.textContent).toContain(exitHint);
      expect(host.textContent?.includes("remoteDesktop.lockedEnablePrivacyHint")).toBe(
        guidance,
      );
    },
  );
  it.each(["light", "dark"])(
    "keeps panel geometry and controls stable across pages and loading in %s",
    async (theme) => {
      fixture.themeMode = theme;
      await connect();
      act(() => button("operations").click());
      const initial = fixture.views["remoteDesktop.panelSurface"].style;
      expect(initial.flat(Infinity)).toContainEqual(
        expect.objectContaining({ height: "50%" }),
      );
      expect(fixture.views["remoteDesktop.panelScroll"].style).toMatchObject({
        flex: 1,
        minHeight: 0,
      });
      const firstScroll = host.querySelector(
        '[data-testid="remoteDesktop.panelScroll"]',
      );
      act(() => button("displaySettings").click());
      expect(fixture.views["remoteDesktop.panelSurface"].style).toEqual(
        initial,
      );
      expect(
        host.querySelector('[data-testid="remoteDesktop.panelScroll"]'),
      ).not.toBe(firstScroll);
      act(() => button("back").click());
      act(() => button("security").click());
      const slot = host.querySelector(
        '[data-testid="remoteDesktop.securityProgressSlot"]',
      );
      const automatic = host.querySelector(
        '[data-testid="remoteDesktop.autoUnlock"]',
      );
      fixture.securityBusy = true;
      act(() => root.render(<RemoteDesktopScreen />));
      expect(
        host.querySelector(
          '[data-testid="remoteDesktop.securityProgressSlot"]',
        ),
      ).toBe(slot);
      expect(
        host.querySelector('[data-testid="remoteDesktop.autoUnlock"]'),
      ).toBe(automatic);
      expect(fixture.views["remoteDesktop.panelSurface"].style).toEqual(
        initial,
      );
      expect(
        fixture.views["remoteDesktop.securityProgressSlot"].style,
      ).toMatchObject({ width: 24, height: 24 });
      expect(host.textContent).not.toContain("remoteDesktop.loadingSettings");
    },
  );
  it.each([false, true])(
    "allows keyboard content height within viewport bounds, landscape=%s",
    async (landscape) => {
      fixture.size = landscape
        ? { width: 844, height: 390 }
        : { width: 390, height: 844 };
      await act(async () => root.render(<RemoteDesktopScreen />));
      await connect();
      act(() => button("keyboard").click());
      act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
      const keys = fixture.views["remoteDesktop.keys"];
      expect(keys).toBeDefined();
      const width = landscape ? 780 : 370;
      act(() =>
        keys.onLayout({ nativeEvent: { layout: { width, height: 200 } } }),
      );
      expect(Boolean(fixture.views["remoteDesktop.key.page"])).toBe(!landscape);
      expect(Boolean(fixture.views["remoteDesktop.key.Backquote"])).toBe(
        landscape,
      );
      if (!landscape) {
        const center = (id: string) => {
          const style = Object.assign(
            {},
            ...fixture.views[`remoteDesktop.key.${id}`].style
              .flat(Infinity)
              .filter(Boolean),
          );
          return {
            nativeEvent: {
              identifier: 1,
              locationX: style.left + style.width / 2,
              locationY: style.top + style.height / 2,
            },
          };
        };
        act(() => keys.onTouchStart(center("page")));
        act(() => keys.onTouchEnd(center("page")));
        expect(fixture.views["remoteDesktop.key.Backquote"]).toBeDefined();
      }
      expect(sent()).toContainEqual({
        type: "events",
        events: [{ kind: "release" }],
      });
    },
  );
  it.each([null, "false", "true", "unreadable"])(
    "waits for the saved lock policy before starting, stored=%s",
    async (stored) => {
      act(() => root.unmount());
      fixture.lockPreferenceFromStorage = true;
      let finish!: (value: string | null) => void;
      let fail!: (error: Error) => void;
      const original = storage.getItem;
      const read = vi.spyOn(storage, "getItem").mockImplementation((key) =>
        key.includes(".lock-on-exit.")
          ? new Promise<string | null>((resolve, reject) => {
              finish = resolve;
              fail = reject;
            })
          : original(key),
      );
      try {
        root = createRoot(host);
        await act(async () => root.render(<RemoteDesktopScreen />));
        await act(async () =>
          fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } }),
        );
        expect(finish).toBeTypeOf("function");
        expect(requests().filter((r) => r.op === "start")).toHaveLength(0);
        await act(async () =>
          stored === "unreadable"
            ? fail(new Error("STORAGE_UNAVAILABLE"))
            : finish(stored),
        );
        expect(requests().filter((r) => r.op === "start")).toEqual([
          { op: "start", displayId: "display", lockOnExit: stored === "true" },
        ]);
      } finally {
        read.mockRestore();
      }
    },
  );
  it.each([true, false])(
    "syncs a changed lock policy immediately and retries after failure, enabled=%s",
    async (enabled) => {
      act(() => root.unmount());
      fixture.lockPreferenceFromStorage = true;
      const key = "cindy.mobile.remote-desktop.lock-on-exit.v1.computer";
      storage.items.set(key, String(!enabled));
      root = createRoot(host);
      await act(async () => root.render(<RemoteDesktopScreen />));
      await connect();
      act(() => button("operations").click());
      act(() => button("security").click());
      let rejectSync!: (error: Error) => void;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "heartbeat"
          ? new Promise((_, reject) => {
              rejectSync = reject;
            })
          : original(...args),
      );
      const toggle = host.querySelector(
        '[data-testid="remoteDesktop.lockOnExit"]',
      ) as HTMLButtonElement;
      await act(async () => toggle.click());
      expect(requests().filter((r) => r.op === "heartbeat")).toEqual([
        { op: "heartbeat", lease: "lease", lockOnExit: enabled },
      ]);
      expect(toggle.getAttribute("aria-checked")).toBe(String(enabled));
      expect(storage.items.get(key)).toBe(String(enabled));
      await act(async () => rejectSync(new Error("offline")));
      expect(toggle.getAttribute("aria-checked")).toBe(String(enabled));
      let finishRenewal!: (value: unknown) => void;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "heartbeat"
          ? new Promise((resolve) => {
              finishRenewal = resolve;
            })
          : original(...args),
      );
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(requests().filter((r) => r.op === "heartbeat")).toHaveLength(2);
      expect(
        requests()
          .filter((r) => r.op === "heartbeat")
          .at(-1),
      ).toMatchObject({ lockOnExit: enabled });
      await act(async () => button("disconnect").click());
      expect(requests().filter((r) => r.op === "stop")).toEqual([
        {
          op: "stop",
          lease: "lease",
          ...(enabled ? { lockScreen: true } : {}),
        },
      ]);
      await act(async () => finishRenewal({ controlling: true }));
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
      expect(goBackGuarded).toHaveBeenCalledTimes(1);
    },
  );
  it("requests lock once on explicit exit, independent of automatic unlock", async () => {
    fixture.lockOnExit = true;
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(requests().find((r) => r.op === "start")).toMatchObject({
      lockOnExit: true,
    });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(
      requests()
        .filter((r) => r.op === "heartbeat")
        .at(-1),
    ).toMatchObject({ lockOnExit: true });
    await act(async () => button("back").click());
    expect(requests().filter((r) => r.op === "stop")).toEqual([
      { op: "stop", lease: "lease", lockScreen: true },
    ]);
    expect(goBackGuarded).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    mounted = false;
    expect(requests().filter((r) => r.lockScreen)).toHaveLength(1);
  });
  it.each([true, false])("sends the default idle policy, saves changes, and ends on background without reopening (protection %s)", async (protect) => {
    fixture.idleSupported = true;
    fixture.nativeMenus = true;
    fixture.lockOnExit = protect;
    await connect();
    expect(requests().find((r) => r.op === "start")).toMatchObject({
      idleTimeoutMinutes: 5,
    });
    act(() => button("operations").click());
    act(() => button("security").click());
    await act(async () =>
      (
        host.querySelector('[data-testid="native-menu.1"]') as HTMLButtonElement
      ).click(),
    );
    expect(
      storage.items.get("cindy.mobile.remote-desktop.idle-timeout.v1.computer"),
    ).toBe("1");
    expect(
      requests()
        .filter((r) => r.op === "heartbeat")
        .at(-1),
    ).toMatchObject({ idleTimeoutMinutes: 1 });
    await act(async () => fixture.appState?.("inactive"));
    expect(requests().some((r) => r.lockScreen)).toBe(false);
    await act(async () => fixture.appState?.("background"));
    expect(requests().filter((r) => r.op === "stop")).toEqual([
      protect
        ? { op: "stop", lease: "lease", lockScreen: true }
        : { op: "stop", lease: "lease" },
    ]);
    await act(async () => fixture.appState?.("active"));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(host.textContent).toContain("remoteDesktop.backgroundDisconnected");
  });
  it("renews before the host lease expires when a heartbeat reply is missing", async () => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    let heartbeats = 0;
    fixture.invoke.mockImplementation((...args) => {
      if (args[2][0].op === "heartbeat" && ++heartbeats === 1) {
        return new Promise((_, reject) => setTimeout(
          () => reject({ code: "INVOKE_TIMEOUT" }),
          resolveMobileInvokeTimeoutMs(args[1], args[2]) ?? 30_000,
        ));
      }
      return original(...args);
    });
    await act(async () => vi.advanceTimersByTimeAsync(11_000));
    expect(heartbeats).toBeGreaterThanOrEqual(2);
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });

  it("keeps the host idle clock alive during a transient protected reconnect", async () => {
    fixture.idleSupported = true;
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    let first = true;
    fixture.invoke.mockImplementation((...args) => {
      if (args[2][0].op === "heartbeat" && first) {
        first = false;
        return Promise.reject(new Error("DESKTOP_LEASE_EXPIRED"));
      }
      return original(...args);
    });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(
      requests()
        .filter((r) => r.op === "start")
        .at(-1),
    ).toMatchObject({ resume: true, idleTimeoutMinutes: 5 });
  });
  it("locks a late start reply after protected background exit without reopening", async () => {
    fixture.idleSupported = true;
    fixture.lockOnExit = true;
    let finish!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "start"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : original(...args),
    );
    await act(async () =>
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } }),
    );
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    await act(async () => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    await act(async () =>
      finish({ lease: "late", display, controlling: true }),
    );
    expect(requests().filter((r) => r.op === "stop")).toEqual([
      { op: "stop", lease: "late", lockScreen: true },
    ]);
    await act(async () => {
      AppState.currentState = "active";
      fixture.appState!("active");
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });
  it.each(["linux", "darwin"])(
    "does not auto-unlock %s while recovering a protected connection",
    async (platform) => {
      fixture.hostPlatform = platform;
      fixture.idleSupported = true;
      await connect();
      expect(fixture.maybeUnlock).toHaveBeenCalledOnce();
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) => {
        if (args[2][0].op === "heartbeat")
          return Promise.reject(new Error("DESKTOP_LEASE_EXPIRED"));
        if (args[2][0].op === "start" && args[2][0].resume)
          return Promise.reject(new Error("DESKTOP_STOPPED"));
        return original(...args);
      });
      await act(async () => vi.advanceTimersByTimeAsync(6000));
      expect(
        requests()
          .filter((r) => r.op === "start")
          .at(-1),
      ).toMatchObject({ resume: true });
      expect(fixture.maybeUnlock).toHaveBeenCalledOnce();
      expect(host.textContent).toContain("remoteDesktop.hostDisconnected");
    },
  );
  it.each([
    ["darwin", 2],
    ["linux", 1],
  ])(
    "auto-unlocks %s on a foreground return after background release",
    async (platform, unlocks) => {
      fixture.hostPlatform = platform;
      await connect();
      expect(fixture.maybeUnlock).toHaveBeenCalledOnce();
      await act(async () => {
        AppState.currentState = "background";
        fixture.appState!("background");
      });
      await act(async () => {
        AppState.currentState = "active";
        fixture.appState!("active");
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(
        requests()
          .filter((r) => r.op === "start")
          .at(-1),
      ).toMatchObject({ resume: true });
      expect(fixture.resetUnlockAttempt).toHaveBeenCalled();
      expect(fixture.maybeUnlock).toHaveBeenCalledTimes(unlocks);
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "heartbeat"
          ? Promise.reject(new Error("DESKTOP_LEASE_EXPIRED"))
          : original(...args),
      );
      await act(async () => vi.advanceTimersByTimeAsync(6000));
      fixture.invoke.mockImplementation(original);
      await act(async () => vi.advanceTimersByTimeAsync(6000));
      expect(requests().filter((r) => r.op === "start").length).toBeGreaterThan(
        2,
      );
      expect(fixture.maybeUnlock).toHaveBeenCalledTimes(unlocks);
    },
  );
  it("auto-unlocks darwin when focus returns after leaving released the lease", async () => {
    fixture.hostPlatform = "darwin";
    await connect();
    expect(fixture.maybeUnlock).toHaveBeenCalledOnce();
    fixture.focused = false;
    act(() => root.render(<RemoteDesktopScreen />));
    fixture.focused = true;
    await act(async () => root.render(<RemoteDesktopScreen />));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(
      requests()
        .filter((r) => r.op === "start")
        .at(-1),
    ).toMatchObject({ resume: true });
    expect(fixture.maybeUnlock).toHaveBeenCalledTimes(2);
  });
  it("reads an explicit never override before starting a protected-capable host", async () => {
    act(() => root.unmount());
    storage.items.set(
      "cindy.mobile.remote-desktop.idle-timeout.v1.computer",
      "0",
    );
    fixture.idleSupported = true;
    root = createRoot(host);
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(requests().find((r) => r.op === "start")).toMatchObject({
      idleTimeoutMinutes: 0,
    });
  });
  it("does not lock for Face ID inactivity or background recovery", async () => {
    fixture.lockOnExit = true;
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    await act(async () => fixture.appState?.("inactive"));
    expect(requests().some((r) => r.lockScreen)).toBe(false);
    await act(async () => fixture.appState?.("background"));
    expect(requests().some((r) => r.lockScreen)).toBe(false);
  });
  it("keeps the security panel and lease while Face ID temporarily interrupts active native PiP viewing", async () => {
    fixture.nativeMedia = true;
    fixture.pipEnabled = true;
    fixture.securityBusy = true;
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    await nativePresentation("pipCapability", { supported: true });
    act(() => button("operations").click());
    await act(async () => fixture.appState?.("inactive"));
    await act(async () => vi.advanceTimersByTimeAsync(4500));
    expect(requests().filter((r) => r.op === "presentation" && r.enabled)).toHaveLength(0);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });
  it.each([true, false])(
    "handles route unmount with lock support %s",
    async (supported) => {
      fixture.lockOnExit = true;
      fixture.lockSupported = supported;
      await act(async () => root.render(<RemoteDesktopScreen />));
      await connect();
      act(() => root.unmount());
      mounted = false;
      expect(requests().filter((r) => r.op === "stop")).toEqual([
        {
          op: "stop",
          lease: "lease",
          ...(supported ? { lockScreen: true } : {}),
        },
      ]);
    },
  );
  it("shows a lock failure instead of reporting a successful lock", async () => {
    fixture.lockOnExit = true;
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].lockScreen
        ? Promise.reject(new Error("DESKTOP_LOCK_FAILED"))
        : original(...args),
    );
    await act(async () => button("back").click());
    expect(fixture.alert).toHaveBeenCalledWith(
      "remoteDesktop.lockOnExit",
      "remoteDesktop.lockOnExitFailed",
    );
  });
  it("locks once when navigation blurs before unmount", async () => {
    fixture.lockOnExit = true;
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    fixture.focused = false;
    await act(async () => root.render(<RemoteDesktopScreen />));
    act(() => root.unmount());
    mounted = false;
    expect(requests().filter((r) => r.op === "stop")).toEqual([
      { op: "stop", lease: "lease", lockScreen: true },
    ]);
  });
  it("prepares Linux unlock before capture without waiting for a first frame", async () => {
    fixture.hostPlatform = "linux";
    let finish!: () => void;
    const prompt = vi.fn();
    fixture.maybeUnlock.mockImplementationOnce(async (beforeAuthentication) => {
      await beforeAuthentication!();
      prompt();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await act(async () => {
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
    });
    expect(prompt).toHaveBeenCalledOnce();
    expect(requests().some((r) => r.op === "start")).toBe(false);
    await act(async () => {
      finish();
    });
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });
  it.each(["framePresented", "streaming"])(
    "prepares authentication alongside capture and waits for %s before Face ID",
    async (firstFrame) => {
      let finishUnlock!: () => void;
      const prompt = vi.fn();
      fixture.maybeUnlock.mockImplementationOnce(
        async (beforeAuthentication) => {
          await beforeAuthentication!();
          prompt();
          await new Promise<void>((resolve) => {
            finishUnlock = resolve;
          });
        },
      );
      await act(async () => {
        fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
      });
      expect(requests().filter((r) => r.op === "capabilities")).toHaveLength(1);
      expect(requests().some((r) => r.op === "start")).toBe(true);
      expect(sent().some((m) => m.type === "init")).toBe(true);
      expect(fixture.maybeUnlock).toHaveBeenCalledTimes(1);
      expect(prompt).not.toHaveBeenCalled();

      await act(async () => {
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: firstFrame,
              epoch: "lease",
            }),
          },
        });
      });
      expect(fixture.maybeUnlock).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(
        host.querySelector('[data-testid="remoteDesktop.connectingStatus"]'),
      ).toBeNull();
      const stops = requests().filter((r) => r.op === "stop").length;
      await act(async () => {
        AppState.currentState = "inactive";
        fixture.appState!("inactive");
        fixture.message!({
          nativeEvent: { data: '{"type":"streaming","epoch":"lease"}' },
        });
        fixture.message!({
          nativeEvent: { data: '{"type":"framePresented","epoch":"lease"}' },
        });
        await vi.advanceTimersByTimeAsync(3000);
      });
      expect(requests().some((r) => r.op === "heartbeat")).toBe(true);
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(stops);
      expect(fixture.maybeUnlock).toHaveBeenCalledTimes(1);
      await act(async () => {
        finishUnlock();
        AppState.currentState = "active";
        fixture.appState!("active");
      });
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(stops);
    },
  );
  it("does not unlock for a stale frame or a frame arriving after leaving", async () => {
    const prompt = vi.fn();
    let outcome!: Promise<string>;
    fixture.maybeUnlock.mockImplementationOnce(async (beforeAuthentication) => {
      outcome = beforeAuthentication!().then(
        () => {
          prompt();
          return "shown";
        },
        (error: Error) => error.message,
      );
      await outcome;
    });
    await act(async () => {
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
      fixture.message!({
        nativeEvent: { data: '{"type":"framePresented","epoch":"old-lease"}' },
      });
    });
    expect(fixture.maybeUnlock).toHaveBeenCalledTimes(1);
    expect(prompt).not.toHaveBeenCalled();
    fixture.focused = false;
    await act(async () => root.render(<RemoteDesktopScreen />));
    await act(async () => {
      fixture.message!({
        nativeEvent: { data: '{"type":"framePresented","epoch":"lease"}' },
      });
    });
    expect(await outcome).toBe("CREDENTIAL_CANCELLED");
    expect(prompt).not.toHaveBeenCalled();
  });
  it("places optional unlock under Operation Security without gating the desktop", async () => {
    await connect();
    expect(requests().some((request) => request.op === "start")).toBe(true);
    act(() => button("operations").click());
    const security = host.querySelector(
      '[data-testid="remoteDesktop.security"]',
    ) as HTMLButtonElement;
    const displaySettings = [...host.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("remoteDesktop.displaySettings"),
    )!;
    expect(
      displaySettings.compareDocumentPosition(security) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    act(() => security.click());
    expect(host.textContent).toContain("remoteDesktop.autoUnlockStorageHint");
    const automatic = host.querySelector(
      '[data-testid="remoteDesktop.autoUnlock"]',
    ) as HTMLButtonElement;
    const biometric = host.querySelector(
      '[data-testid="remoteDesktop.biometricVerification"]',
    ) as HTMLButtonElement;
    expect(automatic.getAttribute("aria-checked")).toBe("false");
    expect(automatic.disabled).toBe(false);
    expect(biometric).toBeNull();
    fixture.securityAutoUnlock = true;
    act(() => root.render(<RemoteDesktopScreen />));
    expect(
      (
        host.querySelector(
          '[data-testid="remoteDesktop.biometricVerification"]',
        ) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    await act(async () => button("back").click());
    expect(
      host.querySelector('[data-testid="remoteDesktop.security"]'),
    ).not.toBeNull();
  });
  it("keeps video and control when playback fails without changing the sound preference", async () => {
    fixture.systemAudio = true;
    fixture.playback.mockImplementation(async (enabled) => {
      if (enabled) throw new Error("audio interrupted");
    });
    await connect();
    expect(sent().find((m) => m.type === "init")).toMatchObject({
      audio: false,
    });
    expect(sent().find((m) => m.type === "control")).toMatchObject({
      enabled: true,
    });
    expect(fixture.playback).toHaveBeenLastCalledWith(false);
    await viewerMessage({ type: "iceConfig", attemptId: "attempt" });
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "offer",
            epoch: "lease",
            sdp: "sdp",
            attemptId: "attempt",
          }),
        },
      });
    });
    expect(requests().find((r) => r.op === "offer").settings.audio).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    act(() => button("operations").click());
    expect(host.textContent).toContain("remoteDesktop.audioUnavailable");
    expect(button("sound").getAttribute("aria-selected")).toBe("true");
    fixture.playback.mockResolvedValue(undefined);
    await act(async () => button("sound").click());
    act(() =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "streaming", epoch: "lease" }),
        },
      }),
    );
    await act(async () => button("sound").click());
    expect(
      sent()
        .filter((m) => m.type === "videoSettings")
        .at(-1),
    ).toMatchObject({ audio: true });
    expect(host.textContent).not.toContain("remoteDesktop.audioUnavailable");
  });
  it("keeps the Android landscape toolbar and Controls outside the system navigation area", async () => {
    fixture.platform = "android";
    fixture.size = { width: 914, height: 411 };
    fixture.safe = { top: 0, bottom: 0, left: 50, right: 48 };
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    const toolbarWidth = 68;
    act(() => {
      fixture.views["remoteDesktop.toolbarPosition"].onLayout({
        nativeEvent: { layout: { width: toolbarWidth, height: 411 } },
      });
      button("operations").click();
    });

    for (const { left, right, bottom } of [
      { left: 50, right: 48, bottom: 0 },
      { left: 48, right: 50, bottom: 0 },
      { left: 50, right: 0, bottom: 24 },
      { left: 0, right: 0, bottom: 0 },
    ]) {
      fixture.safe = { top: 0, left, right, bottom };
      act(() => root.render(<RemoteDesktopScreen />));
      const style = Object.assign(
        {},
        ...fixture.views["remoteDesktop.toolbarPosition"].style
          .flat(Infinity)
          .filter(Boolean),
      );
      expect(style).toMatchObject({ right, bottom, paddingBottom: 0 });
      const panelWrapper = host.querySelector(
        '[data-testid="remoteDesktop.operationsPanel"]',
      )?.parentElement;
      expect(panelWrapper).toBeTruthy();
      const panelStyle = Object.assign(
        {},
        ...[fixture.viewStyles.get(panelWrapper!)].flat(Infinity).filter(Boolean),
      );
      expect(panelStyle).toMatchObject({ right: toolbarWidth + right, bottom });
    }
  });
  it("moves the centered rail opposite the island in both landscape directions", async () => {
    fixture.size = { width: 874, height: 402 };
    for (const islandRight of [false, true, false]) {
      fixture.safe = { top: 0, bottom: 21, left: 62, right: 62 };
      act(() => root.render(<RemoteDesktopScreen />));
      act(() =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: "orientation",
              angle: islandRight ? -90 : 90,
            }),
          },
        }),
      );
      const rail = fixture.views["remoteDesktop.toolbarPosition"];
      const style = Object.assign(
        {},
        ...rail.style.flat(Infinity).filter(Boolean),
      );
      expect(style).toMatchObject({
        top: 0,
        bottom: 21,
        justifyContent: "center",
        paddingBottom: 0,
      });
      expect(style.left).toBe(islandRight ? 0 : undefined);
      expect(style.right).toBe(islandRight ? undefined : 0);
      expect(style.paddingLeft).toBe(islandRight ? 16 : 0);
      expect(style.paddingRight).toBe(islandRight ? 0 : 16);
      act(() =>
        rail.onLayout({ nativeEvent: { layout: { width: 68, height: 381 } } }),
      );
      expect(
        sent()
          .filter((m) => m.type === "mouseButtons")
          .at(-1),
      ).toMatchObject({
        leftInset: 0,
        rightInset: 0,
      });
    }
  });
  it("keeps the landscape back button in the corner when only the long edge is inset", async () => {
    fixture.size = { width: 874, height: 402 };
    fixture.safe = { top: 0, bottom: 21, left: 62, right: 62 };
    for (const islandRight of [false, true]) {
      act(() => root.render(<RemoteDesktopScreen />));
      act(() =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: "orientation",
              angle: islandRight ? -90 : 90,
            }),
          },
        }),
      );
      const style = Object.assign(
        {},
        ...fixture.views["remoteDesktop.backPosition"].style
          .flat(Infinity)
          .filter(Boolean),
      );
      expect(style.left).toBe(20);
    }
  });
  it("shifts the landscape back button when a cutout occupies the top-left corner", async () => {
    fixture.size = { width: 874, height: 402 };
    fixture.safe = { top: 24, bottom: 21, left: 48, right: 0 };
    act(() => root.render(<RemoteDesktopScreen />));
    act(() =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "orientation", angle: 90 }),
        },
      }),
    );
    const style = Object.assign(
      {},
      ...fixture.views["remoteDesktop.backPosition"].style
        .flat(Infinity)
        .filter(Boolean),
    );
    expect(style.left).toBe(68);
  });
  it("honors Android landscape left insets even when the top edge is clear", async () => {
    fixture.platform = "android";
    fixture.size = { width: 874, height: 402 };
    fixture.safe = { top: 0, bottom: 21, left: 62, right: 62 };
    act(() => root.render(<RemoteDesktopScreen />));
    act(() =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "orientation", angle: 90 }),
        },
      }),
    );
    const style = Object.assign(
      {},
      ...fixture.views["remoteDesktop.backPosition"].style
        .flat(Infinity)
        .filter(Boolean),
    );
    expect(style.left).toBe(78);
  });
  it("does not treat Android status-bar plus mid-edge inset as an iOS island", async () => {
    fixture.platform = "android";
    fixture.size = { width: 874, height: 402 };
    fixture.safe = { top: 24, bottom: 21, left: 62, right: 62 };
    act(() => root.render(<RemoteDesktopScreen />));
    act(() =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "orientation", angle: 90 }),
        },
      }),
    );
    const style = Object.assign(
      {},
      ...fixture.views["remoteDesktop.backPosition"].style
        .flat(Infinity)
        .filter(Boolean),
    );
    expect(style.left).toBe(78);
  });
  it("restores a centered bottom toolbar after a full rotation without remounting the viewer", async () => {
    await connect();
    const viewer = host.querySelector('[data-testid="remoteDesktop.viewer"]');
    const firstToolbar = host.querySelector(
      '[data-testid="remoteDesktop.toolbarPosition"]',
    );
    for (const angle of [90, 180, 270, 0]) {
      const landscape = angle === 90 || angle === 270;
      fixture.size = landscape
        ? { width: 874, height: 402 }
        : { width: 402, height: 874 };
      fixture.safe = landscape
        ? { top: 0, bottom: 21, left: 62, right: 62 }
        : { top: 59, bottom: 34, left: 0, right: 0 };
      act(() => {
        root.render(<RemoteDesktopScreen />);
        fixture.message!({
          nativeEvent: { data: JSON.stringify({ type: "orientation", angle }) },
        });
      });
      expect(
        sent()
          .filter((message) => message.type === "mouseButtons")
          .at(-1),
      ).toMatchObject({
        topInset: landscape ? fixture.safe.top : 123,
        bottomInset: landscape ? 0 : 94,
      });
      if (!landscape) {
        const style = Object.assign(
          {},
          ...fixture.views["remoteDesktop.toolbarPosition"].style
            .flat(Infinity)
            .filter(Boolean),
        );
        expect(style).toMatchObject({
          left: 0,
          right: 0,
          bottom: 0,
          alignItems: "center",
          paddingLeft: 0,
          paddingRight: 0,
        });
        expect(style.top).toBeUndefined();
      }
      expect(host.querySelector('[data-testid="remoteDesktop.viewer"]')).toBe(
        viewer,
      );
    }
    expect(
      host.querySelector('[data-testid="remoteDesktop.toolbarPosition"]'),
    ).not.toBe(firstToolbar);
  });
  it("keeps the Android wheel beside the landscape toolbar and restores its portrait position", async () => {
    fixture.platform = "android";
    fixture.size = { width: 1000, height: 800 };
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("operations").click());
    await act(async () => button("showMouseButtons").click());
    act(() => button("close").click());

    const mouseButtons = () =>
      sent().findLast((message) => message.type === "mouseButtons");
    expect(mouseButtons()).toMatchObject({
      enabled: true,
      wheelRightInset: 68,
      rightInset: 0,
    });

    fixture.size = { width: 800, height: 1000 };
    act(() => root.render(<RemoteDesktopScreen />));
    expect(mouseButtons()).toMatchObject({
      enabled: true,
      wheelRightInset: 0,
      rightInset: 0,
    });
  });
  it("keeps Android portrait fit when the IME shrinks the window, but follows real rotation", async () => {
    fixture.platform = "android";
    fixture.displaySize = { width: 390, height: 640 };
    fixture.size = { width: 390, height: 616 };
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(sent().find((message) => message.type === "init")).toMatchObject({
      fillHeight: false,
    });
    const viewer = host.querySelector('[data-testid="remoteDesktop.viewer"]');
    for (const height of [300, 616, 280]) {
      fixture.size = { width: 390, height };
      act(() => root.render(<RemoteDesktopScreen />));
      expect(
        sent()
          .filter((message) => message.type === "viewport")
          .at(-1),
      ).toMatchObject({ fillHeight: false });
      expect(host.querySelector('[data-testid="remoteDesktop.viewer"]')).toBe(
        viewer,
      );
    }
    fixture.displaySize = { width: 640, height: 390 };
    fixture.size = { width: 640, height: 200 };
    act(() => root.render(<RemoteDesktopScreen />));
    expect(
      sent()
        .filter((message) => message.type === "viewport")
        .at(-1),
    ).toMatchObject({ fillHeight: true });
  });
  it("restores the portrait top inset while the native safe area still reports landscape", async () => {
    await connect();
    const topInset = () =>
      sent()
        .filter((message) => message.type === "mouseButtons")
        .at(-1)?.topInset;
    expect(topInset()).toBe(123);

    fixture.size = { width: 874, height: 402 };
    fixture.safe = { top: 0, bottom: 21, left: 62, right: 62 };
    act(() => root.render(<RemoteDesktopScreen />));
    expect(topInset()).toBe(0);

    fixture.size = { width: 402, height: 874 };
    act(() => root.render(<RemoteDesktopScreen />));
    expect(topInset()).toBe(123);
  });
  it("preserves a valid side safe area on a modern tall window", async () => {
    fixture.iosVersion = 27;
    fixture.size = { width: 600, height: 900 };
    fixture.safe = { top: 0, bottom: 20, left: 60, right: 0 };
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(
      sent()
        .filter((message) => message.type === "mouseButtons")
        .at(-1)?.topInset,
    ).toBe(64);
  });
  it("opens the phone keyboard only for an editable tap and keeps a dismissed keyboard down", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const op = args[2][0].op;
      if (op === "editableClick") return { editable: args[2][0].sequence === 2 };
      const result = await original(...args);
      return op === "capabilities" ? { ...result, editableClick: true } : result;
    });
    await connect();
    const panel = () => host.querySelector('[data-testid="remoteDesktop.keyboardPanel"]');
    const tap = async (sequence: number) => {
      await act(async () => fixture.message!({ nativeEvent: { data: JSON.stringify({
        type: "input", epoch: "lease", sequence, fieldTap: true, events: [
          { kind: "button", button: 0, down: true, x: 0.5, y: 0.5 },
          { kind: "button", button: 0, down: false, x: 0.5, y: 0.5 },
        ],
      }) } }));
      await act(async () => vi.advanceTimersByTimeAsync(120));
    };
    await tap(1);
    expect(panel()).toBeNull();
    await tap(2);
    expect(panel()).not.toBeNull();
    act(() => fixture.keyboardListeners.keyboardDidShow({ endCoordinates: { screenY: 510, height: 334 } }));
    act(() => fixture.keyboardListeners.keyboardDidHide({}));
    await act(async () => vi.advanceTimersByTimeAsync(150));
    expect(panel()).toBeNull();
  });
  it("prepares the portrait camera before focusing and keeps dismissal gestures off the picture", async () => {
    await connect();
    act(() => button("keyboard").click());
    const open = sent().findIndex(m => m.type === "mouseButtons" && m.keyboardActive);
    const focus = sent().findIndex(m => m.type === "keyboard" && m.enabled);
    expect(open).toBeGreaterThanOrEqual(0);
    expect(open).toBeLessThan(focus);
    const gesture = host.querySelector('[data-testid="remoteDesktop.keyboardGesture"]');
    expect(gesture?.contains(host.querySelector('[data-testid="remoteDesktop.media"]'))).toBe(false);
    expect(gesture?.contains(host.querySelector('[data-testid="remoteDesktop.keyboardSurface"]'))).toBe(true);
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    expect(sent().filter(m => m.type === "mouseButtons").at(-1)?.keyboardActive).toBe(true);
    act(() => button("close").click());
    expect(sent().filter(m => m.type === "mouseButtons").at(-1)?.keyboardActive).toBe(false);
  });

  it.each([false, true])("passes iOS frame timing to the camera with reduced motion %s", async reduced => {
    motionPreference.value = reduced;
    fixture.size = { width: 844, height: 390 };
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("keyboard").click());
    act(() => fixture.views["remoteDesktop.keyboardPanel"].onLayout({ nativeEvent: { layout: { height: 48 } } }));
    for (const [screenY, duration] of [[210, 250], [175, 120]]) {
      act(() => fixture.keyboardListeners.keyboardWillChangeFrame({ endCoordinates: { screenY }, duration }));
      expect(sent().filter(m => m.type === "mouseButtons").at(-1)).toMatchObject({
        keyboardActive: true, keyboardMotionMs: reduced ? 0 : duration, bottomInset: 438 - screenY,
      });
    }
  });

  it("dismisses the computer keyboard after a downward swipe and releases held keys", async () => {
    await connect();
    liveKeyboard.value = 324;
    act(() => button("keyboard").click());
    expect(fixture.views["remoteDesktop.keyboardSpacer"].style.height).toBe(324);
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    expect(deckPan.enabled).toHaveBeenLastCalledWith(true);
    const endDrag = deckPan.onEnd.mock.calls.at(-1)![0];
    act(() => endDrag({ translationY: 8, velocityY: 100 }));
    expect(host.querySelector('[data-testid="remoteDesktop.keyboardPanel"]')).not.toBeNull();
    act(() => endDrag({ translationY: 240, velocityY: 300 }));
    expect(host.querySelector('[data-testid="remoteDesktop.keyboardPanel"]')).toBeNull();
    expect(sent()).toContainEqual(expect.objectContaining({ type: "events", events: [{ kind: "release" }] }));
  });
  it.each([false, true, null])("respects reduced motion (%s) for deck settle and cancellation", async (preference) => {
    motionPreference.value = preference;
    await connect();
    act(() => button("keyboard").click());
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    const endDrag = deckPan.onEnd.mock.calls.at(-1)![0];
    const finalize = deckPan.onFinalize.mock.calls.at(-1)![0];
    const duration = preference === false ? motionDuration.fast : 0;
    act(() => endDrag({ translationY: 8, velocityY: 100 }));
    expect(withTiming).toHaveBeenLastCalledWith(0, expect.objectContaining({ duration }), expect.any(Function));
    expect(host.querySelector('[data-testid="remoteDesktop.keyboardPanel"]')).not.toBeNull();
    act(() => finalize({}, false));
    expect(withTiming).toHaveBeenLastCalledWith(0, expect.objectContaining({ duration }));
    act(() => endDrag({ translationY: 240, velocityY: 300 }));
    expect(withTiming).toHaveBeenLastCalledWith(expect.any(Number), expect.objectContaining({ duration }), expect.any(Function));
    expect(host.querySelector('[data-testid="remoteDesktop.keyboardPanel"]')).toBeNull();
    expect(sent()).toContainEqual(expect.objectContaining({ type: "events", events: [{ kind: "release" }] }));
  });
  it("sends the dragged fraction and cancellation of the landscape keyboard", async () => {
    fixture.size = { width: 844, height: 390 };
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("keyboard").click());
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    act(() => fixture.views["remoteDesktop.keyboardPanel"].onLayout({ nativeEvent: { layout: { height: 280 } } }));
    act(() => deckPan.onUpdate.mock.calls.at(-1)![0]({ translationY: 140 }));
    expect(sent().at(-1)).toMatchObject({ type: "keyboardSlide", fraction: 0.5, settle: false });
    act(() => deckPan.onFinalize.mock.calls.at(-1)![0]({}, false));
    expect(sent().at(-1)).toMatchObject({ type: "keyboardSlide", fraction: 0, settle: true });
  });
  it("overlays landscape keyboards and includes their measured occlusion", async () => {
    liveKeyboard.value = 210;
    fixture.size = { width: 844, height: 390 };
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("keyboard").click());
    expect(fixture.views["remoteDesktop.keyboardSpacer"].style.height).toBe(0);
    const panel = () => fixture.views["remoteDesktop.keyboardPanel"];
    expect(panel().style.flat(Infinity)).toContainEqual(
      expect.objectContaining({ position: "absolute" }),
    );
    act(() => panel().onLayout({ nativeEvent: { layout: { height: 60 } } }));
    act(() =>
      fixture.keyboardListeners.keyboardWillChangeFrame({
        endCoordinates: { screenY: 180 },
      }),
    );
    expect(panel().style.flat(Infinity)).toContainEqual(expect.objectContaining({ transform: [{ translateY: -210 }] }));
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({
      bottomInset: 270,
      keyboardOpen: true,
    });
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    act(() => panel().onLayout({ nativeEvent: { layout: { height: 280 } } }));
    expect(panel().style.flat(Infinity)).toContainEqual({ bottom: 0 });
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({
      bottomInset: 280,
      keyboardOpen: true,
    });
    act(() => button("close").click());
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({
      bottomInset: 0,
      keyboardOpen: false,
    });
  });

  it("keeps the keys under the rising iOS keyboard, sized to match it, then swaps to the bar", async () => {
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("keyboard").click());
    const surface = () =>
      Object.assign(
        {},
        ...[fixture.views["remoteDesktop.keyboardSurface"].style]
          .flat(Infinity)
          .filter(Boolean),
      );
    const avoiding = () => fixture.views["remoteDesktop.keyboardPanel"];
    expect(avoiding()).toBeDefined();
    act(() =>
      fixture.keyboardListeners.keyboardDidShow({
        endCoordinates: { screenY: 500, height: 344 },
      }),
    );
    expect(surface().height).toBe(44);
    const mode = () => fixture.views["remoteDesktop.keyboardMode"];
    act(() => mode().onPress());
    const keysHeight = surface().height;
    expect(keysHeight).toBeGreaterThan(44 + 220);
    act(() => mode().onPress());
    expect(surface().height).toBe(keysHeight);
    act(() =>
      fixture.keyboardListeners.keyboardDidShow({
        endCoordinates: { screenY: 500, height: 344 },
      }),
    );
    expect(surface().height).toBe(44);
  });

  it("drops latched modifiers when the app goes inactive", async () => {
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("keyboard").click());
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    const keys = fixture.views["remoteDesktop.keys"];
    act(() =>
      keys.onLayout({ nativeEvent: { layout: { width: 370, height: 276 } } }),
    );
    const tap = (id: string) => {
      const style = Object.assign(
        {},
        ...fixture.views[`remoteDesktop.key.${id}`].style
          .flat(Infinity)
          .filter(Boolean),
      );
      const event = {
        nativeEvent: {
          identifier: 1,
          locationX: style.left + style.width / 2,
          locationY: style.top + style.height / 2,
        },
      };
      act(() => fixture.views["remoteDesktop.keys"].onTouchStart(event));
      act(() => fixture.views["remoteDesktop.keys"].onTouchEnd(event));
    };
    tap("ShiftLeft");
    act(() => {
      AppState.currentState = "inactive";
      fixture.appState!("inactive");
    });
    act(() => {
      AppState.currentState = "active";
      fixture.appState!("active");
    });
    fixture.post.mockClear();
    tap("KeyA");
    expect(
      sent()
        .filter((m) => m.type === "events")
        .flatMap((m: any) => m.events),
    ).toEqual([
      { kind: "key", code: "KeyA", down: true },
      { kind: "key", code: "KeyA", down: false },
    ]);
  });

  it("presses a still-held modifier again after the clipboard control released input", async () => {
    fixture.nativeMenus = true;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const result = await original(...args);
      return args[2][0].op === "capabilities"
        ? { ...result, clipboardText: true }
        : result;
    });
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("keyboard").click());
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    const keys = fixture.views["remoteDesktop.keys"];
    act(() =>
      keys.onLayout({ nativeEvent: { layout: { width: 370, height: 276 } } }),
    );
    const at = (id: string, identifier: number) => {
      const style = Object.assign(
        {},
        ...fixture.views[`remoteDesktop.key.${id}`].style
          .flat(Infinity)
          .filter(Boolean),
      );
      return {
        nativeEvent: {
          identifier,
          locationX: style.left + style.width / 2,
          locationY: style.top + style.height / 2,
        },
      };
    };
    act(() => keys.onTouchStart(at("ShiftLeft", 1)));
    act(() => keys.onTouchStart(at("KeyA", 2)));
    act(() => keys.onTouchEnd(at("KeyA", 2)));
    fixture.post.mockClear();
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('[data-testid="native-menu.paste"]')!
        .click(),
    );
    expect(
      sent()
        .filter((m) => m.type === "events")
        .flatMap((m: any) => m.events)
        .slice(0, 2),
    ).toEqual([
      { kind: "release" },
      { kind: "key", code: "ShiftLeft", down: true },
    ]);
  });

  it.each(["darwin", "win32"])("starts %s virtual keyboard copy sync only after a pending paste gate sends the copy key", async (platform) => {
    vi.useFakeTimers();
    const { remotePresentation } = await import(
      "../../../modules/cindy-remote-presentation/src"
    );
    const mutablePresentation = remotePresentation as Record<string, unknown>;
    let localVersion = "1";
    let remoteVersion = 1;
    let releasePaste!: () => void;
    const copyReads = vi.fn();
    mutablePresentation.clipboardVersion = vi.fn(async () => localVersion);
    mutablePresentation.readClipboard = vi.fn(async () =>
      JSON.stringify({ text: "phone-text" }),
    );
    mutablePresentation.syncClipboard = vi.fn(async () => {
      localVersion = String(Number(localVersion) + 1);
      return localVersion;
    });
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const op = args[2][0];
      if (op.op === "capabilities") {
        const result = await original(...args);
        return {
          ...result,
          platform,
          clipboardText: true,
          clipboardContent: true,
          clipboardSync: true,
          clipboardInline: true,
        };
      }
      if (op.op === "clipboardSync") return { enabled: true };
      if (op.op === "clipboardVersion") return { version: String(remoteVersion) };
      if (op.op === "clipboardContent" && op.action === "paste") {
        await new Promise<void>((resolve) => {
          releasePaste = resolve;
        });
        remoteVersion++;
        return { version: String(remoteVersion) };
      }
      if (op.op === "clipboardContent" && op.action === "copy") {
        copyReads();
        const data = JSON.stringify({ text: "computer-copied" });
        return { length: data.length, data };
      }
      return original(...args);
    });
    try {
      await act(async () => root.render(<RemoteDesktopScreen />));
      await connect();
      await act(async () => {
        await Promise.resolve();
      });
      act(() => button("keyboard").click());
      act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
      const keys = fixture.views["remoteDesktop.keys"];
      act(() =>
        keys.onLayout({ nativeEvent: { layout: { width: 370, height: 276 } } }),
      );
      const at = (id: string, identifier: number) => {
        const style = Object.assign(
          {},
          ...fixture.views[`remoteDesktop.key.${id}`].style
            .flat(Infinity)
            .filter(Boolean),
        );
        return {
          nativeEvent: {
            identifier,
            locationX: style.left + style.width / 2,
            locationY: style.top + style.height / 2,
          },
        };
      };
      const tap = (key: string) => {
        act(() => keys.onTouchStart(at(key, 2)));
        act(() => keys.onTouchEnd(at(key, 2)));
      };
      fixture.post.mockClear();
      if (platform === "win32") {
        tap("page");
        tap("ShiftLeft");
        tap("Insert");
        tap("ControlLeft.left");
        tap("Insert");
      } else {
        act(() => keys.onTouchStart(at("MetaLeft.left", 1)));
        tap("KeyV");
        tap("KeyC");
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      const eventsBeforeRelease = sent()
        .filter((m) => m.type === "events")
        .flatMap((m: any) => m.events);
      expect(eventsBeforeRelease).toEqual([]);
      expect(copyReads).not.toHaveBeenCalled();
      releasePaste();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const eventsAfterRelease = sent()
        .filter((m) => m.type === "events")
        .flatMap((m: any) => m.events);
      expect(eventsAfterRelease.map((e: any) => `${e.code}:${e.down}`)).toEqual(
        platform === "win32" ? [
          "ShiftLeft:true",
          "Insert:true",
          "Insert:false",
          "ShiftLeft:false",
          "ControlLeft:true",
          "Insert:true",
          "Insert:false",
          "ControlLeft:false",
        ] : [
          "MetaLeft:true",
          "KeyV:true",
          "KeyV:false",
          "KeyC:true",
          "KeyC:false",
        ],
      );
      remoteVersion++;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(179);
      });
      expect(copyReads).not.toHaveBeenCalled();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(copyReads).toHaveBeenCalledTimes(1);
    } finally {
      delete mutablePresentation.clipboardVersion;
      delete mutablePresentation.readClipboard;
      delete mutablePresentation.syncClipboard;
      vi.useRealTimers();
    }
  });

  it("falls back to the bar when no system keyboard rises, as with a hardware keyboard", async () => {
    vi.useFakeTimers();
    try {
      await act(async () => root.render(<RemoteDesktopScreen />));
      await connect();
      act(() => button("keyboard").click());
      const mode = () => fixture.views["remoteDesktop.keyboardMode"];
      act(() => mode().onPress());
      act(() => mode().onPress());
      const height = () =>
        fixture.views["remoteDesktop.keyboardSurface"].style.height;
      expect(height()).toBeGreaterThan(44);
      act(() => vi.advanceTimersByTime(800));
      expect(height()).toBe(44);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Android native keyboard avoidance without adding its height twice", async () => {
    fixture.platform = "android";
    fixture.size = { width: 844, height: 390 };
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("keyboard").click());
    const panel = () => fixture.views["remoteDesktop.keyboardPanel"];
    act(() =>
      fixture.keyboardListeners.keyboardDidShow({
        endCoordinates: { screenY: 180 },
      }),
    );
    act(() => panel().onLayout({ nativeEvent: { layout: { height: 60 } } }));
    expect(panel().style.flat(Infinity)).not.toContainEqual(
      expect.objectContaining({ position: "absolute" }),
    );
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ bottomInset: 0, keyboardOpen: false, keyboardActive: true });
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    act(() => panel().onLayout({ nativeEvent: { layout: { height: 280 } } }));
    expect(panel().style.flat(Infinity)).toContainEqual({ bottom: 0 });
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ bottomInset: 280, keyboardOpen: true });
  });

  it("shows floating IME preedit during phone keyboard composition and clears on mode switch", async () => {
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("keyboard").click());

    await viewerMessage({
      type: "composition",
      active: true,
      text: "fang dong",
    });
    expect(
      host.querySelector('[data-testid="remoteDesktop.imePreedit"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-testid="remoteDesktop.imePreedit"]')
        ?.textContent,
    ).toBe("fang dong");

    await viewerMessage({ type: "composition", active: false, text: "" });
    expect(
      host.querySelector('[data-testid="remoteDesktop.imePreedit"]'),
    ).toBeNull();

    await viewerMessage({ type: "composition", active: true, text: "ni hao" });
    expect(
      host.querySelector('[data-testid="remoteDesktop.imePreedit"]'),
    ).not.toBeNull();
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    expect(
      host.querySelector('[data-testid="remoteDesktop.imePreedit"]'),
    ).toBeNull();
  });

  it("switches remote input source via capability op and falls back to shortcut on legacy hosts", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    let hostSwitchCap = true;
    let hostPlatform: "darwin" | "win32" = "darwin";
    let switchOps = 0;
    fixture.invoke.mockImplementation((...args) => {
      const op = args[2][0];
      if (op.op === "capabilities") {
        return Promise.resolve({
          version: 1,
          enabled: true,
          canControl: true,
          autoControl: true,
          platform: hostPlatform,
          extendedKeys: hostSwitchCap,
          switchInputSource: hostSwitchCap,
          displays: [{ id: "main", name: "Main", width: 1920, height: 1080 }],
        });
      }
      if (op.op === "switchInputSource") {
        switchOps++;
        return Promise.resolve({ switched: true });
      }
      return original(...args);
    });

    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(sent().find((m) => m.type === "init")).toMatchObject({
      extendedKeys: true,
      macKeyboard: true,
    });
    act(() => button("keyboard").click());
    act(() => fixture.views["remoteDesktop.keyboardMode"].onPress());
    act(() =>
      fixture.views["remoteDesktop.keys"].onLayout({
        nativeEvent: { layout: { width: 370, height: 220 } },
      }),
    );
    await act(async () => {
      fixture.views["remoteDesktop.key.switchInputSource"].onAccessibilityAction();
    });
    expect(switchOps).toBe(1);

    act(() => root.unmount());
    hostSwitchCap = false;
    hostPlatform = "win32";
    fixture.platform = "android";
    fixture.size = { width: 844, height: 390 };
    root = createRoot(host);
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    expect(
      sent()
        .filter((m) => m.type === "init")
        .at(-1),
    ).toMatchObject({
      extendedKeys: false,
      macKeyboard: false,
    });
    act(() => button("keyboard").click());
    act(() =>
      fixture.views["remoteDesktop.keys"].onLayout({
        nativeEvent: { layout: { width: 780, height: 44 } },
      }),
    );
    await act(async () => {
      fixture.views["remoteDesktop.key.switchInputSource"].onAccessibilityAction();
    });
    expect(sent()).toContainEqual({
      type: "events",
      events: [
        { kind: "key", code: "MetaLeft", down: true },
        { kind: "key", code: "Space", down: true },
        { kind: "key", code: "Space", down: false },
        { kind: "key", code: "MetaLeft", down: false },
      ],
    });
  });

  it("keeps a video answer arriving after control initialization and ignores it after exit", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    let control!: (value: object) => void;
    let answer!: (value: object) => void;
    fixture.invoke.mockImplementation((...args) => {
      if (args[2][0].op === "control")
        return new Promise((resolve) => {
          control = resolve;
        });
      if (args[2][0].op === "offer")
        return new Promise((resolve) => {
          answer = resolve;
        });
      return original(...args);
    });
    await connect();
    expect(
      host.querySelector('[data-testid="remoteDesktop.connectingStatus"]'),
    ).not.toBeNull();
    expect(host.textContent).not.toContain("remoteDesktop.viewOnly");
    const offer = async (attemptId: string) => {
      await viewerMessage({ type: "iceConfig", attemptId });
      await viewerMessage({ type: "offer", attemptId, sdp: "offer" });
    };
    await offer("1");
    await act(async () => control({ controlling: true }));
    expect(
      host.querySelector('[data-testid="remoteDesktop.connectingStatus"]'),
    ).toBeNull();
    await act(async () => answer({ sdp: "valid-answer" }));
    expect(sent()).toContainEqual({
      type: "answer",
      epoch: "lease",
      attemptId: "1",
      sdp: "valid-answer",
    });
    await offer("2");
    act(() => root.unmount());
    mounted = false;
    await act(async () => answer({ sdp: "late-answer" }));
    expect(
      sent().some((m) => m.type === "answer" && m.sdp === "late-answer"),
    ).toBe(false);
  });
  it("fences late signaling within one lease and preserves the legacy desktop path", async () => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    const answers: ((value: object) => void)[] = [];
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "offer"
        ? new Promise((resolve) => answers.push(resolve))
        : original(...args),
    );
    const offer = async (attemptId: string) => {
      await viewerMessage({ type: "iceConfig", attemptId });
      await viewerMessage({ type: "offer", attemptId, sdp: "offer" });
    };
    await offer("old");
    await offer("new");
    expect(
      requests()
        .filter((m) => m.op === "offer")
        .every((m) => m.attemptId === undefined),
    ).toBe(true);
    const oldSend = fixture.invoke.mock.calls.find(
      (call) => call[2][0].op === "offer",
    )![3].preSend;
    expect(oldSend).toThrow("DESKTOP_VIDEO_STOPPED");
    await act(async () => answers[0]({ sdp: "old" }));
    expect(sent().some((m) => m.type === "answer" && m.sdp === "old")).toBe(
      false,
    );
    await act(async () => answers[1]({ sdp: "new" }));
    expect(sent()).toContainEqual({
      type: "answer",
      epoch: "lease",
      attemptId: "new",
      sdp: "new",
    });
    expect(requests().filter((m) => m.op === "start")).toHaveLength(1);
  });
  it("forwards bounded ICE batches only when both endpoints support incremental signaling", async () => {
    fixture.trickleIce = true;
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) => {
      const r = args[2][0];
      return r.op === "ice"
        ? Promise.resolve({
            attemptId: r.attemptId,
            next: r.after,
            candidates: [],
            complete: true,
          })
        : original(...args);
    });
    const message = (data: object) =>
      act(async () =>
        fixture.message!({
          nativeEvent: { data: JSON.stringify({ epoch: "lease", ...data }) },
        }),
      );
    await message({ type: "iceConfig", attemptId: "a" });
    await message({ type: "offer", attemptId: "a", sdp: "offer" });
    await message({
      type: "ice",
      attemptId: "a",
      after: 0,
      candidates: [],
      exchangeId: 1,
    });
    expect(sent()).toContainEqual({
      type: "ice",
      epoch: "lease",
      attemptId: "a",
      next: 0,
      candidates: [],
      complete: true,
      exchangeId: 1,
    });
    await message({
      type: "ice",
      attemptId: "stale",
      after: 0,
      candidates: [],
      exchangeId: 2,
    });
    await message({
      type: "ice",
      attemptId: "a",
      after: -1,
      candidates: [],
      exchangeId: 3,
    });
    expect(requests().filter((m) => m.op === "ice")).toHaveLength(1);
  });
  it.each([false, true])(
    "shows media recovery without replacing the lease (landscape=%s)",
    async (landscape) => {
      if (landscape) {
        fixture.size = { width: 844, height: 390 };
        act(() => root.render(<RemoteDesktopScreen />));
      }
      await connect();
      const message = (type: string) =>
        act(async () => {
          fixture.message!({
            nativeEvent: {
              data: JSON.stringify({
                type,
                epoch: "lease",
                attemptId: "1",
                sdp: "offer",
              }),
            },
          });
        });
      await message("iceConfig");
      await message("offer");
      await message("streaming");
      const ownership = () =>
        requests().filter((r) => ["start", "control", "stop"].includes(r.op));
      const previousOwnership = [...ownership()];
      await message("reconnecting");
      const badge = () =>
        host.querySelector('[data-testid="remoteDesktop.connectingStatus"]');
      expect(badge()?.textContent).toBe("remoteDesktop.reconnecting");
      expect(host.textContent).not.toContain("remoteDesktop.viewOnly");
      expect(
        host.querySelector('[data-testid="remoteDesktop.viewer"]'),
      ).not.toBeNull();
      expect(button("keyboard").disabled).toBe(false);
      expect(ownership()).toEqual(previousOwnership);
      await message("streaming");
      expect(badge()).toBeNull();
      expect(ownership()).toEqual(previousOwnership);
    },
  );
  it("shows receive quality only for current samples and degrades for older native events and JPEG", async () => {
    await connect();
    const message = (data: object) =>
      act(() =>
        fixture.message!({ nativeEvent: { data: JSON.stringify(data) } }),
      );
    message({ type: "streaming", epoch: "lease" });
    message({
      type: "network",
      epoch: "lease",
      transport: "direct",
      bytesPerSecond: 125000,
      latencyMs: 42,
      decodedFps: 1.4,
      packetLossPercent: 0.4,
    });
    const badge = () =>
      sent()
        .filter((m) => m.type === "networkStatus")
        .at(-1)?.text;
    expect(badge()).toContain("remoteDesktop.directConnection");
    expect(badge()).toContain("125 KB/s");
    expect(badge()).toContain("42 ms");
    expect(badge()).not.toContain("↓");
    expect(badge()).toContain("1.4 FPS · remoteDesktop.packetLoss 0.4%");
    message({
      type: "network",
      epoch: "old-lease",
      transport: "relay",
      bytesPerSecond: 999000,
      decodedFps: 60,
    });
    expect(badge()).toContain("remoteDesktop.directConnection");
    expect(badge()).not.toContain("60 FPS");
    message({ type: "network", epoch: "lease", transport: "direct", decodedFps: 60, attemptId: "retired" });
    expect(badge()).toContain("1.4 FPS");
    message({ type: "network", epoch: "lease", transport: "direct", latencyMs: 42 });
    expect(badge()).toContain("42 ms");
    expect(badge()).not.toMatch(/FPS|packetLoss/);
    message({ type: "network", epoch: "lease", transport: "direct", decodedFps: 0, packetLossPercent: 0 });
    expect(badge()).toContain("0 FPS · remoteDesktop.packetLoss 0%");
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(badge()).toContain("— KB/s");
    expect(badge()).not.toContain("roundTrip");
    expect(badge()).not.toMatch(/FPS|packetLoss/);
    message({ type: "fallback", epoch: "lease" });
    message({
      type: "network",
      epoch: "lease",
      transport: "direct",
      bytesPerSecond: 999000,
      decodedFps: 60,
      packetLossPercent: 0,
    });
    expect(badge()).toContain("remoteDesktop.connecting");
    expect(badge()).not.toMatch(/FPS|packetLoss/);
    expect(badge()).not.toContain("999 KB/s");
  });
  it("keeps live quality clear of the landscape control rail", async () => {
    fixture.size = { width: 844, height: 390 };
    act(() => root.render(<RemoteDesktopScreen />));
    await connect();
    const rail = fixture.views["remoteDesktop.toolbarPosition"];
    act(() => rail.onLayout({ nativeEvent: { layout: { width: 68, height: 390 } } }));
    const message = (data: object) => act(() => fixture.message!({
      nativeEvent: { data: JSON.stringify({ epoch: "lease", ...data }) },
    }));
    message({ type: "streaming" });
    message({ type: "network", transport: "direct", decodedFps: 1.4 });
    expect(sent().findLast((m) => m.type === "networkStatus")).toMatchObject({
      text: "remoteDesktop.directConnection\n— KB/s\n1.4 FPS",
      right: 76,
    });
  });
  it("keeps waiting for a temporarily absent capture source without restarting the lease", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "frame"
        ? Promise.resolve({ jpeg: null })
        : original(...args),
    );
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().some((r) => r.op === "stop")).toBe(false);
    expect(
      sent()
        .filter((m) => m.type === "networkStatus")
        .at(-1)?.text,
    ).toContain("remoteDesktop.connecting");
    expect(
      sent()
        .filter((m) => m.type === "networkStatus")
        .at(-1)?.text,
    ).not.toContain("remoteDesktop.screenshotRelay");
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "frame"
        ? Promise.resolve({ jpeg: "a".repeat(4000) })
        : original(...args),
    );
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(
      sent()
        .filter((m) => m.type === "networkStatus")
        .at(-1)?.text,
    ).toContain("remoteDesktop.screenshotRelay");
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });
  it.each([false, true])(
    "bounds relay frames regardless of cursor overlay=%s",
    async (overlay) => {
      const original = fixture.invoke.getMockImplementation()!;
      let jpeg = "a".repeat(240_004);
      fixture.invoke.mockImplementation(async (...args) => {
        const op = args[2][0].op;
        if (op === "frame") return { jpeg, cursor: null };
        const result = await original(...args);
        return op === "capabilities"
          ? { ...result, cursorOverlay: overlay }
          : result;
      });
      await connect();
      await act(async () => vi.advanceTimersByTimeAsync(350));
      expect(sent().filter((message) => message.type === "frame")).toHaveLength(
        0,
      );
      jpeg = "a".repeat(240_000);
      await act(async () => vi.advanceTimersByTimeAsync(350));
      expect(sent().filter((message) => message.type === "frame")).toEqual([
        { type: "frame", epoch: "lease", jpeg, cursor: null },
      ]);
      expect(
        requests().filter((request) => request.op === "start"),
      ).toHaveLength(1);
    },
  );
  it("keeps recovered video when an earlier screenshot request fails", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    let rejectFrame!: (cause: unknown) => void;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "frame"
        ? new Promise((_resolve, reject) => { rejectFrame = reject; })
        : original(...args),
    );
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(350));
    await act(async () => fixture.message!({ nativeEvent: {
      data: JSON.stringify({ type: "streaming", epoch: "lease" }),
    } }));
    await act(async () => rejectFrame(Object.assign(new Error("timeout"), { code: "INVOKE_TIMEOUT" })));
    expect(requests().filter((request) => request.op === "stop")).toEqual([]);
    expect(requests().filter((request) => request.op === "start")).toHaveLength(1);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
  });
  it("measures screenshot payloads separately and clears frame time when frames stop", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "frame"
        ? new Promise((resolve) =>
            // real-wait: preserve the remote-frame timeout boundary used by the transport.
            setTimeout(() => resolve({ jpeg: "a".repeat(4000) }), 100),
          )
        : original(...args),
    );
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    const badge = () =>
      sent()
        .filter((m) => m.type === "networkStatus")
        .at(-1)?.text;
    expect(badge()).toContain("remoteDesktop.screenshotRelay");
    expect(requests().filter(r => r.op === "frame")).toHaveLength(3);
    expect(badge()).toContain("9 KB/s");
    expect(badge()).toMatch(/ · \d+ ms/);
    expect(badge()).not.toContain("roundTrip");
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "frame"
        ? Promise.resolve({ jpeg: null })
        : original(...args),
    );
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(badge()).toContain("0 KB/s");
    expect(badge()).not.toContain("remoteDesktop.frameTime");
  });
  describe("the network tick", () => {
    const commits: string[] = [];
    const page = (
      <Profiler
        id="remoteDesktopSession"
        onRender={(_id, phase) => {
          commits.push(phase);
        }}
      >
        <RemoteDesktopScreen />
      </Profiler>
    );
    const posts = () => sent().filter((m) => m.type === "networkStatus");
    const badge = () => posts().at(-1)?.text;
    const observe = async (run: () => Promise<unknown>) => {
      const since = commits.length;
      const view = fixture.webViewProps;
      await act(run);
      return {
        commits: commits.slice(since),
        rendered: fixture.webViewProps !== view,
      };
    };
    const settle = (ms: number) =>
      observe(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    const tick = (data: object) =>
      observe(async () => {
        fixture.message!({
          nativeEvent: { data: JSON.stringify({ epoch: "lease", ...data }) },
        });
      });
    const starts = () => requests().filter((r) => r.op === "start").length;
    const open = async (size = { width: 390, height: 844 }) => {
      act(() => root.unmount());
      fixture.size = size;
      root = createRoot(host);
      act(() => root.render(page));
      const before = starts();
      await viewerMessage({ type: "ready" });
      for (let waited = 0; starts() === before && waited < 50; waited++)
        await settle(100);
      expect(starts()).toBe(before + 1);
      await viewerMessage({ type: "framePresented" });
    };
    const goLive = async (size?: { width: number; height: number }) => {
      await open(size);
      await viewerMessage({ type: "streaming" });
      await settle(2000);
    };
    const reading = (latencyMs: number) => ({
      type: "network",
      transport: "direct",
      bytesPerSecond: 125000,
      latencyMs,
    });

    it("does not render again while the network tick repeats its readings", async () => {
      await goLive();
      expect((await tick(reading(40))).commits.length).toBeGreaterThan(0);
      expect(badge()).toContain("125 KB/s · 40 ms");
      expect(await tick(reading(40))).toEqual({ commits: [], rendered: false });
      expect(await tick(reading(40))).toEqual({ commits: [], rendered: false });
      expect(badge()).toContain("125 KB/s · 40 ms");
    });

    it("keeps steady readings fresh so the five second staleness rule leaves them alone", async () => {
      await goLive();
      await tick(reading(40));
      for (let second = 0; second < 8; second++) {
        await settle(1000);
        expect(badge()).toContain("125 KB/s · 40 ms");
        await tick(reading(40));
      }
      expect(badge()).toContain("125 KB/s · 40 ms");
      await settle(6000);
      expect(badge()).toBe("remoteDesktop.directConnection\n— KB/s");
    });

    it("keeps the badge honest when the latency changes without rendering the session", async () => {
      await goLive();
      await tick(reading(40));
      expect(badge()).toContain("40 ms");
      const changed = await tick(reading(90));
      expect(changed).toEqual({ commits: ["update"], rendered: false });
      expect(badge()).toContain("125 KB/s · 90 ms");
    });

    it("does not render for a network tick while the badge has nothing to show in landscape", async () => {
      await goLive({ width: 844, height: 390 });
      expect(posts()).toEqual([]);
      expect(
        await tick({ type: "network", transport: "relay", bytesPerSecond: 1000, latencyMs: 40 }),
      ).toEqual({ commits: [], rendered: false });
      expect(
        await tick({ type: "network", transport: "relay", bytesPerSecond: 9000, latencyMs: 70 }),
      ).toEqual({ commits: [], rendered: false });
      expect(posts()).toEqual([]);
    });

    it("opens the landscape badge for receive quality and then leaves the session alone", async () => {
      await goLive({ width: 844, height: 390 });
      const quality = (decodedFps: number, packetLossPercent: number) => ({
        type: "network",
        transport: "direct",
        bytesPerSecond: 1000,
        latencyMs: 40,
        decodedFps,
        packetLossPercent,
      });
      expect(posts()).toEqual([]);
      expect((await tick(quality(30, 0))).commits.length).toBeGreaterThan(0);
      expect(badge()).toContain("30 FPS");
      expect(await tick(quality(31, 0.5))).toEqual({ commits: ["update"], rendered: false });
      expect(badge()).toContain("31 FPS · remoteDesktop.packetLoss 0.5%");
    });

    it("does not render again for an idle screenshot relay once its readings settle", async () => {
      const original = fixture.invoke.getMockImplementation()!;
      let jpeg: string | null = "a".repeat(4000);
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "frame"
          ? Promise.resolve({ jpeg, cursor: null })
          : original(...args),
      );
      await open();
      await settle(3000);
      expect(badge()).toContain("KB/s · 0 ms");
      jpeg = null;
      await settle(6000);
      expect(badge()).toBe("remoteDesktop.screenshotRelay\n0 KB/s");
      expect(await settle(1000)).toEqual({ commits: [], rendered: false });
      expect(await settle(1000)).toEqual({ commits: [], rendered: false });
      expect(badge()).toBe("remoteDesktop.screenshotRelay\n0 KB/s");
    });
  });
  it("asks for a secure connection rather than an upgrade when the channel requires encryption", async () => {
    fixture.invoke.mockRejectedValue(
      Object.assign(new Error("Encrypted transport required"), { code: "CHANNEL_NOT_ALLOWED" }),
    );
    await connect();
    expect(host.textContent).toContain("remoteDesktop.encryptionRequired");
    expect(host.textContent).not.toContain("remoteDesktop.upgrade");
    expect(requests().some((r) => r.op === "start")).toBe(false);
  });
  it("shows upgrade for a structured unsupported-channel error without retrying", async () => {
    fixture.invoke.mockRejectedValue(
      Object.assign(
        new Error(
          "channel 'device-link:remote-desktop:v1' not allowed remotely",
        ),
        { code: "CHANNEL_NOT_ALLOWED" },
      ),
    );
    await connect();
    expect(host.textContent).toContain("remoteDesktop.upgrade");
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fixture.invoke).toHaveBeenCalledTimes(1);
    expect(requests().some((r) => r.op === "start")).toBe(false);
  });
  it("replaces the foreground lease after even a brief relay interruption", async () => {
    await connect();
    act(() =>
      fixture.message!({
        nativeEvent: { data: '{"type":"streaming","epoch":"lease"}' },
      }),
    );
    fixture.status = "offline";
    act(() => root.render(<RemoteDesktopScreen />));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
    fixture.status = "online";
    await act(async () => root.render(<RemoteDesktopScreen />));
    await act(async () => vi.advanceTimersByTimeAsync(9000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
  });
  it("immediately releases foreground video when signaling goes offline", async () => {
    await connect();
    act(() =>
      fixture.message!({
        nativeEvent: { data: '{"type":"streaming","epoch":"lease"}' },
      }),
    );
    fixture.status = "offline";
    act(() => root.render(<RemoteDesktopScreen />));
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
  });
  it.each(["DEVICE_OFFLINE", "ACCESS_REVOKED"])(
    "discards the foreground lease on a definitive heartbeat error: %s",
    async (code) => {
      await connect();
      act(() =>
        fixture.message!({
          nativeEvent: { data: '{"type":"streaming","epoch":"lease"}' },
        }),
      );
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "heartbeat"
          ? Promise.reject(Object.assign(new Error(code), { code }))
          : original(...args),
      );
      await act(async () => vi.advanceTimersByTimeAsync(3100));
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
    },
  );
  it("renews again after a lost heartbeat reply without replacing the live lease", async () => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "heartbeat"
        ? new Promise((_resolve, reject) =>
            // real-wait: exercise the transport heartbeat timeout boundary.
            setTimeout(
              () =>
                reject(
                  Object.assign(new Error("INVOKE_TIMEOUT"), {
                    code: "INVOKE_TIMEOUT",
                  }),
                ),
              5000,
            ),
          )
        : original(...args),
    );
    await act(async () => vi.advanceTimersByTimeAsync(21_000));
    expect(requests().filter((r) => r.op === "heartbeat")).toHaveLength(4);
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });
  it.each([
    ["ACCESS_REVOKED", "accessRevoked"],
    ["REMOTE_DISABLED", "remoteDisabled"],
  ])(
    "stops automatic recovery for %s while retaining manual retry",
    async (code, hint) => {
      const original = fixture.invoke.getMockImplementation()!;
      for (const structured of [false, true]) {
        for (const stage of ["openLink", "invoke"] as const) {
          const failure = structured
            ? Object.assign(new Error("Rejected by host"), { code })
            : new Error(`Remote invoke failed: ${code}`);
          fixture.openLink.mockResolvedValue({});
          fixture.invoke.mockImplementation(original);
          if (stage === "openLink") fixture.openLink.mockRejectedValue(failure);
          else fixture.invoke.mockRejectedValue(failure);
          await connect();
          act(() => button("connect").click());
          await act(async () => {});
          expect(host.textContent).toContain(`deviceLink.remoteError.${hint}`);
          const calls = fixture.openLink.mock.calls.length;
          await act(async () => vi.advanceTimersByTimeAsync(30_000));
          expect(fixture.openLink).toHaveBeenCalledTimes(calls);
          fixture.openLink.mockResolvedValue({});
          fixture.invoke.mockImplementation(original);
          act(() => button("connect").click());
          await act(async () => {});
          expect(fixture.openLink.mock.calls.length).toBeGreaterThan(calls);
          expect(host.textContent).not.toContain(
            `deviceLink.remoteError.${hint}`,
          );
        }
      }
    },
  );
  it("marks retries as recovery even when the first start reply was lost", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "start"
        ? Promise.reject(
            new Error(
              args[2][0].resume ? "DESKTOP_STOPPED" : "REQUEST_TIMEOUT",
            ),
          )
        : original(...args),
    );
    await connect();
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(requests().filter((r) => r.op === "start")).toEqual([
      { op: "start", displayId: "display", lockOnExit: false },
      { op: "start", displayId: "display", resume: true, lockOnExit: false },
    ]);
    expect(button("connect")).not.toBeNull();
  });
  const connectDisplays = async (videoKept: boolean, multiDisplayOnly = false) => {
    const second = { id: "second", name: "Built-in", width: 1736, height: 1133 };
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          platform: "darwin",
          ...(multiDisplayOnly ? { multiDisplay: true } : { windowDisplay: true }),
          displays: [{ ...display, name: "External" }, second],
        };
      if (request.op === "switchDisplay")
        return {
          lease: "lease",
          display: request.displayId === display.id ? display : second,
          controlling: true,
          videoKept,
        };
      if (request.op === "frame") return { jpeg: "bmV3" };
      return original(...args);
    });
    await connect();
  };
  it("reuses control on a multi-display daemon and requests a fresh preview without waiting for a timer", async () => {
    fixture.nativeMenus = false;
    await connectDisplays(false, true);
    expect(sent().filter(m => m.type === "frame")).toHaveLength(1);
    act(() => button("operations").click());
    const select = (id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="remoteDesktop.${id}"]`)!.click();
    await act(async () => select("quickDisplay"));
    await act(async () => select("quickDisplay.second"));
    expect(requests().filter(r => r.op === "start")).toHaveLength(1);
    expect(requests().filter(r => r.op === "stop")).toHaveLength(0);
    expect(requests()).toContainEqual({ op: "switchDisplay", lease: "lease", displayId: "second" });
    expect(sent().filter(m => m.type === "frame").at(-1)).toMatchObject({ displayRevision: 1, jpeg: "bmV3" });
    const control = () => sent().filter(m => m.type === "control").at(-1)?.enabled;
    expect(control()).toBe(false);
    await viewerMessage({ type: "framePresented", displayRevision: 0 });
    expect(control()).toBe(false);
    await viewerMessage({ type: "framePresented", displayRevision: 1 });
    expect(control()).toBe(true);
  });

  it.each(["video", "screenshot"])("waits for the new display's first %s before restoring mobile input", async (transport) => {
    fixture.nativeMedia = transport === "video";
    await connectDisplays(false);
    const control = () => sent().filter((message) => message.type === "control").at(-1)?.enabled;
    await viewerMessage({ type: "iceConfig", attemptId: "old" });
    await viewerMessage({ type: "streaming", attemptId: "old" });
    expect(control()).toBe(true);
    await viewerMessage({ type: "windowDisplay", id: "second", serial: 1 });
    expect(control()).toBe(false);
    expect(fixture.views["remoteDesktop.media"].pointerEvents).toBe("none");
    await viewerMessage({ type: "streaming", attemptId: "old" });
    await viewerMessage({ type: "streaming" });
    await viewerMessage({ type: "framePresented" });
    await viewerMessage({ type: "framePresented", displayRevision: 0 });
    await viewerMessage({
      type: "input", sequence: 1,
      events: [{ kind: "button", button: 0, down: true, x: 0.5, y: 0.5 }],
    });
    expect(requests().some((request) => request.op === "input")).toBe(false);
    expect(fixture.nativeInput).not.toHaveBeenCalled();
    expect(sent()).toContainEqual({ type: "ack", epoch: "lease", sequence: 1 });
    expect(control()).toBe(false);
    if (transport === "video") {
      await viewerMessage({ type: "iceConfig", attemptId: "new" });
      await viewerMessage({ type: "streaming", attemptId: "old" });
      expect(control()).toBe(false);
      await viewerMessage({ type: "streaming", attemptId: "new" });
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      expect(sent()).toContainEqual({ type: "frame", epoch: "lease", jpeg: "bmV3", displayRevision: 1 });
      await viewerMessage({ type: "framePresented", displayRevision: 1 });
    }
    expect(control()).toBe(true);
    expect(fixture.views["remoteDesktop.media"].pointerEvents).toBe("auto");
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
    expect(requests().filter((request) => request.op === "start")).toHaveLength(1);
  });
  it.each([false, true])("follows a remote window once and pauses after a manual screen choice (native menu: %s)", async (native) => {
    fixture.nativeMenus = native;
    await connectDisplays(true);
    const switches = () => requests().filter((request) => request.op === "switchDisplay");
    await viewerMessage({ type: "windowDisplay", id: "second", serial: 1 });
    expect(switches()).toEqual([
      { op: "switchDisplay", displayId: "second", lease: "lease", serial: 1 },
    ]);
    expect(sent()).toContainEqual({
      type: "displayGeometry", width: 1736, height: 1133, restore: true,
    });
    act(() => button("operations").click());
    act(() =>
      [...host.querySelectorAll("button")]
        .find((item) => item.textContent?.includes("remoteDesktop.displaySettings"))!
        .click(),
    );
    expect(host.textContent).toContain("remoteDesktop.moveWindowHere");
    await act(async () => button("display").click());
    await act(async () =>
      host.querySelector<HTMLButtonElement>(
        native ? '[data-testid="native-menu.display"]' : '[data-testid="remoteDesktop.display.display"]',
      )!.click(),
    );
    await viewerMessage({ type: "windowDisplay", id: "second", serial: 2 });
    expect(switches()).toHaveLength(2);
    expect(switches()[1]).toEqual({ op: "switchDisplay", displayId: "display", lease: "lease" });
    expect(requests().filter((request) => request.op === "start")).toHaveLength(1);
  });
  const selectWindowsDisplay = async (outcome: "missing" | "mismatch" | "video" | "screenshot") => {
    fixture.nativeMenus = outcome === "video" || outcome === "missing";
    fixture.nativeMedia = outcome === "video";
    const original = fixture.invoke.getMockImplementation()!;
    let changed = false;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          platform: "win32",
          autoControl: true,
          displays: changed && outcome === "missing" ? [display] : [display, { ...display, id: "second" }],
        };
      if (request.op === "start")
        return {
          lease: changed ? "new" : "lease",
          controlling: true,
          display: { ...display, id: outcome === "mismatch" ? display.id : request.displayId },
        };
      return original(...args);
    });
    await connect();
    changed = true;
    fixture.invoke.mockClear();
    fixture.post.mockClear();
    act(() => button("operations").click());
    act(() => [...host.querySelectorAll("button")]
      .find((item) => item.textContent?.includes("remoteDesktop.displaySettings"))!.click());
    await act(async () => button("display").click());
    await act(async () =>
      host.querySelector<HTMLButtonElement>(
        fixture.nativeMenus ? '[data-testid="native-menu.second"]' : '[data-testid="remoteDesktop.display.second"]',
      )!.click(),
    );
  };

  it.each(["missing", "mismatch"] as const)("stops a Windows display reconnect if the target is %s", async (outcome) => {
    await selectWindowsDisplay(outcome);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests().map((r) => r.op)).toEqual(
      outcome === "missing" ? ["stop", "capabilities"] : ["stop", "capabilities", "start", "stop"],
    );
    if (outcome === "mismatch") expect(requests().at(-1)).toMatchObject({ lease: "new" });
    expect(sent().some((m) => m.type === "init")).toBe(false);
    expect(host.textContent).toContain("remoteDesktop.disconnected");
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const result = await original(...args);
      if (args[2][0].op === "capabilities")
        return { ...result, displays: [display, { ...display, id: "second" }] };
      if (args[2][0].op === "start")
        return { ...result, lease: "restored", display: { ...display, id: args[2][0].displayId } };
      return result;
    });
    await act(async () => button("retrySelectedDisplay").click());
    expect(requests().at(-1)).toMatchObject({ op: "start", displayId: "second" });
    expect(sent().filter((m) => m.type === "control").at(-1)?.enabled).toBe(false);
    await viewerMessage({ type: "framePresented", epoch: "restored", displayRevision: 1 });
    expect(sent().filter((m) => m.type === "control").at(-1)?.enabled).toBe(true);
  });

  it("recovers to an available display only after explicit user choice when the selected secondary display stays removed", async () => {
    await selectWindowsDisplay("missing");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(requests().map((r) => r.op)).toEqual(["stop", "capabilities"]);
    expect(sent().some((m) => m.type === "init")).toBe(false);
    expect(button("retrySelectedDisplay")).not.toBeNull();
    expect(button("connectAvailableDisplay")).not.toBeNull();

    await act(async () => button("retrySelectedDisplay").click());
    expect(requests().some((r) => r.op === "start")).toBe(false);
    expect(sent().some((m) => m.type === "init")).toBe(false);

    await act(async () => button("connectAvailableDisplay").click());
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().at(-1)).toMatchObject({ op: "start", displayId: "display" });
    expect(sent().some((m) => m.type === "init")).toBe(true);
    await viewerMessage({ type: "framePresented", epoch: "new", displayRevision: 1 });
    expect(sent().filter((m) => m.type === "control").at(-1)?.enabled).toBe(true);
  });

  it.each(["video", "screenshot"] as const)("holds Windows manual switch input for the new %s", async (transport) => {
    await selectWindowsDisplay(transport);
    expect(requests().map((r) => r.op)).toEqual(["stop", "capabilities", "start"]);
    expect(requests().at(-1)).toMatchObject({ displayId: "second", control: true });
    const input = (sequence: number, kind = "move") =>
      viewerMessage({ type: "input", epoch: "new", sequence, events: [
        kind === "release" ? { kind } : { kind, x: 0.1, y: 0.3 },
      ] });
    const control = () => sent().filter((m) => m.type === "control").at(-1)?.enabled;
    await viewerMessage({ type: "framePresented", epoch: "lease" });
    await viewerMessage({ type: "streaming", epoch: "new", attemptId: "old" });
    await viewerMessage({ type: "framePresented", epoch: "new", displayRevision: 0 });
    await input(1);
    expect(fixture.nativeInput).not.toHaveBeenCalled();
    expect(requests().some((r) => r.op === "input")).toBe(false);
    expect(control()).toBe(false);
    await input(2, "release");
    if (transport === "video") {
      await viewerMessage({ type: "iceConfig", epoch: "new", attemptId: "current" });
      await viewerMessage({ type: "streaming", epoch: "new", attemptId: "current" });
    } else {
      await viewerMessage({ type: "framePresented", epoch: "new", displayRevision: 1 });
    }
    expect(control()).toBe(true);
    await input(3);
    const delivered = transport === "video"
      ? fixture.nativeInput.mock.calls.map(([message]) => (message as { sequence: number }).sequence)
      : requests().filter((r) => r.op === "input").map((r) => r.sequence);
    expect(delivered).toEqual([2, 3]);
  });

  it.each([false, true])(
    "keeps explicit display switching available on older hosts (native menu: %s)",
    async (native) => {
      fixture.nativeMenus = native;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const result = await original(...args);
        return args[2][0].op === "capabilities"
          ? {
              ...result,
              automaticReconnect: undefined,
              displays: [display, { ...display, id: "second" }],
            }
          : result;
      });
      await connect();
      act(() => button("operations").click());
      act(() =>
        [...host.querySelectorAll("button")]
          .find((item) =>
            item.textContent?.includes("remoteDesktop.displaySettings"),
          )!
          .click(),
      );
      await act(async () => button("display").click());
      expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
      await act(async () =>
        host
          .querySelector<HTMLButtonElement>(
            native
              ? '[data-testid="native-menu.second"]'
              : '[data-testid="remoteDesktop.display.second"]',
          )!
          .click(),
      );
      expect(
        requests()
          .filter((r) => r.op === "start")
          .at(-1),
      ).toEqual({ op: "start", displayId: "second", lockOnExit: false });
      expect(host.textContent).not.toContain("remoteDesktop.upgrade");
      if (native)
        expect(
          host.querySelector('[data-testid="remoteDesktop.display.second"]'),
        ).toBeNull();
      fixture.nativeMenus = false;
    },
  );
  it.each([false, true])(
    "switches displays directly from the top-level operations menu in multi-display sessions (native menu: %s)",
    async (native) => {
      fixture.nativeMenus = native;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const result = await original(...args);
        return args[2][0].op === "capabilities"
          ? {
              ...result,
              displays: [
                { ...display, name: "Primary Monitor" },
                { id: "second", name: "Side Monitor", width: 2560, height: 1440 },
              ],
            }
          : result;
      });
      await connect();
      act(() => button("operations").click());
      const quick = host.querySelector<HTMLButtonElement>(
        '[data-testid="remoteDesktop.quickDisplay"]',
      );
      expect(quick).not.toBeNull();
      expect(quick!.textContent).toContain("Primary Monitor");
      expect(quick!.textContent).toContain("1920 × 1080");
      if (!native) {
        await act(async () => quick!.click());
        const option = host.querySelector<HTMLButtonElement>(
          '[data-testid="remoteDesktop.quickDisplay.second"]',
        );
        expect(option).not.toBeNull();
        expect(option!.textContent).toContain("Side Monitor");
        await act(async () => option!.click());
      } else {
        expect(
          host.querySelector('[data-testid="remoteDesktop.quickDisplay.second"]'),
        ).toBeNull();
        await act(async () =>
          host
            .querySelector<HTMLButtonElement>('[data-testid="native-menu.second"]')!
            .click(),
        );
      }
      expect(
        requests()
          .filter((r) => r.op === "start")
          .at(-1),
      ).toEqual({ op: "start", displayId: "second", lockOnExit: false });
      fixture.nativeMenus = false;
    },
  );
  it("hides the top-level quick display switcher for single-display sessions", async () => {
    await connect();
    act(() => button("operations").click());
    expect(
      host.querySelector('[data-testid="remoteDesktop.quickDisplay"]'),
    ).toBeNull();
  });
  it("opens remote terminal from operations menu for full desktop sessions after releasing input", async () => {
    fixture.hostPlatform = "win32";
    await connect();
    act(() => button("operations").click());
    const entry = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(entry).not.toBeNull();
    expect(entry!.textContent).toContain("remoteTerminal.title");
    fixture.post.mockClear();
    await act(async () => entry!.click());
    expect(sent()).toContainEqual({
      type: "events",
      events: [{ kind: "release" }],
    });
    expect(fixture.routerPush).toHaveBeenCalledWith({
      pathname: "/devices/terminal/[deviceId]",
      params: { deviceId: "computer", deviceName: "My Mac" },
    });
  });
  it("stops and locks before opening remote terminal when lockOnExit is enabled", async () => {
    fixture.lockOnExit = true;
    await connect();
    let finishStop!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "stop"
        ? new Promise((resolve) => {
            finishStop = resolve;
          })
        : original(...args),
    );
    act(() => button("operations").click());
    const entry = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => entry!.click());
    expect(requests().filter((r) => r.op === "stop")).toContainEqual({
      op: "stop",
      lease: "lease",
      lockScreen: true,
    });
    expect(fixture.routerPush).not.toHaveBeenCalled();
    await act(async () => finishStop({ ok: true }));
    expect(fixture.routerPush).toHaveBeenCalledWith({
      pathname: "/devices/terminal/[deviceId]",
      params: { deviceId: "computer", deviceName: "My Mac" },
    });
  });
  it("waits for remote stop confirmation before opening remote terminal when Windows privacy screen is active without lockOnExit", async () => {
    act(() => root.render(null));
    storage.items.delete(
      "cindy.mobile.remote-desktop.privacy-screen.v1.computer",
    );
    fixture.hostPlatform = "win32";
    fixture.lockOnExit = false;
    let finishStop!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "stop")
        return new Promise((resolve) => {
          finishStop = resolve;
        });
      const value = await original(...args);
      if (request.op === "capabilities")
        return {
          ...value,
          autoControl: true,
          privacyScreen: true,
          privacyScreenOnStart: true,
        };
      if (request.op === "start" && request.privacyScreenOnStart)
        return { ...value, controlling: true, privacyActive: true };
      return value;
    });
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("operations").click());
    const entry = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => {
      entry!.click();
      entry!.click();
    });
    expect(requests().filter((r) => r.op === "stop")).toEqual([
      { op: "stop", lease: "lease" },
    ]);
    expect(fixture.routerPush).not.toHaveBeenCalled();
    await act(async () => finishStop({ ok: true }));
    expect(fixture.routerPush).toHaveBeenCalledTimes(1);
    expect(fixture.routerPush).toHaveBeenCalledWith({
      pathname: "/devices/terminal/[deviceId]",
      params: { deviceId: "computer", deviceName: "My Mac" },
    });
  });
  it("waits for remote stop confirmation before opening remote terminal when macOS privacy screen is active without lockOnExit", async () => {
    act(() => root.render(null));
    storage.items.delete(
      "cindy.mobile.remote-desktop.privacy-screen.v1.computer",
    );
    fixture.hostPlatform = "darwin";
    fixture.lockOnExit = false;
    let finishStop!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "stop")
        return new Promise((resolve) => {
          finishStop = resolve;
        });
      if (request.op === "privacyScreen") return { enabled: request.enabled };
      const value = await original(...args);
      if (request.op === "capabilities")
        return { ...value, autoControl: true, privacyScreen: true };
      if (request.op === "start") return { ...value, controlling: true };
      return value;
    });
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    await act(async () => {});
    expect(requests()).toContainEqual(
      expect.objectContaining({ op: "privacyScreen", enabled: true }),
    );
    act(() => button("operations").click());
    const entry = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => entry!.click());
    expect(requests().filter((r) => r.op === "stop")).toEqual([
      { op: "stop", lease: "lease" },
    ]);
    expect(fixture.routerPush).not.toHaveBeenCalled();
    await act(async () => finishStop({ ok: true }));
    expect(fixture.routerPush).toHaveBeenCalledWith({
      pathname: "/devices/terminal/[deviceId]",
      params: { deviceId: "computer", deviceName: "My Mac" },
    });
  });
  it("stays on remote desktop and keeps terminal entry disabled on reopen when lockOnExit fails", async () => {
    fixture.lockOnExit = true;
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "stop" && args[2][0].lockScreen
        ? Promise.reject(new Error("DESKTOP_LOCK_FAILED"))
        : original(...args),
    );
    act(() => button("operations").click());
    const entry = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => entry!.click());
    expect(fixture.routerPush).not.toHaveBeenCalled();
    expect(fixture.alert).toHaveBeenCalledWith(
      "remoteDesktop.lockOnExit",
      "remoteDesktop.lockOnExitFailed",
    );
    expect(host.textContent).toContain("remoteDesktop.lockOnExitFailed");
    expect(host.textContent).not.toContain("remoteDesktop.lockingOnExit");
    act(() => button("operations").click());
    const reopened = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(reopened).not.toBeNull();
    expect(reopened!.disabled).toBe(true);
    await act(async () => {
      reopened!.click();
      fixture.views["remoteDesktop.remoteTerminal"].onPress?.();
    });
    expect(fixture.routerPush).not.toHaveBeenCalled();
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
    await act(async () => button("back").click());
    expect(goBackGuarded).toHaveBeenCalledTimes(1);
  });
  it("stays on remote desktop and keeps terminal entry disabled on reopen when privacy-screen stop fails", async () => {
    act(() => root.render(null));
    storage.items.delete(
      "cindy.mobile.remote-desktop.privacy-screen.v1.computer",
    );
    fixture.hostPlatform = "win32";
    fixture.lockOnExit = false;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "stop") throw new Error("DESKTOP_STOP_FAILED");
      const value = await original(...args);
      if (request.op === "capabilities")
        return {
          ...value,
          autoControl: true,
          privacyScreen: true,
          privacyScreenOnStart: true,
        };
      if (request.op === "start" && request.privacyScreenOnStart)
        return { ...value, controlling: true, privacyActive: true };
      return value;
    });
    await act(async () => root.render(<RemoteDesktopScreen />));
    await connect();
    act(() => button("operations").click());
    const entry = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => entry!.click());
    expect(fixture.routerPush).not.toHaveBeenCalled();
    expect(host.textContent).toContain("remoteDesktop.connectionError");
    act(() => button("operations").click());
    const reopened = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(reopened).not.toBeNull();
    expect(reopened!.disabled).toBe(true);
    await act(async () => {
      reopened!.click();
      fixture.views["remoteDesktop.remoteTerminal"].onPress?.();
    });
    expect(fixture.routerPush).not.toHaveBeenCalled();
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
    await act(async () => button("back").click());
    expect(goBackGuarded).toHaveBeenCalledTimes(1);
  });
  it("does not open remote terminal if focus leaves while waiting for stop confirmation", async () => {
    fixture.lockOnExit = true;
    await connect();
    let finishStop!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "stop"
        ? new Promise((resolve) => {
            finishStop = resolve;
          })
        : original(...args),
    );
    act(() => button("operations").click());
    const entry = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => entry!.click());
    expect(fixture.routerPush).not.toHaveBeenCalled();
    fixture.focused = false;
    await act(async () => root.render(<RemoteDesktopScreen />));
    await act(async () => finishStop({ ok: true }));
    expect(fixture.routerPush).not.toHaveBeenCalled();
  });
  it("cancels delayed remote terminal navigation on background and restores back and reconnect on foreground", async () => {
    fixture.lockOnExit = true;
    await connect();
    let finishStop!: (value: unknown) => void;
    let firstStop = true;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) => {
      if (args[2][0].op === "stop" && firstStop) {
        firstStop = false;
        return new Promise((resolve) => {
          finishStop = resolve;
        });
      }
      return original(...args);
    });
    act(() => button("operations").click());
    const entry = host.querySelector<HTMLButtonElement>(
      '[data-testid="remoteDesktop.remoteTerminal"]',
    );
    expect(entry).not.toBeNull();
    await act(async () => entry!.click());
    expect(fixture.routerPush).not.toHaveBeenCalled();
    await act(async () => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    await act(async () => finishStop({ ok: true }));
    await act(async () => {
      AppState.currentState = "active";
      fixture.appState!("active");
    });
    expect(fixture.routerPush).not.toHaveBeenCalled();
    expect(host.textContent).toContain("remoteDesktop.disconnected");
    expect(button("connect")).not.toBeNull();
    await act(async () => button("connect").click());
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
    await act(async () => button("back").click());
    expect(goBackGuarded).toHaveBeenCalledTimes(1);
  });
  it.each([
    [true, "DESKTOP_LOCK_FAILED", "remoteDesktop.lockOnExitFailed"],
    [false, "DESKTOP_STOP_FAILED", "remoteDesktop.connectionError"],
  ] as const)(
    "disables remote terminal during delayed Windows privacy start and on reopen after stop failure (lockOnExit=%s, error=%s)",
    async (lockOnExit, stopError, expectedMessage) => {
      act(() => root.render(null));
      storage.items.delete(
        "cindy.mobile.remote-desktop.privacy-screen.v1.computer",
      );
      fixture.hostPlatform = "win32";
      fixture.lockOnExit = lockOnExit;
      let finishStart: ((value: unknown) => void) | null = null;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const request = args[2][0];
        if (request.op === "start" && request.privacyScreenOnStart) {
          if (!finishStart)
            return new Promise((resolve) => {
              finishStart = resolve;
            });
          return {
            lease: "reconnected",
            display,
            controlling: true,
            privacyActive: true,
          };
        }
        if (request.op === "stop") throw new Error(stopError);
        const value = await original(...args);
        if (request.op === "capabilities")
          return {
            ...value,
            autoControl: true,
            privacyScreen: true,
            privacyScreenOnStart: true,
          };
        return value;
      });
      await act(async () => root.render(<RemoteDesktopScreen />));
      await viewerMessage({ type: "ready" });
      expect(host.textContent).toContain("remoteDesktop.privacyStarting");
      act(() => button("operations").click());
      const whileStarting = host.querySelector<HTMLButtonElement>(
        '[data-testid="remoteDesktop.remoteTerminal"]',
      );
      expect(whileStarting).not.toBeNull();
      expect(whileStarting!.disabled).toBe(true);
      await act(async () => {
        whileStarting!.click();
        fixture.views["remoteDesktop.remoteTerminal"].onPress?.();
      });
      expect(fixture.routerPush).not.toHaveBeenCalled();
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
      await act(async () =>
        finishStart!({
          lease: "lease",
          display,
          controlling: true,
          privacyActive: true,
        }),
      );
      await viewerMessage({ type: "framePresented" });
      const connectedEntry = host.querySelector<HTMLButtonElement>(
        '[data-testid="remoteDesktop.remoteTerminal"]',
      );
      expect(connectedEntry).not.toBeNull();
      expect(connectedEntry!.disabled).toBe(false);
      await act(async () => connectedEntry!.click());
      expect(requests().filter((r) => r.op === "stop")).toEqual([
        lockOnExit
          ? { op: "stop", lease: "lease", lockScreen: true }
          : { op: "stop", lease: "lease" },
      ]);
      expect(fixture.routerPush).not.toHaveBeenCalled();
      if (lockOnExit)
        expect(fixture.alert).toHaveBeenCalledWith(
          "remoteDesktop.lockOnExit",
          "remoteDesktop.lockOnExitFailed",
        );
      expect(host.textContent).toContain(expectedMessage);
      act(() => button("operations").click());
      const afterFailure = host.querySelector<HTMLButtonElement>(
        '[data-testid="remoteDesktop.remoteTerminal"]',
      );
      expect(afterFailure).not.toBeNull();
      expect(afterFailure!.disabled).toBe(true);
      await act(async () => {
        afterFailure!.click();
        fixture.views["remoteDesktop.remoteTerminal"].onPress?.();
      });
      expect(fixture.routerPush).not.toHaveBeenCalled();
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
      await act(async () => button("connect").click());
      expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
      await act(async () => button("back").click());
      expect(goBackGuarded).toHaveBeenCalledTimes(1);
    },
  );
  it("hides remote terminal entry for scoped peers and handoff sessions", async () => {
    const scopedPeer = sharedTaskHostPeer("task-1", "computer");
    storage.items.set(
      `cindy.mobile.remote-desktop.privacy-screen.v1.${scopedPeer}`,
      "false",
    );
    fixture.deviceId = scopedPeer;
    try {
      act(() => root.render(<RemoteDesktopScreen />));
      await connect();
      act(() => button("operations").click());
      expect(
        host.querySelector('[data-testid="remoteDesktop.remoteTerminal"]'),
      ).toBeNull();
    } finally {
      fixture.deviceId = "computer";
    }
    act(() =>
      root.render(
        <RemoteDesktopSession
          deviceId="computer"
          deviceName="My Mac"
          handoff="req1"
          focused
          onBack={vi.fn()}
          onOpenRemoteTerminal={vi.fn()}
        />,
      ),
    );
    await connect();
    act(() => button("operations").click());
    expect(
      host.querySelector('[data-testid="remoteDesktop.remoteTerminal"]'),
    ).toBeNull();
  });
  it.each([false, true])(
    "reflects updated lease resolution in top-level operations menu after changing resolution (native menu: %s)",
    async (native) => {
      fixture.nativeMenus = native;
      try {
        const original = fixture.invoke.getMockImplementation()!;
        fixture.invoke.mockImplementation(async (...args) => {
          const request = args[2][0];
          if (request.op === "capabilities")
            return {
              ...(await original(...args)),
              resolutionRestore: true,
              videoSettings: true,
              displayModes: true,
              displays: [
                { ...display, name: "Primary Monitor" },
                { id: "second", name: "Side Monitor", width: 2560, height: 1440 },
              ],
            };
          if (request.op === "displayModes")
            return [
              { id: "current", width: 1920, height: 1080, current: true },
              { id: "720p", width: 1280, height: 720, current: false },
            ];
          if (request.op === "resolution")
            return {
              lease: "lease",
              display: { id: "display", width: 1280, height: 720 },
              controlling: false,
            };
          return original(...args);
        });
        await connect();
        act(() => button("operations").click());
        expect(
          host.querySelector('[data-testid="remoteDesktop.quickDisplay"]')
            ?.textContent,
        ).toContain("1920 × 1080");
        await act(async () => button("displaySettings").click());
        if (!native) act(() => button("resolution").click());
        const mode = Array.from(
          host.querySelectorAll<HTMLButtonElement>("button"),
        ).find((item) => item.textContent === "1280 × 720")!;
        expect(mode).toBeDefined();
        await act(async () => mode.click());
        act(() => button("back").click());
        const quickAfterBack = host.querySelector<HTMLButtonElement>(
          '[data-testid="remoteDesktop.quickDisplay"]',
        );
        expect(quickAfterBack?.textContent).toContain("Primary Monitor");
        expect(quickAfterBack?.textContent).toContain("1280 × 720");
        expect(quickAfterBack?.textContent).not.toContain("1920 × 1080");
        const displaySettingsAfterBack = host.querySelector<HTMLButtonElement>(
          '[data-testid="remoteDesktop.displaySettings"]',
        );
        expect(displaySettingsAfterBack?.textContent).toContain("1280 × 720");
        expect(displaySettingsAfterBack?.textContent).not.toContain(
          "1920 × 1080",
        );
        act(() => button("close").click());
        expect(
          host.querySelector('[data-testid="remoteDesktop.quickDisplay"]'),
        ).toBeNull();
        act(() => button("operations").click());
        const quickReopened = host.querySelector<HTMLButtonElement>(
          '[data-testid="remoteDesktop.quickDisplay"]',
        );
        expect(quickReopened?.textContent).toContain("Primary Monitor");
        expect(quickReopened?.textContent).toContain("1280 × 720");
        expect(quickReopened?.textContent).not.toContain("1920 × 1080");
        const displaySettingsReopened = host.querySelector<HTMLButtonElement>(
          '[data-testid="remoteDesktop.displaySettings"]',
        );
        expect(displaySettingsReopened?.textContent).toContain("1280 × 720");
        expect(displaySettingsReopened?.textContent).not.toContain(
          "1920 × 1080",
        );
        if (!native) {
          await act(async () => quickReopened!.click());
          const currentOption = host.querySelector<HTMLButtonElement>(
            '[data-testid="remoteDesktop.quickDisplay.display"]',
          );
          const sideOption = host.querySelector<HTMLButtonElement>(
            '[data-testid="remoteDesktop.quickDisplay.second"]',
          );
          expect(currentOption?.textContent).toContain("Primary Monitor");
          expect(currentOption?.textContent).toContain("1280 × 720");
          expect(currentOption?.textContent).not.toContain("1920 × 1080");
          expect(sideOption?.textContent).toContain("Side Monitor");
          expect(sideOption?.textContent).toContain("2560 × 1440");
        } else {
          const currentMenuItem = host.querySelector<HTMLButtonElement>(
            '[data-testid="native-menu.display"]',
          );
          const sideMenuItem = host.querySelector<HTMLButtonElement>(
            '[data-testid="native-menu.second"]',
          );
          expect(currentMenuItem?.textContent).toBe("Primary Monitor");
          expect(currentMenuItem?.getAttribute("data-subtitle")).toBe(
            "1280 × 720",
          );
          expect(sideMenuItem?.textContent).toBe("Side Monitor");
          expect(sideMenuItem?.getAttribute("data-subtitle")).toBe(
            "2560 × 1440",
          );
        }
      } finally {
        fixture.nativeMenus = false;
      }
    },
  );
  it("does not automatically resume through an older host that cannot preserve local stops", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const result = await original(...args);
      return args[2][0].op === "capabilities"
        ? { ...result, automaticReconnect: undefined }
        : result;
    });
    await connect();
    fixture.status = "offline";
    act(() => root.render(<RemoteDesktopScreen />));
    fixture.status = "online";
    await act(async () => root.render(<RemoteDesktopScreen />));
    expect(host.textContent).toContain("remoteDesktop.upgrade");
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });
  it("releases a late lease after Back without initializing the viewer", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    let finish!: (result: unknown) => void;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "start"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : original(...args),
    );
    await connect();
    act(() => button("back").click());
    await act(async () =>
      finish({ lease: "late", display, controlling: false }),
    );
    expect(requests()).toContainEqual({ op: "stop", lease: "late" });
    expect(sent().some((m) => m.type === "init")).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });
  it("preserves host stop while offline and lets only explicit reconnect start over", async () => {
    await connect();
    fixture.status = "offline";
    act(() => root.render(<RemoteDesktopScreen />));
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "start" && args[2][0].resume
        ? Promise.reject(new Error("DESKTOP_STOPPED"))
        : original(...args),
    );
    fixture.status = "online";
    await act(async () => root.render(<RemoteDesktopScreen />));
    expect(requests()).toContainEqual({
      op: "start",
      displayId: "display",
      resume: true,
      lockOnExit: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
    expect(fixture.resetUnlockAttempt).not.toHaveBeenCalled();
    await act(async () => button("connect").click());
    expect(fixture.resetUnlockAttempt).toHaveBeenCalledTimes(1);
    expect(
      requests()
        .filter((r) => r.op === "start")
        .at(-1),
    ).toEqual({ op: "start", displayId: "display", lockOnExit: false });
  });
  it("reloads a viewer that died while permissions were blocked", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "control"
        ? Promise.reject(new Error("DESKTOP_ACCESSIBILITY_PERMISSION"))
        : original(...args),
    );
    await connect();
    act(() => fixture.crashed!());
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(fixture.reload).not.toHaveBeenCalled();
    act(() => fixture.retryPermissions!());
    expect(fixture.reload).toHaveBeenCalledTimes(1);
  });
  it("restores the chosen input mode after view-only control", async () => {
    await connect();
    act(() => button("operations").click());
    act(() => button("pointer").click());
    expect(sent().at(-1)).toEqual({ type: "mode", mode: "pointer" });
    expect(visibleInputHint()).toBe("remoteDesktop.pointerHint");
    await act(async () => button("viewOnly").click());
    expect(
      sent()
        .filter((m) => m.type === "mode")
        .at(-1),
    ).toEqual({ type: "mode", mode: "pan" });
    expect(visibleInputHint()).toBe("remoteDesktop.viewOnlyHint");
    await act(async () => button("viewOnly").click());
    expect(
      sent()
        .filter((m) => m.type === "mode")
        .at(-1),
    ).toEqual({ type: "mode", mode: "pointer" });
    act(() => button("touch").click());
    expect(button("pan")).toBeNull();
    expect(sent().at(-1)).toEqual({ type: "mode", mode: "touch" });
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });
  it("keeps the session and the picture when the host refuses an input batch", async () => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "input"
        ? Promise.reject(new Error("DESKTOP_VIEW_ONLY"))
        : original(...args),
    );
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "input",
            epoch: "lease",
            sequence: 1,
            events: [{ kind: "button", button: 0, down: true, x: 0.5, y: 0.5 }],
          }),
        },
      });
    });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
    expect(sent()).toContainEqual({ type: "control", enabled: false });
    act(() => button("operations").click());
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
    expect(visibleInputHint()).toBe("remoteDesktop.touchHint");
    expect(requests().filter((r) => r.op === "input")).toHaveLength(1);
  });
  it("keeps control and the session when an input reply is lost", async () => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "input"
        ? Promise.reject(
            Object.assign(new Error("timeout"), { code: "INVOKE_TIMEOUT" }),
          )
        : original(...args),
    );
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "input",
            epoch: "lease",
            sequence: 1,
            events: [{ kind: "key", code: "KeyA", down: true }],
          }),
        },
      });
    });
    expect(sent()).not.toContainEqual({ type: "control", enabled: false });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
  });
  it("restores the chosen input mode automatically when host control is revoked", async () => {
    await connect();
    act(() => button("operations").click());
    act(() => button("pointer").click());
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "heartbeat"
        ? Promise.resolve({ controlling: false })
        : original(...args),
    );
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(sent()).toContainEqual({ type: "control", enabled: false });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
    expect(visibleInputHint()).toBe("remoteDesktop.pointerHint");
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
  });
  it("releases a stalled input batch instead of rebuilding the session", async () => {
    await connect();
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "inputOverflow", epoch: "lease" }),
        },
      });
    });
    expect(sent()).toContainEqual({ type: "control", enabled: false });
    expect(requests()).toContainEqual({
      op: "control",
      lease: "lease",
      enabled: false,
    });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
    expect(
      requests()
        .filter((r) => r.op === "control")
        .map((r) => r.enabled),
    ).toEqual([true, false, true]);
  });
  it.each(["resolve", "reject", "native fallback"])(
    "isolates renewed control from an old input %s",
    async (outcome) => {
      if (outcome === "native fallback") fixture.nativeMedia = true;
      await connect();
      const original = fixture.invoke.getMockImplementation()!;
      let settleOld!: () => void;
      let settleNew!: () => void;
      if (outcome === "native fallback") {
        fixture.nativeInput
          .mockImplementationOnce(
            () =>
              new Promise<boolean>((resolve) => {
                settleOld = () => resolve(false);
              }),
          )
          .mockResolvedValue(false);
      }
      fixture.invoke.mockImplementation((...args) => {
        const req = args[2][0];
        if (req.op === "input" && req.sequence === 1)
          return new Promise((resolve, reject) => {
            settleOld = () =>
              outcome === "reject"
                ? reject(new Error("DESKTOP_VIEW_ONLY"))
                : resolve({});
          });
        if (req.op === "input" && req.sequence === 2)
          return new Promise((resolve) => {
            settleNew = () => resolve({});
          });
        return original(...args);
      });
      const input = (sequence: number) =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: "input",
              epoch: "lease",
              sequence,
              events: [{ kind: "move", x: 0.5, y: 0.5 }],
            }),
          },
        });
      await act(async () => input(1));
      await act(async () =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({ type: "inputOverflow", epoch: "lease" }),
          },
        }),
      );
      act(() => button("operations").click());
      await act(async () => button("viewOnly").click());
      await act(async () => button("viewOnly").click());
      await act(async () => input(2));
      expect(
        requests()
          .filter((r) => r.op === "input")
          .map((r) => r.sequence),
      ).toContain(2);
      await act(async () => settleOld());
      expect(
        sent()
          .filter((m) => m.type === "control")
          .at(-1),
      ).toEqual({ type: "control", enabled: true });
      expect(sent()).not.toContainEqual({
        type: "ack",
        epoch: "lease",
        sequence: 1,
      });
      await act(async () => input(3));
      expect(
        requests()
          .filter((r) => r.op === "input")
          .map((r) => r.sequence),
      ).not.toContain(3);
      if (outcome === "native fallback")
        expect(
          requests()
            .filter((r) => r.op === "input")
            .map((r) => r.sequence),
        ).not.toContain(1);
      await act(async () => settleNew());
      await act(async () => input(4));
      expect(
        requests()
          .filter((r) => r.op === "input")
          .map((r) => r.sequence),
      ).toContain(4);
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    },
  );
  it("retries a timed-out overflow release when the host still reports control", async () => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) => {
      const req = args[2][0];
      if (req.op === "control" && req.enabled === false)
        return Promise.reject(
          Object.assign(new Error("timeout"), { code: "INVOKE_TIMEOUT" }),
        );
      if (req.op === "heartbeat") return Promise.resolve({ controlling: true });
      return original(...args);
    });
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "inputOverflow", epoch: "lease" }),
        },
      });
    });
    const released = requests().filter(
      (r) => r.op === "control" && r.enabled === false,
    );
    expect(released).toHaveLength(1);
    expect(sent()).toContainEqual({ type: "control", enabled: false });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(
      requests().filter((r) => r.op === "control" && r.enabled === false),
    ).toHaveLength(2);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
  });
  const dropHostControl = async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "control" && args[2][0].enabled
        ? Promise.resolve({ controlling: false })
        : original(...args),
    );
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "inputOverflow", epoch: "lease" }),
        },
      });
    });
    act(() => button("operations").click());
    await act(async () => button("viewOnly").click());
    fixture.invoke.mockImplementation(original);
  };
  it("finishes a timed-out overflow release before taking control again", async () => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    let falseAttempts = 0;
    fixture.invoke.mockImplementation((...args) => {
      const req = args[2][0];
      if (req.op === "control" && req.enabled === false) {
        falseAttempts += 1;
        if (falseAttempts === 1)
          return Promise.reject(
            Object.assign(new Error("timeout"), { code: "INVOKE_TIMEOUT" }),
          );
        return Promise.resolve({ controlling: false });
      }
      if (req.op === "heartbeat") return Promise.resolve({ controlling: true });
      return original(...args);
    });
    await act(async () => {
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({ type: "inputOverflow", epoch: "lease" }),
        },
      });
    });
    expect(
      requests().filter((r) => r.op === "control" && r.enabled === false),
    ).toHaveLength(1);
    act(() => button("operations").click());
    await act(async () => button("viewOnly").click());
    expect(
      requests()
        .filter((r) => r.op === "control")
        .map((r) => r.enabled),
    ).toEqual([true, false]);
    expect(button("viewOnly").getAttribute("aria-selected")).toBe("true");
    await act(async () => button("viewOnly").click());
    expect(
      requests()
        .filter((r) => r.op === "control")
        .map((r) => r.enabled),
    ).toEqual([true, false, false, true]);
    expect(
      sent()
        .filter((m) => m.type === "control")
        .at(-1),
    ).toEqual({
      type: "control",
      enabled: true,
    });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
  });
  it("restores control when a take-control reply is lost but the host still holds it", async () => {
    await connect();
    await dropHostControl();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) => {
      const req = args[2][0];
      if (req.op === "control" && req.enabled === true)
        return Promise.reject(
          Object.assign(new Error("timeout"), { code: "INVOKE_TIMEOUT" }),
        );
      if (req.op === "heartbeat") return Promise.resolve({ controlling: true });
      return original(...args);
    });
    await act(async () => button("viewOnly").click());
    expect(
      sent()
        .filter((m) => m.type === "control")
        .at(-1),
    ).toEqual({
      type: "control",
      enabled: false,
      release: true,
    });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(
      sent()
        .filter((m) => m.type === "control")
        .at(-1),
    ).toEqual({
      type: "control",
      enabled: true,
    });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
  });
  it("keeps a take-control intent when a settling heartbeat still reports view-only", async () => {
    await connect();
    await dropHostControl();
    const original = fixture.invoke.getMockImplementation()!;
    let rejectTakeControl: ((cause: unknown) => void) | undefined;
    let heartbeats = 0;
    fixture.invoke.mockImplementation((...args) => {
      const req = args[2][0];
      if (req.op === "control" && req.enabled === true) {
        return new Promise((_, reject) => {
          rejectTakeControl = reject;
        });
      }
      if (req.op === "heartbeat") {
        heartbeats += 1;
        return Promise.resolve({ controlling: heartbeats > 1 });
      }
      return original(...args);
    });
    act(() => button("viewOnly").click());
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    await act(async () => {
      rejectTakeControl!(
        Object.assign(new Error("timeout"), { code: "INVOKE_TIMEOUT" }),
      );
    });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(
      sent()
        .filter((m) => m.type === "control")
        .at(-1),
    ).toEqual({
      type: "control",
      enabled: true,
    });
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
  });
  it("shows virtual mouse buttons outside the panel and hides them while viewing only", async () => {
    await connect();
    act(() => button("operations").click());
    expect(button("rightClick")).toBeNull();
    expect(button("showMouseButtons").getAttribute("aria-checked")).toBe(
      "false",
    );
    await act(async () => button("showMouseButtons").click());
    expect(button("showMouseButtons").getAttribute("aria-checked")).toBe(
      "true",
    );
    act(() => button("close").click());
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ enabled: true });
    expect(
      host.querySelector('[data-testid="remoteDesktop.operationsPanel"]'),
    ).toBeNull();
    act(() => button("operations").click());
    await act(async () => button("viewOnly").click());
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ enabled: false });
    expect(visibleInputHint()).toBe("remoteDesktop.viewOnlyHint");
    expect(button("fit")).toBeNull();
    act(() => button("close").click());
    expect(
      host.querySelector('[data-testid="remoteDesktop.operationsPanel"]'),
    ).toBeNull();
  });
  it("requests control on entry and keeps only four persistent tools", async () => {
    await connect();
    expect(requests()).toContainEqual({
      op: "control",
      lease: "lease",
      enabled: true,
    });
    expect(sent()).toContainEqual({ type: "control", enabled: true });
    expect(sent()).toContainEqual({ type: "mode", mode: "touch" });
    expect(
      host
        .querySelector('[data-testid="remoteDesktop.toolbar"]')!
        .querySelectorAll("button"),
    ).toHaveLength(4);
    expect(host.textContent).not.toContain("My Mac");
    const viewer = host.querySelector('[data-testid="remoteDesktop.viewer"]');
    act(() => button("operations").click());
    expect(host.textContent).toContain("My Mac");
    expect(host.querySelector('[data-testid="remoteDesktop.viewer"]')).toBe(
      viewer,
    );
    await act(async () => button("viewOnly").click());
    expect(requests().some((r) => r.op === "control" && !r.enabled)).toBe(
      false,
    );
    expect(
      sent()
        .filter((m) => m.type === "control")
        .at(-1),
    ).toEqual({
      type: "control",
      enabled: false,
      release: true,
    });
    expect(button("keyboard").disabled).toBe(true);
    await connect();
    expect(
      requests().filter((r) => r.op === "control" && r.enabled),
    ).toHaveLength(2);
    expect(button("keyboard").disabled).toBe(true);
    await act(async () => button("viewOnly").click());
    expect(button("keyboard").disabled).toBe(false);
  });
  describe("hosts that grant control with the lease (autoControl)", () => {
    const autoControl = () => {
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const request = args[2][0];
        const result = await original(...args);
        if (request.op === "capabilities")
          return { ...(result as object), autoControl: true };
        if (request.op === "start")
          return {
            ...(result as object),
            controlling: request.control === true,
          };
        return result;
      });
    };
    const prepareHandoff = () => {
      fixture.nativeMedia = true;
      fixture.securityAutoUnlock = true;
      autoControl();
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const result = await original(...args);
        switch (args[2][0].op) {
          case "capabilities": return { ...result, handoffWindow: true };
          case "start": return args[2][0].handoff ? { ...result, window: { app: "Browser" } } : result;
          default: return result;
        }
      });
    };
    it("waits for the previous desktop to close before starting Live View", async () => {
      prepareHandoff();
      let release!: () => void;
      const stopping = new Promise<void>((resolve) => { release = resolve; });
      let busy = true;
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const request = args[2][0];
        if (request.op === "stop") {
          await stopping;
          busy = false;
        }
        if (request.op === "start" && request.handoff && busy) throw new Error("DESKTOP_BUSY");
        return original(...args);
      });
      await connect();
      fixture.post.mockClear();
      await act(async () => root.render(
        <RemoteDesktopSession deviceId="computer" deviceName="Mac" handoff="req1" focused onBack={vi.fn()} />,
      ));
      await viewerMessage({ type: "ready" });
      expect(requests().some((r) => r.op === "stop")).toBe(true);
      await act(async () => release());
      expect(requests().filter((r) => r.op === "start" && r.handoff)).toEqual([
        expect.objectContaining({ handoff: "req1", control: true }),
      ]);
      expect(fixture.alert).not.toHaveBeenCalled();
      expect(sent().filter((m) => m.type === "control").at(-1)?.enabled).toBe(true);
      expect(host.textContent).not.toContain("remoteDesktop.connectionBusy");
    });
    it("never takes over another device's desktop to open a handoff", async () => {
      prepareHandoff();
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        if (args[2][0].op === "start") throw new Error("DESKTOP_BUSY");
        return original(...args);
      });
      await act(async () => root.render(
        <RemoteDesktopSession deviceId="computer" deviceName="Mac" handoff="req1" focused onBack={vi.fn()} />,
      ));
      await viewerMessage({ type: "ready" });
      expect(host.textContent).toContain("remoteDesktop.connectionBusy");
      expect(requests().some((r) => r.takeover || r.op === "stop" || r.op === "control")).toBe(false);
      expect(fixture.alert).not.toHaveBeenCalled();
    });
    it("opens an input handoff directly and forwards the first tap", async () => {
      prepareHandoff();
      await act(async () => root.render(
        <RemoteDesktopSession deviceId="computer" deviceName="Mac" handoff="req1" focused onBack={vi.fn()} />,
      ));
      await connect();
      expect(requests().filter((r) => r.op === "start")).toEqual([
        expect.objectContaining({ handoff: "req1", control: true }),
      ]);
      expect(fixture.alert).not.toHaveBeenCalled();
      expect(fixture.maybeUnlock).not.toHaveBeenCalled();
      expect(sent().filter((m) => m.type === "mode").at(-1)?.mode).toBe("touch");
      const events = [true, false].map((down) => ({ kind: "button", button: 0, down, x: 0.5, y: 0.4 }));
      await viewerMessage({ type: "input", sequence: 1, events });
      expect(fixture.nativeInput).toHaveBeenCalledWith(expect.objectContaining({ events }));
    });
    it("opens the phone keyboard in a handoff from its button or a tapped field", async () => {
      prepareHandoff();
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) => {
        const { op, sequence } = args[2][0];
        if (op === "editableClick") return { editable: sequence === 2 };
        const result = await original(...args);
        return op === "capabilities" ? { ...result, editableClick: true } : result;
      });
      await act(async () => root.render(
        <RemoteDesktopSession deviceId="computer" deviceName="Mac" handoff="req1" focused onBack={vi.fn()} />,
      ));
      await connect();
      const panel = () => host.querySelector('[data-testid="remoteDesktop.keyboardPanel"]');
      const enabled = () => sent().filter((m) => m.type === "keyboard").at(-1)?.enabled;
      expect(button("keyboard").disabled).toBe(false);
      act(() => button("keyboard").click());
      expect(panel()).not.toBeNull();
      expect(enabled()).toBe(true);
      act(() => button("close").click());
      expect(panel()).toBeNull();
      const tap = async (sequence: number) => {
        await viewerMessage({ type: "input", sequence, fieldTap: true, events: [true, false].map((down) => (
          { kind: "button", button: 0, down, x: 0.5, y: 0.4 }
        )) });
        await act(async () => vi.advanceTimersByTimeAsync(120));
      };
      await tap(1);
      expect(panel()).toBeNull();
      await tap(2);
      expect(panel()).not.toBeNull();
      expect(enabled()).toBe(true);
    });
    it("enters without a separate control request", async () => {
      autoControl();
      await connect();
      expect(requests().find((r) => r.op === "start")).toMatchObject({
        control: true,
      });
      expect(requests().some((r) => r.op === "control")).toBe(false);
      expect(sent()).toContainEqual({ type: "control", enabled: true });
      expect(button("keyboard").disabled).toBe(false);
    });
    it.each(["touch", "pointer"])(
      "keeps %s input after native playback preparation yields a render",
      async (inputMode) => {
        act(() => root.unmount());
        storage.items.set(
          "cindy.mobile.remote-desktop.input-mode.v1",
          inputMode,
        );
        fixture.nativeMedia = true;
        root = createRoot(host);
        await act(async () => root.render(<RemoteDesktopScreen />));
        autoControl();
        let resumePlayback!: () => void;
        fixture.playback.mockImplementation((enabled) =>
          enabled
            ? new Promise<void>((resolve) => {
                resumePlayback = resolve;
              })
            : Promise.resolve(),
        );
        await act(async () => {
          fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
        });
        expect(resumePlayback).toBeTypeOf("function");
        expect(
          requests().find((request) => request.op === "start"),
        ).toMatchObject({
          control: true,
        });
        expect(
          sent()
            .filter((message) => message.type === "mode")
            .at(-1),
        ).toEqual({
          type: "mode",
          mode: inputMode,
        });
        await act(async () => resumePlayback());
        const commands = sent();
        const init = commands.findIndex((message) => message.type === "init");
        expect(init).toBeGreaterThanOrEqual(0);
        expect(
          commands
            .slice(init)
            .filter((message) => message.type === "mode")
            .at(-1),
        ).toEqual({ type: "mode", mode: inputMode });
        expect(commands.slice(init)).toContainEqual({
          type: "control",
          enabled: true,
        });
      },
    );
    const viewerInput = (sequence: number, events: object[]) =>
      act(async () =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: "input",
              epoch: "lease",
              sequence,
              events,
            }),
          },
        }),
      );
    it("releases host input on entering view only even with a batch in flight", async () => {
      autoControl();
      await connect();
      const original = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation((...args) =>
        args[2][0].op === "input" && args[2][0].sequence === 1
          ? new Promise(() => {})
          : original(...args),
      );
      await viewerInput(1, [
        { kind: "button", button: 0, down: true, x: 0.5, y: 0.5 },
      ]);
      act(() => button("operations").click());
      await act(async () => button("viewOnly").click());
      expect(sent()).toContainEqual({
        type: "control",
        enabled: false,
        release: true,
      });
      await viewerInput(2, [{ kind: "release" }]);
      expect(requests()).toContainEqual({
        op: "input",
        lease: "lease",
        sequence: 2,
        events: [{ kind: "release" }],
      });
      await viewerInput(3, [{ kind: "move", x: 0.2, y: 0.2 }]);
      expect(requests().some((r) => r.op === "input" && r.sequence === 3)).toBe(
        false,
      );
    });
    it("drops a native-pending batch that falls back after view only started", async () => {
      fixture.nativeMedia = true;
      act(() => root.render(<RemoteDesktopScreen />));
      autoControl();
      await connect();
      let fallback!: (sent: boolean) => void;
      fixture.nativeInput.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            fallback = resolve;
          }),
      );
      await viewerInput(1, [{ kind: "move", x: 0.5, y: 0.5 }]);
      expect(fallback).toBeTypeOf("function");
      act(() => button("operations").click());
      await act(async () => button("viewOnly").click());
      await act(async () => fallback(false));
      expect(requests().some((r) => r.op === "input" && r.sequence === 1)).toBe(
        false,
      );
    });
    it("switches view only locally without asking the host", async () => {
      autoControl();
      await connect();
      act(() => button("operations").click());
      fixture.invoke.mockClear();
      fixture.post.mockClear();
      await act(async () => button("viewOnly").click());
      expect(button("viewOnly").getAttribute("aria-selected")).toBe("true");
      expect(button("keyboard").disabled).toBe(true);
      expect(sent()).toContainEqual({
        type: "control",
        enabled: false,
        release: true,
      });
      await act(async () =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: "input",
              epoch: "lease",
              sequence: 1,
              events: [{ kind: "move", x: 0.5, y: 0.5 }],
            }),
          },
        }),
      );
      await act(async () => button("viewOnly").click());
      expect(button("viewOnly").getAttribute("aria-selected")).toBe("false");
      expect(button("keyboard").disabled).toBe(false);
      expect(
        sent()
          .filter((m) => m.type === "control")
          .at(-1),
      ).toEqual({
        type: "control",
        enabled: true,
      });
      expect(requests()).toEqual([]);
    });
  });
  it("asks before taking over an existing remote desktop viewer", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    let firstStart = true;
    fixture.invoke.mockImplementation((...args) => {
      const request = args[2][0];
      if (request.op === "start" && firstStart) {
        firstStart = false;
        return Promise.reject(new Error("DESKTOP_BUSY"));
      }
      return original(...args);
    });

    await connect();

    expect(fixture.alert).toHaveBeenCalledWith(
      "remoteDesktop.connectionBusy",
      "remoteDesktop.connectionBusyTakeover",
      expect.any(Array),
    );
    const buttons = fixture.alert.mock.calls.at(-1)![2] as Array<{
      onPress?: () => void;
    }>;
    await act(async () => {
      buttons[1].onPress?.();
    });
    expect(requests()).toContainEqual({
      op: "start",
      displayId: "display",
      takeover: true,
      lockOnExit: false,
    });
  });
  it("restores the last selected skin on re-entry without overwriting a new choice with a late read", async () => {
    const key = "cindy.mobile.remote-desktop.fold-skin.v1";
    const geometry: WindowGeometry = {
      width: 900,
      height: 1400,
      insets: { top: 80, left: 0, right: 0, bottom: 20 },
      regularWidth: true,
      regularHeight: true,
      barEdge: "none",
      reservedRegionsSupported: true,
      regions: [{ kind: "division", x: 0, y: 680, width: 900, height: 30 }],
    };
    fixture.size = { width: 900, height: 1400 };
    const enter = async () => {
      await act(async () =>
        root.render(
          <GeometryContext.Provider value={geometry}>
            <RemoteDesktopScreen />
          </GeometryContext.Provider>,
        ),
      );
      await connect();
    };
    const leave = async () => {
      await act(async () => root.render(null));
    };
    const swipe = () => {
      const rail = fixture.views["remoteDesktop.skinSwipe"];
      act(() =>
        rail.onStartShouldSetResponderCapture({
          nativeEvent: { pageX: 100, pageY: 440 },
        }),
      );
      act(() =>
        rail.onResponderGrant({ nativeEvent: { pageX: 0, pageY: 440 } }),
      );
      act(() =>
        rail.onResponderRelease({ nativeEvent: { pageX: 0, pageY: 440 } }),
      );
    };
    await leave();
    storage.items.set(key, "thinkpad");
    await enter();
    swipe();
    await leave();
    expect(storage.items.get(key)).toBe("iceblue");
    await enter();
    swipe();
    expect(
      host.querySelector('[data-testid="remoteDesktop.macbookBezel"]'),
    ).not.toBeNull();
    await leave();
    expect(storage.items.get(key)).toBe("macbook");
    await enter();
    expect(
      host.querySelector('[data-testid="remoteDesktop.macbookBezel"]'),
    ).not.toBeNull();
    swipe();
    await leave();
    expect(storage.items.get(key)).toBe("modern");
    await enter();
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroKeys"]'),
    ).toBeNull();
    await leave();
    let resolveRead!: (value: string) => void;
    const original = storage.getItem;
    const read = vi.spyOn(storage, "getItem").mockImplementation((k) =>
      k === key
        ? new Promise<string>((resolve) => {
            resolveRead = resolve;
          })
        : original(k),
    );
    await enter();
    act(() => fixture.views["remoteDesktop.foldOperations"].onPress());
    act(() => fixture.views["remoteDesktop.skinSwitch"].onPress());
    act(() => fixture.views["remoteDesktop.operations"].onPress());
    await act(async () => resolveRead("macbook"));
    expect(
      host.querySelector('[data-testid="remoteDesktop.macbookBezel"]'),
    ).toBeNull();
    expect(storage.items.get(key)).toBe("classic");
    read.mockRestore();
  });
  it("resends the upper-pane bounds whenever a folded viewer becomes ready", async () => {
    fixture.size = { width: 900, height: 1400 };
    const geometry: WindowGeometry = {
      ...fixture.size,
      insets: { top: 80, left: 0, right: 0, bottom: 20 },
      regularWidth: true,
      regularHeight: true,
      barEdge: "none",
      reservedRegionsSupported: true,
      regions: [{ kind: "division", x: 0, y: 680, width: 900, height: 30 }],
    };
    act(() =>
      root.render(
        <GeometryContext.Provider value={geometry}>
          <RemoteDesktopScreen />
        </GeometryContext.Provider>,
      ),
    );
    await connect();
    fixture.post.mockClear();
    await act(async () =>
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } }),
    );
    expect(sent()).toContainEqual(
      expect.objectContaining({
        type: "mouseButtons",
        fitToInsets: true,
        topInset: 80,
        bottomInset: 720,
      }),
    );
  });
  it("keeps tabletop Back beside the status region unless its corner is occluded", () => {
    fixture.size = { width: 669, height: 951 };
    fixture.safe = { top: 82, bottom: 34, left: 0, right: 0 };
    const geometry: WindowGeometry = {
      ...fixture.size,
      insets: fixture.safe,
      regularWidth: true,
      regularHeight: true,
      barEdge: "none",
      reservedRegionsSupported: true,
      regions: [
        { kind: "occlusion", x: 539, y: 0, width: 130, height: 82 },
        { kind: "division", x: 0, y: 455, width: 669, height: 40 },
      ],
    };
    const render = (value: WindowGeometry) => {
      act(() =>
        root.render(
          <GeometryContext.Provider value={value}>
            <RemoteDesktopScreen />
          </GeometryContext.Provider>,
        ),
      );
      return Object.assign(
        {},
        ...fixture.views["remoteDesktop.backPosition"].style
          .flat(Infinity)
          .filter(Boolean),
      );
    };
    expect(render(geometry)).toMatchObject({ top: 26, left: 16 });
    expect(
      render({
        ...geometry,
        regions: [
          ...geometry.regions,
          { kind: "occlusion", x: 0, y: 0, width: 80, height: 82 },
        ],
      }).top,
    ).toBeGreaterThanOrEqual(82);
    expect(render(geometry)).toMatchObject({ top: 26, left: 16 });
  });
  it("offers the same tabletop keyboard on Android and retains the viewer across posture changes", async () => {
    fixture.platform = "android";
    fixture.size = { width: 700, height: 900 };
    fixture.safe = { top: 24, bottom: 24, left: 0, right: 0 };
    const geometry: WindowGeometry = {
      ...fixture.size,
      insets: fixture.safe,
      regularWidth: true,
      regularHeight: true,
      barEdge: "none",
      reservedRegionsSupported: true,
      regions: [{ kind: "division", x: 0, y: 450, width: 700, height: 0 }],
    };
    const render = (g: WindowGeometry) =>
      act(() =>
        root.render(
          <GeometryContext.Provider value={g}>
            <RemoteDesktopScreen />
          </GeometryContext.Provider>,
        ),
      );
    render(geometry);
    await connect();
    const viewer = host.querySelector('[data-testid="remoteDesktop.viewer"]');
    const starts = requests().filter((r) => r.op === "start").length;
    const stops = requests().filter((r) => r.op === "stop").length;
    const deck = '[data-testid="remoteDesktop.foldKeyboard"]';
    expect(host.querySelector(deck)).not.toBeNull();
    act(() =>
      fixture.views["remoteDesktop.keys"].onLayout({
        nativeEvent: { layout: { width: 680, height: 260 } },
      }),
    );
    const keys = fixture.views["remoteDesktop.keys"];
    const keyHeight = (id: string) =>
      Object.assign(
        {},
        ...fixture.views[`remoteDesktop.key.${id}`].style
          .flat(Infinity)
          .filter(Boolean),
      ).height;
    expect(keyHeight("Escape")).toBeLessThanOrEqual(keyHeight("KeyQ"));
    const keyCenter = (id: string) => {
      const style = Object.assign(
        {},
        ...fixture.views[`remoteDesktop.key.${id}`].style
          .flat(Infinity)
          .filter(Boolean),
      );
      return {
        locationX: style.left + style.width / 2,
        locationY: style.top + style.height / 2,
      };
    };
    const touch = (identifier: number, id: string) => ({
      nativeEvent: { identifier, ...keyCenter(id) },
    });
    act(() => keys.onTouchStart(touch(1, "MetaLeft.left")));
    act(() => keys.onTouchStart(touch(2, "KeyC")));
    expect(
      sent()
        .filter((m) => m.type === "events")
        .at(-1),
    ).toEqual({
      type: "events",
      events: [
        { kind: "key", code: "MetaLeft", down: true },
        { kind: "key", code: "KeyC", down: true },
      ],
    });
    act(() => keys.onTouchEnd(touch(2, "KeyC")));
    act(() => keys.onTouchEnd(touch(1, "MetaLeft.left")));
    expect(
      sent()
        .filter((m) => m.type === "events")
        .at(-1),
    ).toEqual({
      type: "events",
      events: [{ kind: "key", code: "MetaLeft", down: false }],
    });
    act(() => keys.onTouchStart(touch(3, "undo")));
    expect(fixture.views["remoteDesktop.keyHint"]).toBeDefined();
    act(() => keys.onTouchEnd(touch(3, "undo")));
    expect(
      sent()
        .filter((m) => m.type === "events")
        .at(-1),
    ).toEqual({
      type: "events",
      events: [
        { kind: "key", code: "MetaLeft", down: true },
        { kind: "key", code: "KeyZ", down: true },
        { kind: "key", code: "KeyZ", down: false },
        { kind: "key", code: "MetaLeft", down: false },
      ],
    });
    fixture.size = { width: 700, height: 550 };
    render({ ...geometry, ...fixture.size });
    expect(host.querySelector(deck)).toBeNull();
    fixture.size = { width: 700, height: 900 };
    render(geometry);
    expect(host.querySelector(deck)).not.toBeNull();
    const reopened = fixture.views["remoteDesktop.keys"];
    act(() => reopened.onTouchStart(touch(4, "inputMethod")));
    act(() => reopened.onTouchEnd(touch(4, "inputMethod")));
    expect(host.querySelector(deck)).toBeNull();
    expect(
      host.querySelector('[data-testid="remoteDesktop.keyboardPanel"]'),
    ).not.toBeNull();
    render({ ...geometry, regions: [] });
    expect(host.querySelector(deck)).toBeNull();
    expect(host.querySelector('[data-testid="remoteDesktop.viewer"]')).toBe(
      viewer,
    );
    expect(requests().filter((r) => r.op === "start")).toHaveLength(starts);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(stops);
  });
  it("keeps the fitted retro opening stable across host resize and controls", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const request = args[2][0];
      if (request.op === "capabilities")
        return {
          ...(await original(...args)),
          viewerDisplay: true,
          liveDisplaySwitch: true,
          autoControl: true,
        };
      if (request.op === "viewerDisplay")
        return {
          lease: "lease",
          controlling: true,
          videoKept: true,
          display: {
            ...display,
            id: "virtual",
            width: request.width,
            height: request.height,
          },
        };
      return original(...args);
    });
    const renderGeometry = (g: WindowGeometry) =>
      act(() =>
        root.render(
          <GeometryContext.Provider value={g}>
            <RemoteDesktopScreen />
          </GeometryContext.Provider>,
        ),
      );
    renderGeometry({
      ...fixture.size,
      insets: fixture.safe,
      regularWidth: false,
      regularHeight: true,
      barEdge: "none",
      reservedRegionsSupported: true,
      regions: [],
    });
    await connect();
    act(() => button("operations").click());
    act(() => button("fitViewerDisplay").click());
    const viewport = (width: number, height: number, type: string) =>
      act(async () =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type,
              epoch: "lease",
              width,
              height,
            }),
          },
        }),
      );
    await viewport(390, 760, "viewportSize");
    act(() => button("operations").click());
    fixture.size = { width: 700, height: 900 };
    const geometry: WindowGeometry = {
      ...fixture.size,
      insets: { top: 0, bottom: 20, left: 0, right: 60 },
      regularWidth: true,
      regularHeight: true,
      barEdge: "none",
      reservedRegionsSupported: true,
      regions: [{ kind: "division", x: 0, y: 400, width: 700, height: 30 }],
    };
    renderGeometry(geometry);
    act(() => fixture.views["remoteDesktop.foldOperations"].onPress());
    for (let index = 0; index < 4; index++)
      act(() => fixture.views["remoteDesktop.skinSwitch"].onPress());
    act(() => fixture.views["remoteDesktop.operations"].onPress());
    const bounds = () =>
      Object.assign(
        {},
        ...fixture.views["remoteDesktop.media"].style
          .flat(Infinity)
          .filter(Boolean),
      );
    const frame = bounds();
    const width = fixture.size.width - frame.left - frame.right;
    const height = fixture.size.height - frame.top - frame.bottom;
    expect(width).toBeGreaterThan(height);
    await viewport(width, height, "viewportChanged");
    await act(async () => vi.advanceTimersByTimeAsync(200));
    const fitted = requests().filter((request) => request.op === "viewerDisplay").at(-1)!;
    expect(fitted.width).toBeGreaterThan(fitted.height);
    expect(fitted.width / fitted.height).toBeCloseTo(width / height, 2);
    expect(bounds()).toEqual(frame);
    act(() => fixture.views["remoteDesktop.operations"].onPress());
    expect(bounds()).toEqual(frame);
    act(() => fixture.views["remoteDesktop.operations"].onPress());
    expect(bounds()).toEqual(frame);
  });
  it("folding and unfolding preserve the viewer and control lease", async () => {
    const geometry: WindowGeometry = {
      width: 900,
      height: 700,
      insets: { top: 0, left: 0, right: 60, bottom: 20 },
      regularWidth: true,
      regularHeight: true,
      barEdge: "right",
      regions: [],
      reservedRegionsSupported: true,
    };
    fixture.size = { width: 900, height: 700 };
    const renderGeometry = (g: WindowGeometry) =>
      act(() =>
        root.render(
          <GeometryContext.Provider value={g}>
            <RemoteDesktopScreen />
          </GeometryContext.Provider>,
        ),
      );
    renderGeometry(geometry);
    await connect();
    const rail = Object.assign(
      {},
      ...fixture.views["remoteDesktop.toolbarPosition"].style
        .flat(Infinity)
        .filter(Boolean),
    );
    expect(rail).toMatchObject({
      right: 0,
      left: undefined,
      width: 72,
      paddingRight: 0,
      alignItems: "center",
    });
    const backStyle = Object.assign(
      {},
      ...fixture.views["remoteDesktop.backPosition"].style
        .flat(Infinity)
        .filter(Boolean),
    );
    expect(backStyle).toMatchObject({ top: 120, left: 842, width: 44 });
    act(() =>
      fixture.views["remoteDesktop.toolbarPosition"].onLayout({
        nativeEvent: { layout: { width: 72, height: 300 } },
      }),
    );
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ topInset: 0, bottomInset: 0, rightInset: 0, leftInset: 0 });
    renderGeometry({
      ...geometry,
      barEdge: "left",
      insets: { ...geometry.insets, left: 60, right: 0 },
    });
    const rotatedRail = Object.assign(
      {},
      ...fixture.views["remoteDesktop.toolbarPosition"].style
        .flat(Infinity)
        .filter(Boolean),
    );
    const rotatedBack = Object.assign(
      {},
      ...fixture.views["remoteDesktop.backPosition"].style
        .flat(Infinity)
        .filter(Boolean),
    );
    expect(rotatedRail).toMatchObject({
      right: 0,
      left: undefined,
      width: 60,
      alignItems: "center",
    });
    expect(rotatedBack).toMatchObject({ left: 848, width: 44 });
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ topInset: 0, bottomInset: 0, rightInset: 0, leftInset: 0 });
    fixture.size = { width: 700, height: 900 };
    renderGeometry({ ...geometry, ...fixture.size });
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ topInset: 0, bottomInset: 0, rightInset: 0, leftInset: 0 });
    fixture.size = { width: 900, height: 700 };
    renderGeometry({ ...geometry, barEdge: "none" });
    const noPreferredEdge = Object.assign(
      {},
      ...fixture.views["remoteDesktop.backPosition"].style
        .flat(Infinity)
        .filter(Boolean),
    );
    expect(noPreferredEdge).toMatchObject({ left: 842, width: 44 });
    const viewerNode = host.querySelector(
      '[data-testid="remoteDesktop.viewer"]',
    );
    const starts = requests().filter((r) => r.op === "start").length;
    const stops = requests().filter((r) => r.op === "stop").length;
    renderGeometry({
      ...geometry,
      regions: [{ kind: "division", x: 0, y: 300, width: 900, height: 30 }],
    });
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ fitToInsets: false });
    expect(
      host.querySelector('[data-testid="remoteDesktop.foldTouchpad"]'),
    ).toBeNull();
    fixture.size = { width: 700, height: 900 };
    renderGeometry({
      ...geometry,
      ...fixture.size,
      barEdge: "none",
      regions: [{ kind: "division", x: 0, y: 400, width: 700, height: 30 }],
    });
    expect(
      host.querySelector('[data-testid="remoteDesktop.foldOperations"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-testid="remoteDesktop.foldKeyboard"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-testid="remoteDesktop.toolbarPosition"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroBezel"]'),
    ).toBeNull();
    const chooseMacintoshII = () => {
      act(() => fixture.views["remoteDesktop.foldOperations"].onPress());
      for (let index = 0; index < 4; index++)
        act(() => fixture.views["remoteDesktop.skinSwitch"].onPress());
      act(() => fixture.views["remoteDesktop.operations"].onPress());
    };
    chooseMacintoshII();
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({
      fitToInsets: true,
      topInset: 0,
      bottomInset: 0,
    });
    expect(
      sent()
        .filter((m) => m.type === "theme")
        .at(-1),
    ).toMatchObject({
      surface: darkColors.surface,
      foreground: darkColors.textPrimary,
    });
    expect(
      sent()
        .filter((m) => m.type === "networkStatus")
        .at(-1),
    ).toMatchObject({
      color: darkColors.textPrimary,
    });
    const swipe = (
      dx: number,
      dy = 0,
      cancel = false,
      shouldCapture = true,
    ) => {
      const rail = fixture.views["remoteDesktop.skinSwipe"];
      act(() =>
        rail.onStartShouldSetResponderCapture({
          nativeEvent: { pageX: 100, pageY: 440 },
        }),
      );
      const captured = rail.onMoveShouldSetResponderCapture({
        nativeEvent: { pageX: 100 + dx, pageY: 440 + dy },
      });
      expect(captured).toBe(shouldCapture);
      if (!captured) return;
      act(() =>
        rail.onResponderGrant({ nativeEvent: { pageX: 100, pageY: 440 } }),
      );
      act(() =>
        cancel
          ? rail.onResponderTerminate()
          : rail.onResponderRelease({
              nativeEvent: { pageX: 100 + dx, pageY: 440 + dy },
            }),
      );
    };
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroKeys"]'),
    ).not.toBeNull();
    swipe(10, 80, false, false);
    swipe(8, 0, false, false);
    swipe(20);
    swipe(100, 0, true);
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroKeys"]'),
    ).not.toBeNull();
    fixture.post.mockClear();
    expect(
      host.querySelector('[data-testid="remoteDesktop.toolbarPosition"]'),
    ).not.toBeNull();
    expect(
      host.querySelector('[data-testid="remoteDesktop.key.undo"]'),
    ).toBeNull();
    act(() =>
      fixture.views["remoteDesktop.retroKeys"].onLayout({
        nativeEvent: { layout: { width: 600, height: 300 } },
      }),
    );
    const retroKeys = fixture.views["remoteDesktop.retroKeys"];
    const letterStyle = Object.assign(
      {},
      ...fixture.views["remoteDesktop.key.KeyA"].style
        .flat(Infinity)
        .filter(Boolean),
    );
    act(() =>
      retroKeys.onTouchStart({
        nativeEvent: {
          identifier: 1,
          locationX: letterStyle.left + 2,
          locationY: letterStyle.top + 2,
        },
      }),
    );
    expect(sent()).toContainEqual({
      type: "events",
      events: [{ kind: "key", code: "KeyA", down: true }],
    });
    const faceStyle = () => Object.assign({}, ...fixture.views["remoteDesktop.keyFace.KeyA"].style.flat(Infinity).filter(Boolean));
    expect(faceStyle().transform[0].translateY).toBeGreaterThan(0);
    expect(Object.assign({}, ...fixture.views["remoteDesktop.key.KeyA"].style.flat(Infinity).filter(Boolean))).toEqual(letterStyle);
    act(() => retroKeys.onTouchEnd({nativeEvent: {identifier: 1}}));
    expect(faceStyle().transform).toEqual([{translateY: 0}]);
    expect(sent()).toContainEqual({type: "events", events: [{kind: "key", code: "KeyA", down: false}]});

    const tapKey = (code: string) =>
      act(() => fixture.views[`remoteDesktop.key.${code}`].onAccessibilityAction());
    const shift = host.querySelector('[data-testid="remoteDesktop.key.ShiftLeft"]')!;
    const lockLamp = () => shift.querySelector('[data-testid="remoteDesktop.keyLock.ShiftLeft"]');
    tapKey("ShiftLeft");
    expect(shift.getAttribute("aria-selected")).toBe("true");
    expect(lockLamp()).toBeNull();
    tapKey("KeyB");
    expect(shift.getAttribute("aria-selected")).toBe("false");
    tapKey("ShiftLeft");
    tapKey("ShiftLeft");
    expect(lockLamp()).not.toBeNull();
    tapKey("KeyB");
    expect(lockLamp()).not.toBeNull();
    tapKey("ShiftLeft");
    expect(lockLamp()).toBeNull();
    expect(shift.getAttribute("aria-selected")).toBe("false");

    const initialFrame = fixture.views["remoteDesktop.media"].style;
    const expectHostAspect = () => {
      const frame = Object.assign(
        {},
        ...fixture.views["remoteDesktop.media"].style
          .flat(Infinity)
          .filter(Boolean),
      );
      expect(
        (fixture.size.width - frame.left - frame.right) /
          (fixture.size.height - frame.top - frame.bottom),
      ).toBeCloseTo(display.width / display.height, 6);
    };
    expectHostAspect();
    swipe(-100);
    expectHostAspect();
    expect(fixture.views["remoteDesktop.media"].style).not.toEqual(
      initialFrame,
    );
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroKeys"]'),
    ).not.toBeNull();
    expect(sent()).toContainEqual({ type: "releaseInput" });
    swipe(-100);
    expectHostAspect();
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroKeys"]'),
    ).not.toBeNull();
    swipe(-100);
    expectHostAspect();
    act(() => fixture.views["remoteDesktop.retroKeys"].onLayout({nativeEvent: {layout: {width: 600, height: 300}}}));
    act(() => fixture.views["remoteDesktop.key.KeyZ"].onAccessibilityAction());
    expect(fixture.keyFeedbackForSkin).toHaveBeenLastCalledWith("iceblue", "KeyZ");
    swipe(-100);
    expect(
      Object.assign(
        {},
        ...fixture.views["remoteDesktop.media"].style
          .flat(Infinity)
          .filter(Boolean),
      ),
    ).toMatchObject({
      left: 0,
      right: 0,
      top: 0,
      bottom: 500,
      borderRadius: 0,
    });
    expect(
      host.querySelector('[data-testid="remoteDesktop.macbookBezel"]'),
    ).not.toBeNull();
    fixture.post.mockClear();
    fixture.keyFeedbackForSkin.mockClear();
    act(() => fixture.views["remoteDesktop.retroKeys"].onLayout({nativeEvent: {layout: {width: 600, height: 300}}}));
    act(() => fixture.views["remoteDesktop.key.KeyZ"].onAccessibilityAction());
    expect(fixture.keyFeedbackForSkin).toHaveBeenLastCalledWith("macbook", "KeyZ");
    act(() => fixture.views["remoteDesktop.key.Space"].onAccessibilityAction());
    expect(fixture.keyFeedbackForSkin).toHaveBeenLastCalledWith("macbook", "Space");
    swipe(100);
    act(() => fixture.views["remoteDesktop.retroKeys"].onLayout({nativeEvent: {layout: {width: 600, height: 300}}}));
    act(() => fixture.views["remoteDesktop.key.KeyZ"].onAccessibilityAction());
    expect(fixture.keyFeedbackForSkin).toHaveBeenLastCalledWith("iceblue", "KeyZ");
    swipe(-100);
    swipe(-100);
    expect(
      sent()
        .filter((m) => m.type === "theme")
        .at(-1),
    ).toMatchObject({
      surface: lightColors.surface,
      foreground: lightColors.textPrimary,
    });
    expect(
      sent()
        .filter((m) => m.type === "networkStatus")
        .at(-1),
    ).toMatchObject({
      color: lightColors.textPrimary,
    });
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroKeys"]'),
    ).toBeNull();
    expect(sent()).toContainEqual({ type: "releaseInput" });
    const eventCount = sent().filter((m) => m.type === "events").length;
    act(() => retroKeys.onTouchEnd({ nativeEvent: { identifier: 1 } }));
    expect(sent().filter((m) => m.type === "events")).toHaveLength(eventCount);
    expect(sent().some((m) => m.type === "nativeTouchpad")).toBe(false);
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ topInset: 0, bottomInset: 500 });
    swipe(100);
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroKeys"]'),
    ).not.toBeNull();
    swipe(100);
    swipe(100);
    swipe(100);
    swipe(100);
    expect(fixture.views["remoteDesktop.media"].style).toEqual(initialFrame);
    swipe(100);
    expectHostAspect();
    expect(fixture.views["remoteDesktop.media"].style).not.toEqual(
      initialFrame,
    );
    swipe(100);
    expectHostAspect();
    swipe(100);
    expectHostAspect();
    swipe(100);
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroKeys"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-testid="remoteDesktop.foldKeyboard"]'),
    ).not.toBeNull();
    expect(
      host.querySelector(
        '[data-testid="remoteDesktop.foldKeyboard"] [data-testid="remoteDesktop.skinSwipe"]',
      ),
    ).not.toBeNull();
    swipe(-100);
    expect(
      host.querySelector('[data-testid="remoteDesktop.retroKeys"]'),
    ).not.toBeNull();
    for (let index = 0; index < 3; index++) swipe(-100);
    expect(fixture.views["remoteDesktop.palmrest"]).toBeDefined();
    const pad = fixture.views["remoteDesktop.foldTouchpad"];
    fixture.post.mockClear();
    act(() => pad.onResponderGrant({ nativeEvent: { pageX: 50, pageY: 550 } }));
    act(() => pad.onResponderMove({ nativeEvent: { pageX: 70, pageY: 560 } }));
    act(() => pad.onResponderRelease());
    expect(sent().filter((m) => m.type === "nativeTouchpad")).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", dx: 20, dy: 10 },
      { type: "nativeTouchpad", phase: "end" },
    ]);
    act(() => pad.onResponderGrant({ nativeEvent: { pageX: 70, pageY: 560 } }));
    act(() => pad.onResponderTerminate());
    expect(sent().at(-1)).toEqual({ type: "releaseInput" });
    expect(host.querySelector('[data-testid="remoteDesktop.viewer"]')).toBe(
      viewerNode,
    );
    fixture.size = { width: 900, height: 700 };
    renderGeometry(geometry);
    expect(
      sent()
        .filter((m) => m.type === "mouseButtons")
        .at(-1),
    ).toMatchObject({ fitToInsets: false });
    expect(host.querySelector('[data-testid="remoteDesktop.viewer"]')).toBe(
      viewerNode,
    );
    expect(requests().filter((r) => r.op === "start")).toHaveLength(starts);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(stops);
  });
  it("rotation preserves the viewer and control lease", async () => {
    await connect();
    expect(button("back")).not.toBeNull();
    const viewer = host.querySelector('[data-testid="remoteDesktop.viewer"]');
    fixture.size = { width: 844, height: 390 };
    act(() => root.render(<RemoteDesktopScreen />));
    expect(button("back")).not.toBeNull();
    for (const angle of [90, -90]) {
      act(() =>
        fixture.message!({
          nativeEvent: { data: JSON.stringify({ type: "orientation", angle }) },
        }),
      );
      expect(button("back").disabled).toBe(false);
    }
    fixture.size = { width: 390, height: 844 };
    act(() => root.render(<RemoteDesktopScreen />));
    expect(button("back")).not.toBeNull();
    expect(host.querySelector('[data-testid="remoteDesktop.viewer"]')).toBe(
      viewer,
    );
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
  });
  it("does not request unsupported input and preserves permission failures", async () => {
    fixture.canControl = false;
    await connect();
    expect(requests().some((r) => r.op === "control")).toBe(false);
    expect(button("keyboard").disabled).toBe(true);
  });
  it("ends the lease and displays the permission guide when control is denied", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "control"
        ? Promise.reject(new Error("DESKTOP_ACCESSIBILITY_PERMISSION"))
        : original(...args),
    );
    await connect();
    expect(requests()).toContainEqual({ op: "stop", lease: "lease" });
    expect(host.textContent).toContain("permission guide");
    expect(host.textContent).not.toContain("remoteDesktop.permissionHint");
    expect(sent()).not.toContainEqual({ type: "control", enabled: true });
  });
  it("does not restore control when its grant arrives after leaving", async () => {
    let resolve!: (value: unknown) => void;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "control"
        ? new Promise((r) => {
            resolve = r;
          })
        : original(...args),
    );
    await connect();
    act(() => root.unmount());
    mounted = false;
    await act(async () => resolve({ controlling: true }));
    expect(requests()).toContainEqual({ op: "stop", lease: "lease" });
    expect(sent()).not.toContainEqual({ type: "control", enabled: true });
  });
  it("keeps portrait Back available before connection, while controlling and during recovery", async () => {
    expect(button("back").disabled).toBe(false);
    expect(button("connect")).toBeNull();
    await connect();
    expect(button("back").disabled).toBe(false);
    fixture.status = "offline";
    act(() => root.render(<RemoteDesktopScreen />));
    expect(host.textContent).toContain("remoteDesktop.reconnecting");
    expect(host.textContent).toContain("My Mac");
    act(() => button("back").click());
    expect(goBackGuarded).toHaveBeenCalledTimes(1);
    fixture.status = "online";
    await act(async () => root.render(<RemoteDesktopScreen />));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    await connect();
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });
  it.each([true, false])("preserves live media during signaling recovery only with host support=%s", async (supported) => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const result = await original(...args);
      return args[2][0].op === "capabilities"
        ? { ...result, channelRequests: true, signalingContinuity: supported }
        : result;
    });
    await connect();
    await act(async () => fixture.message!({ nativeEvent: {
      data: JSON.stringify({ type: "streaming", epoch: "lease" }),
    } }));
    fixture.status = "offline";
    await act(async () => root.render(<RemoteDesktopScreen />));
    if (!supported) {
      expect(requests().some((r) => r.op === "stop")).toBe(true);
      return;
    }
    for (let i = 0; i < 14; i++) {
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      const message = sent().filter((m) => m.type === "channelRequest" && m.request.op === "heartbeat").at(-1);
      expect(message).toBeDefined();
      await act(async () => fixture.message!({ nativeEvent: { data: JSON.stringify({
        type: "channelReply", epoch: "lease", id: message.id, ok: true, result: { controlling: true },
      }) } }));
    }
    expect(requests().some((r) => r.op === "stop")).toBe(false);
    fixture.status = "online";
    await act(async () => root.render(<RemoteDesktopScreen />));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
  });
  it("automatically resumes after network loss and keeps view-only preference", async () => {
    await connect();
    act(() => button("operations").click());
    await act(async () => button("viewOnly").click());
    fixture.status = "offline";
    act(() => root.render(<RemoteDesktopScreen />));
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    fixture.status = "online";
    await act(async () => root.render(<RemoteDesktopScreen />));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
    expect(
      requests().filter((r) => r.op === "control" && r.enabled),
    ).toHaveLength(2);
    expect(
      sent()
        .filter((m) => m.type === "control")
        .at(-1),
    ).toEqual({
      type: "control",
      enabled: false,
    });
    expect(fixture.openLink.mock.calls.every(([id]) => id === "computer")).toBe(
      true,
    );
  });
  it("keeps the lease during an interrupted iOS Home gesture", async () => {
    await connect();
    const starts = requests().filter((r) => r.op === "start").length;
    const stops = requests().filter((r) => r.op === "stop").length;
    act(() => {
      AppState.currentState = "inactive";
      fixture.appState!("inactive");
    });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(stops);
    expect(host.textContent).not.toContain("remoteDesktop.reconnecting");
    await act(async () => {
      AppState.currentState = "active";
      fixture.appState!("active");
    });
    expect(requests().filter((r) => r.op === "start")).toHaveLength(starts);
    expect(fixture.resetUnlockAttempt).not.toHaveBeenCalled();
  });
  it("retires an uncertain PiP transition instead of leaving a controlling UI with disabled input", async () => {
    await connect();
    act(() =>
      fixture.message!({
        nativeEvent: {
          data: JSON.stringify({
            type: "pipCapability",
            epoch: "lease",
            supported: true,
          }),
        },
      }),
    );
    let reject!: (cause: unknown) => void;
    const invoke = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((device, channel, args) =>
      args[0].op === "presentation"
        ? new Promise((_resolve, fail) => {
            reject = fail;
          })
        : invoke(device, channel, args),
    );
    act(() => button("operations").click());
    await act(async () => button("smallWindow").click());
    expect(
      sent()
        .filter((m) => m.type === "control")
        .at(-1),
    ).toMatchObject({ enabled: true });
    await act(async () => reject({ code: "INVOKE_TIMEOUT" }));
    expect(requests().filter((r) => r.op === "stop")).toHaveLength(1);
    expect(fixture.playback).toHaveBeenLastCalledWith(false);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
    expect(
      sent()
        .filter((m) => m.type === "control")
        .at(-1),
    ).toMatchObject({ enabled: true });
  });
  it.each(["active", "background"])(
    "handles failed PiP in %s without keeping a hidden stream alive",
    async (state) => {
      fixture.systemAudio = true;
      await connect();
      expect(sent().find((m) => m.type === "init")).toMatchObject({
        audio: true,
      });
      act(() =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: "presentation",
              epoch: "lease",
              active: true,
            }),
          },
        }),
      );
      act(() => {
        AppState.currentState = state as typeof AppState.currentState;
        fixture.appState!(state);
      });
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(0);
      await act(async () =>
        fixture.message!({
          nativeEvent: {
            data: JSON.stringify({
              type: "presentationFailed",
              epoch: "lease",
            }),
          },
        }),
      );
      expect(requests().filter((r) => r.op === "stop")).toHaveLength(
        state === "background" ? 1 : 0,
      );
      if (state === "background") {
        expect(fixture.playback).toHaveBeenLastCalledWith(false);
        const count = requests().length;
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
        expect(requests()).toHaveLength(count);
        await act(async () => {
          AppState.currentState = "active";
          fixture.appState!("active");
        });
        expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
      }
    },
  );
  it("releases in background and reconnects only after foreground and focus return", async () => {
    await connect();
    expect(fixture.resetUnlockAttempt).not.toHaveBeenCalled();
    act(() => {
      AppState.currentState = "background";
      fixture.appState!("background");
    });
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(fixture.resetUnlockAttempt).toHaveBeenCalledTimes(1);
    fixture.focused = false;
    act(() => root.render(<RemoteDesktopScreen />));
    await act(async () => {
      AppState.currentState = "active";
      fixture.appState!("active");
    });
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    fixture.focused = true;
    await act(async () => root.render(<RemoteDesktopScreen />));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
  });
  it("backs off transient failures and cancels pending recovery when leaving", async () => {
    fixture.openLink.mockRejectedValue(new Error("DEVICE_OFFLINE"));
    await connect();
    expect(host.textContent).toContain("remoteDesktop.reconnecting");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(fixture.openLink.mock.calls.length).toBeGreaterThan(1);
    expect(fixture.openLink.mock.calls.length).toBeLessThanOrEqual(6);
    const attempts = fixture.openLink.mock.calls.length;
    act(() => button("back").click());
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fixture.openLink).toHaveBeenCalledTimes(attempts);
  });
  it("restarts a crashed viewer automatically without restoring it after exit", async () => {
    await connect();
    act(() => fixture.crashed!());
    expect(host.textContent).toContain("remoteDesktop.reconnecting");
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(fixture.reload).toHaveBeenCalledTimes(1);
    await connect();
    expect(requests().filter((r) => r.op === "start")).toHaveLength(2);
    act(() => button("back").click());
    act(() => fixture.crashed!());
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(fixture.reload).toHaveBeenCalledTimes(1);
  });
  it.each([
    "DESKTOP_STOPPED",
    "DESKTOP_IDLE_TIMEOUT",
    "DESKTOP_DISABLED",
    "DESKTOP_ACCESSIBILITY_PERMISSION",
  ])("does not retry a terminal host decision: %s", async (error) => {
    await connect();
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation((...args) =>
      args[2][0].op === "heartbeat"
        ? Promise.reject(new Error(error))
        : original(...args),
    );
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(requests().filter((r) => r.op === "start")).toHaveLength(1);
    expect(button("back").disabled).toBe(false);
    if (error === "DESKTOP_STOPPED") {
      expect(fixture.alert).toHaveBeenCalledWith(
        "remoteDesktop.disconnected",
        "remoteDesktop.hostDisconnected",
      );
    }
  });
});

describe("live screen controls", () => {
  const screen = {
    plugin: "_root__baguette-simulator",
    id: "device",
    name: "Test iPhone",
    platform: "ios",
    cornerRadius: 0.1,
    maxTouches: 2,
    keyboard: true,
    buttons: [
      { id: "home", icon: "home", label: "Home" },
      { id: "volume-down", icon: "volume-down", label: "Volume Down" },
      { id: "volume-up", icon: "volume-up", label: "Volume Up" },
      { id: "orientation-portrait", icon: "rotate-left", label: "Portrait" },
      { id: "orientation-landscape", icon: "rotate-right", label: "Landscape" },
      { id: "rotate-left", icon: "rotate-left", label: "Rotate Left" },
      { id: "rotate-right", icon: "rotate-right", label: "Rotate Right" },
      { id: "shake", icon: "shake", label: "Shake" },
    ],
  };
  let shape: { width: number; height: number } | null = null;
  beforeEach(() => {
    shape = null;
  });
  const open = async (
    page = <RemoteDesktopScreen />,
    buttons = screen.buttons,
    firstFrame = true,
  ) => {
    act(() => root.unmount());
    fixture.liveScreen = `${screen.plugin}|${screen.id}`;
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const result = await original(...args);
      const op = args[2][0].op;
      if (op === "capabilities") return { ...result, liveScreens: true };
      if (op === "heartbeat" && shape) return { controlling: true, shape };
      if (op === "screenShape") return shape ? { shape } : {};
      return op === "start"
        ? { ...result, screen: { ...screen, buttons } }
        : result;
    });
    root = createRoot(host);
    act(() => root.render(page));
    if (firstFrame) await connect();
    else await act(async () => {
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
    });
    await act(async () => {});
  };
  const control = (testID: string) =>
    host.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
  const openPanel = () =>
    act(() => fixture.views["liveScreen.controls"].onAccessibilityAction());
  const choose = (label: string) => {
    if (!control("liveScreen.panel")) openPanel();
    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          `[aria-label="remoteDesktop.${label}"]`,
        )!
        .click(),
    );
  };
  const stops = () => requests().filter((r) => r.op === "stop");
  const systemBack = () =>
    act(() => {
      if (fixture.backPress?.() !== true) {
        root.unmount();
        mounted = false;
      }
    });

  it("keeps an exit and identifies the device screen until its first frame", async () => {
    await open(undefined, undefined, false);
    expect(control("remoteDesktop.backPosition")).not.toBeNull();
    expect(host.textContent).toContain("remoteDesktop.liveScreenConnecting");
    act(() =>
      fixture.message!({
        nativeEvent: { data: '{"type":"framePresented","epoch":"lease"}' },
      }),
    );
    expect(control("remoteDesktop.backPosition")).toBeNull();
  });

  it("tells a reloaded viewer again that fingers touch the device", async () => {
    await open();
    const before = sent().length;
    await act(async () => {
      fixture.message!({ nativeEvent: { data: '{"type":"ready"}' } });
    });
    act(() => {
      fixture.message!({
        nativeEvent: { data: '{"type":"framePresented","epoch":"lease"}' },
      });
    });
    expect(sent().slice(before)).toContainEqual({
      type: "deviceTouch",
      enabled: true,
      maxTouches: 2,
    });
  });

  it("sizes the picture and pauses device touches while zooming", async () => {
    await open();
    expect(sent()).toContainEqual({
      type: "deviceTouch",
      enabled: true,
      maxTouches: 2,
    });
    openPanel();
    expect(control("liveScreen.action.home")).not.toBeNull();
    expect(control("liveScreen.action.shake")).toBeNull();
    expect(control("liveScreen.action.volume-up")).toBeNull();
    expect(control("liveScreen.volume-up")).not.toBeNull();

    choose("pictureFill");
    expect(sent().at(-1)).toEqual({ type: "fill" });

    choose("pictureZoom");
    expect(sent().slice(-2)).toEqual([
      { type: "deviceTouch", enabled: false },
      { type: "mode", mode: "pan" },
    ]);

    act(() => control("liveScreen.zoomDone")!.click());
    expect(sent().slice(-2)).toEqual([
      { type: "deviceTouch", enabled: true, maxTouches: 2 },
      { type: "mode", mode: "touch" },
    ]);
  });

  it("keeps its own settings, apart from the computer's", async () => {
    await open();
    openPanel();
    act(() => control("liveScreen.settings")!.click());
    expect(control("liveScreen.background")).not.toBeNull();
    expect(control("liveScreen.viewOnly")).toBeNull();
    expect(control("remoteDesktop.viewOnly")).toBeNull();
    expect(control("remoteDesktop.smallWindow")).toBeNull();
    expect(control("remoteDesktop.sound")).toBeNull();
    expect(control("remoteDesktop.displaySettings")).toBeNull();
    expect(control("remoteDesktop.disconnect")).toBeNull();
    expect(host.textContent).not.toContain("remoteDesktop.resolution");
    expect(host.textContent).toContain("remoteDesktop.frameRate");
  });

  it("shows a device in the background by its own choice, not the computer's", async () => {
    expect(fixture.pipScope).toBe("desktop");
    await open();
    expect(fixture.pipScope).toBe("liveScreen");
  });

  it("keeps a 48 pt wide hit frame on the device button after it tucks", async () => {
    await open();
    const frame = () =>
      Object.assign(
        {},
        ...[].concat(fixture.views["liveScreen.controls"].style),
      );
    expect(frame()).toMatchObject({ width: 48, height: 48 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(frame()).toMatchObject({
      flexDirection: "row",
      justifyContent: "flex-end",
      left: -24,
      width: 72,
      height: 48,
    });
  });

  it("turns the device by hand, then follows the phone again", async () => {
    await open();
    const presses = () =>
      sent()
        .filter((m) => m.type === "events")
        .flatMap((m) => m.events)
        .filter((e: any) => e.kind === "press")
        .map((e: any) => e.button);
    const press = (testID: string) => {
      if (!control("liveScreen.panel")) openPanel();
      act(() => control(testID)!.click());
    };
    expect(presses()).toEqual(["orientation-portrait"]);

    press("liveScreen.rotate-right");
    expect(presses().at(-1)).toBe("rotate-right");
    expect(sent()).toContainEqual(
      expect.objectContaining({
        type: "displayGeometry",
        width: 1080,
        height: 1920,
        restore: true,
      }),
    );
    openPanel();
    expect(fixture.views["liveScreen.follow"].accessibilityState.checked).toBe(
      false,
    );

    fixture.size = { width: 844, height: 390 };
    act(() => root.render(<RemoteDesktopScreen />));
    expect(presses()).toEqual(["orientation-portrait", "rotate-right"]);

    press("liveScreen.follow");
    expect(presses().at(-1)).toBe("orientation-landscape");
  });

  it("follows the window's shape on iPhone Duo's cover screen, whose bar is at the side", async () => {
    fixture.size = { width: 466, height: 678 };
    const duo = (width: number, height: number): WindowGeometry => ({
      width,
      height,
      insets: { top: 0, left: 0, right: 60, bottom: 20 },
      regularWidth: false,
      regularHeight: true,
      barEdge: "right",
      regions: [],
      reservedRegionsSupported: true,
    });
    await open(
      <GeometryContext.Provider value={duo(466, 678)}>
        <RemoteDesktopScreen />
      </GeometryContext.Provider>,
    );
    const presses = () =>
      sent()
        .filter((m) => m.type === "events")
        .flatMap((m) => m.events)
        .map((e: any) => e.button);
    expect(presses()).toEqual(["orientation-portrait"]);
    fixture.size = { width: 678, height: 466 };
    act(() =>
      root.render(
        <GeometryContext.Provider value={duo(678, 466)}>
          <RemoteDesktopScreen />
        </GeometryContext.Provider>,
      ),
    );
    expect(presses()).toEqual([
      "orientation-portrait",
      "orientation-landscape",
    ]);
  });

  it("gives a foldable's postures their own row", async () => {
    await open(<RemoteDesktopScreen />, [
      ...screen.buttons,
      { id: "posture-closed", icon: "menu", label: "Closed" },
      { id: "posture-open", icon: "menu", label: "Half Open" },
      { id: "posture-flat", icon: "menu", label: "Flat" },
    ]);
    openPanel();
    expect(host.textContent).toContain("remoteDesktop.posture");
    expect(control("liveScreen.action.posture-flat")).toBeNull();
    act(() => control("liveScreen.posture-flat")!.click());
    expect(sent().at(-1)).toEqual({
      type: "events",
      events: [{ kind: "press", button: "posture-flat" }],
    });
  });

  it("shows the latency of a live screen in its status line", async () => {
    await open();
    openPanel();
    await viewerMessage({ type: "streaming" });
    expect(host.textContent).toContain("remoteDesktop.live");
    const tick = async (latencyMs: number) => {
      const view = fixture.webViewProps;
      await viewerMessage({ type: "network", transport: "direct", bytesPerSecond: 1000, latencyMs });
      return fixture.webViewProps !== view;
    };
    expect(await tick(40.4)).toBe(true);
    expect(host.textContent).toContain("remoteDesktop.live · 40 ms");
    expect(await tick(40.49)).toBe(false);
    expect(host.textContent).toContain("remoteDesktop.live · 40 ms");
    expect(await tick(90)).toBe(true);
    expect(host.textContent).toContain("remoteDesktop.live · 90 ms");
    expect(host.textContent).not.toContain("40 ms");
  });

  it("names a live screen's video latency as a network round trip for screen readers", async () => {
    await open();
    openPanel();
    const named = () =>
      [...host.querySelectorAll("[aria-label]")].filter((element) =>
        element.getAttribute("aria-label")!.includes("remoteDesktop.networkRoundTrip"),
      );
    await viewerMessage({ type: "streaming" });
    expect(named()).toHaveLength(0);
    for (const transport of ["video", "direct", "relay"]) {
      await viewerMessage({ type: "network", transport, latencyMs: 40 });
      expect(named()).toHaveLength(1);
      expect(named()[0].getAttribute("aria-label")).toBe(
        "remoteDesktop.live · remoteDesktop.networkRoundTrip",
      );
      expect(named()[0].textContent).toBe("remoteDesktop.live · 40 ms");
    }
    await viewerMessage({ type: "network", transport: "direct" });
    expect(named()).toHaveLength(0);
    await viewerMessage({ type: "network", transport: "direct", latencyMs: 40 });
    await viewerMessage({ type: "fallback" });
    expect(named()).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(named()).toHaveLength(0);
  });

  it("names screenshot latency as frame fetch time while a quality change falls back to screenshots", async () => {
    const original = fixture.invoke.getMockImplementation()!;
    fixture.invoke.mockImplementation(async (...args) => {
      const op = args[2][0].op;
      if (op === "frame")
        return new Promise((resolve) => setTimeout(() => resolve({ jpeg: "QUJD" }), 40));
      const result = await original(...args);
      return op === "capabilities" ? { ...result, videoSettings: true } : result;
    });
    await open();
    openPanel();
    const names = () =>
      [...host.querySelectorAll("[aria-label]")]
        .map((element) => element.getAttribute("aria-label")!)
        .filter((label) => label.startsWith("remoteDesktop.live ·"));
    await viewerMessage({ type: "streaming" });
    await viewerMessage({ type: "network", transport: "direct", latencyMs: 40 });
    expect(names()).toEqual(["remoteDesktop.live · remoteDesktop.networkRoundTrip"]);
    await act(async () => control("liveScreen.settings")!.click());
    await act(async () =>
      host
        .querySelector<HTMLButtonElement>('[aria-label="remoteDesktop.hd"]')!
        .click(),
    );
    expect(sent().findLast((m) => m.type === "videoSettings")).toBeTruthy();
    expect(names()).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    await act(async () => button("close").click());
    openPanel();
    expect(host.textContent).toContain("remoteDesktop.live · 40 ms");
    expect(names()).toEqual(["remoteDesktop.live · remoteDesktop.frameFetchTime"]);
    await viewerMessage({ type: "streaming" });
    await viewerMessage({ type: "network", transport: "relay", latencyMs: 40 });
    expect(names()).toEqual(["remoteDesktop.live · remoteDesktop.networkRoundTrip"]);
  });

  describe("the device shape in a heartbeat", () => {
    const commits: string[] = [];
    const page = (
      <Profiler
        id="remoteDesktopSession"
        onRender={(_id, phase) => {
          commits.push(phase);
        }}
      >
        <RemoteDesktopScreen />
      </Profiler>
    );
    const heartbeats = () =>
      requests().filter((r) => r.op === "heartbeat").length;
    const geometry = () =>
      sent()
        .filter((m) => m.type === "displayGeometry")
        .map((m) => `${m.width}x${m.height}`);
    const settle = async (ms: number) => {
      const since = commits.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
      return commits.slice(since);
    };
    const beat = async () => {
      const before = heartbeats();
      const rendered = await settle(3000);
      expect(heartbeats()).toBe(before + 1);
      return rendered;
    };

    it("does not render again while the heartbeat repeats the shape the watch delivered", async () => {
      await open(page);
      shape = { width: 390, height: 844 };
      expect((await settle(2000)).length).toBeGreaterThan(0);
      expect(geometry().at(-1)).toBe("390x844");
      const beforeTuck = heartbeats();
      const deviceButtonTucked = await settle(600);
      expect(deviceButtonTucked).toEqual(["update"]);
      expect(heartbeats()).toBe(beforeTuck);
      expect(await beat()).toEqual([]);
      expect(await beat()).toEqual([]);
    });

    it("renders when the heartbeat is the first to report a new shape", async () => {
      await open(page);
      const wrapped = fixture.invoke.getMockImplementation()!;
      fixture.invoke.mockImplementation(async (...args) =>
        args[2][0].op === "screenShape" ? {} : wrapped(...args),
      );
      shape = { width: 390, height: 844 };
      expect((await beat()).length).toBeGreaterThan(0);
      expect(geometry().at(-1)).toBe("390x844");
      expect(await beat()).toEqual([]);
      expect(await beat()).toEqual([]);
      shape = { width: 844, height: 390 };
      expect((await beat()).length).toBeGreaterThan(0);
      expect(geometry().at(-1)).toBe("844x390");
    });
  });

  it("lays the picture out at the shape the device reports", async () => {
    await open();
    const geometry = () =>
      sent()
        .filter((m) => m.type === "displayGeometry")
        .map((m) => `${m.width}x${m.height}`);
    if (!control("liveScreen.panel")) openPanel();
    act(() => control("liveScreen.rotate-right")!.click());
    expect(geometry().at(-1)).toBe("1920x1080");
    shape = { width: 1080, height: 1920 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(geometry().at(-1)).toBe("1080x1920");
  });

  it("closes the open panel with Android Back and only leaves on the next one", async () => {
    fixture.platform = "android";
    await open();
    expect(fixture.backPress).toBeNull();

    openPanel();
    systemBack();
    expect(stops()).toEqual([]);
    expect(goBackGuarded).not.toHaveBeenCalled();
    expect(control("liveScreen.panelBackdrop")).toBeNull();
    expect(control("liveScreen.controls")).not.toBeNull();
    expect(fixture.backPress).toBeNull();

    systemBack();
    expect(stops()).toEqual([{ op: "stop", lease: "lease" }]);
    expect(control("liveScreen.controls")).toBeNull();
  });

  it("ends zoom editing with Android Back and only leaves on the next one", async () => {
    fixture.platform = "android";
    await open();
    expect(fixture.backPress).toBeNull();
    choose("pictureZoom");
    systemBack();
    expect(stops()).toEqual([]);
    expect(goBackGuarded).not.toHaveBeenCalled();
    expect(control("liveScreen.zoomDone")).toBeNull();
    expect(control("liveScreen.controls")).not.toBeNull();
    expect(sent().slice(-2)).toEqual([
      { type: "deviceTouch", enabled: true, maxTouches: 2 },
      { type: "mode", mode: "touch" },
    ]);
    expect(fixture.backPress).toBeNull();

    systemBack();
    expect(stops()).toEqual([{ op: "stop", lease: "lease" }]);
  });

  it("leaves Android Back to the settings sheet it hides behind", async () => {
    fixture.platform = "android";
    await open();
    openPanel();
    act(() => control("liveScreen.settings")!.click());
    expect(control("liveScreen.background")).not.toBeNull();
    expect(control("liveScreen.panelBackdrop")).toBeNull();
    expect(fixture.backPress).toBeNull();
  });

  it("drops Android Back while the route is covered and takes it back on return", async () => {
    fixture.platform = "android";
    await open();
    openPanel();
    expect(fixture.backPress).not.toBeNull();

    fixture.focused = false;
    act(() => root.render(<RemoteDesktopScreen />));
    expect(control("liveScreen.panelBackdrop")).not.toBeNull();
    expect(fixture.backPress).toBeNull();

    fixture.focused = true;
    await act(async () => root.render(<RemoteDesktopScreen />));
    expect(fixture.backPress).not.toBeNull();
    const before = stops().length;
    systemBack();
    expect(stops()).toHaveLength(before);
    expect(control("liveScreen.panelBackdrop")).toBeNull();
  });

  it("drops its Android Back listener when it unmounts with the panel open", async () => {
    fixture.platform = "android";
    await open();
    openPanel();
    expect(fixture.backPress).not.toBeNull();
    act(() => root.unmount());
    mounted = false;
    expect(fixture.backPress).toBeNull();
  });
});
