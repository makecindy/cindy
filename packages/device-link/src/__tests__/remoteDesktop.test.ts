import { describe, expect, it } from "vitest";
import {
  isDesktopInput,
  runningLiveScreens,
  parseRemoteDesktopRequest,
  REMOTE_DESKTOP_CHANNEL,
  isDesktopPermission,
  remoteDesktopVideoSettingsWire,
  isRemoteDesktopChannelRequest,
  parseRemoteDesktopChannelRequest,
  parseRemoteDesktopChannelReply,
  isLiveScreenOnlyInput,
  parseRemoteDesktopSessionsReply,
  parseRemoteDesktopForceStopReply,
  parseRemoteDesktopStandaloneLockReply,
} from "../remoteDesktop";
import { REMOTE_INVOKE_ALLOWLIST, PUSH_FORWARD_ALLOWLIST } from "../allowlist";
import { mergeAgentNetDeviceRow, normalizeAgentNetReportedName } from "../deviceNameMerge";
import type { DeviceView } from "../protocol";

it("accepts an optional bounded display hint without changing legacy capabilities requests", () => {
  const request = { op: "capabilities" };
  expect(parseRemoteDesktopRequest(request)).toEqual(request);
  for (const displayId of ["win:DISPLAY2", "-123", "a".repeat(128)])
    expect(parseRemoteDesktopRequest({ ...request, displayId })).toEqual({ ...request, displayId });
  for (const displayId of ["", null, 5, "a".repeat(129)])
    expect(() => parseRemoteDesktopRequest({ ...request, displayId })).toThrow("INVALID_REQUEST");
});

it("validates physical display switches and keeps window moves out of raw input", () => {
  const request = { op: "switchDisplay", lease: "lease", displayId: "2", serial: 42 };
  expect(parseRemoteDesktopRequest(request)).toEqual(request);
  expect(isRemoteDesktopChannelRequest(parseRemoteDesktopRequest(request))).toBe(true);
  for (const serial of [-1, 0.5, "42", Number.MAX_SAFE_INTEGER + 1])
    expect(() => parseRemoteDesktopRequest({ ...request, serial })).toThrow("INVALID_REQUEST");
  expect(() => parseRemoteDesktopRequest({ ...request, displayId: "" })).toThrow("INVALID_REQUEST");
  expect(isDesktopInput({ kind: "moveWindowHere", displayId: "2" })).toBe(false);
  expect(isDesktopInput({ kind: "switchInputSource" })).toBe(false);
  expect(parseRemoteDesktopRequest({ op: "moveWindowHere", lease: "lease", displayId: "2" }))
    .toEqual({ op: "moveWindowHere", lease: "lease" });
  expect(parseRemoteDesktopRequest({ op: "switchInputSource", lease: "lease" }))
    .toEqual({ op: "switchInputSource", lease: "lease" });
  expect(isRemoteDesktopChannelRequest(parseRemoteDesktopRequest({ op: "switchInputSource", lease: "lease" }))).toBe(true);
  for (const code of ["CapsLock", "ShiftRight", "ControlRight", "AltRight", "MetaRight"]) {
    expect(isDesktopInput({ kind: "key", code, down: true })).toBe(true);
  }
});

