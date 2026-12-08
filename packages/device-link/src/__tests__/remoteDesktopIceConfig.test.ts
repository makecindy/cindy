import { afterEach, expect, it, vi } from "vitest";
import {
  desktopStunServers,
  isAllowedDesktopIceProbeHost,
  parseDesktopIceConfig,
  parseDesktopIceNodes,
  resolveDesktopIceNodes,
  resolveDesktopIceServers,
  resolveDesktopVideoIceConfig,
  sanitizeDesktopIceTelemetry,
  selectDesktopAnswerIce,
  remoteDesktopVideoIcePath,
  REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS,
} from "../remoteDesktopIceConfig.js";

const servers = [
  {
    urls: [
      "stun:primary.example.test:3478",
      "turn:primary.example.test:3478?transport=udp",
    ],
    username: "temporary",
    credential: "test-only",
  },
  {
    urls: ["turns:backup.example.test:5349?transport=tcp"],
    username: "temporary2",
    credential: "test-only2",
  },
];
const config = () => ({
  iceServers: servers,
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
});
afterEach(() => vi.useRealTimers());

it("uses the allowed region by name, not index, and keeps the flat file contract", async () => {
  const body = {
    ...config(),
    iceServerGroups: [
      { region: "west", indexes: [1] },
      { region: "east", indexes: [0] },
    ],
  };
  const value = await resolveDesktopVideoIceConfig(async () => body);
  expect(selectDesktopAnswerIce(value, "east")).toEqual({
    kind: "grouped",
    iceServers: [servers[0]],
    iceTransportPolicy: "all",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(value)).toEqual({
    kind: "grouped",
    iceServers: [servers[1]],
    iceTransportPolicy: "all",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(value, "unlisted")).toMatchObject({
    kind: "region-unavailable",
  });
  expect(await resolveDesktopIceServers(async () => body)).toEqual(servers);
  expect(remoteDesktopVideoIcePath("peer+/=%")).toBe(
    "/api/device-link/ice-servers?peerDeviceId=peer%2B%2F%3D%25",
  );
});

it.each([
  [
    { region: "east", indexes: [0] },
    { region: "west", indexes: [0, 1] },
  ],
  [{ region: "east", indexes: [0, 2] }],
  [{ region: "-east", indexes: [0, 1] }],
  [{ region: "east", indexes: [0] }],
  [
    { region: "east", indexes: [0] },
    { region: "east", indexes: [1] },
  ],
  null,
])(
  "fails closed for malformed grouping %# instead of injecting the flat list",
  async (iceServerGroups) => {
    const diagnostic = vi.fn();
    const value = await resolveDesktopVideoIceConfig(
      async () => ({ ...config(), iceServerGroups }),
      diagnostic,
    );
    expect(diagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "invalid", turnUrlCount: 0 }),
    );
    expect(
      selectDesktopAnswerIce(value, "east").iceServers.every(
        (server) => !server.credential,
      ),
    ).toBe(true);
  },
);

