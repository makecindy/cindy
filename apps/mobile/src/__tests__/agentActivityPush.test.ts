import { afterEach, beforeEach, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({
  realm: "global",
  appState: { currentState: "active" },
  relay: null as { baseUrl: string } | null,
  application: {
    getPushNotificationServiceEnvironmentAsync: vi.fn(),
    getApplicationReleaseTypeAsync: vi.fn(),
  },
  native: {
    getPushRegistration: vi.fn(),
    configureAccount: vi.fn(async () => {}),
    setState: vi.fn(),
    markStale: vi.fn(),
    addListener: vi.fn((_event: string, _notify: () => void) => ({ remove: vi.fn() })),
  },
}));
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, AppState: fixture.appState }));
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: (name: string) => name === "ExpoApplication" ? fixture.application : fixture.native,
}));
vi.mock("@/config/env", () => ({
  AUTH_REGION: "global",
  getActiveMobileSessionRealm: () => fixture.realm,
  getMobileEndpointForRealm: (realm: string) => `https://${realm}.example.test`,
}));
vi.mock("@/device-link/selfHostedRelayRouting", () => ({
  getActiveSelfHostedRelay: () => fixture.relay,
}));
import {
  activityAccountScope,
  startActivityPushSync,
  unregisterActivityPush,
} from "@/widgets/agentActivityPush";
import { setMobileDebugSink } from "@/debug/mobileDebugLog";
import { setMobileAuthOwner } from "@/auth/authOwnerGeneration";

