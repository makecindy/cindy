// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REMOTE_DESKTOP_IDLE_MINUTES } from "@cindy/device-link";
import { RemoteDesktopSecuritySettings } from "../RemoteDesktopSecuritySettings";

const env = vi.hoisted(() => ({
  os: "ios",
  pullDown: false,
  showActionMenu: vi.fn(),
}));

vi.mock("react-native", async () => {
  const { createElement: el } = await import("react");
  return {
    ActivityIndicator: () => null,
    Platform: {
      get OS() {
        return env.os;
      },
    },
    Pressable: ({ children, onPress, disabled, testID }: any) =>
      el(
        "button",
        {
          type: "button",
          "data-testid": testID,
          disabled,
          onClick: disabled ? undefined : onPress,
        },
        children,
      ),
    StyleSheet: { hairlineWidth: 1 },
    View: ({ children, testID }: any) => el("div", { "data-testid": testID }, children),
  };
});
vi.mock("lucide-react-native", () => ({
  LockKeyhole: () => null,
  ScanFace: () => null,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.count !== undefined ? `${key}:${String(params.count)}` : key,
  }),
}));
vi.mock("@/components/AppText", async () => {
  const { createElement: el } = await import("react");
  return {
    Text: ({ children }: { children?: ReactNode }) => el("span", null, children),
  };
});
vi.mock("@/platform/chrome/NativePullDownMenu", () => ({
  NativePullDownMenu: ({ children }: { children?: ReactNode }) => children ?? null,
  usesNativePullDownMenu: () => env.pullDown,
}));
vi.mock("@/platform/chrome/NativeSwitch", () => ({
  NativeSwitch: () => null,
}));
vi.mock("@/platform/chrome/showActionMenu", () => ({
  showActionMenu: env.showActionMenu,
}));
vi.mock("../../../modules/cindy-remote-credentials/src", () => ({
  remoteCredentials: null,
}));
vi.mock("@/theme", () => ({
  iconSize: { lg: 20 },
  iconStroke: { regular: 2 },
  lineHeight: { body: 22, caption: 18 },
  radius: { container: 12 },
  spacing: { xs: 4, sm: 8, md: 12 },
  typeScale: { body: 16, footnote: 13 },
  useTheme: () => ({
    mode: "dark" as const,
    colors: {
      textPrimary: "#111",
      textSecondary: "#666",
      errorText: "#c00",
      surfaceTranslucent: "#fff",
      sheetActionSurface: "#fff",
      sheetActionBorder: "#ddd",
      inputCaret: "#06c",
    },
  }),
}));

describe("RemoteDesktopSecuritySettings idle lock fallback menu", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    env.showActionMenu.mockReset();
    env.os = "ios";
    env.pullDown = false;
    host = document.createElement("div");
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
  });

  function renderSettings(onIdleTimeout = vi.fn()) {
    return act(async () =>
      root.render(
        createElement(RemoteDesktopSecuritySettings, {
          autoUnlock: false,
          biometricVerification: false,
          busy: false,
          available: true,
          onAutoUnlock: vi.fn(),
          onBiometricVerification: vi.fn(),
          idleTimeoutMinutes: 5,
          idleTimeoutAvailable: true,
          hostIdle: false,
          onIdleTimeout,
        }),
      ),
    );
  }

  it("opens showActionMenu on iOS when native pull-down menu is unavailable and applies selected timeout", async () => {
    const onIdleTimeout = vi.fn();
    env.showActionMenu.mockResolvedValueOnce({ kind: "action", key: "0" });
    await renderSettings(onIdleTimeout);

    const button = host.querySelector<HTMLButtonElement>('[data-testid="remoteDesktop.idleLock"]')!;
    await act(async () => {
      button.click();
    });

    expect(env.showActionMenu).toHaveBeenCalledTimes(1);
    expect(env.showActionMenu).toHaveBeenCalledWith({
      cancelLabel: "devices.common.cancel",
      items: REMOTE_DESKTOP_IDLE_MINUTES.map((minutes) => ({
        key: String(minutes),
        label: minutes === 0 ? "remoteDesktop.idleNever" : `remoteDesktop.idleMinutes:${minutes}`,
      })),
      userInterfaceStyle: "dark",
    });
    expect(onIdleTimeout).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("ignores cancel and rejected menu results", async () => {
    const onIdleTimeout = vi.fn();
    env.showActionMenu
      .mockResolvedValueOnce({ kind: "cancel" })
      .mockRejectedValueOnce(new Error("presenter missing"));
    await renderSettings(onIdleTimeout);

    const button = host.querySelector<HTMLButtonElement>('[data-testid="remoteDesktop.idleLock"]')!;
    await act(async () => {
      button.click();
    });
    await act(async () => {
      button.click();
    });

    expect(env.showActionMenu).toHaveBeenCalledTimes(2);
    expect(onIdleTimeout).not.toHaveBeenCalled();
  });

  it("does not invoke showActionMenu when native pull-down menu is active or on Android", async () => {
    const onIdleTimeout = vi.fn();
    env.pullDown = true;
    await renderSettings(onIdleTimeout);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remoteDesktop.idleLock"]')!.click();
    });
    expect(env.showActionMenu).not.toHaveBeenCalled();

    env.pullDown = false;
    env.os = "android";
    await renderSettings(onIdleTimeout);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="remoteDesktop.idleLock"]')!.click();
    });
    expect(env.showActionMenu).not.toHaveBeenCalled();
  });
});
