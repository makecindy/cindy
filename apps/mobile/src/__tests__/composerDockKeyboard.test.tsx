// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  KeyboardEvent,
  KeyboardEventName,
  KeyboardMetrics,
} from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetAppForegroundStateForTests } from "@/platform/appForegroundState";
import { GeometryContext } from "@/platform/geometryContext";
import type { WindowGeometry } from "@/platform/windowGeometry";
import { useComposerDockKeyboardHeight } from "@/session/useComposerDockKeyboardHeight";
import { dockKeyboardLiftDistance } from "@/session/ComposerDockKeyboardFollow";
import { __resetDockedKeyboardHeightsForTest } from "@/session/keyboardOverlap";

const native = vi.hoisted(() => ({
  keyboard: { height: { value: 0 }, state: { value: 0 } },
  viewport: { width: 390, height: 844 },
  platform: { OS: "ios", isPad: false },
  shown: false,
  metrics: undefined as KeyboardMetrics | undefined,
  listeners: new Map<KeyboardEventName, Set<(event: KeyboardEvent) => void>>(),
  appState: "active" as "active" | "background" | "inactive",
  appStateListeners: new Set<(state: "active" | "background" | "inactive") => void>(),
}));
const storage = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storage.set(key, value);
    }),
  },
}));
vi.mock("react-native", () => ({
  Platform: native.platform,
  useWindowDimensions: () => native.viewport,
  AppState: {
    get currentState() {
      return native.appState;
    },
    addEventListener: (
      _event: string,
      listener: (state: "active" | "background" | "inactive") => void,
    ) => {
      native.appStateListeners.add(listener);
      return {
        remove: () => {
          native.appStateListeners.delete(listener);
        },
      };
    },
  },
  Keyboard: {
    metrics: () => native.metrics,
    isVisible: () => native.shown,
    addListener: (
      name: KeyboardEventName,
      listener: (event: KeyboardEvent) => void,
    ) => {
      const listeners = native.listeners.get(name) ?? new Set();
      native.listeners.set(name, listeners);
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  },
}));
vi.mock("react-native-reanimated", async () => {
  const { useRef } = await import("react");
  return {
    KeyboardState: { UNKNOWN: 0, OPENING: 1, OPEN: 2, CLOSING: 3, CLOSED: 4 },
    useAnimatedKeyboard: () => native.keyboard,
    useSharedValue: (value: number) => useRef({ value }).current,
    useDerivedValue: (read: () => number) => ({
      get value() {
        return read();
      },
    }),
  };
});

let result: { readonly value: number };
let root: Root;
let container: HTMLDivElement;
function Harness({ adaptive = null }: { adaptive?: WindowGeometry | null }) {
  return (
    <GeometryContext.Provider value={adaptive}>
      <HarnessInner />
    </GeometryContext.Provider>
  );
}
function HarnessInner({ enabled = true }: { enabled?: boolean }) {
  result = useComposerDockKeyboardHeight(enabled);
  return null;
}
function frame(
  height = 350,
  screenY = 844 - height,
  width = 390,
): KeyboardMetrics {
  return { height, screenY, width, screenX: 0 };
}
function emit(
  name: KeyboardEventName,
  endCoordinates = frame(),
  extra: { isEventFromThisApp?: boolean } = {},
) {
  const event: KeyboardEvent =
    extra.isEventFromThisApp === undefined
      ? { endCoordinates, duration: 0, easing: "keyboard" }
      : {
          endCoordinates,
          duration: 0,
          easing: "keyboard",
          startCoordinates: { screenX: 0, screenY: 844, width: 390, height: 0 },
          isEventFromThisApp: extra.isEventFromThisApp,
        };
  act(() => {
    for (const listener of native.listeners.get(name) ?? []) {
      listener(event);
    }
  });
}
it.each([664, 700])('uses UIKit window-local overlap with screenY=%s in a Duo split window', (screenY) => {
  native.viewport = { width: 466, height: 678 };
  native.shown = true;
  native.metrics = frame(278, screenY, 942);
  const geometry = { width: 466, height: 678, keyboardOverlap: 278 } as any;
  act(() => root.render(<Harness adaptive={geometry} />));
  expect(result.value).toBe(278);
  emit('keyboardDidShow', native.metrics);
  expect(result.value).toBe(278);
  act(() => root.render(<Harness adaptive={{ ...geometry, keyboardOverlap: 310 }} />));
  expect(result.value).toBe(310);
  emit('keyboardDidHide');
  expect(result.value).toBe(0);
});
it.each([false, true])('retains split-window dock frames until native overlap arrives (isPad=%s)', (isPad) => {
  native.platform.isPad = isPad;
  native.viewport = { width: 466, height: 678 };
  const geometry = { width: 466, height: 678, keyboardOverlap: 0 } as WindowGeometry;
  const keyboardFrame = frame(278, 700, 942);
  mount(geometry);
  emit('keyboardWillShow', keyboardFrame);
  emit('keyboardDidShow', keyboardFrame);
  expect(result.value).toBe(0);
  act(() => root.render(<Harness adaptive={{ ...geometry, keyboardOverlap: 278 }} />));
  expect(result.value).toBe(278);
  act(() => root.render(<Harness adaptive={geometry} />));
  expect(result.value).toBe(0);
  act(() => root.render(<Harness adaptive={{ ...geometry, keyboardOverlap: 310 }} />));
  expect(result.value).toBe(310);
  emit('keyboardWillHide');
  emit('keyboardDidHide');
  act(() => root.render(<Harness adaptive={{ ...geometry, keyboardOverlap: 278 }} />));
  expect(result.value).toBe(0);
});
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.keyboard.height.value = 0;
  native.keyboard.state.value = 0;
  native.shown = false;
  native.metrics = undefined;
  native.viewport = { width: 390, height: 844 };
  native.platform.isPad = false;
  native.appState = "active";
  native.appStateListeners.clear();
  resetAppForegroundStateForTests();
  storage.clear();
  __resetDockedKeyboardHeightsForTest();
  native.listeners.clear();
  container = document.createElement("div");
  root = createRoot(container);
});
it("preserves the latest frame and dismissal across native overlap updates with stale metrics", () => {
  native.shown = true;
  native.metrics = frame(350);
  const geometry = { width: 390, height: 844, keyboardOverlap: 350 } as any;
  const renderOverlap = (keyboardOverlap: number) => {
    act(() => root.render(
      <Harness adaptive={{ ...geometry, keyboardOverlap }} />,
    ));
  };
  renderOverlap(350);
  for (const height of [430, 320]) {
    emit("keyboardDidChangeFrame", frame(height));
    expect(result.value).toBe(height);
    renderOverlap(height);
    expect(result.value).toBe(height);
  }
  emit("keyboardWillHide");
  native.keyboard.height.value = 100;
  renderOverlap(100);
  expect(result.value).toBe(100);
  emit("keyboardDidHide");
  renderOverlap(0);
  emit("keyboardDidChangeFrame", frame(320));
  expect(result.value).toBe(0);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
function mount(adaptive: WindowGeometry | null = null) {
  act(() => root.render(<Harness adaptive={adaptive} />));
}

it("corrects a third-party keyboard height after show, then follows frame-only growth and shrinkage", () => {
  mount();
  native.keyboard.state.value = 1;
  native.keyboard.height.value = 180;
  emit("keyboardWillShow");
  expect(result.value).toBe(180);
  native.keyboard.state.value = 2;
  native.keyboard.height.value = 300;
  emit("keyboardDidShow", frame(350));
  expect(result.value).toBe(350);
  emit("keyboardDidChangeFrame", frame(430));
  expect(result.value).toBe(430);
  emit("keyboardDidChangeFrame", frame(320));
  expect(result.value).toBe(320);
});

it("does not pin interactive dismissal or cancellation to the last settled height", () => {
  mount();
  native.keyboard.state.value = 2;
  emit("keyboardDidShow");
  native.keyboard.state.value = 3;
  native.keyboard.height.value = 120;
  expect(result.value).toBe(120);
  native.keyboard.state.value = 1;
  native.keyboard.height.value = 220;
  expect(result.value).toBe(220);
  native.keyboard.state.value = 2;
  emit("keyboardDidShow");
  expect(result.value).toBe(350);
  emit("keyboardWillHide");
  native.keyboard.state.value = 3;
  native.keyboard.height.value = 40;
  expect(result.value).toBe(40);
  native.keyboard.state.value = 4;
  emit("keyboardDidHide");
  expect(result.value).toBe(0);
  native.keyboard.state.value = 1;
  native.keyboard.height.value = 60;
  emit("keyboardWillShow");
  expect(result.value).toBe(60);
});

it("reconciles a keyboard already open when navigating and recomputes after rotation", () => {
  native.shown = true;
  native.metrics = frame();
  mount();
  expect(result.value).toBe(350);
  native.viewport = { width: 844, height: 390 };
  native.metrics = frame(200, 190, 844);
  act(() => root.render(<Harness />));
  expect(result.value).toBe(200);
});

it("does not lift the page for floating, hidden, or cross-fade frames", () => {
  native.platform.isPad = true;
  mount();
  native.keyboard.state.value = 2;
  native.keyboard.height.value = 300;
  emit("keyboardDidShow");
  expect(result.value).toBe(350);
  for (const metrics of [
    frame(300, 544, 250),
    frame(300, 300),
    frame(300, 844),
    frame(844, 0),
  ]) {
    emit("keyboardDidChangeFrame", metrics);
    expect(result.value).toBe(0);
  }
});

it("lifts the dock for an impossible iPhone keyboard frame instead of settling at zero", () => {
  native.viewport = { width: 380, height: 900 };
  mount();
  native.keyboard.state.value = 2;
  native.keyboard.height.value = 0;
  emit("keyboardDidShow", { screenX: 192, screenY: 500, width: 274, height: 178 });
  expect(result.value).toBe(342);
});

it("recomputes a settled impossible frame once the saved height finishes loading", async () => {
  native.viewport = { width: 380, height: 900 };
  storage.set("cindy.mobile.keyboard-docked-height.v2", JSON.stringify({ 380: 400 }));
  mount();
  native.keyboard.state.value = 2;
  emit("keyboardDidShow", { screenX: 192, screenY: 500, width: 274, height: 178 });
  expect(result.value).toBe(342);
  await act(async () => {});
  expect(result.value).toBe(400);
});

it("removes all subscriptions on unmount", () => {
  mount();
  act(() => root.render(null));
  expect(
    [...native.listeners.values()].every((listeners) => listeners.size === 0),
  ).toBe(true);
  expect(native.appStateListeners.size).toBe(0);
});

it("does not restore the keyboard reservation from frame events after dismissal", () => {
  mount();
  native.keyboard.state.value = 2;
  emit("keyboardDidShow");
  expect(result.value).toBe(350);
  emit("keyboardWillHide");
  native.keyboard.state.value = 4;
  emit("keyboardDidHide");
  emit("keyboardDidChangeFrame", frame(0, 844, 0));
  expect(result.value).toBe(0);
  emit("keyboardWillShow");
  native.keyboard.state.value = 2;
  emit("keyboardDidShow");
  expect(result.value).toBe(350);
});

it("keeps viewport spacer lift equal to dock lift so keyboard open does not double-count resting safe area", () => {
  expect(dockKeyboardLiftDistance(0, 42, 8)).toBe(0);
  expect(dockKeyboardLiftDistance(20, 42, 8)).toBe(0);
  expect(dockKeyboardLiftDistance(34, 42, 8)).toBe(0);
  expect(dockKeyboardLiftDistance(336, 42, 8)).toBe(302);
  expect(dockKeyboardLiftDistance(336, 0, 0)).toBe(336);
  expect(dockKeyboardLiftDistance(336, 8, 8)).toBe(336);
});

it("settles offscreen or empty keyboardDidShow frames to zero instead of fallback height", () => {
  mount();
  native.keyboard.state.value = 2;
  emit("keyboardDidShow", { screenX: 0, screenY: 844, width: 0, height: 0 });
  expect(result.value).toBe(0);
  emit("keyboardDidShow", { screenX: 0, screenY: 844, width: 390, height: 300 });
  expect(result.value).toBe(0);
  emit("keyboardDidShow", { screenX: 0, screenY: 0, width: 0, height: 0 });
  expect(result.value).toBe(0);
});

it("ignores foreign-app keyboard events and late keyboardDidShow after keyboardWillHide", () => {
  mount();
  native.keyboard.state.value = 2;
  emit("keyboardWillShow", frame(350), { isEventFromThisApp: false });
  emit("keyboardDidShow", frame(350), { isEventFromThisApp: false });
  expect(result.value).toBe(0);

  emit("keyboardWillShow", frame(350));
  emit("keyboardDidShow", frame(350));
  expect(result.value).toBe(350);
  emit("keyboardDidChangeFrame", frame(420), { isEventFromThisApp: false });
  expect(result.value).toBe(350);
  emit("keyboardWillHide", frame(0), { isEventFromThisApp: false });
  expect(result.value).toBe(350);
  emit("keyboardDidHide", frame(0), { isEventFromThisApp: false });
  expect(result.value).toBe(350);
  emit("keyboardDidChangeFrame", frame(280));
  expect(result.value).toBe(280);

  emit("keyboardWillHide");
  native.keyboard.state.value = 4;
  native.keyboard.height.value = 0;
  emit("keyboardDidShow", frame(350));
  expect(result.value).toBe(0);
  emit("keyboardDidHide");
  expect(result.value).toBe(0);
});

it("uses AdaptiveWindow dimensions and reconciles hidden keyboard state on foreground resume", () => {
  native.viewport = { width: 466, height: 678 };
  const duoPortrait: WindowGeometry = {
    width: 669,
    height: 951,
    insets: { top: 48, right: 0, bottom: 20, left: 0 },
    regularWidth: true,
    regularHeight: true,
    barEdge: "none",
    regions: [],
    reservedRegionsSupported: true,
  };
  mount(duoPortrait);
  native.keyboard.state.value = 2;
  native.keyboard.height.value = 336;
  emit("keyboardDidShow", { screenX: 0, screenY: 615, width: 669, height: 336 });
  expect(result.value).toBe(336);

  native.shown = false;
  native.keyboard.state.value = 4;
  native.keyboard.height.value = 0;
  act(() => {
    native.appState = "background";
    for (const listener of native.appStateListeners) listener("background");
    native.appState = "active";
    for (const listener of native.appStateListeners) listener("active");
  });
  expect(result.value).toBe(0);
});

it('detaches inactive dock listeners and reads current geometry again on return', () => {
  act(() => root.render(<HarnessInner />));
  expect(native.appStateListeners.size).toBe(1);
  act(() => root.render(<HarnessInner enabled={false} />));
  expect(native.appStateListeners.size).toBe(0);
  expect([...native.listeners.values()].every(group => group.size === 0)).toBe(true);
  native.keyboard.state.value = 1;
  native.keyboard.height.value = 300;
  expect(result.value).toBe(0);
  native.keyboard.state.value = 2;
  native.shown = true;
  native.metrics = frame(310);
  act(() => root.render(<HarnessInner />));
  expect(result.value).toBe(310);
  expect(native.appStateListeners.size).toBe(1);
});
