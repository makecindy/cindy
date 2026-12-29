// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  OutsideTapProvider,
  RootOverlay,
  useOutsideTap,
  useOutsideTouchStart,
} from "@/platform/OutsideTap";

const harness = vi.hoisted(() => ({
  root: {} as Record<string, (event: any) => void>,
}));
vi.mock("react-native", () => ({
  StyleSheet: { absoluteFill: {} },
  View: (props: any) => {
    if (props.onTouchStart) harness.root = props;
    return createElement(
      "div",
      { "data-layer": props.pointerEvents === "box-none" ? "" : undefined },
      props.children,
    );
  },
}));

let root: Root;
let host: HTMLDivElement;
const onOutsideTap = vi.fn();
const onOutsideTouchStart = vi.fn();
function Floating({ active, touchStart = false }: { active: boolean; touchStart?: boolean }) {
  useOutsideTap(
    active,
    (x, y) => x >= 100 && x <= 200 && y >= 100 && y <= 200,
    onOutsideTap,
  );
  useOutsideTouchStart(
    touchStart,
    (x, y) => x >= 100 && x <= 200 && y >= 100 && y <= 200,
    onOutsideTouchStart,
  );
  return null;
}
const render = (active = true, overlay?: string, touchStart = false) =>
  act(async () =>
    root.render(
      createElement(
        OutsideTapProvider,
        null,
        createElement(Floating, { active, touchStart }),
        overlay ? createElement(RootOverlay, null, overlay) : null,
      ),
    ),
  );
let now = 0;
const touch = (
  name: "onTouchStart" | "onTouchMove" | "onTouchEnd" | "onTouchCancel",
  pageX = 0,
  pageY = 0,
  fingers = name === "onTouchEnd" || name === "onTouchCancel" ? 0 : 1,
) =>
  harness.root[name]({
    nativeEvent: {
      pageX,
      pageY,
      timestamp: now,
      touches: Array.from({ length: fingers }),
    },
  });
const tap = (x: number, y: number) => {
  touch("onTouchStart", x, y);
  now += 80;
  touch("onTouchEnd", x, y);
};

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  onOutsideTap.mockReset();
  onOutsideTouchStart.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

it("reports taps outside the floating area and ignores taps inside it", async () => {
  await render();
  tap(150, 150);
  expect(onOutsideTap).not.toHaveBeenCalled();
  tap(20, 400);
  expect(onOutsideTap).toHaveBeenCalledTimes(1);
});

it("lets scrolls, drags, pinches, long presses and cancelled touches pass without closing", async () => {
  await render();
  touch("onTouchStart", 20, 400);
  touch("onTouchMove", 20, 300);
  touch("onTouchEnd", 20, 300);
  touch("onTouchStart", 20, 400);
  touch("onTouchEnd", 20, 320);
  touch("onTouchStart", 20, 400);
  touch("onTouchCancel");
  touch("onTouchEnd", 20, 400);
  touch("onTouchStart", 20, 400);
  touch("onTouchStart", 60, 400, 2);
  touch("onTouchEnd", 60, 400, 1);
  touch("onTouchEnd", 20, 400);
  touch("onTouchStart", 20, 400);
  now += 600;
  touch("onTouchEnd", 20, 400);
  expect(onOutsideTap).not.toHaveBeenCalled();
  touch("onTouchStart", 20, 400);
  touch("onTouchMove", 24, 403);
  touch("onTouchEnd", 24, 403);
  expect(onOutsideTap).toHaveBeenCalledTimes(1);
});

it("stops listening once the floating area closes", async () => {
  await render(false);
  tap(20, 400);
  await render(true);
  await render(false);
  tap(20, 400);
  expect(onOutsideTap).not.toHaveBeenCalled();
});

it("renders overlays in the window-sized layer and removes them on unmount", async () => {
  const layer = () => host.querySelector("[data-layer]")!.textContent;
  await render(false, "card");
  expect(layer()).toBe("card");
  await render(false, "updated card");
  expect(layer()).toBe("updated card");
  await render(false);
  expect(layer()).toBe("");
});

it("reports outside touch-start immediately for scrolls and taps while ignoring inside and multi-touch starts", async () => {
  await render(true, undefined, true);
  touch("onTouchStart", 150, 150);
  expect(onOutsideTouchStart).not.toHaveBeenCalled();
  touch("onTouchStart", 20, 400, 2);
  expect(onOutsideTouchStart).not.toHaveBeenCalled();
  touch("onTouchStart", 20, 400);
  expect(onOutsideTouchStart).toHaveBeenCalledTimes(1);
  expect(onOutsideTap).not.toHaveBeenCalled();
  touch("onTouchMove", 20, 300);
  touch("onTouchEnd", 20, 300);
  expect(onOutsideTouchStart).toHaveBeenCalledTimes(1);
  expect(onOutsideTap).not.toHaveBeenCalled();
  tap(20, 400);
  expect(onOutsideTouchStart).toHaveBeenCalledTimes(2);
  expect(onOutsideTap).toHaveBeenCalledTimes(1);
  await render(true, undefined, false);
  touch("onTouchStart", 20, 400);
  expect(onOutsideTouchStart).toHaveBeenCalledTimes(2);
});
