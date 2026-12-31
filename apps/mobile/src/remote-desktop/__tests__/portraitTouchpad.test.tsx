// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WindowGeometry } from "@/platform/windowGeometry";
import {
  PORTRAIT_TOUCHPAD_GAP,
  PORTRAIT_TOUCHPAD_MIN_MEDIA_HEIGHT,
  PORTRAIT_TOUCHPAD_MIN_PAD_HEIGHT,
  portraitTouchpadLayout,
  type PortraitTouchpadLayoutInput,
} from "../portraitTouchpadLayout";
import { FoldTouchpad } from "../FoldTouchpad";
import { PortraitTouchpad } from "../PortraitTouchpad";
import { useStandaloneTouchpadPreference } from "../useStandaloneTouchpadPreference";

const mockState = vi.hoisted(() => {
  const items = new Map<string, string>();
  const views: Record<string, Record<string, unknown>> = {};
  return {
    items,
    views,
    storage: {
      getItem: vi.fn(async (key: string) => items.get(key) ?? null),
      setItem: vi.fn(async (key: string, value: string) => {
        items.set(key, value);
      }),
    },
  };
});

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: mockState.storage,
}));

vi.mock("react-native", () => ({
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    hairlineWidth: 1,
  },
  View: (props: Record<string, unknown> & { children?: ReactNode }) => {
    if (typeof props.testID === "string") {
      mockState.views[props.testID] = props;
    }
    return createElement(
      "div",
      {
        "data-testid":
          typeof props.testID === "string" ? props.testID : undefined,
        "aria-label":
          typeof props.accessibilityLabel === "string"
            ? props.accessibilityLabel
            : undefined,
      },
      props.children,
    );
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children?: ReactNode }) =>
    createElement("span", null, children),
}));

vi.mock("@/session/BlurBackdrop", () => ({
  BlurBackdrop: () => createElement("div", { "data-testid": "blurBackdrop" }),
}));

vi.mock("@/theme", () => ({
  fontWeight: { medium: "500" },
  lineHeight: { caption: 18 },
  radius: { container: 12 },
  spacing: { xs: 4, sm: 8, md: 12 },
  typeScale: { footnote: 13 },
  useTheme: () => ({
    colors: {
      border: "#cccccc",
      surfaceTranslucent: "rgba(255,255,255,0.8)",
      surfaceChip: "#e5e5e5",
      textPrimary: "#222222",
      textSecondary: "#666666",
      textTertiary: "#999999",
    },
  }),
}));

function phoneGeometry(
  overrides: Partial<WindowGeometry> = {},
): WindowGeometry {
  return {
    width: 390,
    height: 844,
    insets: { top: 59, right: 0, bottom: 34, left: 0 },
    regularWidth: false,
    regularHeight: true,
    barEdge: "none",
    regions: [],
    reservedRegionsSupported: false,
    ...overrides,
  };
}

function baseInput(
  overrides: Partial<PortraitTouchpadLayoutInput> = {},
): PortraitTouchpadLayoutInput {
  return {
    geometry: phoneGeometry(),
    enabled: true,
    frameReady: true,
    canControl: true,
    landscape: false,
    keyboardOpen: false,
    pipActive: false,
    liveScreen: false,
    sharedWindow: false,
    topInset: 119,
    toolbarHeight: 78,
    ...overrides,
  };
}