const registration = () => ({
  accountScope: activityAccountScope("a"),
  enabled: true,
  startToken: "start",
  updateToken: null,
  activityId: null,
  dismissed: false,
  supportsInputPushToken: true,
});
const options = () => ({
  accountScope: activityAccountScope("a"),
  getAccessToken: vi.fn(async (): Promise<string | null> => "test-credential"),
  onRegistered: vi.fn(),
  urlScheme: "cindy",
  labels: {
    attention: "Waiting",
    completed: "Done",
    error: "Error",
    running: "Running",
    stale: "Offline",
  },
});
const fetchMock = vi.fn<typeof fetch>();
afterEach(() => { vi.unstubAllGlobals(); setMobileDebugSink(undefined); });
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("__DEV__", true);
  fetchMock.mockResolvedValue({ ok: true, status: 200 } as Response);
  vi.stubGlobal("fetch", fetchMock);
  fixture.realm = "global";
  fixture.appState.currentState = "active";
  fixture.relay = null;
  fixture.application.getPushNotificationServiceEnvironmentAsync.mockResolvedValue("development");
  fixture.application.getApplicationReleaseTypeAsync.mockResolvedValue(0);
  setMobileAuthOwner("a", "global");
  fixture.native.getPushRegistration.mockResolvedValue(registration());
});
it("registers independently, deduplicates and uploads rotated ActivityKit tokens", async () => {
  const opts = options(),
    sync = startActivityPushSync(opts);
  await sync.sync();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenLastCalledWith(
    "https://global.example.test/api/device-link/live-activity",
    expect.objectContaining({
      method: "PUT",
      headers: expect.objectContaining({
        Authorization: "Bearer test-credential",
      }),
    }),
  );
  expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string)).toMatchObject({
    startToken: "start",
    appVariant: "global",
  });
  expect(opts.onRegistered).toHaveBeenLastCalledWith(false);
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(),
    updateToken: "rotated",
    activityId: "live",
  });
  await sync.sync();
  expect(
    JSON.parse(fetchMock.mock.calls.at(-1)![1]!.body as string).updateToken,
  ).toBe("rotated");
  expect(opts.onRegistered).toHaveBeenLastCalledWith(true);
  sync.dispose();
});
it("unregisters on system disable without ending auth or enabling ordinary notifications", async () => {
  const opts = options(),
    sync = startActivityPushSync(opts);
  await sync.sync();
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(),
    enabled: false,
  });
  await sync.sync();
  expect(fetchMock.mock.calls.at(-1)![1]).toMatchObject({ method: "DELETE" });
  expect(fetchMock.mock.calls.at(-1)![1]!.body).toBeUndefined();
  sync.dispose();
});
it.each([
  [false, "development", 0, "sandbox"],
  [true, "production", 0, "prod"],
  [false, null, 5, "prod"],
] as const)("uses signed APNs environment (JS dev=%s, profile=%s, release=%s)", async (dev, environment, release, expected) => {
  vi.stubGlobal("__DEV__", dev);
  fixture.application.getPushNotificationServiceEnvironmentAsync.mockResolvedValue(environment);
  fixture.application.getApplicationReleaseTypeAsync.mockResolvedValue(release);
  const sync = startActivityPushSync(options());
  await sync.sync();
  expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string).apnsEnv).toBe(expected);
  sync.dispose();
});
it("keeps local sync for an unknown signing environment but still permits unregister", async () => {
  fixture.application.getPushNotificationServiceEnvironmentAsync.mockResolvedValue(null);
  const opts = options(), sync = startActivityPushSync(opts);
  await sync.sync();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(opts.onRegistered).toHaveBeenLastCalledWith(false);
  fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), enabled: false });
  await sync.sync();
  expect(fetchMock.mock.calls.at(-1)![1]?.method).toBe("DELETE");
  sync.dispose();
});
it.each(["server", "network", "no-auth"])("keeps local ownership after %s registration failure and hands over after success", async (failure) => {
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(), updateToken: "local-update", activityId: "local",
  });
  const opts = options();
  if (failure === "server") fetchMock.mockResolvedValue({ ok: false, status: 503 } as Response);
  if (failure === "network") fetchMock.mockRejectedValue(new TypeError("network unavailable"));
  const sync = startActivityPushSync({ ...opts,
    getAccessToken: async () => failure === "no-auth" ? null : opts.getAccessToken(),
  });
  await sync.sync();
  expect(opts.onRegistered).toHaveBeenLastCalledWith(false);
  expect(opts.onRegistered).not.toHaveBeenCalledWith(true);
  sync.dispose();

  fetchMock.mockResolvedValue({ ok: true, status: 200 } as Response);
  const recovered = startActivityPushSync(opts);
  await recovered.sync();
  expect(opts.onRegistered).toHaveBeenLastCalledWith(true);
  recovered.dispose();
});
it("rejects a delayed token read after switching owner and scopes logout to the old realm", async () => {
  let resolve!: (value: unknown) => void;
  fixture.native.getPushRegistration.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const opts = options(),
    sync = startActivityPushSync(opts);
  await Promise.resolve();
  setMobileAuthOwner("b", "cn");
  fixture.realm = "cn";
  resolve(registration());
  await sync.sync();
  expect(fetchMock).not.toHaveBeenCalled();
  const fetch = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  await unregisterActivityPush("test-credential", "global");
  expect(fetch).toHaveBeenCalledWith(
    "https://global.example.test/api/device-link/live-activity",
    expect.objectContaining({ method: "DELETE" }),
  );
  expect(fixture.native.configureAccount).toHaveBeenLastCalledWith(null);
  sync.dispose();
});
it("does not send official registration on a self-hosted relay and stops at an old-server 404", async () => {
  fixture.relay = { baseUrl: "https://relay.example.test" };
  await startActivityPushSync(options()).sync();
  expect(fetchMock).not.toHaveBeenCalled();
  fixture.relay = null;
  fetchMock.mockResolvedValue({ ok: false, status: 404 } as Response);
  const opts = options();
  const sync = startActivityPushSync(opts);
  await sync.sync();
  await sync.sync();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  sync.dispose();
});
it("waits for a sent registration before logout DELETE and rejects its late success", async () => {
  let finish!: (response: Response) => void;
  let sent!: () => void;
  const started = new Promise<void>((resolve) => {
    sent = resolve;
  });
  fetchMock.mockImplementationOnce(() => {
    sent();
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const opts = options(),
    sync = startActivityPushSync(opts);
  await started;
  const logout = unregisterActivityPush("test-credential", "global");
  await Promise.resolve();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  finish({ ok: true, status: 200 } as Response);
  await logout;
  await sync.sync();
  expect(fetchMock.mock.calls.map((call) => call[1]?.method)).toEqual([
    "PUT",
    "DELETE",
  ]);
  expect(opts.onRegistered).not.toHaveBeenCalled();
  sync.dispose();
});

it("refreshes a stale registered activity on resume without publishing local diagnostics", async () => {
  vi.useFakeTimers();
  const opts = options();
  fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), updateToken: "update", isStale: false });
  const sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    await sync.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), updateToken: "update", isStale: true });
    await sync.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1]!.body as string)).not.toHaveProperty("isStale");
    await sync.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(30_000);
    fetchMock.mockResolvedValue({ ok: false, status: 503 } as Response);
    opts.onRegistered.mockClear();
    await sync.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(opts.onRegistered).not.toHaveBeenCalledWith(false);
    fetchMock.mockResolvedValue({ ok: true, status: 200 } as Response);
    await sync.sync(true);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(JSON.parse(fetchMock.mock.calls[3][1]!.body as string).refreshStale).toBe(true);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it("defers background stale recovery until foreground and preserves ownership without auth", async () => {
  const opts = options();
  fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), updateToken: "update", isStale: false });
  const sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    fixture.appState.currentState = "background";
    fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), updateToken: "update", isStale: true });
    await sync.sync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fixture.appState.currentState = "active";
    opts.getAccessToken.mockResolvedValueOnce(null);
    opts.onRegistered.mockClear();
    await sync.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(opts.onRegistered).not.toHaveBeenCalledWith(false);
    await sync.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally { sync.dispose(); }
});

