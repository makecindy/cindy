import { expect, it, vi } from "vitest";
import {
  parseRemoteDesktopRequest,
  type RemoteDesktopCapabilities,
  type RemoteDesktopRequest,
} from "../remoteDesktop";
import {
  handoffWindowCapabilities,
  isRemoteDesktopPrivacyStartUnsupported,
  liveScreenCapabilities,
  remoteDesktopFailureKey,
  RemoteDesktopViewerSession,
  type DesktopViewerRequest,
} from "../remoteDesktopViewerSession";

const display = { id: "monitor", name: "Screen", width: 1920, height: 1080 };
const caps: RemoteDesktopCapabilities = {
  version: 1,
  platform: "win32",
  enabled: true,
  canControl: true,
  autoControl: true,
  privacyScreen: true,
  privacyScreenOnStart: true,
  automaticReconnect: true,
  connectionTakeover: true,
  displays: [display],
};
const confirmed = { display, lease: "protected", controlling: true, privacyActive: true };
const options = { control: true, isCurrent: () => true, requirePrivacy: () => true };

function setup(capabilities = caps, start: () => unknown = () => confirmed) {
  const send = vi.fn(async (request: RemoteDesktopRequest) => {
    if (request.op === "capabilities") return capabilities;
    if (request.op === "start") return start();
    if (request.op === "stop") return {};
    throw new Error("unexpected operation");
  });
  const session = new RemoteDesktopViewerSession(send as DesktopViewerRequest);
  return { session, send };
}

it("only accepts an explicit protected desktop start with control", () => {
  const start = { op: "start", displayId: display.id, privacyScreenOnStart: true, control: true };
  expect(parseRemoteDesktopRequest(start)).toEqual(start);
  for (const patch of [
    { control: false }, { control: undefined }, { privacyScreenOnStart: 1 },
    { privacyScreenOnStart: false }, { privacyScreenOnStart: "true" },
    { handoff: "handoff" }, { screen: { plugin: "demo", id: "preview" } },
  ])
    expect(() => parseRemoteDesktopRequest({ ...start, ...patch })).toThrow("INVALID_REQUEST");
  for (const project of [handoffWindowCapabilities, liveScreenCapabilities])
    expect(project(caps)).not.toHaveProperty("privacyScreenOnStart");
});

it.each([{}, { resume: true }, { takeover: true }])(
  "withholds the lease until the host confirms protection for %o",
  async (mode) => {
    let release!: () => void;
    const pending = new Promise<void>((done) => { release = done; });
    const entered = vi.fn();
    const { session, send } = setup(caps, async () => {
      await pending;
      return confirmed;
    });
    const connecting = session.connect({ ...options, ...mode, onPrivacyStart: entered });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(entered).toHaveBeenCalledOnce();
    expect(send.mock.calls[1][0]).toEqual({
      op: "start", displayId: display.id, control: true, privacyScreenOnStart: true, ...mode,
    });
    expect(session.lease).toBeNull();
    release();
    expect((await connecting).lease).toMatchObject(confirmed);
    expect(session.lease?.privacyActive).toBe(true);
  },
);

it.each([
  [{ privacyScreen: false }, false],
  [{ privacyScreen: false, privacyScreenOnStart: false }, false],
  [{ privacyScreen: undefined, privacyScreenOnStart: false }, false],
  [{ privacyScreenOnStart: undefined }, true],
  [{ privacyScreenOnStart: false }, true],
  [{ autoControl: false }, false],
  [{ autoControl: false, privacyScreenOnStart: false }, false],
  [{ autoControl: undefined, privacyScreenOnStart: false }, false],
  [{ canControl: false }, false],
  [{ privacyScreenOnStart: false, canControl: false }, false],
  [{ privacyScreenOnStart: false, displays: [] }, false],
  [
    {
      privacyScreenOnStart: false,
      permissions: { screenRecording: "missing" as const, accessibility: "granted" as const },
    },
    false,
  ],
  [{ platform: "linux", privacyScreenOnStart: false }, false],
])("never starts an unprotected fallback when capabilities change %o", async (change, unsupported) => {
  const { session, send } = setup({ ...caps, ...change });
  const caught = await session.connect(options).catch((error) => error);
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("DESKTOP_PRIVACY_UNAVAILABLE");
  expect(isRemoteDesktopPrivacyStartUnsupported(caught)).toBe(unsupported);
  expect(send).toHaveBeenCalledTimes(1);
  expect(session.lease).toBeNull();
});

