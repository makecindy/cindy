// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ dismiss: () => {}, mode: "light", retainDismissedPopup: false }));
vi.mock("react-native", () => ({
  View: ({ children, pointerEvents }: any) => (
    <div data-pointer-events={pointerEvents}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    onLongPress,
    accessibilityState,
    accessibilityLabel,
    accessibilityRole,
    disabled,
    testID,
  }: any) => (
    <button
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState?.expanded}
      aria-checked={accessibilityState?.checked}
      aria-disabled={accessibilityState?.disabled}
      role={accessibilityRole}
      disabled={disabled}
      data-testid={testID}
      onClick={onPress ?? onLongPress}
      onContextMenu={onLongPress}
    >
      {children}
    </button>
  ),
  StyleSheet: { absoluteFill: {}, create: (styles: unknown) => styles },
  Platform: { OS: 'android', select: (values: any) => values.android ?? values.default },
}));
vi.mock("@react-native-menu/menu", () => ({ MenuView: () => null }));
vi.mock("@/platform/chrome/AnchoredPullDownMenu", async () => await import("@/platform/chrome/AnchoredPullDownMenu.android"));
vi.mock("@/platform/chrome/useNativeMenuReminderImage", () => ({ useNativeMenuReminderImage: () => undefined }));
vi.mock("@expo/ui/jetpack-compose", () => {
  const Slot = ({ children }: any) => <>{children}</>;
  const DropdownMenu = Object.assign(
    ({ children, onDismissRequest, expanded }: any) => {
      const opened = React.useRef(false);
      if (expanded) opened.current = true;
      native.dismiss = onDismissRequest;
      return expanded || (opened.current && native.retainDismissedPopup)
        ? <section data-expanded={expanded}>{children}</section> : null;
    },
    { Trigger: Slot, Items: Slot },
  );
  const DropdownMenuItem = Object.assign(
    ({ children, enabled, onClick, elementColors }: any) => (
      <button
        disabled={enabled === false}
        onClick={onClick}
        data-color={elementColors?.textColor}
      >
        {children}
      </button>
    ),
    { Text: Slot, TrailingIcon: Slot, LeadingIcon: Slot },
  );
  return {
    Box: () => null,
    Column: Slot,
    DropdownMenu,
    DropdownMenuItem,
    HorizontalDivider: () => <hr />,
    Host: ({ children, colorScheme }: any) => (
      <div data-theme={colorScheme}>{children}</div>
    ),
    RNHostView: Slot,
    Text: Slot,
  };
});
vi.mock("@expo/ui/jetpack-compose/modifiers", () => ({
  fillMaxSize: () => ({}),
  padding: () => ({}),
  width: () => ({}),
  testID: () => ({}),
}));
vi.mock("@/components/AppText", () => ({
  Text: ({ children }: any) => <span>{children}</span>,
}));
vi.mock("@/theme", () => ({
  fontWeight: {},
  iconSize: {},
  iconStroke: {},
  lineHeight: {},
  spacing: {},
  typeScale: {},
  useThemedStyles: (make: any) => make({}),
  useTheme: () => ({
    mode: native.mode,
    colors: {
      textPrimary: "ink",
      textSecondary: "muted",
      destructive: "danger",
    },
  }),
}));
import { AnchoredPullDownMenu } from "@/platform/chrome/AnchoredPullDownMenu.android";
import { NativePullDownMenu } from "@/platform/chrome/NativePullDownMenu";
import { buildMobileMessageMenu } from "@/session/messageActionMenu";
import { hasActiveNativeModal } from "@/session/nativeModalPresentation";

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  native.retainDismissedPopup = false;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
});
const click = (label: string) =>
  act(() => {
    const button = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === label,
    );
    expect(button).toBeDefined();
    button!.click();
  });

