// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SwipeableProps } from "@/platform/gestureHandler";
import type { RemoteSession } from "@/session/types";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";
import { SwipeableSessionRow } from "@/session/SwipeableSessionRow.ios";
import { createSwipeRowRegistry } from "@/session/swipeRowRegistry";
import { radius } from "@/theme/tokens";

const runtime = vi.hoisted(() => ({
  rowWidth: 400,
  translation: { value: 0 },
  props: null as SwipeableProps | null,
  reset: vi.fn(),
  close: vi.fn(),
  timing: vi.fn((value: number, _config?: { duration?: number }) => value),
  sequence: vi.fn((...values: number[]) => values.at(-1) ?? 1),
  holdRelease: vi.fn(),
  holdDisclosure: vi.fn(),
  reactions: new Set<() => void>(),
  styles: [] as Array<() => Record<string, unknown>>,
  pendingOnRN: null as Array<() => void> | null,
  pressableStyles: {} as Record<string, unknown>,
}));
vi.mock("react-native", () => ({
  View: ({ children, onLayout }: { children?: React.ReactNode; onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void }) => {
    const width = runtime.rowWidth;
    React.useLayoutEffect(() => onLayout?.({ nativeEvent: { layout: { width } } }), [onLayout, width]);
    return <div>{children}</div>;
  },
  Pressable: ({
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
  },
  StyleSheet: { create: (value: unknown) => value },
  Dimensions: { get: () => ({ width: 900 }), addEventListener: () => ({ remove() {} }) },
}));
vi.mock("@/platform/gestureHandler", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    SwipeDirection: { LEFT: "left", RIGHT: "right" },
    ReanimatedSwipeable: forwardRef((props: SwipeableProps, ref) => {
      runtime.props = props;
      useImperativeHandle(ref, () => ({
        reset: () => {
          runtime.reset();
          runtime.translation.value = 0;
        },
        close: runtime.close,
      }));
      return (
        <>
          {props.renderLeftActions?.(
            { value: 0 } as never,
            runtime.translation as never,
            {} as never,
          )}
          {props.renderRightActions?.(
            { value: 0 } as never,
            runtime.translation as never,
            {} as never,
          )}
          {props.children}
        </>
      );
    }),
  };
});
vi.mock("react-native-reanimated", async () => {
  const { useEffect, useRef } = await import("react");
  return {
    default: {
      View: ({ children }: { children?: React.ReactNode }) => (
        <div>{children}</div>
      ),
    },
    Easing: { bezier: () => (t: number) => t },
    ReduceMotion: { System: "system" },
    useSharedValue: <T,>(value: T) => useRef({ value }).current,
    useAnimatedStyle: (fn: () => Record<string, unknown>) => {
      useEffect(() => {
        runtime.styles.push(fn);
        return () => { runtime.styles = runtime.styles.filter((style) => style !== fn); };
      }, [fn]);
      return {};
    },
    useAnimatedReaction: (
      prepare: () => boolean,
      react: (next: boolean, prev: boolean | null) => void,
    ) => {
      const callback = useRef({ prepare, react });
      callback.current = { prepare, react };
      useEffect(() => {
        let previous: boolean | null = null;
        const step = () => {
          const next = callback.current.prepare();
          if (next !== previous) callback.current.react(next, previous);
          previous = next;
        };
        runtime.reactions.add(step);
        step();
        return () => {
          runtime.reactions.delete(step);
        };
      }, []);
    },
    withSequence: runtime.sequence,
    withTiming: runtime.timing,
    interpolate: (x: number, [a, b]: number[], [c, d]: number[]) =>
      c + (d - c) * Math.max(0, Math.min(1, (x - a) / (b - a))),
  };
});
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => {
    if (runtime.pendingOnRN) runtime.pendingOnRN.push(() => fn(...args));
    else fn(...args);
  },
  scheduleOnUI: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));
