// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeReadingRow } from '@/session/HomeReadingRow';
import { WallpaperContext, useWallpaper } from '@/theme/wallpaper';
import { palettes, type ThemeMode } from '@/theme/tokens';
import { compositeFill, contrastRatio } from './wallpaperContrast';
import { SwipeableProjectHeader } from "@/session/SwipeableProjectHeader";
import { SwipeableSectionHeader } from "@/session/SwipeableSectionHeader";
import { createSwipeRowRegistry } from "@/session/swipeRowRegistry";
import { PaneEdgeInsetProvider } from "@/session/SessionPaneDivider";

const native = vi.hoisted(() => ({
  mode: "dark" as ThemeMode,
  width: 400,
  rowWidth: 400,
  props: null as any,
  offset: { value: 0 },
  close: vi.fn(),
  reset: vi.fn(),
}));
vi.mock("react-native", async () => {
  const { createElement: el, useLayoutEffect } = await import("react");
  return {
    View: ({ children, onLayout }: { children?: ReactNode; onLayout?: (e: { nativeEvent: { layout: { width: number } } }) => void }) => {
      const width = native.rowWidth;
      useLayoutEffect(() => onLayout?.({ nativeEvent: { layout: { width } } }), [onLayout, width]);
      return el("div", null, children);
    },
    Pressable: ({ children, accessibilityLabel, onPress, style }: any) =>
      el(
        "button",
        { "aria-label": accessibilityLabel, onClick: onPress, "data-fill": Object.assign({}, ...[typeof style === "function" ? style({ pressed: false }) : style].flat(Infinity)).backgroundColor },
        children,
      ),
    StyleSheet: { create: (value: unknown) => value },
    Dimensions: { get: () => ({ width: native.width }), addEventListener: () => ({ remove() {} }) },
  };
});
vi.mock("react-native-reanimated", async () => {
  const { View } = await import("react-native");
  return {
    default: { View },
    useAnimatedStyle: (factory: () => unknown) => factory(),
    interpolate: () => 1,
  };
});
vi.mock("@/platform/gestureHandler", async () => {
  const {
    createElement: el,
    Fragment,
    forwardRef,
    useImperativeHandle,
  } = await import("react");
  return {
    SwipeDirection: { RIGHT: "right", LEFT: "left" },
    ReanimatedSwipeable: forwardRef((props: any, ref) => {
      native.props = props;
      useImperativeHandle(ref, () => ({
        close: native.close,
        reset: native.reset,
      }));
      return el(
        Fragment,
        null,
        props.renderLeftActions
          ? el(
              "div",
              { "data-side": "left" },
              props.renderLeftActions({}, native.offset),
            )
          : null,
        props.renderRightActions
          ? el(
              "div",
              { "data-side": "right" },
              props.renderRightActions({}, native.offset),
            )
          : null,
        props.children,
      );
    }),
  };
});
vi.mock("lucide-react-native", () => ({
  Ellipsis: () => null,
  List: () => null,
  Search: () => null,
  Settings: () => null,
  SquarePen: () => null,
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/theme", () => ({
  iconSize: { swipeAction: 23 },
  iconStroke: { regular: 2 },
  useTheme: () => ({ mode: native.mode, colors: palettes[native.mode] }),
  useThemedStyles: (make: (colors: object) => unknown) => make(palettes[native.mode]),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
let registry: ReturnType<typeof createSwipeRowRegistry>;
let destination: string;
function render(projectKey = "project-a", edgeInset = 0) {
  act(() =>
    root.render(
      createElement(PaneEdgeInsetProvider, { value: edgeInset }, createElement(SwipeableProjectHeader, {
        projectKey,
        registry,
        onNewTask: () => {
          destination = "new";
        },
        onOpenTasks: () => {
          destination = "tasks";
        },
        onSearch: () => {
          destination = "search";
        },
        onSettings: () => {
          destination = "settings";
        },
        children: "Project",
      })),
    ),
  );
}
beforeEach(() => {
  vi.clearAllMocks();
  native.width = 400;
  native.rowWidth = 400;
  native.offset.value = 0;
  registry = createSwipeRowRegistry();
  destination = "home";
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

// Unit: production project header at the native gesture boundary. Existing
// session-row tests cover archive/pin and classic Animated, not these navigation
// actions. Minimal failures: pull past the threshold then retract, or reuse an
// opened project row while a task row owns the same page registry.
// The requested side swap moves new-task and its full-swipe trigger to the right
// panel; clicking the revealed left panel must still open tasks/search (unit).
describe("project header navigation and swipe lifecycle", () => {
  it.each(['light', 'dark'] as const)('keeps the collapsed project readable and actionable in %s mode', mode => {
    native.mode = mode;
    const toggle = vi.fn();
    function Header({ selected }: { selected: 'custom' | 'none' }) {
      const defaults = useWallpaper();
      return <WallpaperContext.Provider value={{ ...defaults, selected, appearance: { visibility: 100, blur: 0 } }}>
        <SwipeableProjectHeader projectKey="project-a" registry={registry} onNewTask={vi.fn()} onOpenTasks={vi.fn()} onSearch={vi.fn()}>
          <HomeReadingRow accessibilityLabel="Project A" accessibilityState={{ expanded: false }} onPress={toggle}
            rowStyle={{ backgroundColor: selected === 'none' ? palettes[mode].surface : 'transparent' }}>Project A</HomeReadingRow>
        </SwipeableProjectHeader>
      </WallpaperContext.Provider>;
    }
    act(() => root.render(<Header selected="custom" />));
    const button = host.querySelector<HTMLButtonElement>('[aria-label="Project A"]')!;
    const fill = button.dataset.fill;
    const frame = mode === 'dark' ? '#ffffff' : '#000000';
    const pixel = compositeFill(fill === 'transparent' ? undefined : fill, frame);
    expect(contrastRatio(palettes[mode].textTertiary, pixel)).toBeGreaterThanOrEqual(4.5);
    expect(native.props.childrenContainerStyle).toBeUndefined();
    act(() => button.click());
    expect(toggle).toHaveBeenCalledOnce();
    act(() => native.props.onSwipeableOpenStartDrag());
    expect(native.props.childrenContainerStyle.backgroundColor).toBe(palettes[mode].surface);
    act(() => native.props.onSwipeableClose());
    expect(native.props.childrenContainerStyle).toBeUndefined();
    act(() => root.render(<Header selected="none" />));
    expect(button.dataset.fill).toBe(palettes[mode].surface);
  });

  // #7083 unit: repeated parent renders/rotation must retain the native gesture
  // inputs; full-swipe still uses the latest width and current project action.
  it("does not re-register gestures on refresh or rotation", () => {
    render();
    const initial = native.props;
    native.rowWidth = 800;
    render("project-b");
    for (const key of ["onSwipeableOpenStartDrag", "onSwipeableClose", "onSwipeableWillOpen", "hitSlop"]) {
      expect(native.props[key]).toBe(initial[key]);
    }
    // User decision 2026-11-12: beside a resizable pane edge the row leaves the
    // edge's 24pt drag band to resizing; a coarse drag there opened row actions.
    render("project-b", 24);
    expect(native.props.hitSlop).toEqual({ left: -24, right: -24 });
    // Wide row (800pt) raises threshold above 400pt's 220pt and caps ergonomically at 248pt.
    native.offset.value = -235;
    act(() => native.props.onSwipeableWillOpen("left"));
    expect(destination).toBe("home");
    native.offset.value = -248;
    act(() => native.props.onSwipeableWillOpen("left"));
    expect(destination).toBe("new");
    expect(registry.closeOpenRow()).toBe(false);
  });
  it("measures actual row width in iPad split view and caps full-swipe on wide full-screen rows", () => {
    native.width = 1194;
    native.rowWidth = 400;
    render("split-project", 24);
    expect(native.props.fullSwipeLeftThreshold).toBeCloseTo(220);

    native.rowWidth = 1024;
    render("wide-project", 0);
    expect(native.props.fullSwipeLeftThreshold).toBe(248);
  });
  it.each([
    ["left", -260, "new"],
    ["left", -100, "home"],
    ["right", 260, "home"],
  ])(
    "only opens new-task on a released full left swipe (%s, %s)",
    (direction, end, target) => {
      render();
      act(() => native.props.onSwipeableOpenStartDrag());
      native.offset.value = -280;
      expect(destination).toBe("home");
      native.offset.value = Number(end);
      act(() => native.props.onSwipeableWillOpen(direction));
      expect(destination).toBe(target);
      if (target === "new") {
        expect(native.close).toHaveBeenCalledOnce();
        expect(registry.closeOpenRow()).toBe(false);
      }
    },
  );

  it.each([
    ["newTask", "new", "right", "devices.list.projectActions.newTask"],
    ["allTasks", "tasks", "left", "devices.list.projectActions.allTasks"],
    ["search", "search", "left", "devices.list.projectActions.search"],
    ["settings", "settings", "right", "settings.projectInfo.title"],
  ])("closes the revealed header before opening %s", (action, target, side, label) => {
    render();
    act(() => native.props.onSwipeableOpenStartDrag());
    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          `[data-side="${side}"] [aria-label="${label}"]`,
        )!
        .click(),
    );
    expect(destination).toBe(target);
    expect(native.close).toHaveBeenCalledOnce();
    expect(registry.closeOpenRow()).toBe(false);
  });

  it("shares mutual exclusion with task rows and does not clear their newer registration", () => {
    render();
    const closeTask = vi.fn();
    registry.onRowOpen("task-a", closeTask);
    act(() => native.props.onSwipeableOpenStartDrag());
    expect(closeTask).toHaveBeenCalledOnce();
    registry.onRowOpen("task-b", closeTask);
    expect(native.close).toHaveBeenCalledOnce();
    act(() => native.props.onSwipeableClose());
    act(() => root.render(null));
    expect(registry.closeOpenRow()).toBe(true);
    expect(closeTask).toHaveBeenCalledTimes(2);
  });

  it("resets a recycled header and retires its previous open-row registration", () => {
    render();
    act(() => native.props.onSwipeableOpenStartDrag());
    native.reset.mockClear();
    render("project-b");
    expect(native.reset).toHaveBeenCalledOnce();
    expect(registry.closeOpenRow()).toBe(false);
    act(() => native.props.onSwipeableOpenStartDrag());
    expect(registry.closeOpenRow()).toBe(true);
    expect(native.close).toHaveBeenCalledOnce();
  });
});

// Unit: SwipeableSectionHeader reveals the options button on left swipe for
// pinned, teammates, and device headers and shares the home swipe registry.
describe("section header swipe lifecycle", () => {
  function renderSection(
    onOptions: () => void,
    options: { rowKey?: string; edgeInset?: number; enabled?: boolean; withRegistry?: boolean } = {},
  ) {
    const { rowKey = "pinned:header", edgeInset = 0, enabled = true, withRegistry = true } = options;
    act(() =>
      root.render(
        createElement(
          PaneEdgeInsetProvider,
          { value: edgeInset },
          createElement(SwipeableSectionHeader, {
            rowKey,
            registry: withRegistry ? registry : undefined,
            enabled,
            onOptions,
            testID: "home.section.swipe",
            actionTestID: "home.section.options",
            children: "Section",
          }),
        ),
      ),
    );
  }

  it("reveals only the trailing options action, closes before opening options, and respects pane edge hitSlop", () => {
    const onOptions = vi.fn();
    renderSection(onOptions, { rowKey: "teammates:header", edgeInset: 24 });
    expect(native.props.renderLeftActions).toBeUndefined();
    expect(native.props.overshootRight).toBe(false);
    expect(native.props.hitSlop).toEqual({ left: -24, right: -24 });

    const closeOther = vi.fn();
    registry.onRowOpen("task-a", closeOther);
    act(() => native.props.onSwipeableOpenStartDrag());
    expect(closeOther).toHaveBeenCalledOnce();

    act(() =>
      host
        .querySelector<HTMLButtonElement>(
          '[data-side="right"] [aria-label="session.row.moreOptions"]',
        )!
        .click(),
    );
    expect(onOptions).toHaveBeenCalledOnce();
    expect(native.close).toHaveBeenCalledOnce();
    expect(registry.closeOpenRow()).toBe(false);
  });

  it("resets when recycled to a different section key and renders plain children when disabled", () => {
    const onOptions = vi.fn();
    renderSection(onOptions, { rowKey: "device:mac-1" });
    act(() => native.props.onSwipeableOpenStartDrag());
    native.reset.mockClear();
    renderSection(onOptions, { rowKey: "device:mac-2" });
    expect(native.reset).toHaveBeenCalledOnce();
    expect(registry.closeOpenRow()).toBe(false);

    native.props = null;
    renderSection(onOptions, { rowKey: "teammates:header", enabled: false });
    expect(native.props).toBeNull();
    expect(host.textContent).toBe("Section");
  });
});