it("keeps groups, check states, disabled choices and repeated selections in the native popup", () => {
  const choose = vi.fn();
  act(() =>
    root.render(
      <AnchoredPullDownMenu
        onAction={choose}
        actions={[
          {
            id: "group",
            title: "Order",
            displayInline: true,
            subactions: [
              { id: "time", title: "Time", state: "on", keepPresented: true },
            ],
          },
          { id: "locked", title: "Locked", disabled: true },
          { id: "delete", title: "Delete", destructive: true,
            icon: React.forwardRef(() => <i data-icon="delete" />) },
        ]}
      >
        <span>Open</span>
      </AnchoredPullDownMenu>,
    ),
  );
  click("Open");
  expect(container.textContent).toContain("Order");
  expect(container.querySelector('[data-icon="delete"]')).not.toBeNull();
  click("Time✓");
  click("Time✓");
  click("Locked");
  expect(choose.mock.calls).toEqual([["time"], ["time"]]);
  expect(container.querySelector('[data-color="danger"]')?.textContent).toBe(
    "Delete",
  );
  click("Delete");
  expect(container.querySelector("section")).toBeNull();
  expect(
    container
      .querySelector("[data-theme]")
      ?.parentElement?.getAttribute("data-pointer-events"),
  ).toBe("none");
  expect(choose).toHaveBeenLastCalledWith("delete");
});
it("exposes on/off/mixed on one named action and updates state without losing disabled or keepPresented", () => {
  const choose = vi.fn();
  const render = (state: "on" | "off" | "mixed", disabled = false) =>
    act(() =>
      root.render(
        <AnchoredPullDownMenu
          onAction={choose}
          actions={[
            {
              id: "choice",
              title: "Choice",
              subtitle: "Details",
              state,
              disabled,
              keepPresented: true,
            },
            { id: "close", title: "Close" },
          ]}
        >
          <span>Open</span>
        </AnchoredPullDownMenu>,
      ),
    );
  render("on");
  click("Open");
  const row = () =>
    container.querySelector<HTMLButtonElement>(
      '[data-testid="pullDownMenu.item.choice"]',
    )!;
  for (const [state, expected] of [
    ["on", "true"],
    ["off", "false"],
    ["mixed", "mixed"],
  ] as const) {
    render(state);
    expect(row().getAttribute("aria-checked")).toBe(expected);
    expect(row().getAttribute("aria-label")).toBe("Choice, Details");
    expect(row().getAttribute("role")).toBe("menuitem");
    expect(row().querySelector("button")).toBeNull();
    act(() => row().click());
    expect(container.querySelector("section")).not.toBeNull();
  }
  expect(choose.mock.calls).toEqual([["choice"], ["choice"], ["choice"]]);
  render("mixed", true);
  expect(row().disabled).toBe(true);
  expect(row().getAttribute("aria-disabled")).toBe("true");
  act(() => row().click());
  expect(choose).toHaveBeenCalledTimes(3);
  click("Close");
  expect(container.querySelector("section")).toBeNull();
});