it("does not mark preference errors or unconfirmed starts as unsupported", async () => {
  const { session: prefSession } = setup({ ...caps, privacyScreenOnStart: false });
  const prefError = await prefSession
    .connect({
      ...options,
      requirePrivacy: () => {
        throw new Error("DESKTOP_PRIVACY_UNAVAILABLE");
      },
    })
    .catch((error) => error);
  expect(isRemoteDesktopPrivacyStartUnsupported(prefError)).toBe(false);

  const { session: startSession } = setup(caps, () => ({ ...confirmed, privacyActive: false }));
  const startError = await startSession.connect(options).catch((error) => error);
  expect(isRemoteDesktopPrivacyStartUnsupported(startError)).toBe(false);
});

it.each([
  { privacyActive: undefined }, { privacyActive: 1 }, { controlling: false },
  { display: { ...display, id: "other" } }, { display: undefined },
  { window: { app: "other" } }, { screen: { plugin: "demo", id: "preview" } },
])(
  "retires an unconfirmed lease without exposing it %o",
  async (reply) => {
    const { session, send } = setup(caps, () => ({ ...confirmed, ...reply }));
    await expect(session.connect(options)).rejects.toThrow("DESKTOP_PRIVACY_UNAVAILABLE");
    expect(send.mock.calls.map(([r]) => r.op)).toEqual(["capabilities", "start", "stop"]);
    expect(send.mock.calls[2][0]).toEqual({ op: "stop", lease: confirmed.lease });
    expect(session.lease).toBeNull();
  },
);

it("does not send start when a slow preference belongs to a cancelled attempt", async () => {
  const { session, send } = setup();
  let finish!: (value: boolean) => void;
  const requirePrivacy = vi.fn(() => new Promise<boolean>((done) => { finish = done; }));
  const connecting = session.connect({ ...options, requirePrivacy });
  await vi.waitFor(() => expect(requirePrivacy).toHaveBeenCalledOnce());
  const stop = session.stop();
  finish(true);
  await expect(connecting).rejects.toThrow("DESKTOP_VIDEO_STOPPED");
  await stop;
  expect(send).toHaveBeenCalledTimes(1);
});

it("stops a late confirmed lease when the viewer closed during startup", async () => {
  let confirm!: () => void;
  const pending = new Promise<void>((done) => { confirm = done; });
  const { session, send } = setup(caps, async () => {
    await pending;
    return confirmed;
  });
  const connecting = session.connect(options);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  const stop = session.stop();
  confirm();
  await expect(connecting).rejects.toThrow("DESKTOP_VIDEO_STOPPED");
  await stop;
  expect(send.mock.calls.map(([r]) => r.op)).toEqual(["capabilities", "start", "stop"]);
  expect(session.lease).toBeNull();
});

it("never retries an expired protection handshake as a normal start", async () => {
  const { session, send } = setup(caps, () => {
    throw new Error("DESKTOP_PRIVACY_TIMEOUT");
  });
  await expect(session.connect({ ...options, resume: true })).rejects.toThrow("DESKTOP_PRIVACY_TIMEOUT");
  expect(send.mock.calls.map(([r]) => r.op)).toEqual(["capabilities", "start"]);
  expect(session.lease).toBeNull();
});

it.each([
  [new Error("INVOKE_TIMEOUT"), "DESKTOP_PRIVACY_TIMEOUT"],
  [Object.assign(new Error("transport"), { code: "DEVICE_LINK_TIMEOUT" }), "DESKTOP_PRIVACY_TIMEOUT"],
  [new Error("DESKTOP_BUSY"), "DESKTOP_BUSY"],
  [new Error("ACCESS_REVOKED"), "ACCESS_REVOKED"],
])("distinguishes protected start timeouts from other failures %o", async (failure, code) => {
  const { session, send } = setup(caps, () => { throw failure; });
  await expect(session.connect(options)).rejects.toThrow(code);
  expect(send.mock.calls.map(([r]) => r.op)).toEqual(["capabilities", "start"]);
  expect(session.lease).toBeNull();
});