vi.mock("lucide-react-native", () =>
  Object.fromEntries(
    [
      "Check",
      "CircleDashed",
      "Archive",
      "ArchiveRestore",
      "Ellipsis",
      "Clock",
      "Pin",
      "PinOff",
    ].map((name) => [name, () => null]),
  ),
);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/session/listDisclosureTransition", () => ({
  useDisclosurePrepare: () => () => {},
  useDisclosureHold: () => runtime.holdDisclosure,
}));
vi.mock("@/i18n", () => ({ i18n: { t: (key: string) => key } }));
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
function render(id: string, status: RemoteSession['status'] = "active") {
  act(() =>
    root.render(
      <SwipeableSessionRow
        {...controls}
        testID="swipe"
        session={{ id, status } as RemoteSession}
      >
        row
      </SwipeableSessionRow>,
    ),
  );
}
function beginSwipe() {
  act(() => runtime.props?.onSwipeableOpenStartDrag?.("left" as never));
}
function drag(value: number) {
  if (!runtime.reactions.size) beginSwipe();
  runtime.translation.value = value;
  runtime.reactions.forEach((step) => step());
}
function release(direction: "left" | "right") {
  act(() => runtime.props?.onSwipeableWillOpen?.(direction as never));
}
beforeEach(() => {
  vi.clearAllMocks();
  runtime.rowWidth = 400;
  runtime.translation.value = 0;
  runtime.styles = [];
  runtime.pendingOnRN = null;
  runtime.pressableStyles = {};
  controls.registry = createSwipeRowRegistry();
  vi.spyOn(controls.registry, "onRowClose");
  runtime.reactions.clear();
  runtime.holdDisclosure.mockImplementation(() => runtime.holdRelease);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe("iOS swipe runtime contracts (mocked native boundary)", () => {
  it("keeps gesture callbacks stable while using the current width and recycled task", () => {
    render("a");
    const initial = runtime.props!;
    render("a");
    expect(runtime.props!.onSwipeableWillOpen).toBe(initial.onSwipeableWillOpen);
    runtime.rowWidth = 800;
    render("b");
    expect(runtime.props!.onSwipeableWillOpen).toBe(initial.onSwipeableWillOpen);
    expect(runtime.props!.onSwipeableOpenStartDrag).toBe(initial.onSwipeableOpenStartDrag);
    expect(runtime.props!.onSwipeableClose).toBe(initial.onSwipeableClose);
    drag(-235);
    release("left");
    expect(controls.onArchive).not.toHaveBeenCalled();
    drag(-248);
    release("left");
    expect(controls.onArchive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "b" }));
  });
  it("caps iPad/wide-row full swipe at 248pt with 100pt panel buffer and fires an asymmetric armed icon pulse", () => {
    runtime.rowWidth = 1194;
    render("ipad");
    expect(runtime.props?.fullSwipeLeftThreshold).toBe(248);
    expect(runtime.props?.fullSwipeRightThreshold).toBe(248);
    drag(-247);
    release("left");
    expect(runtime.sequence).not.toHaveBeenCalled();
    expect(controls.onArchive).not.toHaveBeenCalled();
    drag(-248);
    expect(runtime.props?.fullSwipeDisarmHysteresis).toBe(12);
    expect(runtime.sequence).toHaveBeenCalledExactlyOnceWith(1.12, 1);
    runtime.timing.mockClear();
    runtime.sequence.mockClear();
    drag(-240);
    expect(runtime.timing).not.toHaveBeenCalled();
    drag(-235);
    expect(runtime.timing).toHaveBeenCalledWith(0, expect.objectContaining({ duration: 150 }));
    expect(runtime.sequence).not.toHaveBeenCalled();
    drag(-248);
    expect(runtime.sequence).toHaveBeenCalledExactlyOnceWith(1.12, 1);
    release("left");
    expect(controls.onArchive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "ipad" }));
  });
  it("arms and archives at 55% of the floating row", () => {
    runtime.rowWidth = 320;
    render("a");
    drag(-175);
    release("left");
    expect(runtime.timing).not.toHaveBeenCalled();
    expect(controls.onArchive).not.toHaveBeenCalled();
    drag(-176);
    expect(runtime.timing).toHaveBeenCalledWith(1, expect.anything());
    release("left");
    expect(controls.onArchive).toHaveBeenCalledOnce();
  });
  it.each([
    ["left", -1, "onArchive"],
    ["right", 1, "onMarkRead"],
  ] as const)("keeps the %s panel unarmed when it settles on a 240-point row", (direction, sign, action) => {
    runtime.rowWidth = 240;
    render("a");
    drag(sign * 100);
    release(direction);
    drag(sign * 148);
    drag(sign * 159);
    release(direction);
    expect(runtime.timing).not.toHaveBeenCalledWith(1, expect.anything());
    expect(controls[action]).not.toHaveBeenCalled();
    drag(sign * 160);
    expect(runtime.timing).toHaveBeenCalledWith(1, expect.anything());
    release(direction);
    expect(controls[action]).toHaveBeenCalledOnce();
  });
  it.each([
    ["left", -260, "onArchive"],
    ["right", 260, "onMarkRead"],
  ] as const)(
    "full swipe still works after slot recycling: %s",
    (direction, value, action) => {
      render("a");
      drag(value);
      render("b");
      expect(runtime.reset).toHaveBeenCalledOnce();
      expect(runtime.translation.value).toBe(0);
      expect(controls.registry.onRowClose).toHaveBeenCalledWith(expect.stringMatching(/:a$/));
      drag(value);
      release(direction);
      expect(controls[action]).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: "b" }),
      );
    },
  );
  it.each([
    ["left", -260, -100],
    ["right", 260, 100],
  ] as const)(
    "uses release position after dragging back: %s",
    (direction, peak, end) => {
      render("a");
      drag(peak);
      drag(end);
      release(direction);
      expect(controls.onArchive).not.toHaveBeenCalled();
      expect(controls.onTogglePin).not.toHaveBeenCalled();
      expect(controls.onMarkRead).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["pinAction", "onTogglePin"],
    ["readAction", "onMarkRead"],
  ] as const)("tapping %s only executes its own action", (button, action) => {
    render("a");
    beginSwipe();
    act(() =>
      (
        host.querySelector(
          `[data-testid="swipe.${button}"]`,
        ) as HTMLButtonElement
      ).click(),
    );
    expect(controls[action]).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "a" }),
    );
    expect(
      controls[action === "onMarkRead" ? "onTogglePin" : "onMarkRead"],
    ).not.toHaveBeenCalled();
    expect(runtime.close).toHaveBeenCalledOnce();
  });
  it("defers both panels until dragging and keeps them ready for direction changes", () => {
    render("a");
    expect(runtime.reactions.size).toBe(0);
    expect(host.querySelector("button")).toBeNull();
    beginSwipe();
    expect(runtime.reactions.size).toBeGreaterThan(0);
    expect(host.querySelector('[data-testid="swipe.readAction"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="swipe.archiveAction"]')).not.toBeNull();
    drag(100);
    drag(-100);
    expect(controls.onArchive).not.toHaveBeenCalled();
    expect(controls.onMarkRead).not.toHaveBeenCalled();
  });
  it("labels both stretched capsules with their action names", () => {
    render("a");
    beginSwipe();
    const label = (button: string) =>
      host.querySelector(`[data-testid="swipe.${button}"] span`)?.textContent;
    expect(label("readAction")).toBe("session.row.markRead");
    expect(label("archiveAction")).toBe("archive");
    expect(host.querySelector('[data-testid="swipe.pinAction"] span')).toBeNull();
    expect(host.querySelector('[data-testid="swipe.optionsAction"] span')).toBeNull();
  });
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
      expect(Object.assign({}, ...held)).toMatchObject({ backgroundColor: "theme-overlay", borderRadius: radius.pill });
      expect(Object.assign({}, ...released)).not.toHaveProperty("backgroundColor");
    },
  );
  it.each([200, -200])("stretches the primary action beside the secondary one before arming via transforms only: %s", (value) => {
    render("a");
    drag(value);
    const evaluated = runtime.styles.map((fn) => fn());
    const layoutProps = ["width", "height", "left", "right", "top", "bottom", "margin", "padding"];
    for (const style of evaluated) {
      for (const prop of layoutProps) expect(style).not.toHaveProperty(prop);
    }
    const scaleXs = evaluated.flatMap((style) =>
      ((style.transform as Array<Record<string, number>> | undefined) ?? [])
        .map((t) => t.scaleX)
        .filter((x): x is number => typeof x === "number"),
    );
    expect(scaleXs).toContain(52);
    expect(scaleXs).not.toContain(120);
    expect(runtime.timing).not.toHaveBeenCalled();
  });
  it("keeps GPU capsule stretch responsive in both directions and resets the armed state", () => {
    const activePillExtensions = () =>
      runtime.styles
        .map((fn) => fn())
        .filter((style) => style.opacity === 1)
        .flatMap((style) =>
          ((style.transform as Array<Record<string, number>> | undefined) ?? [])
            .map((t) => t.scaleX)
            .filter((x): x is number => typeof x === "number"),
        );
    render("a");
    expect(runtime.timing).not.toHaveBeenCalled();
    drag(260);
    expect(activePillExtensions()).toContain(180);
    drag(-260);
    expect(activePillExtensions()).toContain(180);
    drag(-100);
    expect(activePillExtensions()).toEqual([]);
    expect(
      runtime.timing.mock.calls
        .filter((call) => call[1]?.duration === 150)
        .map((call) => call[0]),
    ).toEqual([1, 0, 1, 0]);
    expect(runtime.sequence).toHaveBeenCalledTimes(2);
  });
  it("wires UI-thread full-swipe thresholds and defers disclosure hold until dragging past the right panel", () => {
    const order: string[] = [];
    runtime.holdRelease.mockImplementation(() => order.push("release-hold"));
    controls.onArchive.mockImplementation(() => order.push("archive"));
    render("a");
    expect(runtime.props?.fullSwipeLeftThreshold).toBeCloseTo(220);
    expect(runtime.props?.fullSwipeRightThreshold).toBeCloseTo(220);
    expect(runtime.props?.fullSwipeLeftExit).toBe("hold");
    expect(runtime.props?.fullSwipeRightExit).toBe("close");
    expect(runtime.props?.fullSwipeCommitted).toBeDefined();

    act(() => runtime.props?.onSwipeableOpenStartDrag?.("left" as never));
    drag(-120);
    expect(runtime.holdDisclosure).not.toHaveBeenCalled();

    drag(-160);
    expect(runtime.holdDisclosure).toHaveBeenCalledExactlyOnceWith(true);
    expect(runtime.holdRelease).not.toHaveBeenCalled();

    drag(-148);
    act(() => runtime.props?.onSwipeableFullSwipe?.("left" as never));
    expect(order).toEqual(["archive", "release-hold"]);
  });
  it("releases disclosure hold on cancel, partial open, or unmount, and handles right full-swipe without double close", () => {
    render("a");
    act(() => runtime.props?.onSwipeableOpenStartDrag?.("left" as never));
    drag(-160);
    expect(runtime.holdDisclosure).toHaveBeenCalledExactlyOnceWith(true);
    act(() => runtime.props?.onSwipeableWillClose?.("right" as never));
    expect(runtime.holdRelease).toHaveBeenCalledOnce();

    runtime.holdDisclosure.mockClear();
    runtime.holdRelease.mockClear();
    drag(0);
    act(() => runtime.props?.onSwipeableOpenStartDrag?.("left" as never));
    drag(-160);
    expect(runtime.holdDisclosure).toHaveBeenCalledOnce();
    drag(-148);
    release("left");
    expect(controls.onArchive).not.toHaveBeenCalled();
    expect(runtime.holdRelease).toHaveBeenCalledOnce();

    runtime.close.mockClear();
    act(() => runtime.props?.onSwipeableFullSwipe?.("right" as never));
    expect(controls.onMarkRead).toHaveBeenCalledOnce();
    expect(runtime.close).not.toHaveBeenCalled();

    runtime.holdDisclosure.mockClear();
    runtime.holdRelease.mockClear();
    drag(0);
    act(() => runtime.props?.onSwipeableOpenStartDrag?.("left" as never));
    drag(-160);
    expect(runtime.holdDisclosure).toHaveBeenCalledOnce();
    act(() => root.unmount());
    expect(runtime.holdRelease).toHaveBeenCalledOnce();
  });

  it.each(["commit", "unmount"])("ignores a queued panel extension after %s", (end) => {
    render("a");
    act(() => runtime.props?.onSwipeableOpenStartDrag?.("left" as never));
    const queued: Array<() => void> = [];
    runtime.pendingOnRN = queued;
    drag(-160);
    expect(queued).toHaveLength(1);
    if (end === "unmount") act(() => root.unmount());
    else act(() => runtime.props?.onSwipeableFullSwipe?.("left" as never));
    act(() => queued.forEach((dispatch) => dispatch()));
    expect(runtime.holdDisclosure).not.toHaveBeenCalled();
  });

  it("closes the committed swipe when an archived row stays mounted", () => {
    render("a");
    act(() => runtime.props?.onSwipeableOpenStartDrag?.("left" as never));
    act(() => runtime.props?.onSwipeableFullSwipe?.("left" as never));
    expect(runtime.close).not.toHaveBeenCalled();
    render("a", "archived");
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(controls.registry.closeOpenRow()).toBe(false);
  });
});

