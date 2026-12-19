// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ShareSelectionBar } from "@/session/ShareSelectionBar";

const state = vi.hoisted(() => ({
  fontScale: 1,
  layout: undefined as any,
  focused: true,
  platform: { OS: "android" },
  back: new Set<() => boolean>(),
}));
vi.mock("expo-router", () => ({ useIsFocused: () => state.focused }));
vi.mock("react-native", () => ({
  Platform: state.platform,
  BackHandler: {
    addEventListener: (event: string, listener: () => boolean) => {
      if (event === "hardwareBackPress") state.back.add(listener);
      return { remove: () => state.back.delete(listener) };
    },
  },
  useWindowDimensions: () => ({ width: 1000, fontScale: state.fontScale }),
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  View: ({ children, testID, onLayout, style }: any) => {
    if (testID === "session.shareImage.bar") state.layout = onLayout;
    return (
      <div
        data-testid={testID}
        data-direction={
          Object.assign({}, ...[style].flat().filter(Boolean)).flexDirection
        }
      >
        {children}
      </div>
    );
  },
  Pressable: ({ children }: any) => <button>{children}</button>,
}));
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (factory: any) => factory({}),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("lucide-react-native", () => ({ Share: () => null, X: () => null }));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("@/session/HomeHeaderGlassButton", () => ({
  HomeHeaderGlassButton: () => null,
}));
vi.mock("@/session/ShareImageNativeButton", () => ({
  ShareImageNativeButton: ({ children }: { children: ReactNode }) => (
    <>{children}</>
  ),
}));

beforeAll(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterAll(() => { vi.unstubAllGlobals(); });

it("uses panel width and responds to resizing and larger fonts", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () =>
    root.render(
      <ShareSelectionBar count={1} onCancel={() => {}} onShare={() => {}} />,
    );
  try {
    await act(render);
    const bar = () =>
      host.querySelector('[data-testid="session.shareImage.bar"]')!;
    await act(() => state.layout({ nativeEvent: { layout: { width: 320 } } }));
    expect(bar().getAttribute("data-direction")).toBe("column");
    await act(() => state.layout({ nativeEvent: { layout: { width: 500 } } }));
    expect(bar().getAttribute("data-direction")).toBe("row");
    state.fontScale = 1.5;
    await act(render);
    expect(bar().getAttribute("data-direction")).toBe("column");
  } finally {
    await act(() => root.unmount());
    state.fontScale = 1;
  }
});

it("keeps a newer drawer above Android selection during a tablet resize and cancels through the latest handler", async () => {
  const root = createRoot(document.createElement("div"));
  const first = vi.fn(), current = vi.fn(), share = vi.fn();
  const drawer = vi.fn(() => true);
  const pressBack = () => [...state.back].reverse().some((listener) => listener());
  try {
    await act(() => root.render(<ShareSelectionBar count={1} onCancel={first} onShare={share} />));
    state.back.add(drawer);
    await act(() => state.layout({ nativeEvent: { layout: { width: 320 } } }));
    await act(() => root.render(<ShareSelectionBar busy count={2} onCancel={current} onShare={share} />));
    expect(pressBack()).toBe(true);
    expect(drawer).toHaveBeenCalledTimes(1);
    expect(current).not.toHaveBeenCalled();
    state.back.delete(drawer);
    expect(pressBack()).toBe(true);
    expect(current).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
  } finally {
    state.back.delete(drawer);
    await act(() => root.unmount());
  }
  expect(pressBack()).toBe(false);
});

it("releases Android back when covered by another route and leaves iOS alone", async () => {
  const root = createRoot(document.createElement("div"));
  const render = () => root.render(<ShareSelectionBar count={0} onCancel={vi.fn()} onShare={vi.fn()} />);
  try {
    await act(render);
    expect(state.back.size).toBe(1);
    state.focused = false;
    await act(render);
    expect(state.back.size).toBe(0);
    state.focused = true;
    await act(render);
    expect(state.back.size).toBe(1);
    await act(() => root.render(null));
    state.platform.OS = "ios";
    await act(render);
    expect(state.back.size).toBe(0);
  } finally {
    await act(() => root.unmount());
    state.focused = true;
    state.platform.OS = "android";
  }
});
