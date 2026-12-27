import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TencentIlinkTransport, type WechatAuthorizationObserver } from "../index.js";

type Reply = (init?: RequestInit) => Promise<Response>;

const TTL_MS = 5 * 60_000;
const RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000];

const json = (value: unknown): Reply => async () => Response.json(value);
const httpStatus = (status: number): Reply => async () =>
  new Response(null, { status });
const connectionReset: Reply = async () => {
  throw new TypeError("fetch failed");
};
const connectionLostMidBody: Reply = async () =>
  new Response(
    new ReadableStream({
      start: (controller) => controller.error(new TypeError("terminated")),
    }),
  );
const hangUntilAborted: Reply = (init) =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
const failAfter = (delayMs: number): Reply => () =>
  new Promise((_resolve, reject) => {
    setTimeout(() => reject(new TypeError("fetch failed")), delayMs);
  });

const waiting = json({ status: "wait" });
const expired = json({ status: "expired" });
const confirmed = json({
  status: "confirmed",
  bot_token: "fake-token",
  ilink_bot_id: "bot-id",
  ilink_user_id: "user-id",
  baseurl: "https://ilinkai.weixin.qq.com",
});

async function startAuthorization(
  polls: Reply[],
  requestVerificationCode?: () => Promise<string>,
  onEvent?: WechatAuthorizationObserver["onEvent"],
) {
  const startedAt = Date.now();
  const pollUrls: URL[] = [];
  const pollTimes: number[] = [];
  let qrRequests = 0;
  const transport = new TencentIlinkTransport({
    baseUrl: "https://ilinkai.weixin.qq.com",
    botAgent: "Cindy/1.0.0",
    authorizationObserver: { requestVerificationCode, onEvent },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/get_bot_qrcode")) {
        qrRequests += 1;
        return Response.json({
          qrcode: `qr-${qrRequests}`,
          qrcode_img_content: `https://weixin.qq.com/qr-${qrRequests}`,
        });
      }
      pollUrls.push(url);
      pollTimes.push(Date.now() - startedAt);
      const reply = polls.shift();
      if (!reply) throw new Error("unexpected extra poll");
      return reply(init);
    },
  });
  const abort = new AbortController();
  const challenge = await transport.beginAuthorization(abort.signal);
  const settled = vi.fn();
  void transport.waitAuthorization(challenge, abort.signal).then(
    ({ botId }) => settled({ result: "bound", detail: botId }),
    (error: { code: string }) =>
      settled({ result: "failed", detail: error.code }),
  );
  await vi.advanceTimersByTimeAsync(0);
  return {
    abort,
    settled,
    pollTimes,
    polledQrCodes: () => pollUrls.map((url) => url.searchParams.get("qrcode")),
    pollUrls,
    qrRequests: () => qrRequests,
  };
}