it('normalizes Agent-Net hello names to the relay metadata contract', () => {
  expect(normalizeAgentNetReportedName('x'.repeat(100))).toHaveLength(64);
  expect(normalizeAgentNetReportedName(' \u0000\u001f ')).toBe('Cindy Host');
  expect(normalizeAgentNetReportedName('👩‍💻'.repeat(40))).toBe('👩‍💻'.repeat(12));
});
describe("remote desktop wire boundary", () => {
  it.each([
    { op: "start", displayId: "1" },
    { op: "heartbeat", lease: "a" },
  ])(
    "accepts an optional boolean lock policy on $op without changing legacy requests",
    (request) => {
      expect(parseRemoteDesktopRequest(request)).toEqual(request);
      for (const lockOnExit of [true, false])
        expect(parseRemoteDesktopRequest({ ...request, lockOnExit })).toEqual({
          ...request,
          lockOnExit,
        });
      for (const lockOnExit of ["true", 1, null, {}])
        expect(() =>
          parseRemoteDesktopRequest({ ...request, lockOnExit }),
        ).toThrow("INVALID_REQUEST");
    },
  );
  it("preserves legacy stop and accepts only a boolean explicit lock request", () => {
    expect(parseRemoteDesktopRequest({ op: "stop", lease: "a" })).toEqual({ op: "stop", lease: "a" });
    expect(parseRemoteDesktopRequest({ op: "stop", lease: "a", lockScreen: true })).toEqual({ op: "stop", lease: "a", lockScreen: true });
    for (const lockScreen of ["true", 1, null, {}])
      expect(() => parseRemoteDesktopRequest({ op: "stop", lease: "a", lockScreen })).toThrow("INVALID_REQUEST");
  });
  it("accepts old starts and validates the optional recovery flag", () => {
    expect(parseRemoteDesktopRequest({ op: "start", displayId: "1" })).toEqual({
      op: "start",
      displayId: "1",
    });
    expect(
      parseRemoteDesktopRequest({
        op: "start",
        displayId: "1",
        resume: true,
      }),
    ).toEqual({ op: "start", displayId: "1", resume: true });
    for (const resume of ["", 1, null])
      expect(() =>
        parseRemoteDesktopRequest({ op: "start", displayId: "1", resume }),
      ).toThrow("INVALID_REQUEST");
  });
  it("carries a 代输入 request id on start, never a window of the viewer's choosing", () => {
    expect(parseRemoteDesktopRequest({ op: "start", displayId: "1", handoff: "req_1-a" })).toEqual({
      op: "start",
      displayId: "1",
      handoff: "req_1-a",
    });
    for (const handoff of ["", "a b", "x".repeat(129), 42, null, { window: 7 }])
      expect(() => parseRemoteDesktopRequest({ op: "start", displayId: "1", handoff })).toThrow("INVALID_REQUEST");
  });
  it("limits permission actions to status and the dedicated guide", () => {
    expect(
      parseRemoteDesktopRequest({ op: "permissions", action: "guide" }),
    ).toEqual({ op: "permissions", action: "guide" });
    expect(() =>
      parseRemoteDesktopRequest({ op: "permissions", action: "openExternal" }),
    ).toThrow();
    expect(isDesktopPermission("accessibility")).toBe(true);
    expect(isDesktopPermission("https://example.com")).toBe(false);
    expect(isDesktopPermission("fullDiskAccess")).toBe(false);
  });
  it("adds only a business invoke channel, never a broadcast", () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(REMOTE_DESKTOP_CHANNEL)).toBe(true);
    expect(PUSH_FORWARD_ALLOWLIST.has(REMOTE_DESKTOP_CHANNEL)).toBe(false);
  });
  it.each([
    { kind: "move", x: NaN, y: 0 },
    { kind: "move", x: -1, y: 0 },
    { kind: "button", x: 0, y: 0, button: 5, down: true },
    { kind: "key", code: "shell", down: true },
    { kind: "text", text: "a".repeat(4097) },
    { kind: "scroll", dx: 1, dy: Infinity },
  ])("rejects malformed input %j", (value) => {
    expect(isDesktopInput(value)).toBe(false);
  });
  it("bounds batches, SDP, and sequence numbers", () => {
    expect(() =>
      parseRemoteDesktopRequest({
        op: "input",
        lease: "a",
        sequence: -1,
        events: [],
      }),
    ).toThrow();
    expect(() =>
      parseRemoteDesktopRequest({
        op: "input",
        lease: "a",
        sequence: 1,
        events: Array(65).fill({ kind: "release" }),
      }),
    ).toThrow();
    expect(() =>
      parseRemoteDesktopRequest({
        op: "offer",
        lease: "a",
        sdp: "x".repeat(64001),
      }),
    ).toThrow();
  });
  describe("video quality tiers", () => {
    const offer = (settings: unknown) =>
      parseRemoteDesktopRequest({ op: "offer", lease: "a", sdp: "s", settings });
    it("keeps only the tier, so hosts own the concrete encoder budget", () => {
      for (const quality of ["auto", "saver", "hd"] as const)
        expect(
          offer(remoteDesktopVideoSettingsWire({ fps: 60, quality, audio: true })),
        ).toMatchObject({
          settings: { fps: 60, quality, audio: true },
        });
      expect(
        offer({ fps: 30, quality: "hd", bitrate: 20_000_000, audio: false }),
      ).toEqual({
        op: "offer",
        lease: "a",
        sdp: "s",
        settings: { fps: 30, quality: "hd", audio: false },
      });
    });
    it("maps bitrate-only settings from older viewers onto tiers", () => {
      for (const [bitrate, quality] of [
        [0, "auto"],
        [2_000_000, "saver"],
        [8_000_000, "hd"],
        [20_000_000, "hd"],
      ] as const)
        expect(offer({ fps: 30, bitrate, audio: false })).toMatchObject({
          settings: { fps: 30, quality, audio: false },
        });
    });
    it("sends a legacy bitrate that older hosts accept, also for unknown future tiers", () => {
      expect(
        [ "auto", "saver", "hd" ].map(
          (quality) =>
            remoteDesktopVideoSettingsWire({
              fps: 30,
              quality: quality as "auto" | "saver" | "hd",
              audio: false,
            }).bitrate,
        ),
      ).toEqual([0, 2_000_000, 20_000_000]);
      expect(
        offer({ fps: 30, quality: "ultra", bitrate: 20_000_000, audio: false }),
      ).toMatchObject({ settings: { quality: "hd" } });
      expect(
        remoteDesktopVideoSettingsWire({ fps: 60, quality: "saver", audio: false }),
      ).toEqual({ fps: 60, quality: "saver", audio: false, bitrate: 2_000_000 });
      expect(
        remoteDesktopVideoSettingsWire({ fps: 60, quality: "auto", audio: false }).fps,
      ).toBe(60);
    });
    it.each([
      { fps: 30, audio: false },
      { fps: 30, quality: "ultra", audio: false },
      { fps: 30, bitrate: 5_000_000, audio: false },
      { fps: 24, quality: "auto", audio: false },
      { fps: 30, quality: "auto", audio: "yes" },
      null,
    ])("rejects invalid settings %j", (settings) => {
      expect(() => offer(settings)).toThrow("INVALID_REQUEST");
    });
  });
});