it("times out an unanswered protected start and retires only its late lease", async () => {
  vi.useFakeTimers();
  try {
    let finish!: (result: typeof confirmed) => void;
    let beforeSend!: () => void;
    const late = new Promise<typeof confirmed>((resolve) => { finish = resolve; });
    const next = { ...confirmed, lease: "new" };
    const stops: string[] = [];
    const session = new RemoteDesktopViewerSession((async (r, check) => {
      if (r.op === "capabilities") return caps;
      if (r.op === "stop") return stops.push(r.lease);
      if (r.op !== "start") throw new Error("unexpected operation");
      if (r.takeover) return next;
      beforeSend = check!;
      return late;
    }) as DesktopViewerRequest);
    const failure = vi.fn();
    const pending = session.connect(options).catch(failure);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(failure).not.toHaveBeenCalled();
    expect(beforeSend).not.toThrow();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toHaveBeenCalledWith(new Error("DESKTOP_PRIVACY_TIMEOUT"));
    await pending;
    expect(beforeSend).toThrow();
    expect(session.lease).toBeNull();
    await session.connect({ ...options, takeover: true });
    finish(confirmed);
    await vi.advanceTimersByTimeAsync(1);
    expect(stops).toEqual([confirmed.lease]);
    expect(session.lease).toBe(next);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("cannot start after an unresolved privacy preference times out", async () => {
  vi.useFakeTimers();
  try {
    const { session, send } = setup();
    let decide!: (value: boolean) => void;
    const preference = new Promise<boolean>((resolve) => { decide = resolve; });
    const failure = vi.fn();
    void session.connect({ ...options, requirePrivacy: () => preference }).catch(failure);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(failure).toHaveBeenCalledWith(new Error("DESKTOP_PRIVACY_TIMEOUT"));
    decide(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls.map(([r]) => r.op)).toEqual(["capabilities"]);
    expect(session.lease).toBeNull();
    await session.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("bounds a cancelled protection cleanup and forwards the explicit lock request", async () => {
  vi.useFakeTimers();
  try {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const send = vi.fn(async (r: RemoteDesktopRequest) => {
      if (r.op === "capabilities") return caps;
      if (r.op === "start") {
        await pending;
        return confirmed;
      }
      return new Promise(() => {});
    });
    const session = new RemoteDesktopViewerSession(send as DesktopViewerRequest);
    const failure = vi.fn();
    void session.connect(options).catch(failure);
    await vi.advanceTimersByTimeAsync(1);
    const closed = vi.fn();
    void session.stop(true).then(closed);
    finish();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(send.mock.calls[2][0]).toEqual({ op: "stop", lease: confirmed.lease, lockScreen: true });
    expect(failure).toHaveBeenCalledWith(new Error("DESKTOP_VIDEO_STOPPED"));
    expect(closed).toHaveBeenCalledOnce();
    expect(session.lease).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("propagates late-lease retirement errors and timeouts when stop requests strict confirmation", async () => {
  vi.useFakeTimers();
  try {
    let finishReject!: () => void;
    const pendingReject = new Promise<void>((resolve) => {
      finishReject = resolve;
    });
    const rejectingSession = new RemoteDesktopViewerSession((async (r) => {
      if (r.op === "capabilities") return caps;
      if (r.op === "start") {
        await pendingReject;
        return confirmed;
      }
      if (r.op === "stop") throw new Error("DESKTOP_LOCK_FAILED");
      return {};
    }) as DesktopViewerRequest);
    const rejectedConnect = rejectingSession.connect(options).catch(() => {});
    await vi.advanceTimersByTimeAsync(1);
    const strictRejectStop = rejectingSession.stop(true, false, {
      propagateRetireError: true,
    });
    const strictRejectCheck = expect(strictRejectStop).rejects.toThrow(
      "DESKTOP_LOCK_FAILED",
    );
    finishReject();
    await rejectedConnect;
    await strictRejectCheck;

    let finishTimeout!: () => void;
    const pendingTimeout = new Promise<void>((resolve) => {
      finishTimeout = resolve;
    });
    const hangingSession = new RemoteDesktopViewerSession((async (r) => {
      if (r.op === "capabilities") return caps;
      if (r.op === "start") {
        await pendingTimeout;
        return confirmed;
      }
      return new Promise(() => {});
    }) as DesktopViewerRequest);
    const hangingConnect = hangingSession.connect(options).catch(() => {});
    await vi.advanceTimersByTimeAsync(1);
    const strictTimeoutStop = hangingSession.stop(true, false, {
      propagateRetireError: true,
    });
    const strictTimeoutCheck = expect(strictTimeoutStop).rejects.toThrow(
      "DESKTOP_PRIVACY_TIMEOUT",
    );
    finishTimeout();
    await vi.advanceTimersByTimeAsync(12_000);
    await hangingConnect;
    await strictTimeoutCheck;
  } finally {
    vi.useRealTimers();
  }
});

it("waits for the host to retire an unconfirmed lease before returning failure", async () => {
  let retire!: () => void;
  let called!: () => void;
  const stopped = new Promise<void>((resolve) => { retire = resolve; });
  const stopping = new Promise<void>((resolve) => { called = resolve; });
  const session = new RemoteDesktopViewerSession((async (r) => {
    if (r.op === "capabilities") return caps;
    if (r.op === "start") return { ...confirmed, privacyActive: "true" };
    if (r.op !== "stop") throw new Error("unexpected operation");
    called();
    return stopped;
  }) as DesktopViewerRequest);
  const failure = vi.fn();
  const connection = session.connect(options).catch(failure);
  await stopping;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(session.lease).toBeNull();
  expect(failure).not.toHaveBeenCalled();
  retire();
  await connection;
  expect(failure).toHaveBeenCalledWith(new Error("DESKTOP_PRIVACY_UNAVAILABLE"));
});

it("fails closed even when an unconfirmed host never replies to stop", async () => {
  vi.useFakeTimers();
  try {
    const send = vi.fn(async (r: RemoteDesktopRequest) => {
      if (r.op === "capabilities") return caps;
      if (r.op === "start") return { ...confirmed, privacyActive: false };
      return new Promise(() => {});
    });
    const session = new RemoteDesktopViewerSession(send as DesktopViewerRequest);
    const failure = vi.fn();
    void session.connect(options).catch(failure);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(send.mock.calls.map(([r]) => r.op)).toEqual(["capabilities", "start", "stop"]);
    expect(session.lease).toBeNull();
    expect(failure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toHaveBeenCalledWith(new Error("DESKTOP_PRIVACY_UNAVAILABLE"));
    expect(session.lease).toBeNull();
    await session.stop();
  } finally {
    vi.useRealTimers();
  }
});

it("leaves the normal transport deadline in place for an unprotected start", async () => {
  vi.useFakeTimers();
  try {
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => { finish = resolve; });
    const { session } = setup(caps, async () => {
      await wait;
      return { display, lease: "normal", controlling: true };
    });
    const pending = session.connect({ ...options, requirePrivacy: () => false });
    await vi.advanceTimersByTimeAsync(15_000);
    finish();
    await expect(pending).resolves.toMatchObject({ lease: { lease: "normal" } });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("leaves ordinary connections unchanged and identifies terminal protection errors", async () => {
  const { session, send } = setup(caps, () => ({ display, lease: "normal", controlling: true }));
  const enter = vi.fn();
  await session.connect({ ...options, requirePrivacy: () => false, onPrivacyStart: enter });
  expect(enter).not.toHaveBeenCalled();
  expect(send.mock.calls[1][0]).toEqual({ op: "start", displayId: display.id, control: true });
  expect(remoteDesktopFailureKey("DESKTOP_PRIVACY_UNAVAILABLE")).toBe("privacyStartFailed");
  expect(remoteDesktopFailureKey("DESKTOP_PRIVACY_TIMEOUT")).toBe("privacyStartTimeout");
});

it.each([{}, { resume: true }, { takeover: true }])(
  "refuses to substitute a missing protected display and retries when it returns %o",
  async (mode) => {
    const target = { ...display, id: "second" };
    const available = { ...caps, displays: [display] };
    const { session, send } = setup(available, () => ({
      ...confirmed,
      display: available.displays.at(-1),
    }));
    const selected = { ...options, ...mode, displayId: target.id };
    await expect(session.connect(selected)).rejects.toThrow("DESKTOP_PRIVACY_UNAVAILABLE");
    expect(session.lease).toBeNull();
    expect(send.mock.calls.map(([request]) => request.op)).toEqual(["capabilities"]);
    available.displays.push(target);
    await expect(session.connect(selected)).resolves.toMatchObject({
      lease: { display: target, controlling: true, privacyActive: true },
    });
    expect(send.mock.calls.map(([request]) => request.op)).toEqual(["capabilities", "capabilities", "start"]);
    expect(send.mock.calls[2][0]).toMatchObject({ displayId: target.id, privacyScreenOnStart: true });
    await session.stop();
  },
);
