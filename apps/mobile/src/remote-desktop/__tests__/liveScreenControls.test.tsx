// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LiveScreenControls,
  type LiveScreenControlsProps,
} from "../LiveScreenControls";

const MIN_TARGET = 44;

const fixture = vi.hoisted(() => ({
  size: { width: 390, height: 844 },
  positions: [] as Array<{ x: number; y: number }>,
  pan: null as null | {
    onPanResponderGrant(): void;
    onPanResponderRelease(
      _: unknown,
      gesture: { dx: number; dy: number },
    ): void;
  },
}));

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const flatten = (style: unknown): Record<string, unknown> =>
    Array.isArray(style)
      ? Object.assign({}, ...style.map(flatten))
      : style && typeof style === "object"
        ? (style as Record<string, unknown>)
        : {};
  const view =
    (tag: string) =>
    ({
      children,
      style,
      testID,
      onPress,
      onAccessibilityAction,
    }: {
      children?: ReactNode;
      style?: unknown;
      testID?: string;
      onPress?: () => void;
      onAccessibilityAction?: () => void;
    }) =>
      createElement(
        tag,
        {
          "data-testid": testID,
          onClick: onPress ?? onAccessibilityAction,
          "data-layout": JSON.stringify(
            flatten(
              typeof style === "function" ? style({ pressed: false }) : style,
            ),
          ),
        },
        children,
      );
  return {
    View: view("div"),
    Pressable: view("div"),
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    useWindowDimensions: () => fixture.size,
    BackHandler: { addEventListener: () => ({ remove() {} }) },
    Animated: {
      View: view("div"),
      Value: class {
        setValue(_: number) {}
      },
      ValueXY: class {
        x: number;
        y: number;
        constructor(point: { x: number; y: number }) {
          this.x = point.x;
          this.y = point.y;
          fixture.positions.push(this);
        }
        setValue(point: { x: number; y: number }) {
          this.x = point.x;
          this.y = point.y;
        }
        stopAnimation() {}
        getTranslateTransform() {
          return [{ translateX: this.x }, { translateY: this.y }];
        }
      },
      spring: (
        value: { setValue(target: unknown): void },
        config: { toValue: unknown },
      ) => ({ start: () => value.setValue(config.toValue) }),
    },
    PanResponder: {
      create: (config: NonNullable<typeof fixture.pan>) => {
        fixture.pan = config;
        return { panHandlers: {} };
      },
    },
  };
});
vi.mock("expo-glass-effect", async () => ({
  GlassView: (await import("react-native")).View,
  GlassContainer: (await import("react-native")).View,
}));
vi.mock("@expo/ui/community/segmented-control", () => ({
  default: () => null,
}));
vi.mock("@/session/useLiquidGlassAvailable", () => ({
  useLiquidGlassAvailable: () => false,
}));
vi.mock("@/session/BlurBackdrop", () => ({ BlurBackdrop: () => null }));
vi.mock("@/hooks/useReduceMotion", () => ({
  useReduceMotionEnabled: () => false,
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children?: ReactNode }) =>
    createElement("span", {}, children),
}));
vi.mock("lucide-react-native", () => ({
  Camera: () => null,
  ChevronLeft: () => null,
  Copy: () => null,
  House: () => null,
  Lock: () => null,
  Menu: () => null,
  Mic: () => null,
  Monitor: () => null,
  Play: () => null,
  Power: () => null,
  RotateCcw: () => null,
  RotateCw: () => null,
  SlidersHorizontal: () => null,
  Smartphone: () => null,
  Tablet: () => null,
  Undo2: () => null,
  Vibrate: () => null,
  Volume1: () => null,
  Volume2: () => null,
}));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    ThemeOverrideProvider: ({ children }: { children?: ReactNode }) =>
      children,
    useTheme: () => ({ colors: tokens.lightColors, mode: "light" }),
    useThemedStyles: (
      make: (colors: typeof tokens.lightColors) => unknown,
    ) => make(tokens.lightColors),
  };
});

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  fixture.positions.length = 0;
  fixture.pan = null;
  vi.useFakeTimers();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

const props = (): LiveScreenControlsProps => ({
  platform: "ios",
  focused: false,
  name: "Test iPhone",
  status: { text: "live", tone: "live" },
  actions: [],
  picture: {
    value: "fit",
    editing: false,
    onChange() {},
    onDone() {},
  },
  inputDisabled: false,
  onSettings() {},
  onBack() {},
  insets: { top: 59, bottom: 34, left: 0, right: 0 },
  focused: true,
  labels: {
    menu: "menu",
    orientation: "orientation",
    follow: "follow",
    posture: "posture",
    picture: "picture",
    pictures: { fit: "fit", fill: "fill", zoom: "zoom" },
    zoomHint: "zoomHint",
    zoomDone: "zoomDone",
    volume: "volume",
    settings: "settings",
    back: "back",
  },
});

