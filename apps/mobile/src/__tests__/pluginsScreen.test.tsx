// @vitest-environment jsdom
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginUiEnablePrompt } from "@/plugins/PluginUiEnablePrompt";
import { sharedTaskHostPeer, providerShareHostPeer } from "@cindy/device-link";
import PluginsScreen from "@/plugins/PluginsScreen";
import { usePluginManagement } from "@/plugins/usePluginManagement";
import { createPluginPromptReads } from "@/plugins/pluginPromptReads";

const fixture = vi.hoisted(() => ({
  props: new Map<string, any>(),
  originalSettingsMounts: 0,
  maker: { getCapabilities: async () => null, listPluginEngines: vi.fn(async (): Promise<any[]> => []) },
  catalogAccountId: undefined as string | undefined,
  appStateListeners: new Set<(state: string) => void>(),
  promptReads: null as ReturnType<typeof createPluginPromptReads> | null,
  realManagement: false,
  accountGeneration: 0,
  wire: vi.fn(),
  subscribe: vi.fn(async () => {}),
  unsubscribe: vi.fn(async () => {}),
  resourceListeners: new Set<(device: string, payload: any) => void>(),
  management: { state: null, controller: null } as any,
  marketRead: vi.fn(),
  enabled: true,
  online: true,
  focused: true,
  owner: true,
  invoke: vi.fn(),
  read: vi.fn(),
  refresh: vi.fn(),
  alert: vi.fn(),
  push: vi.fn(),
  blocks: [] as any[],
  extraRows: [] as any[],
  extraDevices: [] as any[],
  devicesFailed: false,
  devicesAbsent: false,
  listHasRows: true,
  listError: null as string | null,
  listFailedDeviceIds: null as string[] | null,
  platform: "ios",
  width: 390,
  storage: new Map<string, string>(),
  getStored: vi.fn(),
  setStored: vi.fn(),
}));
vi.mock("@/plugins/usePluginManagement", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return ({
  usePluginManagement: (...args: any[]) => {
    fixture.props.set("managementScope", args);
    const result = fixture.realManagement ? actual.usePluginManagement(...args) : fixture.management;
    fixture.props.set("observedManagement", result);
    return result;
  },
});
});
vi.mock("@/plugins/PluginPromptReadsContext", () => ({ usePluginPromptReads: () => fixture.promptReads }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "screen-operation" }));
vi.mock("@/plugins/PluginOriginalSettings", () => ({
  PluginOriginalSettings: (p: any) => {
    fixture.props.set("originalSettings", p);
    useEffect(() => { fixture.originalSettingsMounts += 1; }, []);
    return null;
  },
}));
vi.mock("@/device-link/useDeviceProviders", () => ({
  useDeviceProviders: () => ({ providers: [], ready: true, loading: false }),
}));
vi.mock("@/device-link/useMobileMakerTransport", () => ({
  useMobileMakerTransport: () => fixture.maker,
}));
vi.mock("@/session/useRemoteAgentCatalogs", () => ({
  useRemoteAgentCatalogs: () => [{ deviceId: "share:abc", name: "Shared", providers: [] }],
}));
vi.mock("@/session/ModelPickerSheet", () => ({
  ModelPickerSheet: (p: any) => { fixture.props.set("taskModelPicker", p); return null; },
}));
vi.mock("@/session/permissionPresentation", () => ({
  permissionPresentation: (mode: string) => ({ label: mode }),
}));
vi.mock("@/plugins/pluginManagementClient", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, createPluginManagementClient: (...args: any[]) => fixture.realManagement
    ? actual.createPluginManagementClient(...args) : ({ detail: fixture.marketRead }) };
});
vi.mock("@/plugins/PluginManagementMenu", () => ({
  PluginManagementMenu: () => null,
}));
vi.mock("@/plugins/PluginManagementConfirmation", () => ({ PluginManagementConfirmation: () => null }));
vi.mock("@/plugins/PluginNotice", () => ({ PluginNotice: (p: any) => { fixture.props.set(p.testID ?? "notice", p); return createElement("span", null, p.title); } }));
vi.mock("react-native", async () => {
  const React = await import("react");
  const view = ({ children }: any) =>
    React.createElement("div", null, children);
  return {
    AppState: { currentState: "active", addEventListener: (_event: string, listener: (state: string) => void) => {
      fixture.appStateListeners.add(listener); return { remove: () => fixture.appStateListeners.delete(listener) };
    } },
    ActivityIndicator: view,
    Alert: { alert: fixture.alert },
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    Image: view,
    Pressable: (p: any) => {
      if (p.accessibilityLabel) fixture.props.set("pressable." + p.accessibilityLabel, p);
      return React.createElement("button", { onClick: p.onPress, disabled: p.disabled }, p.children);
    },
    RefreshControl: view,
    ScrollView: view,
    View: view,
    Platform: {
      get OS() {
        return fixture.platform;
      },
    },
    StyleSheet: { create: (s: any) => s, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: fixture.width, height: 800 }),
  };
});
vi.mock("react-native-safe-area-context", async () => ({
  SafeAreaView: ({ children }: any) => createElement("div", null, children),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
}));
vi.mock("expo-router", () => ({
  Stack: {
    Screen: (p: any) => {
      fixture.props.set("stack", p.options);
      return null;
    },
  },
  useIsFocused: () => fixture.focused,
  useLocalSearchParams: () => ({}),
  useRouter: () => ({ push: fixture.push }),
}));
vi.mock("@/utils/backGuard", () => ({ goBackGuarded: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { device?: string }) =>
      key === "plugins.updateComputer" && options?.device ? `${key}: ${options.device}` : key,
    i18n: { language: "en" },
  }),
}));
vi.mock("lucide-react-native", () =>
  Object.fromEntries(
    [
      "ChevronDown",
      "ChevronRight",
      "Info",
      "Monitor",
      "Puzzle",
      "Search",
      "Plus",
    ].map((key) => [key, () => null]),
  ),
);
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: any) => createElement("span", null, children),
  TextInput: () => null,
}));
vi.mock("@/auth/AuthContext", () => ({
  useAuth: () => ({ accountGeneration: fixture.accountGeneration, apiFetch: vi.fn() }),
}));
vi.mock("@/auth/authOwnerGeneration", () => ({
  subscribeMobileAuthOwner: () => () => {},
  getMobileAuthOwner: () => ({ accountKey: "demo", accountId: fixture.catalogAccountId }),
  isMobileAuthOwnerCurrent: () => fixture.owner,
}));
function resourceListener(listener: (device: string, payload: any) => void) {
  fixture.resourceListeners.add(listener);
  return () => { fixture.resourceListeners.delete(listener); };
}
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({ invoke: fixture.wire, subscribe: fixture.subscribe, unsubscribe: fixture.unsubscribe,
    onRemoteResourceChanged: resourceListener,
  }),
}));
vi.mock("@/device-link/useDeviceManagement", () => ({
  useDeviceManagement: () => ({
    error: fixture.devicesFailed ? "throttled" : null,
    loading: false,
    devices:
      fixture.devicesFailed || fixture.devicesAbsent
        ? []
        : [
            {
              deviceId: "mac",
              name: "Mac",
              platform: "darwin",
              remoteControlEnabled: true,
            },
            ...fixture.extraDevices,
          ],
    refresh() {},
  }),
}));
const row = () => ({
  key: "mac:plugin",
  host: { deviceId: "mac", deviceName: "Mac" },
  item: {
    ref: { collectionId: "plugins", kind: "plugin", id: "demo" },
    revision: "1",
    display: { title: "Demo" },
    actions: [{ id: fixture.enabled ? "disable" : "enable", label: "Enabled" }],
  },
});
vi.mock("@/device-link/remoteResources", () => ({
  getRemoteResource: (...args: any[]) => fixture.read(...args),
  isRemoteResourcesUnsupported: () => false,
}));
vi.mock("@/session/useRemoteResourceList", () => ({
  useRemoteResourceList: () => ({
    items:
      fixture.devicesFailed || fixture.devicesAbsent || !fixture.listHasRows
        ? []
        : [...fixture.extraRows, row()],
    error: fixture.listError ?? (fixture.devicesFailed || fixture.devicesAbsent ? "noHosts" : null),
    errorForDevice: (id: string) => fixture.listError && (fixture.listFailedDeviceIds === null || fixture.listFailedDeviceIds.includes(id))
      ? fixture.listError : null,
    loading: false,
    isOnline: () => fixture.online,
    refresh: fixture.refresh,
  }),
}));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (factory: any) => factory(tokens.lightColors),
  };
});
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: (...args: any[]) => fixture.getStored(...args),
    setItem: (...args: any[]) => fixture.setStored(...args),
  },
}));
vi.mock("@/platform/chrome/SimpleStackHeader", () => ({
  simpleScreenSafeAreaEdges: () => [],
  SimpleStackHeader: (p: any) => {
    fixture.props.set("header", p);
    return null;
  },
}));
vi.mock("@/platform/chrome/NativeSwitch", () => ({
  NativeSwitch: (p: any) => {
    fixture.props.set("switch", p);
    return null;
  },
}));
vi.mock("@/plugins/PluginDirectoryView", () => ({
  PluginDirectoryView: (p: any) => {
    fixture.props.set("directory", p);
    return null;
  },
}));
vi.mock("@/plugins/PluginDetailView", () => ({
  PluginDetailView: (p: any) => {
    fixture.props.set("detail", p);
    return createElement("div", null, p.settingsContent);
  },
}));
vi.mock("@/plugins/PluginTaskPicker", () => ({
  PluginTaskPicker: (p: any) => {
    fixture.props.set("taskPicker", p);
    return null;
  },
}));
vi.mock("@/session/SheetModal", () => ({
  SheetModal: (p: any) => {
    fixture.props.set("sheet", p);
    return p.visible ? createElement("div", null, p.children) : null;
  },
}));
vi.mock("@/session/SheetSurface", () => ({
  SheetSurface: (p: any) => createElement("div", null, p.children),
}));
vi.mock("@/session/NewTaskSelectionRow", () => ({
  NewTaskSelectionRow: (p: any) => createElement("button", {
    "data-testid": p.testID, "aria-pressed": !!p.selected, onClick: p.onPress,
  }, p.title),
}));
vi.mock("@/plugins/PluginPage", () => ({ PluginPage: () => null }));
vi.mock("@/plugins/PluginReadmePage", () => ({ PluginReadmePage: () => null }));
vi.mock("@/plugins/pluginClient", () => ({
  invokePlugin: (...args: any[]) => fixture.invoke(...args),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: ReturnType<typeof createRoot>;
let element: HTMLDivElement;
beforeEach(() => {
  fixture.catalogAccountId = undefined;
  fixture.maker.listPluginEngines.mockReset().mockResolvedValue([]);
  fixture.props.clear();
  fixture.originalSettingsMounts = 0;
  fixture.realManagement = false;
  fixture.promptReads = null;
  fixture.accountGeneration = 0;
  fixture.wire.mockReset();
  fixture.management = { state: null, controller: null };
  fixture.marketRead.mockReset();
  fixture.storage.clear();
  fixture.getStored
    .mockReset()
    .mockImplementation(
      async (key: string) => fixture.storage.get(key) ?? null,
    );
  fixture.setStored
    .mockReset()
    .mockImplementation(async (key: string, value: string) => {
      fixture.storage.set(key, value);
    });
  fixture.blocks = [];
  fixture.extraRows = [];
  fixture.extraDevices = [];
  fixture.devicesFailed = false;
  fixture.devicesAbsent = false;
  fixture.listHasRows = true;
  fixture.listError = null;
  fixture.listFailedDeviceIds = null;
  fixture.push.mockClear();
  fixture.enabled = true;
  fixture.online = true;
  fixture.focused = true;
  fixture.owner = true;
  fixture.platform = "ios";
  fixture.width = 390;
  fixture.invoke
    .mockReset()
    .mockImplementation(async (_invoke, _device, _plugin, action) => {
      fixture.enabled = action === "enable";
    });
  fixture.read.mockReset().mockImplementation(async () => ({
    ...row().item,
    blocks: fixture.blocks,
  }));
  fixture.refresh.mockReset().mockResolvedValue(undefined);
  fixture.alert.mockClear();
  element = document.createElement("div");
  root = createRoot(element);
});
afterEach(() => act(() => root.unmount()));
async function openDetail() {
  await act(async () => root.render(createElement(PluginsScreen)));
  await act(async () => fixture.props.get("directory").onDetail(row()));
}
it("reads selected plugin details when its computer comes online", async () => {
  fixture.online = false;
  fixture.blocks = [
    {
      id: "capabilities",
      primitive: "plugin-capabilities",
      data: { tools: [{ name: "restored_tool" }] },
    },
  ];
  await openDetail();
  expect(fixture.read).not.toHaveBeenCalled();
  expect(fixture.props.get("detail").model.status).toBe("offline");
  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(1);
  expect(fixture.props.get("detail").model.tools).toEqual([
    { name: "restored_tool", description: "" },
  ]);
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(1);
});
it("uses UIKit search to filter and clear without replaying JS text into native input", async () => {
  await act(async () => root.render(createElement(PluginsScreen)));
  const search = fixture.props.get("stack").headerSearchBarOptions;
  expect(search).toMatchObject({
    placement: "stacked",
    hideWhenScrolling: false,
  });
  const setText = vi.fn();
  search.ref.current = { setText };
  expect(setText).toHaveBeenCalledWith("");
  setText.mockClear();
  await act(async () =>
    search.onChangeText({ nativeEvent: { text: "No match" } }),
  );
  expect(fixture.props.get("directory").items).toEqual([]);
  expect(setText).not.toHaveBeenCalled();
  await act(async () => search.onChangeText({ nativeEvent: { text: "Demo" } }));
  expect(fixture.props.get("directory").items).toHaveLength(1);
  await act(async () => fixture.props.get("directory").onDetail(row()));
  expect(fixture.props.get("stack").headerSearchBarOptions).toBeUndefined();
  search.ref.current = null;
  act(() => fixture.props.get("header").onBack());
  const restored = fixture.props.get("stack").headerSearchBarOptions;
  restored.ref.current = { setText };
  expect(setText).toHaveBeenLastCalledWith("Demo");
  await act(async () => restored.onCancelButtonPress());
  expect(fixture.props.get("directory").query).toBe("");
});
it("keeps details open and reflects confirmed off/on host states", async () => {
  await openDetail();
  expect(fixture.props.get("detail").enabled).toBe(true);
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.invoke).toHaveBeenLastCalledWith(
    expect.anything(),
    "mac",
    "demo",
    "disable",
  );
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    busy: false,
  });
  await act(async () => fixture.props.get("detail").onEnabledChange(true));
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: true,
    busy: false,
  });
  expect(fixture.refresh).toHaveBeenCalledTimes(2);
});
it("refreshes existing details after its computer reconnects", async () => {
  await openDetail();
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("detail").model.status).toBe("offline");
  fixture.enabled = false;
  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    model: { status: "disabled", canUseTasks: false },
  });
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.invoke).not.toHaveBeenCalled();
});
it("retries failed details on reconnect without replaying writes", async () => {
  fixture.read.mockRejectedValueOnce(new Error("disconnected"));
  await openDetail();
  expect(fixture.props.get("detail").model.status).toBe("loadFailed");
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.props.get("detail").model.canUseTasks).toBe(true);
  expect(fixture.invoke).not.toHaveBeenCalled();
});
it("ignores a pre-disconnect read that settles after the reconnect read", async () => {
  let finishOldRead!: (resource: any) => void;
  const stale = row().item;
  fixture.read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishOldRead = resolve;
      }),
  );
  await openDetail();
  expect(fixture.props.get("detail").busy).toBe(true);
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  fixture.enabled = false;
  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.props.get("detail").enabled).toBe(false);
  await act(async () => finishOldRead(stale));
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    busy: false,
    model: { status: "disabled" },
  });
});
it("marks details unconfirmed when a successful state change cannot be read back", async () => {
  await openDetail();
  fixture.read.mockRejectedValueOnce(new Error("read unavailable"));
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.enabled).toBe(false);
  expect(fixture.props.get("detail")).toMatchObject({
    busy: false,
    model: {
      status: "loadFailed",
      statusAction: "retry",
      canUseTasks: false,
      canToggle: false,
    },
  });
  expect(fixture.alert).not.toHaveBeenCalled();
  await act(async () => fixture.props.get("detail").onNewTask());
  await act(async () => fixture.props.get("detail").onChooseTask());
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.push).not.toHaveBeenCalled();
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
  await act(async () => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    model: { status: "disabled" },
  });
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
});
it.each(["reconnect", "return"])(
  "confirms a pending state change after %s without an overlapping automatic read",
  async (event) => {
    await openDetail();
    let finishWrite!: () => void;
    fixture.invoke.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = () => {
            fixture.enabled = false;
            resolve();
          };
        }),
    );
    act(() => fixture.props.get("detail").onEnabledChange(false));
    if (event === "reconnect") fixture.online = false;
    else fixture.focused = false;
    await act(async () => root.render(createElement(PluginsScreen)));
    fixture.online = true;
    fixture.focused = true;
    await act(async () => root.render(createElement(PluginsScreen)));
    expect(fixture.read).toHaveBeenCalledTimes(1);
    await act(async () => finishWrite());
    expect(fixture.read).toHaveBeenCalledTimes(2);
    expect(fixture.invoke).toHaveBeenCalledTimes(1);
    expect(fixture.props.get("detail")).toMatchObject({
      enabled: false,
      busy: false,
      model: { status: "disabled", canUseTasks: false },
    });
    await act(async () => root.render(createElement(PluginsScreen)));
    expect(fixture.read).toHaveBeenCalledTimes(2);
  },
);
it.each(["reconnect", "return"])(
  "confirms Host state when the write reply fails after %s",
  async (event) => {
    await openDetail();
    let failReply!: () => void;
    fixture.invoke.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          failReply = () => {
            fixture.enabled = false;
            reject(new Error("reply timed out after Host applied the action"));
          };
        }),
    );
    act(() => fixture.props.get("detail").onEnabledChange(false));
    if (event === "reconnect") fixture.online = false;
    else fixture.focused = false;
    await act(async () => root.render(createElement(PluginsScreen)));
    fixture.online = true;
    fixture.focused = true;
    await act(async () => root.render(createElement(PluginsScreen)));
    expect(fixture.read).toHaveBeenCalledTimes(1);
    await act(async () => failReply());
    expect(fixture.read).toHaveBeenCalledTimes(2);
    expect(fixture.props.get("detail")).toMatchObject({
      enabled: false,
      busy: false,
      model: { status: "disabled", canUseTasks: false },
    });
    expect(fixture.invoke).toHaveBeenCalledTimes(1);
    expect(fixture.alert).toHaveBeenCalledWith("plugins.actionFailed");
  },
);
it("offers only a read retry when both the write reply and confirmation read fail", async () => {
  await openDetail();
  fixture.invoke.mockImplementationOnce(async () => {
    fixture.enabled = false;
    throw new Error("reply timed out");
  });
  fixture.read.mockRejectedValueOnce(new Error("read unavailable"));
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.props.get("detail").model).toMatchObject({
    status: "loadFailed",
    statusAction: "retry",
    canUseTasks: false,
    canToggle: false,
  });
  await act(async () => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail").enabled).toBe(false);
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
});
it("locks duplicate taps, and a rejected write keeps the previous state without replay", async () => {
  await openDetail();
  let reject!: (error: Error) => void;
  fixture.invoke.mockImplementation(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  act(() => {
    fixture.props.get("detail").onEnabledChange(false);
    fixture.props.get("detail").onEnabledChange(false);
  });
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
  expect(fixture.props.get("detail").busy).toBe(true);
  await act(async () => reject(new Error("offline")));
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: true,
    busy: false,
  });
  expect(fixture.alert).toHaveBeenCalledWith("plugins.actionFailed");
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
});
it("does not change a plugin when its computer is offline", async () => {
  fixture.online = false;
  await openDetail();
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.invoke).not.toHaveBeenCalled();
  expect(fixture.read).not.toHaveBeenCalled();
});
it("opens cached details for an offline row without sending a read or an action", async () => {
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  await act(async () => fixture.props.get("directory").onOpen(row()));
  const detail = fixture.props.get("detail");
  expect(detail.model).toMatchObject({
    status: "offline",
    statusAction: "connect",
    canUseTasks: false,
    canToggle: false,
  });
  expect(detail.busy).toBe(false);
  expect(fixture.read).not.toHaveBeenCalled();
  expect(fixture.invoke).not.toHaveBeenCalled();
  expect(fixture.alert).not.toHaveBeenCalled();
});
it("waits for the initial detail read before allowing a state change", async () => {
  let resolve!: (resource: any) => void;
  fixture.read.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await openDetail();
  expect(fixture.props.get("detail").busy).toBe(true);
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.invoke).not.toHaveBeenCalled();
  await act(async () => resolve({ ...row().item, blocks: fixture.blocks }));
  expect(fixture.props.get("detail").busy).toBe(false);
});
it("does not reopen details after the user has returned to the list", async () => {
  await openDetail();
  let resolve!: () => void;
  fixture.invoke.mockImplementation(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  act(() => fixture.props.get("detail").onEnabledChange(false));
  act(() => fixture.props.get("header").onBack());
  fixture.props.delete("detail");
  await act(async () => resolve());
  expect(fixture.props.has("detail")).toBe(false);
});
it("keeps the same confirmed switch behavior on Android", async () => {
  fixture.platform = "android";
  // The directory's RN row is not needed to exercise this via a native mock. It is
  // rendered before the platform switch, then details re-render on Android.
  fixture.platform = "ios";
  await openDetail();
  fixture.platform = "android";
  await act(async () => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.props.get("detail")).toMatchObject({
    enabled: false,
    busy: false,
  });
});
// Android's system alert shows at most three buttons: with "All computers" + two computers +
// Cancel it dropped Cancel (Back and the backdrop could not close it) and further computers.
// The Android picker is a bottom sheet; this fails while the control still opens Alert.alert.
it("lists every computer in an Android sheet that Back and the backdrop close without choosing", async () => {
  fixture.platform = "android";
  fixture.extraDevices = ["Mac Studio", "Windows PC"].map((name, i) => ({
    deviceId: `pc${i}`, name, platform: "win32", remoteControlEnabled: true,
  }));
  await act(async () => root.render(createElement(PluginsScreen)));
  const buttons = () => [...element.querySelectorAll("button")];
  // The directory's computer control shows the current choice as its whole label.
  const control = () => buttons().find((b) => !b.dataset.testid
    && ["plugins.allComputers", "Windows PC"].includes(b.textContent ?? ""))!;
  const options = () => buttons().filter((b) => b.dataset.testid?.startsWith("plugins.computer."))
    .map((b) => [b.textContent, b.getAttribute("aria-pressed")]);
  for (const close of ["onRequestClose", "onBackdropPress"]) {
    await act(async () => control().click());
    expect(options()).toEqual([["plugins.allComputers", "true"], ["Mac", "false"],
      ["Mac Studio", "false"], ["Windows PC", "false"]]);
    await act(async () => fixture.props.get("sheet")[close]());
    expect(options()).toEqual([]);
    expect(element.textContent).toContain("Demo");
  }
  await act(async () => control().click());
  await act(async () => element.querySelector<HTMLButtonElement>('[data-testid="plugins.computer.pc1"]')!.click());
  expect(options()).toEqual([]);
  expect(control().textContent).toBe("Windows PC");
  // The Mac's plugin is filtered out once another computer is chosen.
  expect(element.textContent).not.toContain("Demo");
  expect(fixture.alert).not.toHaveBeenCalled();
});
it("keeps plugin task preferences on PC instead of mounting a mobile form", async () => {
  fixture.blocks = [{ id: "capabilities", data: { tasks: true } }];
  await openDetail();
  expect(fixture.props.get("detail").children).toBeUndefined();
  expect(fixture.props.get("detail").settingsOpen).toBe(false);
  expect(fixture.props.get("detail").row.item.ref.id).toBe("demo");
});
it("guards both task callbacks offline and disabled, including stale native callbacks", async () => {
  fixture.online = false;
  await openDetail();
  act(() => fixture.props.get("detail").onNewTask());
  act(() => fixture.props.get("detail").onChooseTask());
  expect(fixture.push).not.toHaveBeenCalled();
  expect(fixture.props.get("detail").model.canUseTasks).toBe(false);
  fixture.online = true;
  fixture.enabled = false;
  await act(async () => fixture.props.get("directory").onDetail(row()));
  act(() => fixture.props.get("detail").onNewTask());
  expect(fixture.push).not.toHaveBeenCalled();
  await act(async () => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail").model.canUseTasks).toBe(true);
});
it("shows a recoverable detail read failure and retries reads without issuing writes", async () => {
  fixture.read.mockRejectedValueOnce(new Error("disconnected"));
  await openDetail();
  expect(fixture.props.get("detail").model).toMatchObject({
    status: "loadFailed",
    statusAction: "retry",
  });
  await act(async () => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail").model.canUseTasks).toBe(true);
  expect(fixture.invoke).not.toHaveBeenCalled();
});

it("records a task usage entry but never a details-only visit", async () => {
  await openDetail();
  expect(fixture.setStored).not.toHaveBeenCalled();
  await act(async () => fixture.props.get("detail").onNewTask());
  expect(fixture.setStored).toHaveBeenCalledWith(
    "cindy.pluginRecent.v1.demo",
    JSON.stringify(["mac:plugin"]),
  );
});
it("really moves a used plugin above an earlier row and restores that order on remount", async () => {
  fixture.extraRows = [
    {
      ...row(),
      key: "mac:earlier",
      item: {
        ...row().item,
        ref: { ...row().item.ref, id: "earlier" },
        display: { title: "Earlier" },
      },
    },
  ];
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory").items.map((i: any) => i.key)).toEqual([
    "mac:earlier",
    "mac:plugin",
  ]);
  await act(async () => fixture.props.get("directory").onDetail(row()));
  act(() => fixture.props.get("header").onBack());
  expect(fixture.props.get("directory").items[0].key).toBe("mac:earlier");
  await act(async () => fixture.props.get("directory").onDetail(row()));
  await act(async () => fixture.props.get("detail").onNewTask());
  act(() => fixture.props.get("header").onBack());
  expect(fixture.props.get("directory").items.map((i: any) => i.key)).toEqual([
    "mac:plugin",
    "mac:earlier",
  ]);
  act(() => root.render(null));
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory").items[0].key).toBe("mac:plugin");
});

it("shows a failed computer lookup as an error, suppressing misleading sort notices", async () => {
  fixture.devicesFailed = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory")).toMatchObject({
    targets: [],
    error: true,
    loading: false,
  });
});
// Regression: a legacy computer's missing collection hid an empty, healthy US Host.
// Unit: real PluginsScreen entry; three targets, one failed old peer and one empty healthy peer.
// The old-peer notice must name the selected computer without offering a retry.
it("shows the selected computer's empty plugin list despite another computer's unsupported channel", async () => {
  fixture.extraDevices = [
    { deviceId: "cloud", name: "Cloud", platform: "linux", remoteControlEnabled: true },
    { deviceId: "old", name: "Old", platform: "linux", remoteControlEnabled: true },
  ];
  fixture.listHasRows = false;
  fixture.listError = "[CHANNEL_NOT_ALLOWED] channel 'maker:remote-resources:list' not allowed remotely";
  fixture.listFailedDeviceIds = ["old"];
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory")).toMatchObject({ error: true, errorMessage: "plugins.partialListUnavailable" });
  await act(async () => fixture.props.get("directory").onDeviceChange("cloud"));
  expect(fixture.props.get("directory")).toMatchObject({ deviceId: "cloud", items: [], error: false });
  await act(async () => fixture.props.get("directory").onDeviceChange("old"));
  expect(fixture.props.get("directory")).toMatchObject({
    error: true, errorMessage: "plugins.updateComputer: Old", retryable: false,
  });
  fixture.platform = "android";
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).toContain("plugins.updateComputer: Old");
  expect(element.textContent).not.toContain("plugins.detail.action.retry");
});
it("keeps the shared no-host message as an empty state when the computer lookup succeeds", async () => {
  fixture.devicesAbsent = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("directory")).toMatchObject({
    targets: [],
    items: [],
    error: false,
    loading: false,
  });
});

