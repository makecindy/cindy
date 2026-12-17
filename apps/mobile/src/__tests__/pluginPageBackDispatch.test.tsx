// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PluginPage } from "@/plugins/PluginPage";

const fixture = vi.hoisted(() => ({
  invoke: vi.fn(), post: vi.fn(), web: null as any,
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
  Linking: { openURL: vi.fn() },
  Modal: ({ visible, children }: any) => visible ? children : null,
  Pressable: ({ onPress, children }: any) => createElement("button", { onClick: onPress }, children),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: ({ children }: any) => createElement("div", null, children),
}));
vi.mock("react-native-webview", async () => {
  const React = await import("react");
  return { default: React.forwardRef((props: any, ref: any) => {
    fixture.web = props;
    React.useImperativeHandle(ref, () => ({ postMessage: fixture.post }), []);
    return null;
  }) };
});
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/AppText", () => ({ Text: ({ children }: any) => createElement("span", null, children) }));
vi.mock("@/device-link/DeviceLinkContext", () => ({ useDeviceLink: () => ({ invoke: fixture.invoke, status: "online" }) }));
vi.mock("@/auth/authOwnerGeneration", () => ({ getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: () => true }));
vi.mock("@/theme", () => ({ useTheme: () => ({ mode: "light", colors: { inputCaret: "#000000" } }), useThemedStyles: () => ({}) }));
vi.mock("@/plugins/pluginClient", () => ({
  invokePlugin: (...args: unknown[]) => fixture.invoke(...args),
  loadPluginPageAssets: async () => ({}),
}));
vi.mock("@/plugins/pluginPageHtml", () => ({ pluginPageHtml: () => "<html><body>Fixture</body></html>" }));
vi.mock("@/plugins/PluginNativeIntent", () => ({ PluginNativeIntent: () => null }));
vi.mock("@/plugins/PluginDirectoryPicker", () => ({ PluginDirectoryPicker: () => null }));
vi.mock("@/plugins/PluginModelPicker", () => ({ PluginModelPicker: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("claims a dispatch only when Back is posted to the current PluginPage WebView", async () => {
  const browser = document.createElement("div");
  const root = createRoot(browser);
  const registerBack = vi.fn<NonNullable<ComponentProps<typeof PluginPage>["registerBack"]>>();
  let completeReopen!: (document: { pageId: string }) => void;
  const reopen = new Promise<{ pageId: string }>(resolve => { completeReopen = resolve; });
  let opened = 0;
  fixture.invoke.mockImplementation(async (_invoke, _device, _plugin, action) =>
    action === "open:panel" ? ++opened === 1 ? { pageId: "initial" } : reopen : {});
  const navigation = (pageId: string, canGoBack: boolean) => act(async () => fixture.web.onMessage({
    nativeEvent: { data: JSON.stringify({ type: "navigation", pageId, canGoBack }) },
  }));
  const backCount = () => fixture.post.mock.calls
    .filter(([payload]) => JSON.parse(payload).type === "back").length;
  try {
    await act(async () => root.render(createElement(PluginPage, {
      deviceId: "fixture-host", pluginId: "fixture-plugin", surface: "panel", registerBack, onTask() {},
    })));
    expect(fixture.web).not.toBeNull();
    await navigation("initial", true);
    const initialBack = registerBack.mock.lastCall?.[0];
    expect(initialBack?.()).toBe(true);
    expect(backCount()).toBe(1);

    await act(async () => fixture.web.onContentProcessDidTerminate());
    const retry = [...browser.querySelectorAll<HTMLButtonElement>("button")].find(node => node.textContent === "plugins.reopen");
    expect(retry).toBeDefined();
    await act(async () => retry!.click());
    expect(initialBack?.()).toBe(false);
    expect(backCount()).toBe(1);

    await act(async () => completeReopen({ pageId: "current" }));
    const recorded = registerBack.mock.calls.length;
    await navigation("initial", true);
    expect(registerBack).toHaveBeenCalledTimes(recorded);
    await navigation("current", true);
    const currentBack = registerBack.mock.lastCall?.[0];
    expect(initialBack?.()).toBe(false);
    expect(currentBack?.()).toBe(true);
    expect(backCount()).toBe(2);
    await navigation("current", false);
    expect(registerBack).toHaveBeenLastCalledWith(null);
  } finally {
    act(() => root.unmount());
  }
});