it("keeps a confirmed server takeover when a rebuilt syncer fails to register", async () => {
  const opts = { ...options(), initiallyRegistered: true };
  fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), updateToken: "update" });
  fetchMock.mockResolvedValue({ ok: false, status: 503 } as Response);
  const sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    expect(fetchMock).toHaveBeenCalled();
    expect(opts.onRegistered).not.toHaveBeenCalledWith(false);
  } finally { sync.dispose(); }
});

it('preserves the recovery budget across syncers and sends an explicit bounded recovery hint', async () => {
  vi.useFakeTimers();
  const diagnostic = vi.fn();
  setMobileDebugSink(diagnostic);
  const recovery = {};
  const opts = { ...options(), recovery };
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(), activityId: 'live', updateToken: 'update', isStale: true,
    confirmedAt: 100, staleAt: 200,
  });
  let sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string);
    expect(body.refreshStale).toBe(true);
    expect(body).not.toHaveProperty('confirmedAt');
    expect(body.staleAt).toBe(200);
    sync.dispose();
    sync = startActivityPushSync(opts);
    await sync.sync(true);
    expect(fetchMock.mock.calls.filter(call => JSON.parse(call[1]!.body as string).refreshStale)).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    await sync.sync(true);
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1]!.body as string).refreshStale).toBe(true);
    const count = fetchMock.mock.calls.length;
    fixture.native.getPushRegistration.mockResolvedValue({
      ...registration(), activityId: 'live', updateToken: 'update', isStale: false,
      confirmedAt: 300, staleAt: 1200,
    });
    await sync.sync();
    expect(fetchMock).toHaveBeenCalledTimes(count);
    expect(diagnostic).toHaveBeenCalledWith("info", "lifecycle", ["activity-recovered"]);
    expect(diagnostic).toHaveBeenCalledWith("debug", "lifecycle", ["activity-content", {
      confirmedAt: 300, staleAt: 1200, stale: false,
    }]);
    fixture.native.getPushRegistration.mockResolvedValue({
      ...registration(), activityId: 'next', updateToken: 'next', isStale: true,
    });
    await sync.sync();
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1]!.body as string).refreshStale).toBe(true);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it.each([true, false])("ends an activity still expired after its recovery window (recovery event=%s)", async (event) => {
  vi.useFakeTimers();
  const live = { ...registration(), activityId: "live", updateToken: "update" };
  fixture.native.getPushRegistration.mockResolvedValue({ ...live, isStale: true, staleAt: 200 });
  const sync = startActivityPushSync(options());
  try {
    await sync.sync();
    fixture.native.getPushRegistration.mockResolvedValue({ ...live, isStale: false, staleAt: 1200 });
    if (event) await sync.sync();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fixture.native.setState).not.toHaveBeenCalled();
    fixture.native.getPushRegistration.mockResolvedValue({ ...live, isStale: true, staleAt: 1200 });
    await sync.sync();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(fixture.native.setState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fixture.native.setState).toHaveBeenCalledExactlyOnceWith(null);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it.each([10_000, 25_000])("preserves the expiry deadline across a reconnect after %sms", async (elapsed) => {
  vi.useFakeTimers();
  const opts = { ...options(), recovery: {} };
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(), activityId: "live", updateToken: "update", isStale: true,
  });
  let sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    await vi.advanceTimersByTimeAsync(5_000);
    sync.dispose();
    await vi.advanceTimersByTimeAsync(elapsed - 5_000);
    sync = startActivityPushSync(opts);
    await sync.sync();
    if (elapsed < 20_000) {
      await vi.advanceTimersByTimeAsync(20_000 - elapsed - 1);
      expect(fixture.native.setState).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.native.setState).toHaveBeenCalledExactlyOnceWith(null);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it.each(["recovered", "rotated"])("starts a new expiry window after %s registration", async (change) => {
  vi.useFakeTimers();
  const opts = { ...options(), recovery: {} };
  const live = { ...registration(), activityId: "live", updateToken: "update", isStale: true };
  fixture.native.getPushRegistration.mockResolvedValue(live);
  let sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    await vi.advanceTimersByTimeAsync(10_000);
    fixture.native.getPushRegistration.mockResolvedValue({ ...live,
      ...(change === "recovered" ? { isStale: false } : { updateToken: "rotated" }),
    });
    await sync.sync();
    if (change === "recovered") {
      fixture.native.getPushRegistration.mockResolvedValue(live);
      await sync.sync();
    }
    sync.dispose();
    sync = startActivityPushSync(opts);
    await sync.sync();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fixture.native.setState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.native.setState).toHaveBeenCalledExactlyOnceWith(null);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it.each([false, true])("coalesces native events and backs off subsequent failures (background=%s)", async background => {
  vi.useFakeTimers();
  const opts = options();
  const sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    let reject!: (reason: Error) => void;
    fetchMock.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), startToken: "intermediate" });
    const attempt = sync.sync();
    await vi.advanceTimersByTimeAsync(0);
    const before = fixture.native.getPushRegistration.mock.calls.length;
    fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), startToken: "latest" });
    const notify = fixture.native.addListener.mock.calls.at(-1)![1];
    for (let i = 0; i < 100; i++) notify();
    reject(new TypeError("offline"));
    await attempt;
    expect(fixture.native.getPushRegistration.mock.calls.length - before).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "5" } }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    if (background) fixture.appState.currentState = "background";
    await vi.advanceTimersByTimeAsync(1);
    if (background) {
      expect(fetchMock).toHaveBeenCalledTimes(3);
      fixture.appState.currentState = "active";
      await sync.sync(true);
    }
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(JSON.parse(fetchMock.mock.calls[3][1]!.body as string).startToken).toBe("latest");
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it.each(["stale", "rotated", "cooldown"])("retains a deferred activity refresh through %s", async scenario => {
  const recent = scenario !== "stale";
  vi.useFakeTimers();
  const live = { ...registration(), activityId: "live", updateToken: "accepted", isStale: false };
  fixture.native.getPushRegistration.mockResolvedValue({ ...live, isStale: recent ? undefined : false });
  const sync = startActivityPushSync(options());
  try {
    await sync.sync();
    if (recent) await vi.advanceTimersByTimeAsync(28_000);
    fixture.native.getPushRegistration.mockResolvedValue({ ...live, startToken: "changed" });
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    await sync.sync();
    fixture.native.getPushRegistration.mockResolvedValue({ ...live, isStale: true });
    await sync.sync(recent);
    if (scenario === "rotated") fixture.native.getPushRegistration.mockResolvedValue({ ...live, updateToken: "new", isStale: undefined });
    await vi.advanceTimersByTimeAsync(1_000);
    if (scenario === "cooldown") {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[2][1]!.body as string)).toMatchObject({
      updateToken: scenario === "rotated" ? "new" : "accepted", refreshStale: true,
    });
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it.each(["active", "background"])("retries the first live iOS registration without another native event while %s", async state => {
  vi.useFakeTimers();
  fixture.appState.currentState = state;
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(), activityId: "live", updateToken: "initial", isStale: false,
  });
  fetchMock.mockRejectedValueOnce(new TypeError("offline"));
  const opts = options();
  const sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    expect(opts.onRegistered).toHaveBeenLastCalledWith(false);
    fixture.native.getPushRegistration.mockResolvedValue({
      ...registration(), activityId: "live", updateToken: "latest", isStale: false,
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1]!.body as string).updateToken).toBe("latest");
    expect(opts.onRegistered).toHaveBeenLastCalledWith(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it("limits a failed initial registration to one deferred attempt after lock", async () => {
  vi.useFakeTimers();
  fixture.appState.currentState = "background";
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(), activityId: "live", updateToken: "initial",
  });
  fetchMock.mockResolvedValue(new Response(null, { status: 503, headers: { "Retry-After": "5" } }));
  const sync = startActivityPushSync(options());
  try {
    await sync.sync();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it("delivers one deferred native token change after lock and resumes on foreground", async () => {
  vi.useFakeTimers();
  const sync = startActivityPushSync(options());
  try {
    await sync.sync();
    fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), updateToken: "new" });
    fetchMock.mockRejectedValue(new TypeError("offline"));
    fixture.native.addListener.mock.calls.at(-1)![1]();
    await vi.advanceTimersByTimeAsync(0);
    fixture.appState.currentState = "background";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fixture.appState.currentState = "active";
    fetchMock.mockResolvedValue({ ok: true } as Response);
    await sync.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(JSON.parse(fetchMock.mock.calls[3][1]!.body as string).updateToken).toBe("new");
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it("deduplicates identical registrations even when native dictionary keys arrive in randomized order", async () => {
  const base = { ...registration(), activityId: "act-1", updateToken: "upd-1" };
  const shuffledOrder = {
    supportsInputPushToken: base.supportsInputPushToken,
    updateToken: base.updateToken,
    dismissed: base.dismissed,
    startToken: base.startToken,
    activityId: base.activityId,
    enabled: base.enabled,
    accountScope: base.accountScope,
  };
  fixture.native.getPushRegistration
    .mockResolvedValueOnce(base)
    .mockResolvedValue(shuffledOrder);
  const sync = startActivityPushSync(options());
  try {
    await sync.sync();
    await sync.sync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally { sync.dispose(); }
});

it("pauses cloud APNs with a single deduplicated DELETE while filtered and resumes PUT when cleared", async () => {
  const opts = options();
  fixture.native.getPushRegistration
    .mockResolvedValueOnce({ ...registration(), activityId: "act-1", updateToken: "upd-1" })
    .mockResolvedValueOnce({ ...registration(), activityId: "act-2", updateToken: "upd-2" })
    .mockResolvedValue({ ...registration(), activityId: "act-2", updateToken: "upd-2" });
  const pausedSync = startActivityPushSync({ ...opts, paused: true });
  try {
    expect(opts.onRegistered).toHaveBeenCalledWith(false);
    await pausedSync.sync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://global.example.test/api/device-link/live-activity",
      expect.objectContaining({ method: "DELETE" }),
    );
    await pausedSync.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally { pausedSync.dispose(); }

  const resumedSync = startActivityPushSync({ ...opts, paused: false });
  try {
    await resumedSync.sync();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![1]).toMatchObject({ method: "PUT" });
    expect(opts.onRegistered).toHaveBeenLastCalledWith(true);
  } finally { resumedSync.dispose(); }
});

it.each([false, true])("orders cloud writes across a filter change (initial paused=%s)", async paused => {
  let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  let finish!: (response: Response) => void;
  const inFlight = new Promise<Response>(resolve => { finish = resolve; });
  fetchMock.mockImplementationOnce(() => {
    began();
    return inFlight;
  });
  const previous = startActivityPushSync({ ...options(), paused });
  let current: ReturnType<typeof startActivityPushSync> | undefined;
  try {
    await started;
    previous.dispose();
    current = startActivityPushSync({ ...options(), paused: !paused });
    const settled = current.sync();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual([paused ? "DELETE" : "PUT"]);
    finish({ ok: true, status: 200 } as Response);
    await settled;
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(
      paused ? ["DELETE", "PUT"] : ["PUT", "DELETE"],
    );
  } finally {
    finish({ ok: true, status: 200 } as Response);
    previous.dispose();
    current?.dispose();
  }
});

it("suppresses retries after 403, retries once on 401 with refreshed token, and skips expired JWT on unregister", async () => {
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(),
    activityId: "act-1",
    updateToken: "upd-1",
  });
  const refreshAccessToken = vi.fn(async () => "fresh-credential");
  const opts = { ...options(), refreshAccessToken };
  fetchMock
    .mockResolvedValueOnce({ ok: false, status: 401 } as Response)
    .mockResolvedValueOnce({ ok: true, status: 200 } as Response);
  const sync1 = startActivityPushSync(opts);
  try {
    await sync1.sync();
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(opts.onRegistered).toHaveBeenLastCalledWith(true);
  } finally { sync1.dispose(); }

  fetchMock.mockClear();
  fetchMock.mockResolvedValue({ ok: false, status: 403 } as Response);
  const opts2 = options();
  const sync2 = startActivityPushSync(opts2);
  try {
    await sync2.sync();
    await sync2.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally { sync2.dispose(); }

  fetchMock.mockClear();
  const expiredPayload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 60 })).toString("base64url");
  const expiredJwt = `eyJhbGciOiJSUzI1NiJ9.${expiredPayload}.sig`;
  await unregisterActivityPush(expiredJwt, "global");
  expect(fetchMock).not.toHaveBeenCalled();
});

