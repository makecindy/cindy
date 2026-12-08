import { expect, it, vi } from "vitest";
import {
  desktopStunServers,
  resolveDesktopVideoIceConfig,
} from "../remoteDesktopIceConfig";
import { RemoteDesktopViewerMedia } from "../remoteDesktopViewerMedia";
import type { DesktopViewerRequest } from "../remoteDesktopViewerSession";

function viewer(lease: string, request: DesktopViewerRequest, regions = false) {
  const send = vi.fn();
  const onOfferFailure = vi.fn();
  const state = {
    lease: {
      lease,
      controlling: false,
      display: { id: "screen", name: "Screen", width: 800, height: 600 },
    },
    caps: {
      version: 1 as const,
      enabled: true,
      platform: "linux" as const,
      canControl: false,
      displays: [],
      ...(regions ? { trickleIce: true, iceRegion: true } : {}),
    },
    settings: { fps: 30 as const, quality: "auto" as const, audio: false },
  };
  const loadIce = vi.fn(() =>
    resolveDesktopVideoIceConfig(async () => (regions ? grouped() : {})),
  );
  const media = new RemoteDesktopViewerMedia({
    request,
    send,
    onOfferFailure,
    current: () => state,
    loadIce,
  });
  return {
    state,
    media,
    send,
    loadIce,
    onOfferFailure,
    config: (attemptId: string) =>
      media.handle({ type: "iceConfig", epoch: state.lease.lease, attemptId }),
    offer: (attemptId = "attempt") =>
      media.handle({
        type: "offer",
        epoch: state.lease.lease,
        attemptId,
        sdp: "offer",
      }),
  };
}

it("keeps consent pending local to one viewer and leaves other signaling untouched", async () => {
  const transport = vi.fn(async (request: { lease?: string }) => {
    if (request.lease === "waiting") throw new Error("DESKTOP_CAPTURE_PENDING");
    return { sdp: "answer" };
  });
  const waiting = viewer("waiting", transport as DesktopViewerRequest);
  const other = viewer("other", transport as DesktopViewerRequest);
  await Promise.all([waiting.config("attempt"), other.config("attempt")]);
  await Promise.all([waiting.offer(), other.offer()]);
  expect(waiting.send).toHaveBeenCalledWith({
    type: "fallback",
    epoch: "waiting",
    attemptId: "attempt",
    retry: true,
    capturePending: true,
  });
  expect(waiting.onOfferFailure).not.toHaveBeenCalled();
  expect(other.send).toHaveBeenCalledWith({
    type: "answer",
    epoch: "other",
    attemptId: "attempt",
    sdp: "answer",
  });
  expect(transport).toHaveBeenCalledTimes(2);
});

it("does not classify an ordinary video failure as consent and discards a retired result", async () => {
  const request = vi.fn(async () => {
    throw new Error("DESKTOP_VIDEO_UNAVAILABLE");
  });
  const h = viewer("lease", request);
  await h.config("attempt");
  await h.offer();
  expect(h.send).toHaveBeenLastCalledWith(
    expect.objectContaining({ capturePending: false }),
  );
  expect(h.onOfferFailure).toHaveBeenCalledOnce();
  h.send.mockClear();
  let reject!: (error: Error) => void;
  request.mockImplementationOnce(
    () =>
      new Promise<never>((_, no) => {
        reject = no;
      }),
  );
  await h.config("replacement");
  h.send.mockClear();
  const pending = h.offer("replacement");
  h.media.reset();
  reject(new Error("DESKTOP_CAPTURE_PENDING"));
  await pending;
  expect(h.send).not.toHaveBeenCalled();
  expect(h.onOfferFailure).toHaveBeenCalledOnce();
});