it("guides setup to PC without opening configuration or creating a task", async () => {
  fixture.blocks = [
    {
      id: "capabilities",
      data: {
        usage: {
          taskUsable: true,
          hasSettings: true,
          approvalRequired: false,
          builtin: false,
          retired: false,
          setup: {
            state: "required",
            missing: ["Calendar account"],
            expired: [],
          },
        },
      },
    },
  ];
  await openDetail();
  const detail = fixture.props.get("detail");
  expect(detail.model.status).toBe("setupRequired");
  expect(detail.model.canUseTasks).toBe(true);
  expect(detail.children).toBeUndefined();
  await act(async () => detail.onResolveStatus());
  expect(fixture.alert).toHaveBeenCalledWith("plugins.detail.computerSettings");
  expect(fixture.push).not.toHaveBeenCalled();
  expect(fixture.invoke).not.toHaveBeenCalled();
});

it("records recent use when choosing an existing task", async () => {
  await openDetail();
  await act(async () => fixture.props.get("detail").onChooseTask());
  await act(async () =>
    fixture.props.get("taskPicker").onSelect("existing-task"),
  );
  expect(fixture.push).toHaveBeenCalledWith(
    expect.objectContaining({
      pathname: "/sessions/[sessionId]",
      params: expect.objectContaining({
        sessionId: "existing-task",
        deviceId: "mac",
      }),
    }),
  );
  expect(fixture.setStored).toHaveBeenCalledWith(
    "cindy.pluginRecent.v1.demo",
    JSON.stringify(["mac:plugin"]),
  );
});

