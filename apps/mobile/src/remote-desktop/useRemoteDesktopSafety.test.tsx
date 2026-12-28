// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({
  update: vi.fn(),
  tick: vi.fn(),
  request: vi.fn(),
  privacy: false,
  hostMute: false,
  trace: (_stage: string, _code?: string) => {},
  engine: {} as ClipboardSyncDeps,
  platform: { OS: "ios" },
}));
vi.mock("react-native", () => ({
  Platform: h.platform,
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove() {} }),
  },
}));
vi.mock("./useLockOnExitPreference", () => ({
  useRemoteDesktopPreference: (_device: string, feature: string) => [
    feature === "privacy-screen" ? h.privacy : h.hostMute,
    h.update,
    true,
  ],
}));
vi.mock("../../modules/cindy-remote-presentation/src", () => ({
  remotePresentation: {
    clipboardVersion() {},
    readClipboard() {},
    syncClipboard() {},
  },
}));
vi.mock("./clipboardSync", () => ({
  ClipboardSync: class {
    constructor(options: ClipboardSyncDeps) {
      h.engine = options;
      h.trace = options.trace!;
    }
    tick = h.tick;
  },
}));
import type { ClipboardSyncDeps } from "./clipboardSync";
import { useRemoteDesktopSafety } from "./useRemoteDesktopSafety";
let root: Root;
let latest: ReturnType<typeof useRemoteDesktopSafety>;
const lease = {
  lease: "lease",
  controlling: true,
  display: { id: "1", name: "Main", width: 100, height: 100 },
};
const caps = {
  version: 1 as const,
  enabled: true,
  canControl: true,
  platform: "darwin",
  displays: [],
  clipboardSync: true,
  privacyScreen: false,
  hostMute: false,
};
function Probe({ focused = true, viewOnly = false }: { focused?: boolean; viewOnly?: boolean }) {
  latest = useRemoteDesktopSafety(
    "computer",
    lease,
    true,
    focused,
    caps,
    h.request,
    false,
    false,
    viewOnly,
  );
  return null;
}
beforeEach(() => {
  h.platform.OS = "ios";
  caps.platform = "darwin";
  h.privacy = false;
  h.hostMute = false;
  caps.privacyScreen = false;
  caps.hostMute = false;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  h.update.mockReset();
  h.tick.mockReset().mockResolvedValue(undefined);
  h.request.mockReset().mockResolvedValue({ enabled: true });
  root = createRoot(document.createElement("div"));
});

it("uses the negotiated host platform when configuring clipboard sync", async () => {
  await act(async () => root.render(createElement(Probe)));
  expect(h.engine.remotePlatform).toBe("darwin");
  caps.platform = "win32";
  await act(async () => root.render(createElement(Probe)));
  expect(h.engine.remotePlatform).toBe("win32");
});

it("privacy requests cannot clear a mute failure, and mute success clears its own failure", async () => {
  caps.privacyScreen = caps.hostMute = true;
  h.request.mockImplementation(async (message) => {
    if (message.op === "hostMute" && !message.enabled)
      throw new Error("MUTE_FAILED");
    return { enabled: message.enabled };
  });
  await act(async () => root.render(createElement(Probe)));
  expect(latest.safetyNotice).toBe("hostMuteFailed");
  h.privacy = true;
  await act(async () => root.render(createElement(Probe)));
  expect(latest.safetyNotice).toBe("hostMuteFailed");
  h.hostMute = true;
  await act(async () => root.render(createElement(Probe)));
  expect(latest.safetyNotice).toBeNull();
});

it("mute success cannot clear a privacy failure", async () => {
  caps.privacyScreen = caps.hostMute = true;
  h.request.mockImplementation(async (message) => {
    if (message.op === "privacyScreen") throw new Error("PRIVACY_FAILED");
    return { enabled: message.enabled };
  });
  await act(async () => root.render(createElement(Probe)));
  h.hostMute = true;
  await act(async () => root.render(createElement(Probe)));
  expect(latest.safetyNotice).toBe("privacyFailed");
});

