import { it, expect, vi } from "vitest";
import {
  RemoteDesktopViewerSession,
  handoffWindowCapabilities,
  liveScreenCapabilities,
  remoteDesktopFailureKey,
  remoteDesktopRequiresEncryption,
  type DesktopViewerRequest,
} from "../remoteDesktopViewerSession";
import type { RemoteDesktopCapabilities, RemoteDesktopRequest } from "../remoteDesktop";

it("keeps transport refusals separate from version and permission failures", () => {
  expect(remoteDesktopRequiresEncryption("CHANNEL_NOT_ALLOWED", "Encrypted transport required")).toBe(true);
  expect(remoteDesktopRequiresEncryption("ACCESS_REVOKED", "Encrypted transport required")).toBe(false);
  expect(remoteDesktopRequiresEncryption("CHANNEL_NOT_ALLOWED", "unknown channel")).toBe(false);
  expect(remoteDesktopFailureKey("DESKTOP_ENCRYPTION_REQUIRED")).toBe("encryptionRequired");
  expect(remoteDesktopFailureKey("CHANNEL_NOT_ALLOWED")).toBe("upgrade");
});

it("keeps field detection for a handed-off window but not for a plugin screen", () => {
  const caps: RemoteDesktopCapabilities = {
    version: 1, enabled: true, canControl: true, platform: "darwin", displays: [], editableClick: true,
  };
  expect(handoffWindowCapabilities(caps).editableClick).toBe(true);
  expect(handoffWindowCapabilities({ ...caps, editableClick: undefined })).not.toHaveProperty("editableClick");
  expect(liveScreenCapabilities(caps)).not.toHaveProperty("editableClick");
});

it.each([handoffWindowCapabilities, liveScreenCapabilities])(
  "keeps regional ICE in the restricted media capability projection %p",
  project => {
    const source: RemoteDesktopCapabilities = {
      version: 1, enabled: true, platform: "darwin", canControl: true, displays: [],
      iceRegion: true, trickleIce: true, clipboardContent: true, systemAudio: true, windowDisplay: true,
    };
    expect(project(source)).toMatchObject({ iceRegion: true, trickleIce: true });
    expect(project(source)).not.toHaveProperty("clipboardContent");
    expect(project(source)).not.toHaveProperty("systemAudio");
    expect(project(source)).not.toHaveProperty("windowDisplay");
    expect(project({ ...source, trickleIce: false })).not.toHaveProperty("iceRegion");
  },
);

const caps = {
  version: 1,
  enabled: true,
  canControl: true,
  automaticReconnect: true,
  connectionTakeover: true,
  displays: [{ id: "screen" }],
};
function fixture() {
  const request = vi.fn(async (r: RemoteDesktopRequest): Promise<unknown> =>
    r.op === "capabilities"
      ? caps
      : r.op === "start"
        ? { lease: "lease", display: { id: "screen" }, controlling: false }
        : { controlling: true },
  );
  return {
    request,
    session: new RemoteDesktopViewerSession(request as DesktopViewerRequest),
  };
}
it("keeps explicit selection fail-closed when a legacy host ignores the display hint", async () => {
  const { request, session } = fixture();
  await expect(session.connect({
    displayId: "win:DISPLAY2",
    requireDisplay: true,
    isCurrent: () => true,
  })).rejects.toThrow("DESKTOP_DISPLAY_MISSING");
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0]).toEqual({ op: "capabilities", displayId: "win:DISPLAY2" });
});

it("numbers duplicate monitor labels from older hosts and respects the selected id", async () => {
  const { request, session } = fixture();
  const display = { id: "a", name: "DELL", width: 2560, height: 1440 };
  const displays = [display, { ...display, id: "b" }, { ...display, id: "c", name: "DELL (2)" }];
  request.mockResolvedValueOnce({ ...caps, displays });
  const { caps: received } = await session.connect({ isCurrent: () => true, displayId: "b" });
  expect(received.displays.map(d => d.name)).toEqual(["DELL (1)", "DELL (3)", "DELL (2)"]);
  expect(displays.map(d => d.name)).toEqual(["DELL", "DELL", "DELL (2)"]);
  expect(request.mock.calls[1][0]).toMatchObject({ op: "start", displayId: "b" });
});