it('uses snooze in the inbox secondary slot, while ordinary rows retain More', () => {
  const onSnooze = vi.fn();
  const session = { id: 'follow', status: 'active' } as RemoteSession;
  const draw = (inboxMode: boolean) => act(() => root.render(
    <SwipeableSessionRow {...controls} onSnooze={onSnooze} inboxMode={inboxMode} session={session} testID="swipe">row</SwipeableSessionRow>,
  ));
  draw(true);
  beginSwipe();
  act(() => (host.querySelector('[data-testid="swipe.optionsAction"]') as HTMLButtonElement).click());
  expect(onSnooze).toHaveBeenCalledWith(session);
  expect(controls.onShowOptions).not.toHaveBeenCalled();
  drag(-260);
  release('left');
  expect(controls.onArchive).toHaveBeenCalledWith(session);
  draw(false);
  act(() => (host.querySelector('[data-testid="swipe.optionsAction"]') as HTMLButtonElement).click());
  expect(controls.onShowOptions).toHaveBeenCalledWith(session);
  act(() => root.render(
    <SwipeableSessionRow {...controls} onSnooze={onSnooze} pinnedSection session={session} testID="swipe">row</SwipeableSessionRow>,
  ));
  act(() => (host.querySelector('[data-testid="swipe.optionsAction"]') as HTMLButtonElement).click());
  expect(controls.onShowOptions).toHaveBeenLastCalledWith(session, { pinnedSection: true });
});

