// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { Alert } from "react-native";
import * as WebBrowser from "expo-web-browser";
import type { PluginOauthAction, PluginOauthCallback } from "@cindy/device-link";
import {
  BACKGROUND_SHORT_KEEPALIVE_MS,
  BACKGROUND_STOP_GRACE_MS,
  createBackgroundConnection,
} from "../device-link/backgroundConnection";
import { createBackgroundWorkAdapter } from "../notifications/backgroundWorkAdapter";
import { PluginOriginalSettings } from "../plugins/PluginOriginalSettings";
import { receiveMobilePluginOauthLoopback } from "../plugins/pluginOauthLoopbackNative";

const state = vi.hoisted(() => ({
  card: {} as any,
  notice: undefined as any,
  owner: true,
  authorize: vi.fn(),
  platform: { OS: "android" as "android" | "ios" },
  appState: { currentState: "active" },
  listeners: new Set<(next: string) => void>(),
  epoch: 1,
  accountGeneration: 1,
  hold: vi.fn<() => () => void>(() => vi.fn()),
  work: vi.fn<(ms: number) => Promise<{ budgetMs: number; end(): void }>>(
    async (budgetMs) => ({ budgetMs, end: vi.fn() }),
  ),
}));
vi.mock("@/notifications/backgroundWork", () => ({
  beginBackgroundWork: (ms: number) => state.work(ms),
}));
vi.mock("react-native", async () => {
  const React = await import("react");
  return {
    View: (p: any) => React.createElement("div", { style: p.style, "data-testid": p.testID, "aria-hidden": p.accessibilityElementsHidden }, p.children),
    ActivityIndicator: (p: any) => React.createElement("div", { "data-testid": p.testID, role: "progressbar" }),
    Alert: { alert: vi.fn() },
    Platform: state.platform,
    AppState: Object.assign(state.appState, {
      addEventListener: (_event: string, listener: (next: string) => void) => {
        state.listeners.add(listener);
        return {
          remove() {
            state.listeners.delete(listener);
          },
        };
      },
    }),
  };
});
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("@/theme", () => ({ spacing: { md: 12 }, useTheme: () => ({ colors: {} }) }));
vi.mock("@/auth/AuthContext", () => ({ useAuth: () => ({ deviceId: "phone", accountGeneration: state.accountGeneration }) }));
vi.mock("@/auth/authOwnerGeneration", () => ({ getMobileAuthOwner: () => "owner", isMobileAuthOwnerCurrent: () => state.owner }));
vi.mock("@/device-link/DeviceLinkContext", () => ({
  useDeviceLink: () => ({
    connectionEpoch: state.epoch,
    invoke: vi.fn(),
    holdBackgroundConnection: state.hold,
  }),
}));
vi.mock("expo-web-browser", () => ({ openBrowserAsync: vi.fn() }));
vi.mock("../plugins/PluginDirectoryPicker", () => ({ PluginDirectoryPicker: () => null }));
vi.mock("../plugins/PluginSettingsCard", () => ({ PluginSettingsCard: (p: any) => { state.card = p; return null; } }));
vi.mock("../plugins/PluginNotice", () => ({ PluginNotice: (p: any) => { state.notice = p; return p.title; } }));
vi.mock("../plugins/pluginOauthSession", () => ({ openMobilePluginOauthSession: async () => ({ request: vi.fn(), dispose: vi.fn() }) }));
vi.mock("../plugins/pluginAuthorizationController", () => ({ runMobilePluginAuthorization: (...args: any[]) => state.authorize(...args) }));
vi.mock("../plugins/pluginOauthLoopbackNative", () => ({ receiveMobilePluginOauthLoopback: vi.fn() }));
vi.mock("../plugins/pluginOauthPlatformCrypto", () => ({ pluginOauthPlatformCrypto: {} }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  vi.useRealTimers();
  act(() => root?.unmount());
  state.notice = undefined;
  state.owner = true;
  state.epoch = 1;
  state.accountGeneration = 1;
  state.platform.OS = "android";
  state.appState.currentState = "active";
  state.listeners.clear();
  state.hold.mockReset().mockImplementation(() => vi.fn());
  state.work.mockReset().mockImplementation(async (budgetMs) => ({ budgetMs, end: vi.fn() }));
  vi.mocked(receiveMobilePluginOauthLoopback).mockReset();
  vi.mocked(WebBrowser.openBrowserAsync).mockReset();
  vi.clearAllMocks();
});
const identity = { deviceId: "mac", instanceId: "plugin", expectedInstalledApproval: "approval" } as any;
function mount() {
  const element = document.createElement("div");
  root = createRoot(element);
  const onNotice = vi.fn();
  const draw = (active: boolean, target = identity) =>
    root.render(createElement(PluginOriginalSettings, { identity: target, active, onNotice }));
  const render = (active: boolean, target = identity) => act(() => draw(active, target));
  render(true);
  return { onNotice, render, draw, element };
}
it("shows a specific bridge-only authorization failure once, then accepts a new error", async () => {
  const { onNotice } = mount();
  const error = new Error("PLUGIN_AUTHORIZATION_COMPUTER_CALLBACK");
  state.authorize.mockRejectedValueOnce(error);
  await act(async () => { await expect(state.card.onAuthorize({})).rejects.toBe(error); });
  expect(state.notice).toBeUndefined();
  act(() => state.card.onError(new Error(error.message), "operation"));
  expect(state.notice.detail).toBe("plugins.computerAuthorizationHint");
  expect(state.notice.title).toBe("plugins.notice.title.authorization");
  act(() => state.card.onError(new Error(error.message), "operation"));
  expect(state.notice.title).toBe("plugins.notice.title.writeFailed");
  expect(onNotice).not.toHaveBeenCalled();
});
it("keeps read and unknown results local and rejects stale inactive or replacement-target callbacks", () => {
  const { render, onNotice } = mount();
  act(() => state.card.onError(new Error("read"), "read"));
  expect(state.notice.title).toBe("plugins.notice.title.readFailed");
  act(() => state.card.onError(new Error("unknown"), "unknown"));
  expect(state.notice.title).toBe("plugins.notice.title.resultUnknown");
  const stale = state.card;
  render(false);
  act(() => { stale.onNotice("late"); stale.onError(new Error("late"), "operation"); });
  expect(state.notice.title).toBe("plugins.notice.title.resultUnknown");
  render(true, { ...identity, instanceId: "other" });
  act(() => stale.onNotice("wrong target"));
  expect(onNotice).not.toHaveBeenCalled();
});


