import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DINGTALK_HTTP_TIMEOUT_MS,
  DingTalkApiClient,
  MAX_DINGTALK_IMAGE_BYTES,
} from "../api.js";

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const DIRECT_TARGET = {
  kind: "direct" as const,
  id: "user-1",
  sessionWebhook: null,
  sessionWebhookExpiresAt: null,
};

const WEBHOOK_URL = "https://oapi.dingtalk.com/robot/sendBySession";

const WEBHOOK_TARGET = {
  kind: "direct" as const,
  id: "user-1",
  sessionWebhook: WEBHOOK_URL,
  sessionWebhookExpiresAt: null,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeHangingStream(initialChunk?: Uint8Array) {
  let cancelled = false;
  let sentInitial = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (initialChunk && !sentInitial) {
        sentInitial = true;
        controller.enqueue(initialChunk);
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    isCancelled: () => cancelled,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("DingTalkApiClient resilience", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("times out slow media download body after headers arrive and cancels the stream", async () => {
    vi.useFakeTimers();
    const hanging = makeHangingStream(PNG_BYTES.slice(0, 4));
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token-1", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          downloadUrl: "https://media.dingtalk.com/temporary/slow.png",
        }),
      )
      .mockResolvedValueOnce(new Response(hanging.stream, { status: 200 }));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    const pending = api.downloadImage("download-code");
    const settled = expect(pending).rejects.toThrow(/timed out/i);

    await vi.advanceTimersByTimeAsync(DINGTALK_HTTP_TIMEOUT_MS - 1);
    expect(hanging.isCancelled()).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await settled;
    expect(hanging.isCancelled()).toBe(true);
  });

  it("times out hanging JSON response body across postJson and OAPI auth instead of resolving null", async () => {
    vi.useFakeTimers();
    const hangingPost = makeHangingStream();
    const hangingOapi = makeHangingStream();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token-1", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        new Response(hangingPost.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(hangingOapi.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    const sendPending = api.sendText(DIRECT_TARGET, "hello");
    const sendSettled = expect(sendPending).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(DINGTALK_HTTP_TIMEOUT_MS);
    await sendSettled;
    expect(hangingPost.isCancelled()).toBe(true);

    const uploadPending = api.uploadImage(PNG_BYTES, "slow.png");
    const uploadSettled = expect(uploadPending).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(DINGTALK_HTTP_TIMEOUT_MS);
    await uploadSettled;
    expect(hangingOapi.isCancelled()).toBe(true);
  });

  it("aborts in-flight media body download when client.close() is called after headers arrive", async () => {
    const hanging = makeHangingStream(PNG_BYTES.slice(0, 4));
    const bodyReadingStarted = deferred<void>();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token-1", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          downloadUrl: "https://media.dingtalk.com/temporary/close-mid-body.png",
        }),
      )
      .mockImplementationOnce(async () => {
        bodyReadingStarted.resolve();
        return new Response(hanging.stream, { status: 200 });
      });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    const pending = api.downloadImage("download-code");
    const settled = expect(pending).rejects.toThrow(/closed/i);

    await bodyReadingStarted.promise;
    await Promise.resolve();
    api.close();

    await settled;
    expect(hanging.isCancelled()).toBe(true);
  });

  it("aborts in-flight JSON body reading when client.close() is called after headers arrive", async () => {
    const hanging = makeHangingStream();
    const headersReturned = deferred<void>();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token-1", expireIn: 7200 }),
      )
      .mockImplementationOnce(async () => {
        headersReturned.resolve();
        return new Response(hanging.stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    const pending = api.sendText(DIRECT_TARGET, "hello");
    const settled = expect(pending).rejects.toThrow(/closed/i);

    await headersReturned.promise;
    await Promise.resolve();
    api.close();

    await settled;
    expect(hanging.isCancelled()).toBe(true);
  });

  it("cancels response body on non-2xx status and oversized content-length across endpoints", async () => {
    const cancelMediaNonOk = vi.fn(async () => {});
    const cancelMediaOversize = vi.fn(async () => {});
    const getReaderOversize = vi.fn();
    const cancelApiNonOk = vi.fn(async () => {});

    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token-1", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          downloadUrl: "https://media.dingtalk.com/temporary/fail.png",
        }),
      )
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        headers: new Headers(),
        body: { cancel: cancelMediaNonOk },
      } as unknown as Response)
      .mockResolvedValueOnce(
        jsonResponse({
          downloadUrl: "https://media.dingtalk.com/temporary/huge.png",
        }),
      )
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({
          "content-length": String(MAX_DINGTALK_IMAGE_BYTES + 1),
        }),
        body: { cancel: cancelMediaOversize, getReader: getReaderOversize },
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: new Headers(),
        body: { cancel: cancelApiNonOk },
      } as unknown as Response);
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await expect(api.downloadImage("code-1")).rejects.toThrow(/HTTP 502/);
    expect(cancelMediaNonOk).toHaveBeenCalledTimes(1);

    await expect(api.downloadImage("code-2")).rejects.toThrow(
      /exceeds the image size limit/,
    );
    expect(cancelMediaOversize).toHaveBeenCalledTimes(1);
    expect(getReaderOversize).not.toHaveBeenCalled();

    await expect(api.sendText(DIRECT_TARGET, "err")).rejects.toThrow(/HTTP 500/);
    expect(cancelApiNonOk).toHaveBeenCalledTimes(1);
  });

  it("does not hang on pending body.cancel() across 401, tee() streams, and oversized JSON while releasing reader lock", async () => {
    const cancel401Gate = deferred<void>();
    const cancelOversizeGate = deferred<void>();
    const oversizedChunk = new Uint8Array(4 * 1024 * 1024 + 1).fill(0x78);

    const teeSource = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
    });
    const [teeBranchA, teeBranchB] = teeSource.tee();

    const stalled401Stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        return cancel401Gate.promise;
      },
    });
    const stalledOversizeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversizedChunk);
      },
      cancel() {
        return cancelOversizeGate.promise;
      },
    });

    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(stalled401Stream, { status: 401 }))
      .mockResolvedValueOnce(new Response(teeBranchA, { status: 401 }))
      .mockResolvedValueOnce(new Response(stalledOversizeStream, { status: 200 }));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    try {
      await expect(api.validateCredentials()).rejects.toThrow(/HTTP 401/);
      await expect(api.validateCredentials()).rejects.toThrow(/HTTP 401/);
      await expect(api.validateCredentials()).rejects.toThrow(
        /exceeds the size limit/,
      );
      expect(stalledOversizeStream.locked).toBe(false);
    } finally {
      cancel401Gate.resolve();
      cancelOversizeGate.resolve();
      await teeBranchB.cancel().catch(() => undefined);
    }
  });

  it("deduplicates concurrent access token refreshes with single-flight and recovers after failure", async () => {
    const firstTokenGate = deferred<Response>();
    let tokenCalls = 0;
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        tokenCalls += 1;
        if (tokenCalls === 1) return firstTokenGate.promise;
        return jsonResponse({ accessToken: `token-${tokenCalls}`, expireIn: 7200 });
      }
      if (url === "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend") {
        return jsonResponse({});
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    const sends = Promise.all([
      api.sendText(DIRECT_TARGET, "msg-1"),
      api.sendText(DIRECT_TARGET, "msg-2"),
      api.sendText(DIRECT_TARGET, "msg-3"),
      api.sendText(DIRECT_TARGET, "msg-4"),
    ]);

    expect(tokenCalls).toBe(1);
    firstTokenGate.resolve(
      jsonResponse({ accessToken: "shared-token", expireIn: 7200 }),
    );
    await sends;
    expect(tokenCalls).toBe(1);

    const failingGate = deferred<Response>();
    let failedTokenCalls = 0;
    const recoveryFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        failedTokenCalls += 1;
        if (failedTokenCalls === 1) return failingGate.promise;
        return jsonResponse({ accessToken: "recovered-token", expireIn: 7200 });
      }
      return jsonResponse({});
    });
    const recoveryApi = new DingTalkApiClient(
      "app-key",
      "app-secret",
      recoveryFetcher,
    );

    const failPair = Promise.allSettled([
      recoveryApi.sendText(DIRECT_TARGET, "a"),
      recoveryApi.sendText(DIRECT_TARGET, "b"),
    ]);
    expect(failedTokenCalls).toBe(1);
    failingGate.resolve(jsonResponse({}, 500));
    const settledPair = await failPair;
    expect(settledPair.every((item) => item.status === "rejected")).toBe(true);

    await recoveryApi.sendText(DIRECT_TARGET, "c");
    expect(failedTokenCalls).toBe(2);
  });

  it("deduplicates concurrent OAPI access token refreshes with single-flight", async () => {
    const oapiGate = deferred<Response>();
    let oapiTokenCalls = 0;
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith("https://oapi.dingtalk.com/gettoken")) {
        oapiTokenCalls += 1;
        return oapiGate.promise;
      }
      if (url.startsWith("https://oapi.dingtalk.com/media/upload")) {
        return jsonResponse({ errcode: 0, media_id: "@media-sf" });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    const uploads = Promise.all([
      api.uploadImage(PNG_BYTES, "a.png"),
      api.uploadImage(PNG_BYTES, "b.png"),
      api.uploadImage(PNG_BYTES, "c.png"),
    ]);

    expect(oapiTokenCalls).toBe(1);
    oapiGate.resolve(
      jsonResponse({
        errcode: 0,
        access_token: "shared-oapi-token",
        expires_in: 7200,
      }),
    );
    await expect(uploads).resolves.toEqual(["media-sf", "media-sf", "media-sf"]);
    expect(oapiTokenCalls).toBe(1);
  });

  it("clears cached access token on HTTP 401 so subsequent calls fetch a fresh token", async () => {
    let v1TokenCount = 0;
    let sendCount = 0;
    let oapiTokenCount = 0;
    let uploadCount = 0;
    const observedSendTokens: string[] = [];
    const observedUploadTokens: string[] = [];

    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        v1TokenCount += 1;
        return jsonResponse({
          accessToken: `v1-token-${v1TokenCount}`,
          expireIn: 7200,
        });
      }
      if (url === "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend") {
        sendCount += 1;
        const headers = init?.headers as Record<string, string>;
        observedSendTokens.push(headers["x-acs-dingtalk-access-token"] ?? "");
        if (sendCount === 2) return jsonResponse({}, 401);
        return jsonResponse({});
      }
      if (url.startsWith("https://oapi.dingtalk.com/gettoken")) {
        oapiTokenCount += 1;
        return jsonResponse({
          errcode: 0,
          access_token: `oapi-token-${oapiTokenCount}`,
          expires_in: 7200,
        });
      }
      if (url.startsWith("https://oapi.dingtalk.com/media/upload")) {
        uploadCount += 1;
        const parsed = new URL(url);
        observedUploadTokens.push(parsed.searchParams.get("access_token") ?? "");
        if (uploadCount === 2) return jsonResponse({}, 401);
        return jsonResponse({ errcode: 0, media_id: `@m-${uploadCount}` });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await api.sendText(DIRECT_TARGET, "ok-1");
    await expect(api.sendText(DIRECT_TARGET, "expired-2")).rejects.toThrow(
      /HTTP 401/,
    );
    await api.sendText(DIRECT_TARGET, "refreshed-3");

    expect(v1TokenCount).toBe(2);
    expect(observedSendTokens).toEqual(["v1-token-1", "v1-token-1", "v1-token-2"]);

    await api.uploadImage(PNG_BYTES, "1.png");
    await expect(api.uploadImage(PNG_BYTES, "2.png")).rejects.toThrow(/HTTP 401/);
    await api.uploadImage(PNG_BYTES, "3.png");

    expect(oapiTokenCount).toBe(2);
    expect(observedUploadTokens).toEqual([
      "oapi-token-1",
      "oapi-token-1",
      "oapi-token-2",
    ]);
  });

  it("keeps in-flight refresh and same-value renewed cache intact when a stale 401 arrives for OAuth and OAPI", async () => {
    vi.useFakeTimers();

    const staleSendGate = deferred<Response>();
    const secondV1TokenGate = deferred<Response>();
    let v1Tokens = 0;
    let v1Sends = 0;
    const oauthFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        v1Tokens += 1;
        if (v1Tokens === 1) return jsonResponse({ accessToken: "same-v1", expireIn: 61 });
        return secondV1TokenGate.promise;
      }
      v1Sends += 1;
      if (v1Sends === 1) return staleSendGate.promise;
      return jsonResponse({});
    });
    const oauthApi = new DingTalkApiClient("app-key", "app-secret", oauthFetcher);

    const sendA = oauthApi.sendText(DIRECT_TARGET, "A");
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_100);

    const sendB = oauthApi.sendText(DIRECT_TARGET, "B");
    await Promise.resolve();
    staleSendGate.resolve(jsonResponse({}, 401));
    await expect(sendA).rejects.toThrow(/HTTP 401/);

    const sendC = oauthApi.sendText(DIRECT_TARGET, "C");
    secondV1TokenGate.resolve(jsonResponse({ accessToken: "same-v1", expireIn: 7200 }));
    await Promise.all([sendB, sendC]);
    expect(v1Tokens).toBe(2);

    const staleSameValGate = deferred<Response>();
    let v1SameTokens = 0;
    let v1SameSends = 0;
    const sameValFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        v1SameTokens += 1;
        return jsonResponse({
          accessToken: "same-v1",
          expireIn: v1SameTokens === 1 ? 61 : 7200,
        });
      }
      v1SameSends += 1;
      if (v1SameSends === 1) return staleSameValGate.promise;
      return jsonResponse({});
    });
    const sameValApi = new DingTalkApiClient("app-key", "app-secret", sameValFetcher);
    const slowOld = sameValApi.sendText(DIRECT_TARGET, "old");
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_100);
    await sameValApi.sendText(DIRECT_TARGET, "renewed");
    staleSameValGate.resolve(jsonResponse({}, 401));
    await expect(slowOld).rejects.toThrow(/HTTP 401/);
    await sameValApi.sendText(DIRECT_TARGET, "after-stale-401");
    expect(v1SameTokens).toBe(2);

    const staleUploadGate = deferred<Response>();
    const secondOapiGate = deferred<Response>();
    let oapiTokens = 0;
    let uploads = 0;
    const oapiFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith("https://oapi.dingtalk.com/gettoken")) {
        oapiTokens += 1;
        if (oapiTokens === 1) {
          return jsonResponse({ errcode: 0, access_token: "same-oapi", expires_in: 61 });
        }
        return secondOapiGate.promise;
      }
      uploads += 1;
      if (uploads === 1) return staleUploadGate.promise;
      return jsonResponse({ errcode: 0, media_id: `@m-${uploads}` });
    });
    const oapiApi = new DingTalkApiClient("app-key", "app-secret", oapiFetcher);

    const upA = oapiApi.uploadImage(PNG_BYTES, "a.png");
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_100);

    const upB = oapiApi.uploadImage(PNG_BYTES, "b.png");
    await Promise.resolve();
    staleUploadGate.resolve(jsonResponse({}, 401));
    await expect(upA).rejects.toThrow(/HTTP 401/);

    const upC = oapiApi.uploadImage(PNG_BYTES, "c.png");
    secondOapiGate.resolve(
      jsonResponse({ errcode: 0, access_token: "same-oapi", expires_in: 7200 }),
    );
    await Promise.all([upB, upC]);
    expect(oapiTokens).toBe(2);

    const staleOapiSameGate = deferred<Response>();
    let oapiSameTokens = 0;
    let oapiSameUploads = 0;
    const oapiSameFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith("https://oapi.dingtalk.com/gettoken")) {
        oapiSameTokens += 1;
        return jsonResponse({
          errcode: 0,
          access_token: "same-oapi",
          expires_in: oapiSameTokens === 1 ? 61 : 7200,
        });
      }
      oapiSameUploads += 1;
      if (oapiSameUploads === 1) return staleOapiSameGate.promise;
      return jsonResponse({ errcode: 0, media_id: `@s-${oapiSameUploads}` });
    });
    const oapiSameApi = new DingTalkApiClient("app-key", "app-secret", oapiSameFetcher);
    const oldUpload = oapiSameApi.uploadImage(PNG_BYTES, "old.png");
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1_100);
    await oapiSameApi.uploadImage(PNG_BYTES, "renewed.png");
    staleOapiSameGate.resolve(jsonResponse({}, 401));
    await expect(oldUpload).rejects.toThrow(/HTTP 401/);
    await oapiSameApi.uploadImage(PNG_BYTES, "after-stale.png");
    expect(oapiSameTokens).toBe(2);
  });

  it("does not resend via OAuth fallback when sessionWebhook fails or times out after HTTP 200 headers", async () => {
    vi.useFakeTimers();

    let pulled = false;
    const brokenAfter200 = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!pulled) {
          pulled = true;
          controller.enqueue(new TextEncoder().encode('{"errcode":0}'));
          return;
        }
        controller.error(new Error("connection reset before EOF"));
      },
    });
    const brokenFetcher = vi.fn<typeof fetch>(async () => {
      return new Response(brokenAfter200, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const brokenApi = new DingTalkApiClient("app-key", "app-secret", brokenFetcher);

    await expect(
      brokenApi.sendMarkdown(WEBHOOK_TARGET, "## title\nbody"),
    ).rejects.toThrow(/connection reset before EOF/);
    expect(brokenFetcher).toHaveBeenCalledTimes(1);
    expect(String(brokenFetcher.mock.calls[0]?.[0])).toBe(WEBHOOK_URL);

    const hangingAfter200 = makeHangingStream();
    const timeoutFetcher = vi.fn<typeof fetch>(async () => {
      return new Response(hangingAfter200.stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const timeoutApi = new DingTalkApiClient("app-key", "app-secret", timeoutFetcher);

    const pending = timeoutApi.sendText(WEBHOOK_TARGET, "hello");
    const settled = expect(pending).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(DINGTALK_HTTP_TIMEOUT_MS);
    await settled;
    expect(hangingAfter200.isCancelled()).toBe(true);
    expect(timeoutFetcher).toHaveBeenCalledTimes(1);
    expect(String(timeoutFetcher.mock.calls[0]?.[0])).toBe(WEBHOOK_URL);

    const assertCurrent = vi.fn();
    const fallbackFetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ accessToken: "oauth-tok", expireIn: 7200 }))
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({}));
    const fallbackApi = new DingTalkApiClient("app-key", "app-secret", fallbackFetcher);
    await fallbackApi.validateCredentials();
    await fallbackApi.sendText(WEBHOOK_TARGET, "fallback-ok", assertCurrent);
    expect(assertCurrent).toHaveBeenCalledTimes(3);
    expect(fallbackFetcher.mock.calls.map(([u]) => String(u))).toEqual([
      "https://api.dingtalk.com/v1.0/oauth2/accessToken",
      WEBHOOK_URL,
      "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
    ]);
  });

  it("ignores stale in-flight token response that resolves after clearAccessToken()", async () => {
    const staleGate = deferred<Response>();
    let tokenCalls = 0;
    const sentTokens: string[] = [];

    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        tokenCalls += 1;
        if (tokenCalls === 1) return staleGate.promise;
        return jsonResponse({ accessToken: "fresh-token", expireIn: 7200 });
      }
      if (url === "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend") {
        const headers = init?.headers as Record<string, string>;
        sentTokens.push(headers["x-acs-dingtalk-access-token"] ?? "");
        return jsonResponse({});
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    const first = api.validateCredentials();
    api.clearAccessToken();
    await api.sendText(DIRECT_TARGET, "fresh-first");

    staleGate.resolve(
      jsonResponse({ accessToken: "stale-token", expireIn: 7200 }),
    );
    await first;

    await api.sendText(DIRECT_TARGET, "fresh-second");
    expect(sentTokens).toEqual(["fresh-token", "fresh-token"]);
  });
});
