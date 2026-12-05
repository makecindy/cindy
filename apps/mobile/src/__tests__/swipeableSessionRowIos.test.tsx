// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SwipeableProps } from "@/platform/gestureHandler";
import type { RemoteSession } from "@/session/types";
import { SwipeableSessionRow } from "@/session/SwipeableSessionRow.ios";
import { createSwipeRowRegistry } from "@/session/swipeRowRegistry";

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
    testID,
  }: {
    children?: React.ReactNode;
    onPress?: () => void;
    testID?: string;
  }) => (
    <button onClick={onPress} data-testid={testID}>
      {children}
    </button>
  ),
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
      // RNGH renders actions before the parent's passive recycling effect.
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
  useThemedStyles: (make: (colors: object) => unknown) => make({}),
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
function drag(value: number) {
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
  controls.registry = createSwipeRowRegistry();
  vi.spyOn(controls.registry, "onRowClose");
  runtime.reactions.clear();
  runtime.holdDisclosure.mockImplementation(() => runtime.holdRelease);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe("iOS swipe runtime contracts (mocked native boundary)", () => {
  // #7083: refreshed row objects and rotation must not rebuild RNGH's worklet
  // graph. Existing release tests do not compare the native callback boundary.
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
    // Wide row (800pt) raises threshold above 400pt's 220pt, capped ergonomically at 248pt.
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
    // Crossing the 148pt panel into the 100pt buffer does not arm or pulse.
    drag(-247);
    release("left");
    expect(runtime.sequence).not.toHaveBeenCalled();
    expect(controls.onArchive).not.toHaveBeenCalled();
    // Crossing 248pt arms, triggers one icon detent pulse (1.12 -> 1), and commits on release.
    drag(-248);
    expect(runtime.props?.fullSwipeDisarmHysteresis).toBe(12);
    expect(runtime.sequence).toHaveBeenCalledExactlyOnceWith(1.12, 1);
    // Minor pullback within the 12pt hysteresis band (-240 >= 236) keeps the row armed so label stays visible.
    runtime.timing.mockClear();
    runtime.sequence.mockClear();
    drag(-240);
    expect(runtime.timing).not.toHaveBeenCalled();
    // Pulling past the 12pt band (-235 < 236) disarms cleanly without re-pulsing the icon.
    drag(-235);
    expect(runtime.timing).toHaveBeenCalledWith(0, expect.objectContaining({ duration: 150 }));
    expect(runtime.sequence).not.toHaveBeenCalled();
    // Crossing 248 again re-arms and releasing executes archive.
    drag(-248);
    expect(runtime.sequence).toHaveBeenCalledExactlyOnceWith(1.12, 1);
    release("left");
    expect(controls.onArchive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "ipad" }));
  });
  // Unit regression: a 320-point floating row inside a 900-point window.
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
  // Unit regression: a narrow row settles beyond 55% when its action panel opens.
  it.each([
    ["left", -1, "onArchive"],
    ["right", 1, "onMarkRead"],
  ] as const)("keeps the %s panel unarmed when it settles on a 240-point row", (direction, sign, action) => {
    runtime.rowWidth = 240;
    render("a");
    drag(sign * 100);
    release(direction);
    drag(sign * 148); // The native panel settles after release.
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
  // User-requested contract: full swipe reads; pin remains a separate tap. Unit at native boundary.
  it.each([
    ["pinAction", "onTogglePin"],
    ["readAction", "onMarkRead"],
  ] as const)("tapping %s only executes its own action", (button, action) => {
    render("a");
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
  // 2026-11-20 用户要求:两个方向拉长后的胶囊都要有文字,文案即该动作的名称。
  it("labels both stretched capsules with their action names", () => {
    render("a");
    const label = (button: string) =>
      host.querySelector(`[data-testid="swipe.${button}"] span`)?.textContent;
    expect(label("readAction")).toBe("session.row.markRead");
    expect(label("archiveAction")).toBe("archive");
    expect(host.querySelector('[data-testid="swipe.pinAction"] span')).toBeNull();
    expect(host.querySelector('[data-testid="swipe.optionsAction"] span')).toBeNull();
  });
  // 2026-11-20 用户要求:中间态不留空——拉过面板宽度、未到全滑阈值(400 宽屏为 220)时,
  // 主按钮跟着拉长到次按钮旁边:总宽 200 - 3 个间距(36) - 次按钮(56) = 108(延伸量 52),
  // 全部通过纯 GPU transform(translateX / scaleX)表达,零布局属性更新。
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
    // 260 - 2 * 12 - 56 = 180 (total capsule width 236).
    expect(activePillExtensions()).toContain(180);
    drag(-260);
    expect(activePillExtensions()).toContain(180);
    drag(-100);
    // Inside panel width (148), both stretched capsule bodies stay collapsed (opacity 0).
    expect(activePillExtensions()).toEqual([]);
    // Armed progress transitions 0 -> 1 -> 0 on right, then 0 -> 1 -> 0 on left (arming also runs the icon pulse).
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

    // Short swipe start (<= 148pt) does not eagerly trigger a list-wide disclosure hold.
    act(() => runtime.props?.onSwipeableOpenStartDrag?.("left" as never));
    drag(-120);
    expect(runtime.holdDisclosure).not.toHaveBeenCalled();

    // Dragging past RIGHT_PANEL_WIDTH (148) pre-warms and holds disclosure before release.
    drag(-160);
    expect(runtime.holdDisclosure).toHaveBeenCalledExactlyOnceWith(true);
    expect(runtime.holdRelease).not.toHaveBeenCalled();

    // UI-thread full swipe invokes onSwipeableFullSwipe directly (no JS-thread race on translation).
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

    // Partial open (stopping at panel width) also releases any prior hold.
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

    // Right full swipe via UI-thread callback triggers onMarkRead directly (UI thread already closes).
    runtime.close.mockClear();
    act(() => runtime.props?.onSwipeableFullSwipe?.("right" as never));
    expect(controls.onMarkRead).toHaveBeenCalledOnce();
    expect(runtime.close).not.toHaveBeenCalled();

    // Unmounting mid-drag also releases any active hold.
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

// Integration: only inbox rows replace More; full-swipe archive remains unchanged.
it('uses snooze in the inbox secondary slot, while ordinary rows retain More', () => {
  const onSnooze = vi.fn();
  const session = { id: 'follow', status: 'active' } as RemoteSession;
  const draw = (inboxMode: boolean) => act(() => root.render(
    <SwipeableSessionRow {...controls} onSnooze={onSnooze} inboxMode={inboxMode} session={session} testID="swipe">row</SwipeableSessionRow>,
  ));
  draw(true);
  act(() => (host.querySelector('[data-testid="swipe.optionsAction"]') as HTMLButtonElement).click());
  expect(onSnooze).toHaveBeenCalledWith(session);
  expect(controls.onShowOptions).not.toHaveBeenCalled();
  drag(-260);
  release('left');
  expect(controls.onArchive).toHaveBeenCalledWith(session);
  draw(false);
  act(() => (host.querySelector('[data-testid="swipe.optionsAction"]') as HTMLButtonElement).click());
  expect(controls.onShowOptions).toHaveBeenCalledWith(session);
  // A pinned-section row tells the sheet to leave out the inbox actions; other rows say nothing.
  act(() => root.render(
    <SwipeableSessionRow {...controls} onSnooze={onSnooze} pinnedSection session={session} testID="swipe">row</SwipeableSessionRow>,
  ));
  act(() => (host.querySelector('[data-testid="swipe.optionsAction"]') as HTMLButtonElement).click());
  expect(controls.onShowOptions).toHaveBeenLastCalledWith(session, { pinnedSection: true });
});

// Unit regression (docs/product-rules/task-inbox.md, 2026-12-03):
// Inbox Working rows disable left-swipe actions (no Done/Snooze/Archive and no full left swipe)
// while preserving right-swipe Pin/MarkRead and closing any open swipe when transitioning into Working.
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

  // Full left swipe must not trigger archive or complete.
  drag(-260);
  release('left');
  expect(controls.onArchive).not.toHaveBeenCalled();
  expect(onComplete).not.toHaveBeenCalled();

  // Right swipe (Pin / MarkRead) still works.
  drag(260);
  release('right');
  expect(controls.onMarkRead).toHaveBeenCalledWith(session);

  // Late hideRightActions flip after UI-thread hold must still close the row.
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
