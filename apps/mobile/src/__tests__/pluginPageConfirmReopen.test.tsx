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
  postMessage: vi.fn<(value: string) => void>(),
  gone: vi.fn<(event: { nativeEvent: { didCrash: boolean } }) => void>(),
  onMessage: undefined as ((event: { nativeEvent: { data: string } }) => void) | undefined,
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  Modal: ({ children, visible }: { children: ReactNode; visible: boolean }) => visible ? <div>{children}</div> : null,
  Pressable: ({ children, onPress, disabled }: { children: ReactNode; onPress(): void; disabled?: boolean }) =>
    <button disabled={disabled} onClick={onPress}>{children}</button>,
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

afterEach(() => {
  cleanup();
  native.invoke.mockReset();
  native.status = "online";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ["resolve", "before"], ["reject", "before"], ["resolve", "after"], ["reject", "after"],
] as const)("isolates a pending confirmation across reopen (old %s %s the new answer)", async (outcome, order) => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const html = "<p>Practice</p>", mime = "text/html";
  const page = { ...legacyDocument, files: [{ path: legacyDocument.entry, size: html.length, mime }] };
  const replies = [Promise.withResolvers<unknown>(), Promise.withResolvers<unknown>()];
  const answered: unknown[] = [];
  let opened = 0;
  native.invoke.mockImplementation(async (_device, _channel, [request], options) => {
    options?.preSend?.();
    if (request.actionId === "open:panel") { opened++; return { result: page }; }
    if (request.actionId === "asset") return { result: { mime, base64: btoa(html) } };
    if (request.actionId === "poll") return { result: { events: [], confirms: [
      { id: `c${opened}`, title: `title-${opened}`, body: "body", confirmText: "yes", cancelText: "no" },
    ] } };
    if (request.actionId === "answer") {
      answered.push(request.input.confirmId);
      return replies[answered.length - 1]!.promise;
    }
    return { result: {} };
  });
  const element = () => <PluginPage deviceId="device" pluginId={page.pluginId} surface="panel" onTask={vi.fn()} />;
  const view = render(element());
  const ready = () => act(async () => {
    native.onMessage?.({ nativeEvent: { data: JSON.stringify({ pageId: page.pageId, type: "ready" }) } });
  });
  const button = (name: string) => view.getByText(name).closest("button")!;
  const settleOld = () => act(async () => {
    if (outcome === "resolve") replies[0]!.resolve({ result: {} });
    else replies[0]!.reject(new Error("late"));
  });
  await act(async () => {});
  await ready();
  await act(async () => button("yes").click());
  expect(button("yes").disabled).toBe(true);

  native.status = "offline";
  view.rerender(element());
  native.status = "online";
  await act(async () => view.getByText("plugins.reopen").click());
  view.rerender(element());
  await ready();
  expect(view.getByText("title-2")).toBeTruthy();
  expect(button("yes").disabled).toBe(false);

  if (order === "before") await settleOld();
  expect(button("yes").disabled).toBe(false);
  await act(async () => button("yes").click());
  if (order === "after") await settleOld();
  expect(button("yes").disabled).toBe(true);
  expect(button("no").disabled).toBe(true);
  expect(view.getByText("title-2")).toBeTruthy();
  expect(view.queryByText("plugins.pageUnconfirmed")).toBeNull();
  expect(answered).toEqual(["c1", "c2"]);

  await act(async () => replies[1]!.resolve({ result: {} }));
  expect(view.queryByText("title-2")).toBeNull();
  view.unmount();
});