it("creates the host on demand and reuses it across dismiss/reopen without blocking the trigger", () => {
  act(() =>
    root.render(
      <AnchoredPullDownMenu
        actions={[{ id: "one", title: "One" }]}
        onAction={vi.fn()}
      >
        <span>Open</span>
      </AnchoredPullDownMenu>,
    ),
  );
  expect(container.querySelector("[data-theme]")).toBeNull();
  click("Open");
  const host = container.querySelector("[data-theme]");
  act(() => native.dismiss());
  expect(container.querySelector("section")).toBeNull();
  expect(container.querySelector("[data-theme]")).toBe(host);
  expect(host?.parentElement?.getAttribute("data-pointer-events")).toBe("none");
  click("Open");
  expect(container.querySelector("[data-theme]")).toBe(host);
  expect(host?.parentElement?.getAttribute("data-pointer-events")).toBe("none");
  expect(container.textContent).toContain("One");
});
it("long-press mode opens on long press and forwards a tap to onPress", () => {
  const tap = vi.fn();
  act(() =>
    root.render(
      <AnchoredPullDownMenu longPress onPress={tap} actions={[{ id: "delete", title: "Delete", destructive: true }]} onAction={vi.fn()}>
        <span>Todo</span>
      </AnchoredPullDownMenu>,
    ),
  );
  click("Todo");
  expect(tap).toHaveBeenCalledOnce();
  expect(container.textContent).not.toContain("Delete");
  act(() => {
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Todo")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
  });
  expect(container.textContent).toContain("Delete");
  expect(tap).toHaveBeenCalledOnce();
});
it("navigates a submenu, returns through its back row, dismisses and resets the path on reopen", () => {
  act(() =>
    root.render(
      <AnchoredPullDownMenu
        onAction={vi.fn()}
        actions={[
          {
            id: "more",
            title: "More",
            subactions: [{ id: "nested", title: "Nested" }],
          },
        ]}
      >
        <span>Open</span>
      </AnchoredPullDownMenu>,
    ),
  );
  click("Open");
  click("More›");
  expect(container.textContent).toContain("Nested");
  click("‹ More");
  expect(container.textContent).not.toContain("Nested");
  click("More›");
  act(() => native.dismiss());
  click("Open");
  expect(container.textContent).not.toContain("Nested");
});
it.each(["light", "dark"])(
  "uses the %s app appearance for the popup",
  (mode) => {
    native.mode = mode;
    act(() =>
      root.render(
        <AnchoredPullDownMenu actions={[]} onAction={vi.fn()}>
          <span>Open</span>
        </AnchoredPullDownMenu>,
      ),
    );
    click("Open");
    expect(
      container.querySelector("[data-theme]")?.getAttribute("data-theme"),
    ).toBe(mode);
  },
);
it("keeps the content interactive when the caller controls opening", () => {
  const choose = vi.fn();
  const openChange = vi.fn();
  const contentPress = vi.fn();
  const render = (open: boolean) =>
    act(() =>
      root.render(
        <AnchoredPullDownMenu
          actions={[{ id: "reply", title: "Reply" }]}
          onAction={choose}
          onOpenChange={openChange}
          open={open}
        >
          <button onClick={contentPress}>Quote</button>
        </AnchoredPullDownMenu>,
      ),
    );
  render(false);
  const content = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === "Quote");
  expect(content?.closest('[data-pointer-events="none"]')).toBeNull();
  click("Quote");
  expect(contentPress).toHaveBeenCalledTimes(1);
  expect(container.querySelector("section")).toBeNull();
  render(true);
  click("Reply");
  expect(choose).toHaveBeenCalledWith("reply");
  expect(openChange).toHaveBeenLastCalledWith(false);
});

it("tracks a controlled native popup through keepPresented, dismiss and unmount", () => {
  const choose = vi.fn();
  const openChange = vi.fn();
  const render = (open: boolean) => act(() => root.render(
    <AnchoredPullDownMenu
      trackPresentation
      open={open}
      onOpenChange={openChange}
      onAction={choose}
      actions={[
        { id: "keep", title: "Keep open", keepPresented: true },
        { id: "close", title: "Close popup" },
      ]}
    >
      <span>Message</span>
    </AnchoredPullDownMenu>,
  ));
  render(false);
  expect(hasActiveNativeModal()).toBe(false);
  render(true);
  expect(container.querySelector("section")).not.toBeNull();
  expect(hasActiveNativeModal()).toBe(true);
  click("Keep open");
  expect(choose).toHaveBeenLastCalledWith("keep");
  expect(openChange).not.toHaveBeenCalled();
  expect(hasActiveNativeModal()).toBe(true);
  act(() => native.dismiss());
  expect(openChange).toHaveBeenLastCalledWith(false);
  expect(hasActiveNativeModal()).toBe(true);
  render(false);
  expect(container.querySelector("section")).toBeNull();
  expect(hasActiveNativeModal()).toBe(false);
  render(true);
  click("Close popup");
  expect(choose).toHaveBeenLastCalledWith("close");
  expect(openChange).toHaveBeenCalledTimes(2);
  act(() => root.render(null));
  expect(hasActiveNativeModal()).toBe(false);
});


