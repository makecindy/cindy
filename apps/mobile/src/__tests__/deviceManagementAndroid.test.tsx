// @vitest-environment jsdom
import { act, createElement, forwardRef, useImperativeHandle, useRef, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MACHINE_STATUS_CHANNEL, PEER_APP_UPDATE_CHANNEL, type DeviceView } from "@cindy/device-link";
import { machineStatusStore } from "@/device-link/machineStatusStore";
import { peerAppUpdateStore } from "@/device-link/peerAppUpdateStore";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lightColors, resolveThemeColors, type ThemeMode } from "@/theme/tokens";

type Captured = Record<string, unknown>;
const captured = vi.hoisted(() => ({
  platform: 'android',
  loadError: null as string | null,
  refresh: vi.fn(),
  invoke: vi.fn(),
  friendly: false,
  mode: "light" as ThemeMode,
  header: null as Captured | null,
  icons: [] as { name: string; props: Captured }[],
  layouts: [] as ((event: { nativeEvent: { layout: { width: number } } }) => void)[],
  listItems: [] as Captured[],
  pressables: [] as Captured[],
  swipeActionGroups: [] as Captured[],
  swipeables: [] as { close: ReturnType<typeof vi.fn>; props: Captured }[],
  swipeTranslation: 0,
  texts: [] as { children: unknown; style: Captured }[],
  official: undefined as Record<string, unknown> | undefined,
  readDeviceSettings: vi.fn(),
  readConnections: vi.fn(() => new Map()),
  appStateListeners: new Set<(state: string) => void>(),
  appState: 'active',
  devices: [{ deviceId: 'target', name: 'Test computer', online: true, platform: 'linux', remoteControlEnabled: true }] as DeviceView[],
  revoked: new Set<string>(),
  push: vi.fn(),
}));