it("deduplicates channel and heartbeat hints and verifies display changes on the active lease", async () => {
  const { request, session } = fixture();
  const other = { id: "other", width: 1736, height: 1133 };
  request.mockResolvedValueOnce({ ...caps, windowDisplay: true, displays: [...caps.displays, other] });
  const { lease } = await session.connect({ isCurrent: () => true });
  const hint = { id: other.id, serial: 11 };
  expect(session.takeWindowDisplay(hint)).toBeNull();
  await session.control(true);
  expect(session.takeWindowDisplay({ ...hint, id: "unknown" })).toBeNull();
  expect(session.takeWindowDisplay({ ...hint, serial: 0.5 })).toBeNull();
  expect(session.takeWindowDisplay(hint)).toEqual(hint);
  request.mockResolvedValueOnce({ controlling: true, windowDisplay: hint });
  expect(session.takeWindowDisplay((await session.heartbeat()).windowDisplay)).toBeNull();
  expect(session.takeWindowDisplay({ ...hint, serial: 10 })).toBeNull();
  request.mockResolvedValueOnce({ lease: lease.lease, display: other, controlling: true, videoKept: true });
  await expect(session.switchDisplay(other.id, hint.serial)).resolves.toMatchObject({
    display: other, videoKept: true,
  });
  expect(lease.display).toEqual(other);
  expect(session.takeWindowDisplay({ ...hint, serial: 12 })).toBeNull();
  request.mockResolvedValueOnce({ lease: "wrong", display: other, controlling: true });
  await expect(session.switchDisplay("screen")).rejects.toThrow("INVALID_RESPONSE");
  expect(lease.display).toEqual(other);
});

it("allows explicit switchDisplay on multiDisplay hosts without windowDisplay follow hints", async () => {
  const { request, session } = fixture();
  const other = { id: "other", name: "Right", width: 2560, height: 1440 };
  request.mockResolvedValueOnce({ ...caps, multiDisplay: true, displays: [...caps.displays, other] });
  const { lease } = await session.connect({ isCurrent: () => true });
  await session.control(true);
  expect(session.takeWindowDisplay({ id: other.id, serial: 1 })).toBeNull();
  await expect(session.moveWindowHere()).resolves.toBe(false);
  await expect(session.switchDisplay(other.id, 1)).resolves.toBeNull();
  request.mockResolvedValueOnce({ lease: lease.lease, display: other, controlling: true, videoKept: true });
  await expect(session.switchDisplay(other.id)).resolves.toMatchObject({
    display: other,
    videoKept: true,
  });
  expect(lease.display).toEqual(other);
});

it("never submits a new window operation on an older host", async () => {
  const { request, session } = fixture();
  await session.connect({ isCurrent: () => true });
  await session.control(true);
  request.mockClear();
  expect(session.takeWindowDisplay({ id: "other", serial: 1 })).toBeNull();
  await expect(session.moveWindowHere()).resolves.toBe(false);
  await expect(session.switchDisplay("other")).resolves.toBeNull();
  await expect(session.switchInputSource()).resolves.toBe(false);
  expect(request).not.toHaveBeenCalled();
});

it("forwards switchInputSource only when advertised and preserves extended keys for handoff windows", async () => {
  const { request, session } = fixture();
  request.mockResolvedValueOnce({ ...caps, extendedKeys: true, switchInputSource: true });
  await session.connect({ isCurrent: () => true });
  await session.control(true);
  request.mockResolvedValueOnce({ switched: true });
  await expect(session.switchInputSource()).resolves.toBe(true);
  expect(request).toHaveBeenLastCalledWith(
    { op: "switchInputSource", lease: "lease" },
    expect.any(Function),
  );
  const projected = handoffWindowCapabilities({
    version: 1,
    enabled: true,
    platform: "darwin",
    canControl: true,
    displays: [],
    extendedKeys: true,
    switchInputSource: true,
  });
  expect(projected).toMatchObject({ extendedKeys: true, switchInputSource: true });
  expect(
    liveScreenCapabilities({
      version: 1,
      enabled: true,
      platform: "darwin",
      canControl: true,
      displays: [],
      extendedKeys: true,
      switchInputSource: true,
    }),
  ).not.toHaveProperty("switchInputSource");
});