it("lets the original form handle replied command failures without a duplicate native error", () => {
  mount();
  for (const context of ["read", "operation", "unknown"]) act(() => state.card.onError(new Error("PLUGIN_SETTINGS_UNAVAILABLE"), context, true));
  expect(state.notice).toBeUndefined();
  act(() => state.card.onError(new Error("PLUGIN_SETTINGS_DOWNLOAD_BLOCKED"), "operation"));
  expect(state.notice.title).toBe("plugins.notice.title.writeFailed");
  expect(state.notice.compact).toBe(true);
});


it.each(["OAUTH_BRIDGE_UNAVAILABLE", "PLUGIN_SETTINGS_AUTHORIZATION_CANCELLED", "PLUGIN_OAUTH_UPDATE_REQUIRED"])("delegates replied authorization failure %s to the page except required native upgrade", async (code) => {
  mount();
  state.authorize.mockRejectedValueOnce(new Error(code));
  await act(async () => { await expect(state.card.onAuthorize({})).rejects.toThrow(code); });
  expect(state.notice).toBeUndefined();
  act(() => state.card.onError(new Error(code), "operation", true));
  if (code === "PLUGIN_OAUTH_UPDATE_REQUIRED") expect(state.notice.detail).toBe("plugins.oauthUpdateRequired");
  else expect(state.notice).toBeUndefined();
});