// Management UI integration: the real screen must bind actions to the selected Host/instance,
// discard late native confirmations and expose only negotiated original-settings support.
// Existing controller tests cover wire validation; these unit cases cover the missing UI wiring.
function managedScreen() {
  const plugin = {
    instanceKey: "demo",
    namespace: null,
    enabled: true,
    manifest: { id: "demo", name: "Demo", version: "1" },
    approval: {
      state: "approved",
      revision: "12345678-1234-4123-8123-123456789abc",
    },
  };
  const market = {
    pluginId: "market/demo",
    ghostId: "demo",
    namespace: null,
    name: "Demo",
    releaseId: "r2",
    version: "2",
    sourceType: "server",
    installState: "update-available",
    manifest: { ...plugin.manifest, version: "2" },
  };
  const snapshot = {
    version: 1,
    settingsPage: true,
    ghosts: [plugin],
    market: { items: [market], unavailableCustomSourceNames: [] },
  };
  const controller = {
    uninstall: vi.fn(),
    install: vi.fn(),
    refresh: vi.fn().mockResolvedValue(undefined),
    getState: () => fixture.management.state,
  };
  fixture.management = {
    state: {
      capability: "supported",
      snapshot,
      online: true,
      busy: false,
      outcome: "idle",
    },
    controller,
  };
  fixture.marketRead.mockResolvedValue(market);
  return { plugin, market, snapshot, controller };
}
it("binds update and uninstall to the selected physical installation", async () => {
  const { plugin, market, controller } = managedScreen();
  await openDetail();
  const menu = fixture.props.get("header").rightToolbar.props;
  expect(menu.nativeToolbar).toBe(true);
  expect(fixture.props.get("header").right).toBeUndefined();
  expect(menu.actions.map((a: any) => a.id)).toEqual(["update", "uninstall"]);
  await act(async () => menu.onAction("update"));
  expect(controller.install).toHaveBeenCalledWith(market, plugin);
  await act(async () => menu.onAction("uninstall"));
  const buttons = fixture.alert.mock.calls.at(-1)![2];
  expect(controller.uninstall).not.toHaveBeenCalled();
  await act(async () => buttons[1].onPress());
  expect(controller.uninstall).toHaveBeenCalledWith(plugin);
  expect(fixture.props.get("managementScope")[0]).toBe("mac");
});
// Preflight can fail before an operation ID exists; the removed status strip must not swallow that failure.
it.each(["update", "uninstall"])("reports %s preflight failure without an operation ID", async (action) => {
  const { controller } = managedScreen();
  controller[action === "update" ? "install" : "uninstall"].mockImplementation(async () => {
    fixture.management.state = { ...fixture.management.state, outcome: "failed", operationId: null, errorCode: "PLUGIN_INSTALL_CHANGED" };
  });
  await openDetail();
  await act(async () => fixture.props.get("header").rightToolbar.props.onAction(action));
  if (action === "uninstall") await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
  expect(fixture.alert).toHaveBeenCalledWith("plugins.notice.title.managementFailed");
});
it("discards an uninstall confirmation after navigating to another plugin", async () => {
  const { controller } = managedScreen();
  await openDetail();
  act(() => fixture.props.get("header").rightToolbar.props.onAction("uninstall"));
  const confirm = fixture.alert.mock.calls.at(-1)![2][1].onPress;
  await act(async () =>
    fixture.props
      .get("directory")
      .onDetail({
        ...row(),
        key: "mac:other",
        item: { ...row().item, ref: { ...row().item.ref, id: "other" } },
      }),
  );
  await act(async () => confirm());
  expect(controller.uninstall).not.toHaveBeenCalled();
});
it("requires an explicit review when the release changed before installing", async () => {
  const { market, controller } = managedScreen();
  fixture.marketRead.mockResolvedValue({ ...market, releaseId: "r3" });
  await openDetail();
  await act(async () =>
    fixture.props.get("header").rightToolbar.props.onAction("update"),
  );
  expect(controller.install).not.toHaveBeenCalled();
  expect(controller.refresh).toHaveBeenCalled();
  expect(fixture.alert).toHaveBeenCalledWith(
    "plugins.management.releaseChanged",
  );
});
it("mounts original settings with Host approval and retains the old-Host fallback", async () => {
  const { snapshot } = managedScreen();
  fixture.blocks = [
    {
      id: "capabilities",
      primitive: "plugin-capabilities",
      data: {
        usage: {
          taskUsable: true,
          hasSettings: true,
          approvalRequired: false,
          builtin: false,
          retired: false,
          setup: { state: "ready", missing: [], expired: [] },
          configuration: { items: [], alternatives: [] },
        },
      },
    },
  ];
  await openDetail();
  expect(fixture.props.get("originalSettings").identity).toEqual({
    deviceId: "mac",
    instanceId: "demo",
    expectedInstalledApproval: "approved:12345678-1234-4123-8123-123456789abc",
  });
  snapshot.settingsPage = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("detail").settingsContent).toBeUndefined();
});
// PR #10879: the remote model component had no production caller. Exercise the real
// screen and Host settings component; only transport/catalog and picker visuals are leaves.
// Minimum input: a task-capable Host and one shared model. tier: unit.
it.each([
  { tasks: true, remoteRoutes: true },
  { tasks: true, remoteRoutes: false },
  { tasks: false, remoteRoutes: false },
])("opens and saves the Host task model with tasks=$tasks remoteRoutes=$remoteRoutes", async ({ tasks, remoteRoutes }) => {
  managedScreen();
  fixture.blocks = [{ id: "capabilities", primitive: "plugin-capabilities", data: { tasks } }];
  const preferences = { revision: "tasks-1", config: {}, permissionModes: ["ask"],
    defaultPermissionMode: "ask", ...(remoteRoutes ? { remoteRoutes: true } : {}) };
  fixture.invoke.mockImplementation(async (_invoke, device, plugin, action, input) => {
    expect([device, plugin]).toEqual(["mac", "demo"]);
    if (action === "task-settings:get") return preferences;
    if (action === "task-settings:set") return { ...preferences, revision: "tasks-2", config: input.model };
  });
  await openDetail();
  const modelButton = [...element.querySelectorAll("button")].find(button => button.textContent?.includes("plugins.taskModel"));
  if (!tasks) {
    expect(modelButton).toBeUndefined();
    expect(fixture.invoke).not.toHaveBeenCalled();
    return;
  }
  expect(modelButton).toBeDefined();
  await act(async () => modelButton!.click());
  const picker = fixture.props.get("taskModelPicker");
  expect(picker.visible).toBe(true);
  if (remoteRoutes) expect(picker.unified.remote.hostDeviceId).toBe("mac");
  else expect(picker.unified.remote).toBeUndefined();
  const choice = { agent: "codex", providerId: remoteRoutes ? "shared-provider" : "host-provider",
    modelId: remoteRoutes ? "shared-model" : "host-model", effort: "high", fast: false };
  await act(async () => picker.unified.onSelect(choice, remoteRoutes ? { deviceId: "share:abc" } : undefined));
  expect(fixture.invoke).toHaveBeenCalledWith(expect.any(Function), "mac", "demo", "task-settings:set", {
    expectedRevision: "tasks-1",
    model: { agentKind: "codex", providerId: choice.providerId, model: choice.modelId,
      ...(remoteRoutes ? { agentDeviceId: "share:abc" } : {}), effort: "high", fastMode: false },
  });
  expect(fixture.props.get("taskModelPicker").visible).toBe(false);
  if (remoteRoutes) expect(element.textContent).toContain("plugins.remoteQuickAnswerHint");
  const originalMounts = fixture.originalSettingsMounts;
  fixture.management.state.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).not.toContain("plugins.taskModel");
  expect(fixture.originalSettingsMounts).toBe(originalMounts);
  fixture.management.state.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).toContain("plugins.taskModel");
  expect(fixture.originalSettingsMounts).toBe(originalMounts);
  fixture.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).not.toContain("plugins.taskModel");
  const calls = fixture.invoke.mock.calls.length;
  expect(await picker.unified.onSelect({ agent: "codex", providerId: "shared-provider",
    modelId: "shared-model", effort: "high", fast: false }, { deviceId: "share:abc" })).toBe(false);
  expect(fixture.invoke).toHaveBeenCalledTimes(calls);
});
// Tier: unit. The same plugin/model exists on both computers. Persist the actual
// settings request and remount the screen to verify source-sensitive readback.
it("saves a shared plugin engine and restores it after reopening task settings", async () => {
  managedScreen();
  fixture.catalogAccountId = "demo";
  fixture.blocks = [{ id: "capabilities", primitive: "plugin-capabilities", data: { tasks: true } }];
  const engine = { key: "demo:engine", providerId: "acp-plugin:demo:engine", name: "Engine",
    availability: { state: "available" }, models: [{ id: "model", displayName: "Local model", efforts: [] }] };
  fixture.maker.listPluginEngines.mockResolvedValue([engine]);
  fixture.wire.mockImplementation(async (host, channel, [query]) => {
    if (host !== "mac" || channel !== "maker:model-catalog:read") return;
    if (query.op === "locations") return { locations: [{ agentDeviceId: "share:abc", name: "Shared" }] };
    if (query.agentDeviceId === "share:abc") return [{ ...engine,
      remoteUse: { supported: true, enabled: true }, models: [{ id: "model", displayName: "Shared model", efforts: [] }] }];
  });
  let preferences = { revision: "tasks-1", config: {}, remoteRoutes: true, permissionModes: ["ask"], defaultPermissionMode: "ask" };
  fixture.invoke.mockImplementation(async (_invoke, _device, _plugin, action, input) => {
    if (action === "task-settings:set") preferences = { ...preferences, revision: "tasks-2", config: input.model };
    return preferences;
  });
  await openDetail();
  const openPicker = () => act(async () => {
    [...element.querySelectorAll("button")].find(button => button.textContent?.includes("plugins.taskModel"))!.click();
  });
  await openPicker();
  const options = () => fixture.props.get("taskModelPicker").unified.pluginEngines;
  const shared = options().engines.find((item: any) => item.deviceId === "share:abc");
  expect(shared).toBeDefined();
  await act(async () => options().onSelect({ providerId: shared.providerId, modelId: "model", deviceId: shared.deviceId }));
  expect(preferences.config).toEqual({ agentKind: "acp", providerId: engine.providerId, model: "model",
    agentDeviceId: "share:abc", fastMode: false });
  fixture.management.state.online = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  fixture.management.state.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).toContain("Shared model");
  await openPicker();
  expect(options().active).toMatchObject({ providerId: engine.providerId, modelId: "model", deviceId: "share:abc" });
  await act(async () => options().onSelect({ providerId: engine.providerId, modelId: "model" }));
  expect(preferences.config).toMatchObject({ agentDeviceId: null });
});
// Production screen → hook → controller → client. Transport and visual leaves remain isolated.
function realManagementHost() {
  const { plugin, market, snapshot } = managedScreen();
  Object.assign(plugin.manifest, { schemaVersion: 3 });
  Object.assign(market, { description: null, author: null, scope: "public", organizationId: null,
    defaultInstall: false, publishedAt: "", icon: null, enabled: true, sourceMarketName: null });
  Object.assign(market.manifest, { schemaVersion: 3 });
  Object.assign(snapshot.market, { unavailableReason: null, customSourceNames: [] });
  fixture.realManagement = true;
  fixture.wire.mockImplementation(async (_host, channel, args, options) => {
    options?.preSend?.();
    if (channel.endsWith(":manifest")) return { collections: [{ id: "plugins", actions: [{ id: "management:snapshot" }] }] };
    const request = args[0];
    if (request.actionId === "management:snapshot") return { result: snapshot };
    if (request.actionId === "management:market-detail") return { result: market };
    throw new Error("Unexpected action " + request.actionId);
  });
  return { plugin, market, snapshot };
}
it("rejects a delayed native menu after changing selection through the real hook", async () => {
  realManagementHost();
  await openDetail();
  const menu = fixture.props.get("header").rightToolbar.props;
  await act(async () => fixture.props.get("directory").onDetail({ ...row(), key: "mac:other",
    item: { ...row().item, ref: { ...row().item.ref, id: "other" } } }));
  await act(async () => menu.onAction("uninstall"));
  expect(fixture.alert).not.toHaveBeenCalled();
  expect(fixture.wire.mock.calls.some((call) => call[2]?.[0]?.actionId === "management:begin")).toBe(false);
});
it("keeps a successful write unconfirmed when production snapshot readback fails", async () => {
  realManagementHost();
  const readHost = fixture.wire.getMockImplementation()!;
  let completed = false;
  fixture.wire.mockImplementation(async (...args) => {
    const request = args[2]?.[0];
    if (request?.actionId === "management:begin") {
      args[3]?.preSend?.();
      completed = true;
      return { result: { operationId: request.input.operationId, phase: "succeeded" } };
    }
    if (completed && request?.actionId === "management:snapshot") throw new Error("READ_FAILED");
    return readHost(...args);
  });
  await openDetail();
  await act(async () => fixture.props.get("header").rightToolbar.props.onAction("uninstall"));
  await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
  expect(completed).toBe(true);
  expect(fixture.read).toHaveBeenCalledTimes(1);
  expect(fixture.props.get("detail").row.item.ref.id).toBe("demo");
  expect(fixture.props.get("header").rightToolbar.props.actions.every((action: any) => action.disabled)).toBe(true);
});

