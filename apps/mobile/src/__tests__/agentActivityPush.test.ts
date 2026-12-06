/** Unit: production token sync, distinct from bridge/store tests. Covers native
 * token rotation, system disable, region/account fences and old-service fallback;
 * ordinary notification permissions are deliberately absent from this transport. */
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
// Unit, discussion_r4515865303: Release does not imply production signing.
// Exercise the real native environment reader through the activity transport.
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
// Unit, discussion_r4514700790: merely obtaining an update token previously
// disabled local sync even when upload failed. Existing cases only covered 2xx.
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

// Unit: an unchanged update token used to suppress foreground recovery forever.
// Exercise the transport, including the no-extra-request and ownership boundaries.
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

// Unit: a stale ActivityKit event while suspended must not add background network work.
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

// Unit: a reconnect rebuilds the syncer; a failed first attempt must not undo an
// already confirmed server takeover (it would re-enable the partial local mirror).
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

// Unit: reconnects used to reset both freshness observation and the 30s budget.
// Existing tests only kept one syncer. Recreate it against the same activity and
// observe actual HTTP payloads, including recovery on old/new native modules.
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
    // The service ends an activity it cannot confirm once this date has passed.
    expect(body.staleAt).toBe(200);
    sync.dispose();
    sync = startActivityPushSync(opts);
    await sync.sync(true);
    expect(fetchMock.mock.calls.filter(call => JSON.parse(call[1]!.body as string).refreshStale)).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    await sync.sync(true);
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1]!.body as string).refreshStale).toBe(true);
    // Timestamps move with every update: new content must not register again.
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
    // A different activity has an independent recovery budget.
    fixture.native.getPushRegistration.mockResolvedValue({
      ...registration(), activityId: 'next', updateToken: 'next', isStale: true,
    });
    await sync.sync();
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1]!.body as string).refreshStale).toBe(true);
  } finally { sync.dispose(); vi.useRealTimers(); }
});

// Unit: an expired activity the service could not recover stayed on the Lock
// Screen until the system limit (offline phone, or a service with no source).
// Existing cases only cover the recovery request, not its outcome. Drive the
// real syncer: recovery inside the window keeps the activity, none ends it.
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

// Unit, discussion_r4615525500: the real syncer must end the same stale
// activity at its original deadline after disposal/recreation. Existing tests
// only waited within one syncer. Reconnect before and after the 20s deadline;
// fake timers keep this regression in the fast unit tier.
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

// The saved deadline belongs to one stale episode of one registration, not to
// recovered content or a rotated token. Exercise both reset boundaries through
// the same production entry so an old deadline cannot end a new recovery early.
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

// Unit, #13216: events during a failed PUT used to queue a complete registration
// for every notification. Check native reads and the actual latest PUT on retry.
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
    // No subsequent event: the newest token is still owed to the service.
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

// Unit, #13216: the stale transition and the retry can refer to the last
// accepted token even though a different token's PUT started the backoff.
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

// Unit, #13216: a real token change may outlive the foreground, but must not
// start a background retry loop when the service stays unavailable.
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

// Unit, mobile Live Activity filters: when local Home filters pause cloud APNs,
// the syncer must yield ownership immediately, send DELETE once (even as local
// activity tokens rotate), and resume PUT once filters are cleared.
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

// Unit, #15784 r4810054330/r4810093369: sequential filter tests miss the
// race across disposed syncers. Hold one write across an opposite filter change.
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
    // Let the new syncer reach its write before releasing the old response.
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