it("sends the tier with a legacy bitrate only to hosts that accept video settings", async () => {
  const request = vi.fn(async () => ({ sdp: "answer" }));
  const h = viewer("lease", request as unknown as DesktopViewerRequest);
  await h.config("attempt");
  await h.offer();
  expect(request).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ settings: expect.anything() }),
    expect.any(Function),
  );
  const caps = { videoSettings: true };
  const settings = {
    fps: 60 as const,
    quality: "saver" as const,
    audio: false,
  };
  const media = new RemoteDesktopViewerMedia({
    request: request as unknown as DesktopViewerRequest,
    send: vi.fn(),
    current: () => ({
      lease: {
        lease: "lease",
        controlling: false,
        display: { id: "s", name: "S", width: 1, height: 1 },
      },
      caps: {
        version: 1,
        enabled: true,
        platform: "darwin",
        canControl: true,
        displays: [],
        ...caps,
      },
      settings,
    }),
    loadIce: async () => ({ kind: "stun" }),
  });
  await media.handle({
    type: "iceConfig",
    epoch: "lease",
    attemptId: "attempt",
  });
  await media.handle({
    type: "offer",
    epoch: "lease",
    attemptId: "attempt",
    sdp: "offer",
  });
  expect(request).toHaveBeenLastCalledWith(
    expect.objectContaining({ settings: { ...settings, bitrate: 2_000_000 } }),
    expect.any(Function),
  );
});

const nodes = [0, 1, 2, 3].map((i) => ({
  urls: [
    `turn:node${i}.example.test:3478`,
    `turns:node${i}.example.test:5349?transport=tcp`,
  ],
  username: "unit",
  credential: "placeholder",
}));
const grouped = () => ({
  iceServers: nodes,
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  iceServerGroups: [
    { region: "east", indexes: [0, 1] },
    { region: "west", indexes: [2, 3] },
  ],
});

it("gives each peer one region, only advances on the active failed connection, and keeps control", async () => {
  let retire!: (reply: unknown) => void;
  const transport = vi.fn(async (request: Record<string, unknown>) =>
    request.retire
      ? new Promise((resolve) => {
          retire = resolve;
        })
      : { sdp: "answer" },
  );
  const h = viewer("lease", transport as unknown as DesktopViewerRequest, true);
  h.state.lease.controlling = true;
  async function attempt(id: string, region: string, servers: typeof nodes) {
    await h.config(id);
    expect(h.send).toHaveBeenLastCalledWith({
      type: "iceConfig",
      epoch: "lease",
      attemptId: id,
      iceServers: servers,
    });
    await h.offer(id);
    expect(transport).toHaveBeenLastCalledWith(
      {
        op: "offer",
        lease: "lease",
        attemptId: id,
        sdp: "offer",
        cursorOverlay: false,
        iceRegion: region,
      },
      expect.any(Function),
    );
  }
  await attempt("first", "east", nodes.slice(0, 2));
  h.media.retireAttempt();
  await attempt("display", "east", nodes.slice(0, 2));
  expect(h.media.fallback({ attemptId: "first", reason: "transport" })).toBe(
    false,
  );
  expect(
    h.media.fallback({ attemptId: "display", reason: "disconnected" }),
  ).toBe(true);
  await attempt("network", "east", nodes.slice(0, 2));
  expect(
    h.media.fallback({ attemptId: "network", reason: "connect-timeout" }),
  ).toBe(true);
  expect(h.media.fallback({ attemptId: "network", reason: "transport" })).toBe(
    false,
  );
  const pending = h.config("backup");
  expect(h.loadIce).toHaveBeenCalledTimes(3);
  expect(transport).toHaveBeenLastCalledWith(
    {
      op: "ice",
      lease: "lease",
      attemptId: "network",
      retire: true,
      after: 0,
      candidates: [],
    },
    expect.any(Function),
  );
  retire({ attemptId: "network", candidates: [], next: 0, complete: true });
  await pending;
  await attempt("backup", "west", nodes.slice(2));
  expect(
    h.media.fallback({ attemptId: "backup", reason: "connect-timeout" }),
  ).toBe(true);
  await attempt("next", "west", nodes.slice(2));
  expect(h.state.lease.controlling).toBe(true);
  expect(h.loadIce).toHaveBeenCalledTimes(5);
  expect(transport.mock.calls).toHaveLength(6);
});

