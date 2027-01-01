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

  it("logs safe diagnostic warnings on read and write failures while keeping fallback behavior", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const readError = Object.assign(new Error("raw-storage-path"), {
        code: "EIO",
      });
      mockState.storage.getItem.mockRejectedValueOnce(readError);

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
      expect(warn).toHaveBeenCalledWith(
        "[remote-desktop] standalone touchpad preference read failed",
        { code: "EIO" },
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain("raw-storage-path");

      warn.mockClear();
      const writeError = new RangeError("raw-quota-detail");
      mockState.storage.setItem.mockRejectedValueOnce(writeError);
      await act(async () => update(true));
      expect(current).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        "[remote-desktop] standalone touchpad preference write failed",
        { code: "RangeError" },
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain("raw-quota-detail");

      await act(async () => update(false));
      expect(
        mockState.items.get("cindy.mobile.remote-desktop.standalone-touchpad.v1"),
      ).toBe("false");
    } finally {
      warn.mockRestore();
    }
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
          identifier: "2",
          target: "surface",
          touches: [
            { identifier: "1", pageX: 10, pageY: 200, target: "leftBtn" },
            { identifier: "2", pageX: 50, pageY: 60, target: "surface" },
          ],
          changedTouches: [
            { identifier: "2", pageX: 50, pageY: 60, target: "surface" },
          ],
        },
      }),
    );
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          identifier: "2",
          target: "surface",
          touches: [
            { identifier: "1", pageX: 10, pageY: 200, target: "leftBtn" },
            { identifier: "2", pageX: 70, pageY: 75, target: "surface" },
          ],
          changedTouches: [
            { identifier: "2", pageX: 70, pageY: 75, target: "surface" },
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

  it("sends a single right-click (never left-click) when two fingers land and lift sequentially without moving", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(PortraitTouchpad, { send, enabled: true })));

    const surface = mockState.views["remoteDesktop.portraitTouchpadSurface"] as {
      onResponderGrant: (e: unknown) => void;
      onResponderStart?: (e: unknown) => void;
      onResponderEnd?: (e: unknown) => void;
      onResponderRelease: (e?: unknown) => void;
      onTouchStart?: (e: unknown) => void;
      onTouchEnd?: (e: unknown) => void;
    };
    const f1 = { identifier: "1", pageX: 40, pageY: 60, target: "surface" };
    const f2 = { identifier: "2", pageX: 90, pageY: 60, target: "surface" };

    act(() => {
      surface.onResponderGrant({
        nativeEvent: { ...f1, touches: [f1], changedTouches: [f1] },
      });
      surface.onTouchStart?.({
        nativeEvent: { ...f1, touches: [f1], changedTouches: [f1] },
      });
    });
    act(() => {
      surface.onResponderStart?.({
        nativeEvent: { ...f2, touches: [f1, f2], changedTouches: [f2] },
      });
      surface.onTouchStart?.({
        nativeEvent: { ...f2, touches: [f1, f2], changedTouches: [f2] },
      });
    });
    act(() => {
      surface.onResponderEnd?.({
        nativeEvent: { ...f1, touches: [f2], changedTouches: [f1] },
      });
      surface.onTouchEnd?.({
        nativeEvent: { ...f1, touches: [f2], changedTouches: [f1] },
      });
    });
    act(() => {
      surface.onResponderRelease({
        nativeEvent: { ...f2, touches: [], changedTouches: [f2] },
      });
      surface.onTouchEnd?.({
        nativeEvent: { ...f2, touches: [], changedTouches: [f2] },
      });
    });

    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", tap: true, button: 2 },
      { type: "nativeTouchpad", phase: "end" },
    ]);
  });

  it("switches from single-finger move to two-finger scroll without jumping and ignores remaining finger movement after one lifts", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(PortraitTouchpad, { send, enabled: true })));

    const surface = mockState.views["remoteDesktop.portraitTouchpadSurface"] as {
      onResponderGrant: (e: unknown) => void;
      onResponderStart?: (e: unknown) => void;
      onResponderMove: (e: unknown) => void;
      onResponderEnd?: (e: unknown) => void;
      onResponderRelease: (e?: unknown) => void;
      onTouchStart?: (e: unknown) => void;
      onTouchEnd?: (e: unknown) => void;
    };
    const f1Start = { identifier: "1", pageX: 40, pageY: 100, target: "label" };
    const f1Moved = { identifier: "1", pageX: 60, pageY: 110, target: "label" };
    const f2Land = { identifier: "2", pageX: 120, pageY: 110, target: "surface" };
    const f1Scroll = { identifier: "1", pageX: 60, pageY: 90, target: "label" };
    const f2Scroll = { identifier: "2", pageX: 120, pageY: 90, target: "surface" };
    const f1AfterLift = { identifier: "1", pageX: 95, pageY: 130, target: "label" };

    act(() => {
      surface.onResponderGrant({
        nativeEvent: { ...f1Start, touches: [f1Start], changedTouches: [f1Start] },
      });
      surface.onTouchStart?.({
        nativeEvent: { ...f1Start, touches: [f1Start], changedTouches: [f1Start] },
      });
    });
    act(() =>
      surface.onResponderMove({
        nativeEvent: { ...f1Moved, touches: [f1Moved], changedTouches: [f1Moved] },
      }),
    );
    act(() => {
      surface.onResponderStart?.({
        nativeEvent: {
          ...f2Land,
          touches: [f1Moved, f2Land],
          changedTouches: [f2Land],
        },
      });
      surface.onTouchStart?.({
        nativeEvent: {
          ...f2Land,
          touches: [f1Moved, f2Land],
          changedTouches: [f2Land],
        },
      });
    });
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          ...f2Scroll,
          touches: [f1Scroll, f2Scroll],
          changedTouches: [f1Scroll, f2Scroll],
        },
      }),
    );
    act(() => {
      surface.onResponderEnd?.({
        nativeEvent: { ...f2Scroll, touches: [f1Scroll], changedTouches: [f2Scroll] },
      });
      surface.onTouchEnd?.({
        nativeEvent: { ...f2Scroll, touches: [f1Scroll], changedTouches: [f2Scroll] },
      });
    });
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          ...f1AfterLift,
          touches: [f1AfterLift],
          changedTouches: [f1AfterLift],
        },
      }),
    );
    act(() => {
      surface.onResponderRelease({
        nativeEvent: {
          ...f1AfterLift,
          touches: [],
          changedTouches: [f1AfterLift],
        },
      });
      surface.onTouchEnd?.({
        nativeEvent: {
          ...f1AfterLift,
          touches: [],
          changedTouches: [f1AfterLift],
        },
      });
    });

    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", dx: 20, dy: 10 },
      { type: "nativeTouchpad", scrollDx: 0, scrollDy: 20 },
      { type: "nativeTouchpad", phase: "end" },
    ]);
  });

  it.each([
    ["left", "remoteDesktop.portraitTouchpadLeft", 0],
    ["right", "remoteDesktop.portraitTouchpadRight", 2],
  ] as const)(
    "keeps pointer moving and avoids spurious right-click when %s button is pressed after a finger is already on the touchpad",
    (_name, buttonTestId, buttonCode) => {
      const sent: object[] = [];
      const send = (message: object) => sent.push(message);
      act(() => root.render(createElement(PortraitTouchpad, { send, enabled: true })));

      const surface = mockState.views["remoteDesktop.portraitTouchpadSurface"] as {
        onResponderGrant: (e: unknown) => void;
        onResponderStart?: (e: unknown) => void;
        onResponderMove: (e: unknown) => void;
        onResponderEnd?: (e: unknown) => void;
        onResponderRelease: (e?: unknown) => void;
        onTouchStart?: (e: unknown) => void;
        onTouchEnd?: (e: unknown) => void;
      };
      const btnView = mockState.views[buttonTestId] as {
        onTouchStart: (e?: unknown) => void;
        onTouchEnd: (e?: unknown) => void;
      };

      const pad0 = { identifier: "pad1", pageX: 40, pageY: 60, target: "surface" };
      const btn = { identifier: "btn1", pageX: 20, pageY: 240, target: buttonTestId };
      const pad1 = { identifier: "pad1", pageX: 65, pageY: 75, target: "surface" };
      const pad2 = { identifier: "pad1", pageX: 90, pageY: 95, target: "surface" };

      act(() => {
        surface.onResponderGrant({
          nativeEvent: { ...pad0, touches: [pad0], changedTouches: [pad0] },
        });
        surface.onTouchStart?.({
          nativeEvent: { ...pad0, touches: [pad0], changedTouches: [pad0] },
        });
      });
      act(() => {
        surface.onResponderStart?.({
          nativeEvent: { ...btn, touches: [pad0, btn], changedTouches: [btn] },
        });
        btnView.onTouchStart({
          nativeEvent: { ...btn, touches: [pad0, btn], changedTouches: [btn] },
        });
      });
      act(() =>
        surface.onResponderMove({
          nativeEvent: { ...pad1, touches: [pad1, btn], changedTouches: [pad1] },
        }),
      );
      act(() => {
        surface.onResponderEnd?.({
          nativeEvent: { ...btn, touches: [pad1], changedTouches: [btn] },
        });
        btnView.onTouchEnd({
          nativeEvent: { ...btn, touches: [pad1], changedTouches: [btn] },
        });
      });
      act(() =>
        surface.onResponderMove({
          nativeEvent: { ...pad2, touches: [pad2], changedTouches: [pad2] },
        }),
      );
      act(() => {
        surface.onResponderRelease({
          nativeEvent: { ...pad2, touches: [], changedTouches: [pad2] },
        });
        surface.onTouchEnd?.({
          nativeEvent: { ...pad2, touches: [], changedTouches: [pad2] },
        });
      });

      expect(sent).toEqual([
        { type: "nativeTouchpad", phase: "start" },
        { type: "nativeTouchpad", button: buttonCode, down: true },
        { type: "nativeTouchpad", dx: 25, dy: 15 },
        { type: "nativeTouchpad", button: buttonCode, down: false },
        { type: "nativeTouchpad", dx: 25, dy: 20 },
        { type: "nativeTouchpad", phase: "end" },
      ]);

      sent.length = 0;
      act(() => {
        surface.onResponderGrant({
          nativeEvent: { ...pad0, touches: [pad0], changedTouches: [pad0] },
        });
        surface.onTouchStart?.({
          nativeEvent: { ...pad0, touches: [pad0], changedTouches: [pad0] },
        });
      });
      act(() => {
        surface.onResponderStart?.({
          nativeEvent: { ...btn, touches: [pad0, btn], changedTouches: [btn] },
        });
        btnView.onTouchStart({
          nativeEvent: { ...btn, touches: [pad0, btn], changedTouches: [btn] },
        });
      });
      act(() => {
        surface.onResponderEnd?.({
          nativeEvent: { ...btn, touches: [pad0], changedTouches: [btn] },
        });
        btnView.onTouchEnd({
          nativeEvent: { ...btn, touches: [pad0], changedTouches: [btn] },
        });
      });
      act(() => {
        surface.onResponderRelease({
          nativeEvent: { ...pad0, touches: [], changedTouches: [pad0] },
        });
        surface.onTouchEnd?.({
          nativeEvent: { ...pad0, touches: [], changedTouches: [pad0] },
        });
      });
      expect(sent).not.toContainEqual({
        type: "nativeTouchpad",
        tap: true,
        button: 2,
      });
    },
  );

  it("ignores a mouse-button finger batched in the same changedTouches as the touchpad finger while still recognizing two simultaneous pad fingers", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(PortraitTouchpad, { send, enabled: true })));

    const surface = mockState.views["remoteDesktop.portraitTouchpadSurface"] as {
      onResponderGrant: (e: unknown) => void;
      onResponderMove: (e: unknown) => void;
      onResponderRelease: (e?: unknown) => void;
      onTouchStart?: (e: unknown) => void;
      onTouchEnd?: (e: unknown) => void;
    };
    const left = mockState.views["remoteDesktop.portraitTouchpadLeft"] as {
      onTouchStart: (e?: unknown) => void;
      onTouchEnd: (e?: unknown) => void;
    };

    const btn = {
      identifier: "btn1",
      pageX: 20,
      pageY: 240,
      target: "leftBtn",
    };
    const pad0 = {
      identifier: "pad1",
      pageX: 50,
      pageY: 80,
      target: "surface",
    };
    const pad1 = {
      identifier: "pad1",
      pageX: 80,
      pageY: 100,
      target: "surface",
    };

    act(() => {
      left.onTouchStart({
        nativeEvent: {
          ...btn,
          touches: [pad0, btn],
          changedTouches: [pad0, btn],
        },
      });
      surface.onResponderGrant({
        nativeEvent: {
          ...pad0,
          touches: [pad0, btn],
          changedTouches: [pad0, btn],
        },
      });
      surface.onTouchStart?.({
        nativeEvent: {
          ...pad0,
          touches: [pad0, btn],
          changedTouches: [pad0, btn],
        },
      });
    });
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          ...pad1,
          touches: [pad1, btn],
          changedTouches: [pad1],
        },
      }),
    );
    act(() => {
      surface.onResponderRelease({
        nativeEvent: { ...pad1, touches: [btn], changedTouches: [pad1] },
      });
      surface.onTouchEnd?.({
        nativeEvent: { ...pad1, touches: [btn], changedTouches: [pad1] },
      });
      left.onTouchEnd({
        nativeEvent: { ...btn, touches: [], changedTouches: [btn] },
      });
    });

    expect(sent).toEqual([
      { type: "nativeTouchpad", button: 0, down: true },
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", dx: 30, dy: 20 },
      { type: "nativeTouchpad", phase: "end" },
      { type: "nativeTouchpad", button: 0, down: false },
    ]);

    sent.length = 0;
    const f1 = { identifier: "p1", pageX: 40, pageY: 80, target: "surface" };
    const f2 = { identifier: "p2", pageX: 90, pageY: 80, target: "surface" };
    act(() => {
      surface.onResponderGrant({
        nativeEvent: { ...f1, touches: [f1, f2], changedTouches: [f1, f2] },
      });
      surface.onTouchStart?.({
        nativeEvent: { ...f1, touches: [f1, f2], changedTouches: [f1, f2] },
      });
    });
    act(() => {
      surface.onResponderRelease({
        nativeEvent: { ...f1, touches: [], changedTouches: [f1, f2] },
      });
      surface.onTouchEnd?.({
        nativeEvent: { ...f1, touches: [], changedTouches: [f1, f2] },
      });
    });
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", tap: true, button: 2 },
      { type: "nativeTouchpad", phase: "end" },
    ]);
  });

  it("rejects two-finger tap when fingers spread in opposite directions or one finger exceeds tap tolerance, while keeping normal two-finger tap and scroll", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(PortraitTouchpad, { send, enabled: true })));

    const surface = mockState.views["remoteDesktop.portraitTouchpadSurface"] as {
      onResponderGrant: (e: unknown) => void;
      onResponderMove: (e: unknown) => void;
      onResponderRelease: (e?: unknown) => void;
      onTouchStart?: (e: unknown) => void;
      onTouchEnd?: (e: unknown) => void;
    };

    const a0 = { identifier: "a", pageX: 80, pageY: 100, target: "surface" };
    const b0 = { identifier: "b", pageX: 120, pageY: 100, target: "surface" };
    const a1 = { identifier: "a", pageX: 40, pageY: 100, target: "surface" };
    const b1 = { identifier: "b", pageX: 160, pageY: 100, target: "surface" };

    act(() => {
      surface.onResponderGrant({
        nativeEvent: { ...a0, touches: [a0, b0], changedTouches: [a0, b0] },
      });
      surface.onTouchStart?.({
        nativeEvent: { ...a0, touches: [a0, b0], changedTouches: [a0, b0] },
      });
    });
    act(() =>
      surface.onResponderMove({
        nativeEvent: { ...a1, touches: [a1, b1], changedTouches: [a1, b1] },
      }),
    );
    act(() => {
      surface.onResponderRelease({
        nativeEvent: { ...a1, touches: [], changedTouches: [a1, b1] },
      });
      surface.onTouchEnd?.({
        nativeEvent: { ...a1, touches: [], changedTouches: [a1, b1] },
      });
    });
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", phase: "end" },
    ]);

    sent.length = 0;
    const bDrift = { identifier: "b", pageX: 130, pageY: 100, target: "surface" };
    act(() => {
      surface.onResponderGrant({
        nativeEvent: { ...a0, touches: [a0, b0], changedTouches: [a0, b0] },
      });
      surface.onTouchStart?.({
        nativeEvent: { ...a0, touches: [a0, b0], changedTouches: [a0, b0] },
      });
    });
    act(() =>
      surface.onResponderMove({
        nativeEvent: { ...bDrift, touches: [a0, bDrift], changedTouches: [bDrift] },
      }),
    );
    act(() => {
      surface.onResponderRelease({
        nativeEvent: { ...a0, touches: [], changedTouches: [a0, bDrift] },
      });
      surface.onTouchEnd?.({
        nativeEvent: { ...a0, touches: [], changedTouches: [a0, bDrift] },
      });
    });
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", phase: "end" },
    ]);

    sent.length = 0;
    const aSmall = { identifier: "a", pageX: 82, pageY: 101, target: "surface" };
    const bSmall = { identifier: "b", pageX: 122, pageY: 101, target: "surface" };
    act(() => {
      surface.onResponderGrant({
        nativeEvent: { ...a0, touches: [a0, b0], changedTouches: [a0, b0] },
      });
      surface.onTouchStart?.({
        nativeEvent: { ...a0, touches: [a0, b0], changedTouches: [a0, b0] },
      });
    });
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          ...aSmall,
          touches: [aSmall, bSmall],
          changedTouches: [aSmall, bSmall],
        },
      }),
    );
    act(() => {
      surface.onResponderRelease({
        nativeEvent: { ...aSmall, touches: [], changedTouches: [aSmall, bSmall] },
      });
      surface.onTouchEnd?.({
        nativeEvent: { ...aSmall, touches: [], changedTouches: [aSmall, bSmall] },
      });
    });
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", tap: true, button: 2 },
      { type: "nativeTouchpad", phase: "end" },
    ]);
  });

  it("re-anchors without jumping when lifting and re-placing the touchpad finger while holding the left button", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(PortraitTouchpad, { send, enabled: true })));

    const surface = mockState.views["remoteDesktop.portraitTouchpadSurface"] as {
      onResponderGrant: (e: unknown) => void;
      onResponderMove: (e: unknown) => void;
      onResponderRelease: (e?: unknown) => void;
      onTouchStart?: (e: unknown) => void;
      onTouchEnd?: (e: unknown) => void;
    };
    const left = mockState.views["remoteDesktop.portraitTouchpadLeft"] as {
      onTouchStart: (e?: unknown) => void;
      onTouchEnd: (e?: unknown) => void;
    };

    const btn = { identifier: "btn1", pageX: 20, pageY: 240, target: "leftBtn" };
    const p1Start = { identifier: "p1", pageX: 50, pageY: 80, target: "surface" };
    const p1End = { identifier: "p1", pageX: 80, pageY: 80, target: "surface" };
    const p2Start = { identifier: "p2", pageX: 20, pageY: 120, target: "surface" };
    const p2End = { identifier: "p2", pageX: 35, pageY: 130, target: "surface" };

    act(() => {
      left.onTouchStart({
        nativeEvent: { ...btn, touches: [btn], changedTouches: [btn] },
      });
      surface.onResponderGrant({
        nativeEvent: {
          ...p1Start,
          touches: [btn, p1Start],
          changedTouches: [p1Start],
        },
      });
      surface.onTouchStart?.({
        nativeEvent: {
          ...p1Start,
          touches: [btn, p1Start],
          changedTouches: [p1Start],
        },
      });
    });
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          ...p1End,
          touches: [btn, p1End],
          changedTouches: [p1End],
        },
      }),
    );
    act(() =>
      surface.onTouchEnd?.({
        nativeEvent: { ...p1End, touches: [btn], changedTouches: [p1End] },
      }),
    );
    act(() =>
      surface.onTouchStart?.({
        nativeEvent: {
          ...p2Start,
          touches: [btn, p2Start],
          changedTouches: [p2Start],
        },
      }),
    );
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          ...p2End,
          touches: [btn, p2End],
          changedTouches: [p2End],
        },
      }),
    );
    act(() => {
      surface.onResponderRelease({
        nativeEvent: { ...p2End, touches: [btn], changedTouches: [p2End] },
      });
      surface.onTouchEnd?.({
        nativeEvent: { ...p2End, touches: [btn], changedTouches: [p2End] },
      });
      left.onTouchEnd({
        nativeEvent: { ...btn, touches: [], changedTouches: [btn] },
      });
    });

    expect(sent).toEqual([
      { type: "nativeTouchpad", button: 0, down: true },
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", dx: 30, dy: 0 },
      { type: "nativeTouchpad", dx: 15, dy: 10 },
      { type: "nativeTouchpad", phase: "end" },
      { type: "nativeTouchpad", button: 0, down: false },
    ]);
  });

  it("keeps dragging normally while holding the left button and excludes the button finger from touchpad gestures", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(PortraitTouchpad, { send, enabled: true })));

    const surface = mockState.views["remoteDesktop.portraitTouchpadSurface"] as {
      onResponderGrant: (e: unknown) => void;
      onResponderStart?: (e: unknown) => void;
      onResponderMove: (e: unknown) => void;
      onResponderRelease: (e?: unknown) => void;
    };
    const left = mockState.views["remoteDesktop.portraitTouchpadLeft"] as {
      onTouchStart: (e?: unknown) => void;
      onTouchEnd: (e?: unknown) => void;
    };
    const labelWrap = mockState.views["remoteDesktop.portraitTouchpadSurface.label"] as
      | { pointerEvents?: string }
      | undefined;
    expect(labelWrap?.pointerEvents).toBe("none");

    const btn = { identifier: "btn1", pageX: 20, pageY: 240, target: "leftBtn" };
    const padStart = { identifier: "pad1", pageX: 50, pageY: 60, target: "surface" };
    const padMove = { identifier: "pad1", pageX: 75, pageY: 80, target: "surface" };

    act(() =>
      left.onTouchStart({
        nativeEvent: { ...btn, touches: [btn], changedTouches: [btn] },
      }),
    );
    act(() =>
      surface.onResponderGrant({
        nativeEvent: {
          ...padStart,
          touches: [btn, padStart],
          changedTouches: [padStart],
        },
      }),
    );
    act(() =>
      surface.onResponderMove({
        nativeEvent: {
          ...padMove,
          touches: [btn, padMove],
          changedTouches: [padMove],
        },
      }),
    );
    act(() =>
      surface.onResponderRelease({
        nativeEvent: { ...padMove, touches: [btn], changedTouches: [padMove] },
      }),
    );
    act(() =>
      left.onTouchEnd({
        nativeEvent: { ...btn, touches: [], changedTouches: [btn] },
      }),
    );

    expect(sent).toEqual([
      { type: "nativeTouchpad", button: 0, down: true },
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", dx: 25, dy: 20 },
      { type: "nativeTouchpad", phase: "end" },
      { type: "nativeTouchpad", button: 0, down: false },
    ]);
  });

  it("keeps FoldTouchpad multi-finger behavior identical to main when multiTouch is not enabled", () => {
    const sent: object[] = [];
    const send = (message: object) => sent.push(message);
    act(() => root.render(createElement(FoldTouchpad, { send, enabled: true })));

    const pad = mockState.views["remoteDesktop.foldTouchpad"] as {
      onResponderGrant: (e: unknown) => void;
      onResponderStart?: (e: unknown) => void;
      onResponderMove: (e: unknown) => void;
      onResponderEnd?: (e: unknown) => void;
      onResponderRelease: (e?: unknown) => void;
    };
    const f1 = { identifier: "1", pageX: 40, pageY: 100, target: "fold" };
    const f2 = { identifier: "2", pageX: 90, pageY: 100, target: "fold" };

    act(() =>
      pad.onResponderGrant({
        nativeEvent: { ...f1, touches: [f1], changedTouches: [f1] },
      }),
    );
    act(() =>
      pad.onResponderStart?.({
        nativeEvent: { ...f2, touches: [f1, f2], changedTouches: [f2] },
      }),
    );
    act(() =>
      pad.onResponderMove({
        nativeEvent: {
          identifier: "1",
          pageX: 40,
          pageY: 80,
          target: "fold",
          touches: [
            { identifier: "1", pageX: 40, pageY: 80, target: "fold" },
            { identifier: "2", pageX: 90, pageY: 80, target: "fold" },
          ],
          changedTouches: [
            { identifier: "1", pageX: 40, pageY: 80, target: "fold" },
            { identifier: "2", pageX: 90, pageY: 80, target: "fold" },
          ],
        },
      }),
    );
    act(() =>
      pad.onResponderEnd?.({
        nativeEvent: {
          identifier: "2",
          pageX: 90,
          pageY: 80,
          target: "fold",
          touches: [{ identifier: "1", pageX: 40, pageY: 80, target: "fold" }],
          changedTouches: [{ identifier: "2", pageX: 90, pageY: 80, target: "fold" }],
        },
      }),
    );
    act(() =>
      pad.onResponderRelease({
        nativeEvent: {
          identifier: "1",
          pageX: 40,
          pageY: 80,
          target: "fold",
          touches: [],
          changedTouches: [{ identifier: "1", pageX: 40, pageY: 80, target: "fold" }],
        },
      }),
    );

    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", dx: 0, dy: -20 },
      { type: "nativeTouchpad", phase: "end" },
    ]);

    sent.length = 0;
    act(() =>
      pad.onResponderGrant({
        nativeEvent: { ...f1, touches: [f1, f2], changedTouches: [f1, f2] },
      }),
    );
    act(() =>
      pad.onResponderRelease({
        nativeEvent: { ...f1, touches: [], changedTouches: [f1, f2] },
      }),
    );
    expect(sent).toEqual([
      { type: "nativeTouchpad", phase: "start" },
      { type: "nativeTouchpad", tap: true },
      { type: "nativeTouchpad", phase: "end" },
    ]);
  });
});