it("distinguishes accessibility permission errors from generic privacy failures", async () => {
  caps.privacyScreen = true;
  h.privacy = true;
  h.request.mockImplementation(async (message) => {
    if (message.op === "privacyScreen")
      throw Object.assign(new Error("DESKTOP_ACCESSIBILITY_REQUIRED"), {
        code: "IPC_ERROR",
      });
    return { enabled: message.enabled };
  });
  await act(async () => root.render(createElement(Probe)));
  expect(latest.safetyNotice).toBe("privacyPermissionRequired");

  h.request.mockImplementation(async (message) => {
    if (message.op === "privacyScreen")
      throw Object.assign(new Error("DESKTOP_VIDEO_UNAVAILABLE"), {
        code: "IPC_ERROR",
      });
    return { enabled: message.enabled };
  });
  h.privacy = false;
  await act(async () => root.render(createElement(Probe)));
  expect(latest.safetyNotice).toBe("privacyFailed");
});

it.each(["clipboardSyncTooLarge", "clipboardSyncPermission"])(
  "keeps protection failures visible ahead of %s and preserves the lower-priority notice",
  async (notice) => {
    caps.privacyScreen = caps.hostMute = true;
    h.request.mockImplementation(async (message) => {
      if (message.enabled && ["privacyScreen", "hostMute"].includes(message.op))
        throw new Error("PROTECTION_FAILED");
      return { enabled: message.enabled };
    });
    if (notice === "clipboardSyncTooLarge")
      h.tick.mockImplementation(async () =>
        h.trace("content-skipped", "CLIPBOARD_TOO_LONG"),
      );
    else h.tick.mockRejectedValue(new Error("PASTE_DENIED"));
    await act(async () => root.render(createElement(Probe)));
    expect(latest.safetyNotice).toBe(notice);
    h.privacy = h.hostMute = true;
    await act(async () => root.render(createElement(Probe)));
    expect(latest.privacyActive).toBe(false);
    expect(latest.safetyNotice).toBe("privacyFailed");
    h.privacy = false;
    await act(async () => root.render(createElement(Probe)));
    expect(latest.safetyNotice).toBe("hostMuteFailed");
    h.hostMute = false;
    await act(async () => root.render(createElement(Probe)));
    expect(latest.safetyNotice).toBe(notice);
  },
);

it("clipboard recovery cannot hide a failed privacy screen", async () => {
  caps.privacyScreen = true;
  h.privacy = true;
  h.request.mockImplementation(async (message) => {
    if (message.op === "privacyScreen") throw new Error("PRIVACY_FAILED");
    return {};
  });
  h.tick.mockRejectedValueOnce(new Error("INVOKE_TIMEOUT"));
  await act(async () => root.render(createElement(Probe)));
  expect(latest.safetyNotice).toBe("privacyFailed");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  expect(h.tick).toHaveBeenCalledTimes(2);
  expect(latest.safetyNotice).toBe("privacyFailed");
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it.each(["enable", "transfer", "focus"])(
  "automatically enables sync and silently recovers from %s failure",
  async (stage) => {
    if (stage === "enable")
      h.request.mockRejectedValueOnce(new Error("INVOKE_TIMEOUT"));
    else
      h.tick.mockRejectedValueOnce(
        new Error(
          stage === "focus" ? "CLIPBOARD_NOT_ALLOWED" : "INVOKE_TIMEOUT",
        ),
      );
    await act(async () => root.render(createElement(Probe)));
    expect(latest.clipboardSyncSupported).toBe(true);
    expect(latest.safetyNotice).toBeNull();
    expect(h.update).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(latest.safetyNotice).toBeNull();
    expect(h.tick).toHaveBeenCalledTimes(stage === "enable" ? 1 : 2);
  },
);

it("does not repeatedly request denied permission and supports immediate manual sync trigger", async () => {
  h.tick.mockRejectedValueOnce(new Error("PASTE_DENIED"));
  await act(async () => root.render(createElement(Probe)));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60000);
  });
  expect(h.tick).toHaveBeenCalledTimes(1);
  expect(latest.safetyNotice).toBe("clipboardSyncPermission");
  await act(async () => {
    await latest.syncClipboardNow("paste");
  });
  expect(h.tick).toHaveBeenCalledTimes(2);
  expect(h.tick).toHaveBeenLastCalledWith("paste");
  expect(latest.safetyNotice).toBeNull();
});

