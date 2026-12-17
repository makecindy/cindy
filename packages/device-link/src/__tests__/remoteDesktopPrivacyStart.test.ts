import { expect, it, vi } from "vitest";
import {
  parseRemoteDesktopRequest,
  type RemoteDesktopCapabilities,
  type RemoteDesktopRequest,
} from "../remoteDesktop";
import {
  handoffWindowCapabilities,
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
  { privacyScreen: false }, { privacyScreenOnStart: undefined },
  { autoControl: false }, { canControl: false },
])("never starts an unprotected fallback when capabilities change %o", async (change) => {
  const { session, send } = setup({ ...caps, ...change });
  await expect(session.connect(options)).rejects.toThrow("DESKTOP_PRIVACY_UNAVAILABLE");
  expect(send).toHaveBeenCalledTimes(1);
  expect(session.lease).toBeNull();
});

it.each([{ privacyActive: undefined }, { privacyActive: 1 }, { controlling: false }])(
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

it("leaves ordinary connections unchanged and identifies terminal protection errors", async () => {
  const { session, send } = setup(caps, () => ({ display, lease: "normal", controlling: true }));
  const enter = vi.fn();
  await session.connect({ ...options, requirePrivacy: () => false, onPrivacyStart: enter });
  expect(enter).not.toHaveBeenCalled();
  expect(send.mock.calls[1][0]).toEqual({ op: "start", displayId: display.id, control: true });
  expect(remoteDesktopFailureKey("DESKTOP_PRIVACY_UNAVAILABLE")).toBe("privacyStartFailed");
  expect(remoteDesktopFailureKey("DESKTOP_PRIVACY_TIMEOUT")).toBe("privacyStartTimeout");
});
