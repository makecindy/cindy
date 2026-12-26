// @vitest-environment jsdom
import {
  act,
  createElement,
  forwardRef,
  useImperativeHandle,
  useEffect,
  useState,
} from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRateHistoryCache,
  loadCachedRateHistory,
} from "@cindy/maker-shared/usage-format";
import { useRunningTokenRateHistory } from "../session/useRunningTokenRateHistory";
import { RunningTokenRatePopover } from "@/session/RunningTokenRatePopover";
import { sessionPaneLayout } from "@/session/sessionPaneLayout";
import { remoteRetryLabelKey } from "@/session/autoResumePresentation";
import {
  keyboardControlRegion,
  type ReservedRegion,
} from "@/platform/windowGeometry";

const harness = vi.hoisted(() => ({
  viewport: { x: 0, y: 0, width: 320, height: 800 },
  window: { width: 320, height: 800 },
  anchor: { x: 220, y: 600, width: 80 },
  insets: { top: 24, bottom: 16, left: 0, right: 0 },
  press: {} as Record<string, (...args: any[]) => void>,
  card: {} as Record<string, (...args: any[]) => void>,
  outsideTap: null as null | {
    contains: (x: number, y: number) => boolean;
    onOutsideTap: () => void;
  },
  back: null as null | (() => boolean),
  focus: [] as unknown[],
}));
vi.mock("react-native", () => {
  const view = ({ children, testID }: any) =>
    createElement("div", { "data-testid": testID }, children);
  return {
    View: forwardRef((props: any, ref) => {
      useImperativeHandle(ref, () => ({
        testID: props.testID,
        measureInWindow: (callback: any) =>
          callback(
            harness.anchor.x,
            harness.anchor.y,
            harness.anchor.width,
            44,
          ),
      }));
      if (props.testID === "session.tokenRate.card") harness.card = props;
      return view(props);
    }),
    AccessibilityInfo: {
      sendAccessibilityEvent: (target: any) =>
        harness.focus.push(target?.testID ?? target),
    },
    BackHandler: {
      addEventListener: (_: string, handler: () => boolean) => {
        harness.back = handler;
        return { remove: () => (harness.back = null) };
      },
    },
    useWindowDimensions: () => harness.window,
    ScrollView: view,
    Text: (props: any) => {
      if (props.ref) props.ref.current = { testID: `text:${props.children}` };
      return view(props);
    },
    StyleSheet: { create: (s: unknown) => s },
    Pressable: (props: any) => {
      harness.press = props;
      if (props.ref) props.ref.current = "trigger";
      return view(props);
    },
  };
});
vi.mock("@/platform/OutsideTap", async () => {
  const { useEffect } = await import("react");
  return {
    RootOverlay: ({ children }: any) => children,
    useOutsideTap: (
      active: boolean,
      contains: (x: number, y: number) => boolean,
      onOutsideTap: () => void,
    ) => {
      useEffect(() => {
        if (!active) return;
        harness.outsideTap = { contains, onOutsideTap };
        return () => {
          harness.outsideTap = null;
        };
      });
    },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => harness.insets,
}));
vi.mock("@/components/AppText", async () => ({
  Text: (await import("react-native")).Text,
}));
vi.mock("react-native-svg", () => ({
  default: ({ children, accessibilityLabel }: any) =>
    createElement("svg", { "aria-label": accessibilityLabel }, children),
  Path: ({ d }: any) => createElement("path", { d }),
  Circle: ({ cx, cy, r }: any) => createElement("circle", { cx, cy, r }),
}));
vi.mock("@/platform/AdaptiveWindowContext", () => ({
  usePaneViewport: () => harness.viewport,
}));
vi.mock("@/theme", async () => {
  const { lightColors } = await import("@/theme/tokens");
  return {
    useTheme: () => ({ colors: lightColors }),
    useThemedStyles: (make: any) => make(lightColors),
  };
});
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, args?: any) =>
      key.endsWith("tokenRate")
        ? `${args.rate} tok/s`
        : key.endsWith("tokenCount")
          ? `${args.tokens} tok`
          : key,
  }),
}));

