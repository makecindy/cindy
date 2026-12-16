// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TextDocumentPreview } from "@/session/TextDocumentPreview";

const native = vi.hoisted(() => ({
  platform: { OS: "android" },
  scrollToIndex: vi.fn(),
}));

vi.mock("@legendapp/list/react-native", async () => {
  const React = await import("react");
  return {
    LegendList: React.forwardRef((_, ref) => {
      React.useImperativeHandle(ref, () => ({ scrollToIndex: native.scrollToIndex }));
      return null;
    }),
  };
});

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
  Platform: native.platform,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("lucide-react-native", () => Object.fromEntries(
  ["Copy", "Search", "WrapText", "ListOrdered", "ChevronLeft", "ChevronRight", "X"]
    .map(name => [name, () => null]),
));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/theme", () => ({
  monoFont: "monospace",
  spacing: {},
  textStyles: {},
  useTheme: () => ({ colors: {} }),
}));
vi.mock("@/session/messageActions", () => ({ writeClipboardText: vi.fn() }));
vi.mock("@/session/PreviewChrome", () => ({
  PreviewToolbar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PreviewIconButton: ({ label, disabled, onPress }: {
    label: string; disabled?: boolean; onPress(): void;
  }) => <button aria-label={label} disabled={disabled} onClick={onPress} />,
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: ({ autoFocus, value, onChangeText, onSubmitEditing, submitBehavior }: {
    autoFocus?: boolean;
    value: string;
    onChangeText(value: string): void;
    onSubmitEditing(event: { nativeEvent: { text: string } }): void;
    submitBehavior?: "submit" | "blurAndSubmit";
  }) => <input autoFocus={autoFocus} value={value} onChange={() => undefined} onInput={event => onChangeText(event.currentTarget.value)}
    onKeyDown={event => {
      if (event.key !== "Enter") return;
      onSubmitEditing({ nativeEvent: { text: event.currentTarget.value } });
      // A single-line RN Android input blurs on submit unless requested otherwise.
      if (submitBehavior !== "submit") event.currentTarget.blur();
    }} />,
}));

const prefix = "message.attachmentPreview.";
const text = Array.from({ length: 120 }, (_, index) =>
  index === 21 || index === 35 ? "old query"
    : index === 60 ? "Needle"
    : index === 90 ? "needle"
    : `line ${index}`,
).join("\n");

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.platform.OS = "android";
  native.scrollToIndex.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const button = (suffix: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${prefix}${suffix}"]`)!;

function openFind() {
  act(() => root.render(<TextDocumentPreview text={text} />));
  act(() => button("find").click());
  return host.querySelector<HTMLInputElement>("input")!;
}

function typeQuery(input: HTMLInputElement, value: string) {
  input.value = value;
  act(() => input.dispatchEvent(new Event("input", { bubbles: true })));
}

function enter(input: HTMLInputElement) {
  act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}

const scrollIndices = () => native.scrollToIndex.mock.calls.map(([options]) => options.index);

it("starts at the first offscreen Android hit, then advances and wraps with keyboard focus retained", () => {
  const input = openFind();
  typeQuery(input, "needle");
  expect(scrollIndices()).toEqual([]);
  enter(input);
  expect(scrollIndices()).toEqual([60]);
  expect(host.textContent).toContain("1/2");
  expect(document.activeElement === input).toBe(true);
  enter(input);
  expect(host.textContent).toContain("2/2");
  enter(input);
  expect(scrollIndices()).toEqual([60, 90, 60]);
  expect(document.activeElement === input).toBe(true);
});

it("uses the Android submit event's final query rather than the previous rendered text", () => {
  const input = openFind();
  typeQuery(input, "old");
  input.value = "needle";
  enter(input);
  expect(scrollIndices()).toEqual([60]);
  expect(input.value).toBe("needle");
  expect(host.textContent).toContain("1/2");
});

it("starts Next at the first result and Previous at the last after an Android query change", () => {
  const input = openFind();
  typeQuery(input, "needle");
  act(() => button("next").click());
  expect(scrollIndices()).toEqual([60]);
  typeQuery(input, "old");
  act(() => button("previous").click());
  expect(scrollIndices()).toEqual([60, 35]);
  expect(host.textContent).toContain("2/2");
});

it("does not scroll when Android submits an empty or unmatched query", () => {
  const input = openFind();
  enter(input);
  typeQuery(input, "does not occur");
  enter(input);
  expect(scrollIndices()).toEqual([]);
  expect(host.textContent).toContain("0/0");
  expect(document.activeElement === input).toBe(true);
});

it("keeps iOS selection and submit behavior unchanged", () => {
  native.platform.OS = "ios";
  const input = openFind();
  typeQuery(input, "needle");
  expect(host.textContent).toContain("1/2");
  enter(input);
  expect(scrollIndices()).toEqual([90]);
  expect(document.activeElement === input).toBe(false);
});