it("releases an ended activity after a rejected 401 and retries only once the access token changes", async () => {
  const refreshAccessToken = vi.fn(async (): Promise<string | null> => "test-credential");
  const opts = { ...options(), refreshAccessToken, initiallyRegistered: true };
  fetchMock.mockResolvedValue({ ok: false, status: 401 } as Response);
  vi.useFakeTimers();
  const sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(opts.onRegistered).toHaveBeenLastCalledWith(false);
    await sync.sync(true);
    await vi.advanceTimersByTimeAsync(120_000);
    await sync.sync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    opts.getAccessToken.mockResolvedValue("renewed-credential");
    fetchMock.mockResolvedValue({ ok: true, status: 200 } as Response);
    fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), activityId: "next", updateToken: "next" });
    await sync.sync();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1]!.headers).toMatchObject({ Authorization: "Bearer renewed-credential" });
    expect(opts.onRegistered).toHaveBeenLastCalledWith(true);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it("keeps suppressing requests after 403 while still releasing an ended activity", async () => {
  fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), activityId: "live", updateToken: "update" });
  const opts = options();
  const sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    expect(opts.onRegistered).toHaveBeenLastCalledWith(true);
    fetchMock.mockResolvedValue({ ok: false, status: 403 } as Response);
    fixture.native.getPushRegistration.mockResolvedValue({ ...registration(), activityId: "live", updateToken: "rotated" });
    await sync.sync();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(opts.onRegistered).toHaveBeenLastCalledWith(true);
    fixture.native.getPushRegistration.mockResolvedValue(registration());
    await sync.sync(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(opts.onRegistered).toHaveBeenLastCalledWith(false);
  } finally { sync.dispose(); }
});

