// @vitest-environment jsdom
import { act, useImperativeHandle, type ComponentProps, type ReactNode, type Ref } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import legacyDocument from "./fixtures/plugin-page-v0.1.97.json";
import { PluginPage } from "../plugins/PluginPage";

const native = vi.hoisted(() => ({
  appState: "active",
  status: "online",
  listeners: new Set<(value: string) => void>(),
  invoke: vi.fn(),
  getItem: vi.fn(),
  setItem: vi.fn(),
  postMessage: vi.fn<(value: string) => void>(),
  gone: vi.fn<(event: { nativeEvent: { didCrash: boolean } }) => void>(),
  onMessage: undefined as ((event: { nativeEvent: { data: string } }) => void) | undefined,
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Modal: ({ children, visible }: { children: ReactNode; visible: boolean }) => visible ? <div>{children}</div> : null,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress(): void }) =>
    <button onClick={onPress}>{children}</button>,
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Linking: { openURL: vi.fn() },
  StyleSheet: { create: (value: unknown) => value },
  AppState: {
    get currentState() { return native.appState; },
    addEventListener: (_event: string, listener: (value: string) => void) => {
      native.listeners.add(listener);
      return { remove: () => native.listeners.delete(listener) };
    },
  },
}));
vi.mock("react-native-webview", () => ({
  default: ({ ref, onMessage, onRenderProcessGone }: { onRenderProcessGone: typeof native.gone; ref: Ref<{ postMessage(value: string): void }>; onMessage: typeof native.onMessage }) => {
    native.onMessage = onMessage;
    native.gone = onRenderProcessGone;
    useImperativeHandle(ref, () => ({ postMessage: native.postMessage }), []);
    return <div data-testid="legacy-webview" />;
  },
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: native.getItem, setItem: native.setItem } }));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/AppText", () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({ status: native.status, invoke: native.invoke }),
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({ mode: "light", colors: {} }),
  useThemedStyles: () => ({}),
  fontWeight: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
}));
vi.mock("../plugins/PluginNativeIntent", () => ({ PluginNativeIntent: () => null }));
vi.mock("../../modules/cindy-html-preview/src/CindyHtmlPreviewModule", () => ({ default: null }));
vi.mock("../plugins/PluginDirectoryPicker", () => ({ PluginDirectoryPicker: () => null }));
vi.mock("../plugins/PluginModelPicker", () => ({ PluginModelPicker: () => null }));

afterEach(() => {
  cleanup();
  native.invoke.mockReset();
  native.getItem.mockReset();
  native.setItem.mockReset();
  native.postMessage.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("replies to startup requests before ready without waking polls or leaking replies to the next page", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const html = "<p>Demo</p>", mime = "text/html";
  const late = Promise.withResolvers<unknown>();
  const actions: string[] = [];
  native.getItem.mockResolvedValue(JSON.stringify("draft"));
  native.invoke.mockImplementation(async (_device, _channel, [request], options) => {
    options?.preSend?.();
    actions.push(request.actionId);
    if (request.actionId === "open:panel") return { result: {
      ...legacyDocument, pageId: request.resourceRef.id,
      files: [{ path: legacyDocument.entry, size: html.length, mime }],
    } };
    if (request.actionId === "asset") return { result: { mime, base64: btoa(html) } };
    if (request.actionId === "fetch") {
      if (request.input.path === "/slow") return late.promise;
      if (request.input.path === "/missing") throw new Error("unavailable");
      return { result: { status: 200 } };
    }
    return { result: {} };
  });
  const page = (pluginId: string) =>
    <PluginPage deviceId="device" pluginId={pluginId} surface="panel" onTask={vi.fn()} />;
  const view = render(page("first"));
  const message = (data: object) => act(async () => {
    native.onMessage?.({ nativeEvent: { data: JSON.stringify({ pageId: "first", ...data }) } });
  });
  await act(async () => {});
  expect(native.postMessage).not.toHaveBeenCalled();
  await message({ type: "draft:get", id: "a", key: "input" });
  await message({ type: "fetch", id: "b", path: "/initial" });
  await message({ type: "fetch", id: "c", path: "/missing" });
  await message({ type: "draft:set", id: "d", key: "input", value: "saved" });
  await message({ type: "fetch", id: "slow", path: "/slow" });
  expect(native.postMessage.mock.calls.map(([value]) => JSON.parse(value))).toEqual([
    { type: "draft:reply", id: "a", value: "draft", deliveryId: 1 },
    { type: "reply", id: "b", result: { status: 200 }, deliveryId: 2 },
    { type: "reply", id: "c", error: true, deliveryId: 3 },
    { type: "draft:reply", id: "d", value: null, deliveryId: 4 },
  ]);
  expect(actions).toEqual(["open:panel", "asset", "fetch", "fetch", "fetch"]);
  view.rerender(page("next"));
  await act(async () => late.resolve({ result: { status: 200 } }));
  await message({ type: "fetch", id: "e", path: "/old" });
  expect(native.postMessage).toHaveBeenCalledTimes(4);
  expect(native.setItem).toHaveBeenCalledTimes(1);
  expect(native.setItem).toHaveBeenCalledWith(native.getItem.mock.calls[0][0], JSON.stringify("saved"));
  expect(actions.filter(action => action === "fetch")).toHaveLength(3);
  expect(actions).not.toContain("poll");
});

it("suspends the released page flow and resumes a failed poll after reconnect without resending channel posts", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const html = "<p>Practice</p>";
  const mime = "text/html";
  const page = { ...legacyDocument, files: [{ path: legacyDocument.entry, size: Buffer.byteLength(html), mime }] };
  native.invoke.mockImplementation(async (_device, _channel, [request], options) => {
    options?.preSend?.();
    switch (request.actionId) {
      case "open:panel": return { result: page };
      case "asset": return { result: { mime, base64: Buffer.from(html).toString("base64") } };
      case "poll":
        if (native.status === "offline") throw new Error("Disconnected");
        return { result: { events: [], confirms: [] } };
      default: return { result: {} };
    }
  });
  const props: ComponentProps<typeof PluginPage> = {
    deviceId: "device", pluginId: page.pluginId, surface: "panel", onTask: vi.fn(),
  };
  const view = render(<PluginPage {...props} />);
  const actions = () => native.invoke.mock.calls.map(([, , [request]]) => [request.actionId, request.input]);
  const appState = (value: string) => act(async () => {
    native.appState = value;
    native.listeners.forEach(listener => listener(value));
  });
  const message = (data: object) => act(async () => {
    native.onMessage?.({ nativeEvent: { data: JSON.stringify({ pageId: page.pageId, ...data }) } });
  });
  await act(async () => {});
  const webview = view.getByTestId("legacy-webview");
  await message({ type: "ready" });
  await message({ type: "post", channel: "practice-ui", data: { submit: 1 } });
  await message({ type: "events-ack", sequence: 12 });
  await appState("background");
  await message({ type: "post", channel: "practice-ui", data: { submit: 2 } });
  await act(() => vi.advanceTimersByTimeAsync(5_000));
  expect(actions().map(([action]) => action)).toEqual(["open:panel", "asset", "poll", "post", "suspend"]);

  native.status = "offline";
  await appState("active");
  expect(view.getByText("plugins.pageUnconfirmed")).toBeTruthy();
  native.status = "online";
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(view.queryByText("plugins.pageUnconfirmed")).toBeNull();
  expect(view.getByTestId("legacy-webview")).toBe(webview);
  expect(actions().filter(([action]) => action === "poll")).toEqual([
    ["poll", { pageId: page.pageId, after: 0 }],
    ["poll", { pageId: page.pageId, after: 12 }],
    ["poll", { pageId: page.pageId, after: 12 }],
  ]);
  expect(actions().filter(([action]) => action === "post")).toEqual([
    ["post", { pageId: page.pageId, channel: "practice-ui", data: { submit: 1 } }],
  ]);
  expect(native.postMessage.mock.calls.map(([value]) => JSON.parse(value))
    .filter(value => value.type === "lifecycle").map(value => value.active)).toEqual([true, false, true]);
  view.unmount();
  expect(actions().at(-1)).toEqual(["close", { pageId: page.pageId }]);
});