it("uses the same peer protocol for a normal start, explicit takeover and an older host", async () => {
  const f = fixture();
  await f.session.connect({ isCurrent: () => true, takeover: true });
  expect(f.request.mock.calls[1][0]).toEqual({
    op: "start",
    displayId: "screen",
    takeover: true,
  });
  await f.session.stop();
  f.request.mockResolvedValueOnce({ ...caps, automaticReconnect: false });
  await expect(
    f.session.connect({ isCurrent: () => true, resume: true }),
  ).rejects.toThrow("CHANNEL_NOT_ALLOWED");
});
it("a heartbeat sent before a control transition cannot overwrite the confirmed result", async () => {
  const f = fixture();
  await f.session.connect({ isCurrent: () => true });
  let resolve!: (value: unknown) => void;
  f.request.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const heartbeat = f.session.heartbeat();
  await f.session.control(true);
  resolve({ controlling: false });
  expect(await heartbeat).toEqual({ controlling: true });
});
it("an uncertain release blocks takeover until a heartbeat reconciles and releases host input", async () => {
  const f = fixture();
  await f.session.connect({ isCurrent: () => true });
  await f.session.control(true);
  f.request.mockRejectedValueOnce(new Error("INVOKE_TIMEOUT"));
  await expect(f.session.control(false)).rejects.toThrow("INVOKE_TIMEOUT");
  await expect(f.session.control(true)).rejects.toThrow("DESKTOP_INPUT_BUSY");
  f.request
    .mockResolvedValueOnce({ controlling: true })
    .mockResolvedValueOnce({ controlling: false });
  expect(await f.session.heartbeat()).toEqual({ controlling: false });
  expect(f.request.mock.calls.at(-1)?.[0]).toEqual({
    op: "control",
    lease: "lease",
    enabled: false,
  });
});
it.each([false, true])(
  "stop preserves lock=%s when cleaning up a cancelled pending start",
  async (lockScreen) => {
    const f = fixture();
    let finish!: (value: unknown) => void;
    const started = deferred<void>();
    f.request.mockResolvedValueOnce(caps).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          started.resolve();
        }),
    );
    const connection = f.session.connect({ isCurrent: () => true });
    await started.promise;
    const stopping = f.session.stop(lockScreen);
    const secondStop = f.session.stop();
    finish({ lease: "late" });
    await expect(connection).rejects.toThrow("DESKTOP_VIDEO_STOPPED");
    await stopping;
    await secondStop;
    expect(f.request.mock.calls.at(-1)?.[0]).toEqual({
      op: "stop",
      lease: "late",
      ...(lockScreen ? { lockScreen: true } : {}),
    });
  },
);

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it.each([false, true])(
  "waits for unlock preparation and respects cancellation=%s",
  async (cancel) => {
    const f = fixture();
    const ready = deferred<void>();
    const entered = deferred<void>();
    const connecting = f.session.connect({
      isCurrent: () => true,
      onCapabilities: () => {
        entered.resolve();
        return ready.promise;
      },
    });
    await entered.promise;
    expect(f.request.mock.calls.map(([r]) => r.op)).toEqual(["capabilities"]);
    const stopping = cancel ? f.session.stop() : undefined;
    ready.resolve();
    if (cancel) {
      await expect(connecting).rejects.toThrow("DESKTOP_VIDEO_STOPPED");
      await stopping;
      expect(f.request.mock.calls.map(([r]) => r.op)).toEqual(["capabilities"]);
    } else {
      await connecting;
      expect(f.request.mock.calls.map(([r]) => r.op)).toEqual([
        "capabilities",
        "start",
      ]);
    }
  },
);

