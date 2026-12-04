// 测试价值
// - 生产入口与可观察结果：cloudGuestAuthorization（Linux 云主机首次开机报到），断言何时停止、何时继续重试、
//   持续重试时多久报告一次原因，以及 cloudGuestFailureReason 写进日志的原因、状态码与换码错误码。
// - Bug／规则依据：2026-11-27 正式服云主机报到失败后日志只有「Cloud guest sign-in did not complete」，
//   看不出原因；报到服务暂时不可用超过 10 分钟后，机器停在登录页直到重启。
// - 现有覆盖缺口：Desktop 的 authColdStartRecovery 测试把 cloudGuestAuthorization 整个替换掉，本模块此前没有测试。
// - 最小失败输入：报到接口持续返回 503 超过 10 分钟后恢复；或返回 403。
// - tier：unit（内存凭证存储、注入的 fetch、假时钟、临时 HOME，不做真实网络或等待，不读开发者的真实目录）。
// - watchCloudGuestReconnect（已登录过的云桌面失去登录态后低频重试报到）：断言只在已登录过且 prepare 放行时才请求、
//   被拒保持静默并继续、约 5 分钟一次、成功后交给 prepare 返回的函数完成登录、stopped 后停止。
//   依据：2026-11-28 云桌面掉登录后只能重装；主人在控制台发起重新连接后，机器需要自己在 15 分钟窗口内报到。
// - 实测耗时：单独运行约 0.5 秒（7 条用例）。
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
  // Without a protocol the guest proves itself with the instance metadata, which is fetched directly.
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
  // The verifier lookup touches the real file system first, so wait for the first request before moving the clock.
  const started = () => vi.waitFor(() => expect(calls).toBeGreaterThan(0));
  return { guest, store, serviceFetch: serviceFetch as unknown as typeof fetch, calls: () => calls, started };
}

describe("cloudGuestAuthorization", () => {
  let home: string;
  beforeEach(() => {
    // The verifier lookup checks a legacy file under the home directory; keep it away from the real one.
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
    // Down for 15 minutes: the 10-minute window passes, then the slower retries pick the service up again.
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
    // 30 s, 60 s, 120 s: three attempts in the next five minutes instead of sixty, reported once.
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
    // Refused until the owner opens a window on the third attempt.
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
    // Never signed in: first-boot enrollment owns the guest. Signed in: nothing to do. Neither sends anything.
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

// 测试价值
// - 生产入口与可观察结果：hasCloudGuestStateSync / cloudGuestVerifierKey（云桌面首次启动决定是否自动生成替换设备号时调用），
//   断言缺失状态返回 false、signed-in / linked / pkce 任一存在返回 true、非 ENOENT 路径异常直接上抛以便调用方 fail-closed。
// - Bug／规则依据：2026-12-01 正式服云桌面原地重装撞上宿主机固定 machine-id 导致 401；存量已报到或已登录过的云桌面原地升级时
//   绝不能轮换 deviceId。
// - 现有覆盖缺口：原模块仅有异步 cloudGuestSaved，缺少启动期同步状态探测与 verifier key 契约单测。
// - 最小失败输入：状态目录下存在 signed-in/linked/pkce，或首次探测返回 EACCES。
// - tier：unit（显式传入临时 homeDir，不依赖 HOME 环境变量，不碰真实个人目录）。
// - 实测耗时：与本文件其余用例合计约 0.5 秒。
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