it("preserves a genuinely flat service or self-hosted 404 unless an offer names an unavailable region", async () => {
  const flat = await resolveDesktopVideoIceConfig(async () => config());
  expect(selectDesktopAnswerIce(flat)).toEqual({
    kind: "flat",
    iceServers: servers,
    iceTransportPolicy: "all",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(flat, "east").kind).toBe("region-unavailable");
  const unavailable = await resolveDesktopVideoIceConfig(async () => {
    throw { status: 404 };
  });
  expect(selectDesktopAnswerIce(unavailable)).toMatchObject({
    kind: "stun",
    iceTransportPolicy: "all",
    hasTurn: false,
  });
  expect(selectDesktopAnswerIce(unavailable, "east").kind).toBe(
    "region-unavailable",
  );
});

it("applies server iceTransportPolicy and explicit route overrides safely", async () => {
  const grouped = await resolveDesktopVideoIceConfig(async () => ({
    ...config(),
    iceTransportPolicy: "all",
    iceServerGroups: [
      { region: "sg-accel", indexes: [0], iceTransportPolicy: "relay" },
      { region: "hk-backup", indexes: [1] },
    ],
  }));
  expect(selectDesktopAnswerIce(grouped, "sg-accel")).toEqual({
    kind: "grouped",
    iceServers: [servers[0]],
    iceTransportPolicy: "relay",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(grouped, "hk-backup")).toEqual({
    kind: "grouped",
    iceServers: [servers[1]],
    iceTransportPolicy: "all",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(grouped, "sg-accel", "all")).toEqual({
    kind: "grouped",
    iceServers: [servers[0]],
    iceTransportPolicy: "all",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(grouped, "hk-backup", "all")).toEqual({
    kind: "grouped",
    iceServers: [servers[1], ...desktopStunServers()],
    iceTransportPolicy: "all",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(grouped, "hk-backup", "relay")).toEqual({
    kind: "grouped",
    iceServers: [servers[1]],
    iceTransportPolicy: "relay",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(grouped, "sg-accel", "direct")).toMatchObject({
    kind: "direct",
    iceTransportPolicy: "all",
    hasTurn: false,
  });
  expect(
    selectDesktopAnswerIce(grouped, "sg-accel", "direct").iceServers.every(
      (server) => !server.credential,
    ),
  ).toBe(true);

  const flatRelay = await resolveDesktopVideoIceConfig(async () => ({
    ...config(),
    iceTransportPolicy: "relay",
  }));
  expect(selectDesktopAnswerIce(flatRelay)).toEqual({
    kind: "flat",
    iceServers: servers,
    iceTransportPolicy: "relay",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(flatRelay, undefined, "all")).toEqual({
    kind: "flat",
    iceServers: servers,
    iceTransportPolicy: "all",
    hasTurn: true,
  });

  const flatTurnOnly = await resolveDesktopVideoIceConfig(async () => ({
    iceServers: [servers[1]],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    iceTransportPolicy: "relay",
  }));
  expect(selectDesktopAnswerIce(flatTurnOnly)).toEqual({
    kind: "flat",
    iceServers: [servers[1]],
    iceTransportPolicy: "relay",
    hasTurn: true,
  });
  expect(selectDesktopAnswerIce(flatTurnOnly, undefined, "all")).toEqual({
    kind: "flat",
    iceServers: [servers[1], ...desktopStunServers()],
    iceTransportPolicy: "all",
    hasTurn: true,
  });

  const stunOnly = await resolveDesktopVideoIceConfig(async () => ({
    iceServers: [],
    expiresAt: null,
  }));
  expect(selectDesktopAnswerIce(stunOnly, undefined, "relay")).toMatchObject({
    kind: "stun",
    iceTransportPolicy: "all",
    hasTurn: false,
  });

  for (const invalid of [
    { ...config(), iceTransportPolicy: "direct" },
    { iceServers: [], expiresAt: null, iceTransportPolicy: "relay" },
    {
      ...config(),
      iceServerGroups: [
        { region: "sg", indexes: [0, 1], iceTransportPolicy: "invalid" },
      ],
    },
  ]) {
    const diagnostic = vi.fn();
    const parsed = await resolveDesktopVideoIceConfig(
      async () => invalid,
      diagnostic,
    );
    expect(diagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "invalid", turnUrlCount: 0 }),
    );
    expect(selectDesktopAnswerIce(parsed)).toMatchObject({
      kind: "stun",
      iceTransportPolicy: "all",
      hasTurn: false,
    });
  }
});

it("drops prefetched credentials below the required headroom before giving them to a PC", async () => {
  vi.useFakeTimers();
  const value = await resolveDesktopVideoIceConfig(async () => ({
    ...config(),
    expiresAt: new Date(Date.now() + 120_001).toISOString(),
    iceServerGroups: [{ region: "east", indexes: [0, 1] }],
  }));
  vi.setSystemTime(Date.now() + 1);
  expect(selectDesktopAnswerIce(value, "east").kind).toBe("region-unavailable");
});

it("accepts slow configuration for every caller and keeps independent requests bounded", async () => {
  vi.useFakeTimers();
  const diagnostic = vi.fn();
  const delayed = resolveDesktopIceServers(
    () => new Promise((resolve) => setTimeout(() => resolve(config()), 5_000)),
    diagnostic,
  );
  const independent = resolveDesktopIceServers(async () => config());
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await independent).toEqual(servers);
  expect(diagnostic).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await delayed).toEqual(servers);
  const stalled = resolveDesktopIceServers(
    () => new Promise(() => {}),
    diagnostic,
  );
  await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS - 1);
  expect(diagnostic).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await stalled).every((server) => !server.credential)).toBe(true);
  expect(diagnostic.mock.lastCall?.[0].outcome).toBe("timeout");
  expect(vi.getTimerCount()).toBe(0);
});

