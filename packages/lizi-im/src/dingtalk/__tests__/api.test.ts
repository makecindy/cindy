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

  it.each([
    ["direct", { kind: "direct", id: "owner-1" }, true],
    ["group", { kind: "group", id: "cid-1" }, false],
  ] as const)("creates and delivers a %s card", async (_, target, callback) => {
    const fetcher = vi.fn<typeof fetch>(async (input) =>
      String(input) === "https://api.dingtalk.com/v1.0/oauth2/accessToken"
        ? jsonResponse({ accessToken: "api-token", expireIn: 7200 })
        : jsonResponse({ success: true, result: { deliverResults: [{ success: true }] } }));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    await api.createAndDeliverCard(
      { ...target, sessionWebhook: null, sessionWebhookExpiresAt: null },
      { templateId: "tpl.schema", outTrackId: "track-1", params: { a: "1" }, callback },
    );
    const [url, init] = fetcher.mock.calls[1]!;
    expect(String(url)).toBe("https://api.dingtalk.com/v1.0/card/instances/createAndDeliver");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("x-acs-dingtalk-access-token")).toBe("api-token");
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({
      cardTemplateId: "tpl.schema",
      outTrackId: "track-1",
      cardData: { cardParamMap: { a: "1" } },
      userIdType: 1,
    });
    if (target.kind === "direct") {
      expect(body).toMatchObject({
        callbackType: "STREAM",
        openSpaceId: "dtv1.card//IM_ROBOT.owner-1",
        imRobotOpenSpaceModel: { supportForward: false },
        imRobotOpenDeliverModel: { spaceType: "IM_ROBOT", robotCode: "app-key", extension: { dynamicSummary: "true" } },
      });
    } else {
      expect(body).not.toHaveProperty("callbackType");
      expect(body).toMatchObject({
        openSpaceId: "dtv1.card//IM_GROUP.cid-1",
        imGroupOpenSpaceModel: { supportForward: true },
        imGroupOpenDeliverModel: { robotCode: "app-key", extension: { dynamicSummary: "true" } },
      });
    }
  });

  it.each([
    { success: false },
    { result: { deliverResults: [{ success: false, errorMsg: "robot not in chat" }] } },
  ])("treats a rejected card delivery as a failure %#", async (response) => {
    const fetcher = vi.fn<typeof fetch>(async (input) =>
      String(input) === "https://api.dingtalk.com/v1.0/oauth2/accessToken"
        ? jsonResponse({ accessToken: "api-token", expireIn: 7200 })
        : jsonResponse(response));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    await expect(api.createAndDeliverCard(
      { kind: "direct", id: "owner-1", sessionWebhook: null, sessionWebhookExpiresAt: null },
      { templateId: "tpl.schema", outTrackId: "track-1", params: {}, callback: false },
    )).rejects.toThrow("dingtalk card delivery was rejected");
  });

  it("updates card data by key and streams full content", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) =>
      String(input) === "https://api.dingtalk.com/v1.0/oauth2/accessToken"
        ? jsonResponse({ accessToken: "api-token", expireIn: 7200 })
        : jsonResponse({ success: true }));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    await api.updateCard("track-1", { flowStatus: "3" });
    await api.streamCard("track-1", "msgContent", "hello", true);
    const [updateUrl, updateInit] = fetcher.mock.calls[1]!;
    expect(String(updateUrl)).toBe("https://api.dingtalk.com/v1.0/card/instances");
    expect(updateInit?.method).toBe("PUT");
    expect(JSON.parse(String(updateInit?.body))).toEqual({
      outTrackId: "track-1",
      cardData: { cardParamMap: { flowStatus: "3" } },
      cardUpdateOptions: { updateCardDataByKey: true },
    });
    const [streamUrl, streamInit] = fetcher.mock.calls[2]!;
    expect(String(streamUrl)).toBe("https://api.dingtalk.com/v1.0/card/streaming");
    expect(streamInit?.method).toBe("PUT");
    expect(JSON.parse(String(streamInit?.body))).toEqual({
      outTrackId: "track-1",
      guid: expect.stringMatching(/^[0-9a-f-]{36}$/),
      key: "msgContent",
      content: "hello",
      isFull: true,
      isFinalize: true,
      isError: false,
    });
  });

  it("uploads typed media and enforces the voice size limit before any request", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) =>
      String(input).startsWith("https://oapi.dingtalk.com/gettoken")
        ? jsonResponse({ errcode: 0, access_token: "oapi-token", expires_in: 7200 })
        : jsonResponse({ errcode: 0, media_id: "@file-1" }));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    await expect(api.uploadMedia("file", Uint8Array.from([1, 2]), "a.pdf", "application/pdf")).resolves.toBe("@file-1");
    const uploadUrl = new URL(String(fetcher.mock.calls[1]![0]));
    expect(uploadUrl.origin + uploadUrl.pathname).toBe("https://oapi.dingtalk.com/media/upload");
    expect(uploadUrl.searchParams.get("type")).toBe("file");
    const form = fetcher.mock.calls[1]![1]?.body as FormData;
    expect((form.get("media") as File).name).toBe("a.pdf");
    fetcher.mockClear();
    await expect(api.uploadMedia("voice", new Uint8Array(2 * 1024 * 1024 + 1), "a.amr", "audio/amr"))
      .rejects.toThrow("invalid size");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("downloads inbound files through the guarded fetcher with the file limit", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ accessToken: "token", expireIn: 7200 }))
      .mockResolvedValueOnce(jsonResponse({ downloadUrl: "https://files.example-cdn.net/signed" }));
    const guarded = vi.fn(async () => ({ buffer: Uint8Array.from([7, 8]), mimeType: "application/pdf" }));
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    await expect(api.downloadFile("code-1", 1024, guarded)).resolves.toEqual(Uint8Array.from([7, 8]));
    expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toEqual({ downloadCode: "code-1", robotCode: "app-key" });
    expect(guarded).toHaveBeenCalledWith("https://files.example-cdn.net/signed", 1024);
    guarded.mockResolvedValueOnce({ buffer: new Uint8Array(), mimeType: "application/pdf" });
    fetcher
      .mockResolvedValueOnce(jsonResponse({ downloadUrl: "https://files.example-cdn.net/empty" }));
    await expect(api.downloadFile("code-2", 1024, guarded)).rejects.toThrow("invalid file size");
  });

  it("drops an app token DingTalk rejects with HTTP 401 and retries the call once", async () => {
    let issued = 0;
    const tokensSeen: Array<string | null> = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input) === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        issued += 1;
        return jsonResponse({ accessToken: `api-token-${issued}`, expireIn: 7200 });
      }
      const token = new Headers(init?.headers).get("x-acs-dingtalk-access-token");
      tokensSeen.push(token);
      return token === "api-token-1"
        ? jsonResponse({ code: "InvalidAuthentication", message: "invalid token" }, 401)
        : jsonResponse({ success: true, result: { deliverResults: [{ success: true }] } });
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    const target = { kind: "direct" as const, id: "user-1", sessionWebhook: null, sessionWebhookExpiresAt: null };
    await api.createAndDeliverCard(target, { templateId: "tpl.schema", outTrackId: "track-1", params: {}, callback: false });
    expect(tokensSeen).toEqual(["api-token-1", "api-token-2"]);
    await api.sendMessage(target, "sampleText", { content: "hi" });
    expect(tokensSeen.at(-1)).toBe("api-token-2");
    expect(issued).toBe(2);

    tokensSeen.length = 0;
    fetcher.mockImplementation(async (input, init) => {
      if (String(input) === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
        issued += 1;
        return jsonResponse({ accessToken: `api-token-${issued}`, expireIn: 7200 });
      }
      tokensSeen.push(new Headers(init?.headers).get("x-acs-dingtalk-access-token"));
      return jsonResponse({ code: "InvalidAuthentication" }, 401);
    });
    await expect(api.updateCard("track-1", { flowStatus: "3" })).rejects.toThrow("HTTP 401");
    expect(tokensSeen).toEqual(["api-token-2", "api-token-3"]);
  });

  it("re-issues the OAPI token when media upload reports it invalid", async () => {
    let issued = 0;
    const uploadTokens: Array<string | null> = [];
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/gettoken") {
        issued += 1;
        return jsonResponse({ errcode: 0, access_token: `oapi-token-${issued}`, expires_in: 7200 });
      }
      uploadTokens.push(url.searchParams.get("access_token"));
      return url.searchParams.get("access_token") === "oapi-token-1"
        ? jsonResponse({ errcode: 40014, errmsg: "invalid access_token" })
        : jsonResponse({ errcode: 0, media_id: "@file-2" });
    });
    const api = new DingTalkApiClient("app-key", "app-secret", fetcher);
    await expect(api.uploadMedia("file", Uint8Array.from([1, 2]), "a.pdf", "application/pdf")).resolves.toBe("@file-2");
    expect(uploadTokens).toEqual(["oapi-token-1", "oapi-token-2"]);
    const retriedForm = fetcher.mock.calls.at(-1)![1]?.body as FormData;
    expect((retriedForm.get("media") as File).size).toBe(2);
  });
});
