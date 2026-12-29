// @vitest-environment jsdom
import { act, createElement as el, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import OnboardingScreen from "../../app/onboarding";
import { completeMobileOnboarding } from "@/onboarding/mobileOnboardingStore";

const h = vi.hoisted(() => ({
  width: 390,
  height: 844,
  setValue: vi.fn(),
  setPreference: vi.fn(),
  spring: vi.fn(() => ({ start() {} })),
}));

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  type Style = unknown;
  const flatten = (style: Style): Record<string, unknown> => {
    if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
    if (typeof style === "function")
      return flatten(
        (style as (state: { pressed: boolean }) => unknown)({ pressed: false }),
      );
    return style && typeof style === "object"
      ? (style as Record<string, unknown>)
      : {};
  };
  type HostProps = {
    children?: ReactNode;
    style?: Style;
    onPress?: () => void;
    accessibilityRole?: string;
    accessibilityState?: { selected?: boolean };
    accessibilityLabel?: string;
  };
  const host =
    (tag: string) =>
    ({
      children,
      style,
      onPress,
      accessibilityRole,
      accessibilityState,
      accessibilityLabel,
    }: HostProps) =>
      createElement(
        tag,
        {
          role: accessibilityRole,
          "aria-selected": accessibilityState?.selected,
          "aria-label": accessibilityLabel,
          "data-layout": JSON.stringify(flatten(style)),
          onClick: onPress,
        },
        children,
      );
  return {
    View: host("div"),
    Pressable: host("div"),
    Image: () => null,
    PanResponder: { create: () => ({ panHandlers: {} }) },
    StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: h.width, height: h.height }),
    Animated: {
      Value: class {
        setValue = h.setValue;
        stopAnimation() {}
      },
      View: host("div"),
      spring: h.spring,
    },
  };
});
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) =>
    el("div", null, children),
}));
vi.mock("expo-router", () => ({
  Redirect: () => null,
  Stack: Object.assign(() => null, { Screen: () => null }),
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { page?: number }) =>
      options?.page === undefined ? key : `${key}:${options.page}`,
  }),
}));
vi.mock("lucide-react-native", () => ({
  ChevronRight: () => null,
  Moon: () => null,
  Sun: () => null,
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children: ReactNode }) => el("span", null, children),
}));
vi.mock("@/auth/AuthContext", () => ({
  useAuth: () => ({ user: { id: "account-a" } }),
}));
vi.mock("@/onboarding/mobileOnboardingStore", () => ({
  completeMobileOnboarding: vi.fn(async () => undefined),
  useMobileOnboardingState: () => "eligible",
}));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return {
    ...tokens,
    useTheme: () => ({
      colors: tokens.lightColors,
      mode: "light",
      setPreference: h.setPreference,
    }),
  };
});

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  h.width = 390;
  h.height = 844;
  h.setValue.mockClear();
  h.setPreference.mockClear();
  h.spring.mockClear();
  vi.mocked(completeMobileOnboarding).mockClear();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

const renderGuide = () => act(() => root.render(<OnboardingScreen />));
const layoutOf = (node: Element) =>
  JSON.parse(node.getAttribute("data-layout") ?? "{}") as Record<
    string,
    unknown
  >;
const extent = (layout: Record<string, unknown>, side: "height" | "width") =>
  Math.max(
    Number(layout[side] ?? 0),
    Number(layout[side === "height" ? "minHeight" : "minWidth"] ?? 0),
  );
const matching = (selector: string) => () => [
  ...container.querySelectorAll(selector),
];
const toggle = matching('[aria-label="onboarding.cindy3d.themeToDark"]');
const skip = matching('[aria-label="onboarding.cindy3d.skip"]');
const dots = matching('[role="tab"]');
const pillWithin = (control: Element) =>
  [control, ...control.querySelectorAll("*")].find(
    (node) => layoutOf(node).borderRadius !== undefined,
  )!;

