// @vitest-environment jsdom
import { runInNewContext } from "node:vm";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DiagramDocumentPreview } from "@/session/DiagramDocumentPreview";

const state = vi.hoisted(() => ({
  mode: "light",
  surface: "white",
  drawioCached: true,
  readDrawio: vi.fn(),
  zoomable: undefined as boolean | undefined,
  webview: vi.fn(),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => createElement("span", { "data-testid": "loading" }),
  View: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress: () => void }) =>
    createElement("button", { onClick: onPress }, children),
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
}));
vi.mock("@/theme", () => ({
  spacing: { lg: 24 },
  textStyles: { body: {} },
  useTheme: () => ({ mode: state.mode, colors: { surface: state.surface } }),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/session/mermaidWebView", () => ({
  MermaidDiagramWebView: ({ source, zoomable }: { source: string; zoomable?: boolean }) => {
    state.zoomable = zoomable;
    return createElement("pre", { "data-testid": "mermaid" }, source);
  },
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: unknown) => {
    state.webview(props);
    return createElement("div", { "data-testid": "drawio" });
  },
}));
vi.mock("@/session/webviewRuntimeAssets", () => ({
  getCachedDrawioRuntime: () => {
    state.readDrawio();
    return state.drawioCached
      ? "var GraphViewer = { createViewerForElement: function(el) { el.textContent = JSON.parse(el.getAttribute('data-mxgraph')).xml; } };"
      : null;
  },
  loadDrawioRuntime: async () => {
    state.readDrawio();
    return "var GraphViewer = { createViewerForElement: function(el) { el.textContent = JSON.parse(el.getAttribute('data-mxgraph')).xml; } };";
  },
}));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  state.mode = "light";
  state.surface = "white";
  state.drawioCached = true;
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function render(name: string, source: string) {
  act(() => root.render(<DiagramDocumentPreview name={name} source={source} />));
}

function previewDocument() {
  const { source } = state.webview.mock.lastCall![0];
  const doc = new DOMParser().parseFromString(source.html, "text/html");
  const postMessage = vi.fn();
  runInNewContext(
    Array.from(doc.scripts, (script) => script.textContent).join("\n"),
    { document: doc, window: { ReactNativeWebView: { postMessage } } },
  );
  expect(postMessage).not.toHaveBeenCalled();
  const diagram = doc.getElementById("diagram")!;
  return { doc, diagram, options: JSON.parse(diagram.getAttribute("data-mxgraph")!) };
}

describe("DiagramDocumentPreview", () => {
  it("renders and updates Mermaid without reading the draw.io script, zooming by pinch only", () => {
    render("flow.mmd", "graph TD\nA --> B");
    expect(host.querySelector("pre")?.textContent).toBe("graph TD\nA --> B");
    render("flow.mmd", "graph TD\nB --> C");
    state.mode = "dark";
    state.surface = "black";
    render("flow.mmd", "graph TD\nB --> C");
    expect(host.querySelector("pre")?.textContent).toBe("graph TD\nB --> C");
    expect(state.readDrawio).not.toHaveBeenCalled();
    expect(state.webview).not.toHaveBeenCalled();
    expect(state.zoomable).toBe(true);
    expect(host.querySelectorAll("button")).toHaveLength(0);
  });

  it("constructs draw.io on a format-only change and updates source and theme", () => {
    const source = '<mxGraphModel label="</script><img src=x>" />';
    render("flow.mmd", source);
    render("flow.drawio", source);
    let preview = previewDocument();
    expect(preview.diagram.textContent).toBe(source);
    expect(preview.doc.querySelector("img")).toBeNull();
    expect(preview.options["dark-mode"]).toBe("0");

    const next = "<mxGraphModel><root /></mxGraphModel>";
    render("flow.drawio", next);
    expect(previewDocument().diagram.textContent).toBe(next);
    state.mode = "dark";
    render("flow.drawio", next);
    expect(previewDocument().options["dark-mode"]).toBe("1");
    state.surface = "black";
    render("flow.drawio", next);
    preview = previewDocument();
    expect(preview.doc.querySelector("style")?.textContent).toContain("background:black");

    state.readDrawio.mockClear();
    render("flow.mmd", next);
    expect(host.querySelector("pre")?.textContent).toBe(next);
    expect(host.querySelector('[data-testid="drawio"]')).toBeNull();
    expect(state.readDrawio).not.toHaveBeenCalled();
  });

  it("escapes every script-breaking character when embedding draw.io options", () => {
    const source = '<mxGraphModel a="x>y" b="//c" c="line\u2028sep\u2029end" d="</script><img src=x>" />';
    render("flow.drawio", source);
    const { source: loaded } = state.webview.mock.lastCall![0];
    const script = loaded.html.slice(loaded.html.lastIndexOf("<script>"));
    expect(script).not.toMatch(/[\u2028\u2029]/);
    expect(script).not.toContain("</script><img");
    expect(previewDocument().diagram.textContent).toBe(source);
  });

  it.each([true, false])("disposes draw.io until retry and ignores stale errors (didCrash=%s)", didCrash => {
    render("flow.drawio", "<mxGraphModel />");
    const first = state.webview.mock.lastCall![0];
    const node = host.querySelector('[data-testid="drawio"]');
    act(() => first.onRenderProcessGone({ nativeEvent: { didCrash } }));
    expect(host.querySelector('[data-testid="drawio"]')).toBeNull();
    act(() => host.querySelector("button")!.click());
    act(() => { first.onError(); first.onRenderProcessGone(); });
    expect(host.querySelector('[data-testid="drawio"]')).not.toBe(node);
    expect(host.querySelector('[data-testid="drawio"]')).not.toBeNull();
  });

  it("retains draw.io failure/retry and rejects external navigation", () => {
    render("flow.drawio", "<mxGraphModel />");
    const props = state.webview.mock.lastCall![0];
    expect(props.onShouldStartLoadWithRequest({ url: "about:blank" })).toBe(true);
    expect(props.onShouldStartLoadWithRequest({ url: "https://example.com" })).toBe(false);
    act(() => props.onMessage({ nativeEvent: { data: "error" } }));
    expect(host.textContent).toContain("files.preview.readFailed");
    expect(host.querySelector('[data-testid="drawio"]')).toBeNull();
    act(() => host.querySelector("button")!.click());
    expect(host.querySelector('[data-testid="drawio"]')).not.toBeNull();
    expect(previewDocument().diagram.textContent).toBe("<mxGraphModel />");
  });

  it("keeps a mounted draw.io preview intact after the shared runtime cache is cleared", () => {
    render("flow.drawio", "<mxGraphModel />");
    expect(host.querySelector('[data-testid="drawio"]')).not.toBeNull();
    state.readDrawio.mockClear();

    state.drawioCached = false;
    state.mode = "dark";
    render("flow.drawio", "<mxGraphModel />");

    expect(host.querySelector('[data-testid="drawio"]')).not.toBeNull();
    expect(previewDocument().options["dark-mode"]).toBe("1");
    expect(state.readDrawio).not.toHaveBeenCalled();
  });
});
