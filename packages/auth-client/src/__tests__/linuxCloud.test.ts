import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthApiError } from "../index.js";
import {
  cloudGuestAuthorization,
  cloudGuestFailureReason,
  cloudGuestVerifierKey,
  hasCloudGuestStateSync,
  markCloudGuestSaved,
  watchCloudGuestReconnect,
} from "../linuxCloud.mjs";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync) };
});

const authBase = "https://auth.example.invalid/";

function setup(enroll: (call: number) => number) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("metadata")));
  const guest = {
    requestId: randomUUID(),
    receipt: "r".repeat(43),
    membershipId: "member",
    organizationId: "org",
  };
  const saved = new Map<string, string>();
  const store = {
    read: (key: string) => saved.get(key) ?? null,
    write: (key: string, value: string) => void saved.set(key, value),
    remove: (key: string) => void saved.delete(key),
    withLock: <T,>(task: () => Promise<T>) => task(),
  };
  let calls = 0;
  const serviceFetch = vi.fn(async () => {
    const status = enroll(++calls);
    return status === 200
      ? Response.json({ membershipId: "member", organizationId: "org", code: "grant" })
      : new Response(null, { status });
  });
  const started = () => vi.waitFor(() => expect(calls).toBeGreaterThan(0));
  return { guest, store, serviceFetch: serviceFetch as unknown as typeof fetch, calls: () => calls, started };
}

describe("cloudGuestAuthorization", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cindy-cloud-guest-"));
    vi.stubEnv("HOME", home);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("stops at once when the service refuses the guest and reports why", async () => {
    const h = setup(() => 403);
    const failure = cloudGuestAuthorization(h.guest, "device", authBase, h.store, h.serviceFetch, { persistent: true });
    const error = await failure.catch((e: unknown) => e);
    expect(cloudGuestFailureReason(error)).toEqual({ reason: "refused", status: 403 });
    expect(h.calls()).toBe(1);
  });

  it("gives up after the first-boot window unless asked to keep trying", async () => {
    const h = setup(() => 503);
    const failure = cloudGuestAuthorization(h.guest, "device", authBase, h.store, h.serviceFetch).catch((e: unknown) => e);
    await h.started();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(cloudGuestFailureReason(await failure)).toEqual({ reason: "unavailable", status: 503 });
  });

  it("keeps a signed-out guest trying with a backoff once the service is back, reporting why", async () => {
    let up = false;
    const h = setup(() => (up ? 200 : 503));
    const onRetrying = vi.fn();
    const grant = cloudGuestAuthorization(h.guest, "device", authBase, h.store, h.serviceFetch, {
      persistent: true,
      onRetrying,
    });
    await h.started();
    await vi.advanceTimersByTimeAsync(600_000);
    const inWindow = h.calls();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.calls() - inWindow).toBeLessThanOrEqual(4);
    expect(onRetrying).toHaveBeenCalledExactlyOnceWith({ reason: "unavailable", status: 503 });
    up = true;
    await vi.advanceTimersByTimeAsync(240_000);
    await expect(grant).resolves.toMatchObject({ code: "grant" });
  });

  it("ends a persistent retry when the caller no longer needs it", async () => {
    let stop = false;
    const h = setup(() => 503);
    const failure = cloudGuestAuthorization(h.guest, "device", authBase, h.store, h.serviceFetch, {
      persistent: true,
      stopped: () => stop,
    }).catch((e: unknown) => e);
    await h.started();
    await vi.advanceTimersByTimeAsync(700_000);
    stop = true;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(cloudGuestFailureReason(await failure)).toEqual({ reason: "stopped" });
  });

  it("reports the status and code of a failed code exchange", () => {
    const error = new AuthApiError("SESSION_REJECTED", 403, "rejected");
    expect(cloudGuestFailureReason(error)).toEqual({ reason: "exchange", status: 403, code: "SESSION_REJECTED" });
  });
});

describe("watchCloudGuestReconnect", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cindy-cloud-reconnect-"));
    vi.stubEnv("HOME", home);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("asks only while signed out after a first sign-in, silently through refusals, about every five minutes", async () => {
    const h = setup((call) => (call < 3 ? 403 : 200));
    let signedOut = false;
    let stop = false;
    const complete = vi.fn(async () => {
      stop = true;
    });
    const onRetrying = vi.fn();
    const watch = watchCloudGuestReconnect(h.guest, "device", authBase, h.store, h.serviceFetch, {
      prepare: () => (signedOut ? complete : null),
      stopped: () => stop,
      onRetrying,
      random: () => 0,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await markCloudGuestSaved(h.guest, h.store);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(h.calls()).toBe(0);
    signedOut = true;
    await vi.advanceTimersByTimeAsync(300_000);
    await vi.waitFor(() => expect(h.calls()).toBe(1));
    await vi.advanceTimersByTimeAsync(299_000);
    expect(h.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(h.calls()).toBe(2));
    await vi.advanceTimersByTimeAsync(300_000);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith({ code: "grant", verifier: expect.stringMatching(/^[\w-]{64}$/) }));
    expect(onRetrying).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300_000);
    await watch;
    expect(h.calls()).toBe(3);
  });

  it("reports other failures once per reason and keeps the same verifier across attempts", async () => {
    const h = setup(() => 503);
    await markCloudGuestSaved(h.guest, h.store);
    const onRetrying = vi.fn();
    let stop = false;
    const watch = watchCloudGuestReconnect(h.guest, "device", authBase, h.store, h.serviceFetch, {
      prepare: () => async () => {},
      stopped: () => stop,
      onRetrying,
      random: () => 0,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(h.calls()).toBe(1));
    const sent = () => (h.serviceFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map(
      ([, init]) => JSON.parse(String((init as RequestInit).body)).codeChallenge,
    );
    await vi.advanceTimersByTimeAsync(300_000);
    await vi.waitFor(() => expect(h.calls()).toBe(2));
    expect(onRetrying).toHaveBeenCalledExactlyOnceWith({ reason: "unavailable", status: 503 });
    expect(new Set(sent()).size).toBe(1);
    stop = true;
    await vi.advanceTimersByTimeAsync(300_000);
    await watch;
    expect(h.calls()).toBe(2);
  });
});

describe("hasCloudGuestStateSync", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cindy-cloud-state-sync-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const makeGuest = () => ({
    requestId: randomUUID(),
    receipt: "r".repeat(43),
    membershipId: "member",
    organizationId: "org",
  });

  it("returns false when no marker exists and true as soon as any enrollment marker is present", () => {
    const guest = makeGuest();
    expect(cloudGuestVerifierKey(guest)).toBe(`cloud-guest-pkce-${guest.requestId}`);
    expect(hasCloudGuestStateSync(guest, home)).toBe(false);

    for (const marker of ["signed-in", "linked", "pkce"]) {
      const markerGuest = makeGuest();
      const dir = join(home, ".local", "state", "cindy-cloud", markerGuest.requestId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, marker), markerGuest.membershipId);
      expect(hasCloudGuestStateSync(markerGuest, home)).toBe(true);
    }
  });

  it("throws on non-ENOENT errors so callers fail closed instead of rotating an existing desktop", () => {
    const guest = makeGuest();
    const accessDenied = Object.assign(new Error("cannot read cloud guest state"), { code: "EACCES" });
    vi.mocked(lstatSync).mockImplementationOnce(() => { throw accessDenied; });
    expect(() => hasCloudGuestStateSync(guest, home)).toThrow(accessDenied);
  });
});