it("does not mark a capabilities failure as a start attempt on an older host", async () => {
  const current = fixture();
  const onStart = vi.fn();
  current.request.mockRejectedValueOnce(new Error("INVOKE_TIMEOUT"));
  await expect(
    current.session.connect({ isCurrent: () => true, onStart }),
  ).rejects.toThrow("INVOKE_TIMEOUT");
  expect(onStart).not.toHaveBeenCalled();
  current.request.mockResolvedValueOnce({
    ...caps,
    automaticReconnect: undefined,
  });
  await current.session.connect({ isCurrent: () => true, onStart });
  expect(onStart).toHaveBeenCalledOnce();
  expect(
    current.request.mock.calls.filter(([request]) => request.op === "start"),
  ).toHaveLength(1);
});

it("waits for late-start cleanup and skips superseded display choices", async () => {
  const firstStart = deferred<unknown>();
  const firstStarted = deferred<void>();
  const cleanup = deferred<unknown>();
  const cleaning = deferred<void>();
  const request = vi.fn(async (operation: RemoteDesktopRequest) => {
    if (operation.op === "capabilities")
      return {
        ...caps,
        displays: [{ id: "one" }, { id: "two" }, { id: "three" }],
      };
    if (operation.op === "start") {
      if (operation.displayId === "one") {
        firstStarted.resolve();
        return firstStart.promise;
      }
      return {
        lease: operation.displayId,
        display: { id: operation.displayId },
        controlling: false,
      };
    }
    if (operation.op === "stop" && operation.lease === "late") {
      cleaning.resolve();
      return cleanup.promise;
    }
    return {};
  });
  const session = new RemoteDesktopViewerSession(
    request as DesktopViewerRequest,
  );
  const first = session
    .connect({ isCurrent: () => true, displayId: "one" })
    .catch((error) => error.message);
  await firstStarted.promise;
  const firstStop = session.stop();
  const second = session
    .connect({ isCurrent: () => true, displayId: "two" })
    .catch((error) => error.message);
  const secondStop = session.stop();
  const latest = session.connect({ isCurrent: () => true, displayId: "three" });
  firstStart.resolve({
    lease: "late",
    display: { id: "one" },
    controlling: false,
  });
  await cleaning.promise;
  expect(
    request.mock.calls.filter(([operation]) => operation.op === "start"),
  ).toHaveLength(1);
  cleanup.resolve({});
  await expect(first).resolves.toBe("DESKTOP_VIDEO_STOPPED");
  await expect(second).resolves.toBe("DESKTOP_VIDEO_STOPPED");
  await Promise.all([firstStop, secondStop]);
  await expect(latest).resolves.toMatchObject({ lease: { lease: "three" } });
  expect(
    request.mock.calls
      .filter(([operation]) => operation.op === "start")
      .map(([operation]) => operation),
  ).toEqual([
    { op: "start", displayId: "one" },
    { op: "start", displayId: "three" },
  ]);
});

it("keeps another peer responsive while one viewer stops an unacknowledged start", async () => {
  const blocked = deferred<unknown>();
  const started = deferred<void>();
  const transport = vi.fn(
    async (peer: string, operation: RemoteDesktopRequest) => {
      if (operation.op === "capabilities") return caps;
      if (operation.op === "start" && peer === "paused") {
        started.resolve();
        return blocked.promise;
      }
      if (operation.op === "start")
        return {
          lease: "other-lease",
          controlling: false,
          display: { id: "screen" },
        };
      return { controlling: true };
    },
  );
  const paused = new RemoteDesktopViewerSession(((request) =>
    transport("paused", request)) as DesktopViewerRequest);
  const other = new RemoteDesktopViewerSession(((request) =>
    transport("other", request)) as DesktopViewerRequest);
  const pending = paused
    .connect({ isCurrent: () => true })
    .catch((error) => error.message);
  await started.promise;
  const stopped = paused.stop();
  await other.connect({ isCurrent: () => true });
  await other.control(true);
  await expect(other.heartbeat()).resolves.toEqual({ controlling: true });
  blocked.reject(new Error("DESKTOP_BUSY"));
  await pending;
  await stopped;
  await expect(other.heartbeat()).resolves.toEqual({ controlling: true });
  expect(other.lease?.lease).toBe("other-lease");
  expect(
    transport.mock.calls.some(
      ([peer, request]) => peer === "other" && request.op === "stop",
    ),
  ).toBe(false);
});