let root: Root;
let host: HTMLDivElement;
const base = {
  sessionKey: "account/device/task",
  startedAt: 1,
  outputTokens: 0,
  generationDurationMs: 0,
  generationReliable: true,
  label: "0s",
  children: "trigger",
};
const render = async (props = {}) =>
  act(async () =>
    root.render(createElement(RunningTokenRatePopover, { ...base, ...props })),
  );
const gesture = async (name: string, x = 0, y = 0) =>
  act(async () => harness.press[name]({ nativeEvent: { pageX: x, pageY: y } }));
const card = () => host.querySelector('[data-testid="session.tokenRate.card"]');

const route = ts.createSourceFile(
  "session.tsx",
  readFileSync(resolve(process.cwd(), "app/sessions/[sessionId].tsx"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const statusSource = route.statements.find(
  (node) =>
    ts.isFunctionDeclaration(node) &&
    node.name?.text === "ComposerActivityStatus",
)!;
const rateSource = route.statements.find(
  (node) =>
    ts.isFunctionDeclaration(node) &&
    node.name?.text === "formatComposerActivityRateValue",
)!;
const compiledStatus = ts.transpileModule(
  statusSource.getText(route) + "\n" + rateSource.getText(route),
  {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  },
).outputText;
const bindings = {
  React: { createElement, Fragment: "div" },
  useEffect,
  useState,
  useThemedStyles: () => ({}),
  makeStyles: () => ({}),
  useTheme: () => ({ colors: {} }),
  useTranslation: () => ({ t: (key: string) => key }),
  View: ({ children }: any) => createElement("div", {}, children),
  Text: ({ children }: any) => createElement("span", {}, children),
  BlurBackdrop: () => null,
  FLOATING_CHROME_BLUR_INTENSITY: 55,
  makeComposerActivityPillStyles: () => ({}),
  composerActivityPillOverlayColor: () => "transparent",
  ComposerActivityPill: ({ label, live, children }: any) =>
    createElement("span", { "data-testid": "session.composerActivityPill", "aria-live": live ? "polite" : undefined }, label, children),
  ArrowDown: () => null,
  Sparkles: () => null,
  iconSize: {},
  iconStroke: {},
  RunningTokenRatePopover,
  remoteRetryLabelKey,
  useRunningTokenRateHistory,
  formatComposerActivityElapsed: () => "1s",
  formatComposerActivityTokenCount: () => "100",
};
const ActivityStatus = new Function(
  ...Object.keys(bindings),
  `${compiledStatus}; return ComposerActivityStatus;`,
)(...Object.values(bindings));

it.each(["onPress", "onLongPress"])(
  "records the first completed interval before enabling %s, without sampling inactive gaps",
  async (open) => {
    const renderStatus = (props = {}) =>
      act(async () =>
        root.render(
          createElement(ActivityStatus, {
            ...base,
            visible: true,
            tokenUsage: 100,
            sideTaskRunning: false,
            reconnectAttempt: null,
            ...props,
          }),
        ),
      );
    await renderStatus();
    expect(
      host.querySelector('[data-testid="session.tokenRate.trigger"]'),
    ).toBeNull();
    await renderStatus({
      startedAt: null,
      outputTokens: 100,
      generationDurationMs: 1000,
    });
    await gesture("onPressIn");
    await gesture(open);
    expect(card()!.textContent).toContain("100 tok/s");
    expect(
      loadCachedRateHistory(base.sessionKey)?.samples.map((s) => s.rate),
    ).toEqual([100]);
    for (const inactive of [
      { sideTaskRunning: true },
      { reconnectAttempt: { attempt: 1, maxAttempts: 3 } },
      { generationReliable: false },
    ]) {
      await renderStatus({
        outputTokens: 500,
        generationDurationMs: 2000,
        ...inactive,
      });
      expect(card()).toBeNull();
      await renderStatus({ outputTokens: 600, generationDurationMs: 3000 });
      expect(card()).toBeNull();
      expect(
        loadCachedRateHistory(base.sessionKey)?.samples.map((s) => s.rate),
      ).toEqual([100]);
    }
    await renderStatus({ outputTokens: 650, generationDurationMs: 4000 });
    expect(
      loadCachedRateHistory(base.sessionKey)?.samples.map((s) => s.rate),
    ).toEqual([100, 50]);
    await renderStatus({ sessionKey: "another-task" });
    await renderStatus({
      sessionKey: "another-task",
      outputTokens: 20,
      generationDurationMs: 1000,
    });
    expect(
      loadCachedRateHistory("another-task")?.samples.map((s) => s.rate),
    ).toEqual([20]);
  },
);

it.each(["onPress", "onLongPress"])(
  "removes the %s rate panel whenever rate metadata becomes unavailable, then restores a closed trigger",
  async (open) => {
    const renderStatus = (status: Record<string, unknown> = {}) =>
      act(async () =>
        root.render(
          createElement(ActivityStatus, {
            ...base,
            outputTokens: 100,
            generationDurationMs: 2000,
            visible: true,
            tokenUsage: 100,
            sideTaskRunning: false,
            reconnectAttempt: null,
            ...status,
          }),
        ),
      );
    for (const inactive of [
      { sideTaskRunning: true },
      { preparationLabel: "Preparing…" },
      ...[undefined, "overload", "rate-limit"].map((kind) => ({
        reconnectAttempt: { kind, attempt: 1, maxAttempts: 3 },
      })),
      { visible: false },
      { generationReliable: false },
      { outputTokens: 0 },
      { outputTokens: Number.NaN },
      { generationDurationMs: 0 },
      { generationDurationMs: Number.POSITIVE_INFINITY },
    ]) {
      await renderStatus();
      await gesture("onPressIn");
      await gesture(open);
      expect(card()).not.toBeNull();
      await renderStatus(inactive);
      expect(card()).toBeNull();
      expect(
        host.querySelector('[data-testid="session.tokenRate.trigger"]'),
      ).toBeNull();
      if (!("visible" in inactive)) {
        expect(host.textContent).toContain("1s");
        if (
          !("sideTaskRunning" in inactive) &&
          !("reconnectAttempt" in inactive) &&
          !("preparationLabel" in inactive)
        ) {
          expect(host.textContent).toContain("session.screen.tokenCount");
        } else {
          expect(host.textContent).not.toContain("session.screen.tokenCount");
        }
      }
      await renderStatus({
        outputTokens: 999,
        generationDurationMs: 9000,
        ...inactive,
      });
      expect(card()).toBeNull();
      await renderStatus();
      expect(card()).toBeNull();
      expect(
        host.querySelector('[data-testid="session.tokenRate.trigger"]'),
      ).not.toBeNull();
    }
  },
);
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  harness.focus = [];
  clearRateHistoryCache();
  harness.viewport = { x: 0, y: 0, width: 320, height: 800 };
  harness.window = { width: 320, height: 800 };
  harness.anchor = { x: 220, y: 600, width: 80 };
  harness.insets = { top: 24, bottom: 16, left: 0, right: 0 };
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it("toggles on tap, holds only until release, and does not turn the long-press release into a tap", async () => {
  await render();
  expect(card()).toBeNull();
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).not.toBeNull();
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).toBeNull();
  await gesture("onPressIn");
  await gesture("onLongPress");
  expect(card()).not.toBeNull();
  await gesture("onPressOut");
  await gesture("onPress");
  expect(card()).toBeNull();
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).not.toBeNull();
});