it.each([true, false])("closes a lost plugin renderer once and ignores late polls and messages after reopen (didCrash=%s)", async didCrash => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const html = "<p>Practice</p>", mime = "text/html";
  const page = { ...legacyDocument, files: [{ path: legacyDocument.entry, size: html.length, mime }] };
  const pending = Promise.withResolvers<unknown>();
  const actions: string[] = [];
  native.invoke.mockImplementation(async (_device, _channel, [request], options) => {
    options?.preSend?.();
    actions.push(request.actionId);
    if (request.actionId === "open:panel") return { result: page };
    if (request.actionId === "asset") return { result: { mime, base64: btoa(html) } };
    if (request.actionId === "poll") return pending.promise;
    return { result: {} };
  });
  const registerBack = vi.fn();
  const view = render(<PluginPage deviceId="device" pluginId={page.pluginId} surface="panel" onTask={vi.fn()} registerBack={registerBack} />);
  await act(async () => {});
  const oldNode = view.getByTestId("legacy-webview");
  const gone = native.gone, message = native.onMessage!;
  const event = (type: string) => ({ nativeEvent: { data: JSON.stringify({ pageId: page.pageId, type, canGoBack: true, channel: "practice-ui" }) } });
  await act(async () => { message(event("ready")); message(event("navigation")); });
  expect(registerBack).toHaveBeenLastCalledWith(expect.any(Function));
  await act(async () => { gone({ nativeEvent: { didCrash } }); gone({ nativeEvent: { didCrash } }); });
  expect(registerBack).toHaveBeenLastCalledWith(null);
  expect(view.queryByTestId("legacy-webview")).toBeNull();
  await act(async () => pending.resolve({ result: { events: [], confirms: [] } }));
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(actions).toEqual(["open:panel", "asset", "poll", "close"]);
  await act(async () => view.getByText("plugins.reopen").click());
  const fresh = view.getByTestId("legacy-webview");
  expect(fresh).not.toBe(oldNode);
  await act(async () => {
    gone({ nativeEvent: { didCrash } });
    message(event("post"));
    message(event("ready"));
    native.onMessage!(event("ready"));
  });
  expect(view.getByTestId("legacy-webview")).toBe(fresh);
  expect(view.queryByText("plugins.pageUnconfirmed")).toBeNull();
  expect(actions).toEqual(["open:panel", "asset", "poll", "close", "open:panel", "asset", "poll"]);
  view.unmount();
  expect(actions.filter(action => action === "close")).toHaveLength(2);
});