describe("remote desktop channel requests", () => {
  it("allows only small lease-scoped control operations", () => {
    const allowed = [
      { op: "control", lease: "l", enabled: true },
      { op: "heartbeat", lease: "l", lockOnExit: true },
      { op: "presentation", lease: "l", enabled: false },
      { op: "hostMute", lease: "l", enabled: true },
      { op: "privacyScreen", lease: "l", enabled: true },
      { op: "windowAction", lease: "l", action: "desktop" },
      { op: "displayModes", lease: "l" },
      { op: "clipboardSync", lease: "l", enabled: true },
      { op: "clipboardVersion", lease: "l" },
    ] as const;
    for (const request of allowed)
      expect(isRemoteDesktopChannelRequest(request as never)).toBe(true);
    for (const request of [
      { op: "capabilities" },
      { op: "start", displayId: "1" },
      { op: "offer", lease: "l", sdp: "x" },
      { op: "frame", lease: "l" },
      { op: "stop", lease: "l" },
      { op: "resolution", lease: "l", modeId: "1" },
      { op: "viewerDisplay", lease: "l", width: 900, height: 1600 },
      { op: "windowAction", lease: "l", action: "list" },
      { op: "clipboard", lease: "l", action: "copy" },
    ])
      expect(isRemoteDesktopChannelRequest(request as never)).toBe(false);
  });

  it("parses request envelopes with a bounded id and a validated payload", () => {
    const request = { op: "hostMute", lease: "l", enabled: true };
    expect(
      parseRemoteDesktopChannelRequest({ type: "request", id: "a-1", request }),
    ).toEqual({ type: "request", id: "a-1", request });
    expect(parseRemoteDesktopChannelRequest({ sequence: 1, events: [] })).toBe(
      null,
    );
    for (const id of ["", "a".repeat(65), "has space", 7])
      expect(
        parseRemoteDesktopChannelRequest({ type: "request", id, request }),
      ).toBe(null);
    expect(() =>
      parseRemoteDesktopChannelRequest({
        type: "request",
        id: "a",
        request: { op: "start", displayId: "1" },
      }),
    ).toThrow("INVALID_REQUEST");
    expect(() =>
      parseRemoteDesktopChannelRequest({
        type: "request",
        id: "a",
        request: { op: "hostMute", lease: "l", enabled: "yes" },
      }),
    ).toThrow();
  });

  it("parses replies and reduces unknown errors to a stable code", () => {
    expect(
      parseRemoteDesktopChannelReply({
        type: "reply",
        id: "a",
        ok: true,
        result: { controlling: true },
      }),
    ).toEqual({
      type: "reply",
      id: "a",
      ok: true,
      result: { controlling: true },
    });
    expect(
      parseRemoteDesktopChannelReply({
        type: "reply",
        id: "a",
        ok: false,
        error: "DESKTOP_VIEW_ONLY",
      }),
    ).toEqual({
      type: "reply",
      id: "a",
      ok: false,
      error: "DESKTOP_VIEW_ONLY",
    });
    for (const error of [undefined, "free text", "x".repeat(80), 3])
      expect(
        parseRemoteDesktopChannelReply({
          type: "reply",
          id: "a",
          ok: false,
          error,
        }),
      ).toMatchObject({ ok: false, error: "DESKTOP_REQUEST_FAILED" });
    expect(parseRemoteDesktopChannelReply({ type: "cursor" })).toBe(null);
  });
});

