// @vitest-environment jsdom
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  props: null as any,
  hostProps: null as any,
  hide: vi.fn<() => Promise<void>>(),
  expand: vi.fn<() => Promise<void>>(),
  mode: "light",
  width: 400,
  divided: false,
  finish: undefined as undefined | ((result: { finished: boolean }) => void),
}));
vi.mock("@expo/ui/jetpack-compose", () => ({
  Host: ({ children, colorScheme }: any) => (
    <div data-scheme={colorScheme}>{children}</div>
  ),
  RNHostView: ({ children, ...rest }: any) => {
    native.hostProps = rest;
    return children;
  },
  ModalBottomSheet: ({ ref, ...props }: any) => {
    native.props = props;
    React.useImperativeHandle(
      ref,
      () => ({ hide: native.hide, expand: native.expand }),
      [],
    );
    return <div data-testid="native-sheet">{props.children}</div>;
  },
}));
vi.mock("@/session/NativeBottomSheet", () => import("@/session/NativeBottomSheet.android"));
vi.mock("@/session/useMobileKeyboardState", () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock("@/session/BlurBackdrop", () => ({ BlurBackdrop: () => null }));
vi.mock("@/hooks/useReduceMotion", () => ({ useReduceMotionEnabled: () => false }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  View: ({ children }: React.PropsWithChildren) => children,
  Pressable: () => null,
  KeyboardAvoidingView: ({ children }: React.PropsWithChildren) => children,
  Modal: ({ visible, children }: React.PropsWithChildren<{ visible: boolean }>) => visible ? children : null,
  Easing: { bezier: () => 0 },
  Animated: {
    View: ({ children }: React.PropsWithChildren) => children,
    Value: class { interpolate() { return 0; } },
    timing: () => ({ start: (finish: typeof native.finish) => { native.finish = finish; } }),
  },
  ScrollView: ({ children, nestedScrollEnabled }: any) => (
    <div data-nested-scroll={nestedScrollEnabled ? "true" : "false"}>{children}</div>
  ),
  StyleSheet: { create: (s: any) => s },
  useWindowDimensions: () => ({ width: native.width, height: 800 }),
}));
vi.mock("@/platform/gestureHandler", () => ({
  GestureHandlerRootView: ({ children }: any) => children,
}));
vi.mock("@/platform/AdaptiveWindowContext", () => ({
  useAdaptiveWindow: () => ({
    width: native.width, height: 800, barEdge: "none",
    regions: native.divided ? [{ kind: "division", x: 240, y: 0, width: 1, height: 800 }] : [],
    insets: { left: 0, top: 0, right: 0, bottom: 0 },
  }),
  FloatingSheetContext: { Provider: ({ children }: React.PropsWithChildren) => children },
  PaneViewportProvider: ({ children }: any) => children,
}));
vi.mock("@/theme", () => ({
  useThemedStyles: () => ({}),
  useTheme: () => ({
    mode: native.mode,
    colors: {
      surfaceElevated: "surface",
      textPrimary: "text",
      overlay: "scrim",
    },
  }),
}));

import { SheetModal } from "@/session/SheetModal";
import { SessionActionSheetFrame } from "@/session/SessionActionSheetFrame.android";
import { NativeBottomSheet } from "@/session/NativeBottomSheet.android";

