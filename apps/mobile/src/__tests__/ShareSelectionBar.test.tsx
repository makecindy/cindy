// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import ts from "typescript";
import { ShareSelectionBar } from "@/session/ShareSelectionBar";

const state = vi.hoisted(() => ({
  fontScale: 1,
  layout: undefined as any,
  platform: { OS: "android" },
  announce: vi.fn(),
  announceQueued: vi.fn(),
  routeFocused: true,
  rowProps: [] as Array<{ index: number; focused?: unknown }>,
  t: (key: string) => key,
}));
vi.mock("react-native", () => ({
  Platform: state.platform,
  AccessibilityInfo: {
    announceForAccessibility: state.announce,
    announceForAccessibilityWithOptions: state.announceQueued,
  },
  useWindowDimensions: () => ({ width: 1000, fontScale: state.fontScale }),
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  View: ({ children, testID, onLayout, style }: any) => {
    if (testID === "session.shareImage.bar") state.layout = onLayout;
    return (
      <div
        data-testid={testID}
        data-direction={
          Object.assign({}, ...[style].flat().filter(Boolean)).flexDirection
        }
      >
        {children}
      </div>
    );
  },
  Pressable: ({ accessibilityState, children, disabled, testID }: any) => (
    <button
      data-busy={accessibilityState?.busy}
      data-disabled={accessibilityState?.disabled}
      data-testid={testID}
      disabled={disabled}
    >
      {children}
    </button>
  ),
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (factory: any) => factory({}),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: state.t }),
}));
vi.mock("lucide-react-native", () => ({ Share: () => null, X: () => null }));
vi.mock("@/components/AppText", () => ({
  Text: ({
    accessibilityLiveRegion,
    children,
  }: {
    accessibilityLiveRegion?: string;
    children: ReactNode;
  }) => <span data-live={accessibilityLiveRegion}>{children}</span>,
}));
vi.mock("@/session/HomeHeaderGlassButton", () => ({
  HomeHeaderGlassButton: () => null,
}));
vi.mock("@/session/ShareImageNativeButton", () => ({
  ShareImageNativeButton: ({ children }: { children: ReactNode }) => (
    <>{children}</>
  ),
}));