it("floats without a backdrop and dismisses only on taps outside the card and trigger", async () => {
  await render();
  await gesture("onPressIn");
  await gesture("onPress");
  expect(harness.card.onStartShouldSetResponder()).toBe(true);
  expect(harness.card.pointerEvents).toBe("auto");
  expect(card()).not.toBeNull();
  await act(async () =>
    harness.card.onLayout({ nativeEvent: { layout: { height: 120 } } }),
  );
  const style = Object.assign({}, ...(harness.card as any).style);
  const cardX = style.left;
  const cardY = style.top;
  const tap = harness.outsideTap!;
  expect(tap.contains(cardX + 10, cardY + 10)).toBe(true);
  expect(tap.contains(harness.anchor.x + 10, harness.anchor.y + 10)).toBe(true);
  expect(tap.contains(20, 20)).toBe(false);
  await act(async () => tap.onOutsideTap());
  expect(card()).toBeNull();
  expect(harness.outsideTap).toBeNull();
  await gesture("onPressIn");
  await gesture("onPress");
  let handled = false;
  await act(async () => {
    handled = harness.back!();
  });
  expect(handled).toBe(true);
  expect(card()).toBeNull();
  await gesture("onPressIn");
  await gesture("onLongPress");
  expect(harness.card.pointerEvents).toBe("none");
  expect(harness.outsideTap).toBeNull();
  await gesture("onTouchCancel");
  expect(card()).toBeNull();
});

