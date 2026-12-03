import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeviceView } from "@cindy/device-link";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { lightColors, resolveThemeColors } from "@/theme/tokens";

type Captured = Record<string, unknown>;
const captured = vi.hoisted(() => ({
  friendly: false,
  header: null as Captured | null,
  icons: [] as { name: string; props: Captured }[],
  listItems: [] as Captured[],
  pressables: [] as Captured[],
  texts: [] as { children: unknown; style: Captured }[],
  official: undefined as Record<string, unknown> | undefined,
  readDeviceSettings: vi.fn(),
  push: vi.fn(),
  remoteControlEnabled: true,
}));

function flatten(style: unknown): Captured {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return style && typeof style === "object" ? (style as Captured) : {};
}

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => undefined }) },
  Modal: ({ visible, children }: { visible?: boolean; children?: ReactNode }) => (visible ? createElement("div", null, children) : null),
  Platform: { OS: "android" },
  Pressable: (props: Captured & { children?: ReactNode }) => {
    captured.pressables.push(props);
    return createElement("div", null, props.children);
  },
  RefreshControl: () => null,
  ScrollView: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({ children, style, testID }: { children?: ReactNode; style?: unknown; testID?: string }) => {
    if (testID) captured.listItems.push({ testID, children });
    const backgroundColor = flatten(style).backgroundColor as string | undefined;
    return createElement("div", { "data-testid": testID, style: { backgroundColor } }, children);
  },
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children, style }: { children?: ReactNode; style?: unknown }) => {
    captured.texts.push({ children, style: flatten(style) });
    return createElement("span", null, children);
  },
}));
vi.mock("lucide-react-native", () => {
  const icon = (name: string) => (props: Captured) => {
    captured.icons.push({ name, props });
    return null;
  };
  return {
    AlertTriangle: icon("AlertTriangle"),
    ArrowUpCircle: icon("ArrowUpCircle"),
    Battery: icon("Battery"),
    CheckCircle2: icon("CheckCircle2"),
    ChevronDown: icon("ChevronDown"),
    ChevronUp: icon("ChevronUp"),
    Cloud: icon("Cloud"),
    Cpu: icon("Cpu"),
    HardDrive: icon("HardDrive"),
    Laptop: icon("Laptop"),
    Layers: icon("Layers"),
    MemoryStick: icon("MemoryStick"),
    Monitor: icon("Monitor"),
    Pencil: icon("Pencil"),
    Plug: icon("Plug"),
    RefreshCw: icon("RefreshCw"),
    Server: icon("Server"),
    Trash2: icon("Trash2"),
  };
});
vi.mock("@/platform/gestureHandler", () => ({
  ClassicSwipeable: ({
    children,
    renderLeftActions,
    renderRightActions,
  }: {
    children?: ReactNode;
    renderLeftActions(): ReactNode;
    renderRightActions(): ReactNode;
  }) => createElement("div", null, renderLeftActions(), children, renderRightActions()),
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
  const container = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  const SwipeActions = Object.assign(container, { Actions: container });
  // iOS 行主体与更新胶囊都是原生 Button;带 testID 的按钮记录下来供断言点击目标。
  const Button = (props: Captured & { children?: ReactNode }) => {
    if (props.testID) captured.listItems.push(props);
    return createElement("div", null, props.label as ReactNode, props.children);
  };
  return { Button, Circle: () => null, Host: container, HStack: container, Image: () => null, LabeledContent: container,
    List: container, ProgressView: () => null, RNHostView: container, Section: container, Spacer: () => null, SwipeActions,
    Text: container, VStack: container };
});
vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const modifier = () => ({});
  return { accessibilityLabel: (label: string) => ({ label }), background: modifier, buttonBorderShape: modifier,
    buttonStyle: modifier, contentShape: modifier, controlSize: modifier, disabled: modifier, fixedSize: modifier,
    font: modifier, foregroundStyle: modifier, frame: modifier, labelStyle: modifier, lineLimit: modifier,
    listRowBackground: modifier, listRowInsets: modifier, listSectionSpacing: modifier, listStyle: modifier,
    monospacedDigit: modifier, padding: modifier, refreshable: modifier, scrollContentBackground: modifier,
    shapes: { capsule: modifier, rectangle: modifier }, textSelection: modifier, tint: modifier,
    truncationMode: modifier };
});
vi.mock("react-i18next", async (importOriginal) => ({
  ...await importOriginal<typeof import("react-i18next")>(),
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => options?.name ? `${key}: ${options.name}` : key,
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    useTheme: () => ({
      colors: tokens.resolveThemeColors("light", captured.friendly),
      colorBlindFriendly: captured.friendly,
      mode: "light",
    }),
    useThemedStyles: <T,>(make: (colors: typeof tokens.lightColors) => T) => make(tokens.resolveThemeColors("light", captured.friendly)),
  };
});
vi.mock("@/components/MobilePrimitives", () => ({
  StatusDot: () => null,
  MainWindowActionButton: () => null,
  MainWindowActionGroup: () => null,
  MainWindowOptionButton: () => null,
}));
vi.mock("@/platform/ModalContentArea", () => ({
  ModalContentArea: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({
    status: "online",
    connectionEpoch: 1,
    invoke: vi.fn(async () => ({})),
  }),
}));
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
    devices: [{ deviceId: 'target', name: 'Test computer', online: true, platform: 'linux', remoteControlEnabled: captured.remoteControlEnabled }],
  }),
}));
vi.mock("@/device-link/revokedDevicesStore", () => ({ useRevokedDevices: () => new Set() }));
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
import { DeviceManagementList } from "@/device-link/DeviceManagementList";
import { DeviceManagementList as IOSDeviceManagementList } from "@/device-link/DeviceManagementList.ios";
import i18n from "@/i18n";
import DeviceInformationScreen from "../../app/devices/manage/[deviceId]";