it('hides right swipe actions and blocks full left swipe on inbox working rows while keeping right swipe', () => {
  const onSnooze = vi.fn();
  const onComplete = vi.fn();
  const session = { id: 'working', status: 'active' } as RemoteSession;
  act(() => root.render(
    <SwipeableSessionRow
      {...controls}
      onSnooze={onSnooze}
      onComplete={onComplete}
      inboxMode
      session={session}
      testID="swipe"
    >
      row
    </SwipeableSessionRow>,
  ));
  beginSwipe();
  expect(host.querySelector('[data-testid="swipe.archiveAction"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="swipe.optionsAction"]')).not.toBeNull();

  runtime.close.mockClear();
  act(() => root.render(
    <SwipeableSessionRow
      {...controls}
      onSnooze={onSnooze}
      onComplete={onComplete}
      inboxMode={false}
      hideRightActions
      session={session}
      testID="swipe"
    >
      row
    </SwipeableSessionRow>,
  ));
  expect(runtime.close).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-testid="swipe.archiveAction"]')).toBeNull();
  expect(host.querySelector('[data-testid="swipe.optionsAction"]')).toBeNull();

  drag(-260);
  release('left');
  expect(controls.onArchive).not.toHaveBeenCalled();
  expect(onComplete).not.toHaveBeenCalled();

  drag(260);
  release('right');
  expect(controls.onMarkRead).toHaveBeenCalledWith(session);

  runtime.close.mockClear();
  act(() => {
    runtime.props?.onSwipeableFullSwipe?.("left" as never);
  });
  expect(runtime.close).toHaveBeenCalledOnce();
  expect(controls.onArchive).not.toHaveBeenCalled();
});