beforeAll(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterAll(() => { vi.unstubAllGlobals(); });

const announcements = () =>
  [...state.announce.mock.calls, ...state.announceQueued.mock.calls].map(
    (call) => String(call[0]),
  );
const resetAnnouncements = () => {
  state.announce.mockClear();
  state.announceQueued.mockClear();
};

const sessionScreen = ts.createSourceFile(
  "screen.tsx",
  readFileSync(resolve(process.cwd(), "app/sessions/[sessionId].tsx"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const sessionScreenContent = sessionScreen.statements.find(
  (node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === "SessionScreenContent",
);
const sessionScreenBars: ts.JsxSelfClosingElement[] = [];
(function collect(node: ts.Node) {
  if (
    ts.isJsxSelfClosingElement(node) &&
    node.tagName.getText(sessionScreen) === "ShareSelectionBar"
  ) {
    sessionScreenBars.push(node);
  }
  ts.forEachChild(node, collect);
})(sessionScreen);
const sessionScreenFocus = sessionScreenBars.map((bar) => {
  const attribute = bar.attributes.properties.find(
    (node): node is ts.JsxAttribute =>
      ts.isJsxAttribute(node) && node.name.getText(sessionScreen) === "focused",
  );
  const expression =
    attribute?.initializer && ts.isJsxExpression(attribute.initializer)
      ? attribute.initializer.expression
      : undefined;
  const declaration = sessionScreenContent?.body?.statements.find(
    (node) =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        (item) =>
          ts.isIdentifier(item.name) &&
          item.name.text === expression?.getText(sessionScreen),
      ),
  );
  return {
    declaration: declaration && expression ? declaration.getText(sessionScreen) : "",
    attribute: attribute ? attribute.getText(sessionScreen) : "",
  };
});
const sessionRowSource = ts.transpileModule(
  `function SessionRow() {
  ${[...new Set(sessionScreenFocus.map((bar) => bar.declaration))]
    .filter(Boolean)
    .join("\n  ")}
  return [${sessionScreenFocus
    .map((bar, index) => `<Capture index={${index}} key={${index}} ${bar.attribute} />`)
    .join(", ")}];
}`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } },
).outputText;
const SessionRow = new Function(
  "React",
  "useIsFocused",
  "Capture",
  `${sessionRowSource}; return SessionRow;`,
)(
  { createElement },
  () => state.routeFocused,
  (props: { index: number; focused?: unknown }) => {
    state.rowProps[props.index] = props;
    return null;
  },
);

it("uses panel width and responds to resizing and larger fonts", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () =>
    root.render(
      <ShareSelectionBar count={1} onCancel={() => {}} onShare={() => {}} />,
    );
  try {
    await act(render);
    const bar = () =>
      host.querySelector('[data-testid="session.shareImage.bar"]')!;
    await act(() => state.layout({ nativeEvent: { layout: { width: 320 } } }));
    expect(bar().getAttribute("data-direction")).toBe("column");
    await act(() => state.layout({ nativeEvent: { layout: { width: 500 } } }));
    expect(bar().getAttribute("data-direction")).toBe("row");
    state.fontScale = 1.5;
    await act(render);
    expect(bar().getAttribute("data-direction")).toBe("column");
  } finally {
    await act(() => root.unmount());
    state.fontScale = 1;
  }
});

function mountShareBar() {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (props: { busy: boolean; count: number; focused?: boolean }) =>
    root.render(
      <ShareSelectionBar
        busy={props.busy}
        count={props.count}
        focused={props.focused}
        onCancel={() => {}}
        onShare={() => {}}
      />,
    );
  const shareButton = () =>
    host.querySelector('[data-testid="session.shareImage.share"]')!;
  const shareLabel = () => shareButton().querySelector("span")!;
  return { render, root, shareButton, shareLabel };
}

it("marks the share button busy while generating", async () => {
  const bar = mountShareBar();
  try {
    await act(() => bar.render({ busy: true, count: 2 }));
    expect(bar.shareButton().getAttribute("data-busy")).toBe("true");
    expect(bar.shareButton().getAttribute("data-disabled")).toBe("true");
    expect(bar.shareLabel().textContent).toBe("session.shareImage.generating");
    await act(() => bar.render({ busy: false, count: 2 }));
    expect(bar.shareButton().getAttribute("data-busy")).toBe("false");
  } finally {
    await act(() => bar.root.unmount());
  }
});

it("marks the generating label as a polite live region", async () => {
  const bar = mountShareBar();
  try {
    await act(() => bar.render({ busy: true, count: 2 }));
    expect(bar.shareLabel().getAttribute("data-live")).toBe("polite");
  } finally {
    await act(() => bar.root.unmount());
  }
});

it("queues the generating announcement once on iOS and stays silent when it ends", async () => {
  state.platform.OS = "ios";
  resetAnnouncements();
  const bar = mountShareBar();
  try {
    await act(() => bar.render({ busy: true, count: 2 }));
    expect(state.announceQueued).toHaveBeenCalledTimes(1);
    expect(state.announceQueued).toHaveBeenCalledWith(
      "session.shareImage.generating",
      { queue: true },
    );
    expect(state.announce).not.toHaveBeenCalled();
    await act(() => bar.render({ busy: false, count: 2 }));
    expect(state.announceQueued).toHaveBeenCalledTimes(1);
  } finally {
    await act(() => bar.root.unmount());
    state.platform.OS = "android";
  }
});

it("does not announce on iOS while idle at mount and queues one announcement when busy turns on", async () => {
  state.platform.OS = "ios";
  resetAnnouncements();
  const bar = mountShareBar();
  try {
    await act(() => bar.render({ busy: false, count: 2 }));
    expect(announcements()).toEqual([]);
    await act(() => bar.render({ busy: true, count: 2 }));
    expect(state.announceQueued).toHaveBeenCalledTimes(1);
    expect(state.announceQueued).toHaveBeenCalledWith(
      "session.shareImage.generating",
      { queue: true },
    );
  } finally {
    await act(() => bar.root.unmount());
    state.platform.OS = "android";
  }
});

it("stays silent while the route is covered and does not replay the missed announcement on return", async () => {
  state.platform.OS = "ios";
  resetAnnouncements();
  const bar = mountShareBar();
  try {
    await act(() => bar.render({ busy: false, count: 2, focused: false }));
    await act(() => bar.render({ busy: true, count: 2, focused: false }));
    expect(announcements()).toEqual([]);
    await act(() => bar.render({ busy: true, count: 2, focused: true }));
    expect(announcements()).toEqual([]);
    await act(() => bar.render({ busy: false, count: 2, focused: true }));
    await act(() => bar.render({ busy: true, count: 2, focused: true }));
    expect(announcements()).toEqual(["session.shareImage.generating"]);
  } finally {
    await act(() => bar.root.unmount());
    state.platform.OS = "android";
  }
});

it("does not replay the announcement when only the route focus changes", async () => {
  state.platform.OS = "ios";
  resetAnnouncements();
  const bar = mountShareBar();
  try {
    await act(() => bar.render({ busy: true, count: 2, focused: true }));
    expect(announcements()).toEqual(["session.shareImage.generating"]);
    await act(() => bar.render({ busy: true, count: 2, focused: false }));
    await act(() => bar.render({ busy: true, count: 2, focused: true }));
    expect(announcements()).toEqual(["session.shareImage.generating"]);
  } finally {
    await act(() => bar.root.unmount());
    state.platform.OS = "android";
  }
});

it("leaves the announcement to the live region on Android", async () => {
  state.platform.OS = "android";
  resetAnnouncements();
  const bar = mountShareBar();
  try {
    await act(() => bar.render({ busy: false, count: 2 }));
    await act(() => bar.render({ busy: true, count: 2 }));
    expect(bar.shareButton().getAttribute("data-busy")).toBe("true");
    expect(bar.shareLabel().getAttribute("data-live")).toBe("polite");
    expect(announcements()).toEqual([]);
  } finally {
    await act(() => bar.root.unmount());
  }
});

it("keeps the disabled state unchanged when not busy", async () => {
  resetAnnouncements();
  const bar = mountShareBar();
  try {
    await act(() => bar.render({ busy: false, count: 0 }));
    expect(bar.shareButton().getAttribute("data-disabled")).toBe("true");
    expect(bar.shareButton().hasAttribute("disabled")).toBe(true);
    expect(bar.shareLabel().textContent).toBe("session.shareImage.share");
    await act(() => bar.render({ busy: false, count: 2 }));
    expect(bar.shareButton().getAttribute("data-disabled")).toBe("false");
    expect(bar.shareButton().hasAttribute("disabled")).toBe(false);
    expect(announcements()).toEqual([]);
  } finally {
    await act(() => bar.root.unmount());
  }
});

it("feeds the session screen's share bar the route focus that screen reads", async () => {
  const root = createRoot(document.createElement("div"));
  state.rowProps = [];
  try {
    state.routeFocused = false;
    await act(() => root.render(<SessionRow />));
    expect(state.rowProps.length).toBeGreaterThan(0);
    expect(state.rowProps.map((props) => props.focused)).toEqual(
      state.rowProps.map(() => false),
    );
    state.routeFocused = true;
    await act(() => root.render(<SessionRow />));
    expect(state.rowProps.map((props) => props.focused)).toEqual(
      state.rowProps.map(() => true),
    );
  } finally {
    await act(() => root.unmount());
    state.routeFocused = true;
  }
});