function device(id: string, online: boolean): DeviceView {
  return { deviceId: id, name: `Mac ${id}`, online, lastSeenAt: null } as DeviceView;
}

/** Online desktop Cindy with remote control on and a release build: eligible for remote update. */
function updatable(id: string): DeviceView {
  return { ...device(id, true), app: 'cindy', appVersion: '2.3.1', remoteControlEnabled: true, isSelf: false } as DeviceView;
}

function row(target: DeviceView, statusLabel: string, statusDetail: string) {
  return { device: target, statusDetail, statusLabel, canOpen: target.online, state: target.online ? "ready" as const : "offline" as const };
}

describe("Android device management follows iOS interactions", () => {
  beforeEach(() => {
    captured.friendly = false;
    captured.header = null;
    captured.icons = [];
    captured.listItems = [];
    captured.pressables = [];
    captured.texts = [];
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
    // 滑动按钮里不再渲染文字标签。
    const labels = captured.texts.map((text) => text.children);
    expect(labels).not.toContain("devices.common.delete");
    expect(labels).not.toContain("devices.list.menu.renameDevice");
    (rename?.onPress as () => void)();
    (remove?.onPress as () => void)();
    expect(onRename).toHaveBeenCalledWith(target);
    expect(onDelete).toHaveBeenCalledWith(target);
  });

  // 分组列表:离线分组标题已说明「离线」,行内只留时间;在线行显示「状态 · 说明」。名称始终用主字色。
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
    expect(contents).toContain("Online · just now");
    expect(contents).toContain("2h ago");
    expect(contents).not.toContain("Offline · 2h ago");
    const offlineName = captured.texts.find((text) => text.children === "Mac off");
    const onlineName = captured.texts.find((text) => text.children === "Mac on");
    expect(offlineName?.style.color).toBe(lightColors.textPrimary);
    expect(onlineName?.style.color).toBe(lightColors.textPrimary);
  });

  // P1-6: an online device with revoked access and an offline device use the
  // unavailable ink only on request. Token tests alone cannot catch miswired rows.
  it.each([false, true])("renders unavailable devices with the selected status palette (friendly %s)", (friendly) => {
    captured.friendly = friendly;
    const colors = resolveThemeColors("light", friendly);
    const offline = { ...device("disconnected", false), platform: "linux" };
    const html = renderToStaticMarkup(createElement(DeviceManagementList, {
      busy: false, onDelete: vi.fn(), onOpen: vi.fn(), onRename: vi.fn(), onRefresh: vi.fn(async () => undefined),
      rows: [
        { ...row(device("revoked", true), "Revoked", ""), canOpen: false, state: "access_revoked" },
        row(offline, "Offline", "2h ago"),
      ],
    }));
    expect(html).toContain(`background-color:${colors.statusUnavailable}`);
    expect(captured.icons.find(icon => icon.name === "Server")?.props.color)
      .toBe(friendly ? colors.statusUnavailable : colors.textTertiary);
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

  // Unit: the actual device route must render the declared status and keep the native
  // details unchanged for a target whose existing settings reply omits the new field.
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

  // 这台电脑分享出去的供应商(provider-sharing.md §7.6)：能远程打开时设备详情里有入口，进「我分享的供应商」只看这一台；
  // 打不开(没开远程控制)时不给入口。
  it('links a computer that can be opened to the providers it shares', () => {
    captured.official = undefined;
    captured.remoteControlEnabled = true;
    renderToStaticMarkup(createElement(DeviceInformationScreen));
    const entry = captured.pressables.find((p) => p.testID === 'deviceInformation.providerShares');
    expect(entry).toMatchObject({ label: 'providerShare.manage.list.title' });
    // 在「管理」分组里，排在「从其他工具导入」之后。
    const sessionImport = captured.pressables.find((p) => p.testID === 'deviceInformation.sessionImport');
    expect(sessionImport).toBeDefined();
    expect(captured.pressables.indexOf(entry!)).toBeGreaterThan(captured.pressables.indexOf(sessionImport!));
    (entry?.onPress as () => void)();
    expect(captured.push).toHaveBeenLastCalledWith({ pathname: '/provider-shares', params: { deviceId: 'target' } });

    captured.pressables = [];
    captured.remoteControlEnabled = false;
    try {
      renderToStaticMarkup(createElement(DeviceInformationScreen));
      expect(captured.pressables.find((p) => p.testID === 'deviceInformation.providerShares')).toBeUndefined();
    } finally {
      captured.remoteControlEnabled = true;
    }
  });

  it('keeps healthy online rows calm while surfacing high-load alerts and tappable remote update badges', () => {
    const onRequestPeerUpdate = vi.fn();
    const calmTarget = { ...updatable('mac'), platform: 'darwin' };
    const hotTarget = { ...device('pc', true), platform: 'win32', appVersion: '2.3.1' };
    const GB = 1024 ** 3;
    const html = renderToStaticMarkup(
      createElement(DeviceManagementList, {
        busy: false,
        onDelete: vi.fn(),
        onOpen: vi.fn(),
        onRename: vi.fn(),
        onRefresh: vi.fn(async () => undefined),
        onRequestPeerUpdate,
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
    // The registry row says ready but the live device reports running tasks.
    expect(html).toContain(`background-color:${lightColors.statusAccent}`);
    // Healthy device omits dense CPU/memory/disk readings on the list screen.
    expect(html).not.toContain('35%');
    expect(html).not.toContain('20 GB');
    expect(html).not.toContain('200 GB');
    // High-load device (>= 85%) surfaces a subtle anomaly alert.
    expect(html).toContain('devices.management.liveStatus.cpuLabel 92%');
    const badge = captured.pressables.find((p) => p.testID === 'deviceManagement.updateBadge.mac');
    expect(badge).toBeDefined();
    (badge?.onPress as (e: { stopPropagation(): void }) => void)({ stopPropagation: vi.fn() });
    expect(onRequestPeerUpdate).toHaveBeenCalledWith({
      deviceId: 'mac',
      deviceName: 'Mac mac',
      currentVersion: '2.3.1',
      targetVersion: '2.4.0',
      busy: true,
      platform: 'darwin',
    });
  });

  // Regression: the iOS list rendered the available version as plain text, so iOS users could
  // not start a remote update from the list. The capsule must request confirmation for its own
  // row without opening details, and the row must show progress while the request is pending.
  it('lets iOS rows request a remote update from the version capsule and show pending progress', () => {
    const onRequestPeerUpdate = vi.fn();
    const onOpen = vi.fn();
    const target = { ...updatable('mac'), platform: 'darwin' };
    const available = {
      kind: 'available' as const, currentVersion: '2.3.1', targetVersion: '2.4.0', busy: false, platform: 'darwin', ready: true,
    };
    const props = {
      busy: false, onDelete: vi.fn(), onOpen, onRename: vi.fn(), onRefresh: vi.fn(async () => undefined),
      onRequestPeerUpdate, peerUpdates: new Map([['mac', available]]), rows: [row(target, 'Online', 'just now')],
    };
    expect(renderToStaticMarkup(createElement(IOSDeviceManagementList, props))).toContain('2.4.0');
    const capsule = captured.listItems.find((item) => item.testID === 'deviceManagement.updateBadge.mac');
    (capsule?.onPress as () => void)();
    expect(onRequestPeerUpdate).toHaveBeenCalledWith({
      deviceId: 'mac', deviceName: 'Mac mac', currentVersion: '2.3.1', targetVersion: '2.4.0', busy: false, platform: 'darwin',
    });
    expect(onOpen).not.toHaveBeenCalled();

    captured.listItems.length = 0;
    const pending = renderToStaticMarkup(
      createElement(IOSDeviceManagementList, { ...props, peerUpdateSubmittingDeviceId: 'mac' }),
    );
    expect(pending).toContain('devices.management.peerUpdate.updatingShort');
    expect(captured.listItems.some((item) => item.testID === 'deviceManagement.updateBadge.mac')).toBe(false);
  });

  // Regression: module-level caches outlive a device's reachability. A row that went offline, or is
  // online but no longer controllable (remote control off / access revoked), kept showing the cached
  // "idle" headline and version capsule instead of its real status, and the update only failed on tap.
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
      // Still openable, but no longer eligible for remote update (remote control turned off).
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

  // Regression: passing no roster made two cached ID-as-name devices indistinguishable.
  // Both production lists must label across sections without changing their action targets.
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
        if (platform === 'android') expect(item?.accessibilityLabel).toBe(label);
        else expect(item?.modifiers).toContainEqual({ label: `${label}, ${target.online ? 'Online · just now' : '2h ago'}` });
        (item?.onPress as () => void)();
        expect(onOpen).toHaveBeenLastCalledWith(target);
      }
    },
  );

  // Unit: DeviceInformationScreen (Android) and DeviceInformationNativeList (iOS) keep Hero pure
  // identity, move remote desktop to the top header right slot, drop "show tasks", and place
  // "import from other tools" quietly inside the manage section when the device can be opened.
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
    renderToStaticMarkup(createElement(IOSDeviceInformationNativeList, {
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
        onCheckAgain: vi.fn(),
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
    const iosImport = captured.listItems.find((item) => item.testID === 'deviceInformation.sessionImport');
    expect(iosImport).toMatchObject({ label: 'devices.sessionImport.entry' });
    (iosImport?.onPress as () => void)();
    expect(onImportSessions).toHaveBeenCalledTimes(1);
    // 这台电脑分享出去的供应商：同在「管理」分组，排在导入之后。
    const iosShares = captured.listItems.find((item) => item.testID === 'deviceInformation.providerShares');
    expect(iosShares).toMatchObject({ label: 'providerShare.manage.list.title' });
    expect(captured.listItems.indexOf(iosShares!)).toBeGreaterThan(captured.listItems.indexOf(iosImport!));
    (iosShares?.onPress as () => void)();
    expect(onOpenProviderShares).toHaveBeenCalledTimes(1);
  });
});