it("keeps the primary when the close reply belongs to another attempt", async () => {
  const transport = vi.fn(async (request: Record<string, unknown>) =>
    request.retire
      ? { attemptId: "stale", candidates: [], next: 0, complete: true }
      : { sdp: "answer" },
  );
  const h = viewer("lease", transport as unknown as DesktopViewerRequest, true);
  await h.config("first");
  await h.offer("first");
  h.media.fallback({ attemptId: "first", reason: "transport" });
  await h.config("retry");
  expect(h.send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      attemptId: "retry",
      iceServers: nodes.slice(0, 2),
    }),
  );
});

it("does not send a region to an old host or pass two groups to its local receiver", async () => {
  const transport = vi.fn(async () => ({ sdp: "answer" }));
  const h = viewer("lease", transport as unknown as DesktopViewerRequest);
  h.loadIce.mockImplementation(() =>
    resolveDesktopVideoIceConfig(async () => grouped()),
  );
  await h.config("old");
  expect(h.send).toHaveBeenLastCalledWith(
    expect.objectContaining({ iceServers: nodes.slice(0, 2) }),
  );
  await h.offer("old");
  expect(transport).toHaveBeenLastCalledWith(
    { op: "offer", lease: "lease", sdp: "offer", cursorOverlay: false },
    expect.any(Function),
  );
});

it("drops late config and offers, and coalesces a repeat while replacing media", async () => {
  const transport = vi.fn(async () => ({ sdp: "answer" }));
  const h = viewer("lease", transport as unknown as DesktopViewerRequest, true);
  let finish!: (value: unknown) => void;
  h.loadIce.mockImplementationOnce(() =>
    resolveDesktopVideoIceConfig(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    ),
  );
  const old = h.config("old");
  await h.config("old");
  expect(h.loadIce).toHaveBeenCalledTimes(1);
  await h.config("new");
  finish(grouped());
  await old;
  await h.offer("old");
  await h.offer("new");
  await h.offer("new");
  expect(transport).toHaveBeenCalledTimes(1);
  expect(h.send.mock.calls.map(([message]) => message.attemptId)).toEqual([
    "new",
    "new",
  ]);
});

it("enforces server relay policy in auto mode and falls back to all after relay attempts fail", async () => {
  const transport = vi.fn(async (request: Record<string, unknown>) =>
    request.retire
      ? { attemptId: request.attemptId, candidates: [], next: 0, complete: true }
      : { sdp: "answer" },
  );
  const onIceAvailability = vi.fn();
  const state = {
    lease: {
      lease: "lease",
      controlling: true,
      display: { id: "screen", name: "Screen", width: 800, height: 600 },
    },
    caps: {
      version: 1 as const,
      enabled: true,
      platform: "darwin" as const,
      canControl: true,
      displays: [],
      trickleIce: true,
      iceRegion: true,
      iceTransportPolicy: true,
    },
    settings: { fps: 30 as const, quality: "auto" as const, audio: false },
    route: "auto" as "auto" | "direct" | "relay",
  };
  const send = vi.fn();
  const loadIce = vi.fn(() =>
    resolveDesktopVideoIceConfig(async () => ({
      iceServers: nodes,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      iceServerGroups: [
        { region: "east", indexes: [0, 1], iceTransportPolicy: "relay" },
        { region: "west", indexes: [2, 3], iceTransportPolicy: "relay" },
      ],
    })),
  );
  const media = new RemoteDesktopViewerMedia({
    request: transport as unknown as DesktopViewerRequest,
    send,
    loadIce,
    current: () => state,
    onIceAvailability,
  });

  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "a1" });
  expect(send).toHaveBeenLastCalledWith({
    type: "iceConfig",
    epoch: "lease",
    attemptId: "a1",
    iceServers: nodes.slice(0, 2),
    iceTransportPolicy: "relay",
  });
  expect(onIceAvailability).toHaveBeenLastCalledWith(true);
  await media.handle({ type: "offer", epoch: "lease", attemptId: "a1", sdp: "offer" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRegion: "east" }),
    expect.any(Function),
  );
  expect(transport.mock.calls.at(-1)?.[0]).not.toHaveProperty("iceRoute");

  media.fallback({ attemptId: "a1", reason: "connect-timeout" });
  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "a2" });
  expect(send).toHaveBeenLastCalledWith({
    type: "iceConfig",
    epoch: "lease",
    attemptId: "a2",
    iceServers: nodes.slice(2),
    iceTransportPolicy: "relay",
  });
  await media.handle({ type: "offer", epoch: "lease", attemptId: "a2", sdp: "offer" });

  media.fallback({ attemptId: "a2", reason: "transport" });
  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "a3" });
  expect(send).toHaveBeenLastCalledWith({
    type: "iceConfig",
    epoch: "lease",
    attemptId: "a3",
    iceServers: [...nodes.slice(2), ...desktopStunServers()],
  });
  await media.handle({ type: "offer", epoch: "lease", attemptId: "a3", sdp: "offer" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRegion: "west", iceRoute: "all" }),
    expect.any(Function),
  );
});

