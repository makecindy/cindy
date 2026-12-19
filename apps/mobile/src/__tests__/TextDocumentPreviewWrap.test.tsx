// @vitest-environment jsdom
import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TextDocumentPreview } from "@/session/TextDocumentPreview";

const viewport = vi.hoisted(() => ({ os: "android", rows: 6, sample: vi.fn() }));

vi.mock("react-native", () => ({
  Platform: { get OS() { return viewport.os; } },
  Dimensions: { get: () => ({ width: 360, height: 780 }) },
  ScrollView: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  View: "div",
}));
vi.mock("lucide-react-native", () => Object.fromEntries(
  ["Copy", "Search", "WrapText", "ListOrdered", "ChevronLeft", "ChevronRight", "X"].map(key => [key, () => null]),
));
vi.mock("@/session/messageActions", () => ({ writeClipboardText: vi.fn() }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/theme", () => ({
  useTheme: () => ({ colors: {} }), monoFont: "", spacing: {}, textStyles: {},
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: ({ value, onChangeText }: { value: string; onChangeText(value: string): void }) =>
    <input value={value} onChange={event => onChangeText(event.target.value)} />,
}));
vi.mock("@/session/PreviewChrome", () => ({
  PreviewToolbar: "nav",
  PreviewIconButton: ({ label, onPress }: { label: string; onPress(): void }) =>
    <button onClick={onPress}>{label}</button>,
}));

type Target = number | { index: number; viewPosition?: number };
type Reader = { data: string[]; onLoad(): void; initialScrollIndex?: Target };

vi.mock("@legendapp/list/react-native", async () => {
  const { forwardRef, useImperativeHandle, useLayoutEffect, useState } = await import("react");
  return {
    LegendList: forwardRef(({ data, onLoad, initialScrollIndex }: Reader, ref) => {
      const [rows] = useState(viewport.rows);
      const first = (target: Target) => typeof target === "number" ? target
        : Math.max(0, target.index - Math.floor(rows * (target.viewPosition ?? 0)));
      const [start, setStart] = useState(() => first(initialScrollIndex ?? 0));
      useImperativeHandle(ref, () => ({
        getState: () => {
          viewport.sample();
          return { data, start, end: start + rows - 1 };
        },
        scrollToIndex: (target: Target) => setStart(first(target)),
      }));
      useLayoutEffect(() => { onLoad(); }, []);
      return (
        <div data-testid="reader" onScroll={event => setStart(event.currentTarget.scrollTop)}>
          {data.slice(start, start + rows).map(line => <p key={line}>{line}</p>)}
        </div>
      );
    }),
  };
});

const text = Array.from({ length: 1_000 }, (_, i) => i === 10 || i === 950 ? "hit " + i : "line " + i).join("\n");
const press = (key: string) => fireEvent.click(screen.getByRole("button", { name: "message.attachmentPreview." + key }));
const scroll = (row: number) => fireEvent.scroll(screen.getByTestId("reader"), { target: { scrollTop: row } });

afterEach(() => {
  cleanup();
  viewport.os = "android";
  viewport.rows = 6;
  viewport.sample.mockClear();
});

it("follows the current Android reading line across both wrap remounts instead of replaying the file link", () => {
  render(<TextDocumentPreview text={text} initialLine={31} />);
  expect(screen.getByText("line 30")).toBeTruthy();
  scroll(672);
  const wrapped = screen.getByTestId("reader");
  press("wrap");
  expect(screen.getByTestId("reader")).not.toBe(wrapped);
  expect(screen.getByText("line 672")).toBeTruthy();
  scroll(892);
  press("wrap");
  expect(screen.getByText("line 892")).toBeTruthy();
  scroll(531);
  press("lineNumbers");
  expect(screen.getByText("line 531")).toBeTruthy();
});

it("keeps a visible Android search hit when wrapping fits fewer rows, but respects later manual scroll", () => {
  render(<TextDocumentPreview text={text} />);
  press("wrap");
  press("find");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "hit" } });
  press("next");
  expect(screen.getByText("hit 950")).toBeTruthy();
  viewport.rows = 1;
  press("wrap");
  expect(screen.getByText("2/2")).toBeTruthy();
  expect(screen.getByText("hit 950")).toBeTruthy();
  scroll(754);
  press("wrap");
  expect(screen.getByText("line 754")).toBeTruthy();
  press("previous");
  expect(screen.getByText("hit 10")).toBeTruthy();
});

it("does not carry the previous Android document's location into a new link", () => {
  const view = render(<TextDocumentPreview text={text} />);
  scroll(784);
  press("wrap");
  const fresh = Array.from({ length: 100 }, (_, i) => "new " + i).join("\n");
  view.rerender(<TextDocumentPreview text={fresh} initialLine={92} />);
  press("wrap");
  expect(screen.getByText("new 91")).toBeTruthy();
});

it("keeps the last confirmed Android position when toggled again before the remount measures", () => {
  render(<TextDocumentPreview text={text} />);
  scroll(661);
  press("wrap");
  scroll(-1);
  press("wrap");
  expect(screen.getByText("line 661")).toBeTruthy();
});

it("does not seed a remount with an out-of-range Android list measurement", () => {
  render(<TextDocumentPreview text={text} />);
  scroll(-1);
  press("wrap");
  expect(screen.getByText("line 0")).toBeTruthy();
  scroll(1000);
  press("wrap");
  expect(screen.getByText("line 0")).toBeTruthy();
});

it("leaves the iOS reader's wrap behavior unchanged", () => {
  viewport.os = "ios";
  render(<TextDocumentPreview text={text} />);
  scroll(325);
  press("wrap");
  expect(viewport.sample).not.toHaveBeenCalled();
});