it("does not retain a native error for a cancelled authorization even without a page reply", async () => {
  mount();
  const code = "PLUGIN_SETTINGS_AUTHORIZATION_CANCELLED";
  state.authorize.mockRejectedValueOnce(new Error(code));
  await act(async () => { await expect(state.card.onAuthorize({})).rejects.toThrow(code); });
  act(() => state.card.onError(new Error(code), "operation", false));
  expect(state.notice).toBeUndefined();
});

it.each(["accept", "cancel", "stale"])("opens external links on this phone only after current-page confirmation (%s)", async (decision) => {
  const { render } = mount();
  const check = vi.fn();
  let work!: Promise<void>;
  await act(async () => { work = state.card.onOpenLink("https://example.com/console#keys", check); });
  expect(WebBrowser.openBrowserAsync).not.toHaveBeenCalled();
  const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!;
  if (decision === "stale") render(false);
  await act(async () => {
    buttons[decision === "cancel" ? 0 : 1].onPress!();
    if (decision === "stale") await expect(work).rejects.toThrow("CLOSED");
    else await work;
  });
  if (decision === "accept") expect(WebBrowser.openBrowserAsync).toHaveBeenCalledExactlyOnceWith("https://example.com/console#keys", { showTitle: true });
  else expect(WebBrowser.openBrowserAsync).not.toHaveBeenCalled();
});
it.each(["javascript:alert(1)", "file:///tmp/x", "https://user:password@example.com", "https://example.com/\npath"])("refuses unsupported external navigation %s", async (url) => {
  mount();
  await expect(state.card.onOpenLink(url, () => {})).rejects.toThrow();
  expect(Alert.alert).not.toHaveBeenCalled();
  expect(WebBrowser.openBrowserAsync).not.toHaveBeenCalled();
});
it("explains target-local links without opening a phone-local service", async () => {
  const { onNotice } = mount();
  await state.card.onOpenLink("http://127.0.0.1:3923/console", () => {});
  expect(onNotice).toHaveBeenCalledWith("plugins.settingsComputerLink");
  expect(WebBrowser.openBrowserAsync).not.toHaveBeenCalled();
});
it("identifies the computer that needs the settings authorization update even after a page reply", () => {
  mount();
  act(() => state.card.onError(new Error("PLUGIN_SETTINGS_HOST_UPDATE_REQUIRED"), "operation", true));
  expect(state.notice.detail).toBe("plugins.settingsHostUpdateRequired");
});