function renderOrdinaryMessageMenu(onAction: (id: string) => void) {
  const items = buildMobileMessageMenu({
    canAddToChat: true,
    canCopyLink: true,
    canDelete: false,
    canRewind: false,
  });
  act(() => root.render(
    <NativePullDownMenu
      actions={items.map(item => ({ id: item.id, title: item.label }))}
      onAction={onAction}
    >
      <span>More actions for this message</span>
    </NativePullDownMenu>,
  ));
  const actionText = (id: string) => items.find(item => item.id === id)!.label;
  const button = (id: string) => Array.from(container.querySelectorAll("section button"))
    .find(node => node.textContent === actionText(id)) as HTMLButtonElement;
  click("More actions for this message");
  return { button, actionText };
}

it("dispatches only the first task-message action when two native click callbacks are queued", () => {
  const selected = vi.fn();
  const menu = renderOrdinaryMessageMenu(selected);
  const first = menu.button("copy-link");
  const second = menu.button("add-to-chat");
  act(() => {
    first.click();
    second.click();
  });
  expect(selected.mock.calls).toEqual([["copy-link"]]);
});

it("ignores another task-message action while the Android popup exits", () => {
  native.retainDismissedPopup = true;
  const selected = vi.fn();
  const menu = renderOrdinaryMessageMenu(selected);
  click(menu.actionText("copy-link"));
  expect(container.querySelector("section")?.getAttribute("data-expanded")).toBe("false");
  click(menu.actionText("add-to-chat"));
  expect(selected.mock.calls).toEqual([["copy-link"]]);
});

it("keeps a newly reopened task-message menu usable after dismissal", () => {
  const selected = vi.fn();
  const menu = renderOrdinaryMessageMenu(selected);
  act(() => native.dismiss());
  expect(container.querySelector("section")).toBeNull();
  click("More actions for this message");
  click(menu.actionText("add-to-chat"));
  expect(selected).toHaveBeenCalledExactlyOnceWith("add-to-chat");
});

it("ignores a retained task-message item callback after Back dismisses its menu", () => {
  native.retainDismissedPopup = true;
  const selected = vi.fn();
  const menu = renderOrdinaryMessageMenu(selected);
  act(() => native.dismiss());
  expect(container.querySelector("section")?.getAttribute("data-expanded")).toBe("false");
  click(menu.actionText("copy-link"));
  expect(selected).not.toHaveBeenCalled();
});

it("allows separate actions on two consecutive task-message menu presentations", () => {
  const selected = vi.fn();
  const menu = renderOrdinaryMessageMenu(selected);
  const host = container.querySelector("[data-theme]");
  click(menu.actionText("copy-link"));
  click("More actions for this message");
  expect(container.querySelector("[data-theme]")).toBe(host);
  click(menu.actionText("add-to-chat"));
  expect(selected.mock.calls).toEqual([["copy-link"], ["add-to-chat"]]);
});

it("lets a caller reopen a controlled menu and choose its submenu after an earlier close", () => {
  const chosen = vi.fn();
  const openChange = vi.fn();
  const render = (open: boolean) => act(() => root.render(
    <AnchoredPullDownMenu
      actions={[
        { id: "keep", title: "Keep open", keepPresented: true },
        { id: "section", title: "Section", subactions: [{ id: "leaf", title: "Leaf" }] },
        { id: "close", title: "Close" },
      ]}
      open={open}
      onAction={chosen}
      onOpenChange={openChange}
    >
      <span>Context</span>
    </AnchoredPullDownMenu>,
  ));
  render(true);
  click("Keep open");
  click("Keep open");
  expect(openChange).not.toHaveBeenCalled();
  click("Close");
  expect(openChange).toHaveBeenCalledExactlyOnceWith(false);
  render(false);
  render(true);
  click("Section›");
  click("‹ Section");
  click("Section›");
  click("Leaf");
  expect(chosen.mock.calls).toEqual([["keep"], ["keep"], ["close"], ["leaf"]]);
  expect(openChange.mock.calls).toEqual([[false], [false]]);
});