describe("remote desktop viewerHidden", () => {
  it("parses a lease-scoped boolean and stays off the media channel", () => {
    for (const hidden of [true, false]) {
      const request = { op: "viewerHidden", lease: "l", hidden };
      expect(parseRemoteDesktopRequest({ ...request, extra: 1 })).toEqual(request);
      expect(isRemoteDesktopChannelRequest(request as never)).toBe(false);
    }
    for (const hidden of [undefined, "yes", 1])
      expect(() => parseRemoteDesktopRequest({ op: "viewerHidden", lease: "l", hidden })).toThrow(
        "INVALID_REQUEST",
      );
    expect(() => parseRemoteDesktopRequest({ op: "viewerHidden", hidden: true })).toThrow(
      "INVALID_LEASE",
    );
  });

  it("parses optional offer.iceRoute and rejects invalid route overrides", () => {
    for (const iceRoute of ["all", "direct", "relay"] as const) {
      expect(
        parseRemoteDesktopRequest({
          op: "offer",
          lease: "l",
          sdp: "v=0",
          attemptId: "a1",
          iceRegion: "sg-accel",
          iceRoute,
        }),
      ).toEqual({
        op: "offer",
        lease: "l",
        sdp: "v=0",
        attemptId: "a1",
        iceRegion: "sg-accel",
        iceRoute,
      });
    }
    for (const iceRoute of ["auto", "turn", "", 1, null]) {
      expect(() =>
        parseRemoteDesktopRequest({
          op: "offer",
          lease: "l",
          sdp: "v=0",
          iceRoute,
        }),
      ).toThrow("INVALID_REQUEST");
    }
  });
});

it.each([{ op: "start", displayId: "1" }, { op: "heartbeat", lease: "a" }])(
  "validates the optional idle duration on $op", (request) => {
    expect(parseRemoteDesktopRequest(request)).toEqual(request);
    for (const idleTimeoutMinutes of [0, 1, 5, 10, 15, 30])
      expect(parseRemoteDesktopRequest({ ...request, idleTimeoutMinutes })).toEqual({ ...request, idleTimeoutMinutes });
    for (const idleTimeoutMinutes of [-1, 0.5, 2, 60, Infinity, NaN, "5", null, true])
      expect(() => parseRemoteDesktopRequest({ ...request, idleTimeoutMinutes })).toThrow("INVALID_REQUEST");
  },
);

