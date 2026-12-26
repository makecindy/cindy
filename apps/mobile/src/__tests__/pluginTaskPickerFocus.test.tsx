// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GeometryContext } from "@/platform/AdaptiveWindowContext";
import { PluginTaskPicker } from "@/plugins/PluginTaskPicker";

type Children = { children?: ReactNode };
const env = vi.hoisted(() => ({
  platform: { OS: "android" },
  screen: { width: 1280, height: 900 },
  window: { width: 840, height: 820 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
  invoke: vi.fn(async () => [
    { id: "a", title: "Alpha", status: "active" },
    { id: "b", title: "Alpine", status: "active" },
  ]),
  select: vi.fn(),
  close: vi.fn(),
}));
vi.mock("@/device-link/useDeviceLinkActions", () => ({ useDeviceLinkActions: () => ({ invoke: env.invoke }) }));
vi.mock("react-native", () => {
  const View = ({ children }: Children) => <div>{children}</div>;
  return {
    View, ScrollView: View, KeyboardAvoidingView: View, ActivityIndicator: () => null,
    Animated: { View },
    Dimensions: {
      get: (key: "screen" | "window") => env[key],
      addEventListener: () => ({ remove: () => {} }),
    },
    Platform: env.platform,
    useWindowDimensions: () => env.window,
    StyleSheet: { absoluteFill: {}, create: (styles: unknown) => styles },
    Modal: ({ visible, children }: Children & { visible: boolean }) => visible ? <div>{children}</div> : null,
    Pressable: ({ children, onPress, accessibilityLabel }: Children & { onPress(): void; accessibilityLabel?: string }) =>
      <button aria-label={accessibilityLabel} onClick={onPress}>{children}</button>,
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => env.insets }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: Children) => <span>{children}</span>,
  TextInput: ({ value, accessibilityLabel, onChangeText }: {
    value: string; accessibilityLabel: string; onChangeText(value: string): void;
  }) => <input aria-label={accessibilityLabel} value={value} onChange={e => onChangeText(e.currentTarget.value)} />,
}));
vi.mock("@/components/ErrorNotice", () => ({ ErrorNotice: () => null }));
vi.mock("@/components/MobilePrimitives", () => ({ MainWindowActionButton: () => null }));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return { ...tokens, useTheme: () => ({ colors: tokens.palettes.light }), useThemedStyles: () => ({}) };
});
vi.mock("@/session/NativeBottomSheet", () => import("@/session/NativeBottomSheet.android"));
vi.mock("@expo/ui/jetpack-compose", () => ({
  Host: ({ children }: Children) => <div data-testid="compose">{children}</div>,
  ModalBottomSheet: ({ children }: Children) => children,
  RNHostView: ({ children }: Children) => children,
}));
vi.mock("react-native-reanimated", () => ({ default: { View: ({ children }: Children) => children } }));
vi.mock("lucide-react-native", () => ({ ChevronLeft: () => null }));
vi.mock("@/platform/gestureHandler", () => ({
  GestureHandlerRootView: ({ children }: Children) => children,
  GestureDetector: ({ children }: Children) => children,
}));
vi.mock("@/session/useContextSheetDrag", () => ({ useContextSheetDrag: () => ({ gesture: { enabled: () => null } }) }));
vi.mock("@/session/useMobileKeyboardState", () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock("@/session/useModalFadeLifecycle", () => ({
  useModalFadeLifecycle: (mounted: boolean) => ({ mounted, progress: { interpolate: () => 0 } }),
}));
vi.mock("@/session/nativeModalPresentation", () => ({ useNativeSheetPresentation: () => ({}) }));
vi.mock("@/session/BlurBackdrop", () => ({ BlurBackdrop: () => null }));
vi.mock("@/hooks/useReduceMotion", () => ({ useReduceMotionEnabled: () => false }));

beforeEach(() => {
  vi.clearAllMocks();
  env.platform.OS = "android";
  env.screen = { width: 1280, height: 900 };
});
afterEach(cleanup);

function picker(width: number, hinge = false, visible = true) {
  env.window = { width, height: 820 };
  return (
    <GeometryContext.Provider value={{
      ...env.window, insets: env.insets, regularWidth: width >= 600, regularHeight: true,
      barEdge: "none", reservedRegionsSupported: true,
      regions: hinge ? [{ kind: "division", x: 200, y: 0, width: 12, height: 820 }] : [],
    }}>
      <PluginTaskPicker visible={visible} deviceId="pc" onSelect={env.select} onClose={env.close} />
    </GeometryContext.Provider>
  );
}

it.each([
  [840, 420],
  [420, 840],
  [600, 599],
])("keeps the Android tablet search selection when resizing %i → %i", async (from, to) => {
  const { rerender } = render(picker(from));
  await screen.findByText("Alpha");
  const input = screen.getByLabelText<HTMLInputElement>("plugins.searchTasks");
  input.focus();
  fireEvent.change(input, { target: { value: "AlpXX" } });
  input.setSelectionRange(3, 5);
  rerender(picker(to));
  expect(screen.getByText("plugins.noMatchingTasks")).toBeTruthy();
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([3, 5]);
  input.setRangeText("ha", input.selectionStart!, input.selectionEnd!, "end");
  fireEvent.input(input);
  expect(screen.queryByText("Alpine")).toBeNull();
  expect(env.invoke).toHaveBeenCalledOnce();
  expect(env.select).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Alpha"));
  expect(env.select).toHaveBeenCalledExactlyOnceWith("a");
});

it("does not steal a focused result when a tablet hinge appears and clears", async () => {
  const { rerender } = render(picker(520));
  const result = await screen.findByRole("button", { name: "Alpine" });
  result.focus();
  rerender(picker(520, true));
  expect(document.activeElement).toBe(result);
  rerender(picker(520));
  expect(document.activeElement).toBe(result);
  expect(env.close).not.toHaveBeenCalled();
  fireEvent.click(result);
  expect(env.select).toHaveBeenCalledExactlyOnceWith("b");
});

it("does not carry focus or a query into a newly opened picker", async () => {
  const { rerender } = render(picker(840));
  await screen.findByText("Alpha");
  const input = screen.getByRole<HTMLInputElement>("textbox");
  input.focus();
  fireEvent.change(input, { target: { value: "Alpine" } });
  fireEvent.click(screen.getByLabelText("shared.closePanel"));
  expect(env.close).toHaveBeenCalledOnce();
  rerender(picker(840, false, false));
  rerender(picker(420));
  await screen.findByText("Alpha");
  const next = screen.getByRole<HTMLInputElement>("textbox");
  expect(next.value).toBe("");
  expect(document.activeElement).not.toBe(next);
  expect(env.select).not.toHaveBeenCalled();
});

it("keeps native presentation for compact Android phones", async () => {
  env.screen = { width: 390, height: 844 };
  const { rerender } = render(picker(390));
  await screen.findByText("Alpha");
  const host = screen.getByTestId("compose");
  rerender(picker(360));
  expect(screen.getByTestId("compose")).toBe(host);
  fireEvent.click(screen.getByText("Alpine"));
  expect(env.select).toHaveBeenCalledExactlyOnceWith("b");
});