function flatten(style: unknown): Captured {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return style && typeof style === "object" ? (style as Captured) : {};
}

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Image: () => null,
  AppState: {
    get currentState() { return captured.appState; },
    addEventListener: (_event: string, change: (state: string) => void) => {
      captured.appStateListeners.add(change);
      return { remove: () => captured.appStateListeners.delete(change) };
    },
  },
  Modal: ({ visible, children }: { visible?: boolean; children?: ReactNode }) => (visible ? createElement("div", null, children) : null),
  Platform: { Version: "27.3", get OS() { return captured.platform; } },
  Pressable: (props: Captured & { children?: ReactNode }) => {
    captured.pressables.push(props);
    return createElement("div", null, props.children);
  },
  RefreshControl: () => null,
  ScrollView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 0.5 },
  View: ({ children, onLayout, style, testID }: {
    children?: ReactNode;
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
    style?: unknown;
    testID?: string;
  }) => {
    if (onLayout) captured.layouts.push(onLayout);
    if (testID) captured.listItems.push({ testID, children, style: flatten(style) });
    const backgroundColor = flatten(style).backgroundColor as string | undefined;
    return createElement("div", { "data-testid": testID, style: { backgroundColor } }, children);
  },
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children, style }: { children?: ReactNode; style?: unknown }) => {
    captured.texts.push({ children: Array.isArray(children) ? children.join("") : children, style: flatten(style) });
    return createElement("span", null, children);
  },
}));
vi.mock("lucide-react-native", () => {
  const icon = (name: string) => (props: Captured) => {
    captured.icons.push({ name, props });
    return null;
  };
  return {
    ArrowUpRight: icon("ArrowUpRight"),
    CircleDashed: icon("CircleDashed"),
    Link2: icon("Link2"),
    Unplug: icon("Unplug"),
    Waypoints: icon("Waypoints"),
    AlertTriangle: icon("AlertTriangle"),
    ArrowUpCircle: icon("ArrowUpCircle"),
    Battery: icon("Battery"),
    Bot: icon("Bot"),
    Briefcase: icon("Briefcase"),
    Building2: icon("Building2"),
    CheckCircle2: icon("CheckCircle2"),
    ChevronDown: icon("ChevronDown"),
    ChevronRight: icon("ChevronRight"),
    ChevronUp: icon("ChevronUp"),
    Cloud: icon("Cloud"),
    Cpu: icon("Cpu"),
    Download: icon("Download"),
    Gamepad2: icon("Gamepad2"),
    Globe: icon("Globe"),
    HardDrive: icon("HardDrive"),
    Home: icon("Home"),
    Laptop: icon("Laptop"),
    Layers: icon("Layers"),
    Lock: icon("Lock"),
    MemoryStick: icon("MemoryStick"),
    Monitor: icon("Monitor"),
    Moon: icon("Moon"),
    Palette: icon("Palette"),
    Pencil: icon("Pencil"),
    Plug: icon("Plug"),
    Power: icon("Power"),
    Puzzle: icon("Puzzle"),
    RefreshCw: icon("RefreshCw"),
    RotateCw: icon("RotateCw"),
    Share2: icon("Share2"),
    Rocket: icon("Rocket"),
    Server: icon("Server"),
    Shield: icon("Shield"),
    Smartphone: icon("Smartphone"),
    Sparkles: icon("Sparkles"),
    Tablet: icon("Tablet"),
    Terminal: icon("Terminal"),
    Trash2: icon("Trash2"),
    Wrench: icon("Wrench"),
    X: icon("X"),
  };
});
vi.mock("react-native-svg", () => ({
  default: ({ children }: { children?: ReactNode }) => createElement("svg", null, children),
  G: ({ children }: { children?: ReactNode }) => createElement("g", null, children),
  Path: ({ fill }: { fill: string }) => createElement("path", { fill }),
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  },
  cubicBezier: (...points: number[]) => ({ points }),
  Easing: { bezier: () => (t: number) => t },
  withTiming: (toValue: number) => toValue,
}));
vi.mock("@/platform/haptics", () => ({ playHaptic: vi.fn() }));
vi.mock("@/hooks/useReduceMotion", () => ({
  getCachedReduceMotionEnabled: () => true,
  useReduceMotionEnabled: () => true,
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));
vi.mock("expo-image-picker", () => ({
  requestMediaLibraryPermissionsAsync: vi.fn(async () => ({ granted: true })),
  launchImageLibraryAsync: vi.fn(async () => ({ canceled: true })),
}));
vi.mock("expo-image-manipulator", () => ({
  SaveFormat: { PNG: "png" },
  manipulateAsync: vi.fn(async () => ({ base64: null })),
}));
vi.mock("expo-blur", () => ({
  BlurView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@/session/FormSheet", () => ({
  FormSheet: ({ visible, children }: { visible?: boolean; children?: ReactNode }) => (visible ? createElement("div", null, children) : null),
}));
vi.mock("@/platform/gestureHandler", () => ({
  ClassicSwipeable: forwardRef((props: Captured & {
    children?: ReactNode;
    renderLeftActions?: (progress: unknown, translation: { __getValue(): number }) => ReactNode;
    renderRightActions?: (progress: unknown, translation: { __getValue(): number }) => ReactNode;
  }, ref) => {
    const closeRef = useRef(vi.fn());
    useImperativeHandle(ref, () => ({ close: closeRef.current }), []);
    captured.swipeables.push({ close: closeRef.current, props });
    const translation = { __getValue: () => captured.swipeTranslation };
    return createElement(
      "div",
      null,
      props.renderLeftActions?.({}, translation),
      props.children,
      props.renderRightActions?.({}, translation),
    );
  }),
}));
vi.mock("@expo/ui", () => ({
  ListItem: (props: Captured) => {
    captured.listItems.push(props);
    return createElement("div", null, props.children as ReactNode);
  },
  Host: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  List: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));
vi.mock("@expo/ui/swift-ui", () => {
  const container = ({ children, modifiers }: { children?: ReactNode; modifiers?: { insets?: Captured }[] }) =>
    createElement("div", { "data-inset": modifiers?.find(m => m.insets)?.insets?.leading }, children);
  const SwipeActions = Object.assign(container, {
    Actions: (props: Captured & { children?: ReactNode }) => {
      captured.swipeActionGroups.push(props);
      return createElement("div", null, props.children);
    },
  });
  const Button = (props: Captured & { children?: ReactNode }) => {
    if (props.testID) captured.listItems.push(props);
    return createElement("div", null, props.label as ReactNode, props.children);
  };
  const Circle = ({ modifiers }: { modifiers: { color?: string }[] }) => createElement("span", {
    "data-swiftui-circle": "",
    style: { color: modifiers.find(modifier => modifier.color)?.color },
  });
  return { Button, Capsule: () => null, Circle, Host: container, HStack: container, Image: () => null,
    LabeledContent: container, List: container,
    ProgressView: () => null,
    RNHostView: ({ children }: { children?: ReactNode }) => createElement("div", { "data-rn-host": "" }, children),
    Section: ({ header, footer, children, modifiers }: {
      header?: ReactNode; footer?: ReactNode; children?: ReactNode; modifiers?: { margin?: number }[];
    }) => createElement("section", { "data-margin": modifiers?.find(m => m.margin != null)?.margin }, header, children, footer),
    Spacer: () => null, SwipeActions,
    Text: ({ children }: { children?: ReactNode }) => createElement("span", { "data-swiftui-text": "" }, children),
    VStack: container, ZStack: container };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const modifier = () => ({});
  return { accessibilityLabel: (label: string) => ({ label }), background: modifier, buttonBorderShape: modifier, buttonStyle: modifier,
    contentShape: modifier, controlSize: modifier, disabled: modifier, fixedSize: modifier, font: modifier,
    foregroundStyle: (color: string) => ({ color }), frame: modifier, labelStyle: modifier, lineLimit: modifier,
    listRowInsets: (insets: Captured) => ({ insets }), listRowBackground: modifier, listSectionSpacing: modifier,
    listSectionMargins: ({ length }: { length: number }) => ({ margin: length }),
    listStyle: modifier, monospacedDigit: modifier, offset: modifier, padding: modifier, refreshable: modifier,
    scrollContentBackground: modifier, shapes: { capsule: modifier, circle: modifier, rectangle: modifier, roundedRectangle: modifier },
    textSelection: modifier, tint: modifier, truncationMode: modifier };
});
vi.mock("react-i18next", async (importOriginal) => ({
  ...await importOriginal<typeof import("react-i18next")>(),
  useTranslation: () => ({
    t: (key: string, options?: { name?: string; value?: number }) => options?.name ? `${key}: ${options.name}` : options?.value != null ? `${options.value} ms` : key,
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    useTheme: () => ({
      colors: tokens.resolveThemeColors(captured.mode, captured.friendly),
      colorBlindFriendly: captured.friendly,
      mode: captured.mode,
    }),
    useThemedStyles: <T,>(make: (colors: typeof tokens.lightColors) => T) => make(tokens.resolveThemeColors(captured.mode, captured.friendly)),
  };
});
vi.mock("@/components/MobilePrimitives", () => ({
  StatusDot: () => null,
  MainWindowActionButton: ({ action }: { action: Captured }) =>
    createElement("button", { "data-testid": action.testID, onClick: action.onPress }, action.label as ReactNode),
  MainWindowActionGroup: () => null,
  MainWindowOptionButton: ({ testID, label, onPress, disabled }: { testID: string; label: string; onPress(): void; disabled: boolean }) =>
    createElement("button", { "data-testid": testID, onClick: onPress, disabled }, label),
}));
vi.mock("@/platform/ModalContentArea", () => ({
  ModalContentArea: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({
    status: "online",
    connectionEpoch: 1,
    invoke: captured.invoke,
    getDeviceConnections: captured.readConnections,
  }),
}));
vi.mock("@/components/ErrorNotice", () => ({
  ErrorNotice: ({ message, children }: { message: string; children?: ReactNode }) =>
    createElement("div", { role: "alert" }, message, children),
}));
vi.mock("@/device-link/DeviceInformationNativeList", () => import("@/device-link/DeviceInformationNativeList.ios"));
vi.mock("@/auth/AuthContext", () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock("expo-router", () => {
  const ToolbarButton = ({ children }: { children?: ReactNode }) => createElement("button", null, children);
  const Toolbar = Object.assign(({ children }: { children?: ReactNode }) => createElement("div", null, children), {
    Button: ToolbarButton,
  });
  return {
    Stack: { Toolbar },
    useIsFocused: () => true, useLocalSearchParams: () => ({ deviceId: 'target' }), useRouter: () => ({}),
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@/device-link/DeviceManagementDialogs", () => ({ DeviceManagementDialogs: () => null }));
vi.mock("@/session/SessionImportSheet", () => ({ SessionImportSheet: () => null }));
vi.mock("@/device-link/useDeviceManagement", () => ({
  useDeviceManagement: () => ({
    devices: captured.devices,
    error: captured.loadError,
    transientError: Boolean(captured.loadError),
    refresh: captured.refresh,
  }),
}));
vi.mock("@/device-link/revokedDevicesStore", () => ({ useRevokedDevices: () => captured.revoked }));
vi.mock("@/device-link/agentNetRuntime", () => ({
  isMobileAgentNetActive: () => false,
  isMobileAgentNetDirectoryPending: () => false,
  mobileAgentNetShouldUseLegacyPeer: () => false,
  subscribeMobileAgentNetDirectory: () => () => {},
  subscribeMobileAgentNetReachability: () => () => {},
}));
vi.mock("@/session/useRemoteCompanionQuery", () => ({
  useRemoteCompanionQuery: (...args: unknown[]) => {
    captured.readDeviceSettings(...args);
    return { online: true, error: false, value: { result: { value: { officialTelegram: captured.official } } } };
  },
}));
vi.mock("@/utils/useGuardedPush", () => ({ useGuardedPush: () => captured.push }));
vi.mock("@/utils/backGuard", () => ({ goBackGuarded: vi.fn() }));
vi.mock("@/platform/chrome", () => ({
  SimpleStackHeader: (props: Captured) => {
    captured.header = props;
    return null;
  },
  simpleScreenSafeAreaEdges: () => [],
}));
vi.mock("@/session/SettingsGroupRows", () => ({
  ActionInfoRow: (props: Captured) => {
    captured.pressables.push(props);
    return createElement("div", null, props.label as ReactNode);
  },
  SettingsGroup: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  useSettingsRowStyles: () => ({}),
}));

import { DeviceInformationFields } from "@/device-link/DeviceInformationFields";
import { DeviceInformationNativeList as IOSDeviceInformationNativeList } from "@/device-link/DeviceInformationNativeList.ios";
import { DevicePowerActionsCard, DeviceRemoteControlBanner } from "@/device-link/DeviceControlPowerSection";
import { DeviceManagementList } from "@/device-link/DeviceManagementList";
import { DeviceManagementList as IOSDeviceManagementList } from "@/device-link/DeviceManagementList.ios";
import { readDeviceConnections } from "@/device-link/deviceManagementConnection";
import { fullSwipeDistance } from "@/session/useTaskRowSwipeWidth";
import i18n from "@/i18n";
import DeviceManagementScreen from "../../app/devices/manage";
import DeviceInformationScreen from "../../app/devices/manage/[deviceId]";

function device(id: string, online: boolean): DeviceView {
  return { deviceId: id, name: `Mac ${id}`, online, lastSeenAt: null } as DeviceView;
}

function updatable(id: string): DeviceView {
  return { ...device(id, true), app: 'cindy', appVersion: '2.3.1', remoteControlEnabled: true, isSelf: false } as DeviceView;
}

function row(target: DeviceView, statusLabel: string, statusDetail: string) {
  return { device: target, statusDetail, statusLabel, canOpen: target.online, state: target.online ? "ready" as const : "offline" as const };
}

describe("Android device management follows iOS interactions", () => {
  beforeEach(() => {
    captured.friendly = false;
    captured.mode = "light";
    captured.header = null;
    captured.icons = [];
    captured.layouts = [];
    captured.listItems = [];
    captured.pressables = [];
    captured.swipeActionGroups = [];
    captured.swipeables = [];
    captured.swipeTranslation = 0;
    captured.texts = [];
  });

  it('refreshes last seen on foreground with the same roster and keeps RTT sampling stable across renders', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const previousDevices = captured.devices;
    const container = document.createElement('div');
    const root = createRoot(container);
    const now = new Date('2026-12-02T03:00:00Z');
    vi.setSystemTime(now);
    captured.devices = [
      { ...device('offline', false), lastSeenAt: now.toISOString() },
      { ...device('online', true), remoteControlEnabled: false },
    ];
    const changeAppState = (state: string) => {
      captured.appState = state;
      for (const change of captured.appStateListeners) change(state);
    };

    try {
      await act(async () => root.render(createElement(DeviceManagementScreen)));
      expect(container.textContent).toContain(i18n.t('devices.presentation.deviceList.lastSeen.justNow'));
      captured.readConnections.mockClear();
      await act(async () => root.render(createElement(DeviceManagementScreen)));
      expect(captured.readConnections).not.toHaveBeenCalled();

      await act(async () => changeAppState('background'));
      vi.setSystemTime(now.getTime() + 120_000);
      await act(async () => changeAppState('active'));
      expect(container.textContent).toContain(i18n.t('devices.presentation.deviceList.lastSeen.minutesAgo', { count: 2 }));
      expect(captured.readConnections).toHaveBeenCalledExactlyOnceWith(['online']);
    } finally {
      await act(async () => root.unmount());
      captured.devices = previousDevices;
      captured.appState = 'active';
      captured.readConnections.mockClear();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("uses icon-only swipe actions that keep screen-reader labels", () => {
    const onRename = vi.fn();
    const onDelete = vi.fn();
    const target = device("a", true);
    renderToStaticMarkup(
      createElement(DeviceManagementList, {
        busy: false,
        onDelete,
        onOpen: vi.fn(),
        onRename,
        onRefresh: vi.fn(async () => undefined),
        rows: [row(target, "Online", "just now")],
      }),
    );
    const rename = captured.pressables.find((p) => p.testID === "deviceManagement.rename.a");
    const remove = captured.pressables.find((p) => p.testID === "deviceManagement.delete.a");
    expect(rename).toMatchObject({ accessibilityLabel: "devices.list.menu.renameDevice", accessibilityRole: "button" });
    expect(remove).toMatchObject({ accessibilityLabel: "devices.common.delete", accessibilityRole: "button" });
    const pencil = captured.icons.find((icon) => icon.name === "Pencil");
    const trash = captured.icons.find((icon) => icon.name === "Trash2");
    expect(pencil?.props.color).toBe(lightColors.textPrimary);
    expect(trash?.props.color).toBe(lightColors.destructive);
    const labels = captured.texts.map((text) => text.children);
    expect(labels).not.toContain("devices.common.delete");
    expect(labels).not.toContain("devices.list.menu.renameDevice");
    (rename?.onPress as () => void)();
    (remove?.onPress as () => void)();
    expect(onRename).toHaveBeenCalledWith(target);
    expect(onDelete).toHaveBeenCalledWith(target);
  });

  it("enables iOS full-swipe on rename and delete while keeping tap actions and disabling full-swipe when busy", () => {
    const onRename = vi.fn();
    const onDelete = vi.fn();
    const target = device("a", true);
    renderToStaticMarkup(
      createElement(IOSDeviceManagementList, {
        busy: false,
        onDelete,
        onOpen: vi.fn(),
        onRename,
        onRefresh: vi.fn(async () => undefined),
        rows: [row(target, "Online", "just now")],
      }),
    );
    expect(captured.swipeActionGroups).toEqual([
      expect.objectContaining({ edge: "leading", allowsFullSwipe: true }),
      expect.objectContaining({ edge: "trailing", allowsFullSwipe: true }),
    ]);
    const rename = captured.listItems.find((item) => item.testID === "deviceManagement.rename.a");
    const remove = captured.listItems.find((item) => item.testID === "deviceManagement.delete.a");
    (rename?.onPress as () => void)();
    (remove?.onPress as () => void)();
    expect(onRename).toHaveBeenCalledExactlyOnceWith(target);
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(target);

    captured.swipeActionGroups = [];
    renderToStaticMarkup(
      createElement(IOSDeviceManagementList, {
        busy: true,
        onDelete,
        onOpen: vi.fn(),
        onRename,
        onRefresh: vi.fn(async () => undefined),
        rows: [row(target, "Online", "just now")],
      }),
    );
    expect(captured.swipeActionGroups).toEqual([
      expect.objectContaining({ edge: "leading", allowsFullSwipe: false }),
      expect.objectContaining({ edge: "trailing", allowsFullSwipe: false }),
    ]);
  });

  it("triggers Android full-swipe rename/delete past threshold while preserving short-swipe tap and busy guard", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    const onRename = vi.fn();
    const onDelete = vi.fn();
    const target = device("a", true);
    const renderList = (busy: boolean) =>
      createElement(DeviceManagementList, {
        busy,
        onDelete,
        onOpen: vi.fn(),
        onRename,
        onRefresh: vi.fn(async () => undefined),
        rows: [row(target, "Online", "just now")],
      });

    try {
      await act(async () => root.render(renderList(false)));
      let swipeable = captured.swipeables.at(-1)!;
      expect(swipeable.props).toMatchObject({ overshootLeft: true, overshootRight: true });

      captured.swipeTranslation = 240;
      act(() => (swipeable.props.onSwipeableWillOpen as (dir: "left" | "right") => void)("left"));
      expect(onRename).not.toHaveBeenCalled();

      const threshold = fullSwipeDistance(360);
      const onRowLayout = captured.layouts.at(-1)!;
      await act(async () => onRowLayout({ nativeEvent: { layout: { width: 360 } } }));
      swipeable = captured.swipeables.at(-1)!;

      captured.swipeTranslation = threshold - 1;
      act(() => (swipeable.props.onSwipeableWillOpen as (dir: "left" | "right") => void)("left"));
      expect(onRename).not.toHaveBeenCalled();
      expect(swipeable.close).not.toHaveBeenCalled();
      const renameButton = captured.pressables.filter((p) => p.testID === "deviceManagement.rename.a").at(-1);
      (renameButton?.onPress as () => void)();
      expect(swipeable.close).toHaveBeenCalledTimes(1);
      expect(onRename).toHaveBeenCalledExactlyOnceWith(target);

      onRename.mockClear();
      swipeable.close.mockClear();
      captured.swipeTranslation = threshold;
      act(() => (swipeable.props.onSwipeableWillOpen as (dir: "left" | "right") => void)("left"));
      expect(swipeable.close).toHaveBeenCalledTimes(1);
      expect(onRename).toHaveBeenCalledExactlyOnceWith(target);

      captured.swipeTranslation = -(threshold - 1);
      act(() => (swipeable.props.onSwipeableWillOpen as (dir: "left" | "right") => void)("right"));
      expect(onDelete).not.toHaveBeenCalled();
      const deleteButton = captured.pressables.filter((p) => p.testID === "deviceManagement.delete.a").at(-1);
      (deleteButton?.onPress as () => void)();
      expect(onDelete).toHaveBeenCalledExactlyOnceWith(target);

      onDelete.mockClear();
      swipeable.close.mockClear();
      captured.swipeTranslation = -threshold;
      act(() => (swipeable.props.onSwipeableWillOpen as (dir: "left" | "right") => void)("right"));
      expect(swipeable.close).toHaveBeenCalledTimes(1);
      expect(onDelete).toHaveBeenCalledExactlyOnceWith(target);

      onRename.mockClear();
      onDelete.mockClear();
      await act(async () => root.render(renderList(true)));
      swipeable = captured.swipeables.at(-1)!;
      expect(swipeable.props).toMatchObject({ overshootLeft: false, overshootRight: false });
      captured.swipeTranslation = 240;
      act(() => (swipeable.props.onSwipeableWillOpen as (dir: "left" | "right") => void)("left"));
      captured.swipeTranslation = -240;
      act(() => (swipeable.props.onSwipeableWillOpen as (dir: "left" | "right") => void)("right"));
      expect(onRename).not.toHaveBeenCalled();
      expect(onDelete).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("keeps status · detail for online rows and only the time inside the offline group", () => {
    renderToStaticMarkup(
      createElement(DeviceManagementList, {
        busy: false,
        onDelete: vi.fn(),
        onOpen: vi.fn(),
        onRename: vi.fn(),
        onRefresh: vi.fn(async () => undefined),
        rows: [
          row(device("on", true), "Online", "just now"),
          row(device("off", false), "Offline", "2h ago"),
        ],
      }),
    );
    const contents = captured.texts.map((text) => text.children);
    expect(contents).toContain("devices.management.platform.unknown · Online · just now");
    expect(contents).toContain("devices.management.platform.unknown · 2h ago");
    expect(contents).not.toContain("Offline · 2h ago");
    const offlineName = captured.texts.find((text) => text.children === "Mac off");
    const onlineName = captured.texts.find((text) => text.children === "Mac on");
    expect(offlineName?.style.color).toBe(lightColors.textPrimary);
    expect(onlineName?.style.color).toBe(lightColors.textPrimary);
  });

  it.each([DeviceManagementList, IOSDeviceManagementList])('shows the observed carrier, grade and missing RTT on each platform', List => {
    const cloud = 'cloud-device-0102030405060708090a0b0c';
    const computers = [
      { ...device('mac', true), platform: 'darwin' }, { ...device('linux', true), platform: 'linux' },
      { ...device('win', true), platform: 'win32' }, { ...device(cloud, true), platform: 'linux' },
      device('pending', true), device('off', false),
    ];
    const link = (deviceId: string, open: boolean) => ({
      deviceId, open, path: 'relay' as const, rttMs: null, sentAgoMs: null, receivedAgoMs: null,
    });
    const routes = readDeviceConnections(computers.map(d => d.deviceId), [link('win', true), link('pending', false)],
      id => !['win', 'pending'].includes(id), id => ({
        path: id === 'linux' || id === cloud ? 'relay' : 'direct',
        rttMs: id === 'linux' ? 100 : id === cloud ? 221 : 40,
        directTransport: 'udp', peerRelayVia: 'webrtc',
      }));
    const html = renderToStaticMarkup(createElement(List, {
      busy: false, connections: routes, rows: computers.map(d => row(d, d.online ? 'Online' : 'Offline', 'now')),
      onOpen: vi.fn(), onRename: vi.fn(), onDelete: vi.fn(), onRefresh: vi.fn(async () => undefined),
    }));
    const buttons = List === DeviceManagementList ? captured.pressables : captured.listItems;
    const label = (id: string) => {
      const button = buttons.find(p => p.testID === 'deviceManagement.open.' + id);
      return button?.accessibilityLabel ?? (button?.modifiers as { label?: string }[]).find(m => m.label)?.label;
    };
    expect(label('mac')).toContain('connection.direct, devices.management.transport.udp, 40 ms, devices.management.signal.excellent');
    expect(label('linux')).toContain('connection.relay, devices.management.transport.turn, 100 ms, devices.management.signal.good');
    expect(label('win')).toContain('connection.deviceLink, devices.management.transport.websocket, devices.management.signal.unavailable');
    expect(label(cloud)).toContain('devices.management.platform.cloud');
    expect(label(cloud)).toContain('connection.relay, devices.management.transport.turn, 221 ms, devices.management.signal.slow');
    expect(label('pending')).toContain('connection.pending, devices.management.signal.unavailable');
    expect(label('off')).toContain('connection.offline, devices.management.signal.unavailable');
    if (List === DeviceManagementList) {
      const contents = captured.texts.map((text) => text.children);
      expect(contents).toContain('Mac mac');
      expect(contents).toContain('devices.management.platform.macos · Online · now');
      expect(contents).not.toContain('devices.management.connection.relay');
      expect(contents).not.toContain('devices.management.transport.turn');
      expect(contents).not.toContain('221 ms');
      expect(contents).not.toContain('devices.management.signal.slow');
      expect(contents).not.toContain('devices.management.signal.rttUnavailable');
    } else {
      const page = new DOMParser().parseFromString(html, 'text/html');
      const nativeText = Array.from(page.querySelectorAll('[data-swiftui-text]'), element => element.textContent);
      expect(nativeText).toContain('Mac mac');
      expect(nativeText).toContain('devices.management.platform.macos · Online · now');
      expect(nativeText).not.toContain('devices.management.connection.relay');
      expect(nativeText).not.toContain('devices.management.transport.turn');
      expect(nativeText).not.toContain('221 ms');
      expect(nativeText).not.toContain('devices.management.signal.slow');
      expect(Array.from(page.querySelectorAll('[data-rn-host]'), host => host.textContent)).not.toContainEqual(expect.stringMatching(/Online|221 ms/));
    }
  });

  it.each([
    ['light', false], ['light', true], ['dark', false], ['dark', true],
  ] as const)('renders unavailable devices in the %s palette (friendly %s)', (mode, friendly) => {
    captured.mode = mode;
    captured.friendly = friendly;
    const colors = resolveThemeColors(mode, friendly);
    const offline = { ...device('disconnected', false), platform: 'linux' };
    for (const List of [DeviceManagementList, IOSDeviceManagementList]) {
      const html = renderToStaticMarkup(createElement(List, {
        busy: false, onDelete: vi.fn(), onOpen: vi.fn(), onRename: vi.fn(), onRefresh: vi.fn(async () => undefined),
        rows: [
          { ...row(device('revoked', true), 'Revoked', ''), canOpen: false, state: 'access_revoked' },
          row(offline, 'Offline', '2h ago'),
        ],
      }));
      const dotColorProperty = List === DeviceManagementList ? 'background-color' : 'color';
      expect(html).toContain(`style="${dotColorProperty}:${colors.statusUnavailable}"`);
      expect(html).toContain(`<path fill="${friendly ? colors.statusUnavailable : colors.textTertiary}"`);
    }
  });

  it("puts field labels on the left and values on the right", () => {
    renderToStaticMarkup(
      createElement(DeviceInformationFields, {
        fields: [
          ["name", "My Mac"],
          ["status", "Online"],
        ],
      }),
    );
    expect(captured.listItems).toHaveLength(2);
    const [name] = captured.listItems;
    expect(name.children).toBe("devices.management.fields.name");
    expect(name.supportingText).toBeUndefined();
    const trailing = name.trailing as { props: { children: string; textStyle: Captured } };
    expect(trailing.props.children).toBe("My Mac");
    expect(trailing.props.textStyle).toMatchObject({
      color: lightColors.textSecondary,
      textAlign: "right",
    });
  });

  it('shows official Telegram status when the target declares it', () => {
    captured.official = undefined;
    expect(renderToStaticMarkup(createElement(DeviceInformationScreen))).not.toContain('channelPlatforms.telegram');
    captured.official = { status: 'connected', bindingState: 'confirmed', available: true,
      managementLabel: 'Cindy 官方 · 跟随本机启停' };
    const html = renderToStaticMarkup(createElement(DeviceInformationScreen));
    expect(html).toContain('channelPlatforms.telegram');
    expect(html).toContain('Cindy 官方 · 跟随本机启停 · devices.management.currentlyOnline');
    expect(captured.readDeviceSettings).toHaveBeenLastCalledWith(
      'target', 'maker:remote-resources:invoke', [expect.objectContaining({ input: { v: 1, op: 'caps' } })],
      { enabled: true },
    );
    const row = captured.listItems.find(item => item.testID === 'deviceInformation.field.officialTelegram');
    expect(row).toBeDefined();
  });

  it('aligns embedded iOS cards with native sections while leaving room inside the rounded mask', () => {
    const html = renderToStaticMarkup(createElement(IOSDeviceInformationNativeList, {
      glyph: createElement("i"), liveStatus: createElement("output"),
      title: "Mac", subtitle: "macOS", statusText: "Online", power: null,
      update: null, onImportSessions: null, onOpenProviderShares: null,
      appVersion: { value: "1", eligible: false, entry: undefined, onRequestUpdate: vi.fn() },
      busy: false, fields: [], onRename: vi.fn(), onDelete: vi.fn(), onRefresh: vi.fn(),
    }));
    const host = new DOMParser().parseFromString(html, 'text/html');
    const cards = host.querySelectorAll<HTMLElement>('[data-rn-host]');
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      const margin = Number(card.closest('section')?.dataset.margin);
      const inset = Number(card.closest<HTMLElement>('[data-inset]')?.dataset.inset);
      expect(margin).toBeGreaterThan(0);
      expect(inset).toBeGreaterThan(0);
      expect(margin + inset).toBe(16);
    }
    expect(host.querySelector('section:last-child')?.getAttribute('data-margin')).toBe('16');
  });

  it.each(['ios', 'android'])('offers one retry for failed details, status and update reads on %s', async platform => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const devices = captured.devices;
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      machineStatusStore.resetForTests();
      peerAppUpdateStore.resetForTests();
      captured.platform = platform;
      captured.mode = platform === 'ios' ? 'light' : 'dark';
      captured.loadError = 'apiErrors.requestTimeout';
      captured.devices = [];
      captured.refresh.mockClear();
      await act(async () => root.render(createElement(DeviceInformationScreen)));
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('apiErrors.requestTimeout');
      const retry = host.querySelector<HTMLButtonElement>('[data-testid="deviceInformation.retry"]');
      retry!.click();
      expect(captured.refresh).toHaveBeenCalledTimes(1);

      captured.devices = [{ ...updatable('target'), platform: 'darwin' }];
      captured.invoke.mockRejectedValue(new Error('REQUEST_TIMEOUT'));
      await act(async () => root.render(createElement(DeviceInformationScreen)));
      expect(host.querySelector('[role="alert"]')).toBeNull();
      expect(host.textContent).toContain('devices.management.savedDetails');
      expect(host.textContent).toContain('devices.management.liveStatus.unavailable');
      expect(host.textContent).not.toContain('devices.management.liveStatus.refreshShort');
      expect(host.textContent?.match(/devices\.management\.retry/g)).toHaveLength(1);

      captured.invoke.mockClear();
      captured.refresh.mockClear();
      let finish!: (value: unknown) => void;
      const reading = new Promise(resolve => { finish = resolve; });
      captured.invoke.mockImplementation((_id, channel) => channel === MACHINE_STATUS_CHANNEL ? reading : Promise.resolve({}));
      const inline = host.querySelector<HTMLButtonElement>('[data-testid="deviceInformation.liveStatus.retry"]');
      await act(async () => inline!.click());
      expect(inline!.disabled).toBe(true);
      expect(host.textContent).toContain('devices.management.liveStatus.loading');
      expect(captured.refresh).toHaveBeenCalledTimes(1);
      expect(captured.invoke.mock.calls.map(([, channel]) => channel).sort()).toEqual([MACHINE_STATUS_CHANNEL, PEER_APP_UPDATE_CHANNEL].sort());
      captured.loadError = null;
      await act(async () => finish({
        capturedAt: '2026-11-30T12:00:00.000Z',
        cpu: { logicalCores: 4, busyPercent: 12, loadAverage1m: null },
        memory: { totalBytes: 4096, availableBytes: 2048 },
        disk: null, idleSeconds: 0, onBattery: false, runningTasks: 0,
      }));
      expect(host.querySelector('[data-testid="deviceInformation.liveStatus.metrics"]')).not.toBeNull();
      for (const key of ['cpu', 'memory', 'disk']) {
        const card = captured.listItems.findLast(item => item.testID === `deviceInformation.liveStatus.${key}`);
        expect(card?.style).toMatchObject({ borderWidth: platform === 'android' ? 1 : 0.5 });
      }
      expect(host.querySelector('[data-testid="deviceInformation.liveStatus.retry"]')).toBeNull();
      expect(host.textContent).not.toContain('devices.management.savedDetails');
      expect(host.textContent?.match(/devices\.management\.retry/g)).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      captured.devices = devices;
      captured.platform = 'android';
      captured.loadError = null;
      captured.invoke.mockReset();
      machineStatusStore.resetForTests();
      peerAppUpdateStore.resetForTests();
      vi.unstubAllGlobals();
    }
  });

  it('does not reuse the saved-details note as the reason an update is blocked', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const devices = captured.devices;
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      captured.platform = 'ios';
      captured.loadError = 'apiErrors.requestTimeout';
      captured.devices = [{ ...updatable('target'), platform: 'darwin', remoteControlEnabled: false }];
      captured.invoke.mockResolvedValue({});
      await act(async () => root.render(createElement(DeviceInformationScreen)));
      expect(host.textContent?.match(/devices\.management\.savedDetails/g)).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      captured.devices = devices;
      captured.platform = 'android';
      captured.loadError = null;
      captured.invoke.mockReset();
      machineStatusStore.resetForTests();
      peerAppUpdateStore.resetForTests();
      vi.unstubAllGlobals();
    }
  });

  it('keeps connection diagnostics visible in device details when online and hides them when offline', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const previousDevices = captured.devices;
    try {
      captured.readConnections.mockReturnValue(new Map([
        ['target', { path: 'direct', transport: 'udp', rttMs: 18 }],
      ]));
      const container = document.createElement('div');
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(createElement(DeviceInformationScreen));
        });
        const connectionRow = container.querySelector('[data-testid="deviceInformation.field.connection"]');
        expect(connectionRow?.textContent).toContain(
          'devices.management.connection.direct · devices.management.transport.udp · 18 ms · devices.management.signal.excellent',
        );
      } finally {
        act(() => root.unmount());
      }

      captured.devices = previousDevices.map((item) => ({ ...item, online: false }));
      const offlineContainer = document.createElement('div');
      const offlineRoot = createRoot(offlineContainer);
      try {
        await act(async () => {
          offlineRoot.render(createElement(DeviceInformationScreen));
        });
        expect(offlineContainer.querySelector('[data-testid="deviceInformation.field.connection"]')).toBeNull();
      } finally {
        act(() => offlineRoot.unmount());
      }
    } finally {
      captured.devices = previousDevices;
      captured.readConnections.mockReturnValue(new Map());
      vi.unstubAllGlobals();
    }
  });

  it('links a computer that can be opened to the providers it shares', () => {
    captured.official = undefined;
    renderToStaticMarkup(createElement(DeviceInformationScreen));
    const entry = captured.pressables.find((p) => p.testID === 'deviceInformation.providerShares');
    expect(entry).toMatchObject({ label: 'providerShare.manage.list.title' });
    const sessionImport = captured.pressables.find((p) => p.testID === 'deviceInformation.sessionImport');
    expect(sessionImport).toBeDefined();
    expect(captured.pressables.indexOf(entry!)).toBeGreaterThan(captured.pressables.indexOf(sessionImport!));
    (entry?.onPress as () => void)();
    expect(captured.push).toHaveBeenLastCalledWith({ pathname: '/provider-shares', params: { deviceId: 'target' } });

    captured.pressables = [];
    const previousDevices = captured.devices;
    captured.devices = previousDevices.map((d) => ({ ...d, remoteControlEnabled: false }));
    try {
      renderToStaticMarkup(createElement(DeviceInformationScreen));
      expect(captured.pressables.find((p) => p.testID === 'deviceInformation.providerShares')).toBeUndefined();
    } finally {
      captured.devices = previousDevices;
    }
  });

  it.each([DeviceManagementList, IOSDeviceManagementList])('keeps connection readings, high-load alerts and update actions on the same list', List => {
    const onRequestPeerUpdate = vi.fn();
    const onOpen = vi.fn();
    const calmTarget = { ...updatable('mac'), platform: 'darwin' };
    const hotTarget = { ...device('pc', true), platform: 'win32', appVersion: '2.3.1' };
    const GB = 1024 ** 3;
    const html = renderToStaticMarkup(
      createElement(List, {
        busy: false,
        onDelete: vi.fn(),
        onOpen,
        onRename: vi.fn(),
        onRefresh: vi.fn(async () => undefined),
        onRequestPeerUpdate,
        connections: new Map([
          ['mac', { path: 'direct' as const, transport: 'udp' as const, rttMs: 18 }],
          ['pc', { path: 'relay' as const, rttMs: 156 }],
        ]),
        liveStatuses: new Map([
          ['mac', {
            kind: 'ready' as const,
            fetchedAt: 1,
            status: {
              capturedAt: '2026-11-30T12:00:00.000Z',
              cpu: { logicalCores: 16, busyPercent: 35, loadAverage1m: 1.5 },
              memory: { totalBytes: 32 * GB, availableBytes: 20 * GB },
              disk: { freeBytes: 200 * GB, totalBytes: 512 * GB },
              idleSeconds: 10,
              onBattery: false,
              runningTasks: 2,
            },
          }],
          ['pc', {
            kind: 'ready' as const,
            fetchedAt: 1,
            status: {
              capturedAt: '2026-11-30T12:00:00.000Z',
              cpu: { logicalCores: 8, busyPercent: 92, loadAverage1m: 6.4 },
              memory: { totalBytes: 32 * GB, availableBytes: 20 * GB },
              disk: { freeBytes: 200 * GB, totalBytes: 512 * GB },
              idleSeconds: 5,
              onBattery: false,
              runningTasks: 1,
            },
          }],
        ]),
        peerUpdates: new Map([
          ['mac', {
            kind: 'available' as const,
            currentVersion: '2.3.1',
            targetVersion: '2.4.0',
            busy: true,
            platform: 'darwin',
            ready: false,
          }],
        ]),
        rows: [
          row(calmTarget, 'Online', 'just now'),
          row(hotTarget, 'Online', 'just now'),
        ],
      }),
    );
    expect(html).toContain('2.4.0');
    const dotColorProperty = List === DeviceManagementList ? 'background-color' : 'color';
    expect(html).toContain(`style="${dotColorProperty}:${lightColors.statusAccent}"`);
    expect(html).not.toContain('35%');
    expect(html).not.toContain('20 GB');
    expect(html).not.toContain('200 GB');
    expect(html).not.toContain('devices.management.liveStatus.cpuLabel 92%');
    expect(html).not.toContain('18 ms');
    expect(html).not.toContain('156 ms');
    const buttons = List === DeviceManagementList ? captured.pressables : captured.listItems;
    const badge = buttons.find((p) => p.testID === 'deviceManagement.updateBadge.mac');
    expect(badge).toBeDefined();
    (badge?.onPress as () => void)();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onRequestPeerUpdate).toHaveBeenCalledWith({
      deviceId: 'mac',
      deviceName: 'Mac mac',
      currentVersion: '2.3.1',
      targetVersion: '2.4.0',
      busy: true,
      platform: 'darwin',
    });
  });

  it.each([['android', DeviceManagementList], ['ios', IOSDeviceManagementList]] as const)(
    'lets %s rows request a remote update from the inline version capsule and swap the chevron for pending progress',
    (platform, List) => {
      const onRequestPeerUpdate = vi.fn();
      const onOpen = vi.fn();
      const target = { ...updatable('mac'), platform: 'darwin' };
      const other = { ...device('plain', true), platform: 'linux' };
      const available = {
        kind: 'available' as const, currentVersion: '2.3.1', targetVersion: '2.4.0', busy: false, platform: 'darwin', ready: true,
      };
      const props = {
        busy: false, onDelete: vi.fn(), onOpen, onRename: vi.fn(), onRefresh: vi.fn(async () => undefined),
        onRequestPeerUpdate, peerUpdates: new Map([['mac', available]]),
        rows: [row(target, 'Online', 'just now'), row(other, 'Online', 'just now')],
      };
      expect(renderToStaticMarkup(createElement(List, props))).toContain('2.4.0');
      const items = platform === 'android' ? captured.pressables : captured.listItems;
      const capsule = items.find((item) => item.testID === 'deviceManagement.updateBadge.mac');
      (capsule?.onPress as () => void)();
      expect(onRequestPeerUpdate).toHaveBeenCalledWith({
        deviceId: 'mac', deviceName: 'Mac mac', currentVersion: '2.3.1', targetVersion: '2.4.0', busy: false, platform: 'darwin',
      });
      expect(onOpen).not.toHaveBeenCalled();
      if (platform === 'android') {
        expect(captured.icons.filter((icon) => icon.name === 'ChevronRight')).toHaveLength(1);
        expect(captured.icons.find((icon) => icon.name === 'ArrowUpCircle')?.props.color).toBe(lightColors.textPrimary);
      }

      captured.icons.length = 0;
      captured.pressables.length = 0;
      captured.listItems.length = 0;
      const pending = renderToStaticMarkup(
        createElement(List, { ...props, peerUpdateSubmittingDeviceId: 'mac' }),
      );
      expect(pending).toContain('devices.management.peerUpdate.updatingShort');
      const pendingItems = platform === 'android' ? captured.pressables : captured.listItems;
      expect(pendingItems.some((item) => item.testID === 'deviceManagement.updateBadge.mac')).toBe(false);
      if (platform === 'android') {
        expect(captured.icons.filter((icon) => icon.name === 'ChevronRight')).toHaveLength(1);
      }
    },
  );

  it.each([['android', DeviceManagementList], ['ios', IOSDeviceManagementList]] as const)(
    '%s ignores cached live status and update entries for offline, uncontrollable or no-longer-updatable rows',
    (platform, List) => {
      const GB = 1024 ** 3;
      const ready = {
        kind: 'ready' as const,
        fetchedAt: 1,
        status: {
          capturedAt: '2026-11-30T12:00:00.000Z',
          cpu: { logicalCores: 8, busyPercent: 95, loadAverage1m: 6 },
          memory: { totalBytes: 32 * GB, availableBytes: 20 * GB },
          disk: { freeBytes: 200 * GB, totalBytes: 512 * GB },
          idleSeconds: 5,
          onBattery: true,
          runningTasks: 3,
        },
      };
      const available = {
        kind: 'available' as const, currentVersion: '2.3.1', targetVersion: '2.4.0', busy: false, platform: 'darwin', ready: true,
      };
      const locked = { ...updatable('locked'), platform: 'darwin' };
      const gone = { ...updatable('gone'), online: false, platform: 'darwin' };
      const noRemote = { ...updatable('noremote'), platform: 'darwin', remoteControlEnabled: false };
      const html = renderToStaticMarkup(createElement(List, {
        busy: false, onDelete: vi.fn(), onOpen: vi.fn(), onRename: vi.fn(), onRefresh: vi.fn(async () => undefined),
        onRequestPeerUpdate: vi.fn(),
        liveStatuses: new Map([['locked', ready], ['gone', ready]]),
        peerUpdates: new Map([['locked', available], ['gone', available], ['noremote', available]]),
        rows: [
          { ...row(locked, 'Remote control off', 'just now'), canOpen: false },
          row(gone, 'Offline', '2h ago'),
          row(noRemote, 'Online', 'just now'),
        ],
      }));
      expect(html).toContain('Remote control off · just now');
      expect(html).not.toContain('2.4.0');
      expect(html).not.toContain('95%');
      const items = platform === 'android' ? captured.pressables : captured.listItems;
      expect(items.some((item) => String(item.testID ?? '').startsWith('deviceManagement.updateBadge.'))).toBe(false);
    },
  );

  it.each([['android', DeviceManagementList], ['ios', IOSDeviceManagementList]] as const)(
    '%s disambiguates unnamed rows and their screen-reader labels using the complete list',
    (platform, List) => {
      const first = { ...device('a', true), name: 'a' };
      const second = { ...device('b', false), name: 'b' };
      const onOpen = vi.fn();
      const html = renderToStaticMarkup(createElement(List, {
        busy: false, rows: [row(first, 'Online', 'just now'), row(second, 'Offline', '2h ago')],
        onOpen, onRename: vi.fn(), onDelete: vi.fn(), onRefresh: vi.fn(async () => undefined),
      }));
      const fallback = i18n.t('devices.cloudCompanion.unknownDevice');
      for (const [index, target] of [first, second].entries()) {
        const name = `${fallback} (${index + 1})`;
        expect(html).toContain(name);
        const item = (platform === 'android' ? captured.pressables : captured.listItems)
          .find((props) => props.testID === `deviceManagement.open.${target.deviceId}`);
        const label = `devices.management.openDevice: ${name}`;
        const path = target.online ? 'pending' : 'offline';
        const expected = [label, 'devices.management.platform.unknown', target.online ? 'Online · just now' : '2h ago',
          'devices.management.connection.' + path, 'devices.management.signal.unavailable'].join(', ');
        if (platform === 'android') expect(item?.accessibilityLabel).toBe(expected);
        else expect(item?.modifiers).toContainEqual({ label: expected });
        (item?.onPress as () => void)();
        expect(onOpen).toHaveBeenLastCalledWith(target);
      }
    },
  );

  it('opens the same Windows device from the iOS device list and remote desktop toolbar', () => {
    const { devices, platform } = captured;
    const windows = { ...updatable('target'), name: 'Windows PC', platform: 'win32' } as DeviceView;
    captured.devices = [windows];
    captured.platform = 'ios';
    captured.push.mockClear();
    try {
      renderToStaticMarkup(createElement(DeviceManagementScreen));
      const row = captured.pressables.find((props) => props.testID === 'deviceManagement.open.target');
      expect(row).toBeDefined();
      (row?.onPress as () => void)();
      expect(captured.push).toHaveBeenLastCalledWith({
        pathname: '/devices/manage/[deviceId]', params: { deviceId: windows.deviceId },
      });

      renderToStaticMarkup(createElement(DeviceInformationScreen));
      const toolbar = captured.header?.rightToolbar as ReactElement<{
        children: ReactElement<{ accessibilityLabel: string; onPress(): void }>;
      }>;
      expect(toolbar.props.children.props.accessibilityLabel).toBe('remoteDesktop.title');
      toolbar.props.children.props.onPress();
      expect(captured.push).toHaveBeenLastCalledWith({
        pathname: '/devices/desktop/[deviceId]', params: { deviceId: windows.deviceId, deviceName: windows.name },
      });
    } finally {
      captured.devices = devices;
      captured.platform = platform;
      captured.push.mockClear();
    }
  });

  it('places remote desktop in the header, moves session import to the manage section, and drops show-tasks on Android and iOS', () => {
    renderToStaticMarkup(createElement(DeviceInformationScreen));
    expect(captured.pressables.some((p) => p.testID === 'deviceInformation.tasks')).toBe(false);
    expect(captured.pressables.some((p) => p.testID === 'deviceInformation.remoteDesktopRow')).toBe(false);
    expect(captured.header?.action).toMatchObject({
      label: 'remoteDesktop.title',
      testID: 'deviceInformation.remoteDesktopRow',
    });
    const androidImport = captured.pressables.find((p) => p.testID === 'deviceInformation.sessionImport');
    expect(androidImport).toMatchObject({
      accessibilityLabel: 'devices.sessionImport.entry',
      chevron: true,
      label: 'devices.sessionImport.entry',
    });

    captured.listItems.length = 0;
    const onImportSessions = vi.fn();
    const onOpenProviderShares = vi.fn();
    const iosHtml = renderToStaticMarkup(createElement(IOSDeviceInformationNativeList, {
      glyph: createElement('div'),
      title: 'My Mac',
      subtitle: 'macOS',
      statusText: 'Online',
      power: null,
      onImportSessions,
      onOpenProviderShares,
      update: null,
      liveStatus: null,
      appVersion: {
        value: '2.4.0',
        eligible: false,
        entry: undefined,
        onRequestUpdate: vi.fn(),
      },
      fields: [],
      busy: false,
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onRefresh: vi.fn(async () => undefined),
    }));
    expect(captured.listItems.some((item) => item.testID === 'deviceInformation.tasks')).toBe(false);
    expect(captured.listItems.some((item) => item.testID === 'deviceInformation.remoteDesktopRow')).toBe(false);
    expect(iosHtml).toContain('devices.sessionImport.entry');
    expect(iosHtml).toContain('providerShare.manage.list.title');
    const iosImport = captured.listItems.find((item) => item.testID === 'deviceInformation.sessionImport');
    expect(iosImport).toBeDefined();
    (iosImport?.onPress as () => void)();
    expect(onImportSessions).toHaveBeenCalledTimes(1);
    const iosShares = captured.listItems.find((item) => item.testID === 'deviceInformation.providerShares');
    expect(iosShares).toBeDefined();
    expect(captured.listItems.indexOf(iosShares!)).toBeGreaterThan(captured.listItems.indexOf(iosImport!));
    (iosShares?.onPress as () => void)();
    expect(onOpenProviderShares).toHaveBeenCalledTimes(1);
  });

  it.each([['android', DeviceManagementList], ['ios', IOSDeviceManagementList]] as const)(
    '%s renders one offline WOL proxy upgrade hint using the feedback i18n key',
    (_platform, List) => {
      const offlineMac = device('offline-mac', false);
      const html = renderToStaticMarkup(
        createElement(List, {
          busy: false,
          onDelete: vi.fn(),
          onOpen: vi.fn(),
          onRename: vi.fn(),
          onRefresh: vi.fn(async () => undefined),
          rows: [row(offlineMac, 'Offline', 'Online 14 hours ago')],
          wolTargets: new Map([
            ['offline-mac', {
              deviceId: 'offline-mac',
              canWake: false,
              proxyDeviceIds: [],
              proxyUpdateRequired: true,
              phase: 'idle' as const,
            }],
          ]),
        }),
      );
      const key = 'devices.management.wol.feedback.proxyUpdateRequired';
      expect(html.split(key)).toHaveLength(2);
      expect(html).not.toContain('devices.management.wol.proxyUpdateRequired');
      expect(i18n.exists(key)).toBe(true);
      expect(i18n.t(key)).not.toBe(key);
    },
  );

  it('shows active remote control summary on list rows and renders control and power sections on iOS details', () => {
    const controlledMac = device('controlled-mac', true);
    const listHtml = renderToStaticMarkup(
      createElement(DeviceManagementList, {
        busy: false,
        onDelete: vi.fn(),
        onOpen: vi.fn(),
        onRename: vi.fn(),
        onRefresh: vi.fn(async () => undefined),
        rows: [row(controlledMac, 'Online', 'just now')],
        remoteDesktopSessions: new Map([
          ['controlled-mac', {
            kind: 'ready' as const,
            fetchedAt: 1000,
            sessions: [
              { peerDeviceId: 'peer-1', displayIds: ['display:1'], controlling: true, kind: 'desktop' as const },
            ],
          }],
        ]),
      }),
    );
    expect(listHtml).toContain('devices.management.control.beingControlledShort');

    captured.listItems.length = 0;
    const onDisconnect = vi.fn();
    const onLockScreen = vi.fn();
    const onShutdown = vi.fn();
    const detailHtml = renderToStaticMarkup(createElement(IOSDeviceInformationNativeList, {
      glyph: createElement('div'),
      title: 'Office Mac',
      subtitle: 'macOS',
      statusText: 'Online',
      power: null,
      remoteControl: createElement(DeviceRemoteControlBanner, {
        summary: 'Controlled by Studio Mac',
        busy: false,
        feedback: null,
        onDisconnect,
      }),
      powerActions: createElement(DevicePowerActionsCard, {
        busy: false,
        feedback: null,
        onLockScreen,
        onSleep: vi.fn(),
        onRestart: vi.fn(),
        onShutdown,
        wake: null,
      }),
      onOpenRemoteTerminal: vi.fn(),
      onImportSessions: null,
      onOpenProviderShares: null,
      update: null,
      liveStatus: null,
      appVersion: {
        value: '2.4.0',
        eligible: false,
        entry: undefined,
        onRequestUpdate: vi.fn(),
      },
      fields: [],
      busy: false,
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onRefresh: vi.fn(async () => undefined),
    }));
    expect(detailHtml).toContain('Controlled by Studio Mac');
    expect(detailHtml).toContain('devices.management.control.disconnectShort');
    expect(detailHtml).toContain('devices.management.control.lockShort');
    expect(detailHtml).toContain('devices.management.wol.sleepShort');
    expect(detailHtml).toContain('devices.management.wol.restartShort');
    expect(detailHtml).toContain('devices.management.wol.shutdownShort');
    expect(detailHtml.indexOf('2.4.0')).toBeGreaterThan(-1);
    expect(detailHtml.indexOf('2.4.0')).toBeLessThan(detailHtml.indexOf('remoteTerminal.title'));
    expect(detailHtml.indexOf('remoteTerminal.title')).toBeLessThan(
      detailHtml.indexOf('devices.management.control.lockShort'),
    );
    expect(detailHtml.indexOf('devices.management.control.lockShort')).toBeLessThan(
      detailHtml.indexOf('devices.list.menu.renameDevice'),
    );

    const offlineWakeHtml = renderToStaticMarkup(createElement(IOSDeviceInformationNativeList, {
      glyph: createElement('div'),
      title: 'Home PC',
      subtitle: 'Windows',
      statusText: 'Offline',
      power: null,
      powerActionsPlacement: 'top',
      powerActions: createElement(DevicePowerActionsCard, {
        busy: false,
        feedback: 'Timed out waiting for Home PC.',
        wake: {
          waiting: false,
          waking: false,
          onTrigger: vi.fn(),
        },
      }),
      onImportSessions: null,
      onOpenProviderShares: null,
      update: null,
      liveStatus: null,
      appVersion: {
        value: '2.4.0',
        eligible: false,
        entry: undefined,
        onRequestUpdate: vi.fn(),
      },
      fields: [],
      busy: false,
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onRefresh: vi.fn(async () => undefined),
    }));
    expect(offlineWakeHtml.indexOf('devices.management.wol.wakeButton')).toBeGreaterThan(-1);
    expect(offlineWakeHtml.indexOf('devices.management.wol.wakeButton')).toBeLessThan(
      offlineWakeHtml.indexOf('2.4.0'),
    );
    expect(offlineWakeHtml).toContain('Timed out waiting for Home PC.');

    const postDisconnectHtml = renderToStaticMarkup(createElement(IOSDeviceInformationNativeList, {
      glyph: createElement('div'),
      title: 'Office Mac',
      subtitle: 'macOS',
      statusText: 'Online',
      power: null,
      remoteControl: createElement(DeviceRemoteControlBanner, {
        summary: null,
        busy: false,
        feedback: 'Disconnected and locked Office Mac.',
        onDisconnect,
      }),
      powerActions: createElement(DevicePowerActionsCard, {
        busy: false,
        feedback: 'Sleep, restart, and shut down are turned off.',
        onLockScreen,
        onSleep: null,
        onRestart: null,
        onShutdown: null,
        wake: null,
      }),
      onImportSessions: null,
      onOpenProviderShares: null,
      update: null,
      liveStatus: null,
      appVersion: {
        value: '2.4.0',
        eligible: false,
        entry: undefined,
        onRequestUpdate: vi.fn(),
      },
      fields: [],
      busy: false,
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onRefresh: vi.fn(async () => undefined),
    }));
    expect(postDisconnectHtml).toContain('Disconnected and locked Office Mac.');
    expect(postDisconnectHtml).toContain('Sleep, restart, and shut down are turned off.');
    expect(postDisconnectHtml).toContain('devices.management.control.lockButton');
    expect(postDisconnectHtml).not.toContain('devices.management.control.disconnectShort');

    const footerOnlyIosHtml = renderToStaticMarkup(createElement(IOSDeviceInformationNativeList, {
      glyph: createElement('div'),
      title: 'Legacy PC',
      subtitle: 'Windows',
      statusText: 'Online',
      power: null,
      powerActions: null,
      powerActionsTitle: 'devices.management.wol.powerSectionTitle',
      powerActionsFooter: 'Update Cindy on this device to use sleep, restart, and shut down.',
      onImportSessions: null,
      onOpenProviderShares: null,
      update: null,
      liveStatus: null,
      appVersion: {
        value: '0.1.198',
        eligible: false,
        entry: undefined,
        onRequestUpdate: vi.fn(),
      },
      fields: [],
      busy: false,
      onRename: vi.fn(),
      onDelete: vi.fn(),
      onRefresh: vi.fn(async () => undefined),
    }));
    expect(footerOnlyIosHtml).toContain('Update Cindy on this device to use sleep, restart, and shut down.');

    const footerOnlyAndroidHtml = renderToStaticMarkup(createElement(DevicePowerActionsCard, {
      busy: false,
      feedback: 'Update Cindy on an online computer in the same LAN to enable Wake-on-LAN.',
      showHeader: true,
      title: 'devices.management.wol.wakeButton',
      wake: null,
    }));
    expect(footerOnlyAndroidHtml).toContain('devices.management.wol.wakeButton');
    expect(footerOnlyAndroidHtml).toContain('Update Cindy on an online computer in the same LAN to enable Wake-on-LAN.');
  });
});