it("keeps host sync enabled across focus changes without sending redundant enable or disable", async () => {
  await act(async () => root.render(createElement(Probe)));
  await act(async () => root.render(createElement(Probe, { focused: false })));
  await act(async () => root.render(createElement(Probe)));
  expect(
    h.request.mock.calls.filter(([message]) => message.op === "clipboardSync"),
  ).toHaveLength(1);
  expect(h.tick).toHaveBeenCalledTimes(2);
});

it("does not start or resume automatic clipboard sync in view-only mode", async () => {
  await act(async () => root.render(createElement(Probe, { viewOnly: true })));
  expect(h.tick).not.toHaveBeenCalled();
  expect(h.request.mock.calls.some(([message]) => message.op === "clipboardSync")).toBe(false);

  await act(async () => root.render(createElement(Probe, { viewOnly: false })));
  expect(h.tick).toHaveBeenCalledTimes(1);
});

it("turns host clipboard sync off for view-only mode and on again afterwards", async () => {
  const syncRequests = () =>
    h.request.mock.calls
      .map(([message]) => message)
      .filter(({ op }) => op === "clipboardSync")
      .map(({ lease, enabled }) => ({ lease, enabled }));
  await act(async () => root.render(createElement(Probe)));
  await act(async () => root.render(createElement(Probe, { viewOnly: true })));
  expect(syncRequests()).toEqual([
    { lease: "lease", enabled: true },
    { lease: "lease", enabled: false },
  ]);
  await act(async () => root.render(createElement(Probe, { viewOnly: false })));
  expect(syncRequests()).toEqual([
    { lease: "lease", enabled: true },
    { lease: "lease", enabled: false },
    { lease: "lease", enabled: true },
  ]);
});

it("keeps selected host protection active in view-only mode", async () => {
  caps.privacyScreen = true;
  caps.hostMute = true;
  h.privacy = true;
  h.hostMute = true;
  await act(async () => root.render(createElement(Probe, { viewOnly: true })));
  expect(h.request.mock.calls.map(([message]) => message.op)).toEqual(
    expect.arrayContaining(["privacyScreen", "hostMute"]),
  );
});