it('uses close exit instead of hold for archived rows so in-place restore under All filter never deadlocks open', () => {
  const activeSession = { id: 'restore-check', status: 'active' } as RemoteSession;
  const archivedSession = { ...activeSession, status: 'archived' } as RemoteSession;
  act(() => root.render(
    <SwipeableSessionRow
      {...controls}
      session={archivedSession}
      testID="swipe"
    >
      row
    </SwipeableSessionRow>,
  ));
  expect(runtime.props?.fullSwipeLeftExit).toBe('close');

  act(() => root.render(
    <SwipeableSessionRow
      {...controls}
      session={activeSession}
      testID="swipe"
    >
      row
    </SwipeableSessionRow>,
  ));
  expect(runtime.props?.fullSwipeLeftExit).toBe('hold');
});

it('skips identical re-renders with fresh children elements but still renders content changes', () => {
  const Probe = vi.fn((props: { marker: number }) => <div>{props.marker}</div>);
  const draw = (session: RemoteSession, marker: number) =>
    act(() =>
      root.render(
        <SwipeableSessionRow {...controls} session={session} testID="swipe">
          <Probe marker={marker} />
        </SwipeableSessionRow>,
      ),
    );
  const session = { id: "memo", status: "active" } as RemoteSession;
  draw(session, 1);
  const mounted = Probe.mock.calls.length;
  expect(mounted).toBeGreaterThan(0);
  draw(session, 1);
  expect(Probe).toHaveBeenCalledTimes(mounted);
  draw(session, 2);
  expect(Probe).toHaveBeenCalledTimes(mounted + 1);
  draw({ ...session, title: "renamed" } as RemoteSession, 2);
  expect(Probe).toHaveBeenCalledTimes(mounted + 2);
});

it('forwards a changed callback inside nested children elements', () => {
  const first = vi.fn();
  const second = vi.fn();
  const latestOpen = { current: null as (() => void) | null };
  const Probe = (props: { onOpen: () => void }) => {
    latestOpen.current = props.onOpen;
    return <button type="button">open</button>;
  };
  const session = { id: "nested", status: "active" } as RemoteSession;
  const draw = (onOpen: () => void) =>
    act(() =>
      root.render(
        <SwipeableSessionRow {...controls} session={session} testID="swipe">
          <div><div><Probe onOpen={onOpen} /></div></div>
        </SwipeableSessionRow>,
      ),
    );
  draw(first);
  expect(latestOpen.current).toBe(first);
  draw(second);
  expect(latestOpen.current).toBe(second);
});