type Rect = { x: number; y: number; width: number; height: number };
type Layout = Record<string, number | string | undefined>;

const mount = () =>
  act(async () => {
    root.render(createElement(LiveScreenControls, props()));
  });
const idle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(2500);
  });
const node = (testID: string) =>
  host.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
const control = () => node("liveScreen.controls");
const pill = () => control()?.firstElementChild ?? null;
const layout = (element: Element | null): Layout =>
  JSON.parse((element as HTMLElement).dataset.layout ?? "{}");
const position = () => fixture.positions[0];
const outerFrame = (): Rect => {
  const style = layout(control());
  const { x, y } = position();
  return {
    x: Number(style.left ?? 0) + x,
    y: Number(style.top ?? 0) + y,
    width: Number(style.width),
    height: Number(style.height),
  };
};
const pillFrame = (): Rect => {
  const outer = outerFrame();
  const style = layout(control());
  const inner = layout(pill());
  const width = Number(inner.width ?? outer.width);
  const end =
    style.flexDirection === "row" && style.justifyContent === "flex-end";
  return {
    x: outer.x + (end ? outer.width - width : 0),
    y: outer.y,
    width,
    height: Number(inner.height ?? outer.height),
  };
};
const onScreen = (rect: Rect): Rect => ({
  ...rect,
  width: Math.max(
    0,
    Math.min(rect.x + rect.width, fixture.size.width) - Math.max(rect.x, 0),
  ),
});
const grant = () =>
  act(() => {
    fixture.pan!.onPanResponderGrant();
  });
const release = (dx: number, dy: number) =>
  act(() => {
    fixture.pan!.onPanResponderRelease(null, { dx, dy });
  });
const closePanel = () =>
  act(() => node("liveScreen.panelBackdrop")!.click());

describe("live screen device button hit frame", () => {
  it("is exactly the 48 pt pill while the button is awake", async () => {
    await mount();
    expect(layout(control())).toMatchObject({ width: 48, height: 48 });
    expect(outerFrame()).toMatchObject({ x: 334, width: 48, height: 48 });
    expect(pillFrame()).toEqual(outerFrame());
    expect(onScreen(outerFrame()).width).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it("reaches 48 pt on the right screen edge after the button tucks, without moving the pill", async () => {
    await mount();
    await idle();
    expect(position()).toMatchObject({ x: 366 });
    expect(onScreen(outerFrame()).width).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(onScreen(outerFrame()).width).toBe(48);
    expect(layout(control())).toMatchObject({
      flexDirection: "row",
      justifyContent: "flex-end",
      left: -24,
      width: 72,
      height: 48,
    });
    expect(outerFrame()).toMatchObject({ x: 342, width: 72, height: 48 });
    expect(pillFrame()).toMatchObject({ x: 366, width: 48, height: 48 });
    expect(onScreen(pillFrame()).width).toBe(24);
  });

  it("reaches 48 pt on the left screen edge after the button tucks", async () => {
    await mount();
    grant();
    release(-320, 0);
    await idle();
    expect(position()).toMatchObject({ x: -24 });
    expect(onScreen(outerFrame()).width).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(onScreen(outerFrame()).width).toBe(48);
    expect(layout(control())).toMatchObject({
      flexDirection: "row",
      justifyContent: "flex-start",
      left: 0,
      width: 72,
      height: 48,
    });
    expect(outerFrame()).toMatchObject({ x: -24, width: 72, height: 48 });
    expect(pillFrame()).toMatchObject({ x: -24, width: 48, height: 48 });
    expect(onScreen(pillFrame()).width).toBe(24);
  });

  it("shrinks back to the pill when a finger grabs the tucked button, and widens again after the panel closes", async () => {
    await mount();
    await idle();
    grant();
    expect(outerFrame()).toMatchObject({ x: 334, width: 48, height: 48 });
    expect(pillFrame()).toEqual(outerFrame());
    release(0, 0);
    expect(control()).toBeNull();
    expect(node("liveScreen.panelBackdrop")).not.toBeNull();
    closePanel();
    expect(outerFrame()).toMatchObject({ x: 334, width: 48, height: 48 });
    expect(pillFrame()).toEqual(outerFrame());
    await idle();
    expect(onScreen(outerFrame()).width).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  it("stays wide behind a panel opened from the tucked button by a screen reader", async () => {
    await mount();
    await idle();
    act(() => control()!.click());
    expect(control()).toBeNull();
    closePanel();
    expect(position()).toMatchObject({ x: 366 });
    expect(onScreen(outerFrame()).width).toBeGreaterThanOrEqual(MIN_TARGET);
  });
});