it("pauses background polling while manual clipboard work runs and resumes afterward", async () => {
  await act(async () => root.render(createElement(Probe)));
  expect(h.tick).toHaveBeenCalledTimes(1);
  let releaseWork!: () => void;
  const pausedWork = latest.withClipboardSyncPaused(
    () =>
      new Promise<void>((resolve) => {
        releaseWork = resolve;
      }),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(h.tick).toHaveBeenCalledTimes(1);
  releaseWork();
  await act(async () => {
    await pausedWork;
  });
  expect(h.tick).toHaveBeenCalledTimes(2);
});

it.each([
  "phone-to-computer-complete",
  "computer-to-phone-complete",
  "unchanged-content",
  "content-empty",
])(
  "clears oversize notice only on accepted recovery: %s",
  async (stage) => {
    await act(async () => root.render(createElement(Probe)));
    h.tick.mockImplementationOnce(async () =>
      h.trace("content-skipped", "CLIPBOARD_TOO_LONG"),
    );
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(latest.safetyNotice).toBe("clipboardSyncTooLarge");
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(latest.safetyNotice).toBe("clipboardSyncTooLarge");
    h.tick.mockImplementationOnce(async () => h.trace(stage));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(latest.safetyNotice).toBeNull();
  },
);

it("ignores recovery from a paused loop and keeps protection failures visible", async () => {
  caps.privacyScreen = true;
  h.request.mockImplementation(async (message) => {
    if (message.op === "privacyScreen" && message.enabled)
      throw new Error("PRIVACY_FAILED");
    return { enabled: message.enabled };
  });
  h.tick.mockImplementationOnce(async () =>
    h.trace("content-skipped", "CLIPBOARD_TOO_LONG"),
  );
  await act(async () => root.render(createElement(Probe)));
  const staleTrace = h.trace;
  await act(async () => root.render(createElement(Probe, { focused: false })));
  await act(async () => root.render(createElement(Probe)));
  await act(async () => staleTrace("unchanged-content"));
  expect(latest.safetyNotice).toBe("clipboardSyncTooLarge");
  h.privacy = true;
  await act(async () => root.render(createElement(Probe)));
  h.tick.mockImplementationOnce(async () => h.trace("unchanged-content"));
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(latest.safetyNotice).toBe("privacyFailed");
  h.privacy = false;
  await act(async () => root.render(createElement(Probe)));
  expect(latest.safetyNotice).toBeNull();
});

it("renews host opt-in after DESKTOP_CLIPBOARD_UNAVAILABLE", async () => {
  h.tick.mockRejectedValueOnce(new Error("DESKTOP_CLIPBOARD_UNAVAILABLE"));
  await act(async () => root.render(createElement(Probe)));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  expect(
    h.request.mock.calls.filter(
      ([message]) => message.op === "clipboardSync" && message.enabled,
    ),
  ).toHaveLength(2);
  expect(latest.safetyNotice).toBeNull();
});

it("serializes intent sync calls behind an in-flight tick without overlapping", async () => {
  await act(async () => root.render(createElement(Probe)));
  let active = 0;
  let maxActive = 0;
  const intents: Array<string | undefined> = [];
  let releaseFirst!: () => void;
  h.tick
    .mockImplementationOnce(
      async (intent) =>
        await new Promise<void>((resolve) => {
          active++;
          maxActive = Math.max(maxActive, active);
          intents.push(intent);
          releaseFirst = () => {
            active--;
            resolve();
          };
        }),
    )
    .mockImplementationOnce(async (intent) => {
      active++;
      maxActive = Math.max(maxActive, active);
      intents.push(intent);
      active--;
    });
  const first = latest.syncClipboardNow("paste");
  const second = latest.syncClipboardNow("copy");
  await act(async () => {
    await Promise.resolve();
  });
  releaseFirst();
  await act(async () => {
    await Promise.all([first, second]);
  });
  expect(maxActive).toBe(1);
  expect(intents).toEqual(["paste", "copy"]);
});

it("keeps clipboardSyncPermission across idle polls and remote writes until a local read succeeds", async () => {
  await act(async () => root.render(createElement(Probe)));
  h.tick.mockImplementationOnce(async () => {
    h.trace("permission-denied", "PASTE_DENIED");
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(latest.safetyNotice).toBe("clipboardSyncPermission");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(latest.safetyNotice).toBe("clipboardSyncPermission");
  h.tick.mockImplementationOnce(async () => {
    h.trace("computer-to-phone-complete");
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(latest.safetyNotice).toBe("clipboardSyncPermission");
  h.tick.mockImplementationOnce(async () => {
    h.trace("phone-read-complete");
    h.trace("phone-to-computer-complete");
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(latest.safetyNotice).toBeNull();
});

it.each(["ios", "android"])(
  "never clears the phone itself, and trusts an empty read only on iOS: %s",
  async (os) => {
    h.platform.OS = os;
    await act(async () => root.render(createElement(Probe)));
    expect(h.engine).toMatchObject({
      localEmptyIsCleared: os === "ios",
      remoteClear: false,
    });
    expect(h.engine.clearLocal).toBeUndefined();
  },
);