let root: Root;
let container: HTMLDivElement;
let frames: Map<number, FrameRequestCallback>;
function flushFrames() {
  act(() => {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach((callback) => callback(0));
  });
}
beforeEach(() => {
  frames = new Map();
  let nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  native.hide.mockReset().mockResolvedValue();
  native.expand.mockReset().mockResolvedValue();
  native.mode = "light";
  native.width = 400;
  native.divided = false;
  native.finish = undefined;
  native.hostProps = null;
  native.props = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe.each([SessionActionSheetFrame, NativeBottomSheet])(
  "Android native sheet lifecycle (%s)",
  (Frame) => {
    it("waits for native hide and unmount before opening the next dialog, exactly once", async () => {
      let finish!: () => void;
      native.hide.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const closed = vi.fn(() =>
        expect(
          container.querySelector('[data-testid="native-sheet"]'),
        ).toBeNull(),
      );
      const render = (visible: boolean) =>
        act(() =>
          root.render(
            <Frame visible={visible} onClose={vi.fn()} onClosed={closed}>
              actions
            </Frame>,
          ),
        );
      render(false);
      expect(closed).not.toHaveBeenCalled();
      render(true);
      render(false);
      expect(native.hide).toHaveBeenCalledOnce();
      expect(container.textContent).toContain("actions");
      expect(closed).not.toHaveBeenCalled();
      await act(async () => {
        finish();
      });
      expect(closed).not.toHaveBeenCalled();
      flushFrames();
      expect(closed).toHaveBeenCalledOnce();
      render(false);
      expect(closed).toHaveBeenCalledOnce();
    });

    it("waits for the native swipe, scrim or Back dismissal animation", async () => {
      let finish!: () => void;
      native.hide.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const closed = vi.fn();
      function Presenter() {
        const [visible, setVisible] = useState(true);
        return (
          <Frame
            visible={visible}
            onClose={() => setVisible(false)}
            onClosed={closed}
          >
            actions
          </Frame>
        );
      }
      act(() => root.render(<Presenter />));
      act(() => native.props.onDismissRequest());
      expect(container.textContent).toContain("actions");
      expect(native.hide).toHaveBeenCalledOnce();
      expect(closed).not.toHaveBeenCalled();
      await act(async () => {
        finish();
      });

      flushFrames();
      expect(closed).toHaveBeenCalledOnce();
      expect(container.textContent).toBe("");
    });

    it("does not let an old hide completion dismiss a newly reopened sheet", async () => {
      let finish!: () => void;
      native.hide.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const closed = vi.fn();
      const render = (visible: boolean) =>
        act(() =>
          root.render(
            <Frame visible={visible} onClose={vi.fn()} onClosed={closed}>
              actions
            </Frame>,
          ),
        );
      render(true);
      render(false);
      render(true);
      await act(async () => {
        finish();
      });
      expect(container.textContent).toContain("actions");
      expect(native.expand).toHaveBeenCalledOnce();
      expect(closed).not.toHaveBeenCalled();
    });

    it.each(["light", "dark"])(
      "passes the %s theme and semantic surface/scrim to Compose",
      (mode) => {
        native.mode = mode;
        act(() =>
          root.render(
            <Frame visible onClose={vi.fn()}>
              actions
            </Frame>,
          ),
        );
        expect(
          container.querySelector("[data-scheme]")?.getAttribute("data-scheme"),
        ).toBe(mode);
        expect(native.props).toMatchObject({
          containerColor: "surface",
          contentColor: "text",
          scrimColor: "scrim",
          skipPartiallyExpanded: true,
        });
      },
    );
  },
);

it.each([SessionActionSheetFrame, NativeBottomSheet])(
  "keeps the bottom-sheet width and only matches the content height (%s)",
  (Frame) => {
    act(() =>
      root.render(
        <Frame visible onClose={vi.fn()}>
          actions
        </Frame>,
      ),
    );
    expect(native.hostProps.matchContents).toEqual({ vertical: true });
  },
);

it("enables nested scrolling for the native action-sheet content", () => {
  act(() =>
    root.render(
      <SessionActionSheetFrame visible onClose={vi.fn()}>
        actions
      </SessionActionSheetFrame>,
    ),
  );
  expect(container.querySelector('[data-nested-scroll="true"]')).not.toBeNull();
});

function renderSheet(width: number, visible: boolean, onClosed: () => void, nativePresentation = true) {
  native.width = width;
  act(() => root.render(
    <SheetModal visible={visible} nativePresentation={nativePresentation}
      onClosed={onClosed} onRequestClose={vi.fn()} onBackdropPress={vi.fn()}>
      <input />
    </SheetModal>,
  ));
}

describe.each([[480, 720], [720, 480]])("Android split resize from %i to %i", (start, end) => {
  it("keeps a draft mounted until closed, then chooses the next presentation at the new width", async () => {
    const closed = vi.fn();
    renderSheet(start, true, closed);
    const draft = container.querySelector("input")!;
    draft.value = "new tag";
    renderSheet(end, true, closed);
    expect(container.querySelector("input")?.value).toBe("new tag");
    expect(closed).not.toHaveBeenCalled();
    renderSheet(end, false, closed);
    await act(async () => { native.finish?.({ finished: true }); });
    flushFrames();
    expect(closed).toHaveBeenCalledOnce();
    renderSheet(end, true, closed);
    expect(!!container.querySelector('[data-testid="native-sheet"]')).toBe(end < 600);
    expect(container.querySelector("input")?.value).toBe("");
  });

  it("delivers a pending selection exactly once when resized during dismissal", async () => {
    const closed = vi.fn();
    renderSheet(start, true, closed);
    renderSheet(start, false, closed);
    renderSheet(end, false, closed);
    expect(closed).not.toHaveBeenCalled();
    await act(async () => { native.finish?.({ finished: true }); });
    flushFrames();
    expect(closed).toHaveBeenCalledOnce();
    renderSheet(start, false, closed);
    flushFrames();
    expect(closed).toHaveBeenCalledOnce();
  });

  it("cancels the old dismissal when reopened in the other layout", async () => {
    const closed = vi.fn();
    renderSheet(start, true, closed);
    renderSheet(end, false, closed);
    const finish = native.finish;
    renderSheet(end, true, closed);
    await act(async () => { finish?.({ finished: true }); });
    flushFrames();
    expect(closed).not.toHaveBeenCalled();
    expect(container.querySelector("input")).not.toBeNull();
    expect(!!container.querySelector('[data-testid="native-sheet"]')).toBe(end < 600);
  });
});

it("switches to the compatible sheet when a fold divides the active window", () => {
  const closed = vi.fn();
  renderSheet(480, true, closed);
  native.divided = true;
  renderSheet(480, true, closed);
  expect(container.querySelector('[data-testid="native-sheet"]')).toBeNull();
  const draft = container.querySelector("input")!;
  draft.value = "after the fold";
  native.divided = false;
  renderSheet(480, true, closed);
  expect(container.querySelector("input")?.value).toBe("after the fold");
  expect(closed).not.toHaveBeenCalled();
});

it("respects an explicit presentation change without closing the sheet", () => {
  const closed = vi.fn();
  renderSheet(480, true, closed);
  expect(container.querySelector('[data-testid="native-sheet"]')).not.toBeNull();
  renderSheet(480, true, closed, false);
  expect(container.querySelector('[data-testid="native-sheet"]')).toBeNull();
  expect(container.querySelector("input")).not.toBeNull();
  expect(closed).not.toHaveBeenCalled();
});
