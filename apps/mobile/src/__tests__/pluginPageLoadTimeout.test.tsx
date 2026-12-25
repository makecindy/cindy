// @vitest-environment jsdom
import { act, useImperativeHandle, type ReactNode, type Ref } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import legacyDocument from "./fixtures/plugin-page-v0.1.97.json";
import { PluginPage } from "../plugins/PluginPage";

const native = vi.hoisted(() => ({
  appState: "active",
  status: "online",
  listeners: new Set<(value: string) => void>(),
  invoke: vi.fn(),
  postMessage: vi.fn<(value: string) => void>(),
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
  default: ({ ref, onMessage }: { ref: Ref<{ postMessage(value: string): void }>; onMessage: typeof native.onMessage }) => {
    native.onMessage = onMessage;
    useImperativeHandle(ref, () => ({ postMessage: native.postMessage }), []);
    return <div data-testid="legacy-webview" />;
  },
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));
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

const LOAD_TIMEOUT_MS = 30_000;

afterEach(() => {
  cleanup();
  native.invoke.mockReset();
  native.postMessage.mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows reopen after the open request stalls and closes the late page from the old attempt", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const html = "<p>Practice</p>", mime = "text/html";
  const page = (pageId: string) => ({
    ...legacyDocument,
    pageId,
    files: [{ path: legacyDocument.entry, size: Buffer.byteLength(html), mime }],
  });
  const pending = Promise.withResolvers<unknown>();
  const actions: [string, Record<string, unknown>][] = [];
  const onLoaded = vi.fn();
  native.invoke.mockImplementation(async (_device, _channel, [request], options) => {
    options?.preSend?.();
    actions.push([request.actionId, request.input]);
    if (request.actionId === "open:panel") {
      if (actions.filter(([action]) => action === "open:panel").length === 1) return pending.promise;
      return { result: page("new") };
    }
    if (request.actionId === "asset") return { result: { mime, base64: btoa(html) } };
    if (request.actionId === "poll") return { result: { events: [], confirms: [] } };
    return { result: {} };
  });
  const view = render(<PluginPage deviceId="device" pluginId={legacyDocument.pluginId} surface="panel" onTask={vi.fn()} onLoaded={onLoaded} />);
  await act(async () => {});
  expect(view.getByText("plugins.loadingPage")).toBeTruthy();
  expect(view.queryByText("plugins.reopen")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS));
  expect(view.queryByText("plugins.loadingPage")).toBeNull();
  expect(view.getByText("plugins.reopen")).toBeTruthy();
  await act(async () => { view.getByText("plugins.reopen").click(); });
  expect(view.getByTestId("legacy-webview")).toBeTruthy();
  expect(onLoaded).toHaveBeenCalledTimes(1);
  await act(async () => { pending.resolve({ result: page("old") }); });
  expect(actions.filter(([action]) => action === "close")).toEqual([["close", { pageId: "old" }]]);
  expect(onLoaded).toHaveBeenCalledTimes(1);
  expect(view.queryByText("plugins.pageUnconfirmed")).toBeNull();
  view.unmount();
});

it("shows reopen after an asset read stalls and ignores its late failure after reopening", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const html = "<p>Practice</p>", mime = "text/html";
  const page = (pageId: string) => ({
    ...legacyDocument,
    pageId,
    files: [{ path: legacyDocument.entry, size: Buffer.byteLength(html), mime }],
  });
  const pending = Promise.withResolvers<unknown>();
  const actions: [string, Record<string, unknown>][] = [];
  let opens = 0;
  const onLoaded = vi.fn();
  native.invoke.mockImplementation(async (_device, _channel, [request], options) => {
    options?.preSend?.();
    actions.push([request.actionId, request.input]);
    if (request.actionId === "open:panel") return { result: page(String(++opens)) };
    if (request.actionId === "asset") {
      if (request.input.pageId === "1") return pending.promise;
      return { result: { mime, base64: btoa(html) } };
    }
    if (request.actionId === "poll") return { result: { events: [], confirms: [] } };
    return { result: {} };
  });
  const view = render(<PluginPage deviceId="device" pluginId={legacyDocument.pluginId} surface="panel" onTask={vi.fn()} onLoaded={onLoaded} />);
  await act(async () => {});
  expect(actions).toEqual([
    ["open:panel", { modelPickerRemoteSources: true }],
    ["asset", { pageId: "1", path: legacyDocument.entry, offset: 0 }],
  ]);
  await act(() => vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS));
  expect(view.queryByText("plugins.loadingPage")).toBeNull();
  expect(view.getByText("plugins.reopen")).toBeTruthy();
  await act(async () => { view.getByText("plugins.reopen").click(); });
  expect(view.getByTestId("legacy-webview")).toBeTruthy();
  expect(onLoaded).toHaveBeenCalledTimes(1);
  expect(actions).toContainEqual(["close", { pageId: "1" }]);
  await act(async () => { pending.reject(new Error("late")); });
  expect(view.getByTestId("legacy-webview")).toBeTruthy();
  expect(view.queryByText("plugins.pageUnconfirmed")).toBeNull();
  expect(onLoaded).toHaveBeenCalledTimes(1);
  view.unmount();
});

it("keeps loading while asset chunks keep arriving past the stall deadline", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const html = "<p>Practice</p>", mime = "text/html";
  const chunkSize = 48 * 1024;
  const data = "a".repeat(chunkSize) + html;
  const page = {
    ...legacyDocument,
    files: [{ path: legacyDocument.entry, mime, size: data.length }],
  };
  const chunks = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
  let assetCalls = 0;
  const onLoaded = vi.fn();
  native.invoke.mockImplementation(async (_device, _channel, [request], options) => {
    options?.preSend?.();
    if (request.actionId === "open:panel") return { result: page };
    if (request.actionId === "asset") {
      const index = assetCalls++;
      return chunks[index]!.promise;
    }
    if (request.actionId === "poll") return { result: { events: [], confirms: [] } };
    return { result: {} };
  });
  const view = render(<PluginPage deviceId="device" pluginId={legacyDocument.pluginId} surface="panel" onTask={vi.fn()} onLoaded={onLoaded} />);
  await act(async () => {});
  expect(assetCalls).toBe(1);
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  await act(async () => {
    chunks[0]!.resolve({ result: { mime, base64: btoa(data.slice(0, chunkSize)) } });
  });
  expect(assetCalls).toBe(2);
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(view.queryByText("plugins.reopen")).toBeNull();
  expect(onLoaded).not.toHaveBeenCalled();
  await act(async () => {
    chunks[1]!.resolve({ result: { mime, base64: btoa(data.slice(chunkSize)) } });
  });
  expect(onLoaded).toHaveBeenCalledTimes(1);
  expect(view.getByTestId("legacy-webview")).toBeTruthy();
  expect(view.queryByText("plugins.reopen")).toBeNull();
  view.unmount();
});