describe("remote desktop live screens", () => {
  it("parses a listed screen on start and refuses one combined with a window view", () => {
    const screen = { plugin: "_ns__acme__sim", id: "AB-12.3:x" };
    expect(parseRemoteDesktopRequest({ op: "screens", extra: 1 })).toEqual({ op: "screens" });
    expect(
      parseRemoteDesktopRequest({ op: "start", displayId: "live-screen", screen: { ...screen, extra: 1 } }),
    ).toEqual({ op: "start", displayId: "live-screen", screen });
    for (const bad of [
      null,
      "sim|1",
      { plugin: "a/b", id: "1" },
      { plugin: "sim", id: "x".repeat(129) },
      { plugin: "sim", id: "a b" },
    ])
      expect(() =>
        parseRemoteDesktopRequest({ op: "start", displayId: "live-screen", screen: bad }),
      ).toThrow("INVALID_REQUEST");
    expect(() =>
      parseRemoteDesktopRequest({ op: "start", displayId: "x", screen, handoff: "req1" }),
    ).toThrow("INVALID_REQUEST");
  });

  it("accepts every-contact touch snapshots and listed buttons, nothing looser", () => {
    const touch = {
      kind: "touch",
      touches: [
        { id: 0, x: 0, y: 1, phase: "began" },
        { id: 1, x: 0.5, y: 0.5, phase: "stationary" },
      ],
      edge: "bottom",
    };
    expect(isDesktopInput(touch)).toBe(true);
    expect(isDesktopInput({ kind: "touch", touches: [] })).toBe(true);
    expect(isDesktopInput({ kind: "press", button: "volume-up" })).toBe(true);
    for (const bad of [
      { ...touch, edge: "middle" },
      { kind: "touch", touches: [{ id: 0, x: 1.1, y: 0, phase: "moved" }] },
      { kind: "touch", touches: [{ id: 10, x: 0, y: 0, phase: "moved" }] },
      { kind: "touch", touches: [{ id: 0, x: 0, y: 0, phase: "hover" }] },
      { kind: "touch", touches: [{ id: 2, x: 0, y: 0, phase: "moved" }, { id: 2, x: 1, y: 1, phase: "moved" }] },
      { kind: "touch", touches: Array.from({ length: 11 }, (_, id) => ({ id, x: 0, y: 0, phase: "moved" })) },
      { kind: "press", button: "Home" },
      { kind: "press", button: "x".repeat(33) },
    ])
      expect(isDesktopInput(bad)).toBe(false);
    expect(isLiveScreenOnlyInput(touch as never)).toBe(true);
    expect(isLiveScreenOnlyInput({ kind: "text", text: "a" })).toBe(false);
  });
});

it("validates attested logical identity separately from physical screen routing", () => {
  const screen = {
    plugin: "helper",
    pluginName: "Helper",
    id: "phone",
    name: "Phone",
    platform: "ios",
    state: "running",
    taskIds: [],
  };
  expect(
    runningLiveScreens({
      screens: [{ ...screen, pluginIdentity: "_ns__acme__helper" }],
    }),
  ).toHaveLength(1);
  for (const pluginIdentity of [null, 1, {}, "bad/source"])
    expect(
      runningLiveScreens({ screens: [{ ...screen, pluginIdentity }] }),
    ).toEqual([]);
  expect(runningLiveScreens({ screens: [screen] })).toHaveLength(1);
});

it("preserves the expected source constraint on a device start", () => {
  const screen = {
    plugin: "helper",
    id: "phone",
    pluginIdentity: "_ns__acme__helper",
  };
  expect(
    parseRemoteDesktopRequest({
      op: "start",
      displayId: "live-screen",
      screen,
    }),
  ).toMatchObject({ screen });
  expect(() =>
    parseRemoteDesktopRequest({
      op: "start",
      displayId: "live-screen",
      screen: { ...screen, pluginIdentity: 1 },
    }),
  ).toThrow("INVALID_REQUEST");
});

it("merges optional remoteDesktopEnabled across V1 and V2 rows without leaking offline V1 false", () => {
  const base = (over: Partial<DeviceView>): DeviceView => ({
    deviceId: "peer-1",
    name: "Peer",
    selfName: "Peer",
    platform: "win32",
    appVersion: "0.1.150",
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    isSelf: false,
    ...over,
  });

  const onlineV2Only = mergeAgentNetDeviceRow(
    base({ online: false, remoteControlEnabled: false, remoteDesktopEnabled: false }),
    base({ online: true }),
  ).device;
  expect(onlineV2Only.online).toBe(true);
  expect(onlineV2Only).not.toHaveProperty("remoteDesktopEnabled");

  expect(
    mergeAgentNetDeviceRow(
      base({ online: true, remoteDesktopEnabled: false }),
      base({ online: true }),
    ).device.remoteDesktopEnabled,
  ).toBe(false);

  expect(
    mergeAgentNetDeviceRow(
      base({ online: true, remoteDesktopEnabled: false }),
      base({ online: true, remoteDesktopEnabled: true }),
    ).device.remoteDesktopEnabled,
  ).toBe(true);
});