it("honors manual direct and relay routes, skips ICE fetch for direct, and respects no-TURN / legacy hosts", async () => {
  const transport = vi.fn(
    async (_request: Record<string, unknown>, _check?: unknown) => ({ sdp: "answer" }),
  );
  const onIceAvailability = vi.fn();
  const state = {
    lease: {
      lease: "lease",
      controlling: true,
      display: { id: "screen", name: "Screen", width: 800, height: 600 },
    },
    caps: {
      version: 1 as const,
      enabled: true,
      platform: "darwin" as const,
      canControl: true,
      displays: [],
      trickleIce: true,
      iceRegion: true,
      iceTransportPolicy: true,
    },
    settings: { fps: 30 as const, quality: "auto" as const, audio: false },
    route: "direct" as "auto" | "direct" | "relay",
  };
  const send = vi.fn();
  const loadIce = vi.fn(() => resolveDesktopVideoIceConfig(async () => grouped()));
  const beginDirect = vi.fn(async () => {});
  const media = new RemoteDesktopViewerMedia({
    request: transport as unknown as DesktopViewerRequest,
    send,
    loadIce,
    beginDirect,
    current: () => state,
    onIceAvailability,
  });

  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "d1" });
  expect(beginDirect).toHaveBeenCalledExactlyOnceWith("d1");
  expect(loadIce).not.toHaveBeenCalled();
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "iceConfig", attemptId: "d1" }),
  );
  expect(send.mock.calls.at(-1)?.[0]).not.toHaveProperty("iceTransportPolicy");
  await media.handle({ type: "offer", epoch: "lease", attemptId: "d1", sdp: "offer" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRoute: "direct" }),
    expect.any(Function),
  );
  expect(transport.mock.calls.at(-1)?.[0]).not.toHaveProperty("iceRegion");

  let releaseDirect!: () => void;
  beginDirect.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        releaseDirect = resolve;
      }),
  );
  const switching = media.handle({ type: "iceConfig", epoch: "lease", attemptId: "d2" });
  state.route = "relay";
  releaseDirect();
  await switching;
  expect(loadIce).toHaveBeenCalledExactlyOnceWith("d2");
  expect(send).toHaveBeenLastCalledWith({
    type: "iceConfig",
    epoch: "lease",
    attemptId: "d2",
    iceServers: nodes.slice(0, 2),
    iceTransportPolicy: "relay",
  });
  state.route = "direct";
  loadIce.mockClear();

  state.route = "relay";
  media.resetPlan();
  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "r1" });
  expect(send).toHaveBeenLastCalledWith({
    type: "iceConfig",
    epoch: "lease",
    attemptId: "r1",
    iceServers: nodes.slice(0, 2),
    iceTransportPolicy: "relay",
  });
  await media.handle({ type: "offer", epoch: "lease", attemptId: "r1", sdp: "offer" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRegion: "east", iceRoute: "relay" }),
    expect.any(Function),
  );

  loadIce.mockImplementationOnce(() =>
    resolveDesktopVideoIceConfig(async () => ({ iceServers: [], expiresAt: null })),
  );
  media.resetPlan();
  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "r2" });
  expect(onIceAvailability).toHaveBeenLastCalledWith(false);
  expect(send.mock.calls.at(-1)?.[0]).not.toHaveProperty("iceTransportPolicy");
  await media.handle({ type: "offer", epoch: "lease", attemptId: "r2", sdp: "offer" });
  expect(transport.mock.calls.at(-1)?.[0]).not.toHaveProperty("iceRoute");

  state.caps = { ...state.caps, iceTransportPolicy: undefined as unknown as boolean };
  media.resetPlan();
  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "r3" });
  await media.handle({ type: "offer", epoch: "lease", attemptId: "r3", sdp: "offer" });
  expect(transport.mock.calls.at(-1)?.[0]).not.toHaveProperty("iceRoute");
});