it("isolates Host and selection changes during render before effects publish new facts", async () => {
  const { plugin } = realManagementHost();
  const renders: any[] = [];
  function Probe({ host, selection }: { host: string; selection: string }) {
    const binding = usePluginManagement(host, true, true, selection);
    renders.push({ host, selection, ...binding });
    return null;
  }
  await act(async () => root.render(createElement(Probe, { host: "mac", selection: "same-instance" })));
  const oldController = renders.at(-1).controller;
  const start = renders.length;
  await act(async () => root.render(createElement(Probe, { host: "other-mac", selection: "same-instance" })));
  expect(renders[start]).toMatchObject({ state: null, controller: null });
  await act(async () => oldController.uninstall(plugin));
  expect(fixture.wire.mock.calls.some((call) => call[2]?.[0]?.actionId === "management:begin")).toBe(false);
  const next = renders.length;
  await act(async () => root.render(createElement(Probe, { host: "other-mac", selection: "other-instance" })));
  expect(renders[next]).toMatchObject({ state: null, controller: null });
  const account = renders.length;
  fixture.accountGeneration += 1;
  await act(async () => root.render(createElement(Probe, { host: "other-mac", selection: "other-instance" })));
  expect(renders[account]).toMatchObject({ state: null, controller: null });
});


it.each(["required", "unknown"] as const)("allows %s configuration plugins to start and choose tasks without claiming configuration is ready", async (assessment) => {
  fixture.blocks = [{ id: "capabilities", data: { usage: {
    taskUsable: true, hasSettings: true, approvalRequired: false, builtin: false, retired: false,
    setup: { state: assessment, missing: ["Account"], expired: [] },
  } } }];
  await openDetail();
  const detail = fixture.props.get("detail");
  expect(detail.model.status).toBe(assessment === "unknown" ? "setupUnknown" : "setupRequired");
  expect(detail.model.missing).toEqual(["Account"]);
  await act(async () => detail.onNewTask());
  expect(fixture.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/sessions/new" }));
  await act(async () => detail.onChooseTask());
  await act(async () => fixture.props.get("taskPicker").onSelect("pending-setup-task"));
  expect(fixture.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: "/sessions/[sessionId]", params: expect.objectContaining({ sessionId: "pending-setup-task" }) }));
});

