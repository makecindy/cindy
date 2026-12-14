// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { GeometryContext, useAdaptiveWindow, usePaneViewport } from "@/platform/AdaptiveWindowContext";
import type { ReservedRegion, WindowGeometry } from "@/platform/windowGeometry";
import { sessionPaneLayout } from "@/session/sessionPaneLayout";
import { NewSessionLayout } from "@/session/NewSessionLayout";

const platform = vi.hoisted(() => ({ OS: "android" }));
vi.mock("react-native", () => ({
  Platform: platform,
  Dimensions: { get: () => ({ scale: 1, fontScale: 1 }), addEventListener: () => ({ remove() {} }) },
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ style, children }: { style: unknown; children: ReactNode }) =>
    <div style={Object.assign({}, ...[style].flat())}>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaInsetsContext: null }));
vi.mock("@/theme", () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock("@/theme/WallpaperBackdrop", () => ({ WallpaperBackdrop: () => null }));
vi.mock("@/session/RecentMessageHistories", () => ({ MessageHistoryOverlay: () => null }));
vi.mock("@/session/SessionListDrawer", () => ({ SessionListDrawer: () => null }));
vi.mock("@/session/ResidentHomeList", () => ({
  useSessionPaneLayout: () => sessionPaneLayout(useAdaptiveWindow()),
}));

afterEach(() => { cleanup(); platform.OS = "android"; });

function Draft() {
  const { x, width } = usePaneViewport();
  return <textarea data-x={x} data-width={width} />;
}
const hinge = (x: number, width = 46): ReservedRegion => ({ kind: "division", x, y: 0, width, height: 800 });
function page(width: number, ...regions: ReservedRegion[]) {
  const geometry: WindowGeometry = {
    width, height: 800, insets: { left: 20, right: 12, top: 24, bottom: 16 },
    regularWidth: width >= 600, regularHeight: true, barEdge: "none", regions, reservedRegionsSupported: true,
  };
  return <GeometryContext.Provider value={geometry}>
    <NewSessionLayout creatingRef={{ current: false }}><Draft /></NewSessionLayout>
  </GeometryContext.Provider>;
}

function bounds(draft: HTMLElement) {
  const { marginLeft, marginRight } = draft.parentElement!.style;
  return [Number.parseFloat(marginLeft || "0"), Number.parseFloat(marginRight || "0"),
    Number(draft.dataset.x), Number(draft.dataset.width)];
}

it("keeps new-task controls on one side when the Android fold leaves no room for the sidebar", () => {
  const view = render(page(824, hinge(245)));
  // The single-pane screen still applies both safe insets inside the margins.
  expect(bounds(view.getByRole("textbox"))).toEqual([271, 0, 291, 521]);
  view.rerender(page(824, hinge(245, 0)));
  expect(bounds(view.getByRole("textbox"))).toEqual([225, 0, 245, 567]);
});

it("reflows a draft onto the left when the right pane gets too narrow, then restores both panes", () => {
  const view = render(page(824, hinge(446)));
  const draft = view.getByRole("textbox") as HTMLTextAreaElement;
  draft.value = "keep me";
  expect(bounds(draft)).toEqual([492, 12, 492, 320]);
  view.rerender(page(824, hinge(447)));
  expect(bounds(view.getByRole("textbox"))).toEqual([0, 365, 20, 427]);
  view.rerender(page(824));
  expect(bounds(view.getByRole("textbox"))).toEqual([412, 12, 412, 400]);
  expect(view.getByRole("textbox")).toBe(draft);
  expect(draft.value).toBe("keep me");
});

it("does not inset ordinary phones, horizontal folds or non-Android single panes", () => {
  const view = render(page(390));
  expect(bounds(view.getByRole("textbox"))).toEqual([0, 0, 20, 358]);
  view.rerender(page(824, { kind: "division", x: 0, y: 390, width: 824, height: 20 }));
  expect(bounds(view.getByRole("textbox"))).toEqual([0, 0, 20, 792]);
  platform.OS = "ios";
  view.rerender(page(824, hinge(245)));
  expect(bounds(view.getByRole("textbox"))).toEqual([0, 0, 20, 792]);
});