it("keeps confirmed control when an older heartbeat omits its projection", async () => {
  const f = fixture();
  await f.session.connect({ isCurrent: () => true });
  await f.session.control(true);
  f.request.mockResolvedValueOnce({});
  expect(await f.session.heartbeat()).toEqual({ controlling: true });
});

it("a 代输入 window view names only the request, hides controls past the window and refuses a whole display", async () => {
  const f = fixture();
  const full = {
    ...caps,
    handoffWindow: true,
    clipboardText: true,
    displayModes: true,
    privacyScreen: true,
    systemAudio: true,
    autoControl: true,
  };
  f.request.mockResolvedValueOnce(full).mockResolvedValueOnce({
    lease: "lease",
    display: { id: "screen" },
    controlling: true,
    window: { app: "Game", title: "Sign in" },
  });
  const seen = vi.fn();
  const { caps: shown, lease } = await f.session.connect({
    isCurrent: () => true,
    handoff: "req1",
    control: true,
    onCapabilities: seen,
  });
  expect(f.request.mock.calls[1][0]).toEqual({
    op: "start",
    displayId: "screen",
    control: true,
    handoff: "req1",
  });
  expect(shown).toMatchObject({
    handoffWindow: true,
    autoControl: true,
    canControl: true,
  });
  for (const key of [
    "clipboardText",
    "displayModes",
    "privacyScreen",
    "systemAudio",
    "connectionTakeover",
  ])
    expect(shown).not.toHaveProperty(key);
  expect(seen).toHaveBeenCalledWith(shown);
  expect(lease.window).toEqual({ app: "Game", title: "Sign in" });
  await f.session.stop();

  f.request.mockResolvedValueOnce(caps);
  await expect(
    f.session.connect({ isCurrent: () => true, handoff: "req1" }),
  ).rejects.toThrow("CHANNEL_NOT_ALLOWED");
  f.request
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce({ lease: "whole", display: { id: "screen" } });
  await expect(
    f.session.connect({ isCurrent: () => true, handoff: "req1" }),
  ).rejects.toThrow("INVALID_RESPONSE");
  expect(f.request.mock.calls.at(-1)?.[0]).toEqual({
    op: "stop",
    lease: "whole",
  });
  expect(f.session.lease).toBeNull();
});

it("a live screen names a listed screen, keeps only what applies to it and refuses the desktop instead", async () => {
  const f = fixture();
  const full = {
    ...caps,
    liveScreens: true,
    canControl: false,
    clipboardText: true,
    displayModes: true,
    lockOnExit: true,
    systemAudio: true,
    autoControl: true,
    viewerDisplay: true,
  };
  const screen = { plugin: "sim", id: "UDID-1", pluginIdentity: "_ns__acme__sim" };
  f.request.mockResolvedValueOnce(full).mockResolvedValueOnce({
    lease: "lease",
    display: { id: "live-screen:UDID-1" },
    controlling: true,
    screen: {
      ...screen,
      name: "iPhone",
      platform: "ios",
      cornerRadius: 0.1,
      maxTouches: 2,
      keyboard: true,
      buttons: [],
    },
  });
  const { caps: shown, lease } = await f.session.connect({
    isCurrent: () => true,
    screen,
    control: true,
  });
  expect(f.request.mock.calls[1][0]).toEqual({
    op: "start",
    displayId: "live-screen",
    control: true,
    screen,
  });
  expect(shown).toMatchObject({
    liveScreens: true,
    canControl: true,
    autoControl: true,
    displays: [],
  });
  for (const key of [
    "clipboardText",
    "displayModes",
    "lockOnExit",
    "systemAudio",
    "viewerDisplay",
    "permissions",
  ])
    expect(shown).not.toHaveProperty(key);
  expect(lease.screen?.id).toBe("UDID-1");
  await f.session.stop();

  f.request.mockResolvedValueOnce(caps);
  await expect(
    f.session.connect({ isCurrent: () => true, screen }),
  ).rejects.toThrow("CHANNEL_NOT_ALLOWED");
  expect(f.request.mock.calls.at(-1)?.[0]).toEqual({ op: "capabilities" });
  f.request
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce({ lease: "whole", display: { id: "screen" } });
  await expect(
    f.session.connect({ isCurrent: () => true, screen }),
  ).rejects.toThrow("INVALID_RESPONSE");
  expect(f.request.mock.calls.at(-1)?.[0]).toEqual({
    op: "stop",
    lease: "whole",
  });
  expect(f.session.lease).toBeNull();
});

