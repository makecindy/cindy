// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteSession } from "@/session/types";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";
import { SwipeableSessionRow } from "@/session/SwipeableSessionRow";
import { HomeDrawerEdgeContext } from "@/session/homeDrawerEdge";
import { createSwipeRowRegistry } from "@/session/swipeRowRegistry";
import { radius } from "@/theme/tokens";

const runtime = vi.hoisted(() => ({
  rowWidth: 400,
  props: null as {
    children?: React.ReactNode;
    onSwipeableOpenStartDrag?: () => void;
    onSwipeableCloseStartDrag?: () => void;
    onSwipeableWillClose?: (direction?: "left" | "right") => void;
    onSwipeableClose?: () => void;
    onSwipeableWillOpen?: (direction: "left" | "right") => void;
    renderLeftActions?: (progress: object, translation: unknown) => React.ReactNode;
    renderRightActions?: (progress: object, translation: unknown) => React.ReactNode;
  } | null,
  reset: vi.fn(),
  close: vi.fn(),
  holdRelease: vi.fn(),
  holdDisclosure: vi.fn(),
  pressableStyles: {} as Record<string, unknown>,
}));
vi.mock("react-native-reanimated", () => ({ runOnJS: (fn: unknown) => fn }));
vi.mock("react-native", async () => {
  const { createElement: el, useLayoutEffect } = await import("react");
  type Node = { __getValue(): number; interpolate(config: Config): Node };
  type Config = { inputRange: number[]; outputRange: number[] };
  const value = (n: number | Node) => (typeof n === "number" ? n : n.__getValue());
  const node = (read: () => number): Node => ({
    __getValue: read,
    interpolate: ({ inputRange: [a, b], outputRange: [x, y] }) =>
      node(() => x + Math.max(0, Math.min(1, (read() - a) / (b - a))) * (y - x)),
  });
  const View = ({
    children,
    onLayout,
  }: {
    children?: React.ReactNode;
    style?: unknown;
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
  }) => {
    const width = runtime.rowWidth;
    useLayoutEffect(() => onLayout?.({ nativeEvent: { layout: { width } } }), [onLayout, width]);
    return el("div", null, children);
  };
  class Value {
    constructor(private current = 0) {}
    __getValue() {
      return this.current;
    }
    setValue(next: number) {
      this.current = next;
    }
    stopAnimation() {}
    interpolate(config: Config) {
      return node(() => this.__getValue()).interpolate(config);
    }
  }
  const binary = (op: (a: number, b: number) => number) => (a: number | Node, b: number | Node) =>
    node(() => op(value(a), value(b)));
  const Pressable = ({
    children,
    onPress,
    style,
    testID,
  }: {
    children?: React.ReactNode;
    onPress?: () => void;
    style?: unknown;
    testID?: string;
  }) => {
    if (testID) runtime.pressableStyles[testID] = style;
    return (
      <button onClick={onPress} data-testid={testID}>
        {children}
      </button>
    );
  };
  return {
    View,
    Pressable,
    StyleSheet: { create: (style: unknown) => style },
    Dimensions: { get: () => ({ width: 900 }), addEventListener: () => ({ remove() {} }) },
    Animated: {
      Value,
      View,
      add: binary((a, b) => a + b),
      divide: binary((a, b) => a / b),
      multiply: binary((a, b) => a * b),
      subtract: binary((a, b) => a - b),
      timing: (target: Value, config: { toValue: number }) => ({
        start() {
          target.setValue(config.toValue);
        },
      }),
    },
  };
});
vi.mock("@/platform/gestureHandler", async () => {
  const { Fragment, forwardRef, useImperativeHandle } = await import("react");
  const { Animated } = await import("react-native");
  const translation = {
    __getValue: () => 0,
    interpolate: (config: unknown) => {
      const input = new Animated.Value(0);
      return input.interpolate(config as Parameters<typeof input.interpolate>[0]);
    },
    addListener: () => "1",
    removeListener: () => {},
  };
  return {
    ClassicSwipeable: forwardRef((props: NonNullable<typeof runtime.props>, ref) => {
      runtime.props = props;
      useImperativeHandle(ref, () => ({ close: runtime.close, reset: runtime.reset }));
      return (
        <>
          {props.renderLeftActions?.({}, translation)}
          {props.renderRightActions?.({}, translation)}
          {props.children}
        </>
      );
    }),
  };
});
vi.mock("lucide-react-native", () =>
  Object.fromEntries(
    ["Check", "CircleDashed", "Archive", "ArchiveRestore", "Ellipsis", "Clock", "Pin", "PinOff"].map(
      (name) => [name, () => null],
    ),
  ),
);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/i18n", () => ({ i18n: { t: (key: string) => key } }));
vi.mock("@/session/listDisclosureTransition", () => ({
  useDisclosurePrepare: () => () => {},
  useDisclosureHold: () => runtime.holdDisclosure,
}));
vi.mock("@/session/swipeRowRegistry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/session/swipeRowRegistry")>()),
  pinToggleAction: () => ({ label: "pin" }),
  statusToggleAction: (status?: string) =>
    status === "archived"
      ? { label: "restore", action: "restore" }
      : { label: "archive", action: "archive" },
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/theme", () => ({
  fontWeight: { medium: "500" },
  iconSize: { swipeAction: 24 },
  iconStroke: { regular: 2 },
  textStyles: { body: { fontSize: 16, lineHeight: 22 } },
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (make: (colors: object) => unknown) => make({ overlay: "theme-overlay" }),
}));
vi.mock("@/theme/tokens", () => ({
  radius: { pill: 9999 },
  spacing: { sm: 8, md: 12, lg: 16 },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
const controls = {
  onMarkRead: vi.fn(),
  onArchive: vi.fn(),
  onTogglePin: vi.fn(),
  onShowOptions: vi.fn(),
  registry: createSwipeRowRegistry(),
};

function render(id: string, status: RemoteSession["status"] = "active") {
  act(() =>
    root.render(
      <SwipeableSessionRow {...controls} testID="swipe" session={{ id, status } as RemoteSession}>
        row
      </SwipeableSessionRow>,
    ),
  );
}

function beginSwipe() {
  act(() => runtime.props?.onSwipeableOpenStartDrag?.());
}

beforeEach(() => {
  vi.clearAllMocks();
  runtime.rowWidth = 400;
  runtime.pressableStyles = {};
  controls.registry = createSwipeRowRegistry();
  runtime.holdDisclosure.mockImplementation(() => runtime.holdRelease);
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => act(() => root.unmount()));

it("reserves the home drawer strip only inside its provider", () => {
  const row = <SwipeableSessionRow {...controls} testID="swipe" session={{ id: "edge", status: "active" } as RemoteSession}>
    row
  </SwipeableSessionRow>;
  act(() => root.render(<HomeDrawerEdgeContext.Provider value={48}>{row}</HomeDrawerEdgeContext.Provider>));
  expect(runtime.props).toMatchObject({ hitSlop: { left: -48 } });
  act(() => root.render(row));
  expect(runtime.props).not.toHaveProperty("hitSlop.left");
});

describe("Android swipe row action press feedback", () => {
  it.each(["pinAction", "readAction", "optionsAction", "archiveAction"])(
    "dims the rounded background and icon only while %s is pressed",
    (action) => {
      render("a");
      beginSwipe();
      const style = runtime.pressableStyles[`swipe.${action}`] as (state: { pressed: boolean }) => unknown[];
      expect(style).toBeTypeOf("function");
      const held = style({ pressed: true });
      const released = style({ pressed: false });
      expect(held).toContainEqual(mobileInteractionStyles.pressed);
      expect(released).not.toContainEqual(mobileInteractionStyles.pressed);
      expect(Object.assign({}, ...held)).toMatchObject({
        backgroundColor: "theme-overlay",
        borderRadius: radius.pill,
      });
      expect(Object.assign({}, ...released)).not.toHaveProperty("backgroundColor");
    },
  );
});