it.each(["x", "y", "width", "height"] as const)(
  "dismisses when pane %s changes inside the same window",
  async (dimension) => {
    harness.viewport = { x: 0, y: 0, width: 240, height: 600 };
    await render();
    await gesture("onPress");
    expect(card()).not.toBeNull();
    await render({ outputTokens: 10 });
    expect(card()).not.toBeNull();
    harness.viewport = {
      ...harness.viewport,
      [dimension]: harness.viewport[dimension] + 40,
    };
    await render({ outputTokens: 10 });
    expect(card()).toBeNull();
    await gesture("onPressIn");
    await gesture("onPress");
    expect(card()).not.toBeNull();
  },
);

it.each(["tap", "hold", "toggle", "fold-back"] as const)(
  "ignores an unfinished %s across a tablet pane change but accepts the next press",
  async (action) => {
    harness.window = { width: 1024, height: 768 };
    harness.anchor = { x: 904, y: 600, width: 94 };
    const display = async (folded: boolean) => {
      const layout = {
        ...harness.window,
        insets: harness.insets,
        regularWidth: true,
        regularHeight: true,
        barEdge: "none" as const,
        reservedRegionsSupported: true,
        regions: folded ? [{ kind: "division" as const, x: 512, y: 0, width: 0, height: 768 }] : [],
      };
      const pane = sessionPaneLayout(layout);
      expect(pane.persistent).toBe(true);
      harness.viewport = { ...pane.detail, height: layout.height };
      await render({ availableRegion: keyboardControlRegion(layout, 0) });
    };
    const touch = (name: string) => act(async () =>
      harness.press[name]({ nativeEvent: { identifier: 0, pageX: 926, pageY: 611 } }),
    );
    await display(false);
    if (action === "toggle") {
      await touch("onPressIn");
      await touch("onPress");
      expect(card()).not.toBeNull();
    }
    await touch("onPressIn");
    await display(true);
    if (action === "fold-back") await display(false);
    expect(card()).toBeNull();
    await touch(action === "hold" ? "onLongPress" : "onPress");
    expect(card()).toBeNull();
    await touch("onPressOut");
    await act(async () => harness.press.onPress({ nativeEvent: {} }));
    expect(card()).not.toBeNull();
    await touch("onPressIn");
    await touch("onPress");
    expect(card()).toBeNull();
    await touch("onPressIn");
    await touch("onLongPress");
    expect(card()).not.toBeNull();
    await touch("onPressOut");
    expect(card()).toBeNull();
  },
);

it.each(["onPress", "onLongPress"])(
  "keeps %s cards inside safe bounds as anchor and text height vary",
  async (open) => {
    harness.window = { width: 800, height: 360 };
    harness.viewport = { x: 0, y: 0, ...harness.window };
    harness.insets = { top: 24, bottom: 16, left: 44, right: 44 };
    for (const y of [30, 180, 340]) {
      harness.anchor = { x: 780, y, width: 20 };
      await render({ key: String(y) });
      await gesture("onPressIn");
      await gesture(open);
      for (const height of [100, 220, 296]) {
        await act(async () =>
          harness.card.onLayout({ nativeEvent: { layout: { height } } }),
        );
        const style = Object.assign({}, ...(harness.card as any).style);
        const x = style.left;
        const top = style.top;
        expect(x).toBeGreaterThanOrEqual(harness.insets.left);
        expect(x + style.width).toBeLessThanOrEqual(800 - harness.insets.right);
        expect(top).toBeGreaterThanOrEqual(harness.insets.top);
        expect(top + height).toBeLessThanOrEqual(360 - harness.insets.bottom);
        expect(style.maxHeight).toBeLessThanOrEqual(
          360 - harness.insets.top - harness.insets.bottom,
        );
      }
    }
  },
);