it("shows progress in the configuration area until the page is ready, and on reload", () => {
  const { element } = mount();
  expect(element.querySelector('[role="progressbar"]')).not.toBeNull();
  expect(element.querySelector('[aria-hidden="true"]')?.getAttribute("style")).toContain("opacity: 0");
  act(() => state.card.onLoading(false));
  expect(element.querySelector('[role="progressbar"]')).toBeNull();
  expect(element.querySelector('[aria-hidden="true"]')).toBeNull();
  act(() => state.card.onLoading(true));
  expect(element.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
});

const oauthAction: PluginOauthAction = {
  requestId: "req-1",
  actionId: "connect",
  expectedRevision: 1,
};

const emitAppState = (next: string) => {
  state.appState.currentState = next;
  for (const listener of [...state.listeners]) listener(next);
};

it.each([
  { os: "android" as const, mode: "loopback" as const, away: 19_000, front: 0 },
  { os: "android" as const, mode: "browser" as const, away: 19_000, front: 0 },
  { os: "android" as const, mode: "loopback" as const, away: 10_000, front: 0 },
  { os: "ios" as const, mode: "loopback" as const, away: 15_000, front: 30_000 },
  { os: "ios" as const, mode: "browser" as const, away: 15_000, front: 30_000 },
  { os: "ios" as const, mode: "loopback" as const, away: 10_000, front: 0 },
])(
  "keeps the connection alive across background authorization ($os, $mode, away $away ms) and releases it when finished",
  async ({ os, mode, away, front }) => {
    vi.useFakeTimers();
    state.platform.OS = os;
    const { draw } = mount();
    let held = false;
    let holds = 0;
    let stopped = false;
    const stops: number[] = [];
    const bg = createBackgroundConnection({
      isBackground: () => state.appState.currentState === "background",
      releaseTopics: () => [],
      isHeld: () => held,
      graceMs: BACKGROUND_STOP_GRACE_MS,
      releaseWaitMs: 1_000,
      suspendMs: 18_000,
      shortKeepAliveMs: BACKGROUND_SHORT_KEEPALIVE_MS,
      canKeepAlive: () => os === "ios",
      beginKeepAliveLease: async (budgetMs) => ({ granted: true, budgetMs, end() {} }),
      stop: () => {
        stops.push(Date.now());
        stopped = true;
      },
      connect: () => {
        if (stopped) {
          stopped = false;
          state.epoch += 1;
          draw(true);
        }
      },
    });
    const native = {
      begin: vi.fn(async () => ({ id: 1, remainingMs: os === "android" ? 20_000 : -1 })),
      end: vi.fn(async () => {}),
    };
    const adapter = createBackgroundWorkAdapter({ platform: os, native });
    state.work.mockImplementation(adapter.beginBackgroundWork);
    state.hold.mockImplementation(() => {
      holds += 1;
      held = true;
      bg.held();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--holds === 0) {
          held = false;
          bg.unheld();
        }
      };
    });
    const loopbackResult = Promise.withResolvers<PluginOauthCallback>();
    const browserDone = Promise.withResolvers<void>();
    if (mode === "loopback") {
      vi.mocked(receiveMobilePluginOauthLoopback).mockImplementationOnce(() => loopbackResult.promise);
    } else {
      vi.mocked(WebBrowser.openBrowserAsync).mockResolvedValueOnce({
        type: "opened" as WebBrowser.WebBrowserResultType,
      });
    }
    let delivered = false;
    state.authorize.mockImplementationOnce(async (deps) => {
      const expiresAt = Date.now() + 300_000;
      if (mode === "loopback") {
        const result = await deps.receiveLoopback(
          {
            url: "https://accounts.example.com/authorize",
            callbackUrl: "http://127.0.0.1:57123/callback",
            state: "b".repeat(43),
          },
          expiresAt,
          new AbortController().signal,
        );
        deps.assertCurrent();
        expect(result).toEqual({ state: "b".repeat(43), code: "synthetic-code" });
      } else {
        await deps.showAuthorization("https://accounts.example.com/device", "ABCD-1234", expiresAt);
        await browserDone.promise;
        deps.assertCurrent();
      }
      delivered = true;
    });

    try {
      let authPromise!: Promise<void>;
      await act(async () => {
        authPromise = state.card.onAuthorize(oauthAction);
      });
      const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!;
      await act(async () => {
        buttons[1].onPress!();
        await vi.advanceTimersByTimeAsync(0);
      });
      if (front > 0) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(front);
        });
      }
      await act(async () => {
        emitAppState("background");
        bg.background({ allowShortKeepAlive: true });
        await vi.advanceTimersByTimeAsync(away);
      });
      await act(async () => {
        emitAppState("active");
        bg.active();
      });
      await act(async () => {
        if (mode === "loopback") {
          loopbackResult.resolve({ state: "b".repeat(43), code: "synthetic-code" });
        } else {
          browserDone.resolve();
        }
        await authPromise;
      });
      expect(delivered).toBe(true);
      expect(stops).toHaveLength(0);
      expect(state.epoch).toBe(1);
      expect(state.hold).toHaveBeenCalledOnce();
      expect(held).toBe(false);
      expect(native.end).toHaveBeenCalledOnce();
      expect(state.listeners.size).toBe(0);
    } finally {
      bg.dispose();
    }
  },
);