it("drops an ended-activity read that settles after the account switched", async () => {
  let resolve!: (value: unknown) => void;
  fixture.native.getPushRegistration.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  const opts = { ...options(), initiallyRegistered: true };
  const sync = startActivityPushSync(opts);
  try {
    await Promise.resolve();
    setMobileAuthOwner("b", "global");
    resolve(registration());
    await sync.sync();
    expect(opts.onRegistered).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  } finally { sync.dispose(); }
});

it.each([
  ["new activity", { activityId: "next", updateToken: "new-token" }],
  ["rotated token", { activityId: "live", updateToken: "rotated-token" }],
])("defers expiry for a stale %s until that identity registration is accepted", async (_label, next) => {
  vi.useFakeTimers();
  const opts = { ...options(), recovery: {} };
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(), activityId: "live", updateToken: "update", isStale: false,
  });
  const sync = startActivityPushSync(opts);
  try {
    await sync.sync();
    expect(opts.onRegistered).toHaveBeenLastCalledWith(true);

    fetchMock.mockResolvedValue({ ok: false, status: 503 } as Response);
    fixture.native.getPushRegistration.mockResolvedValue({
      ...registration(), ...next, isStale: true,
    });
    await sync.sync();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(fixture.native.setState).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue({ ok: true, status: 200 } as Response);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.native.setState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(fixture.native.setState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.native.setState).toHaveBeenCalledExactlyOnceWith(null);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

it.each([403, 404, 405] as const)(
  "still expires a stale new activity after non-retryable %i registration rejection",
  async (status) => {
    vi.useFakeTimers();
    const opts = { ...options(), recovery: {} };
    fixture.native.getPushRegistration.mockResolvedValue({
      ...registration(), activityId: "live", updateToken: "update", isStale: false,
    });
    const sync = startActivityPushSync(opts);
    try {
      await sync.sync();
      expect(opts.onRegistered).toHaveBeenLastCalledWith(true);

      fetchMock.mockResolvedValue({ ok: false, status } as Response);
      fixture.native.getPushRegistration.mockResolvedValue({
        ...registration(), activityId: "next", updateToken: "new-token", isStale: true,
      });
      await sync.sync();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(fixture.native.setState).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.native.setState).toHaveBeenCalledExactlyOnceWith(null);
    } finally { sync.dispose(); vi.useRealTimers(); }
  },
);