const MIN_TOUCH = 44;

it.each([
  ["theme toggle", "height", toggle],
  ["theme toggle", "width", toggle],
  ["Skip", "height", skip],
  ["pager dots", "height", dots],
  ["pager dots", "width", dots],
] as const)("gives the %s a hit %s of at least 44pt", (_, side, matches) => {
  renderGuide();
  const layouts = matches().map(layoutOf);
  expect(layouts.length).toBeGreaterThan(0);
  for (const layout of layouts)
    expect(extent(layout, side)).toBeGreaterThanOrEqual(MIN_TOUCH);
});

it.each([844, 667])(
  "keeps the pills and dots at their visible size on a %ipt-tall window",
  (height) => {
    h.height = height;
    renderGuide();
    const [toggleHit] = toggle();
    const togglePill = layoutOf(pillWithin(toggleHit));
    expect([togglePill.height, togglePill.width]).toEqual([35, 35]);
    expect(layoutOf(pillWithin(skip()[0])).height).toBe(35);
    expect(
      dots().map((dot) => {
        const dotPill = layoutOf(pillWithin(dot));
        return [dotPill.height, dotPill.width];
      }),
    ).toEqual([
      [7, 22],
      [7, 7],
      [7, 7],
      [7, 7],
    ]);
    const gap = Number(layoutOf(toggleHit.parentElement!).gap);
    expect(
      gap +
        (extent(layoutOf(toggleHit), "width") - Number(togglePill.width)) / 2,
    ).toBe(9);
    expect(
      Number(layoutOf(toggleHit.parentElement!.parentElement!).minHeight),
    ).toBeGreaterThanOrEqual(extent(layoutOf(toggleHit), "height"));
    expect(
      Number(layoutOf(dots()[0].parentElement!).height),
    ).toBeGreaterThanOrEqual(extent(layoutOf(dots()[0]), "height"));
  },
);

it("keeps the press handlers on the enlarged hit boxes", () => {
  renderGuide();
  act(() => (toggle()[0] as HTMLElement).click());
  expect(h.setPreference).toHaveBeenCalledWith("dark");
  act(() => (skip()[0] as HTMLElement).click());
  expect(vi.mocked(completeMobileOnboarding)).toHaveBeenCalledWith("account-a");
  act(() => (dots()[3] as HTMLElement).click());
  expect(h.spring).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ toValue: -3 * 390 }),
  );
});

const clickDemo = (label: "demo" | "stopDemo") =>
  act(() => {
    container
      .querySelector<HTMLElement>(`[aria-label="onboarding.cindy3d.${label}"]`)!
      .click();
  });
const advanceDemo = () =>
  act(() => {
    vi.advanceTimersByTime(1900);
  });

it.each([
  [820, 390],
  [390, 820],
])(
  "keeps the demo's selected page in view after resizing from %i to %i",
  (from, to) => {
    vi.useFakeTimers();
    h.width = from;
    renderGuide();
    clickDemo("demo");
    advanceDemo();
    expect(h.spring).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ toValue: -from }),
    );
    h.width = to;
    renderGuide();
    expect(h.setValue).toHaveBeenLastCalledWith(-to);
    advanceDemo();
    expect(dots()[2].getAttribute("aria-selected")).toBe("true");
    expect(h.spring).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ toValue: -2 * to }),
    );
  },
);

it("can stop a resized demo and resume from the current page without a second timer", () => {
  vi.useFakeTimers();
  h.width = 820;
  renderGuide();
  clickDemo("demo");
  advanceDemo();
  h.width = 390;
  renderGuide();
  clickDemo("stopDemo");
  const calls = h.spring.mock.calls.length;
  advanceDemo();
  expect(h.spring).toHaveBeenCalledTimes(calls);
  clickDemo("demo");
  advanceDemo();
  expect(h.spring).toHaveBeenCalledTimes(calls + 1);
  expect(h.spring).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({ toValue: -780 }),
  );
});
