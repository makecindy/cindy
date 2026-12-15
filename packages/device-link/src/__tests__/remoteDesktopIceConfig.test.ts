import { afterEach, expect, it, vi } from "vitest";
import {
  desktopStunServers,
  parseDesktopIceConfig,
  resolveDesktopIceServers,
  resolveDesktopVideoIceConfig,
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

it.each([
  ["statusCode", 401, 401],
  ["httpStatus", 429, 429],
  ["statusCode", 0, undefined],
] as const)("reads the HTTP status a server client exposes as %s=%s", async (field, value, expected) => {
  const diagnostic = vi.fn();
  await resolveDesktopIceServers(async () => {
    throw Object.assign(new Error("private upstream body"), { [field]: value });
  }, diagnostic);
  expect(diagnostic.mock.lastCall?.[0]).toMatchObject({ outcome: "request-failed" });
  expect(diagnostic.mock.lastCall?.[0].status).toBe(expected);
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

it("classifies HTTP 404 from a relay without TURN as empty instead of request-failed", async () => {
  const diagnostic = vi.fn();
  const result = await resolveDesktopIceServers(async () => {
    throw Object.assign(new Error("no ICE configuration on this relay"), { status: 404 });
  }, diagnostic);
  expect(result.every((server) => !server.credential)).toBe(true);
  expect(diagnostic).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    outcome: "empty",
    status: 404,
    turnUrlCount: 0,
  }));
});