it("keeps recovery navigation and reads available during pending management while retaining local locks", async () => {
  fixture.management = { state: { outcome: "unknown", busy: false, capability: "supported", online: false, snapshot: null }, controller: null };
  fixture.online = false;
  await openDetail();
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: false });
  act(() => fixture.props.get("detail").onResolveStatus());
  expect(fixture.push).toHaveBeenCalledWith("/devices/manage");
  fixture.management.state.outcome = "running";
  fixture.online = true;
  fixture.read.mockRejectedValueOnce(new Error("READ_FAILED"));
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: false, model: { status: "loadFailed" } });
  let finish!: (resource: any) => void;
  fixture.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  act(() => fixture.props.get("detail").onResolveStatus());
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: true });
  await act(async () => finish({ ...row().item, blocks: [] }));
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: false });
  expect(fixture.invoke).not.toHaveBeenCalled();
  fixture.management = { state: null, controller: null };
  await act(async () => root.render(createElement(PluginsScreen)));
  let reject!: (error: Error) => void;
  fixture.invoke.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  act(() => fixture.props.get("detail").onEnabledChange(false));
  expect(fixture.props.get("detail")).toMatchObject({ busy: true, statusRecoveryBusy: true });
  await act(async () => reject(new Error("WRITE_FAILED")));
});


