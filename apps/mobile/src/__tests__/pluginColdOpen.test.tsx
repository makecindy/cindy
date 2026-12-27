// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { PluginPage } from "../plugins/PluginPage";
import type { PluginAlertControl } from "../notifications/pluginAlertGate";

const mock = vi.hoisted(() => ({
  wire: vi.fn(),
  invoke: vi.fn(),
  off: vi.fn(),
  subscribe: vi.fn(),
  theme: { mode: "light", colors: {} },
  event: null as null | ((e: { nativeEvent: { data: string } }) => void),
  aliases: new Map<string, (value: unknown) => void>(),
}));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove() {} }),
  },
  StyleSheet: { create: (v: unknown) => v, absoluteFill: {} },
  Alert: {},
  Linking: {},
  ActivityIndicator: () => null,
  Modal: () => null,
  View: ({ children }: { children: unknown }) => children,
  Pressable: () => null,
}));
vi.mock("react-native-webview", () => ({
  default: (props: {
    source: { html: string };
    onMessage: typeof mock.event;
  }) => {
    mock.event = props.onMessage;
    return createElement("div", { "data-webview": props.source.html });
  },
}));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (s: string) => s }),
}));
vi.mock("@/components/AppText", () => ({ Text: () => null }));
vi.mock("@/theme", () => ({
  useTheme: () => mock.theme,
  useThemedStyles: () => ({}),
  fontWeight: {},
  lineHeight: {},
  radius: {},
  spacing: {},
  typeScale: {},
}));
vi.mock("@/auth/authOwnerGeneration", () => ({
  getMobileAuthOwner: () => ({}),
  isMobileAuthOwnerCurrent: () => true,
}));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({
    invoke: mock.invoke,
    status: "online",
    onRemoteResourceChanged: mock.subscribe,
  }),
}));
vi.mock("../plugins/pluginClient", () => ({
  invokePlugin: mock.wire,
  loadPluginPageAssets: async () => ({}),
}));
vi.mock("../../modules/cindy-html-preview/src/CindyHtmlPreviewModule", () => ({ default: null }));
vi.mock("../plugins/PluginNativeIntent", () => ({
  PluginNativeIntent: () => null,
}));
vi.mock("../plugins/PluginDirectoryPicker", () => ({
  PluginDirectoryPicker: () => null,
}));
vi.mock("../plugins/PluginModelPicker", () => ({
  PluginModelPicker: () => null,
}));
vi.mock("../plugins/pluginPageHtml", () => ({
  pluginPageHtml: ({ document }: { document: unknown }) =>
    JSON.stringify(document),
}));

it("warms an empty renderer in parallel, rejects a stale open, and polls only for its own document", async () => {
  vi.useFakeTimers();
  const previous = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"),
    root = createRoot(host);
  const loaded = vi.fn<(opt?: PluginAlertControl) => void>();
  const render = (pluginId: string, visible = true) =>
    root.render(
      createElement(PluginPage, {
        deviceId: "host",
        pluginId,
        visible,
        surface: "panel",
        onLoaded: loaded,
        onTask: vi.fn(),
      }),
    );
  const view = () => host.querySelector("[data-webview]");
  const calls = (name: string) =>
    mock.wire.mock.calls.filter((c) => c[3] === name);
  mock.subscribe.mockReturnValue(mock.off);
  mock.wire.mockImplementation(
    async (_: unknown, __: string, id: string, action: string) => {
      if (action === "open:panel")
        return new Promise((resolve) => mock.aliases.set(id, resolve));
      if (action === "poll") return { events: [], confirms: [] };
      if (action === "badge-alerts") return { enabled: true };
      return {};
    },
  );
  const reply = (id: string) =>
    mock.aliases.get(id)!({
      pluginId: id,
      pageId: id + "-lease",
      surface: "panel",
      badgeUpdates: true,
      badgeAlerts: false,
    });
  const ready = (id: string) =>
    mock.event!({
      nativeEvent: {
        data: JSON.stringify({ pageId: id + "-lease", type: "ready" }),
      },
    });
  try {
    await act(async () => render("first"));
    const first = view()!;
    expect(first.getAttribute("data-webview")).toBe(
      "<!doctype html><title></title>",
    );
    await act(async () => render("next"));
    const second = view()!;
    expect(second).not.toBe(first);
    await act(async () => reply("first"));
    expect(view()?.getAttribute("data-webview")).not.toContain("first");
    expect(loaded).not.toHaveBeenCalled();
    await act(async () => reply("next"));
    expect(view()).toBe(second);
    expect(view()?.getAttribute("data-webview")).toContain("next-lease");
    expect(view()?.getAttribute("data-webview")).not.toContain("badgeAlerts");
    await act(async () => {
      ready("first");
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(calls("poll")).toHaveLength(0);
    await act(async () => ready("next"));
    expect(calls("poll")).toHaveLength(1);
    const signal = mock.subscribe.mock.calls[0][0];
    const badge = (instance: string) => ({
      collectionId: "plugins",
      pluginBadge: { instance, unread: true, at: 1 },
    });
    await act(async () => {
      signal("other", badge("next"));
      signal("host", badge("first"));
      await vi.advanceTimersByTimeAsync(65);
    });
    expect(calls("poll")).toHaveLength(1);
    await act(async () => {
      signal("host", badge("next"));
      await vi.advanceTimersByTimeAsync(60);
    });
    expect(calls("poll")).toHaveLength(2);
    expect(calls("post")).toHaveLength(0);
    expect(calls("badge-alerts")).toHaveLength(0);
    const choice = loaded.mock.calls.at(-1)?.[0]!;
    expect(choice.current()).toBe(true);
    await choice.write(true);
    expect(calls("badge-alerts")[0][4]).toEqual({
      pageId: "next-lease",
      enabled: true,
    });
    await act(async () => render("next", false));
    expect(choice.current()).toBe(false);
    expect(choice.bound()).toBe(true);
    await act(async () => render("next"));
    expect(choice.current()).toBe(true);
    expect(calls("open:panel")).toHaveLength(2);
    await act(async () => render("replacement"));
    expect(choice.bound()).toBe(false);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previous);
  }
  expect(mock.off).toHaveBeenCalledTimes(1);
});
