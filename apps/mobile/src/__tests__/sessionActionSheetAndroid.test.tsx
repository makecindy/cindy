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
  optionPress: new Map<string, () => void>(),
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
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  View: ({ children, testID, importantForAccessibility, pointerEvents }: {
    children?: React.ReactNode;
    testID?: string;
    importantForAccessibility?: string;
    pointerEvents?: string;
  }) => (
    <div data-testid={testID} aria-hidden={importantForAccessibility === "no-hide-descendants" || undefined}
      data-pointer-events={pointerEvents}>{children}</div>
  ),
  Pressable: ({ children, disabled, onPress, testID }: {
    children?: React.ReactNode;
    disabled?: boolean;
    onPress?(): void;
    testID?: string;
  }) => {
    if (testID && onPress) native.optionPress.set(testID, onPress);
    return <button data-testid={testID} disabled={disabled} onClick={onPress}>{children}</button>;
  },
  ScrollView: ({ children, nestedScrollEnabled }: any) => (
    <div data-nested-scroll={nestedScrollEnabled ? "true" : "false"}>{children}</div>
  ),
  StyleSheet: { create: (s: any) => s },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
vi.mock("@/platform/gestureHandler", () => ({
  GestureHandlerRootView: ({ children }: any) => children,
}));
vi.mock("@/platform/AdaptiveWindowContext", () => ({
  PaneViewportProvider: ({ children }: any) => children,
}));
vi.mock("@/theme", () => ({
  iconSize: { action: 20, lg: 16 },
  iconStroke: { regular: 2 },
  useThemedStyles: (makeStyles: (colors: object) => unknown) => makeStyles({}),
  useTheme: () => ({
    mode: native.mode,
    colors: {
      surfaceElevated: "surface",
      textPrimary: "text",
      overlay: "scrim",
    },
  }),
}));