it.each(["onPress", "onLongPress"])(
  "keeps %s in the composer's fold/occlusion region and closes on region changes",
  async (open) => {
    const scenarios: { regions: ReservedRegion[]; keyboard: number }[] = [
      {
        regions: [{ kind: "division", x: 0, y: 380, width: 800, height: 40 }],
        keyboard: 0,
      },
      {
        regions: [{ kind: "division", x: 0, y: 380, width: 800, height: 40 }],
        keyboard: 420,
      },
      {
        regions: [{ kind: "division", x: 380, y: 0, width: 40, height: 800 }],
        keyboard: 0,
      },
      {
        regions: [{ kind: "occlusion", x: 200, y: 0, width: 400, height: 100 }],
        keyboard: 0,
      },
    ];
    harness.window = { width: 800, height: 800 };
    harness.viewport = { x: 0, y: 0, ...harness.window };
    for (const [index, scenario] of scenarios.entries()) {
      const region = keyboardControlRegion(
        {
          ...harness.window,
          insets: harness.insets,
          regularWidth: true,
          regularHeight: true,
          barEdge: "none",
          reservedRegionsSupported: true,
          regions: scenario.regions,
        },
        scenario.keyboard,
      );
      harness.anchor = {
        x: region.x + region.width - 80,
        y: region.y + 30,
        width: 80,
      };
      await render({ key: String(index), availableRegion: region });
      await gesture("onPressIn");
      await gesture(open);
      let style = Object.assign({}, ...(harness.card as any).style);
      const height = style.maxHeight;
      await act(async () =>
        harness.card.onLayout({ nativeEvent: { layout: { height } } }),
      );
      style = Object.assign({}, ...(harness.card as any).style);
      const x = style.left;
      const y = style.top;
      expect(x).toBeGreaterThanOrEqual(region.x);
      expect(y).toBeGreaterThanOrEqual(region.y);
      expect(x + style.width).toBeLessThanOrEqual(region.x + region.width);
      expect(y + height).toBeLessThanOrEqual(region.y + region.height);
      await render({
        key: String(index),
        availableRegion: { ...region, height: region.height - 20 },
      });
      expect(card()).toBeNull();
    }
  },
);

it("shows recent throughput only in the pinned card while live speed is unavailable", async () => {
  const speed = { rate: 50, average: 40, tokens: 80, elapsedMs: 2000, streaming: true, peak: 75 };
  const renderStatus = (streaming: boolean, rate = speed.rate) => act(async () => root.render(
    createElement(ActivityStatus, {
      ...base, visible: true, sideTaskRunning: false, reconnectAttempt: null,
      tokenUsage: 100, tokenSpeed: { ...speed, streaming, rate, totalOutputTokens: 5300 },
    }),
  ));
  await renderStatus(true);
  await gesture("onPress");
  expect(card()!.textContent).toContain("50");
  await renderStatus(false, speed.average);
  expect(card()!.textContent).toContain("50");
  expect(card()!.textContent).toContain("40 tok/s");
  expect(card()!.textContent).toContain("5.3k tok");
  expect(card()!.textContent).toContain("75 tok/s");
  const trigger = () => host.querySelector('[data-testid="session.tokenRate.trigger"]')!;
  expect(trigger().textContent).not.toContain("50 tok/s");
  await renderStatus(true, 0);
  expect(trigger().textContent).not.toContain("50 tok/s");
  expect(card()!.textContent).toContain("50");
  await renderStatus(true);
  expect(card()!.textContent).toContain("50");
});

it("explains the Claude running token count in the activity card without applying that scope to other engines or a rate", async () => {
  const renderStatus = (status: Record<string, unknown> = {}) =>
    act(async () =>
      root.render(
        createElement(ActivityStatus, {
          ...base,
          visible: true,
          tokenUsage: 915800,
          sideTaskRunning: false,
          reconnectAttempt: null,
          agentKind: "cc",
          ...status,
        }),
      ),
    );
  const trigger = () =>
    host.querySelector('[data-testid="session.tokenRate.trigger"]');
  await renderStatus();
  expect(trigger()).not.toBeNull();
  expect(harness.press.accessibilityHint).toBe(
    "session.screen.claudeTokenCountHint",
  );
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()!.textContent).toContain("session.screen.claudeTokenCountHint");
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).toBeNull();
  await renderStatus({ agentKind: "codex" });
  expect(card()).toBeNull();
  expect(trigger()).toBeNull();
  await renderStatus({
    tokenSpeed: {
      rate: 50,
      average: 40,
      tokens: 80,
      elapsedMs: 2000,
      streaming: true,
    },
  });
  expect(card()).toBeNull();
  expect(trigger()).not.toBeNull();
  expect(harness.press.accessibilityHint).toBeUndefined();
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()!.textContent).not.toContain(
    "session.screen.claudeTokenCountHint",
  );
});