it("silently reads uncertain configuration once without clearing the detail or replacing its form identity", async () => {
  fixture.blocks = [{ id: "capabilities", primitive: "plugin-capabilities", data: { usage: { taskUsable: true, hasSettings: true, builtin: false, retired: false, approvalRequired: false, setup: { state: "unknown", missing: [], expired: [] } } } }];
  await openDetail();
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.props.get("detail")).toMatchObject({ model: { status: "setupUnknown" }, busy: false });
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.alert).not.toHaveBeenCalled();
  expect(fixture.invoke).not.toHaveBeenCalled();
});


// A failed managed install arrives as a receipt. Keep the existing one-time alert
// and give only the two recognized uninstall states the matching recovery copy.
it.each([
  [null, []],
  ["GHOST_REINSTALL_CLEANUP_PENDING", ["plugins.reinstallCleanupPending"]],
  ["GHOST_REINSTALL_STARTUP_CLEANUP_PENDING", ["plugins.reinstallStartupCleanupPending"]],
] as const)("reports a failed operation with %s once", async (errorCode, details) => {
  fixture.management = { state: { outcome: "failed", operationId: "failed-once", busy: false, capability: "supported", online: true, snapshot: null, errorCode }, controller: null };
  await openDetail();
  expect(fixture.alert).toHaveBeenCalledWith("plugins.notice.title.managementFailed", ...details);
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.alert).toHaveBeenCalledTimes(1);
  expect(fixture.invoke).not.toHaveBeenCalled();
});


it.each(["ios", "android"])("removes only the %s plugin-list plus while retaining device selection and detail management", async (platform) => {
  fixture.platform = platform;
  managedScreen();
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get("header").right).toBeUndefined();
  expect(fixture.props.get("header").rightToolbar).toBeUndefined();
  if (platform === "ios") {
    expect(fixture.props.get("directory").targets).toBeDefined();
    await act(async () => fixture.props.get("directory").onDetail(row()));
  } else await act(async () => fixture.props.get("pressable.plugins.detailsFor").onPress());
  const header = fixture.props.get("header");
  const menu = platform === "ios" ? header.rightToolbar : header.right;
  expect(menu.props.actions.some((action: any) => action.id === "uninstall")).toBe(true);
});

// #12575: the roster can include a computer that yielded no list and no error.
it("only shows the Android empty directory after the selected computer replies", async () => {
  fixture.platform = "android";
  fixture.online = false;
  fixture.listHasRows = false;
  await act(async () => root.render(createElement(PluginsScreen)));
  const selectComputer = [...element.querySelectorAll("button")].find(
    (button) => button.textContent === "plugins.allComputers",
  );
  await act(async () => selectComputer!.click());
  await act(async () => element.querySelector<HTMLButtonElement>('[data-testid="plugins.computer.mac"]')!.click());
  expect(element.textContent).toContain("Mac");
  expect(element.textContent).toContain("plugins.listLoadFailed");
  expect(element.textContent).not.toContain("plugins.noPlugins");

  fixture.online = true;
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(element.textContent).toContain("plugins.noPlugins");
  expect(element.textContent).not.toContain("plugins.listLoadFailed");
});

it("refreshes an unknown management result using its original operation without replaying the write", async () => {
  realManagementHost();
  fixture.width = 900;
  const readHost = fixture.wire.getMockImplementation()!;
  fixture.wire.mockImplementation(async (...args) => {
    const request = args[2]?.[0];
    if (request?.actionId === "management:begin") throw new Error("CONNECTION_LOST");
    if (request?.actionId === "management:operation") return { result: { operationId: request.input.operationId, phase: "running" } };
    return readHost(...args);
  });
  await openDetail();
  await act(async () => fixture.props.get("header").rightToolbar.props.onAction("uninstall"));
  await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
  expect(fixture.props.get("detail").busy).toBe(true);
  await act(async () => fixture.props.get("directory").onRefresh());
  const requests = fixture.wire.mock.calls.map((call) => call[2]?.[0]);
  expect(requests.filter((request) => request?.actionId === "management:begin")).toHaveLength(1);
  expect(requests.filter((request) => request?.actionId === "management:operation").map((request) => request.input.operationId)).toEqual(["screen-operation"]);
});

// Narrow detail hides the directory refresh. Recovery must remain reachable while
// mutations/settings are blocked, and query the same operation rather than replay it.
it("checks an unknown operation from the phone detail and restores actions", async () => {
  realManagementHost();
  const readHost = fixture.wire.getMockImplementation()!;
  fixture.wire.mockImplementation(async (...args) => {
    const request = args[2]?.[0];
    if (request?.actionId === "management:begin") throw new Error("CONNECTION_LOST");
    if (request?.actionId === "management:operation") return { result: { operationId: request.input.operationId, phase: "succeeded" } };
    return readHost(...args);
  });
  await openDetail();
  await act(async () => fixture.props.get("header").rightToolbar.props.onAction("uninstall"));
  await act(async () => fixture.alert.mock.calls.at(-1)![2][1].onPress());
  const detail = fixture.props.get("detail");
  expect(detail.busy).toBe(true);
  expect(detail.managementNotice?.actions?.[0].disabled).toBe(false);
  await act(async () => detail.managementNotice.actions[0].onPress());
  const requests = fixture.wire.mock.calls.map((call) => call[2]?.[0]);
  expect(requests.filter((request) => request?.actionId === "management:begin")).toHaveLength(1);
  expect(requests.filter((request) => request?.actionId === "management:operation").map((request) => request.input.operationId)).toEqual(["screen-operation"]);
  expect(fixture.props.get("detail").managementNotice).toBeUndefined();
  expect(fixture.props.get("detail").busy).toBe(false);
});

/* 依据：同账号的任务提示与详情必须共用 Host 批准事实，稍后只隐藏主动提示。
 * 最小输入：带 ui 声明但缺批准的已装插件；tier: unit，渲染生产入口，不检查 JSX 源码。 */
it('offers UI consent in plugin details even when the Host has suppressed its task prompt', async () => {
  const { plugin, snapshot, controller } = managedScreen();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } } } });
  Object.assign(plugin, { uiPromptSuppressed: true });
  Object.assign(snapshot, { uiCapabilityApproval: true });
  const approveUi = vi.fn();
  Object.assign(controller, { approveUi });
  await openDetail();
  const notice = fixture.props.get('detail').uiApprovalNotice;
  expect(notice.title).toBe('plugins.uiApproval.title');
  await act(async () => notice.actions[0].onPress());
  expect(approveUi).toHaveBeenCalledWith(plugin);
  Object.assign(plugin, { uiCapabilityApproved: true });
  await act(async () => root.render(createElement(PluginsScreen)));
  expect(fixture.props.get('detail').uiApprovalNotice).toBeUndefined();
});
it('uses read-only guidance for an old Host rather than sending an unsupported page approval', async () => {
  const { plugin } = managedScreen();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } } } });
  await openDetail();
  expect(fixture.props.get('detail').uiApprovalNotice).toMatchObject({ detail: 'plugins.uiApproval.updateHost', actions: undefined });
});

it('uses Host deferral for the task prompt and skips shared-task and provider-share visitors', async () => {
  const { plugin, snapshot, controller } = managedScreen();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } } } });
  Object.assign(snapshot, { uiCapabilityApproval: true });
  const deferUi = vi.fn();
  Object.assign(controller, { deferUi });
  const props = { deviceId: 'mac', deviceName: 'Mac', active: true, online: true };
  await act(async () => root.render(createElement(PluginUiEnablePrompt, props)));
  const notice = fixture.props.get('plugins.uiApproval');
  expect(notice.actions).toHaveLength(2);
  await act(async () => notice.actions[1].onPress());
  expect(deferUi).toHaveBeenCalledWith(plugin);
  Object.assign(plugin, { uiPromptSuppressed: true });
  fixture.props.delete('plugins.uiApproval');
  await act(async () => root.render(createElement(PluginUiEnablePrompt, props)));
  expect(fixture.props.has('plugins.uiApproval')).toBe(false);
  for (const deviceId of [sharedTaskHostPeer('task', 'mac'), providerShareHostPeer('share', 'mac')]) {
    fixture.props.delete('managementScope');
    await act(async () => root.render(createElement(PluginUiEnablePrompt, { ...props, deviceId })));
    expect(fixture.props.has('managementScope')).toBe(false);
  }
});

/* 依据：另一个查看端选择稍后后，本端也隐藏提示；最小输入：plugins 失效推送；tier: unit。 */
it('refreshes task prompt suppression from the executing Host without storing a controller-local decision', async () => {
  const { plugin, snapshot } = realManagementHost();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } } } });
  Object.assign(snapshot, { uiCapabilityApproval: true });
  await act(async () => root.render(createElement(PluginUiEnablePrompt, {
    deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
  })));
  expect(fixture.props.has('plugins.uiApproval')).toBe(true);
  expect(fixture.subscribe).toHaveBeenCalledWith(expect.any(String), 'mac', ['sessions']);
  Object.assign(plugin, { uiPromptSuppressed: true });
  fixture.props.delete('plugins.uiApproval');
  await act(async () => { fixture.resourceListeners.forEach((listener) => listener('mac', { collectionId: 'plugins' })); });
  expect(fixture.props.has('plugins.uiApproval')).toBe(false);
});