vi.mock("@/session/SessionActionSheetFrame", () => import("@/session/SessionActionSheetFrame.android"));
vi.mock("@/components/AppText", () => ({ Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span> }));
vi.mock("lucide-react-native", () => ({ Check: () => null }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { HomeSectionOptionsSheet } from "@/session/HomeSectionOptionsSheet";
import { PinnedOptionsSheet } from "@/session/PinnedOptionsSheet";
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
  native.hostProps = null;
  native.props = null;
  native.optionPress.clear();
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

describe("home section menu actions during Android bottom-sheet exit", () => {
  function mountOptions(closesOnSelect = true) {
    let finishHide!: () => void;
    native.hide.mockImplementation(() => new Promise(resolve => { finishHide = resolve; }));
    const requested = vi.fn();
    const dismiss = vi.fn();
    const inline = vi.fn();
    const completed = vi.fn();
    let open!: (next: boolean) => void;
    function Presenter() {
      const [visible, setVisible] = useState(true);
      open = setVisible;
      const choose = (id: string) => {
        requested(id);
        setVisible(false);
      };
      return <HomeSectionOptionsSheet visible={visible} title="Home options" testID="home.testOptions" closesOnSelect={closesOnSelect}
        sections={[{ id: "navigation", items: [
          { id: "history", title: "Show hidden groups", testID: "home.testOptions.history", closesOnSelect: true, onPress: () => choose("history") },
          { id: "refresh", title: "Refresh list", testID: "home.testOptions.refresh", onPress: () => choose("refresh") },
          { id: "display", title: "Display mode", testID: "home.testOptions.display", closesOnSelect: false, onPress: inline },
        ] }]}
        onClose={() => { dismiss(); setVisible(false); }}
        onClosed={completed}
      />;
    }
    act(() => root.render(<Presenter />));
    return {
      requested, dismiss, completed, inline,
      option: (id: string) => container.querySelector<HTMLButtonElement>('[data-testid="home.testOptions.' + id + '"]')!,
      card: () => container.querySelector('[data-testid="home.testOptions"]'),
      reopen: () => act(() => open(true)),
      finish: async () => {
        await act(async () => finishHide());
        flushFrames();
      },
    };
  }

  it("makes retained options inert as soon as Android Back or drag starts the exit", async () => {
    const menu = mountOptions();
    const earlierPress = native.optionPress.get("home.testOptions.refresh")!;
    act(() => {
      native.props.onDismissRequest();
      earlierPress();
      native.props.onDismissRequest();
    });
    expect(menu.card()).not.toBeNull();
    expect(menu.completed).not.toHaveBeenCalled();
    act(() => {
      menu.option("history").click();
      earlierPress();
    });
    expect(menu.requested).not.toHaveBeenCalled();
    expect(menu.dismiss).toHaveBeenCalledOnce();
    expect(menu.option("history").disabled).toBe(true);
    expect(menu.card()?.getAttribute("aria-hidden")).toBe("true");
    expect(menu.card()?.getAttribute("data-pointer-events")).toBe("none");
    await menu.finish();
    expect(menu.card()).toBeNull();
    expect(menu.completed).toHaveBeenCalledOnce();
  });

  it("preserves the first chosen action while the native sheet is still dismissing", async () => {
    const menu = mountOptions();
    const earlierPress = native.optionPress.get("home.testOptions.refresh")!;
    act(() => menu.option("history").click());
    expect(menu.requested).toHaveBeenCalledExactlyOnceWith("history");
    expect(menu.completed).not.toHaveBeenCalled();
    act(earlierPress);
    expect(menu.requested).toHaveBeenCalledExactlyOnceWith("history");
    await menu.finish();
    expect(menu.completed).toHaveBeenCalledOnce();
  });

  it("consumes the first closing action before either selection can commit", async () => {
    const menu = mountOptions();
    const refresh = native.optionPress.get("home.testOptions.refresh")!;
    const history = native.optionPress.get("home.testOptions.history")!;
    act(() => {
      refresh();
      history();
      native.props.onDismissRequest();
    });
    expect(menu.requested).toHaveBeenCalledExactlyOnceWith("refresh");
    expect(menu.dismiss).not.toHaveBeenCalled();
    expect(native.hide).toHaveBeenCalledOnce();
    await menu.finish();
    expect(menu.completed).toHaveBeenCalledOnce();
  });

  it("permits an inline row until an opt-in row starts closing the mixed menu", async () => {
    const menu = mountOptions(false);
    const display = native.optionPress.get("home.testOptions.display")!;
    const history = native.optionPress.get("home.testOptions.history")!;
    act(() => {
      display();
      display();
      history();
      display();
    });
    expect(menu.inline).toHaveBeenCalledTimes(2);
    expect(menu.requested).toHaveBeenCalledExactlyOnceWith("history");
    expect(native.hide).toHaveBeenCalledOnce();
    await menu.finish();
  });

  it("lets the actual pinned options change both view and sort without closing", () => {
    const view = vi.fn();
    const sort = vi.fn();
    act(() => root.render(<PinnedOptionsSheet visible pinnedView="text" pinnedSort="manual"
      onChangeView={view} onChangeSort={sort} onClose={vi.fn()} />));
    act(() => {
      native.optionPress.get("home.pinnedOptions.view.card")?.();
      native.optionPress.get("home.pinnedOptions.sort.activity")?.();
    });
    expect(view).toHaveBeenCalledExactlyOnceWith("card");
    expect(sort).toHaveBeenCalledExactlyOnceWith("activity");
    expect(native.hide).not.toHaveBeenCalled();
  });

  it("does not reuse the previous menu token when its target is explicitly replaced", () => {
    const selected = vi.fn();
    const show = (target: { title: string }) => act(() => root.render(
      <HomeSectionOptionsSheet visible title={target.title} presentationKey={target} onClose={vi.fn()}
        sections={[{ id: "project", items: [{
          id: "open", title: "Open", testID: "open", onPress: () => selected(target.title),
        }] }]} />,
    ));
    show({ title: "Previous" });
    const oldPress = native.optionPress.get("open")!;
    show({ title: "Current" });
    act(() => {
      oldPress();
      native.optionPress.get("open")!();
    });
    expect(selected).toHaveBeenCalledExactlyOnceWith("Current");
  });

  it("accepts a newly opened menu action but not queued activation from the old presentation", async () => {
    const menu = mountOptions();
    const oldPress = native.optionPress.get("home.testOptions.history")!;
    act(() => native.props.onDismissRequest());
    menu.reopen();
    await menu.finish();
    expect(menu.completed).not.toHaveBeenCalled();
    expect(menu.option("refresh").disabled).toBe(false);
    act(oldPress);
    expect(menu.requested).not.toHaveBeenCalled();
    act(() => menu.option("refresh").click());
    expect(menu.requested).toHaveBeenCalledExactlyOnceWith("refresh");
    await menu.finish();
    expect(menu.completed).toHaveBeenCalledOnce();
  });
});