it("reports only safe result categories and counts without altering returned configuration", async () => {
  const diagnostic = vi.fn();
  expect(
    await resolveDesktopIceServers(async () => config(), diagnostic),
  ).toEqual(servers);
  expect(diagnostic).toHaveBeenLastCalledWith({
    outcome: "configured",
    elapsedMs: expect.any(Number),
    serverCount: 2,
    turnUrlCount: 2,
    turnUdpUrlCount: 1,
    turnTcpUrlCount: 0,
    turnTlsUrlCount: 1,
  });
  for (const [fetch, outcome] of [
    [async () => ({ iceServers: [], expiresAt: null }), "empty"],
    [async () => ({ secret: "private" }), "invalid"],
    [
      async () => {
        throw Object.assign(new Error("private upstream body"), {
          status: 503,
        });
      },
      "request-failed",
    ],
  ] as const) {
    await resolveDesktopIceServers(fetch, diagnostic);
    expect(diagnostic.mock.lastCall?.[0]).toMatchObject({
      outcome,
      turnUrlCount: 0,
      turnUdpUrlCount: 0,
      turnTcpUrlCount: 0,
      turnTlsUrlCount: 0,
    });
  }
  expect(diagnostic.mock.lastCall?.[0].status).toBe(503);
  expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(
    /primary|backup|temporary|private|test-only/,
  );
  expect(
    await resolveDesktopIceServers(
      async () => config(),
      () => {
        throw new Error("sink");
      },
    ),
  ).toEqual(servers);
});

it("reports the deadline once and does not emit a late success", async () => {
  vi.useFakeTimers();
  const diagnostic = vi.fn();
  let finish!: (value: unknown) => void;
  const result = resolveDesktopIceServers(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    diagnostic,
  );
  await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS);
  await result;
  expect(diagnostic).toHaveBeenCalledTimes(1);
  expect(diagnostic.mock.lastCall?.[0]).toMatchObject({
    outcome: "timeout",
    turnUrlCount: 0,
  });
  finish(config());
  await Promise.resolve();
  expect(diagnostic).toHaveBeenCalledTimes(1);
});

it("passes all independent nodes to ICE, strips unrelated response secrets, and reloads on retry", async () => {
  const fetchConfig = vi.fn(async () => ({
    ...config(),
    secret: "must-not-cross-bridge",
  }));
  expect(await resolveDesktopIceServers(fetchConfig)).toEqual(servers);
  expect(await resolveDesktopIceServers(fetchConfig)).toEqual(servers);
  expect(fetchConfig).toHaveBeenCalledTimes(2);
});

it.each([
  "https://example.test/",
  "turn:user:password@example.test:3478",
  "stun:a.test:3478?transport=udp",
  "turn:a.test:99999",
  "turns:a.test:5349?transport=udp",
  "turn:[::::]:3478?transport=udp",
  "turn:a..test:3478?transport=udp",
])("rejects invalid URL %s without echoing it", (url) => {
  expect(() =>
    parseDesktopIceConfig({
      ...config(),
      iceServers: [{ ...servers[0], urls: [url] }],
    }),
  ).toThrow("INVALID_DESKTOP_ICE_CONFIG");
});

it("rejects expired, oversized and missing credentials", () => {
  expect(() =>
    parseDesktopIceConfig({
      ...config(),
      expiresAt: new Date(Date.now() + 119_000).toISOString(),
    }),
  ).toThrow();
  expect(() =>
    parseDesktopIceConfig({ ...config(), expiresAt: new Date().toISOString() }),
  ).toThrow();
  expect(() =>
    parseDesktopIceConfig({
      ...config(),
      iceServers: Array(5).fill(servers[0]),
    }),
  ).toThrow();
  expect(() =>
    parseDesktopIceConfig({
      ...config(),
      iceServers: [{ urls: servers[0].urls }],
    }),
  ).toThrow();
});

it("preserves legacy behavior on an old/disabled/broken server", async () => {
  for (const fetchConfig of [
    async () => {
      throw new Error("404");
    },
    async () => ({ iceServers: [], expiresAt: null }),
    async () => ({ malformed: true }),
  ]) {
    const result = await resolveDesktopIceServers(fetchConfig);
    expect(result).toHaveLength(2);
    expect(
      result.every((s) => s.urls.every((url) => url.startsWith("stun:"))),
    ).toBe(true);
  }
});