describe("QR authorization during a transient failure", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["a dropped connection", connectionReset],
    ["a connection lost mid-response", connectionLostMidBody],
    ["HTTP 503", httpStatus(503)],
  ])("keeps waiting on the same QR after %s", async (_name, blip) => {
    const run = await startAuthorization([waiting, blip, confirmed]);
    await vi.advanceTimersByTimeAsync(500);

    expect(run.settled).toHaveBeenCalledWith({
      result: "bound",
      detail: "bot-id",
    });
    expect(run.polledQrCodes()).toEqual(["qr-1", "qr-1", "qr-1"]);
    expect(run.qrRequests()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["NETWORK_ERROR", connectionReset],
    ["HTTP_ERROR", httpStatus(503)],
  ])("reports %s and recovery once even if diagnostics fail", async (code, failure) => {
    const onEvent = vi.fn()
      .mockImplementationOnce(() => { throw new Error("observer failed"); })
      .mockRejectedValueOnce(new Error("observer rejected"));
    const run = await startAuthorization([failure, connectionReset, confirmed], undefined, onEvent);
    await vi.advanceTimersByTimeAsync(1_500);

    expect(run.pollTimes).toEqual([0, 500, 1_500]);
    expect(run.settled).toHaveBeenCalledWith({ result: "bound", detail: "bot-id" });
    expect(onEvent.mock.calls).toEqual([
      [{ status: "poll-retrying", code }],
      [{ status: "poll-recovered", code }],
    ]);
  });

  it("does not count a local long-poll timeout as recovery", async () => {
    const onEvent = vi.fn();
    const run = await startAuthorization(
      [connectionReset, hangUntilAborted, httpStatus(503), confirmed], undefined, onEvent,
    );
    await vi.advanceTimersByTimeAsync(36_000);
    expect(run.pollTimes).toEqual([0, 500, 35_500, 36_000]);
    expect(onEvent.mock.calls).toEqual([
      [{ status: "poll-retrying", code: "NETWORK_ERROR" }],
      [{ status: "waiting" }],
      [{ status: "poll-recovered", code: "NETWORK_ERROR" }],
    ]);
  });

  it("recovers on the last allowed retry with growing delays", async () => {
    const run = await startAuthorization([
      ...RETRY_DELAYS_MS.map(() => connectionReset),
      confirmed,
    ]);
    await vi.advanceTimersByTimeAsync(15_500);

    expect(run.settled).toHaveBeenCalledWith({
      result: "bound",
      detail: "bot-id",
    });
    expect(run.pollTimes).toEqual([0, 500, 1_500, 3_500, 7_500, 15_500]);
  });

  it("grants a fresh retry budget after the connection recovers", async () => {
    const outage = RETRY_DELAYS_MS.map(() => connectionReset);
    const run = await startAuthorization([
      ...outage,
      waiting,
      ...outage,
      confirmed,
    ]);
    await vi.advanceTimersByTimeAsync(31_000);

    expect(run.settled).toHaveBeenCalledWith({
      result: "bound",
      detail: "bot-id",
    });
  });

  it("retries with the same redirect host and verification code", async () => {
    const requestVerificationCode = vi.fn(async () => "123456");
    const run = await startAuthorization(
      [
        json({
          status: "scaned_but_redirect",
          redirect_host: "edge.weixin.qq.com",
        }),
        json({ status: "need_verifycode" }),
        connectionReset,
        confirmed,
      ],
      requestVerificationCode,
    );
    await vi.advanceTimersByTimeAsync(500);

    expect(run.settled).toHaveBeenCalledWith({
      result: "bound",
      detail: "bot-id",
    });
    expect(requestVerificationCode).toHaveBeenCalledTimes(1);
    expect(run.pollUrls).toHaveLength(4);
    expect(run.pollUrls[3].hostname).toBe("edge.weixin.qq.com");
    expect(run.pollUrls[3].searchParams.get("verify_code")).toBe("123456");
    expect(run.pollUrls[3].href).toBe(run.pollUrls[2].href);
  });

  it.each([
    ["NETWORK_ERROR", connectionReset],
    ["HTTP_ERROR", httpStatus(503)],
  ])("reports %s once the retries run out", async (detail, failure) => {
    const run = await startAuthorization([
      ...RETRY_DELAYS_MS.map(() => failure),
      failure,
      confirmed,
    ]);
    await vi.advanceTimersByTimeAsync(15_499);
    expect(run.settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(run.settled).toHaveBeenCalledWith({ result: "failed", detail });
    expect(run.pollTimes).toHaveLength(6);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not poll again when the retry timer wakes after the deadline", async () => {
    const run = await startAuthorization([connectionReset, confirmed]);
    expect(run.settled).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 360_000);
    await vi.advanceTimersByTimeAsync(500);

    expect(run.pollTimes).toEqual([0]);
    expect(run.settled).toHaveBeenCalledWith({
      result: "failed",
      detail: "AUTH_TIMEOUT",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honors cancellation before checking the deadline on wake", async () => {
    const run = await startAuthorization([connectionReset, confirmed]);
    vi.setSystemTime(Date.now() + 360_000);
    vi.advanceTimersByTime(500);
    run.abort.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(run.pollTimes).toEqual([0]);
    expect(run.settled).toHaveBeenCalledWith({
      result: "failed",
      detail: "ABORTED",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries on the same QR when waking within the deadline", async () => {
    const run = await startAuthorization([connectionReset, confirmed]);
    vi.setSystemTime(Date.now() + TTL_MS - 1_000);
    await vi.advanceTimersByTimeAsync(500);

    expect(run.pollTimes).toEqual([0, TTL_MS - 500]);
    expect(run.polledQrCodes()).toEqual(["qr-1", "qr-1"]);
    expect(run.settled).toHaveBeenCalledWith({
      result: "bound",
      detail: "bot-id",
    });
  });

  it("accepts a slow confirmation for a query started before the deadline", async () => {
    const run = await startAuthorization([
      async () => {
        vi.setSystemTime(Date.now() + TTL_MS - 1_000);
        return waiting();
      },
      async () => {
        vi.setSystemTime(Date.now() + 2_000);
        return confirmed();
      },
    ]);

    expect(run.pollTimes).toEqual([0, TTL_MS - 1_000]);
    expect(run.settled).toHaveBeenCalledWith({
      result: "bound",
      detail: "bot-id",
    });
  });

  it("times out instead of retrying past the overall deadline", async () => {
    const run = await startAuthorization([failAfter(TTL_MS - 499), confirmed]);
    await vi.advanceTimersByTimeAsync(TTL_MS - 499);

    expect(run.settled).toHaveBeenCalledWith({
      result: "failed",
      detail: "AUTH_TIMEOUT",
    });
    expect(run.pollTimes).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let intermittent failures extend the overall deadline", async () => {
    const flapping = Array.from({ length: 2_000 }, (_, index) =>
      index % 2 ? waiting : connectionReset,
    );
    const run = await startAuthorization(flapping);
    await vi.advanceTimersByTimeAsync(TTL_MS);

    expect(run.settled).toHaveBeenCalledWith({
      result: "failed",
      detail: "AUTH_TIMEOUT",
    });
    expect(Math.max(...run.pollTimes)).toBeLessThanOrEqual(TTL_MS);
  });

  it("stops immediately when the QR has expired too many times", async () => {
    const run = await startAuthorization([
      expired,
      expired,
      expired,
      expired,
      confirmed,
    ]);

    expect(run.settled).toHaveBeenCalledWith({
      result: "failed",
      detail: "AUTH_EXPIRED",
    });
    expect(run.polledQrCodes()).toEqual(["qr-1", "qr-2", "qr-3", "qr-4"]);
    expect(run.qrRequests()).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["HTTP 403", httpStatus(403), "HTTP_ERROR"],
    ["HTTP 429", httpStatus(429), "HTTP_ERROR"],
    [
      "an existing binding",
      json({ status: "binded_redirect" }),
      "AUTH_ALREADY_BOUND",
    ],
    [
      "blocked verification",
      json({ status: "verify_code_blocked" }),
      "AUTH_TIMEOUT",
    ],
    ["an unknown status", json({ status: "denied" }), "BAD_RESPONSE"],
    ["invalid JSON", async () => new Response("<html>"), "BAD_RESPONSE"],
  ] satisfies Array<[string, Reply, string]>)(
    "stops immediately on %s",
    async (_name, rejection, detail) => {
      const run = await startAuthorization([rejection, confirmed]);

      expect(run.settled).toHaveBeenCalledWith({ result: "failed", detail });
      expect(run.pollTimes).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["during a request", hangUntilAborted, undefined],
    [
      "during a request with a custom reason",
      hangUntilAborted,
      new Error("window closed"),
    ],
    ["while waiting to retry", connectionReset, undefined],
  ])("stops immediately when cancelled %s", async (_name, reply, reason) => {
    const run = await startAuthorization([reply, confirmed]);
    await vi.advanceTimersByTimeAsync(200);
    expect(run.settled).not.toHaveBeenCalled();
    run.abort.abort(reason);
    await vi.advanceTimersByTimeAsync(0);

    expect(run.settled).toHaveBeenCalledWith({
      result: "failed",
      detail: "ABORTED",
    });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.pollTimes).toHaveLength(1);
  });
});
