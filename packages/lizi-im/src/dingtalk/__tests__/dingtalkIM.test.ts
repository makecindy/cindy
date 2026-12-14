import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import type { DWClientDownStream } from "dingtalk-stream";

import type { IMHost, IMMessageEvent } from "../../types.js";
import { DingTalkIM, type DingTalkStreamClient } from "../index.js";
import * as cardSplit from "../../feishu/cardSplit.js";

class FakeClient implements DingTalkStreamClient {
  connected = false;
  registered = false;
  config = { autoReconnect: true };
  callback: ((message: DWClientDownStream) => void) | null = null;
  acknowledgements: Array<{ messageId: string; result: unknown }> = [];

  registerCallbackListener(
    _topic: string,
    callback: (message: DWClientDownStream) => void,
  ): DingTalkStreamClient {
    this.callback = callback;
    return this;
  }

  async connect(): Promise<void> {
    this.connected = true;
    this.registered = true;
  }

  disconnect(): void {
    this.connected = false;
    this.registered = false;
  }

  socketCallBackResponse(messageId: string, result: unknown): void {
    this.acknowledgements.push({ messageId, result });
  }

  emit(payload: Record<string, unknown>, callbackId = "callback-1"): void {
    this.callback?.({
      headers: { messageId: callbackId },
      data: JSON.stringify(payload),
    } as DWClientDownStream);
  }
}

function makeHost() {
  const secrets = new Map<string, string>([
    ["dingtalk-bot-app-key", "app-key"],
    ["dingtalk-bot-app-secret", "app-secret"],
  ]);
  const handlers = new Map<string, (payload?: unknown) => unknown>();
  const broadcasts: Array<{ channel: string; payload: unknown }> = [];
  const host: IMHost = {
    secrets: {
      write: (key, value) => {
        secrets.set(key, value);
        return true;
      },
      read: (key) => secrets.get(key) ?? null,
      remove: (key) => void secrets.delete(key),
      isAvailable: () => true,
    },
    ipc: {
      throwIpcError: (code, message) => {
        throw new Error(`[${code}] ${message}`);
      },
      handle: (channel, handler) => void handlers.set(channel, handler),
      broadcast: (channel, payload) =>
        void broadcasts.push({ channel, payload }),
    },
    paths: { feishuMediaDir: "/unused" },
    httpPostForm: async () => ({ status: 200, body: {} }),
  };
  return { host, secrets, handlers, broadcasts };
}

function validCredentialFetcher() {
  return vi.fn<typeof fetch>(
    async () =>
      new Response(
        JSON.stringify({ accessToken: "test-token", expireIn: 7200 }),
      ),
  );
}

it.each(["opening", "saving", "both leases revoked", "replaced"])(
  "rolls back a DingTalk replacement interrupted while %s",
  async (phase) => {
    const { host, secrets } = makeHost();
    const previous = new AbortController();
    const candidate = new AbortController();
    const revoked = new Error("candidate revoked");
    const clients: FakeClient[] = [];
    let startCandidate!: () => void;
    let finishCandidate!: () => void;
    let closeLateCandidate!: () => void;
    const candidateStarted = new Promise<void>(resolve => { startCandidate = resolve; });
    const candidateFinished = new Promise<void>(resolve => { finishCandidate = resolve; });
    const lateCandidateClosed = new Promise<void>(resolve => { closeLateCandidate = resolve; });
    const write = host.secrets.write;
    host.secrets.write = (name, value) => {
      if (value !== "new-secret") return write(name, value);
      if (phase === "both leases revoked") previous.abort();
      candidate.abort(revoked);
      return false;
    };
    const im = new DingTalkIM(host, {
      fetcher: validCredentialFetcher(),
      clientFactory: ({ appKey }) => {
        const client = new FakeClient();
        if (appKey === "new-key" && (phase === "opening" || phase === "replaced")) {
          let openedAfterRevocation = false;
          const connect = client.connect.bind(client);
          const disconnect = client.disconnect.bind(client);
          client.connect = async () => {
            startCandidate();
            await candidateFinished;
            await connect();
            openedAfterRevocation = true;
          };
          client.disconnect = () => {
            disconnect();
            if (openedAfterRevocation) closeLateCandidate();
          };
        }
        clients.push(client);
        return client;
      },
      captureOwnership(appKey) {
        const { signal } = appKey === "new-key" ? candidate : previous;
        return { signal, assertCurrent: () => signal.throwIfAborted() };
      },
    });
    try {
      await im.init();
      const saving = im.saveCredentials({ appKey: "new-key", appSecret: "new-secret" });
      const rejected = expect(saving).rejects.toThrow(revoked.message);
      if (phase === "opening" || phase === "replaced") {
        await candidateStarted;
        candidate.abort(revoked);
        if (phase === "replaced") {
          await im.saveCredentials({ appKey: "replacement-key", appSecret: "replacement-secret" });
        }
      }
      await rejected;
      const expectedKey = phase === "replaced" ? "replacement-key" : "app-key";
      const expectedStatus = phase === "both leases revoked" ? { kind: "idle" } : { kind: "connected", appId: expectedKey };
      expect(im.getStatus()).toEqual(expectedStatus);
      if (phase === "opening" || phase === "replaced") {
        finishCandidate();
        await lateCandidateClosed;
      }
      expect(clients.map(client => client.connected)).toEqual(phase === "both leases revoked" ? [false, false] : [false, false, true]);
      expect(im.getStatus()).toEqual(expectedStatus);
      expect(secrets.get("dingtalk-bot-app-key")).toBe(expectedKey);
      expect(secrets.get("dingtalk-bot-app-secret")).toBe(phase === "replaced" ? "replacement-secret" : "app-secret");
    } finally {
      finishCandidate();
      await im.dispose();
    }
  },
);