it("bounds a stalled API independently of another peer and ignores late credentials", async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  const slow = resolveDesktopIceServers(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  expect(await resolveDesktopIceServers(async () => config())).toEqual(servers);
  await vi.advanceTimersByTimeAsync(REMOTE_DESKTOP_ICE_CONFIG_TIMEOUT_MS);
  const fallback = await slow;
  finish(config());
  await Promise.resolve();
  expect(fallback[0].username).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it("builds video ICE paths with optional bounded nodeIds while preserving legacy format", () => {
  expect(remoteDesktopVideoIcePath("peer-1")).toBe(
    "/api/device-link/ice-servers?peerDeviceId=peer-1",
  );
  expect(remoteDesktopVideoIcePath("peer-1", ["hk-1", "sg-1", "jp-1"])).toBe(
    "/api/device-link/ice-servers?peerDeviceId=peer-1&nodeIds=hk-1,sg-1",
  );
  expect(remoteDesktopVideoIcePath(undefined, ["hk-1", "hk-1", "INVALID!"])).toBe(
    "/api/device-link/ice-servers?nodeIds=hk-1",
  );
  expect(remoteDesktopVideoIcePath(undefined, [])).toBe(
    "/api/device-link/ice-servers",
  );
});

it("validates ICE node catalog strictly against the official probe domain allowlist", async () => {
  expect(isAllowedDesktopIceProbeHost("hk-cn2-1.turn.cindy.app")).toBe(true);
  expect(isAllowedDesktopIceProbeHost("sh-1.turn.cindy.com.cn")).toBe(true);
  expect(isAllowedDesktopIceProbeHost("edge.turn.cloudflare.com")).toBe(true);
  for (const denied of [
    "cindy.app",
    "127.0.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "[::1]",
    "evil.example.test",
    "cindy.app.evil.test",
  ]) {
    expect(isAllowedDesktopIceProbeHost(denied)).toBe(false);
  }

  const parsed = parseDesktopIceNodes({
    version: 1,
    ttlSec: 9999,
    nodes: [
      {
        id: "hk-1",
        probe: {
          stun: "hk-1.turn.cindy.app:3478",
          udpEcho: "hk-1.turn.cindy.app:3479",
          https: "https://hk-1.turn.cindy.app/probe",
        },
        transports: ["udp", "tcp", "tls"],
        status: "healthy",
        loadPenaltyMs: 15,
      },
    ],
  });
  expect(parsed.ttlSec).toBe(600);
  expect(parsed.nodes).toHaveLength(1);

  expect(
    await resolveDesktopIceNodes(async () => ({
      version: 1,
      ttlSec: 300,
      nodes: [
        {
          id: "ssrf",
          probe: {
            stun: "169.254.169.254:3478",
            https: "https://hk-1.turn.cindy.app/probe",
          },
          transports: ["udp"],
          status: "healthy",
          loadPenaltyMs: 0,
        },
      ],
    })),
  ).toBeNull();

  expect(
    await resolveDesktopIceNodes(async () => ({
      version: 1,
      ttlSec: 300,
      nodes: [
        {
          id: "bad-path",
          probe: {
            stun: "hk-1.turn.cindy.app:3478",
            https: "https://hk-1.turn.cindy.app/other",
          },
          transports: ["udp"],
          status: "healthy",
          loadPenaltyMs: 0,
        },
      ],
    })),
  ).toBeNull();

  expect(
    await resolveDesktopIceNodes(async () => {
      throw Object.assign(new Error("404"), { status: 404 });
    }),
  ).toBeNull();
});

it("sanitizes ICE telemetry payloads and strips unexpected fields", () => {
  const sanitized = sanitizeDesktopIceTelemetry({
    v: 1,
    event: "rerouted",
    platform: "desktop",
    routePref: "auto",
    nodeId: "hk-1",
    selectedKind: "relay",
    transport: "udp",
    connectMs: 640.4,
    durationSec: 412,
    estRttMs: 58.6,
    p50RttMs: 62,
    p95RttMs: 89,
    lossPct: 3.46,
    failReason: null,
    switchReason: "loss",
    prevNodeId: "jp-1",
    proxiedHint: true,
    ip: "1.2.3.4",
    credential: "secret",
  });
  expect(sanitized).toEqual({
    v: 1,
    event: "rerouted",
    platform: "desktop",
    routePref: "auto",
    nodeId: "hk-1",
    selectedKind: "relay",
    transport: "udp",
    connectMs: 640,
    durationSec: 412,
    estRttMs: 59,
    p50RttMs: 62,
    p95RttMs: 89,
    lossPct: 3.5,
    failReason: null,
    switchReason: "loss",
    prevNodeId: "jp-1",
    proxiedHint: true,
  });
  expect(sanitizeDesktopIceTelemetry({ v: 2, event: "connected" })).toBeNull();
});