it("falls back to iceRoute=all when the viewer ICE fetch fails or times out while the host may enforce relay", async () => {
  const transport = vi.fn(
    async (_request: Record<string, unknown>, _check?: unknown) => ({ sdp: "answer" }),
  );
  const state = {
    lease: {
      lease: "lease",
      controlling: true,
      display: { id: "screen", name: "Screen", width: 800, height: 600 },
    },
    caps: {
      version: 1 as const,
      enabled: true,
      platform: "darwin" as const,
      canControl: true,
      displays: [],
      trickleIce: true,
      iceRegion: true,
      iceTransportPolicy: true,
    },
    settings: { fps: 30 as const, quality: "auto" as const, audio: false },
    route: "auto" as const,
  };
  const send = vi.fn();
  const loadIce = vi.fn(() =>
    resolveDesktopVideoIceConfig(async () => {
      throw new Error("ICE_TIMEOUT");
    }),
  );
  const media = new RemoteDesktopViewerMedia({
    request: transport as unknown as DesktopViewerRequest,
    send,
    loadIce,
    current: () => state,
  });

  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "s1" });
  await media.handle({ type: "offer", epoch: "lease", attemptId: "s1", sdp: "offer" });
  expect(transport.mock.calls.at(-1)?.[0]).not.toHaveProperty("iceRoute");

  media.fallback({ attemptId: "s1", reason: "connect-timeout" });
  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "s2" });
  await media.handle({ type: "offer", epoch: "lease", attemptId: "s2", sdp: "offer" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRoute: "all" }),
    expect.any(Function),
  );

  media.reset();
  loadIce.mockImplementation(() => new Promise(() => {}));
  void media.handle({ type: "iceConfig", epoch: "lease", attemptId: "h1" });
  await media.handle({ type: "offer", epoch: "lease", attemptId: "h1", sdp: "offer" });
  expect(transport.mock.calls.at(-1)?.[0]).not.toHaveProperty("iceRoute");

  media.fallback({ attemptId: "h1", reason: "transport" });
  void media.handle({ type: "iceConfig", epoch: "lease", attemptId: "h2" });
  await media.handle({ type: "offer", epoch: "lease", attemptId: "h2", sdp: "offer" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRoute: "all" }),
    expect.any(Function),
  );
});

