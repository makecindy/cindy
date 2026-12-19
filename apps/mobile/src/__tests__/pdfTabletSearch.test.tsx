// @vitest-environment jsdom
import { createContext, runInContext } from "node:vm";
import { useEffect, useImperativeHandle, useMemo, type ReactNode, type Ref } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PdfDocumentPreview } from "@/session/PdfDocumentPreview";

const device = vi.hoisted(() => ({
  os: "android", screenWidth: 1024, windowWidth: 390,
  lastPage: vi.fn<() => Promise<string>>(),
  scroll: vi.fn(),
}));
vi.mock("@/theme/ThemeProvider", () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock("react-native", () => ({
  Platform: { get OS() { return device.os; } },
  Dimensions: { get: (name: string) => ({
    width: name === "screen" ? device.screenWidth : device.windowWidth, height: 800,
  }) },
  View: ({ children }: { children: ReactNode }) => children,
  ActivityIndicator: () => null,
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: ({ value, onChangeText, onSubmitEditing, submitBehavior }: {
    value: string; onChangeText: (text: string) => void;
    onSubmitEditing: () => void; submitBehavior?: string;
  }) => <input value={value} onChange={event => onChangeText(event.target.value)}
    onKeyDown={event => {
      if (event.key !== "Enter" || document.activeElement !== event.currentTarget) return;
      onSubmitEditing();
      if (submitBehavior !== "submit") event.currentTarget.blur();
    }} />,
}));
vi.mock("@/session/PreviewChrome", () => ({
  PreviewGlassGroup: ({ children }: { children: ReactNode }) => children,
  PreviewToolLabel: ({ text }: { text: string }) => <span>{text}</span>,
  PreviewIconButton: ({ label, onPress }: { label: string; onPress: () => void }) =>
    <button onClick={onPress}>{label}</button>,
}));
vi.mock("lucide-react-native", () => ({ ChevronLeft: null, ChevronRight: null, Search: null }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string, options?: { count: number }) =>
    options ? "matches: " + options.count : key }),
}));
vi.mock("@/theme", () => ({
  useThemedStyles: () => ({}),
  useTheme: () => ({ colors: { surface: "#fff", textPrimary: "#000" } }),
}));
vi.mock("expo-file-system", () => ({ File: class { size = 1; async base64() { return "AQ=="; } } }));
vi.mock("@/session/pdfPreviewSource", () => ({
  preparePdfPreviewSource: async () => ({ uri: "memory", release: () => {} }),
}));
vi.mock("@/session/webviewRuntimeAssets", () => ({
  getCachedPdfRuntime: () => null,
  loadPdfRuntime: async () => ({ js: "", css: "", binaryAssets: {} }),
}));
vi.mock("react-native-webview", () => ({
  WebView({ source, onMessage, ref }: {
    source: { html: string };
    onMessage: (event: { nativeEvent: { data: string } }) => void;
    ref: Ref<{ injectJavaScript: (script: string) => void }>;
  }) {
    const context = useMemo(() => createContext({
      innerWidth: device.windowWidth, innerHeight: 800, atob,
      window: {
        document: { createElement: () => ({
          style: {}, dataset: {} as { page: number },
          scrollIntoView() { device.scroll(this.dataset.page); },
        }) },
        ReactNativeWebView: { postMessage: (data: string) => onMessage({ nativeEvent: { data } }) },
      },
      document: { getElementById: () => ({ append() {} }) },
      addEventListener() {},
      IntersectionObserver: class { observe() {} },
      pdfjsLib: { getDocument: () => ({ promise: Promise.resolve({
        numPages: 2,
        getPage: async (number: number) => ({
          getViewport: () => ({ width: 640, height: 832 }),
          getTextContent: async () => ({
            items: [{ str: number === 1 ? "old" : await device.lastPage() }],
          }),
        }),
      }) }) },
    }), [source.html]);
    useEffect(() => {
      const html = source.html;
      runInContext(html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")), context);
    }, [context, source.html]);
    useImperativeHandle(ref, () => ({ injectJavaScript: script => runInContext(script, context) }));
    return null;
  },
}));

afterEach(cleanup);

async function openSearch(os: string, screenWidth: number, windowWidth: number) {
  Object.assign(device, { os, screenWidth, windowWidth });
  device.lastPage.mockReset().mockResolvedValue("old fresh");
  device.scroll.mockClear();
  const view = render(<PdfDocumentPreview uri="memory" />);
  fireEvent.click(await view.findByText("message.attachmentPreview.find"));
  const field = view.getByRole("textbox");
  field.focus();
  const enter = async (value: string) => {
    fireEvent.change(field, { target: { value } });
    await act(async () => { fireEvent.keyDown(field, { key: "Enter" }); });
  };
  return { view, field, enter };
}

it.each([
  ["android", 1024, 960, true],
  ["android", 600, 390, true],
  ["android", 390, 390, false],
  ["ios", 1024, 390, false],
] as const)("PDF Enter on %s screen %i in a %i dp window", async (os, screen, width, keepFocus) => {
  const { view, field, enter } = await openSearch(os, screen, width);
  await enter("old");
  expect(view.getByText("matches: 2")).toBeTruthy();
  expect(document.activeElement === field).toBe(keepFocus);
  if (keepFocus) {
    device.windowWidth = 390;
    view.rerender(<PdfDocumentPreview uri="memory" />);
    expect(document.activeElement).toBe(field);
    await enter("fresh");
    expect(view.getByText("matches: 1")).toBeTruthy();
    expect(view.getByText("2 / 2")).toBeTruthy();
    expect(document.activeElement).toBe(field);
  }
});

it.each([
  ["android", 1024],
  ["android", 390],
  ["ios", 1024],
] as const)("ignores an old final page after a newer PDF search on %s screen %i", async (os, width) => {
  const { view, field, enter } = await openSearch(os, width, 390);
  const late = Promise.withResolvers<string>();
  device.lastPage.mockReturnValueOnce(late.promise);
  await enter("old");
  expect(device.lastPage).toHaveBeenCalledTimes(1);
  field.focus();
  await enter("fresh");
  expect(view.getByText("matches: 1")).toBeTruthy();
  expect(view.getByText("2 / 2")).toBeTruthy();
  await act(async () => late.resolve("old fresh"));
  expect(device.scroll.mock.calls).toEqual([[2]]);
  expect(view.getByText("matches: 1")).toBeTruthy();
  expect(view.getByText("2 / 2")).toBeTruthy();
});