it.each([0, 120_000])(
  "expires a new identity that turns stale after an unrecoverable 401 (%i ms later) while credentials stay rejected",
  async (gapMs) => {
    vi.useFakeTimers();
    const refreshAccessToken = vi.fn(async (): Promise<string | null> => null);
    const opts = { ...options(), refreshAccessToken, recovery: {} };
    fixture.native.getPushRegistration.mockResolvedValue({
      ...registration(), activityId: "live", updateToken: "update", isStale: false,
    });
    const sync = startActivityPushSync(opts);
    try {
      await sync.sync();
      expect(opts.onRegistered).toHaveBeenLastCalledWith(true);

      fetchMock.mockResolvedValue({ ok: false, status: 401 } as Response);
      fixture.native.getPushRegistration.mockResolvedValue({
        ...registration(), activityId: "next", updateToken: "new-token", isStale: false,
      });
      await sync.sync();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(gapMs);

      fixture.native.getPushRegistration.mockResolvedValue({
        ...registration(), activityId: "next", updateToken: "new-token", isStale: true,
      });
      await sync.sync();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(fixture.native.setState).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.native.setState).toHaveBeenCalledExactlyOnceWith(null);
    } finally { sync.dispose(); vi.useRealTimers(); }
  },
);

it("keeps the original expiry deadline of a terminally rejected stale identity when the syncer is rebuilt", async () => {
  vi.useFakeTimers();
  const recovery = {};
  const opts = { ...options(), recovery };
  fixture.native.getPushRegistration.mockResolvedValue({
    ...registration(), activityId: "live", updateToken: "update", isStale: false,
  });
  const first = startActivityPushSync(opts);
  let second: ReturnType<typeof startActivityPushSync> | undefined;
  try {
    await first.sync();
    expect(opts.onRegistered).toHaveBeenLastCalledWith(true);

    fetchMock.mockResolvedValue({ ok: false, status: 403 } as Response);
    fixture.native.getPushRegistration.mockResolvedValue({
      ...registration(), activityId: "next", updateToken: "new-token", isStale: true,
    });
    await first.sync();
    await vi.advanceTimersByTimeAsync(5_000);
    first.dispose();

    second = startActivityPushSync({ ...options(), recovery });
    await second.sync();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fixture.native.setState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.native.setState).toHaveBeenCalledExactlyOnceWith(null);
  } finally { first.dispose(); second?.dispose(); vi.useRealTimers(); }
});
