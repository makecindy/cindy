// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Fragment, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginTaskPicker } from "@/plugins/PluginTaskPicker";
import type { SheetSurfaceProps } from "@/session/SheetSurface";
import type { RemoteSession } from "@/session/types";

type Children = { children?: ReactNode };
const env = vi.hoisted(() => ({
  window: { width: 1280, height: 900 },
  first: 0,
  invoke: vi.fn(async () => Array.from({ length: 500 }, (_, i) => ({
    id: "task-" + i, title: "Task " + i, preview: "Preview " + i, status: "active",
  }))),
}));
vi.mock("@/device-link/useDeviceLinkActions", () => ({ useDeviceLinkActions: () => ({ invoke: env.invoke }) }));
vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  Dimensions: { get: () => ({ width: 1280, height: 900 }) },
  useWindowDimensions: () => env.window,
  StyleSheet: { create: (styles: unknown) => styles },
  ActivityIndicator: () => null,
  Pressable: ({ children, onPress }: Children & { onPress(): void }) => <button onClick={onPress}>{children}</button>,
  FlatList: ({ data, initialNumToRender, renderItem, keyExtractor, keyboardShouldPersistTaps }: {
    data: RemoteSession[];
    initialNumToRender: number;
    renderItem(info: { item: RemoteSession }): ReactNode;
    keyExtractor(item: RemoteSession): string;
    keyboardShouldPersistTaps: string;
  }) => (
    <div data-testid="window" data-taps={keyboardShouldPersistTaps} data-total={data.length}>
      {data.slice(env.first, env.first + initialNumToRender).map((item) => (
        <Fragment key={keyExtractor(item)}>{renderItem({ item })}</Fragment>
      ))}
    </div>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 24, bottom: 16 }) }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: Children) => <span>{children}</span>,
  TextInput: ({ value, onChangeText }: { value: string; onChangeText(value: string): void }) =>
    <input value={value} onChange={(event) => onChangeText(event.currentTarget.value)} />,
}));
vi.mock("@/components/ErrorNotice", () => ({ ErrorNotice: () => null }));
vi.mock("@/components/MobilePrimitives", () => ({ MainWindowActionButton: () => null }));
vi.mock("@/theme", async () => {
  const tokens = await import("@/theme/tokens");
  return { ...tokens, useTheme: () => ({ colors: tokens.palettes.light }), useThemedStyles: () => ({}) };
});
vi.mock("@/session/SheetModal", () => ({ SheetModal: ({ children }: Children) => children }));
vi.mock("@/session/SheetSurface", () => ({
  SheetSurface: ({ pinnedTop, renderScrollContent, children }: SheetSurfaceProps) =>
    <>{pinnedTop}{renderScrollContent ? renderScrollContent({ keyboardShouldPersistTaps: "handled" }) : children}</>,
}));

beforeEach(() => {
  vi.clearAllMocks();
  env.window = { width: 1280, height: 900 };
  env.first = 0;
});
afterEach(cleanup);

function picker(onSelect: (id: string) => void) {
  return <PluginTaskPicker deviceId="pc" visible onClose={vi.fn()} onSelect={onSelect} />;
}

it("windows a full page of plugin tasks across tablet resizes and selects with the current callback", async () => {
  const original = vi.fn(), current = vi.fn();
  const { container, rerender } = render(picker(original));
  await screen.findByText("Task 0");
  expect(container.querySelectorAll("button").length).toBeLessThan(50);
  expect(screen.getByTestId("window").dataset).toMatchObject({ taps: "handled", total: "500" });
  expect(screen.queryByText("Task 499")).toBeNull();
  env.first = 495;
  env.window = { width: 640, height: 520 };
  rerender(picker(current));
  expect(screen.getByText("Preview 499")).toBeTruthy();
  fireEvent.click(screen.getByText("Task 499"));
  expect(original).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledExactlyOnceWith("task-499");
  expect(env.invoke).toHaveBeenCalledOnce();
});

it("keeps the search field mounted when large results shrink to one, none and back", async () => {
  const select = vi.fn();
  render(picker(select));
  await screen.findByText("Task 0");
  const input = screen.getByRole("textbox");
  input.focus();
  fireEvent.change(input, { target: { value: "tAsK 4" } });
  expect(screen.getByTestId("window").dataset.total).toBe("111");
  fireEvent.change(input, { target: { value: "tAsK 49" } });
  expect(screen.getByText("Task 499")).toBeTruthy();
  fireEvent.change(input, { target: { value: "Task 499" } });
  expect(screen.getAllByRole("button")).toHaveLength(1);
  fireEvent.change(input, { target: { value: "absent" } });
  expect(screen.getByText("plugins.noMatchingTasks")).toBeTruthy();
  fireEvent.change(input, { target: { value: "" } });
  expect(document.activeElement).toBe(input);
  expect(screen.getByTestId("window").dataset.total).toBe("500");
  fireEvent.click(screen.getByText("Task 0"));
  expect(select).toHaveBeenCalledExactlyOnceWith("task-0");
  expect(env.invoke).toHaveBeenCalledOnce();
});

it("leaves short task lists on the sheet scroll view", async () => {
  env.invoke.mockResolvedValueOnce(Array.from({ length: 40 }, (_, i) => ({
    id: "short-" + i, title: "Short " + i, preview: "", status: "active",
  })));
  const select = vi.fn();
  render(picker(select));
  fireEvent.click(await screen.findByText("Short 39"));
  expect(screen.queryByTestId("window")).toBeNull();
  expect(select).toHaveBeenCalledExactlyOnceWith("short-39");
});
