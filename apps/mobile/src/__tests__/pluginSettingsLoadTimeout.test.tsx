// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PluginOriginalSettings } from "../plugins/PluginOriginalSettings";

const state = vi.hoisted(() => ({
  invoke: vi.fn(),
  web: undefined as any,
  inject: vi.fn(),
  notice: undefined as any,
  resources: [] as any[],
}));
const link = {
  connectionEpoch: 1,
  invoke: (...args: unknown[]) => state.invoke(...args),
};
vi.mock("react-native", async () => {
  const React = await import("react");
  return {
    View: ({ children }: { children: ReactNode }) => React.createElement("div", null, children),
    ActivityIndicator: ({ testID }: { testID?: string }) =>
      React.createElement("div", { "data-testid": testID, role: "progressbar" }),
    Alert: { alert: vi.fn() },
    AppState: {
      currentState: "active",
      addEventListener: () => ({ remove() {} }),
    },
    useWindowDimensions: () => ({ width: 390, height: 800, scale: 1, fontScale: 1 }),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  };
});
vi.mock("react-native-webview", () => ({
  default: forwardRef((props: Record<string, unknown>, ref) => {
    state.web = props;
    useImperativeHandle(ref, () => ({ injectJavaScript: state.inject }));
    return <div data-testid="settings-webview" />;
  }),
}));
vi.mock("expo-web-browser", () => ({ openBrowserAsync: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/theme", () => ({
  motionDuration: { fast: 100, spinnerCycle: 1000 },
  motionEasing: { out: [0, 0, 1, 1] },
  radius: { container: 12 },
  spacing: { sm: 8, md: 12, lg: 16 },
  useTheme: () => ({ mode: "light", colors: {} }),
}));
vi.mock("@/auth/AuthContext", () => ({ useAuth: () => ({ deviceId: "phone", accountGeneration: 1 }) }));
vi.mock("@/auth/authOwnerGeneration", () => ({
  getMobileAuthOwner: () => ({ accountKey: "owner" }),
  isMobileAuthOwnerCurrent: () => true,
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({ useDeviceLink: () => link }));
vi.mock("@/notifications/backgroundWork", () => ({ beginBackgroundWork: vi.fn() }));
vi.mock("../plugins/PluginDirectoryPicker", () => ({ PluginDirectoryPicker: () => null }));
vi.mock("../plugins/PluginNotice", async () => {
  const React = await import("react");
  return {
    PluginNotice: (props: any) => {
      state.notice = props;
      return React.createElement(
        "div",
        { "data-testid": props.testID },
        React.createElement("span", null, props.title),
        ...(props.actions ?? []).map((action: any) =>
          React.createElement(
            "button",
            { key: action.label, "data-testid": action.testID, disabled: action.disabled, onClick: action.onPress },
            action.label,
          ),
        ),
      );
    },
  };
});
vi.mock("../plugins/pluginOauthSession", () => ({
  openMobilePluginOauthSession: async () => ({
    request: vi.fn(async () => ({ events: [], notifications: [], confirms: [] })),
    dispose: vi.fn(),
  }),
}));
vi.mock("../plugins/pluginAuthorizationController", () => ({ runMobilePluginAuthorization: vi.fn() }));
vi.mock("../plugins/pluginOauthLoopbackNative", () => ({ receiveMobilePluginOauthLoopback: vi.fn() }));
vi.mock("../plugins/pluginOauthPlatformCrypto", () => ({ pluginOauthPlatformCrypto: {} }));
vi.mock("../plugins/pluginSettingsResources", () => ({
  preparePluginSettingsResources: vi.fn(async () => {
    const resource = { url: "http://127.0.0.1:1/__cindy/settings", close: vi.fn(async () => {}) };
    state.resources.push(resource);
    return resource;
  }),
}));

const identity = {
  deviceId: "computer",
  instanceId: "_ns__example__test",
  expectedInstalledApproval: "approval",
};
const document = {
  pageId: "page",
  pluginId: identity.instanceId,
  manifestId: "test",
  name: "Original",
  entry: "ui/settings.html",
  controllerAuthorization: true,
  files: [{ path: "ui/settings.html", size: 1, mime: "text/html" }],
};
const LOAD_TIMEOUT_MS = 30_000;

afterEach(() => {
  cleanup();
  state.invoke.mockReset();
  state.inject.mockClear();
  state.notice = undefined;
  state.web = undefined;
  state.resources = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("offers retry when original settings opening stalls and ignores the late response", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const first = Promise.withResolvers<unknown>();
  let opens = 0;
  state.invoke.mockImplementation(async (...args: any[]) => {
    args[3]?.preSend?.();
    if (++opens === 1) return first.promise;
    return { result: document };
  });
  const view = render(
    <PluginOriginalSettings identity={identity} active onNotice={vi.fn()} />,
  );
  await act(async () => {});
  expect(view.getByTestId("plugins.settingsLoading")).toBeTruthy();
  expect(view.queryByTestId("settings-webview")).toBeNull();

  await act(() => vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS));
  expect(view.queryByTestId("plugins.settingsLoading")).toBeNull();
  expect(view.getByText("plugins.notice.title.readFailed")).toBeTruthy();
  expect(view.getByTestId("plugins.settingsReload")).toBeTruthy();
  expect(view.queryByTestId("settings-webview")).toBeNull();

  await act(async () => {
    first.resolve({ result: document });
  });
  expect(view.queryByTestId("settings-webview")).toBeNull();
  expect(view.queryByTestId("plugins.settingsLoading")).toBeNull();

  await act(async () => {
    view.getByTestId("plugins.settingsReload").click();
  });
  await act(async () => {});
  expect(view.getByTestId("settings-webview")).toBeTruthy();
  expect(state.web.source.uri).toContain("http://127.0.0.1:1/__cindy/settings");
  await act(async () => {
    state.web.onLoad();
  });
  expect(view.queryByTestId("plugins.settingsLoading")).toBeNull();
  view.unmount();
});

it("times out when plugin settings resources stall after the document opened", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const resources = await import("../plugins/pluginSettingsResources");
  const pendingResource = Promise.withResolvers<any>();
  vi.mocked(resources.preparePluginSettingsResources).mockReturnValueOnce(pendingResource.promise);
  state.invoke.mockImplementation(async (...args: any[]) => {
    args[3]?.preSend?.();
    return { result: document };
  });
  const view = render(
    <PluginOriginalSettings identity={identity} active onNotice={vi.fn()} />,
  );
  await act(async () => {});
  expect(view.getByTestId("plugins.settingsLoading")).toBeTruthy();
  expect(view.queryByTestId("settings-webview")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 1));
  expect(view.getByTestId("plugins.settingsLoading")).toBeTruthy();
  expect(view.queryByTestId("plugins.settingsReload")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(view.queryByTestId("plugins.settingsLoading")).toBeNull();
  expect(view.getByTestId("plugins.settingsReload")).toBeTruthy();
  expect(view.queryByTestId("settings-webview")).toBeNull();
  await act(async () => {
    pendingResource.resolve({ url: "http://127.0.0.1:1/__cindy/late", close: vi.fn(async () => {}) });
  });
  expect(view.queryByTestId("settings-webview")).toBeNull();
  view.unmount();
});