it("keeps the Claude count card free of speed details and closes it when rate metadata becomes unavailable", async () => {
  const renderStatus = (status: Record<string, unknown> = {}) =>
    act(async () =>
      root.render(
        createElement(ActivityStatus, {
          ...base,
          outputTokens: 100,
          generationDurationMs: 2000,
          visible: true,
          tokenUsage: 915800,
          sideTaskRunning: false,
          reconnectAttempt: null,
          agentKind: "cc",
          ...status,
        }),
      ),
    );
  const trigger = () =>
    host.querySelector('[data-testid="session.tokenRate.trigger"]');
  await renderStatus();
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).not.toBeNull();
  for (const unavailable of [
    { outputTokens: Number.NaN },
    { generationReliable: false },
  ]) {
    await renderStatus(unavailable);
    expect(card()).toBeNull();
    expect(trigger()).not.toBeNull();
    await gesture("onPressIn");
    await gesture("onPress");
    expect(card()).not.toBeNull();
    expect(card()!.textContent).toContain("session.screen.claudeTokenCountHint");
    expect(card()!.textContent).not.toContain("NaN");
    expect(card()!.textContent).not.toContain("100 tok");
    expect(card()!.querySelector("svg")).toBeNull();
    for (const speedText of [
      "session.screen.currentRate",
      "session.screen.averageRate",
      "session.screen.outputTotal",
      "session.screen.observedPeak",
      "session.screen.rateHistory",
      "tok/s",
    ]) {
      expect(card()!.textContent).not.toContain(speedText);
    }
    await gesture("onPressIn");
    await gesture("onPress");
    expect(card()).toBeNull();
    await renderStatus();
  }
});

it("shows only the Claude count hint when a new turn has no rate metadata, without the previous turn's chart or peak", async () => {
  const renderStatus = (status: Record<string, unknown> = {}) =>
    act(async () =>
      root.render(
        createElement(ActivityStatus, {
          ...base,
          visible: true,
          tokenUsage: 100,
          sideTaskRunning: false,
          reconnectAttempt: null,
          agentKind: "cc",
          ...status,
        }),
      ),
    );
  await renderStatus({ startedAt: 1000, outputTokens: 100, generationDurationMs: 1000 });
  await renderStatus({ startedAt: 1000, outputTokens: 200, generationDurationMs: 2000 });
  await renderStatus({ startedAt: 1000, outputTokens: 350, generationDurationMs: 3000 });
  await renderStatus({
    startedAt: null,
    outputTokens: 0,
    generationDurationMs: 0,
    tokenUsage: 5000,
    streaming: true,
  });
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).not.toBeNull();
  expect(card()!.textContent).toContain("session.screen.claudeTokenCountHint");
  expect(card()!.querySelector("svg")).toBeNull();
  expect(card()!.textContent).not.toContain("150");
  for (const speedText of [
    "session.screen.currentRate",
    "session.screen.averageRate",
    "session.screen.outputTotal",
    "session.screen.observedPeak",
    "session.screen.rateHistory",
  ]) {
    expect(card()!.textContent).not.toContain(speedText);
  }
  await act(async () =>
    harness.card.onLayout({ nativeEvent: { layout: { height: 80 } } }),
  );
  expect(harness.card.accessibilityLabel).toBe(
    "session.screen.tokenCount session.screen.claudeTokenCountHint",
  );
  expect(harness.focus).toEqual([
    "text:session.screen.tokenCount session.screen.claudeTokenCountHint",
  ]);
});

it("ties the Claude count hint in the speed card to the activity bar count", async () => {
  await act(async () =>
    root.render(
      createElement(ActivityStatus, {
        ...base,
        visible: true,
        tokenUsage: 915800,
        outputTokens: 50,
        generationDurationMs: 2000,
        sideTaskRunning: false,
        reconnectAttempt: null,
        agentKind: "cc",
      }),
    ),
  );
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).not.toBeNull();
  expect(harness.card.accessibilityLabel).toBe("session.screen.tokenRateDescription");
  expect(card()!.textContent).toContain(
    "session.screen.tokenCount session.screen.claudeTokenCountHint",
  );
  expect(card()!.textContent).toContain("50 tok");
});

