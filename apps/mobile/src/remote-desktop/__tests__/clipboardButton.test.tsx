// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteDesktopClipboardButton } from "../RemoteDesktopClipboardButton";

const mocks = vi.hoisted(() => ({
  alert: vi.fn(),
  menuActions: [] as Array<{ id: string; title: string }>,
  onMenuAction: null as null | ((action: string) => void),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => createElement("span", { "data-testid": "spinner" }),
  Alert: { alert: mocks.alert },
  Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
    visible ? createElement("div", { "data-testid": "modal" }, children) : null,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    disabled,
  }: {
    children: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    disabled?: boolean;
  }) =>
    createElement(
      "button",
      {
        type: "button",
        "aria-label": accessibilityLabel,
        disabled,
        onClick: onPress,
      },
      children,
    ),
  StyleSheet: {
    create: <T,>(styles: T) => styles,
    hairlineWidth: 1,
  },
  View: ({
    children,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    accessibilityLabel?: string;
  }) => createElement("div", { "aria-label": accessibilityLabel }, children),
}));

vi.mock("lucide-react-native", () => ({
  ClipboardList: () => createElement("span", { "data-icon": "list" }),
  ClipboardPaste: () => createElement("span", { "data-icon": "paste" }),
  Check: () => createElement("span", { "data-icon": "check" }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/platform/chrome/NativePullDownMenu", () => ({
  usesNativePullDownMenu: () => true,
  NativePullDownMenu: ({
    actions,
    onAction,
    children,
  }: {
    actions: Array<{ id: string; title: string }>;
    onAction: (action: string) => void;
    children: ReactNode;
  }) => {
    mocks.menuActions = actions;
    mocks.onMenuAction = onAction;
    return createElement("div", { "data-testid": "pull-down-menu" }, children);
  },
}));

vi.mock("@/components/AppText", () => ({
  Text: ({ children }: { children?: ReactNode }) =>
    createElement("span", null, children),
}));

vi.mock("@/components/MobilePrimitives", () => ({
  MainWindowActionButton: ({
    action,
  }: {
    action: { label: string; onPress: () => void };
  }) =>
    createElement(
      "button",
      { type: "button", onClick: action.onPress },
      action.label,
    ),
}));

vi.mock("@/components/mobileInteractionStyles", () => ({
  mobileInteractionStyles: { pressed: {} },
}));

vi.mock("@/theme", () => ({
  useTheme: () => ({
    colors: {
      textPrimary: "#000",
      overlay: "#000",
      surfaceElevated: "#fff",
      border: "#ccc",
    },
  }),
  radius: { container: 12, pill: 99 },
  iconSize: { action: 20 },
  iconStroke: { regular: 1.75 },
  lineHeight: { body: 20 },
  spacing: { md: 12, lg: 16 },
  typeScale: { body: 15 },
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.alert.mockReset();
  mocks.menuActions = [];
  mocks.onMenuAction = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it("renders a one-tap paste button without a dropdown menu when autoSync is enabled", async () => {
  const transfer = vi.fn(async () => {});
  await act(async () => {
    root.render(
      createElement(RemoteDesktopClipboardButton, {
        enabled: true,
        supported: true,
        autoSync: true,
        transfer,
      }),
    );
  });
  expect(container.querySelector('[data-testid="pull-down-menu"]')).toBeNull();
  const button = container.querySelector<HTMLButtonElement>(
    'button[aria-label="remoteDesktop.pasteFromPhone"]',
  );
  expect(button).not.toBeNull();
  expect(button?.querySelector('[data-icon="paste"]')).not.toBeNull();
  await act(async () => {
    button?.click();
  });
  expect(transfer).toHaveBeenCalledWith("paste");
});

it("keeps the copy and paste menu for legacy hosts without autoSync", async () => {
  const transfer = vi.fn(async () => {});
  await act(async () => {
    root.render(
      createElement(RemoteDesktopClipboardButton, {
        enabled: true,
        supported: true,
        autoSync: false,
        transfer,
      }),
    );
  });
  expect(
    container.querySelector('[data-testid="pull-down-menu"]'),
  ).not.toBeNull();
  expect(mocks.menuActions.map((item) => item.id)).toEqual(["copy", "paste"]);
  await act(async () => {
    mocks.onMenuAction?.("copy");
  });
  expect(transfer).toHaveBeenCalledWith("copy");
});

it("shows clipboard permission guidance when reading the local clipboard is denied", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const transfer = vi.fn(async () => {
    throw new Error("PASTE_DENIED");
  });
  try {
    await act(async () => {
      root.render(
        createElement(RemoteDesktopClipboardButton, {
          enabled: true,
          supported: true,
          autoSync: true,
          transfer,
        }),
      );
    });
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="remoteDesktop.pasteFromPhone"]',
    );
    await act(async () => {
      button?.click();
    });
    expect(mocks.alert).toHaveBeenCalledWith(
      "remoteDesktop.clipboard",
      "remoteDesktop.clipboardSyncPermission",
    );
  } finally {
    warn.mockRestore();
  }
});
