import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { confirmCloudGuestWhenOnline } from "../linuxCloud.mjs";

const guest = {
  requestId: randomUUID(),
  receipt: "r".repeat(43),
  membershipId: "member",
  organizationId: "org",
};
vi.mock("node:fs/promises", () => ({
  lstat: async () => ({ isDirectory: () => true, uid: 0, mode: 0o755 }),
  open: async () => ({
    stat: async () => ({ isFile: () => true, uid: 0, mode: 0o600, size: 256 }),
    readFile: async () => JSON.stringify(guest),
    close: async () => {},
  }),
  readFile: async () => "",
  mkdir: vi.fn(),
  writeFile: vi.fn(),
}));

function confirm(device: string, fetcher: typeof fetch, signal?: AbortSignal) {
  const claims = { sub: guest.membershipId, ctx: "org", org: guest.organizationId, device };
  confirmCloudGuestWhenOnline(
    () => "https://model.example.invalid",
    () => "." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".",
    fetcher,
    signal,
  );
}

beforeEach(() => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("replaces an aborted identity immediately without letting its late response mark or unlock the new attempt", async () => {
  const old = new AbortController();
  const current = new AbortController();
  let finish!: (response: Response) => void;
  let cancelled = false;
  confirm("old", async (_, init) => {
    init?.signal?.addEventListener("abort", () => { cancelled = true; });
    return new Promise(resolve => { finish = resolve; });
  }, old.signal);
  await vi.advanceTimersByTimeAsync(0);
  old.abort();
  expect(cancelled).toBe(true);
  let requests = 0;
  const retry = () => confirm("current", async () => ++requests === 1
    ? new Response(null, { status: 409 })
    : Response.json({ status: "linked", deviceId: "current" }), current.signal);
  retry();
  retry();
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toBe(1);
  finish(Response.json({ status: "linked", deviceId: "old" }));
  await vi.advanceTimersByTimeAsync(1000);
  expect(writeFile).not.toHaveBeenCalled();
  retry();
  await vi.advanceTimersByTimeAsync(3999);
  expect(requests).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(requests).toBe(2);
  expect(writeFile).toHaveBeenCalledTimes(1);
});

it("starts a new identity during a retry delay and never revives a cancelled one", async () => {
  const old = new AbortController();
  let stale = 0;
  const retryOld = () => confirm("old", async () => {
    stale++;
    return new Response(null, { status: 503 });
  }, old.signal);
  retryOld();
  await vi.advanceTimersByTimeAsync(1000);
  old.abort();
  confirm("current", async () => Response.json({ status: "linked", deviceId: "current" }), new AbortController().signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(writeFile).toHaveBeenCalledTimes(1);
  retryOld();
  await vi.advanceTimersByTimeAsync(10000);
  expect(stale).toBe(1);
});

it("keeps a single retry loop for callers without a cancellation signal", async () => {
  let requests = 0;
  const start = () => confirm("desktop", async () => new Response(null, { status: ++requests === 1 ? 503 : 403 }));
  start();
  start();
  await vi.advanceTimersByTimeAsync(4999);
  expect(requests).toBe(1);
  await vi.advanceTimersByTimeAsync(10000);
  expect(requests).toBe(2);
});