it("does not offer the Claude count hint when the inline compact bar does not show the count", async () => {
  const renderStatus = (status: Record<string, unknown> = {}) =>
    act(async () =>
      root.render(
        createElement(ActivityStatus, {
          ...base,
          visible: true,
          inline: true,
          tokenUsage: 915800,
          outputTokens: 0,
          generationDurationMs: 0,
          sideTaskRunning: false,
          reconnectAttempt: null,
          agentKind: "cc",
          ...status,
        }),
      ),
    );
  const trigger = () =>
    host.querySelector('[data-testid="session.tokenRate.trigger"]');
  await renderStatus({ compact: true });
  expect(trigger()).toBeNull();
  expect(host.textContent).toContain("1s");
  expect(host.textContent).not.toContain("session.screen.tokenCount");
  expect(host.textContent).not.toContain("session.screen.claudeTokenCountHint");

  await renderStatus({ compact: false });
  expect(trigger()).not.toBeNull();
  expect(trigger()!.textContent).toContain("session.screen.tokenCount");
  expect(harness.press.accessibilityHint).toBe("session.screen.claudeTokenCountHint");
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).not.toBeNull();
  expect(card()!.textContent).toContain("session.screen.claudeTokenCountHint");
  expect(card()!.querySelector("svg")).toBeNull();
  expect(card()!.textContent).not.toContain("session.screen.currentRate");
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).toBeNull();

  await renderStatus({ compact: true, outputTokens: 100, generationDurationMs: 2000 });
  expect(trigger()).not.toBeNull();
  expect(harness.press.accessibilityHint).toBeUndefined();
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()).not.toBeNull();
  expect(card()!.textContent).not.toContain("session.screen.claudeTokenCountHint");
});

it("uses paired generation samples, keeps the last reading past a minute, and isolates a different task", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  await render();
  await render({ outputTokens: 100, generationDurationMs: 1000 });
  await render({ outputTokens: 150, totalOutputTokens: 5300, generationDurationMs: 2000 });
  await gesture("onPress");
  expect(card()!.textContent).toContain("50");
  expect(card()!.textContent).toContain("75 tok/s");
  expect(card()!.textContent).toContain("5.3k tok");
  expect(card()!.textContent).toContain("100 tok/s");
  await act(async () => vi.advanceTimersByTime(60_000));
  expect(card()!.textContent).toContain("50");
  expect(card()!.textContent).not.toContain("—");
  await render({ key: "other", sessionKey: "account/device/other" });
  expect(card()).toBeNull();
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()!.textContent).not.toContain("100 tok/s");
});

it("moves screen reader focus into the pinned card and back to the trigger, except after an outside tap", async () => {
  const layout = () =>
    act(async () =>
      harness.card.onLayout({ nativeEvent: { layout: { height: 120 } } }),
    );
  await render();
  await gesture("onPressIn");
  await gesture("onLongPress");
  await layout();
  await gesture("onPressOut");
  expect(harness.focus).toEqual([]);
  for (const close of [
    async () => harness.back!(),
    async () => harness.card.onAccessibilityEscape(),
    async () => {
      await gesture("onPressIn");
      harness.press.onPress();
    },
    async () => {
      harness.viewport = {
        ...harness.viewport,
        width: harness.viewport.width + 1,
      };
      await render();
    },
  ]) {
    await gesture("onPressIn");
    await gesture("onPress");
    await layout();
    await layout();
    expect(harness.focus).toEqual(["text:session.screen.currentRate"]);
    await act(async () => {
      await close();
    });
    expect(card()).toBeNull();
    expect(harness.focus).toEqual([
      "text:session.screen.currentRate",
      "trigger",
    ]);
    harness.focus = [];
  }
  await gesture("onPressIn");
  await gesture("onPress");
  await layout();
  await act(async () => harness.outsideTap!.onOutsideTap());
  expect(card()).toBeNull();
  expect(harness.focus).toEqual(["text:session.screen.currentRate"]);
});