it("parses optional multiDisplay on start and rejects invalid or conflicting combinations", () => {
  expect(
    parseRemoteDesktopRequest({ op: "start", displayId: "2", multiDisplay: true }),
  ).toEqual({ op: "start", displayId: "2", multiDisplay: true });
  expect(
    parseRemoteDesktopRequest({ op: "start", displayId: "2", multiDisplay: false }),
  ).toEqual({ op: "start", displayId: "2" });
  for (const multiDisplay of ["yes", 1, null, {}]) {
    expect(() =>
      parseRemoteDesktopRequest({ op: "start", displayId: "2", multiDisplay }),
    ).toThrow("INVALID_REQUEST");
  }
  expect(() =>
    parseRemoteDesktopRequest({
      op: "start",
      displayId: "1",
      handoff: "req1",
      multiDisplay: true,
    }),
  ).toThrow("INVALID_REQUEST");
  expect(() =>
    parseRemoteDesktopRequest({
      op: "start",
      displayId: "live-screen",
      screen: { plugin: "sim", id: "1" },
      multiDisplay: true,
    }),
  ).toThrow("INVALID_REQUEST");
});

it("parses sessions, forceStop, and standalone lockScreen requests and replies safely", () => {
  expect(parseRemoteDesktopRequest({ op: "sessions" })).toEqual({ op: "sessions" });
  expect(parseRemoteDesktopRequest({ op: "lockScreen" })).toEqual({ op: "lockScreen" });
  expect(parseRemoteDesktopRequest({ op: "forceStop" })).toEqual({ op: "forceStop" });
  expect(
    parseRemoteDesktopRequest({ op: "forceStop", peerDeviceId: "  peer-1  ", lockScreen: true }),
  ).toEqual({ op: "forceStop", peerDeviceId: "peer-1", lockScreen: true });
  expect(parseRemoteDesktopRequest({ op: "forceStop", lockScreen: false })).toEqual({ op: "forceStop" });
  for (const bad of [
    { op: "forceStop", peerDeviceId: "" },
    { op: "forceStop", peerDeviceId: "   " },
    { op: "forceStop", peerDeviceId: "x".repeat(257) },
    { op: "forceStop", peerDeviceId: 123 },
    { op: "forceStop", lockScreen: "yes" },
  ]) {
    expect(() => parseRemoteDesktopRequest(bad)).toThrow("INVALID_REQUEST");
  }
  expect(
    parseRemoteDesktopSessionsReply({
      sessions: [
        {
          peerDeviceId: " peer-1 ",
          displayIds: ["1", "2", "1", ""],
          controlling: true,
          privacyActive: true,
          kind: "desktop",
          ignoredLease: "secret",
        },
        { peerDeviceId: "", controlling: false, kind: "desktop" },
        { peerDeviceId: "peer-2", controlling: false, kind: "unknown" },
      ],
    }),
  ).toEqual({
    sessions: [
      {
        peerDeviceId: "peer-1",
        displayIds: ["1", "2"],
        controlling: true,
        privacyActive: true,
        kind: "desktop",
      },
    ],
  });
  expect(parseRemoteDesktopSessionsReply({ sessions: "bad" })).toBeNull();
  expect(parseRemoteDesktopForceStopReply({ stopped: 2, locked: true })).toEqual({
    stopped: 2,
    locked: true,
  });
  expect(parseRemoteDesktopForceStopReply({ stopped: -1 })).toBeNull();
  expect(parseRemoteDesktopStandaloneLockReply({ locked: true })).toEqual({ locked: true });
  expect(parseRemoteDesktopStandaloneLockReply({ locked: false })).toBeNull();
});