describe("portraitTouchpadLayout", () => {
  it("computes non-overlapping upper media and lower touchpad regions for ordinary phone portrait", () => {
    const result = portraitTouchpadLayout(baseInput());
    expect(result).not.toBeNull();
    expect(result!.media.x).toBe(0);
    expect(result!.media.y).toBe(119);
    expect(result!.media.width).toBe(390);
    expect(result!.media.height).toBeGreaterThanOrEqual(
      PORTRAIT_TOUCHPAD_MIN_MEDIA_HEIGHT,
    );
    expect(result!.touchpad.x).toBe(0);
    expect(result!.touchpad.width).toBe(390);
    expect(result!.touchpad.height).toBeGreaterThanOrEqual(
      PORTRAIT_TOUCHPAD_MIN_PAD_HEIGHT,
    );
    expect(result!.touchpad.y).toBe(
      result!.media.y + result!.media.height + PORTRAIT_TOUCHPAD_GAP,
    );
    expect(result!.touchpad.y + result!.touchpad.height).toBe(844 - 78);
    expect(result!.bottomInset).toBe(
      844 - (result!.media.y + result!.media.height),
    );
  });

  it("returns null when disabled, frame not ready, or view-only", () => {
    expect(portraitTouchpadLayout(baseInput({ enabled: false }))).toBeNull();
    expect(portraitTouchpadLayout(baseInput({ frameReady: false }))).toBeNull();
    expect(portraitTouchpadLayout(baseInput({ canControl: false }))).toBeNull();
  });

  it("returns null in landscape orientation", () => {
    expect(portraitTouchpadLayout(baseInput({ landscape: true }))).toBeNull();
    expect(
      portraitTouchpadLayout(
        baseInput({ geometry: phoneGeometry({ width: 844, height: 390 }) }),
      ),
    ).toBeNull();
  });

  it("returns null on half-open foldables and divided screens", () => {
    const horizontalFold = phoneGeometry({
      width: 540,
      height: 1000,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      regions: [{ kind: "division", x: 0, y: 495, width: 540, height: 10 }],
    });
    expect(
      portraitTouchpadLayout(baseInput({ geometry: horizontalFold })),
    ).toBeNull();

    const verticalFold = phoneGeometry({
      width: 540,
      height: 1000,
      insets: { top: 0, right: 0, bottom: 0, left: 0 },
      regions: [{ kind: "division", x: 265, y: 0, width: 10, height: 1000 }],
    });
    expect(
      portraitTouchpadLayout(baseInput({ geometry: verticalFold })),
    ).toBeNull();
  });

  it("returns null on tablets and windows with side bar or window controls", () => {
    expect(
      portraitTouchpadLayout(
        baseInput({
          geometry: phoneGeometry({
            width: 768,
            height: 1024,
            regularWidth: true,
          }),
        }),
      ),
    ).toBeNull();
    expect(
      portraitTouchpadLayout(
        baseInput({ geometry: phoneGeometry({ barEdge: "left" }) }),
      ),
    ).toBeNull();
    expect(
      portraitTouchpadLayout(
        baseInput({
          geometry: phoneGeometry({
            windowControls: { x: 0, y: 0, width: 126, height: 56 },
          }),
        }),
      ),
    ).toBeNull();
  });

  it("returns null when screen is too short or too narrow", () => {
    expect(
      portraitTouchpadLayout(
        baseInput({
          geometry: phoneGeometry({ width: 390, height: 480 }),
          topInset: 90,
          toolbarHeight: 78,
        }),
      ),
    ).toBeNull();
    expect(
      portraitTouchpadLayout(
        baseInput({
          geometry: phoneGeometry({ width: 150, height: 800 }),
        }),
      ),
    ).toBeNull();
  });

  it("returns null when keyboard is open, PiP is active, or showing liveScreen / sharedWindow", () => {
    expect(
      portraitTouchpadLayout(baseInput({ keyboardOpen: true })),
    ).toBeNull();
    expect(portraitTouchpadLayout(baseInput({ pipActive: true }))).toBeNull();
    expect(portraitTouchpadLayout(baseInput({ liveScreen: true }))).toBeNull();
    expect(
      portraitTouchpadLayout(baseInput({ sharedWindow: true })),
    ).toBeNull();
  });
});

describe("useStandaloneTouchpadPreference", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    mockState.items.clear();
    mockState.storage.getItem.mockClear();
    mockState.storage.setItem.mockClear();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("defaults to false and remembers changes across remounts", async () => {
    let current = false;
    let update: (value: boolean) => void = () => {};

    function Probe() {
      const [enabled, setEnabled] = useStandaloneTouchpadPreference();
      current = enabled;
      update = setEnabled;
      return createElement("div", { "data-enabled": String(enabled) });
    }

    await act(async () => root.render(createElement(Probe)));
    expect(current).toBe(false);

    await act(async () => update(true));
    expect(current).toBe(true);
    expect(mockState.items.get("cindy.mobile.remote-desktop.standalone-touchpad.v1")).toBe("true");

    act(() => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    expect(current).toBe(true);
  });
});