it.each([
  { label: 'switching computers' },
  { label: 'reconnecting', attempt: 2, maxAttempts: 5 },
])('shows only $label, without timer or token metadata, while recovery is pending', async (pendingRecovery) => {
  await act(async () => root.render(createElement(ActivityStatus, {
    ...base, visible: true, tokenUsage: 500, sideTaskRunning: false, reconnectAttempt: null,
    slowSendPhase: 'sending', pendingRecovery,
  })));
  const progress = pendingRecovery.attempt ? `${pendingRecovery.attempt}/${pendingRecovery.maxAttempts}` : '';
  expect(host.textContent).toBe(pendingRecovery.label + progress);
  expect(host.querySelector('[data-testid="session.composerActivityPill"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="session.tokenRate.trigger"]')).toBeNull();
});

it('keeps a slow new-task send in the activity row, then continues as thinking', async () => {
  const show = async (slowSendPhase: string | null) => act(async () => root.render(createElement(ActivityStatus, {
    ...base, visible: true, tokenUsage: 0, sideTaskRunning: false, reconnectAttempt: null, slowSendPhase,
  })));
  const pillNode = () => host.querySelector('[data-testid="session.composerActivityPill"]');
  const pill = () => pillNode()?.textContent;
  await show('connecting');
  expect(pill()).toBe('session.new.slowSend.connecting');
  expect(pillNode()?.getAttribute('aria-live')).toBe('polite');
  await show('sending');
  expect(pill()).toBe('session.new.slowSend.sending');
  await show(null);
  expect(pill()).toBe('session.screen.thinking');
  expect(pillNode()?.getAttribute('aria-live')).toBeNull();
});

it("renders the speed curve without permanent request or tail dots", async () => {
  const history = {
    startedAt: 1,
    baseline: null,
    lastReport: null,
    samples: [
      { durationMs: 1000, rate: 45, kind: "stream" as const },
      { durationMs: 2000, rate: 62, kind: "request" as const },
      { durationMs: 3000, rate: 58, kind: "stream" as const },
    ],
    peak: 62,
    latestRate: 58,
  };
  await render({ history });
  await gesture("onPressIn");
  await gesture("onPress");
  const svg = card()!.querySelector("svg")!;
  expect(svg.querySelectorAll("circle")).toHaveLength(0);
  expect(svg.querySelectorAll("path")).toHaveLength(3);

  await render({
    history: {
      ...history,
      samples: [{ durationMs: 1000, rate: 45, kind: "request" as const }],
      latestRate: 45,
      latestKind: "request" as const,
    },
  });
  expect(card()!.querySelectorAll("circle")).toHaveLength(0);
  expect(card()!.querySelectorAll("path")).toHaveLength(1);
});

it("shows thinking share in the mobile speed card when reported, and hides it when absent or on a new turn", async () => {
  const renderStatus = (props: Record<string, unknown> = {}) => act(async () => root.render(
    createElement(ActivityStatus, {
      ...base, visible: true, sideTaskRunning: false, reconnectAttempt: null,
      tokenUsage: 3096,
      ...props,
    }),
  ));
  await renderStatus({
    startedAt: 1,
    tokenSpeed: {
      rate: 52, average: 48, tokens: 3096, elapsedMs: 10_000, streaming: false, peak: 64,
      measurement: { latest: { kind: "request", rate: 52, atMs: 10_000, measuredAt: 20_000 }, average: 48 },
      trace: {
        durationMs: 10_000, requests: 2, speed: [[5_000, 44], [10_000, 52]],
        requestRateTimes: [10_000], marks: [[5_000, -1, 1], [10_000, -1, 1]],
        reportedOutputTokens: 3096, reportedThinkingTokens: 2793,
      },
    },
  });
  await gesture("onPressIn");
  await gesture("onPress");
  expect(card()!.textContent).toContain("session.screen.thinkingShare");
  expect(card()!.textContent).toContain("90%");

  await renderStatus({
    startedAt: 2,
    tokenSpeed: {
      rate: 40, average: 40, tokens: 200, elapsedMs: 5_000, streaming: true, peak: 40,
      measurement: { latest: { kind: "stream", rate: 40, atMs: 5_000, measuredAt: 30_000 }, average: null },
    },
  });
  expect(card()!.textContent).not.toContain("session.screen.thinkingShare");
  expect(card()!.textContent).not.toContain("90%");
});