// PR #10206 P2, adapted from independent acceptance: real prompt → hook →
// controller/client/shared reader, only wire and visual leaves are substituted.
// Existing prompt tests used snapshots or an extra push, masking stale consent
// after a successful mutation. Unit: fake timers, no notification after readback.
function lightweightPromptHost(change: 'defer-ui' | 'approve-ui' | 'uninstall' | 'disable', delayed = false) {
  const { plugin, snapshot } = realManagementHost();
  Object.assign(plugin.manifest, { tools: [{ name: 'open' }], mcpApps: {
    ui: { resources: [{ uri: 'ui://form', file: 'ui/form.html' }], tools: { open: { resourceUri: 'ui://form' } } },
  } });
  Object.assign(snapshot, { uiCapabilityApproval: true });
  const item = { instanceKey: plugin.instanceKey, name: plugin.manifest.name,
    approvalToken: 'approved:12345678-1234-4123-8123-123456789abc' };
  let currentItem = item, snapshotReads = 0;
  let release!: (value: unknown) => void;
  const readback = new Promise(resolve => { release = resolve; });
  fixture.wire.mockImplementation(async (_id, channel, args, opts) => {
    opts?.preSend?.();
    if (channel.endsWith(':manifest')) return { collections: [{ id: 'plugins', actions: [
      { id: 'management:snapshot' }, { id: 'management:ui-consent' },
    ] }] };
    const request = args[0];
    if (request.actionId === 'management:ui-consent') return { result: { version: 1, uiCapabilityApproval: true, item: currentItem } };
    if (request.actionId === 'management:snapshot') {
      if (++snapshotReads === 2 && delayed) return readback;
      return { result: snapshot };
    }
    if (request.actionId === 'management:begin') {
      expect(request.input.kind).toBe(change);
      if (change === 'defer-ui') Object.assign(plugin, { uiPromptSuppressed: true });
      if (change === 'approve-ui') Object.assign(plugin, { uiCapabilityApproved: true });
      if (change === 'uninstall') snapshot.ghosts = [];
      if (change === 'disable') plugin.enabled = false;
      return { result: { operationId: request.input.operationId, phase: 'succeeded' } };
    }
    throw new Error('Unexpected ' + request.actionId);
  });
  fixture.promptReads = createPluginPromptReads(fixture.wire, () => true);
  return { plugin, snapshot,
    release: () => release({ result: snapshot }),
    newerItem: () => { currentItem = { ...item, instanceKey: 'other-plugin', name: 'New pending plugin' }; return currentItem; },
  };
}
it.each(['defer-ui', 'approve-ui', 'uninstall', 'disable'] as const)(
  'fresh full readback hides an older lightweight prompt after %s without a push', async change => {
    vi.useFakeTimers();
    const h = lightweightPromptHost(change);
    const container = document.createElement('div'); const localRoot = createRoot(container);
    try {
      await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
        deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
      })));
      expect(container.textContent).toContain('plugins.uiApproval.title');
      expect(fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:snapshot')).toHaveLength(0);
      await act(async () => {
        if (change === 'uninstall') await fixture.props.get('observedManagement').controller.uninstall(h.plugin);
        else if (change === 'disable') await fixture.props.get('observedManagement').controller.setEnabled(h.plugin, false);
        else fixture.props.get('plugins.uiApproval').actions[change === 'defer-ui' ? 1 : 0].onPress();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fixture.props.get('observedManagement').state.outcome).toBe('succeeded');
      const actions = fixture.wire.mock.calls.map(c => c[2]?.[0]?.actionId);
      expect(actions.filter(a => a === 'management:begin')).toHaveLength(1);
      expect(actions.filter(a => a === 'management:snapshot')).toHaveLength(2);
      expect(container.textContent).not.toContain('plugins.uiApproval.title');
      // A later lightweight read must supersede the completed full readback.
      const newer = h.newerItem();
      await act(async () => {
        fixture.resourceListeners.forEach(listener => listener('mac', { collectionId: 'plugins' }));
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(container.textContent).toContain('plugins.uiApproval.title');
      expect(fixture.props.get('observedManagement').state.uiConsent?.item).toEqual(newer);
      expect(fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:snapshot')).toHaveLength(2);
    } finally {
      act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers();
    }
  },
);
it('a newer lightweight prompt wins over a late full readback response', async () => {
  vi.useFakeTimers();
  const h = lightweightPromptHost('defer-ui', true);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    await act(async () => {
      fixture.props.get('plugins.uiApproval').actions[1].onPress();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:snapshot')).toHaveLength(2);
    const newer = h.newerItem();
    await act(async () => {
      fixture.resourceListeners.forEach(listener => listener('mac', { collectionId: 'plugins' }));
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(fixture.props.get('observedManagement').state.uiConsent?.item).toEqual(newer);
    await act(async () => { h.release(); await vi.advanceTimersByTimeAsync(0); });
    expect(container.textContent).toContain('plugins.uiApproval.title');
    expect(fixture.props.get('observedManagement').state.uiConsent?.item).toEqual(newer);
  } finally {
    act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers();
  }
});

// PR #10206: a committed consent receipt is sufficient to consume that prompt,
// even when readback fails. Earlier tests required successful readback. Unit:
// real prompt/hook/controller/client/reader, controlled wire and fake timers.
function consentReceiptHost(action: 'defer-ui' | 'approve-ui', running = false) {
  const h = lightweightPromptHost(action);
  const normal = fixture.wire.getMockImplementation()!;
  const originalItem = { instanceKey: h.plugin.instanceKey, name: h.plugin.manifest.name,
    approvalToken: 'approved:12345678-1234-4123-8123-123456789abc' };
  let item = originalItem, fullReads = 0;
  let finish!: (value: unknown) => void, failReadback!: (error: Error) => void, completeReadback!: (value: unknown) => void;
  const begin = new Promise(resolve => { finish = resolve; });
  const readback = new Promise((resolve, reject) => { completeReadback = resolve; failReadback = reject; });
  let delayedConsent: Promise<unknown> | undefined;
  fixture.wire.mockImplementation(async (id, channel, args, options) => {
    options?.preSend?.();
    const request = args?.[0];
    if (request?.actionId === 'management:ui-consent') {
      const response = { result: { version: 1, uiCapabilityApproval: true, item } };
      if (delayedConsent) { const gate = delayedConsent; delayedConsent = undefined; await gate; }
      return response;
    }
    if (request?.actionId === 'management:snapshot' && ++fullReads > 1) return readback;
    if (request?.actionId === 'management:begin') {
      expect(request.input.kind).toBe(action);
      return running ? { result: { operationId: 'screen-operation', phase: 'running' } } : begin;
    }
    if (request?.actionId === 'management:operation') return begin;
    return normal(id, channel, args, options);
  });
  const refresh = async () => act(async () => {
    fixture.resourceListeners.forEach(listener => listener('mac', { collectionId: 'plugins' }));
    await vi.advanceTimersByTimeAsync(250);
  });
  return { ...h, originalItem, refresh,
    show: (next: typeof item) => { item = next; },
    finish: async (phase: 'succeeded' | 'failed' | 'cancelled') => act(async () => {
      finish({ result: { operationId: 'screen-operation', phase } });
      if (running) void fixture.props.get('observedManagement').controller.reconcile();
      await vi.advanceTimersByTimeAsync(0);
    }),
    failReadback: async () => act(async () => { failReadback(new Error('INVOKE_TIMEOUT')); await vi.advanceTimersByTimeAsync(0); }),
    completeReadback: async () => act(async () => {
      completeReadback({ result: { ...h.snapshot, ghosts: [{ ...h.plugin, uiPromptSuppressed: true }] } });
      await vi.advanceTimersByTimeAsync(0);
    }),
    delayConsent: () => {
      let release!: () => void;
      delayedConsent = new Promise<void>(resolve => { release = resolve; });
      return async () => act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    },
  };
}
it.each([
  ['defer-ui', 'succeeded', false], ['approve-ui', 'succeeded', false],
  ['defer-ui', 'succeeded', true], ['approve-ui', 'succeeded', true],
  ['defer-ui', 'failed', true], ['approve-ui', 'cancelled', true],
] as const)('consent receipt %s/%s handles failed readback (lightweight=%s)', async (action, phase, lightweight) => {
  vi.useFakeTimers();
  const h = consentReceiptHost(action, lightweight);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    expect(container.textContent).toContain('plugins.uiApproval.title');
    await act(async () => {
      fixture.props.get('plugins.uiApproval').actions[action === 'defer-ui' ? 1 : 0].onPress();
      await vi.advanceTimersByTimeAsync(0);
    });
    if (lightweight) await h.refresh();
    await h.finish(phase);
    // Inspect before readback settles: the receipt, not a later notification, hides it.
    expect(container.textContent.includes('plugins.uiApproval.title')).toBe(phase !== 'succeeded');
    await h.failReadback();
    expect(fixture.props.get('observedManagement').state).toMatchObject({ outcome: phase, errorCode: 'INVOKE_TIMEOUT' });
    expect(container.textContent.includes('plugins.uiApproval.title')).toBe(phase !== 'succeeded');
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
});
it.each(['other-instance', 'new-revision'] as const)('consent receipt leaves a different %s hint intact', async identity => {
  vi.useFakeTimers();
  const h = consentReceiptHost('defer-ui', true);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    await act(async () => { fixture.props.get('plugins.uiApproval').actions[1].onPress(); await vi.advanceTimersByTimeAsync(0); });
    const next = { ...h.originalItem, ...(identity === 'other-instance'
      ? { instanceKey: '_ns__other__demo' }
      : { approvalToken: 'approved:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }) };
    h.show(next); await h.refresh();
    await h.finish('succeeded'); await h.failReadback();
    expect(fixture.props.get('observedManagement').state).toMatchObject({ outcome: 'succeeded', errorCode: 'INVOKE_TIMEOUT' });
    expect(container.textContent).toContain('plugins.uiApproval.title');
    expect(fixture.props.get('observedManagement').state.uiConsent.item).toEqual(next);
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
});
it('consent receipt fences an older in-flight hint but allows a later lightweight read', async () => {
  vi.useFakeTimers();
  const h = consentReceiptHost('defer-ui', true);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    await act(async () => { fixture.props.get('plugins.uiApproval').actions[1].onPress(); await vi.advanceTimersByTimeAsync(0); });
    const releaseOld = h.delayConsent(); await h.refresh();
    await h.finish('succeeded'); await h.failReadback();
    // The queued old request returns its pre-success item, even though the Host
    // has no more pending item for this revision. No fresh notification is sent.
    await releaseOld();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(container.textContent).not.toContain('plugins.uiApproval.title');
    const newer = { ...h.originalItem, approvalToken: 'approved:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
    h.show(newer); await h.refresh();
    expect(container.textContent).toContain('plugins.uiApproval.title');
    expect(fixture.props.get('observedManagement').state.uiConsent.item).toEqual(newer);
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
});

// PR #10206 R5: an operation-time notification can discover a different pending
// revision. A failed newer full readback must not discard that already-requested
// result; successful readback still wins. Unit, real prompt chain, fake clock.
it.each([
  ['other-instance', false], ['new-revision', false], ['consumed', false],
  ['other-instance', true], ['new-revision', true], ['consumed', true],
] as const)('failed readback recovers the displaced %s hint (readback fails first=%s)', async (identity, failsFirst) => {
  vi.useFakeTimers();
  const h = consentReceiptHost('approve-ui', true);
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    await act(async () => { fixture.props.get('plugins.uiApproval').actions[0].onPress(); await vi.advanceTimersByTimeAsync(0); });
    const next = { ...h.originalItem, ...(identity === 'other-instance'
      ? { instanceKey: '_ns__other__demo' }
      : identity === 'new-revision' ? { approvalToken: 'approved:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } : {}) };
    h.show(next);
    const release = h.delayConsent(); await h.refresh();
    await h.finish('succeeded');
    if (failsFirst) await h.failReadback();
    await release();
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    if (!failsFirst) {
      expect(container.textContent).not.toContain('plugins.uiApproval.title');
      await h.failReadback();
    }
    expect(fixture.props.get('observedManagement').state).toMatchObject({ outcome: 'succeeded', errorCode: 'INVOKE_TIMEOUT' });
    expect(container.textContent.includes('plugins.uiApproval.title')).toBe(identity !== 'consumed');
    if (identity !== 'consumed') expect(fixture.props.get('observedManagement').state.uiConsent.item).toEqual(next);
    // Success/readback invalidations already coalesce one shared follow-up to R1.
    // Recovering its result must not add any further state request or retry loop.
    const count = fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:ui-consent').length;
    expect(count).toBe(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(fixture.wire.mock.calls.filter(c => c[2]?.[0]?.actionId === 'management:ui-consent')).toHaveLength(count);
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
});

it.each(['full-success', 'newer-lightweight'] as const)(
  'displaced hint recovery does not override %s', async winner => {
    vi.useFakeTimers();
    const h = consentReceiptHost('approve-ui', true);
    const container = document.createElement('div'); const localRoot = createRoot(container);
    try {
      await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
        deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
      })));
      await act(async () => { fixture.props.get('plugins.uiApproval').actions[0].onPress(); await vi.advanceTimersByTimeAsync(0); });
      h.show({ ...h.originalItem, instanceKey: 'pending-b' });
      const release = h.delayConsent(); await h.refresh();
      await h.finish('succeeded'); await release();
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      if (winner === 'full-success') {
        await h.completeReadback();
        expect(container.textContent).not.toContain('plugins.uiApproval.title');
        expect(fixture.props.get('observedManagement').state.uiConsent).toBeNull();
      } else {
        const latest = { ...h.originalItem, instanceKey: 'pending-c' };
        h.show(latest); await h.refresh();
        await h.failReadback();
        expect(container.textContent).toContain('plugins.uiApproval.title');
        expect(fixture.props.get('observedManagement').state.uiConsent.item).toEqual(latest);
      }
    } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.useRealTimers(); }
  },
);

// PR #10206 R6, unit: the real prompt/client chain must tolerate additive compact
// item fields. Existing fixtures lacked a manifest field that collides with the
// full-plugin discriminator, hiding both actions before any approval request.
it('keeps compact consent actionable when the Host adds manifest and unknown item fields', async () => {
  vi.useFakeTimers();
  const { plugin } = lightweightPromptHost('approve-ui');
  const normal = fixture.wire.getMockImplementation()!;
  fixture.wire.mockImplementation(async (id, channel, args, options) => {
    const response = await normal(id, channel, args, options);
    if (args?.[0]?.actionId === 'management:ui-consent') return { ...response, result: {
      ...response.result, futureTopLevel: 'preserved', item: { ...response.result.item,
        manifest: { description: 'Additional Host metadata' }, futureItemField: { version: 2 },
      },
    } };
    return response;
  });
  const container = document.createElement('div'); const localRoot = createRoot(container);
  try {
    await act(async () => localRoot.render(createElement(PluginUiEnablePrompt, {
      deviceId: 'mac', deviceName: 'Mac', online: true, active: true,
    })));
    expect(container.textContent).toContain('plugins.uiApproval.title');
    const notice = fixture.props.get('plugins.uiApproval');
    expect(notice.actions.map((action: { label: string }) => action.label)).toEqual([
      'plugins.uiApproval.enable', 'plugins.uiApproval.later',
    ]);
    const { state, controller } = fixture.props.get('observedManagement');
    expect(state.uiConsent.futureTopLevel).toBe('preserved');
    const approve = vi.spyOn(controller, 'approveUiFromConsent'); // Calls through to production.
    await act(async () => { notice.actions[0].onPress(); await vi.advanceTimersByTimeAsync(0); });
    expect(approve).toHaveBeenCalledWith({ instanceKey: plugin.instanceKey, name: plugin.manifest.name,
      approvalToken: 'approved:12345678-1234-4123-8123-123456789abc' });
    const begins = fixture.wire.mock.calls.filter(call => call[2]?.[0]?.actionId === 'management:begin');
    expect(begins).toHaveLength(1);
    expect(begins[0][2][0]).toMatchObject({ resourceRef: { id: plugin.instanceKey }, input: {
      kind: 'approve-ui', expectedInstalledApproval: 'approved:12345678-1234-4123-8123-123456789abc', uiConsentVersion: 1,
    } });
    expect(fixture.props.get('observedManagement').state.outcome).toBe('succeeded');
  } finally { act(() => localRoot.unmount()); fixture.promptReads = null; vi.restoreAllMocks(); vi.useRealTimers(); }
});

// R7 unit: real visible-consumer effects + shared reader; global invalidations
// continue while screens are hidden. One visible consumer keeps refresh alive,
// zero consumers stop follow-ups and retain dirty state for the next visible read.
it.each(['hidden', 'background'] as const)('stops shared hint follow-ups with no active consumers (%s)', async mode => {
  vi.useFakeTimers();
  lightweightPromptHost('approve-ui');
  const normal = fixture.wire.getMockImplementation()!;
  const releases: Array<() => void> = [];
  let stateReads = 0, manifests = 0;
  fixture.wire.mockImplementation(async (id, channel, args, opts) => {
    if (channel.endsWith(':manifest')) manifests++;
    const response = await normal(id, channel, args, opts);
    if (args?.[0]?.actionId === 'management:ui-consent' && ++stateReads <= 2)
      await new Promise<void>(resolve => releases.push(resolve));
    return response;
  });
  const first = createRoot(document.createElement('div')), second = createRoot(document.createElement('div'));
  const prompt = (active: boolean) => createElement(PluginUiEnablePrompt, { deviceId: 'mac', deviceName: 'Mac', online: true, active });
  try {
    await act(async () => { first.render(prompt(true)); second.render(prompt(true)); await vi.advanceTimersByTimeAsync(0); });
    expect(stateReads).toBe(1);
    await act(async () => first.render(prompt(false)));
    fixture.promptReads!.invalidate('mac', {});
    await act(async () => { releases[0](); await vi.advanceTimersByTimeAsync(250); });
    expect(stateReads).toBe(2); // The second visible consumer still needs the queued refresh.
    fixture.promptReads!.invalidate('mac', {});
    if (mode === 'background') {
      // Leave during the already-scheduled follow-up debounce, before it sends.
      await act(async () => { releases[1](); await vi.advanceTimersByTimeAsync(0); });
    }
    await act(async () => {
      if (mode === 'hidden') second.render(prompt(false));
      else fixture.appStateListeners.forEach(listener => listener('background'));
    });
    fixture.promptReads!.invalidate('mac', {});
    await act(async () => { releases[1](); await vi.advanceTimersByTimeAsync(1000); });
    expect(stateReads).toBe(2);
    expect(manifests).toBe(2);
    await act(async () => {
      if (mode === 'hidden') second.render(prompt(true));
      else fixture.appStateListeners.forEach(listener => listener('active'));
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(stateReads).toBe(3);
    expect(manifests).toBe(3);
  } finally { act(() => { first.unmount(); second.unmount(); }); fixture.promptReads = null; vi.useRealTimers(); }
});