describe("PortraitTouchpad and FoldTouchpad", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    Object.keys(mockState.views).forEach((key) => delete mockState.views[key]);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it("sends move, single-finger tap, two-finger right-click tap, and two-finger scroll messages", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(PortraitTouchpad, { send, enabled: true })));

    const surface = mockState.views["remoteDesktop.portraitTouchpadSurface"] as {
      accessibilityLabel: string;
      accessibilityHint: string;
      onResponderGrant: (e: unknown) => void;
      onResponderMove: (e: unknown) => void;
      onResponderRelease: () => void;
      onResponderTerminate: () => void;
    };
    const left = mockState.views["remoteDesktop.portraitTouchpadLeft"] as {
      accessibilityLabel: string;
      onTouchStart: (e?: unknown) => void;
      onTouchEnd: (e?: unknown) => void;
      onAccessibilityAction: () => void;
    };
    const right = mockState.views["remoteDesktop.portraitTouchpadRight"] as {
      accessibilityLabel: string;
      onTouchStart: (e?: unknown) => void;
      onTouchEnd: (e?: unknown) => void;
      onAccessibilityAction: () => void;
    };

    expect(surface.accessibilityLabel).toBe("remoteDesktop.standaloneTouchpad");
    expect(surface.accessibilityHint).toBe(
      "remoteDesktop.standaloneTouchpadHint",
    );
    expect(left.accessibilityLabel).toBe("remoteDesktop.leftClick");
    expect(right.accessibilityLabel).toBe("remoteDesktop.rightClick");

    act(() => surface.onResponderGrant({ nativeEvent: { pageX: 20, pageY: 40 } }));
    act(() => surface.onResponderMove({ nativeEvent: { pageX: 35, pageY: 50 } }));
    act(() => surface.onResponderRelease());
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", dx: 15, dy: 10 },
      { type: "nativeTouchpad", phase: "end" },
    ]);

    sent.length = 0;
    act(() => surface.onResponderGrant({ nativeEvent: { pageX: 20, pageY: 40 } }));
    act(() => surface.onResponderRelease());
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", tap: true },
      { type: "nativeTouchpad", phase: "end" },
    ]);

    sent.length = 0;
    act(() =>
      surface.onResponderGrant({
        nativeEvent: {
          touches: [
            { pageX: 40, pageY: 60 },
            { pageX: 80, pageY: 60 },
          ],
        },
      }),
    );
    act(() => surface.onResponderRelease());
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", tap: true, button: 2 },
      { type: "nativeTouchpad", phase: "end" },
    ]);

    sent.length = 0;
    act(() =>
      surface.onResponderGrant({
        nativeEvent: {
          touches: [
            { pageX: 40, pageY: 100 },
            { pageX: 80, pageY: 100 },
          ],
        },
      }),
    );
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          touches: [
            { pageX: 40, pageY: 80 },
            { pageX: 80, pageY: 80 },
          ],
        },
      }),
    );
    act(() => surface.onResponderMove({ nativeEvent: { pageX: 120, pageY: 120 } }));
    act(() => surface.onResponderRelease());
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", scrollDx: 0, scrollDy: 20 },
      { type: "nativeTouchpad", phase: "end" },
    ]);

    sent.length = 0;
    act(() => left.onTouchStart({ nativeEvent: { identifier: "1" } }));
    act(() =>
      surface.onResponderGrant({
        nativeEvent: {
          target: "surface",
          touches: [
            { pageX: 10, pageY: 200, target: "leftBtn" },
            { pageX: 50, pageY: 60, target: "surface" },
          ],
        },
      }),
    );
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          target: "surface",
          touches: [
            { pageX: 10, pageY: 200, target: "leftBtn" },
            { pageX: 70, pageY: 75, target: "surface" },
          ],
        },
      }),
    );
    act(() => surface.onResponderRelease());
    act(() => left.onTouchEnd({ nativeEvent: { identifier: "1" } }));
    expect(sent).toEqual([
      { type: "nativeTouchpad", button: 0, down: true },
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", dx: 20, dy: 15 },
      { type: "nativeTouchpad", phase: "end" },
      { type: "nativeTouchpad", button: 0, down: false },
    ]);

    sent.length = 0;
    act(() => right.onAccessibilityAction());
    expect(sent).toEqual([{ type: "nativeTouchpad", tap: true, button: 2 }]);
  });

  it("releases held left button when disabled or unmounted", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(PortraitTouchpad, { send, enabled: true })));

    const left = mockState.views["remoteDesktop.portraitTouchpadLeft"] as {
      onTouchStart: (e?: unknown) => void;
    };
    act(() => left.onTouchStart({ nativeEvent: { identifier: "1" } }));
    expect(sent).toEqual([{ type: "nativeTouchpad", button: 0, down: true }]);

    sent.length = 0;
    act(() => root.render(createElement(PortraitTouchpad, { send, enabled: false })));
    expect(sent).toContainEqual({ type: "releaseInput" });
  });

  it("preserves FoldTouchpad default testID and single-finger behavior", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(FoldTouchpad, { send, enabled: true })));

    const pad = mockState.views["remoteDesktop.foldTouchpad"] as {
      accessibilityLabel: string;
      onResponderGrant: (e: unknown) => void;
      onResponderMove: (e: unknown) => void;
      onResponderRelease: () => void;
      onResponderTerminate: () => void;
    };
    expect(pad.accessibilityLabel).toBe("remoteDesktop.pointer");
    act(() => pad.onResponderGrant({ nativeEvent: { pageX: 50, pageY: 550 } }));
    act(() => pad.onResponderMove({ nativeEvent: { pageX: 70, pageY: 560 } }));
    act(() => pad.onResponderRelease());
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", dx: 20, dy: 10 },
      { type: "nativeTouchpad", phase: "end" },
    ]);
  });
});
