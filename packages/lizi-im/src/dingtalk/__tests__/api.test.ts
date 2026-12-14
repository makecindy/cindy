import { Buffer } from "node:buffer";

import { describe, expect, it, vi } from "vitest";

import { DingTalkApiClient } from "../api.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

describe("DingTalkApiClient", () => {
  it.each([
    ["list with a link", "\r\n---\r\n- [周报](https://example.com)\n正文", "周报"],
    ["exactly 64 code points", "😀".repeat(64), "😀".repeat(64)],
    ["over 64 code points", "😀".repeat(65), "😀".repeat(63) + "…"],
    ["no usable line", "\n~~~ts\n---\n###\n", "Cindy"],
  ])("sends the Markdown title and original body: %s", async (_, text, title) => {
    const fetcher = vi.fn<typeof fetch>(async () => jsonResponse({}));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    await api.sendMarkdown({
      kind: "direct",
      id: "user-1",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession",
      sessionWebhookExpiresAt: null,
    }, text);
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      msgtype: "markdown",
      markdown: { title, text },
    });
  });

  it("uploads image bytes and sends a native direct image message", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://oapi.dingtalk.com/gettoken")) {
        return jsonResponse({
          errcode: 0,
          access_token: "oapi-token",
          expires_in: 7200,
        });
      }
      if (url.startsWith("https://oapi.dingtalk.com/media/upload")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBeInstanceOf(FormData);
        return jsonResponse({ errcode: 0, media_id: "@media-1" });
      }
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        return jsonResponse({ accessToken: "api-token", expireIn: 7200 });
      }
      if (url === "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend") {
        return jsonResponse({});
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await api.sendImage(
      {
        kind: "direct",
        id: "owner-1",
        sessionWebhook: null,
        sessionWebhookExpiresAt: null,
      },
      PNG_BYTES,
      "picture.png",
    );

    const sendCall = fetcher.mock.calls.find(
      ([url]) =>
        String(url) ===
        "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
    );
    expect(sendCall).toBeDefined();
    expect(JSON.parse(String(sendCall?.[1]?.body))).toEqual({
      robotCode: "app-key",
      userIds: ["owner-1"],
      msgKey: "sampleImageMsg",
      msgParam: JSON.stringify({ photoURL: "@media-1" }),
    });
  });

  it("uploads only the visible bytes from a Node Buffer view", async () => {
    const backing = Buffer.from([0xde, 0xad, ...PNG_BYTES, 0xbe, 0xef]);
    const imageView = backing.subarray(2, 2 + PNG_BYTES.byteLength);
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://oapi.dingtalk.com/gettoken")) {
        return jsonResponse({
          errcode: 0,
          access_token: "oapi-token",
          expires_in: 7200,
        });
      }
      if (url.startsWith("https://oapi.dingtalk.com/media/upload")) {
        const form = init?.body as FormData;
        const media = form.get("media");
        expect(media).toBeInstanceOf(Blob);
        expect(
          Array.from(new Uint8Array(await (media as Blob).arrayBuffer())),
        ).toEqual(Array.from(PNG_BYTES));
        return jsonResponse({ errcode: 0, media_id: "@media-1" });
      }
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        return jsonResponse({ accessToken: "api-token", expireIn: 7200 });
      }
      if (url === "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend") {
        return jsonResponse({});
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await api.sendImage(
      {
        kind: "direct",
        id: "owner-1",
        sessionWebhook: null,
        sessionWebhookExpiresAt: null,
      },
      imageView,
      "picture.png",
    );
  });

  it("rejects non-image outbound bytes before making a request", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await expect(
      api.sendImage(
        {
          kind: "direct",
          id: "owner-1",
          sessionWebhook: null,
          sessionWebhookExpiresAt: null,
        },
        new TextEncoder().encode("<html>not an image</html>"),
      ),
    ).rejects.toThrow(/not an image/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("never posts to an untrusted session webhook and falls back to the fixed API", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(jsonResponse({}));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await api.sendText(
      {
        kind: "direct",
        id: "owner-1",
        sessionWebhook: "https://example.invalid/collect",
        sessionWebhookExpiresAt: Date.now() + 60_000,
      },
      "hello",
    );

    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.dingtalk.com/v1.0/oauth2/accessToken",
      "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
    ]);
  });

  it("keeps an outbound webhook request alive during an inbound media stop", async () => {
    const webhookSignal: { current?: AbortSignal } = {};
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/robot/sessionWebhook") {
        webhookSignal.current = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    const sending = api
      .sendText(
        {
          kind: "direct",
          id: "owner",
          sessionWebhook: "https://api.dingtalk.com/v1.0/robot/sessionWebhook",
          sessionWebhookExpiresAt: null,
        },
        "hello",
      )
      .catch(() => undefined);
    await vi.waitFor(() =>
      expect(fetcher).toHaveBeenCalledWith(
        "https://api.dingtalk.com/v1.0/robot/sessionWebhook",
        expect.anything(),
      ),
    );

    api.abortActiveMediaRequests();

    expect(webhookSignal.current?.aborted).toBe(false);
    api.close();
    await sending;
  });

  it("cancels a pending signed-URL setup when inbound downloads stop", async () => {
    let setupSignal: AbortSignal | undefined;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        return jsonResponse({ accessToken: "token", expireIn: 7200 });
      }
      if (url === "https://api.dingtalk.com/v1.0/robot/messageFiles/download") {
        setupSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    // 立刻挂上处理: 否则拒绝发生在断言挂载之前, Node 会报未处理拒绝。
    const downloading = api.downloadFile("download-code").then(
      () => null,
      (err: unknown) => err,
    );
    await vi.waitFor(() => expect(setupSignal).toBeDefined());

    api.abortActiveMediaRequests();

    expect(await downloading).toBeInstanceOf(Error);
    expect(setupSignal?.aborted).toBe(true);
  });

  // 连接级信号是入站下载作用域的中止入口：换代或断开时整条链一起停，
  // 同代重连时信号保留，链继续跑完（见 DingTalkIM.connect）。
  it("aborts an in-flight download when the connection signal aborts", async () => {
    let setupSignal: AbortSignal | undefined;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        return jsonResponse({ accessToken: "token", expireIn: 7200 });
      }
      if (url === "https://api.dingtalk.com/v1.0/robot/messageFiles/download") {
        setupSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const connection = new AbortController();
    const api = new DingTalkApiClient(
      "app-key",
      "app-secret",
      fetcher,
      connection.signal,
    );
    // 立刻挂上处理: 否则拒绝发生在断言挂载之前, Node 会报未处理拒绝。
    const downloading = api.downloadFile("download-code").then(
      () => null,
      (err: unknown) => err,
    );
    await vi.waitFor(() => expect(setupSignal).toBeDefined());

    connection.abort();

    expect(await downloading).toBeInstanceOf(Error);
    expect(setupSignal?.aborted).toBe(true);
  });

  it("refuses a new inbound download once the connection signal aborted", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => {
      throw new Error("unexpected request");
    });
    const connection = new AbortController();
    const api = new DingTalkApiClient(
      "app-key",
      "app-secret",
      fetcher,
      connection.signal,
    );

    connection.abort();

    await expect(api.downloadFile("download-code")).rejects.toThrow(
      /media scope is closed/,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("aborts the token refresh that an inbound download needs", async () => {
    let tokenSignal: AbortSignal | undefined;
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        tokenSignal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        });
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    // 立刻挂上处理: 否则拒绝发生在断言挂载之前, Node 会报未处理拒绝。
    const downloading = api.downloadFile("download-code").then(
      () => null,
      (err: unknown) => err,
    );
    await vi.waitFor(() => expect(tokenSignal).toBeDefined());

    api.abortActiveMediaRequests();

    expect(await downloading).toBeInstanceOf(Error);
    expect(tokenSignal?.aborted).toBe(true);
  });

  it("refuses to start a new inbound download once the media scope is closed", async () => {
    const fetcher = vi.fn<typeof fetch>();
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    api.abortActiveMediaRequests();

    await expect(api.downloadFile("download-code")).rejects.toThrow(
      /media scope is closed/,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps the signed-URL setup deadline and abort handle alive through the body read", async () => {
    vi.useFakeTimers();
    try {
      let setupSignal: AbortSignal | undefined;
      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
          return jsonResponse({ accessToken: "token", expireIn: 7200 });
        }
        if (url === "https://api.dingtalk.com/v1.0/robot/messageFiles/download") {
          setupSignal = init?.signal ?? undefined;
          // 头部到了、body 一直不来: 定时器与 controller 必须还挂着。
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener(
                "abort",
                () => controller.close(),
                { once: true },
              );
            },
            cancel() {},
          });
          return new Response(body);
        }
        throw new Error(`unexpected URL: ${url}`);
      });
      const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
      const downloading = api.downloadFile("download-code").then(
        () => null,
        (err: unknown) => err,
      );
      await vi.waitFor(() => expect(setupSignal).toBeDefined());

      await vi.advanceTimersByTimeAsync(30_000);

      expect(setupSignal?.aborted).toBe(true);
      expect(await downloading).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects media download URLs outside the expected service domains", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ downloadUrl: "https://127.0.0.1/internal-resource" }),
      );
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await expect(api.downloadImage("download-code")).rejects.toThrow(
      /untrusted URL/,
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("delegates temporary media URLs to a host guarded downloader", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          downloadUrl:
            "http://wukong-file-im-zjk.oss-cn-zhangjiakou.aliyuncs.com/signed/image?signature=secret",
        }),
      );
    const guardedMediaFetcher = vi.fn(async () => ({
      buffer: PNG_BYTES,
      mimeType: "application/octet-stream",
    }));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await expect(
      api.downloadImage("download-code", guardedMediaFetcher),
    ).resolves.toEqual({ buffer: PNG_BYTES, mimeType: "image/png" });
    expect(guardedMediaFetcher).toHaveBeenCalledWith(
      "https://wukong-file-im-zjk.oss-cn-zhangjiakou.aliyuncs.com/signed/image?signature=secret",
      20 * 1024 * 1024,
    );
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  // #14765: 文件 / 视频走同一个平台接口, 但不做图片字节校验, 字节上限也更宽。
  it("downloads files through the same endpoint without image validation", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          downloadUrl:
            "http://wukong-file-im-zjk.oss-cn-zhangjiakou.aliyuncs.com/signed/file?signature=secret",
        }),
      );
    const guardedMediaFetcher = vi.fn(async () => ({
      buffer: new TextEncoder().encode("PK"),
      mimeType: "application/octet-stream",
    }));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await expect(
      api.downloadFile("download-code", guardedMediaFetcher),
    ).resolves.toEqual({
      buffer: new TextEncoder().encode("PK"),
      mimeType: "application/octet-stream",
    });
    expect(guardedMediaFetcher).toHaveBeenCalledWith(
      "https://wukong-file-im-zjk.oss-cn-zhangjiakou.aliyuncs.com/signed/file?signature=secret",
      30 * 1024 * 1024,
    );
  });

  it("validates media bytes returned by the host guarded downloader", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ downloadUrl: "https://cdn.example/image" }),
      );
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await expect(
      api.downloadImage("download-code", async () => ({
        buffer: new TextEncoder().encode("not an image"),
      })),
    ).rejects.toThrow(/not an image/);
  });

  it("follows a bounded redirect between trusted DingTalk media hosts", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          downloadUrl: "https://media.dingtalk.com/temporary/image",
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            location: "https://download.dingtalk.com/final/image.png",
          },
        }),
      )
      .mockResolvedValueOnce(new Response(PNG_BYTES));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await expect(api.downloadImage("download-code")).resolves.toEqual({
      buffer: PNG_BYTES,
      mimeType: "image/png",
    });
    expect(fetcher.mock.calls.slice(2).map(([url]) => String(url))).toEqual([
      "https://media.dingtalk.com/temporary/image",
      "https://download.dingtalk.com/final/image.png",
    ]);
  });

  it("keeps client-close cancellation active while reading a media body", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(PNG_BYTES);
        // Never close: the next read stays pending until the signal aborts it.
      },
      cancel() {},
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          downloadUrl: "https://download.dingtalk.com/final/image.png",
        }),
      )
      .mockResolvedValueOnce(
        new Response(body, { headers: { "content-type": "image/png" } }),
      );
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    const downloading = api.downloadImage("download-code");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    api.close();

    await expect(downloading).rejects.toThrow();
  });

  it("keeps the media timeout active through body reads", async () => {
    vi.useFakeTimers();
    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(PNG_BYTES);
        },
        cancel() {},
      });
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          jsonResponse({ accessToken: "token", expireIn: 7200 }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            downloadUrl: "https://download.dingtalk.com/final/image.png",
          }),
        )
        .mockResolvedValueOnce(new Response(body));
      const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
      let settled = false;
      const downloading = api.downloadImage("download-code").finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
      const rejected = expect(downloading).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a trusted media URL that redirects outside the allowlist", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ accessToken: "token", expireIn: 7200 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          downloadUrl: "https://media.dingtalk.com/temporary/image",
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://example.invalid/collect" },
        }),
      );
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);

    await expect(api.downloadImage("download-code")).rejects.toThrow(
      /untrusted URL/,
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