it("says a device screen is off instead of retrying until it times out", () => {
  expect(remoteDesktopFailureKey("DESKTOP_LOCK_SCREEN_SERVICE_REQUIRED")).toBe(
    "lockScreenServiceRequired",
  );
  expect(remoteDesktopFailureKey("DESKTOP_SCREEN_NOT_RUNNING")).toBe(
    "screenNotRunning",
  );
  expect(remoteDesktopFailureKey("DESKTOP_SCREEN_NOT_FOUND")).toBe(
    "screenNotRunning",
  );
  expect(remoteDesktopFailureKey("DESKTOP_SCREEN_TIMEOUT")).toBeNull();
  expect(remoteDesktopFailureKey("DESKTOP_SCREEN_UNAVAILABLE")).toBeNull();
});

it("sends multiDisplay only when host advertises it and strictly enforces requireDisplay", async () => {
  const multiCaps = {
    ...caps,
    multiDisplay: true as const,
    displays: [
      { id: "d1", name: "Main", width: 1920, height: 1080 },
      { id: "d2", name: "Side", width: 1920, height: 1080 },
    ],
  };
  const f = fixture();
  f.request.mockResolvedValueOnce(multiCaps).mockResolvedValueOnce({
    lease: "l2",
    display: multiCaps.displays[1],
    controlling: false,
  });
  await f.session.connect({
    displayId: "d2",
    requireDisplay: true,
    multiDisplay: true,
    isCurrent: () => true,
  });
  expect(f.request.mock.calls[1][0]).toEqual({
    op: "start",
    displayId: "d2",
    multiDisplay: true,
  });

  const legacy = fixture();
  legacy.request
    .mockResolvedValueOnce({ ...multiCaps, multiDisplay: undefined })
    .mockResolvedValueOnce({
      lease: "l1",
      display: multiCaps.displays[1],
      controlling: false,
    });
  await legacy.session.connect({
    displayId: "d2",
    multiDisplay: true,
    isCurrent: () => true,
  });
  expect(legacy.request.mock.calls[1][0]).toEqual({
    op: "start",
    displayId: "d2",
  });

  const missing = fixture();
  missing.request.mockResolvedValueOnce(multiCaps);
  await expect(
    missing.session.connect({
      displayId: "d3",
      requireDisplay: true,
      multiDisplay: true,
      isCurrent: () => true,
    }),
  ).rejects.toThrow("DESKTOP_DISPLAY_MISSING");
});

it("returns null without sending switchDisplay on a protected privacyActive multiDisplay lease", async () => {
  const winProtectedCaps = {
    ...caps,
    platform: "win32" as const,
    canControl: true,
    autoControl: true,
    privacyScreen: true,
    privacyScreenOnStart: true,
    multiDisplay: true as const,
    displays: [
      { id: "d1", name: "Main", width: 1920, height: 1080 },
      { id: "d2", name: "Side", width: 1920, height: 1080 },
    ],
  };
  const f = fixture();
  f.request.mockResolvedValueOnce(winProtectedCaps).mockResolvedValueOnce({
    lease: "protected-lease",
    display: winProtectedCaps.displays[0],
    controlling: true,
    privacyActive: true,
  });
  await f.session.connect({
    displayId: "d1",
    multiDisplay: true,
    control: true,
    requirePrivacy: () => true,
    isCurrent: () => true,
  });
  f.request.mockClear();

  await expect(f.session.switchDisplay("d2")).resolves.toBeNull();
  expect(f.request).not.toHaveBeenCalled();
});