it.each(["first request", "second request", "revocation"] as const)(
  "reports DingTalk text delivery accurately after %s", async (failure) => {
    const { host } = makeHost();
    const sendFailure = new Error("request failed");
    const revoked = new Error("CALLER_CHANGED");
    const postMessage = vi.fn(async () => new Response("{}"));
    if (failure === "first request") postMessage.mockRejectedValueOnce(sendFailure);
    if (failure === "second request") postMessage.mockResolvedValueOnce(new Response("{}")).mockRejectedValueOnce(sendFailure);
    const fetcher = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/oToMessages/batchSend")
      ? postMessage() : new Response(JSON.stringify({ accessToken: "test-token", expireIn: 7200 })));
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      const result = im.sendText("owner", "line\n".repeat(2000), {
        assertCurrent: () => {
          if (failure === "revocation" && postMessage.mock.calls.length > 0) throw revoked;
        },
      });
      if (failure === "first request") {
        await expect(result).rejects.toBe(sendFailure);
      } else {
        await expect(result).rejects.toMatchObject({
          code: "DELIVERY_UNKNOWN",
          cause: failure === "revocation" ? revoked : sendFailure,
        });
      }
      expect(postMessage).toHaveBeenCalledTimes(failure === "second request" ? 2 : 1);
    } finally {
      await im.dispose();
    }
  },
);