it("restarts the iOS background limit on every switch and releases after 25 seconds", async () => {
  vi.useFakeTimers();
  state.platform.OS = "ios";
  mount();
  const release = vi.fn();
  const end = vi.fn();
  state.hold.mockReturnValue(release);
  state.work.mockImplementation(async (budgetMs) => ({ budgetMs, end }));
  const loopbackResult = Promise.withResolvers<PluginOauthCallback>();
  vi.mocked(receiveMobilePluginOauthLoopback).mockImplementationOnce(() => loopbackResult.promise);
  state.authorize.mockImplementationOnce(async (deps) => {
    await deps.receiveLoopback(
      {
        url: "https://accounts.example.com/authorize",
        callbackUrl: "http://127.0.0.1:57123/callback",
        state: "b".repeat(43),
      },
      Date.now() + 300_000,
      new AbortController().signal,
    );
  });

  let authPromise!: Promise<void>;
  await act(async () => {
    authPromise = state.card.onAuthorize(oauthAction);
  });
  const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!;
  await act(async () => {
    buttons[1].onPress!();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(state.hold).toHaveBeenCalledOnce();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  for (let turn = 0; turn < 3; turn++) {
    await act(async () => {
      emitAppState("background");
      await vi.advanceTimersByTimeAsync(20_000);
      emitAppState("inactive");
      await vi.advanceTimersByTimeAsync(1_000);
      emitAppState("active");
      await vi.advanceTimersByTimeAsync(5_000);
    });
  }
  await act(async () => {
    emitAppState("background");
    await vi.advanceTimersByTimeAsync(24_999);
  });
  expect(release).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(release).toHaveBeenCalledOnce();
  expect(end).toHaveBeenCalledOnce();
  expect(state.listeners.size).toBe(0);

  await act(async () => {
    loopbackResult.resolve({ state: "b".repeat(43), code: "synthetic-code" });
    await authPromise;
  });
  expect(release).toHaveBeenCalledOnce();
  expect(end).toHaveBeenCalledOnce();
});

it.each(["failure", "unmount", "inactive", "target", "epoch", "owner"] as const)(
  "releases background work on %s even when the native grant resolves late",
  async (kind) => {
    vi.useFakeTimers();
    state.platform.OS = "ios";
    const { render } = mount();
    const release = vi.fn();
    const end = vi.fn();
    const work = Promise.withResolvers<{ budgetMs: number; end(): void }>();
    state.hold.mockReturnValue(release);
    state.work.mockReturnValue(work.promise);
    const loopbackResult = Promise.withResolvers<PluginOauthCallback>();
    vi.mocked(receiveMobilePluginOauthLoopback).mockImplementationOnce(() => loopbackResult.promise);
    state.authorize.mockImplementationOnce(async (deps) => {
      await deps.receiveLoopback(
        {
          url: "https://accounts.example.com/authorize",
          callbackUrl: "http://127.0.0.1:57123/callback",
          state: "b".repeat(43),
        },
        Date.now() + 300_000,
        new AbortController().signal,
      );
    });

    let authPromise!: Promise<void>;
    await act(async () => {
      authPromise = state.card.onAuthorize(oauthAction);
    });
    const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!;
    await act(async () => {
      buttons[1].onPress!();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(state.hold).toHaveBeenCalledOnce();

    if (kind === "failure") {
      await act(async () => {
        loopbackResult.reject(new Error("PLUGIN_OAUTH_CLOSED"));
        await expect(authPromise).rejects.toThrow("PLUGIN_OAUTH_CLOSED");
      });
    } else {
      if (kind === "unmount") act(() => root.unmount());
      if (kind === "inactive") render(false);
      if (kind === "target") render(true, { ...identity, instanceId: "other" });
      if (kind === "epoch") {
        state.epoch = 2;
        render(true);
      }
      if (kind === "owner") {
        state.owner = false;
        state.accountGeneration = 2;
        render(true);
      }
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    expect(release).toHaveBeenCalledOnce();
    expect(state.listeners.size).toBe(0);

    await act(async () => {
      work.resolve({ budgetMs: 25_000, end });
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(end).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();

    if (kind !== "failure") {
      await act(async () => {
        loopbackResult.reject(new Error("PLUGIN_OAUTH_CLOSED"));
        await expect(authPromise).rejects.toThrow();
      });
    }
  },
);

it("does not hold background connection when the user cancels the authorization prompt", async () => {
  mount();
  state.authorize.mockImplementationOnce(async (deps) => {
    await deps.receiveLoopback(
      {
        url: "https://accounts.example.com/authorize",
        callbackUrl: "http://127.0.0.1:57123/callback",
        state: "b".repeat(43),
      },
      Date.now() + 300_000,
      new AbortController().signal,
    );
  });
  let authPromise!: Promise<void>;
  await act(async () => {
    authPromise = state.card.onAuthorize(oauthAction);
  });
  const buttons = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!;
  await act(async () => {
    buttons[0].onPress!();
    await expect(authPromise).rejects.toThrow("PLUGIN_SETTINGS_AUTHORIZATION_CANCELLED");
  });
  expect(state.hold).not.toHaveBeenCalled();
  expect(state.work).not.toHaveBeenCalled();
});

it("does not let a delayed cleanup from an earlier authorization release a retry's hold", async () => {
  vi.useFakeTimers();
  state.platform.OS = "ios";
  const { render } = mount();
  const release1 = vi.fn();
  const release2 = vi.fn();
  const end1 = vi.fn();
  const end2 = vi.fn();
  state.hold.mockReturnValueOnce(release1).mockReturnValueOnce(release2);
  state.work
    .mockImplementationOnce(async (budgetMs) => ({ budgetMs, end: end1 }))
    .mockImplementationOnce(async (budgetMs) => ({ budgetMs, end: end2 }));

  const firstLoopback = Promise.withResolvers<PluginOauthCallback>();
  const firstCancel = Promise.withResolvers<void>();
  const secondLoopback = Promise.withResolvers<PluginOauthCallback>();
  vi.mocked(receiveMobilePluginOauthLoopback)
    .mockImplementationOnce(() => firstLoopback.promise)
    .mockImplementationOnce(() => secondLoopback.promise);

  state.authorize
    .mockImplementationOnce(async (deps) => {
      try {
        await deps.receiveLoopback(
          {
            url: "https://accounts.example.com/authorize",
            callbackUrl: "http://127.0.0.1:57123/callback",
            state: "b".repeat(43),
          },
          Date.now() + 300_000,
          new AbortController().signal,
        );
      } finally {
        await firstCancel.promise;
      }
    })
    .mockImplementationOnce(async (deps) => {
      await deps.receiveLoopback(
        {
          url: "https://accounts.example.com/authorize",
          callbackUrl: "http://127.0.0.1:57123/callback",
          state: "b".repeat(43),
        },
        Date.now() + 300_000,
        new AbortController().signal,
      );
    });

  let firstAuth!: Promise<void>;
  await act(async () => {
    firstAuth = state.card.onAuthorize(oauthAction);
  });
  const firstButtons = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!;
  await act(async () => {
    firstButtons[1].onPress!();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(state.hold).toHaveBeenCalledTimes(1);

  render(false);
  await act(async () => {
    firstLoopback.reject(new Error("PLUGIN_SETTINGS_CLOSED"));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(release1).toHaveBeenCalledOnce();
  expect(end1).toHaveBeenCalledOnce();

  render(true);
  let secondAuth!: Promise<void>;
  await act(async () => {
    secondAuth = state.card.onAuthorize(oauthAction);
  });
  const secondButtons = vi.mocked(Alert.alert).mock.calls.at(-1)![2]!;
  await act(async () => {
    secondButtons[1].onPress!();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(state.hold).toHaveBeenCalledTimes(2);
  expect(release2).not.toHaveBeenCalled();
  expect(end2).not.toHaveBeenCalled();
  expect(state.listeners.size).toBe(1);

  await act(async () => {
    firstCancel.resolve();
    await expect(firstAuth).rejects.toThrow("PLUGIN_SETTINGS_CLOSED");
  });
  expect(release1).toHaveBeenCalledOnce();
  expect(end1).toHaveBeenCalledOnce();
  expect(release2).not.toHaveBeenCalled();
  expect(end2).not.toHaveBeenCalled();
  expect(state.listeners.size).toBe(1);

  await act(async () => {
    secondLoopback.resolve({ state: "b".repeat(43), code: "synthetic-code" });
    await secondAuth;
  });
  expect(release2).toHaveBeenCalledOnce();
  expect(end2).toHaveBeenCalledOnce();
  expect(state.listeners.size).toBe(0);
});