it("walks a 3-node dynamic queue using <=2 groups per ICE fetch, caches T2, fetches T3 on demand, and relaxes to all", async () => {
  const transport = vi.fn(async (request: Record<string, unknown>) =>
    request.retire
      ? { attemptId: request.attemptId, candidates: [], next: 0, complete: true }
      : { sdp: "answer" },
  );
  const state = {
    lease: {
      lease: "lease",
      controlling: true,
      display: { id: "screen", name: "Screen", width: 800, height: 600 },
    },
    caps: {
      version: 1 as const,
      enabled: true,
      platform: "darwin" as const,
      canControl: true,
      displays: [],
      trickleIce: true,
      iceRegion: true,
      iceTransportPolicy: true,
      iceNodeSelection: true,
    },
    settings: { fps: 30 as const, quality: "auto" as const, audio: false },
    route: "auto" as const,
  };
  const send = vi.fn();
  const onNodeAttemptFailed = vi.fn();
  const loadIce = vi.fn(async (_attemptId: string, nodeIds?: readonly string[]) => {
    const requested = nodeIds ?? [];
    const iceServers = requested.map((id, i) => ({
      urls: [`turn:${id}.example.test:3478`, `turns:${id}.example.test:443?transport=tcp`],
      username: `u-${i}`,
      credential: `c-${i}`,
    }));
    return resolveDesktopVideoIceConfig(async () => ({
      iceServers,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      iceServerGroups: requested.map((region, idx) => ({ region, indexes: [idx] })),
    }));
  });
  const selectDynamicPlan = vi.fn(async () => ({
    queue: ["hk-1", "sg-1", "jp-1"],
    initialPolicy: "relay" as const,
  }));
  const media = new RemoteDesktopViewerMedia({
    request: transport as unknown as DesktopViewerRequest,
    send,
    loadIce,
    selectDynamicPlan,
    onNodeAttemptFailed,
    current: () => state,
  });

  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "a1" });
  expect(loadIce).toHaveBeenCalledTimes(1);
  expect(loadIce).toHaveBeenLastCalledWith("a1", ["hk-1", "sg-1"]);
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "iceConfig",
      attemptId: "a1",
      iceTransportPolicy: "relay",
      connectMs: 6_000,
      switchRetryMs: 300,
    }),
  );
  await media.handle({ type: "offer", epoch: "lease", attemptId: "a1", sdp: "sdp1" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRegion: "hk-1", iceRoute: "relay" }),
    expect.any(Function),
  );

  media.fallback({ attemptId: "a1", reason: "connect-timeout" });
  expect(onNodeAttemptFailed).toHaveBeenLastCalledWith({
    attemptId: "a1",
    nodeId: "hk-1",
    reason: "connect-timeout",
  });

  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "a2" });
  expect(loadIce).toHaveBeenCalledTimes(1);
  await media.handle({ type: "offer", epoch: "lease", attemptId: "a2", sdp: "sdp2" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRegion: "sg-1", iceRoute: "relay" }),
    expect.any(Function),
  );

  media.fallback({ attemptId: "a2", reason: "transport" });
  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "a3" });
  expect(loadIce).toHaveBeenCalledTimes(2);
  expect(loadIce).toHaveBeenLastCalledWith("a3", ["jp-1"]);
  expect(send.mock.calls.at(-1)?.[0]).not.toHaveProperty("switchRetryMs");
  await media.handle({ type: "offer", epoch: "lease", attemptId: "a3", sdp: "sdp3" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRegion: "jp-1", iceRoute: "relay" }),
    expect.any(Function),
  );

  media.fallback({ attemptId: "a3", reason: "connect-timeout" });
  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "a4" });
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: "iceConfig",
      attemptId: "a4",
      connectMs: 10_000,
    }),
  );
  expect(send.mock.calls.at(-1)?.[0]).not.toHaveProperty("iceTransportPolicy");
  await media.handle({ type: "offer", epoch: "lease", attemptId: "a4", sdp: "sdp4" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRegion: "jp-1", iceRoute: "all" }),
    expect.any(Function),
  );

  media.setDynamicPlan("lease", "auto", ["cn-sh-2", "hk-1"], "relay");
  await media.handle({ type: "iceConfig", epoch: "lease", attemptId: "a5" });
  expect(loadIce).toHaveBeenLastCalledWith("a5", ["cn-sh-2", "hk-1"]);
  await media.handle({ type: "offer", epoch: "lease", attemptId: "a5", sdp: "sdp5" });
  expect(transport).toHaveBeenLastCalledWith(
    expect.objectContaining({ op: "offer", iceRegion: "cn-sh-2", iceRoute: "relay" }),
    expect.any(Function),
  );
});
