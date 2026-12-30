// @vitest-environment jsdom
import { act, createElement, useLayoutEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { GhostCardFormField } from "@cindy/maker-shared/ghost-card-form";
import { PluginCardRecipients } from "../plugins/PluginCardRecipients";

const h = vi.hoisted(() => ({ width: 400 }));
type Layout = { nativeEvent: { layout: { width: number } } };
type BoxProps = {
  children?: ReactNode;
  style?: unknown;
  onLayout?: (event: Layout) => void;
  onPress?: () => void;
  accessibilityLabel?: string;
  accessibilityElementsHidden?: boolean;
};
const flat = (style: unknown): Record<string, unknown> => Object.assign({}, ...[style].flat(Infinity).filter(Boolean));

vi.mock("react-native", () => ({
  View: ({ children, onLayout, style, accessibilityElementsHidden }: BoxProps) => {
    useLayoutEffect(() => onLayout?.({ nativeEvent: { layout: { width: h.width } } }), []);
    return createElement("div", { "data-measure": accessibilityElementsHidden, "data-wrap": flat(style).flexWrap }, children);
  },
  Pressable: ({ children, onPress, accessibilityLabel }: BoxProps) =>
    createElement("button", { onClick: onPress, "aria-label": accessibilityLabel }, children),
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children, onLayout, style }: BoxProps) => {
    const cap = flat(style).maxWidth as number | undefined;
    useLayoutEffect(() => {
      const width = String(children).length * 6;
      onLayout?.({ nativeEvent: { layout: { width: cap ? Math.min(cap, width) : width } } });
    }, []);
    return createElement("span", { "data-cap": cap }, children);
  },
  TextInput: ({ value, onChangeText, accessibilityLabel }: { value: string; onChangeText(value: string): void; accessibilityLabel: string }) =>
    createElement("textarea", { value, "aria-label": accessibilityLabel, onInput: (e: React.FormEvent<HTMLTextAreaElement>) => onChangeText(e.currentTarget.value), onChange: () => {} }),
}));
vi.mock("@/theme", async () => ({
  ...(await import("../theme/tokens")),
  useThemedStyles: (make: (colors: Record<string, string>) => unknown) => make(new Proxy({}, { get: () => "#000000" })),
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  unmount = undefined;
  h.width = 400;
});
const field = (name: string, label: string, value: string, collapsed?: boolean): GhostCardFormField =>
  ({ name, label, value, kind: "recipients", ...(collapsed ? { collapsed } : {}) });

async function show(initial: GhostCardFormField[]) {
  function Host() {
    const [fields, setFields] = useState(initial);
    return createElement(PluginCardRecipients, {
      fields,
      disabled: false,
      onChange: (name, value) => setFields((old) => old.map((f) => (f.name === name ? { ...f, value } : f))),
    });
  }
  const container = document.createElement("div"), root = createRoot(container);
  unmount = () => act(() => root.unmount());
  await act(async () => root.render(createElement(Host)));
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`);
  const press = (text: string) =>
    act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === text)!.click());
  const visible = () => {
    const copy = container.cloneNode(true) as HTMLElement;
    copy.querySelectorAll("[data-measure]").forEach((node) => node.remove());
    return copy.textContent;
  };
  return { container, button, press, visible };
}

it("shows a filled Bcc and the delivery address before sending", async () => {
  h.width = 900;
  const { button, visible } = await show([
    field("to", "To", '"team@company.example" <other@example.test>, Anna <anna@example.test>'),
    field("cc", "Cc", "Team <team@company.example> <other@example.test>"),
    field("bcc", "Bcc", "Private <private@example.test>"),
  ]);
  expect(button('To: "team@company.example" <other@example.test>')?.textContent).toBe("other@example.test");
  expect(button("To: Anna <anna@example.test>")?.textContent).toBe("Anna");
  const original = button("Cc: Team <team@company.example> <other@example.test>");
  expect(original?.textContent).toBe("Team <team@company.example> <other@example.test>");
  expect(original?.querySelector("[data-cap]")).toBeNull();
  expect(button("Bcc: Private <private@example.test>")?.textContent).toBe("Private");
  expect(visible()).toContain("Bcc");
});

it("keeps showing Bcc after it is filled in and collapsed, and drops it once cleared", async () => {
  const { container, button, press, visible } = await show([
    field("to", "To", "to@example.test"),
    field("cc", "Cc", ""),
    field("bcc", "Bcc", "", true),
  ]);
  const edit = async (value: string) => {
    await press("plugins.expandFields");
    const input = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Bcc"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("plugins.collapseFields");
  };
  expect(visible()).not.toContain("Bcc");
  await edit("p@example.test");
  expect(button("Bcc: p@example.test")?.textContent).toBe("p@example.test");
  await edit("");
  expect(visible()).not.toContain("Bcc");
});

it("still shows how many people are in Bcc when the card is too narrow for one line", async () => {
  h.width = 150;
  const { button, container } = await show([
    field("to", "To", "Anna <anna@example.test>, Ben <ben@example.test>"),
    field("cc", "Cc", "Emma <emma@example.test>"),
    field("bcc", "Bcc", "Private <private@example.test>, Mia <mia@example.test>"),
  ]);
  expect(button("Bcc: plugins.expandFields (2)")?.textContent).toBe("+2");
  expect(container.querySelector('[data-wrap="wrap"]')).toBeTruthy();
});