describe('DingTalk connection recovery', () => {
  it('backs off repeated failures and cancels retries when credentials are cleared', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    const { host } = makeHost();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("offline"));
    const im = new DingTalkIM(host, { fetcher });
    try {
      await im.init();
      await vi.advanceTimersByTimeAsync(800);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_599);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetcher).toHaveBeenCalledTimes(3);
      await im.clearCredentials();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(im.getStatus().kind).toBe("idle");
    } finally {
      await im.dispose();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("recovers a dropped stream without enabling the SDK retry loop", async () => {
    vi.useFakeTimers();
    const { host } = makeHost();
    const clients: FakeClient[] = [];
    const im = new DingTalkIM(host, {
      fetcher: validCredentialFetcher(),
      clientFactory: () => {
        const client = new FakeClient();
        clients.push(client);
        return client;
      },
    });
    const received = vi.fn();
    im.onMessage(received);
    try {
      await im.init();
      expect(clients[0].config.autoReconnect).toBe(false);
      clients[0].emit(directMessage());
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toHaveBeenCalledOnce();
      clients[0].connected = false;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(clients).toHaveLength(2);
      expect(im.getStatus().kind).toBe("connected");
      clients[1].emit(directMessage());
      clients[0].emit(directMessage({ msgId: "stale-client" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toHaveBeenCalledOnce();
      clients[1].emit(directMessage({ msgId: "new-message" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toHaveBeenCalledTimes(2);
      await im.dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(clients).toHaveLength(2);
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  // Issue #15314: a same-generation reconnect swaps the API client but keeps
  // the connection generation, so an in-flight inbound download must survive
  // it: the parked request is neither cancelled nor lost.
  it("keeps an in-flight download alive across a same-generation reconnect", async () => {
    vi.useFakeTimers();
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const fileBytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: fileBytes,
      mimeType: "application/octet-stream",
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => {
        throw new Error("unexpected image cache");
      }),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const stage = vi.fn(async () => ({
      absPath: "/staging/quote.xlsx",
      discard: async () => {},
    }));
    host.files = { stage };

    let calls = 0;
    let signedUrlSignal: AbortSignal | null | undefined;
    let releaseSignedUrl!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
      calls += 1;
      if (calls === 1)
        return new Response(
          JSON.stringify({ accessToken: "token", expireIn: 7200 }),
        );
      if (calls === 2) {
        // 取签名链接这一步挂起，直到同代重连之后再放行。
        signedUrlSignal = init?.signal;
        return await new Promise<Response>((resolve, reject) => {
          releaseSignedUrl = resolve;
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("signed url request aborted")),
            { once: true },
          );
        });
      }
      // 同代重连后的令牌刷新。
      return new Response(
        JSON.stringify({ accessToken: "token-2", expireIn: 7200 }),
      );
    });

    const clients: FakeClient[] = [];
    const im = new DingTalkIM(host, {
      clientFactory: () => {
        const client = new FakeClient();
        clients.push(client);
        return client;
      },
      fetcher,
    });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    try {
      await im.init();
      clients[0].emit(
        directMessage({
          msgId: "file-reconnect",
          msgtype: "file",
          content: { downloadCode: "download-file", fileName: "quote.xlsx" },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(2);

      // 流断了：同代自动重连（连接代次不变）。
      clients[0].connected = false;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(clients).toHaveLength(2);
      expect(im.getStatus().kind).toBe("connected");

      // 同代重连不得取消在途下载。
      expect(signedUrlSignal?.aborted).toBe(false);

      releaseSignedUrl(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/file",
          }),
        ),
      );
      await vi.advanceTimersByTimeAsync(0);

      expect(received).toHaveLength(1);
      expect(received[0]?.attachments).toEqual([
        expect.objectContaining({
          kind: "file",
          absPath: "/staging/quote.xlsx",
          originalName: "quote.xlsx",
        }),
      ]);
      expect(received[0]?.unsupported).toEqual([]);
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  // Issue #15314, queued case: while the replacement client is still being
  // validated, the lane queue can start the next accepted file envelope. It
  // must use the API that accepted it, not `this.api`, which is null in that
  // same-generation reconnect window.
  it("runs a queued file download on the API that accepted it during a reconnect window", async () => {
    vi.useFakeTimers();
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const fileBytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: fileBytes,
      mimeType: "application/octet-stream",
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => {
        throw new Error("unexpected image cache");
      }),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    let staged = 0;
    const stage = vi.fn(async () => {
      staged += 1;
      return {
        absPath: `/staging/quote-${staged}.xlsx`,
        discard: async () => {},
      };
    });
    host.files = { stage };

    let calls = 0;
    let releaseSignedUrl!: (response: Response) => void;
    let releaseReconnectToken!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
      calls += 1;
      if (calls === 1)
        return new Response(
          JSON.stringify({ accessToken: "token", expireIn: 7200 }),
        );
      if (calls === 2) {
        // 第一条文件消息的签名 URL 挂起，覆盖第二条消息的排队窗口。
        return await new Promise<Response>((resolve, reject) => {
          releaseSignedUrl = resolve;
          init?.signal?.addEventListener(
            "abort",
            () => reject(new Error("signed url request aborted")),
            { once: true },
          );
        });
      }
      if (calls === 3) {
        // 同代重连卡在凭证校验：旧 API 槽位已被清空，替代客户端还没装上。
        return await new Promise<Response>((resolve) => {
          releaseReconnectToken = resolve;
        });
      }
      // 排队中的第二条消息继续用被绑定旧 API 的已缓存令牌取签名链接。
      return new Response(
        JSON.stringify({
          downloadUrl: "https://temporary-media.example-cdn.net/signed/file",
        }),
      );
    });

    const clients: FakeClient[] = [];
    const im = new DingTalkIM(host, {
      clientFactory: () => {
        const client = new FakeClient();
        clients.push(client);
        return client;
      },
      fetcher,
    });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    try {
      await im.init();
      clients[0].emit(
        directMessage({
          msgId: "queued-file-1",
          msgtype: "file",
          content: { downloadCode: "download-file-1", fileName: "quote.xlsx" },
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(2);

      // 第一条还在下载时，同 lane 第二条已经排队并被旧 API 接受。
      clients[0].emit(
        directMessage({
          msgId: "queued-file-2",
          msgtype: "file",
          content: { downloadCode: "download-file-2", fileName: "quote.xlsx" },
        }),
      );

      clients[0].connected = false;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(clients).toHaveLength(1);
      expect(fetcher).toHaveBeenCalledTimes(3);

      // 在替代客户端装好前放行第一条；完成后 lane 立即启动第二条。
      releaseSignedUrl(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/file",
          }),
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toHaveLength(2);
      expect(fetcher).toHaveBeenCalledTimes(4);

      releaseReconnectToken(
        new Response(JSON.stringify({ accessToken: "token-2", expireIn: 7200 })),
      );
      await vi.advanceTimersByTimeAsync(4_000);
      expect(clients).toHaveLength(2);
      expect(im.getStatus().kind).toBe("connected");

      expect(received.map((event) => event.messageId)).toEqual([
        "queued-file-1",
        "queued-file-2",
      ]);
      expect(received.map((event) => event.unsupported)).toEqual([[], []]);
      expect(received.map((event) => event.attachments)).toEqual([
        [
          expect.objectContaining({
            kind: "file",
            absPath: "/staging/quote-1.xlsx",
            originalName: "quote.xlsx",
          }),
        ],
        [
          expect.objectContaining({
            kind: "file",
            absPath: "/staging/quote-2.xlsx",
            originalName: "quote.xlsx",
          }),
        ],
      ]);
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });

  it("does not open a socket when disposed during credential validation", async () => {
    const { host } = makeHost();
    let resolve!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const clientFactory = vi.fn(() => new FakeClient());
    const im = new DingTalkIM(host, { fetcher, clientFactory });
    const starting = im.init();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await im.dispose();
    resolve(
      new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
    );
    await starting;
    expect(clientFactory).not.toHaveBeenCalled();
    expect(im.getStatus().kind).toBe("idle");
  });

  it.each(["recover", "dispose", "auth"])(
    "handles startup failure: %s",
    async (outcome) => {
      vi.useFakeTimers();
      const { host } = makeHost();
      const fetcher = validCredentialFetcher();
      if (outcome === "auth") {
        fetcher.mockResolvedValueOnce(new Response("{}", { status: 401 }));
      } else {
        fetcher.mockRejectedValueOnce(new Error("network down"));
      }
      const im = new DingTalkIM(host, {
        fetcher,
        clientFactory: () => new FakeClient(),
      });
      try {
        await im.init();
        if (outcome === "dispose") await im.dispose();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(fetcher).toHaveBeenCalledTimes(outcome === "recover" ? 2 : 1);
        if (outcome === "recover")
          expect(im.getStatus().kind).toBe("connected");
      } finally {
        await im.dispose();
        vi.useRealTimers();
      }
    },
  );
});

function outboundImageFetcher() {
  return vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") {
      return new Response(
        JSON.stringify({ accessToken: "api-token", expireIn: 7200 }),
      );
    }
    if (url.startsWith("https://oapi.dingtalk.com/gettoken")) {
      return new Response(
        JSON.stringify({
          errcode: 0,
          access_token: "oapi-token",
          expires_in: 7200,
        }),
      );
    }
    if (url.startsWith("https://oapi.dingtalk.com/media/upload")) {
      return new Response(JSON.stringify({ errcode: 0, media_id: "@media-1" }));
    }
    if (url === "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend") {
      return new Response(JSON.stringify({}));
    }
    throw new Error(`unexpected URL: ${url}`);
  });
}

function directMessage(overrides: Record<string, unknown> = {}) {
  return {
    conversationId: "direct-chat",
    conversationType: "1",
    msgId: "message-1",
    msgtype: "text",
    robotCode: "app-key",
    senderId: "sender-id",
    senderStaffId: "owner-1",
    senderNick: "Owner",
    text: { content: "hello" },
    ...overrides,
  };
}

describe("DingTalkIM", () => {
  it.each(["prose", "inline", "fence"])("uses existing Feishu splitting for %s", async (kind) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const payload = "x".repeat(7200);
    const content = kind === "fence" ? `\`\`\`js\n${payload}\n\`\`\``
      : kind === "inline" ? `**${payload}**` : payload;
    const text = `# Result\n${content}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks).toEqual(cardSplit.splitMarkdownForCards(text, (chunk) => chunk.length <= 3500));
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").match(/x/g)).toHaveLength(payload.length);
    } finally { await im.dispose(); }
  });

  it.each([
    "![alt](https://example.com/image.png)",
    "![[secret](https://target)](https://example.com/image.png)",
    "![alt][ref]\n[ref]: https://example.com/image.png",
    "[docs](https://outer/\\ ![alt](https://tracker.example/x))",
    "![[secret][ref]](https://image.example/x)\n\n[ref]: https://target",
    "![alt](https://example.com/`secret) later`",
    '<img src="https://example.com/image.png">',
    "```\n![example](https://example.com/image.png)\n```",
  ])("keeps residual image syntax on the literal text path: %s", async (content) => {
    for (const fails of [false, true]) {
      const { host } = makeHost();
      if (fails) host.media = {
        cacheImage: vi.fn(async () => { throw new Error("unexpected cache write"); }),
        getCachedImage: vi.fn(async () => null),
        resolveMediaUrl: vi.fn(() => null),
        fetchRemoteImage: vi.fn(async () => { throw new Error("unavailable"); }),
      };
      const fetcher = outboundImageFetcher();
      const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
      const text = `# Result\n${content}`;
      try {
        await im.init();
        await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
        const sent = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"));
        expect(sent).toHaveLength(1);
        expect(JSON.parse(String(sent[0][1]?.body))).toMatchObject({
          msgKey: "sampleText", msgParam: JSON.stringify({ content: text }),
        });
        expect(fetcher.mock.calls.some(([url]) => String(url).includes("/media/upload"))).toBe(false);
      } finally { await im.dispose(); }
    }
  });

  it("falls back before sending when shared splitting exceeds the request budget", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n\n|${"h".repeat(3488)}|\n|---|\n|${"x".repeat(240)}|`;
    const maxChunks = Math.max(2, Math.ceil(text.length / 3500) * 2);
    const original = cardSplit.splitMarkdownForCards;
    let largestIndex = 0;
    let split: { mockRestore(): void } | undefined;
    try {
      expect(cardSplit.splitMarkdownForCards(text, (chunk) => chunk.length <= 3500).length)
        .toBeGreaterThan(maxChunks);
      split = vi.spyOn(cardSplit, "splitMarkdownForCards").mockImplementation((source, fits) =>
        original(source, (chunk, index) => {
          largestIndex = Math.max(largestIndex, index);
          return fits(chunk, index);
        }));
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleText")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).content as string);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replace(/\n/g, "")).toBe(text.replace(/\n/g, ""));
      expect(largestIndex).toBeLessThanOrEqual(maxChunks);
    } finally { await im.dispose(); split?.mockRestore(); }
  });

  it.each([
    { text: "ordinary final", terminal: "done" },
    { text: "# Failed", terminal: "error" },
    { text: "# Stopped", terminal: "aborted" },
  ] as const)("keeps $terminal final on the text path when appropriate", async (output) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", ...output });
      const body = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      expect(JSON.parse(String(body?.[1]?.body))).toMatchObject({
        msgKey: "sampleText", msgParam: JSON.stringify({ content: output.text }),
      });
    } finally { await im.dispose(); }
  });

  it.each(["webhook", "direct", "group"] as const)(
    "sends formatted final replies through the %s route",
    async (route) => {
      const { host, secrets } = makeHost();
      secrets.set("dingtalk-bot-owner-user-id", "owner-1");
      const client = new FakeClient();
      const webhook = "https://oapi.dingtalk.com/robot/sendBySession";
      const direct = "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend";
      const group = "https://api.dingtalk.com/v1.0/robot/groupMessages/send";
      const fetcher = validCredentialFetcher();
      const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
      const received = new Promise<IMMessageEvent>((resolve) => im.onMessage(resolve));

      try {
        await im.init();
        client.emit(directMessage({
          ...(route === "group" ? {
            conversationType: "2",
            conversationId: "group/a",
            isInAtList: true,
          } : {}),
          ...(route === "direct" ? {} : {
            sessionWebhook: webhook,
            sessionWebhookExpiredTime: 4_102_444_800_000,
          }),
        }));
        const { senderId: userId } = await received;
        fetcher.mockClear().mockImplementation(async (input) => {
          if (input === webhook && route === "group") {
            return Response.json({ errcode: 1 });
          }
          return Response.json({});
        });

        const text = "## Summary\n\n- **First**\n- Second";
        await im.commitFinal({ userId, text, terminal: "done" });
        const markdown = { title: "Summary", text };
        const sent = fetcher.mock.calls.map(([url, init]) => [
          url, JSON.parse(String(init?.body)),
        ]);
        const webhookRequest = [webhook, { msgtype: "markdown", markdown }];
        const proactive = {
          robotCode: "app-key",
          msgKey: "sampleMarkdown",
          msgParam: JSON.stringify(markdown),
        };
        const expected = {
          webhook: [webhookRequest],
          direct: [[direct, { ...proactive, userIds: ["owner-1"] }]],
          group: [webhookRequest, [group, { ...proactive, openConversationId: "group/a" }]],
        };
        expect(sent).toEqual(expected[route]);
        if (route !== "webhook") {
          expect(new Headers(fetcher.mock.calls.at(-1)?.[1]?.headers).get(
            "x-acs-dingtalk-access-token",
          )).toBe("test-token");
        }
      } finally {
        await im.dispose();
      }
    },
  );

  it.each(['', ' \n '])('does not send an empty final %j', async (text) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, {
      clientFactory: () => new FakeClient(),
      fetcher,
    });
    await im.init();
    fetcher.mockClear();
    await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
    expect(fetcher).not.toHaveBeenCalled();
    await im.dispose();
  });
  it("clears the text waiter after a Desktop decision so the next message is ordinary input", async () => {
    const { host } = makeHost();
    const client = new FakeClient();
    const fetcher = validCredentialFetcher();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher,
    });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();
    client.emit(directMessage());
    await vi.waitFor(() => expect(received).toHaveLength(1));
    let decide!: (value: string) => void;
    const shared = {
      result: new Promise<string>((resolve) => {
        decide = resolve;
      }),
      decide: vi.fn(() => true),
    };
    const prompt = "**Confirm**";
    const reply = im.requestTextReply("owner-1", prompt, (text) => text, 1000, shared);
    decide("accepted on Desktop");
    await expect(reply).resolves.toBe("accepted on Desktop");
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
      msgKey: "sampleText",
      msgParam: JSON.stringify({ content: prompt }),
    });
    client.emit(directMessage({ msgId: "next", text: { content: "拒绝" } }), "next-callback");
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1].text).toBe("拒绝");
    expect(shared.decide).not.toHaveBeenCalled();
  });

  it("uploads remote Markdown images and sends native image messages", async () => {
    const { host } = makeHost();
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mimeType: "image/png",
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => ({
        absPath: "/media/image.png",
        url: "cindy-media://image.png",
      })),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const fetcher = outboundImageFetcher();
    const client = new FakeClient();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher,
    });
    await im.init();

    await im.commitFinal({
      userId: "owner-1",
      text: ["给你一张图：", "![测试图片](https://cdn.example/image.png)"].join(
        "\n",
      ),
      terminal: "done",
    });

    expect(fetchRemoteImage).toHaveBeenCalledWith(
      "https://cdn.example/image.png",
      20 * 1024 * 1024,
    );
    const outboundBodies = fetcher.mock.calls
      .filter(
        ([url]) =>
          String(url) ===
          "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
      )
      .map(([, init]) => JSON.parse(String(init?.body)));
    expect(outboundBodies).toEqual([
      {
        robotCode: "app-key",
        userIds: ["owner-1"],
        msgKey: "sampleText",
        msgParam: JSON.stringify({ content: "给你一张图：\n测试图片" }),
      },
      {
        robotCode: "app-key",
        userIds: ["owner-1"],
        msgKey: "sampleImageMsg",
        msgParam: JSON.stringify({ photoURL: "@media-1" }),
      },
    ]);
  });

  it("uploads managed local output images carried by commitFinal", async () => {
    const { host } = makeHost();
    const client = new FakeClient();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher,
    });
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "dingtalk-outbound-"),
    );
    const imagePath = path.join(tempDir, "generated.png");
    fs.writeFileSync(
      imagePath,
      Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    try {
      await im.init();
      await im.commitFinal({
        userId: "owner-1",
        text: "生成完成",
        terminal: "done",
        mediaAbsPaths: [imagePath],
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    const outboundMessageTypes = fetcher.mock.calls
      .filter(
        ([url]) =>
          String(url) ===
          "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
      )
      .map(([, init]) => {
        const body = JSON.parse(String(init?.body)) as { msgKey: string };
        return body.msgKey;
      });
    expect(outboundMessageTypes).toEqual(["sampleText", "sampleImageMsg"]);
  });

  it("claims the first direct sender, acknowledges immediately, and drops other direct users", async () => {
    const { host, secrets } = makeHost();
    const client = new FakeClient();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher: validCredentialFetcher(),
    });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(directMessage());
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(client.acknowledgements).toEqual([
      { messageId: "callback-1", result: { success: true } },
    ]);
    expect(secrets.get("dingtalk-bot-owner-user-id")).toBe("owner-1");
    expect(received[0]).toMatchObject({
      channelName: "dingtalk",
      senderId: "owner-1",
      text: "hello",
    });

    client.emit(
      directMessage({
        msgId: "message-2",
        senderStaffId: "other-user",
        text: { content: "ignored" },
      }),
      "callback-2",
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toHaveLength(1);
  });

  it("routes mentioned group messages to one lane with speaker metadata", async () => {
    const { host } = makeHost();
    const client = new FakeClient();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher: validCredentialFetcher(),
    });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();
    client.emit(directMessage());
    await vi.waitFor(() => expect(received).toHaveLength(1));

    client.emit(
      directMessage({
        conversationId: "group/a",
        conversationType: "2",
        msgId: "group-message-1",
        senderStaffId: "guest-1",
        senderNick: "Guest",
        isInAtList: true,
        text: { content: "group question" },
      }),
      "callback-2",
    );
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]).toMatchObject({
      senderId: "g/group%2Fa",
      chatId: "group/a",
      text: "group question",
      speaker: { id: "guest-1", name: "Guest", isOwner: false },
    });
  });

  it("keeps a bare group @-mention as a summon instead of an empty message", async () => {
    const { host } = makeHost();
    const client = new FakeClient();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher: validCredentialFetcher(),
    });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();
    client.emit(directMessage());
    await vi.waitFor(() => expect(received).toHaveLength(1));

    client.emit(
      directMessage({
        conversationId: "group/a",
        conversationType: "2",
        msgId: "group-bare-mention",
        senderStaffId: "guest-1",
        senderNick: "Guest",
        isInAtList: true,
        text: { content: " " },
      }),
      "callback-2",
    );
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]).toMatchObject({
      senderId: "g/group%2Fa",
      text: "",
      invoked: true,
      speaker: { id: "guest-1", isOwner: false },
    });

    client.emit(
      directMessage({ msgId: "dm-empty", text: { content: " " } }),
      "callback-3",
    );
    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received[2].text).toBe("");
  });

  it("downloads inbound images through the host SSRF guard", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mimeType: "application/octet-stream",
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => ({
        absPath: "/media/image.png",
        url: "cindy-media://image.png",
      })),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/image",
          }),
        ),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "picture-1",
        msgtype: "picture",
        content: { downloadCode: "download-1" },
      }),
    );

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(fetchRemoteImage).toHaveBeenCalledWith(
      "https://temporary-media.example-cdn.net/signed/image",
      20 * 1024 * 1024,
      { signal: expect.any(AbortSignal) },
    );
    expect(received[0]?.attachments).toEqual([
      expect.objectContaining({
        kind: "image",
        absPath: "/media/image.png",
        mimeType: "image/png",
      }),
    ]);
  });

  // Codex P1（#14801 复审）：缓存命中也要按 staging 复用 —— 命中即 pin 会在
  // 消息落库前把 blob 固定成用户附件；这条投递随后被丢弃（换代／去重／账号门）
  // 时仓里留下没有 session owner 的孤儿 blob，回收器永远清不掉。
  // 最小失败输入：去掉 getCachedImage 的 staging: true，本用例会看到 options 里没有它。
  it("keeps a cached inbound image staged until message persistence", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const getCachedImage = vi.fn(async () => ({
      absPath: "/media/cached.png",
      url: "cindy-media://cached.png",
      mimeType: "image/png",
    }));
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: Uint8Array.from([0x89, 0x50, 0x4e, 0x47]),
      mimeType: "image/png",
    }));
    host.media = {
      getCachedImage,
      cacheImage: vi.fn(async () => ({
        absPath: "/media/unreachable.png",
        url: "cindy-media://unreachable.png",
      })),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const client = new FakeClient();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher: validCredentialFetcher(),
    });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "picture-cache-hit",
        msgtype: "picture",
        content: { downloadCode: "download-cached" },
      }),
    );

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(getCachedImage).toHaveBeenCalledWith("dingtalk", "download-cached", {
      staging: true,
      shouldReuse: expect.any(Function),
    });
    // 命中就不该再下载，也不该再写一次仓。
    expect(fetchRemoteImage).not.toHaveBeenCalled();
    expect(host.media?.cacheImage).not.toHaveBeenCalled();
    expect(received[0]?.attachments).toEqual([
      expect.objectContaining({ kind: "image", absPath: "/media/cached.png" }),
    ]);
  });

  // #14765: 私聊里的文件消息(回调已带 downloadCode)要真正交给 agent, 而不是像
  // 以前那样被标成不支持丢掉。最小失败输入: 把 file 解析回 unsupported 即可复现。
  it("hands a direct-chat file to the host file staging", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const fileBytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04]);
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: fileBytes,
      mimeType: "application/octet-stream",
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => ({
        absPath: "/media/image.png",
        url: "cindy-media://image.png",
      })),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const stage = vi.fn(async () => ({
      absPath: "/staging/quote.xlsx",
      discard: async () => {},
    }));
    host.files = { stage };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/file",
          }),
        ),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "file-1",
        msgtype: "file",
        content: { downloadCode: "download-file", fileName: "quote.xlsx" },
      }),
    );

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(stage).toHaveBeenCalledWith(
      expect.objectContaining({
        integration: "dingtalk",
        fileName: "quote.xlsx",
        buffer: fileBytes,
      }),
    );
    expect(received[0]?.attachments).toEqual([
      expect.objectContaining({
        kind: "file",
        absPath: "/staging/quote.xlsx",
        originalName: "quote.xlsx",
        mimeType: "application/octet-stream",
      }),
    ]);
    expect(received[0]?.unsupported).toEqual([]);
  });

  it("does not download a direct-chat file when the host cannot store it", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
    );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "file-no-store",
        msgtype: "file",
        content: { downloadCode: "download-file", fileName: "quote.xlsx" },
      }),
    );

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.dingtalk.com/v1.0/oauth2/accessToken",
    ]);
    expect(received[0]?.attachments).toEqual([]);
    expect(received[0]?.unsupported).toEqual([
      { type: "file", label: "quote.xlsx（当前环境不支持保存）" },
    ]);
  });

  it("stores a file-message image through the media cache as staging", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mimeType: "application/octet-stream",
    }));
    const cacheImage = vi.fn(async () => ({
      absPath: "/media/photo.png",
      url: "cindy-media://photo.png",
      mimeType: "image/png",
      discard: async () => {},
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage,
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/image",
          }),
        ),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "file-image-1",
        msgtype: "file",
        content: { downloadCode: "download-image", fileName: "photo.png" },
      }),
    );

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(cacheImage).toHaveBeenCalledWith(
      expect.objectContaining({
        integration: "dingtalk",
        token: "download-image",
        mimeType: "image/png",
        staging: true,
      }),
    );
    expect(received[0]?.attachments).toEqual([
      expect.objectContaining({ kind: "image", originalName: "photo.png" }),
    ]);
  });

  // Unit regression #14801: an extensionless file needs the guarded response MIME
  // to reach media storage; the existing video-msgtype case cannot cover this path.
  it("routes an extensionless file using its guarded response MIME", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const cacheMedia = vi.fn(async () => ({
      absPath: "/media/clip.mp4",
      url: "cindy-media://clip",
      mimeType: "video/mp4",
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => {
        throw new Error("unexpected image");
      }),
      cacheMedia,
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage: vi.fn(async (_url, _maxBytes, options) => ({
        buffer: Uint8Array.from([0, 0, 0, 24]),
        ...(options?.includeNonImageMime ? { mimeType: "video/mp4" } : {}),
      })),
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/file",
          }),
        ),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();
    client.emit(
      directMessage({
        msgId: "file-video",
        msgtype: "file",
        content: { downloadCode: "download-video", fileName: "clip" },
      }),
    );
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.attachments).toEqual([
      expect.objectContaining({
        originalName: "clip",
        url: "cindy-media://clip",
        mimeType: "video/mp4",
      }),
    ]);
  });

  it("routes a direct-chat video to the media cache", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: Uint8Array.from([0x00, 0x00, 0x00, 0x18]),
      mimeType: "application/octet-stream",
    }));
    const cacheMedia = vi.fn(async () => ({
      absPath: "/media/clip.mp4",
      url: "cindy-media://clip.mp4",
      mimeType: "video/mp4",
      discard: async () => {},
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => {
        throw new Error("unexpected image cache");
      }),
      cacheMedia,
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/video",
          }),
        ),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "video-1",
        msgtype: "video",
        content: { downloadCode: "download-video", fileName: "clip" },
      }),
    );

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(cacheMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        integration: "dingtalk",
        token: "download-video",
        mimeType: "video/mp4",
      }),
    );
    expect(received[0]?.attachments).toEqual([
      expect.objectContaining({
        kind: "file",
        originalName: "clip",
        mimeType: "video/mp4",
      }),
    ]);
  });

  it("discards a staged file when the connection is replaced during staging", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: Uint8Array.from([0x50, 0x4b, 0x03, 0x04]),
      mimeType: "application/octet-stream",
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => {
        throw new Error("unexpected image cache");
      }),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const discard = vi.fn(async () => {});
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/file",
          }),
        ),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const stage = vi.fn(async () => {
      await im.dispose();
      return { absPath: "/staging/quote.xlsx", discard };
    });
    host.files = { stage };
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "file-stale",
        msgtype: "file",
        content: { downloadCode: "download-file", fileName: "quote.xlsx" },
      }),
    );

    await vi.waitFor(() => {
      expect(discard).toHaveBeenCalledOnce();
      expect(received).toHaveLength(0);
    });
  });

  // Unit regression #14801: a download still running when the connection is
  // replaced must stop, otherwise a disconnected client keeps reading bytes
  // whose result is discarded anyway.
  it("aborts an in-flight file download when the connection is replaced", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    let observedSignal: AbortSignal | undefined;
    const fetchRemoteImage = vi.fn(
      async (
        _url: string,
        _maxBytes: number,
        options?: { signal?: AbortSignal },
      ) =>
        await new Promise<{ buffer: Uint8Array; mimeType: string }>(
          (_resolve, reject) => {
            observedSignal = options?.signal;
            options?.signal?.addEventListener(
              "abort",
              () => reject(new Error("download aborted")),
              { once: true },
            );
          },
        ),
    );
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => {
        throw new Error("unexpected image cache");
      }),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/file",
          }),
        ),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    host.files = {
      stage: vi.fn(async () => ({
        absPath: "/staging/quote.xlsx",
        discard: async () => {},
      })),
    };
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "file-abort",
        msgtype: "file",
        content: { downloadCode: "download-abort", fileName: "quote.xlsx" },
      }),
    );

    await vi.waitFor(() => expect(fetchRemoteImage).toHaveBeenCalled());
    expect(observedSignal?.aborted).toBe(false);

    await im.dispose();

    expect(observedSignal?.aborted).toBe(true);
    expect(received).toHaveLength(0);
  });

  it("does not download picture or file attachments without a media store", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "picture-no-store",
        msgtype: "picture",
        content: { downloadCode: "download-picture" },
      }),
    );
    client.emit(
      directMessage({
        msgId: "file-no-store",
        msgtype: "file",
        content: { downloadCode: "download-file", fileName: "quote.xlsx" },
      }),
    );

    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(received[0]?.unsupported).toEqual([
      { type: "picture", label: "图片（当前环境不支持保存）" },
    ]);
    expect(received[1]?.unsupported).toEqual([
      { type: "file", label: "quote.xlsx（当前环境不支持保存）" },
    ]);
  });

  it("aborts downloads and discards completed staging when the account boundary closes", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    const discard = vi.fn(async () => {});
    const fetchRemoteImage = vi.fn(async () => ({
      buffer: Uint8Array.from([0x50, 0x4b, 0x03, 0x04]),
      mimeType: "application/octet-stream",
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => {
        throw new Error("unexpected image cache");
      }),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://temporary-media.example-cdn.net/signed/file",
          }),
        ),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    let accountCurrent = true;
    host.accountScope = {
      capture: () => "account-1",
      isCurrent: () => accountCurrent,
      run: (_token, operation) => operation(),
    };
    host.files = {
      stage: vi.fn(async () => {
        // The account gate closes while the host write is in flight. The
        // transport must reject the result before the lifecycle reaches dispose.
        accountCurrent = false;
        im.abortInboundDownloads();
        return { absPath: "/staging/quote.xlsx", discard };
      }),
    };
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "file-account-stale",
        msgtype: "file",
        content: { downloadCode: "download-file", fileName: "quote.xlsx" },
      }),
    );

    await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
    expect(received).toHaveLength(0);
    await im.dispose();
  });

  it("accepts an unmentioned owner reply for a pending group interaction", async () => {
    const { host } = makeHost();
    const client = new FakeClient();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher: validCredentialFetcher(),
    });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();
    client.emit(directMessage());
    await vi.waitFor(() => expect(received).toHaveLength(1));

    client.emit(
      directMessage({
        conversationId: "group/a",
        conversationType: "2",
        msgId: "group-message-1",
        senderStaffId: "guest-1",
        senderNick: "Guest",
        isInAtList: true,
        text: { content: "group question" },
      }),
      "callback-2",
    );
    await vi.waitFor(() => expect(received).toHaveLength(2));

    const reply = im.requestTextReply(
      "g/group%2Fa",
      "请选择 1 或 2",
      (text) => (text === "1" ? "accepted" : null),
      1_000,
    );
    let settled = false;
    void reply.finally(() => {
      settled = true;
    });

    client.emit(
      directMessage({
        conversationId: "group/a",
        conversationType: "2",
        msgId: "group-message-2",
        senderStaffId: "guest-1",
        senderNick: "Guest",
        isInAtList: false,
        text: { content: "1" },
      }),
      "callback-3",
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    expect(received).toHaveLength(2);

    client.emit(
      directMessage({
        conversationId: "group/a",
        conversationType: "2",
        msgId: "group-message-3",
        senderStaffId: "owner-1",
        senderNick: "Owner",
        isInAtList: false,
        text: { content: "1" },
      }),
      "callback-4",
    );

    await expect(reply).resolves.toBe("accepted");
    expect(received).toHaveLength(2);

    client.emit(
      directMessage({
        conversationId: "group/a",
        conversationType: "2",
        msgId: "group-message-4",
        senderStaffId: "owner-1",
        senderNick: "Owner",
        isInAtList: false,
        text: { content: "ordinary message" },
      }),
      "callback-5",
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toHaveLength(2);
  });

  it("does not expose the app secret through public state", async () => {
    const { host } = makeHost();
    const client = new FakeClient();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher: validCredentialFetcher(),
    });
    im.registerIpc();
    await im.init();
    const state = im.getPublicState();
    expect(state).toEqual({
      status: { kind: "connected", appId: "app-key" },
      appKey: "app-key",
      hasSecret: true,
      ownerUserId: null,
    });
    expect(state).not.toHaveProperty("appSecret");
  });

  it("accepts an open Stream socket without waiting for a REGISTERED system message", async () => {
    const { host } = makeHost();
    const client = new FakeClient();
    client.connect = vi.fn(async () => {
      client.connected = true;
      client.registered = false;
    });
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher: validCredentialFetcher(),
    });

    await im.init();

    expect(im.getPublicState().status).toEqual({
      kind: "connected",
      appId: "app-key",
    });
  });

  it("classifies rejected credentials before opening the Stream socket", async () => {
    const { host } = makeHost();
    const client = new FakeClient();
    client.connect = vi.fn();
    const fetcher = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ code: "InvalidParameter" }), {
          status: 401,
        }),
    );
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher,
    });

    await im.init();

    expect(client.connect).not.toHaveBeenCalled();
    expect(im.getPublicState().status).toEqual({
      kind: "error",
      reason: "DINGTALK_AUTH_FAILED",
    });
  });

  it("publishes an error status when manual reconnect fails", async () => {
    const { host, handlers, broadcasts } = makeHost();
    const client = new FakeClient();
    const fetcher = validCredentialFetcher();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher,
    });
    im.registerIpc();
    await im.init();
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "InvalidParameter" }), {
        status: 401,
      }),
    );
    const reconnect = handlers.get("dingtalkBot:reconnect");

    expect(reconnect).toBeTypeOf("function");
    await expect(Promise.resolve(reconnect?.())).rejects.toThrow(
      /DINGTALK_AUTH_FAILED/,
    );
    expect(im.getPublicState().status).toEqual({
      kind: "error",
      reason: "DINGTALK_AUTH_FAILED",
    });
    expect(broadcasts.at(-1)).toEqual({
      channel: "dingtalkBot:status-change",
      payload: {
        status: {
          kind: "error",
          reason: "DINGTALK_AUTH_FAILED",
        },
      },
    });
  });

  it("classifies a Stream socket that never opens", async () => {
    const { host } = makeHost();
    const client = new FakeClient();
    client.connect = vi.fn(async () => undefined);
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher: validCredentialFetcher(),
    });

    await im.init();

    expect(im.getPublicState().status).toEqual({
      kind: "error",
      reason: "DINGTALK_STREAM_CONNECTION_FAILED",
    });
  });

  it("does not emit a slow media callback after the connection is disposed", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => ({
        absPath: "/media/image.png",
        url: "cindy-media://image.png",
      })),
      resolveMediaUrl: vi.fn(() => null),
    };
    let releaseDownload!: (response: Response) => void;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://media.dingtalk.com/image.png",
          }),
        ),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            releaseDownload = resolve;
          }),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "picture-1",
        msgtype: "picture",
        content: { downloadCode: "download-1" },
      }),
    );
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    await im.dispose();
    releaseDownload(
      new Response(
        Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(received).toHaveLength(0);
  });

  it("preserves arrival order while an earlier image is downloading", async () => {
    const { host, secrets } = makeHost();
    secrets.set("dingtalk-bot-owner-user-id", "owner-1");
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => ({
        absPath: "/media/image.png",
        url: "cindy-media://image.png",
      })),
      resolveMediaUrl: vi.fn(() => null),
    };
    let releaseDownload!: (response: Response) => void;
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            downloadUrl: "https://media.dingtalk.com/image.png",
          }),
        ),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            releaseDownload = resolve;
          }),
      );
    const client = new FakeClient();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();

    client.emit(
      directMessage({
        msgId: "picture-1",
        msgtype: "picture",
        content: { downloadCode: "download-1" },
      }),
      "callback-picture",
    );
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    client.emit(
      directMessage({
        msgId: "text-2",
        text: { content: "after image" },
      }),
      "callback-text",
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toHaveLength(0);

    releaseDownload(
      new Response(
        Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      ),
    );
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received.map((event) => event.messageId)).toEqual([
      "picture-1",
      "text-2",
    ]);
  });

  it("keeps a prefixed, IPC-less instance on its own credential keys and off the settings channels", async () => {
    const { host, secrets, handlers, broadcasts } = makeHost();
    secrets.clear();
    secrets.set("bot-im-abc-dingtalk-bot-app-key", "app-key-2");
    secrets.set("bot-im-abc-dingtalk-bot-app-secret", "app-secret-2");
    const client = new FakeClient();
    const im = new DingTalkIM(host, {
      clientFactory: () => client,
      fetcher: validCredentialFetcher(),
      secretKeyPrefix: "bot-im-abc-",
      ipc: false,
    });
    im.registerIpc();
    expect(handlers.size).toBe(0);
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();
    expect(im.getStatus()).toMatchObject({
      kind: "connected",
      appId: "app-key-2",
    });
    client.emit({ ...directMessage(), robotCode: "app-key-2" });
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(secrets.get("bot-im-abc-dingtalk-bot-owner-user-id")).toBe("owner-1");
    expect(secrets.has("dingtalk-bot-owner-user-id")).toBe(false);
    expect(im.getOwnerUserId()).toBe("owner-1");
    expect(broadcasts).toEqual([]);
    await im.clearCredentials();
    expect([...secrets.keys()]).toEqual([]);
    expect(im.getStatus()).toEqual({ kind: "idle" });
  });
});

it("reserves on save and reconnect, releasing the previous identity only after the close receipt", async () => {
  const { host, handlers, secrets } = makeHost();
  const closing = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const calls: string[] = [];
  const im = new DingTalkIM(host, {
    fetcher: validCredentialFetcher(),
    clientFactory: () => Object.assign(new FakeClient(), {
      async disconnectAndWait() {
        stopped.resolve();
        await closing.promise;
      },
    }),
    captureOwnership: () => ({
      signal: new AbortController().signal, assertCurrent() {},
      reserveCredential(id) {
        if (id === "taken") throw new Error("occupied");
        calls.push("reserve:" + id);
        return () => calls.push("closed:" + id);
      },
    }),
  });
  im.registerIpc();
  try {
    await im.init(true);
    await expect(im.saveCredentials({ appKey: "taken", appSecret: "test" })).rejects.toThrow("occupied");
    expect(secrets.get("dingtalk-bot-app-key")).toBe("app-key");
    const saving = im.saveCredentials({ appKey: "next", appSecret: "test" });
    await stopped.promise;
    expect(calls).toEqual(["reserve:app-key", "closed:app-key", "reserve:next"]);
    closing.resolve();
    await saving;
    await handlers.get("dingtalkBot:reconnect")!();
    await im.clearCredentials();
    expect(calls.slice(3)).toEqual(["closed:next", "reserve:next", "closed:next", "reserve:null", "closed:null"]);
  } finally {
    closing.resolve();
    await im.dispose(true);
  }
});
