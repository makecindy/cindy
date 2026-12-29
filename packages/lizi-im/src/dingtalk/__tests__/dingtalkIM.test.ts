import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import { TOPIC_CARD, TOPIC_ROBOT, type DWClientDownStream } from "dingtalk-stream";

import type { IMCardActionEvent, IMHost, IMMessageEvent, InteractiveCardSpec } from "../../types.js";
import { socketClosed } from "../../createIM.js";
import { DingTalkIM, type DingTalkStreamClient } from "../index.js";
import * as cardSplit from "../../feishu/cardSplit.js";

class FakeClient implements DingTalkStreamClient {
  connected = false;
  registered = false;
  config = { autoReconnect: true };
  callbacks = new Map<string, (message: DWClientDownStream) => void>();
  acknowledgements: Array<{ messageId: string; result: unknown }> = [];

  registerCallbackListener(
    topic: string,
    callback: (message: DWClientDownStream) => void,
  ): DingTalkStreamClient {
    this.callbacks.set(topic, callback);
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
    this.callbacks.get(TOPIC_ROBOT)?.({
      headers: { messageId: callbackId },
      data: JSON.stringify(payload),
    } as DWClientDownStream);
  }

  emitCard(payload: Record<string, unknown>, callbackId = "card-callback-1"): void {
    this.callbacks.get(TOPIC_CARD)?.({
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
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    const { host } = makeHost();
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'));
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
      expect(im.getStatus().kind).toBe('idle');
    } finally {
      await im.dispose();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('recovers a dropped stream without enabling the SDK retry loop', async () => {
    vi.useFakeTimers();
    const { host } = makeHost();
    const clients: FakeClient[] = [];
    const im = new DingTalkIM(host, {
      fetcher: validCredentialFetcher(),
      clientFactory: () => { const client = new FakeClient(); clients.push(client); return client; },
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
      expect(im.getStatus().kind).toBe('connected');
      clients[1].emit(directMessage());
      clients[0].emit(directMessage({ msgId: 'stale-client' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toHaveBeenCalledOnce();
      clients[1].emit(directMessage({ msgId: 'new-message' }));
      await vi.advanceTimersByTimeAsync(0);
      expect(received).toHaveBeenCalledTimes(2);
      await im.dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(clients).toHaveLength(2);
    } finally { await im.dispose(); vi.useRealTimers(); }
  });

  it('does not open a socket when disposed during credential validation', async () => {
    const { host } = makeHost();
    let resolve!: (response: Response) => void;
    const fetcher = vi.fn<typeof fetch>(() => new Promise((done) => { resolve = done; }));
    const clientFactory = vi.fn(() => new FakeClient());
    const im = new DingTalkIM(host, { fetcher, clientFactory });
    const starting = im.init();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    await im.dispose();
    resolve(new Response(JSON.stringify({ accessToken: 'token', expireIn: 7200 })));
    await starting;
    expect(clientFactory).not.toHaveBeenCalled();
    expect(im.getStatus().kind).toBe('idle');
  });

  it.each(['recover', 'dispose', 'auth'])('handles startup failure: %s', async (outcome) => {
    vi.useFakeTimers();
    const { host } = makeHost();
    const fetcher = validCredentialFetcher();
    if (outcome === 'auth') {
      fetcher.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    } else {
      fetcher.mockRejectedValueOnce(new Error('network down'));
    }
    const im = new DingTalkIM(host, { fetcher, clientFactory: () => new FakeClient() });
    try {
      await im.init();
      if (outcome === 'dispose') await im.dispose();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetcher).toHaveBeenCalledTimes(outcome === 'recover' ? 2 : 1);
      if (outcome === 'recover') expect(im.getStatus().kind).toBe('connected');
    } finally {
      await im.dispose();
      vi.useRealTimers();
    }
  });
});

class SocketClient extends FakeClient {
  readonly socket = Object.assign(new EventEmitter(), { readyState: 1 });
  closeRequests = 0;

  async disconnectAndWait(): Promise<void> {
    this.closeRequests += 1;
    this.disconnect();
    await socketClosed(this.socket);
  }

  closeSocket(): void {
    this.socket.readyState = 3;
    this.socket.emit("close");
  }
}

function closeTimeoutHarness() {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  const made = makeHost();
  const account = { current: 1 };
  made.host.accountScope = {
    capture: () => account.current,
    isCurrent: (token) => token === account.current,
    run: (_token, operation) => operation(),
  };
  const lease = new AbortController();
  const confirmClosed = vi.fn();
  const clients: SocketClient[] = [];
  const openedKeys: string[] = [];
  const socketsStillOpen: number[] = [];
  const im = new DingTalkIM(made.host, {
    fetcher: validCredentialFetcher(),
    clientFactory: ({ appKey }) => {
      socketsStillOpen.push(clients.filter((client) => client.socket.readyState !== 3).length);
      openedKeys.push(appKey);
      const client = new SocketClient();
      clients.push(client);
      return client;
    },
    captureOwnership: () => ({
      signal: lease.signal,
      assertCurrent: () => lease.signal.throwIfAborted(),
      reserveCredential: () => () => {
        lease.signal.throwIfAborted();
        confirmClosed();
      },
    }),
  });
  im.registerIpc();
  const received = vi.fn();
  im.onMessage(received);
  return {
    ...made, im, account, lease, confirmClosed, clients, openedKeys, socketsStillOpen, received,
    async dropUntilCloseTimesOut() {
      await im.init(true);
      clients[0].connected = false;
      await vi.advanceTimersByTimeAsync(2_800);
      expect(clients[0].closeRequests).toBe(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(im.getStatus()).toEqual({ kind: "error", reason: "DINGTALK_CONNECTION_ERROR" });
    },
    async cleanup() {
      for (const client of clients) client.closeSocket();
      await im.dispose();
      random.mockRestore();
      vi.useRealTimers();
    },
  };
}

describe("DingTalk reconnect after a close timeout", () => {
  it("backs off and connects once the previous socket really closes", async () => {
    const h = closeTimeoutHarness();
    try {
      await h.dropUntilCloseTimesOut();
      await vi.advanceTimersByTimeAsync(1_599);
      expect(h.clients[0].closeRequests).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.clients[0].closeRequests).toBe(2);
      expect(h.openedKeys).toEqual(["app-key"]);
      expect(h.confirmClosed).toHaveBeenCalledTimes(1);

      h.clients[0].closeSocket();
      await vi.waitFor(() => expect(h.im.getStatus()).toEqual({ kind: "connected", appId: "app-key" }));
      expect(h.openedKeys).toEqual(["app-key", "app-key"]);
      expect(h.socketsStillOpen).toEqual([0, 0]);
      expect(h.confirmClosed).toHaveBeenCalledTimes(2);
    } finally { await h.cleanup(); }
  });

  it("never opens a second connection or acknowledges the old one while its close is unproven", async () => {
    const h = closeTimeoutHarness();
    try {
      await h.dropUntilCloseTimesOut();
      for (const [index, backoff] of [1_600, 3_200, 6_400].entries()) {
        await vi.advanceTimersByTimeAsync(backoff);
        expect(h.clients[0].closeRequests).toBe(index + 2);
        h.clients[0].emit(directMessage({ msgId: `closing-${index}` }));
        await vi.advanceTimersByTimeAsync(15_000);
        expect(h.openedKeys).toEqual(["app-key"]);
      }
      expect(h.confirmClosed).toHaveBeenCalledTimes(1);
      expect(h.clients[0].acknowledgements).toEqual([]);
      expect(h.received).not.toHaveBeenCalled();

      h.clients[0].closeSocket();
      await vi.advanceTimersByTimeAsync(12_800);
      await vi.waitFor(() => expect(h.im.getStatus().kind).toBe("connected"));
      expect(h.socketsStillOpen).toEqual([0, 0]);
      h.clients[0].emit(directMessage({ msgId: "stale" }));
      h.clients[1].emit(directMessage({ msgId: "fresh" }));
      await vi.advanceTimersByTimeAsync(0);
      expect(h.clients[0].acknowledgements).toEqual([]);
      expect(h.clients[1].acknowledgements).toHaveLength(1);
      expect(h.received).toHaveBeenCalledOnce();
      expect(h.received).toHaveBeenCalledWith(expect.objectContaining({ messageId: "fresh" }));
    } finally { await h.cleanup(); }
  });

  it.each([
    ["backoff", "account switch", "error"],
    ["backoff", "lease revocation", "idle"],
    ["backoff", "disposal", "idle"],
    ["closing", "account switch", "error"],
    ["closing", "stored credential change", "error"],
    ["closing", "lease revocation", "idle"],
    ["closing", "disposal", "idle"],
  ] as const)("stops reconnecting during %s after %s", async (phase, change, status) => {
    const h = closeTimeoutHarness();
    try {
      await h.dropUntilCloseTimesOut();
      if (phase === "closing") await vi.advanceTimersByTimeAsync(1_600);
      const closeRequests = phase === "closing" ? 2 : 1;
      expect(h.clients[0].closeRequests).toBe(closeRequests);

      if (change === "account switch") h.account.current += 1;
      if (change === "stored credential change") h.secrets.set("dingtalk-bot-app-secret", "rotated");
      if (change === "lease revocation") h.lease.abort(new Error("revoked"));
      if (change === "disposal") await h.im.dispose();
      if (phase === "closing") await vi.advanceTimersByTimeAsync(15_000);
      h.clients[0].closeSocket();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(h.clients[0].closeRequests).toBe(closeRequests);
      expect(h.openedKeys).toEqual(["app-key"]);
      expect(h.confirmClosed).toHaveBeenCalledTimes(1);
      expect(h.im.getStatus().kind).toBe(status);
    } finally { await h.cleanup(); }
  });

  it.each([
    ["backoff", "manual reconnect", "app-key"],
    ["backoff", "credential save", "next-key"],
    ["closing", "manual reconnect", "app-key"],
    ["closing", "credential save", "next-key"],
  ] as const)("lets only the replacement connect during %s after %s", async (phase, change, nextKey) => {
    const h = closeTimeoutHarness();
    try {
      await h.dropUntilCloseTimesOut();
      if (phase === "closing") await vi.advanceTimersByTimeAsync(1_600);
      const replacing = change === "manual reconnect"
        ? h.handlers.get("dingtalkBot:reconnect")!()
        : h.im.saveCredentials({ appKey: nextKey, appSecret: "next-secret" });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.openedKeys).toEqual(["app-key"]);
      h.clients[0].closeSocket();
      await replacing;
      await vi.advanceTimersByTimeAsync(60_000);

      expect(h.openedKeys).toEqual(["app-key", nextKey]);
      expect(h.socketsStillOpen).toEqual([0, 0]);
      expect(h.im.getStatus()).toEqual({ kind: "connected", appId: nextKey });
    } finally { await h.cleanup(); }
  });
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
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    await im.init();
    fetcher.mockClear();
    await im.commitFinal({ userId: 'owner-1', text, terminal: 'done' });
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
      result: new Promise<string>((resolve) => { decide = resolve; }),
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
      verifiedOwnerRespondentId: "owner-1",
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
    );
    expect(received[0]?.attachments).toEqual([
      expect.objectContaining({
        kind: "image",
        absPath: "/media/image.png",
        mimeType: "image/png",
      }),
    ]);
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
    expect(im.getStatus()).toMatchObject({ kind: "connected", appId: "app-key-2" });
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

const CARD_URL = "https://api.dingtalk.com/v1.0/card/";
const QUESTION_SPEC: InteractiveCardSpec = {
  title: "Run command?",
  body: "Cindy wants to run `ls`.",
  buttons: [
    { id: "allow", label: "Allow", payload: { decision: "allow" } },
    { id: "deny", label: "Deny" },
  ],
};

type JsonBody = Record<string, unknown>;

interface RecordedCall {
  url: string;
  method: string;
  body: JsonBody;
}

interface SentMessage extends JsonBody {
  msgKey?: unknown;
  msgParam: Record<string, unknown>;
}

function paramMap(body: JsonBody | undefined): Record<string, string> {
  return (body?.cardData as { cardParamMap: Record<string, string> } | undefined)?.cardParamMap ?? {};
}

function richApi(overrides: {
  card?: (path: string, body: JsonBody) => Response | null;
  send?: (body: JsonBody) => Response | null;
  upload?: (type: string | null) => Response | null;
} = {}) {
  const calls: RecordedCall[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as JsonBody : {};
    calls.push({ url, method: init?.method ?? "GET", body });
    if (url === "https://api.dingtalk.com/v1.0/oauth2/accessToken") return json({ accessToken: "api-token", expireIn: 7200 });
    if (url.startsWith("https://oapi.dingtalk.com/gettoken")) return json({ errcode: 0, access_token: "oapi-token", expires_in: 7200 });
    if (url.startsWith("https://oapi.dingtalk.com/media/upload")) {
      return overrides.upload?.(new URL(url).searchParams.get("type")) ?? json({ errcode: 0, media_id: "@media-1" });
    }
    if (url.startsWith(CARD_URL)) {
      return overrides.card?.(url.slice(CARD_URL.length), body)
        ?? json({ success: true, result: { deliverResults: [{ success: true }] } });
    }
    if (url.endsWith("/oToMessages/batchSend") || url.endsWith("/groupMessages/send")) {
      return overrides.send?.(body) ?? json({});
    }
    if (url === "https://api.dingtalk.com/v1.0/robot/messageFiles/download") {
      return json({ downloadUrl: "https://files.example-cdn.net/signed" });
    }
    throw new Error(`unexpected URL: ${url}`);
  });
  return {
    fetcher,
    calls,
    cards: (path: string) => calls.filter((call) => call.url === `${CARD_URL}${path}`).map((call) => call.body),
    uploads: () => calls.filter((call) => call.url.startsWith("https://oapi.dingtalk.com/media/upload"))
      .map((call) => new URL(call.url).searchParams.get("type")),
    sent: () => calls
      .filter((call) => call.url.endsWith("/oToMessages/batchSend") || call.url.endsWith("/groupMessages/send"))
      .map((call): SentMessage => ({ ...call.body, msgParam: JSON.parse(String(call.body.msgParam)) as Record<string, unknown> })),
  };
}

function ownerHost() {
  const made = makeHost();
  made.secrets.set("dingtalk-bot-owner-user-id", "owner-1");
  return made;
}

function submitCard(client: FakeClient, outTrackId: string, userId: string, choice: string, actionId: string) {
  client.emitCard({
    outTrackId,
    userId,
    content: JSON.stringify({
      cardPrivateData: { actionIds: [actionId], params: { form: JSON.stringify({ choice: [choice] }) } },
    }),
  });
}

const settle = async () => {
  for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
};

const withoutBreaks = (text: string) => text.replace(/\n/g, "");

async function finalizeOnCard(text: string): Promise<{ card: string; messages: string[] }> {
  const { host } = ownerHost();
  const api = richApi();
  const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
  try {
    await im.init();
    const handle = await im.startStreamingText("owner-1");
    await handle.finalize(text);
    return {
      card: paramMap(api.cards("instances").at(-1)).msgContent!,
      messages: api.sent().map((sent) => String(sent.msgParam.content ?? sent.msgParam.text)),
    };
  } finally { await im.dispose(); }
}

describe("DingTalkIM rich output", () => {
  it("delivers a question card and turns the owner's submission into a card action", async () => {
    const { host } = ownerHost();
    const client = new FakeClient();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher: api.fetcher });
    const actions: IMCardActionEvent[] = [];
    im.onCardAction((event) => actions.push(event));
    try {
      await im.init();
      const { messageId } = await im.sendInteractiveCard("owner-1", QUESTION_SPEC);
      const [create] = api.cards("instances/createAndDeliver");
      expect(create).toMatchObject({
        cardTemplateId: "c2a6355b-9724-4f7e-9653-d33fcb3311bb.schema",
        outTrackId: messageId,
        callbackType: "STREAM",
        openSpaceId: "dtv1.card//IM_ROBOT.owner-1",
      });
      const params = paramMap(create);
      expect(params).toMatchObject({ question_title: "Run command?", question_desc: QUESTION_SPEC.body, card_status: "pending" });
      expect(JSON.parse(params.form!).fields[0].options).toEqual([
        { value: "0", text: "Allow" },
        { value: "1", text: "Deny" },
      ]);

      submitCard(client, messageId, "stranger", "0", params.question_id!);
      submitCard(client, messageId, "owner-1", "1", "another-question");
      await settle();
      expect(client.acknowledgements.map((ack) => ack.result)).toEqual([{ success: true }, { success: true }]);
      expect(actions).toEqual([]);

      submitCard(client, messageId, "owner-1", "1", params.question_id!);
      await vi.waitFor(() => expect(actions).toHaveLength(1));
      expect(actions[0]).toEqual({
        actorId: "owner-1",
        actorIsOwner: true,
        channelName: "dingtalk",
        senderId: "owner-1",
        chatId: "owner-1",
        messageId,
        buttonId: "deny",
        payload: {},
      });

      await im.updateInteractiveCard(messageId, { body: "Denied", buttons: [] });
      expect(api.cards("instances").at(-1)).toEqual({
        outTrackId: messageId,
        cardData: {
          cardParamMap: { card_status: "submitted", question_title: "Denied", question_desc: "Denied", form_btn_text: "已处理" },
        },
        cardUpdateOptions: { updateCardDataByKey: true },
      });
      submitCard(client, messageId, "owner-1", "0", params.question_id!);
      await settle();
      expect(actions).toHaveLength(1);
      expect(api.sent()).toEqual([]);
    } finally { await im.dispose(); }
  });

  describe("授权卡片完整、原样显示命令", () => {
    const cardSpec = (full: string): InteractiveCardSpec => {
      const text = full.length > 800 ? `${full.slice(0, 800)}…` : full;
      return { ...QUESTION_SPEC, body: `**Params**\n\`\`\`\n${text}\n\`\`\``, verbatim: { text, full } };
    };
    const setup = async (api: ReturnType<typeof richApi>, question?: null) => {
      const im = new DingTalkIM(ownerHost().host, {
        clientFactory: () => new FakeClient(), fetcher: api.fetcher,
        ...(question === null ? { cardTemplates: { question } } : {}),
      });
      await im.init();
      return im;
    };

    it.each([
      ["g/cid-1", { deliverToOwnerDm: true, ownerDmNote: "From group A" }, { userIds: ["owner-1"] }, "IM_ROBOT.owner-1"],
      ["g/cid-1", undefined, { openConversationId: "cid-1" }, "IM_GROUP.cid-1"],
    ])("先把完整命令发给卡片的收件人 %#", async (lane, opts, recipient, space) => {
      const api = richApi();
      const im = await setup(api);
      try {
        const full = `cat <<E\n\`\`\`\n**a** \`b\` ${"x".repeat(1500)}\nE`;
        await im.sendInteractiveCard(lane, cardSpec(full), opts);
        expect(api.sent()).toEqual([expect.objectContaining({
          ...recipient, msgKey: "sampleText", msgParam: { content: expect.stringMatching(/^\[[0-9A-F]{4}\] Run command\?\n\ncat <<E/) },
        })]);
        expect(api.cards("instances/createAndDeliver")).toEqual([
          expect.objectContaining({ openSpaceId: `dtv1.card//${space}` }),
        ]);
        const urls = api.calls.map((call) => call.url);
        expect(urls.findIndex((url) => /batchSend|groupMessages/.test(url)))
          .toBeLessThan(urls.indexOf(`${CARD_URL}instances/createAndDeliver`));
        expect(String(api.sent()[0]!.msgParam.content).endsWith(full)).toBe(true);
      } finally { await im.dispose(); }
    });

    it.each([[1500, undefined], [5000, undefined], [1500, null]])("两个超长授权交错发送时, 每张卡片都和自己的完整命令写同一个编号 %#", async (length, question) => {
      const api = richApi();
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      let posts = 0;
      const fetcher: typeof fetch = async (input, init) => {
        const response = await api.fetcher(input, init);
        if (String(input).endsWith("/oToMessages/batchSend") && (posts += 1) === 1) await held;
        return response;
      };
      const im = await setup({ ...api, fetcher: fetcher as typeof api.fetcher }, question as null | undefined);
      try {
        const send = (name: string) => im.sendInteractiveCard("g/cid-1", {
          ...cardSpec("x".repeat(length) + name), title: name,
        }, { deliverToOwnerDm: true });
        const first = send("A");
        await vi.waitFor(() => expect(posts).toBe(1));
        const second = await send("B");
        release();
        const { messageId } = await first;
        const files = api.fetcher.mock.calls.map(([, init]) => init?.body)
          .filter((body) => body instanceof FormData).map((body) => (body as FormData).get("media") as File);
        const complete = new Map(await Promise.all(files.map(async (file) => [file.name, await file.text()] as const)));
        const texts = api.sent().map((body) => String(body.msgParam.content ?? body.msgParam.text ?? ""));
        const titles = question === null
          ? texts.flatMap((text) => /^\*\*(\[.+)\*\*/.exec(text)?.[1] ?? [])
          : api.cards("instances/createAndDeliver").map((body) => String(paramMap(body).question_title));
        expect(titles.map((title) => title.slice(-1))).toEqual(["B", "A"]);
        for (const title of titles) {
          const reference = /^\[([0-9A-F]{4})\] /.exec(title)![1];
          const full = complete.get(`cindy-approval-${reference}.txt`) ?? texts.find((text) => text.startsWith(`${title}\n\nx`));
          expect(full?.endsWith(`x${title.slice(-1)}`)).toBe(true);
        }
        if (question === undefined) {
          await im.updateInteractiveCard(messageId, { title: "A", body: "Allowed", buttons: [] });
          expect(paramMap(api.cards("instances").at(-1)).question_title).toBe(titles[1]);
        }
        expect(second.messageId).not.toBe(messageId);
      } finally { await im.dispose(); }
    });

    it("一条消息放不下时发文件", async () => {
      const api = richApi();
      const im = await setup(api);
      try {
        const full = "长".repeat(5000);
        await im.sendInteractiveCard("g/cid-1", cardSpec(full), { deliverToOwnerDm: true });
        const form = api.fetcher.mock.calls.map(([, init]) => init?.body).find((body) => body instanceof FormData) as FormData;
        expect(await (form.get("media") as File).text()).toBe(full);
        expect(api.sent()).toEqual([expect.objectContaining({
          userIds: ["owner-1"], msgKey: "sampleFile", msgParam: expect.objectContaining({ mediaId: "@media-1", fileType: "txt" }),
        })]);
        expect(api.cards("instances/createAndDeliver")).toHaveLength(1);
      } finally { await im.dispose(); }
    });

    it.each([
      [1500, undefined], [5000, undefined], [1500, null],
    ])("完整命令没发出去时既不发卡片也不发文字选项 %#", async (length, question) => {
      const api = richApi({ send: () => new Response("{}", { status: 500 }) });
      const im = await setup(api, question as null | undefined);
      try {
        await expect(im.sendInteractiveCard("owner-1", cardSpec("x".repeat(length)))).rejects.toThrow();
        expect(api.cards("instances/createAndDeliver")).toEqual([]);
        expect(api.sent().every((body) => !JSON.stringify(body).includes("Allow"))).toBe(true);
      } finally { await im.dispose(); }
    });

    it("完整命令发出后所属用户换了, 就不再发卡片", async () => {
      const api = richApi({ send: () => {
        im.presetOwnerUserId("owner-2");
        return null;
      } });
      const im = await setup(api);
      try {
        await expect(im.sendInteractiveCard("g/cid-1", cardSpec("x".repeat(1500)), { deliverToOwnerDm: true })).rejects.toThrow();
        expect(api.sent()).toHaveLength(1);
        expect(api.cards("instances/createAndDeliver")).toEqual([]);
      } finally { await im.dispose(); }
    });

    it.each([undefined, null])("短命令的卡片发出前所属用户换了, 就不再发给原来的用户 %#", async (question) => {
      const api = richApi();
      const im = await setup(api, question as null | undefined);
      try {
        const sending = im.sendInteractiveCard("g/cid-1", cardSpec("ls"), { deliverToOwnerDm: true });
        im.presetOwnerUserId("owner-2");
        await expect(sending).rejects.toThrow();
        expect(api.cards("instances/createAndDeliver")).toEqual([]);
        expect(api.sent()).toEqual([]);
      } finally { await im.dispose(); }
    });

    it("卡片没发成时所属用户换了, 就不再改发文字选项", async () => {
      const api = richApi({ card: () => {
        im.presetOwnerUserId("owner-2");
        return new Response("{}", { status: 500 });
      } });
      const im = await setup(api);
      try {
        await expect(im.sendInteractiveCard("g/cid-1", cardSpec("ls"), { deliverToOwnerDm: true })).rejects.toThrow();
        expect(api.cards("instances/createAndDeliver")).toHaveLength(1);
        expect(api.sent()).toEqual([]);
      } finally { await im.dispose(); }
    });

    it.each(["rm -rf **/dist/** `date`", "cat <<E\n```\n**a** `b`\n```\nE"])("卡片和处理后的卡片都原样显示命令 %#", async (command) => {
      const api = richApi();
      const im = await setup(api);
      try {
        const spec = cardSpec(command);
        const { messageId } = await im.sendInteractiveCard("owner-1", spec);
        expect(paramMap(api.cards("instances/createAndDeliver")[0]).question_desc).toBe(spec.body);
        await im.updateInteractiveCard(messageId, { ...spec, body: `${spec.body}\n\nAllowed`, buttons: [] });
        expect(paramMap(api.cards("instances").at(-1)).question_desc).toBe(`${spec.body}\n\nAllowed`);
        expect(api.sent()).toEqual([]);
      } finally { await im.dispose(); }
    });
  });

  it("expires a question card when the question closes without an answer", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const { messageId } = await im.sendInteractiveCard("owner-1", QUESTION_SPEC);
      await im.updateInteractiveCard(messageId, QUESTION_SPEC, { questionClosed: true });
      expect(paramMap(api.cards("instances").at(-1))).toMatchObject({
        card_status: "expired",
        form_btn_text: "卡片已过期",
      });
    } finally { await im.dispose(); }
  });

  it("routes group approvals to the owner's direct chat and keeps the group lane in the action", async () => {
    const { host } = ownerHost();
    const client = new FakeClient();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher: api.fetcher });
    const actions: IMCardActionEvent[] = [];
    im.onCardAction((event) => actions.push(event));
    try {
      await im.init();
      expect(im.routesOwnerDmCard("g/cid-1")).toBe(true);
      expect(im.routesOwnerDmCard("owner-1")).toBe(false);
      const approval = await im.sendInteractiveCard("g/cid-1", QUESTION_SPEC, {
        deliverToOwnerDm: true,
        ownerDmNote: "From group A",
        questionRespondentId: "guest-1",
      });
      const question = await im.sendInteractiveCard("g/cid-1", QUESTION_SPEC, { questionRespondentId: "guest-1" });
      const [ownerCard, groupCard] = api.cards("instances/createAndDeliver");
      expect(ownerCard).toMatchObject({ openSpaceId: "dtv1.card//IM_ROBOT.owner-1" });
      expect(paramMap(ownerCard).question_desc).toBe(`From group A\n\n${QUESTION_SPEC.body}`);
      expect(groupCard).toMatchObject({ openSpaceId: "dtv1.card//IM_GROUP.cid-1" });
      const ownerQuestionId = paramMap(ownerCard).question_id!;
      const groupQuestionId = paramMap(groupCard).question_id!;

      submitCard(client, approval.messageId, "guest-1", "0", ownerQuestionId);
      await settle();
      expect(actions).toEqual([]);
      submitCard(client, approval.messageId, "owner-1", "0", ownerQuestionId);
      submitCard(client, question.messageId, "guest-1", "1", groupQuestionId);
      await vi.waitFor(() => expect(actions).toHaveLength(2));
      expect(actions[0]).toMatchObject({
        actorId: "owner-1", actorIsOwner: true, senderId: "g/cid-1", chatId: "cid-1",
        messageId: approval.messageId, buttonId: "allow", payload: { decision: "allow" },
      });
      expect(actions[1]).toMatchObject({
        actorId: "guest-1", actorIsOwner: false, senderId: "g/cid-1", chatId: "cid-1",
        messageId: question.messageId, buttonId: "deny",
      });
    } finally { await im.dispose(); }
  });

  it("falls back to a numbered Markdown prompt answered by text when cards are rejected", async () => {
    const { host } = ownerHost();
    const client = new FakeClient();
    const api = richApi({ card: () => new Response(JSON.stringify({ code: "templateNotFound" }), { status: 400 }) });
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher: api.fetcher });
    const actions: IMCardActionEvent[] = [];
    const received: IMMessageEvent[] = [];
    im.onCardAction((event) => actions.push(event));
    im.onMessage((event) => received.push(event));
    try {
      await im.init();
      const { messageId } = await im.sendInteractiveCard("owner-1", QUESTION_SPEC);
      expect(api.cards("instances/createAndDeliver")).toHaveLength(1);
      expect(api.sent()).toEqual([expect.objectContaining({
        msgKey: "sampleMarkdown",
        userIds: ["owner-1"],
        msgParam: expect.objectContaining({
          text: "**Run command?**\n\nCindy wants to run `ls`.\n\n1. Allow\n2. Deny\n\n回复序号或选项文字来选择。",
        }),
      })]);

      client.emit(directMessage({ msgId: "answer-1", text: { content: "2" } }));
      await vi.waitFor(() => expect(actions).toHaveLength(1));
      expect(actions[0]).toMatchObject({ actorId: "owner-1", messageId, buttonId: "deny", senderId: "owner-1" });
      client.emit(directMessage({ msgId: "answer-2", text: { content: "2" } }), "callback-2");
      await vi.waitFor(() => expect(received).toHaveLength(1));
      expect(received[0]?.text).toBe("2");
      expect(actions).toHaveLength(1);

      await im.updateInteractiveCard(messageId, { ...QUESTION_SPEC, body: `${QUESTION_SPEC.body}\n\nDenied.`, buttons: [] });
      expect(api.sent().at(-1)?.msgParam).toEqual({ content: "Denied." });
      await im.sendInteractiveCard("owner-1", QUESTION_SPEC);
      expect(api.cards("instances/createAndDeliver")).toHaveLength(1);
    } finally { await im.dispose(); }
  });

  it("moves a question to text answers when its card cannot be updated", async () => {
    const { host } = ownerHost();
    const client = new FakeClient();
    const api = richApi({ card: (cardPath) => cardPath === "instances" ? new Response("{}", { status: 500 }) : null });
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher: api.fetcher });
    const actions: IMCardActionEvent[] = [];
    im.onCardAction((event) => actions.push(event));
    try {
      await im.init();
      const { messageId } = await im.sendInteractiveCard("owner-1", QUESTION_SPEC);
      const questionId = paramMap(api.cards("instances/createAndDeliver")[0]).question_id!;
      const next = { ...QUESTION_SPEC, buttons: [...QUESTION_SPEC.buttons, { id: "always", label: "Always allow" }] };
      await im.updateInteractiveCard(messageId, next);
      expect(api.sent().map((body) => body.msgParam.text)).toEqual([
        "**Run command?**\n\nCindy wants to run `ls`.\n\n1. Allow\n2. Deny\n3. Always allow\n\n回复序号或选项文字来选择。",
      ]);
      await im.updateInteractiveCard(messageId, next);
      expect(api.sent()).toHaveLength(1);
      submitCard(client, messageId, "owner-1", "0", questionId);
      await settle();
      expect(actions).toEqual([]);
      client.emit(directMessage({ msgId: "answer-1", text: { content: "always allow" } }));
      await vi.waitFor(() => expect(actions).toHaveLength(1));
      expect(actions[0]).toMatchObject({ messageId, buttonId: "always" });
    } finally { await im.dispose(); }
  });

  it("uses the text prompt without trying a card when the question template is disabled", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, {
      clientFactory: () => new FakeClient(),
      fetcher: api.fetcher,
      cardTemplates: { question: null },
    });
    try {
      await im.init();
      await im.sendInteractiveCard("owner-1", QUESTION_SPEC);
      expect(api.cards("instances/createAndDeliver")).toEqual([]);
      expect(api.sent()).toHaveLength(1);
    } finally { await im.dispose(); }
  });

  it("shows button-less cards as finished AI cards and updates them in place", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const { messageId } = await im.sendInteractiveCard("owner-1", { title: "Plan", body: "step 1\nstep 2", buttons: [] });
      expect(api.cards("instances/createAndDeliver")[0]).toMatchObject({
        cardTemplateId: "02fcf2f4-5e02-4a85-b672-46d1f715543e.schema",
        outTrackId: messageId,
        cardData: { cardParamMap: { flowStatus: "3", msgContent: "**Plan**\n\nstep 1\n\nstep 2" } },
      });
      expect(api.cards("instances/createAndDeliver")[0]).not.toHaveProperty("callbackType");
      await im.patchMarkdownCard(messageId, "done");
      expect(paramMap(api.cards("instances").at(-1))).toMatchObject({ flowStatus: "3", msgContent: "done" });
      expect(api.sent()).toEqual([]);
    } finally { await im.dispose(); }
  });

  it("expires a stale question card clicked by the owner after a restart", async () => {
    const { host } = ownerHost();
    const client = new FakeClient();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher: api.fetcher });
    try {
      await im.init();
      submitCard(client, "cindy_q_old", "stranger", "0", "q_old");
      submitCard(client, "cindy_q_old", "owner-1", "0", "q_old");
      submitCard(client, "foreign-card", "owner-1", "0", "q_old");
      await vi.waitFor(() => expect(api.cards("instances")).toHaveLength(1));
      await settle();
      expect(api.cards("instances")).toEqual([{
        outTrackId: "cindy_q_old",
        cardData: { cardParamMap: { card_status: "expired", form_btn_text: "卡片已过期" } },
        cardUpdateOptions: { updateCardDataByKey: true },
      }]);
    } finally { await im.dispose(); }
  });

  it("streams into an AI card and lets commitFinal claim it", async () => {
    vi.useFakeTimers();
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const handle = await im.startStreamingText("owner-1");
      const [create] = api.cards("instances/createAndDeliver");
      expect(create).toMatchObject({
        cardTemplateId: "02fcf2f4-5e02-4a85-b672-46d1f715543e.schema",
        outTrackId: handle.messageId,
        openSpaceId: "dtv1.card//IM_ROBOT.owner-1",
        cardData: { cardParamMap: { flowStatus: "1", msgContent: "思考中…" } },
      });
      handle.append("Hello");
      handle.append(" world");
      await vi.advanceTimersByTimeAsync(999);
      expect(api.cards("streaming")).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.cards("instances").map(paramMap)).toEqual([
        expect.objectContaining({ flowStatus: "2", msgContent: "Hello world" }),
      ]);
      expect(api.cards("streaming")).toEqual([
        expect.objectContaining({ outTrackId: handle.messageId, key: "msgContent", content: "Hello world", isFull: true, isFinalize: false }),
      ]);

      handle.close();
      await im.commitFinal({ userId: "owner-1", text: "Hello world, done.", terminal: "done", progressMessageId: handle.messageId });
      expect(api.cards("streaming").at(-1)).toMatchObject({ content: "Hello world, done.", isFinalize: true });
      expect(paramMap(api.cards("instances").at(-1))).toMatchObject({ flowStatus: "3", msgContent: "Hello world, done." });
      expect(api.sent()).toEqual([]);
      const before = api.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(api.calls).toHaveLength(before);
    } finally { await im.dispose(); vi.useRealTimers(); }
  });

  it("marks the streaming card as failed when the turn ends in an error", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const handle = await im.startStreamingText("owner-1", "Working");
      await im.commitFinal({ userId: "g/other", text: "wrong lane", terminal: "done", progressMessageId: handle.messageId });
      expect(api.cards("instances")).toEqual([]);
      await im.commitFinal({ userId: "owner-1", text: "Run failed", terminal: "error", progressMessageId: handle.messageId });
      expect(paramMap(api.cards("instances").at(-1))).toMatchObject({ flowStatus: "5", msgContent: "Run failed" });
      expect(api.sent()).toEqual([expect.objectContaining({ msgKey: "sampleText", openConversationId: "other" })]);
    } finally { await im.dispose(); }
  });

  it("finishes an unclaimed stream after the close grace period", async () => {
    vi.useFakeTimers();
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const handle = await im.startStreamingText("owner-1", "Partial");
      handle.close();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(api.cards("streaming")).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.cards("streaming")).toEqual([expect.objectContaining({ content: "Partial", isFinalize: true })]);
      expect(paramMap(api.cards("instances").at(-1))).toMatchObject({ flowStatus: "3", msgContent: "Partial" });
      await im.commitFinal({ userId: "owner-1", text: "Late", terminal: "done", progressMessageId: handle.messageId });
      expect(api.sent()).toEqual([expect.objectContaining({ msgKey: "sampleText", msgParam: { content: "Late" } })]);
    } finally { await im.dispose(); vi.useRealTimers(); }
  });

  it("keeps overlong finals in the card and sends the rest as Markdown", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const handle = await im.startStreamingText("owner-1");
      const text = `# Report\n\n${"a".repeat(3_000)}\n\n**${"b".repeat(3_000)}**`;
      await handle.finalize(text);
      const content = paramMap(api.cards("instances").at(-1)).msgContent!;
      expect(content.length).toBeLessThanOrEqual(4_000);
      expect(content.startsWith("# Report")).toBe(true);
      expect(api.sent().every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const rest = api.sent().map((body) => body.msgParam.text as string).join("");
      expect(`${content}${rest}`.match(/[ab]/g)).toHaveLength(6_000);
    } finally { await im.dispose(); }
  });

  it.each([
    ["a short-line reply under the split limit", `${"好的\n".repeat(1_250)}最后一句：结论在这里，请看完整内容后再决定下一步怎么做。`],
    ["a long reply with many breaks in the first part", Array.from({ length: 2_500 }, (_, index) => String.fromCharCode(0x4e00 + index)).join("\n")],
    ["a reply that overflows before double-unit characters", `${"好\n".repeat(1_700)}${"😀".repeat(10)}结尾`],
    ["a reply one character over the card limit", `${"a\n".repeat(1_666)}aaa`],
  ])("delivers every line of %s", async (_name, text) => {
    const delivered = await finalizeOnCard(text);
    expect(Array.from(delivered.card).length).toBeLessThanOrEqual(5_000);
    expect(delivered.card.endsWith("…")).toBe(false);
    expect(delivered.messages.length).toBeGreaterThan(0);
    expect(withoutBreaks([delivered.card, ...delivered.messages].join(""))).toBe(withoutBreaks(text));
  });

  it.each([
    ["exactly at the card limit", `${"a\n".repeat(1_666)}aa`, 5_000],
    ["short", "第一行\n第二行", 8],
    ["made of double-unit characters that fit by character count", "😀\n".repeat(1_300).trim(), 3_898],
  ])("keeps a reply %s in one card", async (_name, text, length) => {
    const delivered = await finalizeOnCard(text);
    expect(Array.from(delivered.card)).toHaveLength(length);
    expect(withoutBreaks(delivered.card)).toBe(withoutBreaks(text));
    expect(delivered.messages).toEqual([]);
  });

  it("keeps code fences and table headers intact when the card overflows inside them", async () => {
    const prose = "好的\n".repeat(1_000);
    const code = Array.from({ length: 80 }, (_, index) => `const v${index} = ${index};`);
    const rows = Array.from({ length: 80 }, (_, index) => `| row${index} | ${"x".repeat(20)} |`);
    for (const block of [["```ts", ...code, "```"], ["| name | value |", "| --- | --- |", ...rows]]) {
      const delivered = await finalizeOnCard(`${"好的\n".repeat(200)}${prose}${block.join("\n")}\n结束语`);
      const parts = [delivered.card, ...delivered.messages];
      const all = parts.join("\n");
      for (const part of parts) expect((part.match(/^```/gm) ?? []).length % 2).toBe(0);
      for (const part of parts) if (/^\| row/m.test(part)) expect(part).toContain("| --- | --- |");
      expect(all.match(/^(?:const v|\| row)\d+/gm)).toEqual(
        block[0] === "```ts" ? code.map((_, index) => `const v${index}`) : rows.map((_, index) => `| row${index}`),
      );
      expect(all.endsWith("结束语")).toBe(true);
      expect(delivered.card).toContain(block[0] === "```ts" ? "const v0 " : "| row0 |");
    }
  });

  it("splits an oversized button-less AI card into card head plus follow-up messages without truncating code, tables, or CJK", async () => {
    const { host } = ownerHost();
    const prose = "好的\n".repeat(1_150);
    const code = Array.from({ length: 80 }, (_, index) => `const v${index} = ${index};`);
    const rows = Array.from({ length: 80 }, (_, index) => `| row${index} | ${"中".repeat(12)}😀 |`);
    for (const block of [["```ts", ...code, "```"], ["| name | value |", "| --- | --- |", ...rows]]) {
      const api = richApi();
      const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
      try {
        await im.init();
        const body = `${prose}${block.join("\n")}\n完整结尾`;
        await im.sendInteractiveCard("owner-1", { body, buttons: [] });
        const created = api.cards("instances/createAndDeliver");
        expect(created).toHaveLength(1);
        const card = paramMap(created[0]).msgContent!;
        const messages = api.sent().map((sent) => String(sent.msgParam.content ?? sent.msgParam.text));
        expect(Array.from(card).length).toBeLessThanOrEqual(5_000);
        expect(card.endsWith("…")).toBe(false);
        expect(messages.length).toBeGreaterThan(0);
        const parts = [card, ...messages];
        for (const part of parts) expect((part.match(/^```/gm) ?? []).length % 2).toBe(0);
        for (const part of parts) if (/^\| row/m.test(part)) expect(part).toContain("| --- | --- |");
        const joined = parts.join("\n");
        expect(joined.match(/^(?:const v|\| row)\d+/gm)).toEqual(
          block[0] === "```ts" ? code.map((_, index) => `const v${index}`) : rows.map((_, index) => `| row${index}`),
        );
        expect(joined.endsWith("完整结尾")).toBe(true);
      } finally { await im.dispose(); }
    }
  });

  it("delivers every character of an oversized CJK and emoji button-less AI card in order without truncation", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const body = `${"好\n".repeat(1_700)}${"😀".repeat(10)}完整结尾`;
      await im.sendInteractiveCard("owner-1", { body, buttons: [] });
      const created = api.cards("instances/createAndDeliver");
      expect(created).toHaveLength(1);
      const card = paramMap(created[0]).msgContent!;
      const messages = api.sent().map((sent) => String(sent.msgParam.content ?? sent.msgParam.text));
      expect(Array.from(card).length).toBeLessThanOrEqual(5_000);
      expect(card.endsWith("…")).toBe(false);
      expect(messages.length).toBeGreaterThan(0);
      expect(withoutBreaks([card, ...messages].join(""))).toBe(withoutBreaks(body));
    } finally { await im.dispose(); }
  });

  it("sends only the new tail when a button-less AI card overflows on update and avoids resending on repeated updates", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const head = "开头内容";
      const { messageId } = await im.sendInteractiveCard("owner-1", { body: head, buttons: [] });
      const tail1 = `${"好的\n".repeat(1_700)}第一段结尾`;
      await im.patchMarkdownCard(messageId, `${head}\n${tail1}`);
      expect(api.cards("instances")).toEqual([]);
      const afterFirst = api.sent().length;
      expect(withoutBreaks(api.sent().map((sent) => String(sent.msgParam.content ?? sent.msgParam.text)).join("")))
        .toBe(withoutBreaks(tail1));

      await im.patchMarkdownCard(messageId, `${head}\n${tail1}`);
      expect(api.sent()).toHaveLength(afterFirst);

      const tail2 = "第二段补充";
      await im.patchMarkdownCard(messageId, `${head}\n${tail1}\n${tail2}`);
      expect(api.sent().slice(afterFirst).map((sent) => String(sent.msgParam.content ?? sent.msgParam.text)).join(""))
        .toBe(tail2);
    } finally { await im.dispose(); }
  });

  it("review: delivers a title change that alone tips an AI card over the limit", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const body = "a".repeat(4990);
      const { messageId } = await im.sendInteractiveCard("owner-1", { title: "旧", body, buttons: [] });
      expect(api.cards("instances/createAndDeliver")).toHaveLength(1);
      const title = "更新后的任务已经完成";
      await im.updateInteractiveCard(messageId, { title, body, buttons: [] });
      const received = [
        ...api.cards("instances").map((card) => paramMap(card).msgContent),
        ...api.sent().map((sent) => sent.msgParam.content ?? sent.msgParam.text),
      ].join("");
      expect(received).toContain(title);
    } finally { await im.dispose(); }
  });

  it("review: keeps the last delivered body when the first continuation is rejected", async () => {
    const { host } = ownerHost();
    let reject = true;
    const api = richApi({ send: () => reject ? new Response("{}", { status: 400 }) : null });
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const body = "a".repeat(4990);
      const { messageId } = await im.sendInteractiveCard("owner-1", { body, buttons: [] });
      const extra = "这段文字超出卡片容量，必须另行送达";
      await expect(im.patchMarkdownCard(messageId, body + extra)).rejects.toThrow();
      reject = false;
      const before = api.sent().length;
      await im.patchMarkdownCard(messageId, body + extra);
      expect(api.sent().slice(before).map(s => s.msgParam.content ?? s.msgParam.text).join("")).toBe(extra);
    } finally { await im.dispose(); }
  });

  it("splits pure fenced code blocks and pure tables over 9000 chars across multiple follow-up chunks without breaking syntax", async () => {
    const { host } = ownerHost();
    const codeLines = Array.from({ length: 340 }, (_, index) => `const line${index} = "${"x".repeat(16)}";`);
    const tableRows = Array.from({ length: 360 }, (_, index) => `| item${index} | ${"中".repeat(10)}${index} |`);
    const cases = [
      {
        kind: "code" as const,
        body: ["```ts", ...codeLines, "```"].join("\n"),
        expected: codeLines.map((_, index) => `const line${index}`),
        pattern: /^const line\d+/gm,
      },
      {
        kind: "table" as const,
        body: ["| item | value |", "| --- | --- |", ...tableRows].join("\n"),
        expected: tableRows.map((_, index) => `| item${index}`),
        pattern: /^\| item\d+/gm,
      },
    ];
    for (const item of cases) {
      const api = richApi();
      const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
      try {
        await im.init();
        expect(item.body.length).toBeGreaterThan(9_000);
        await im.sendInteractiveCard("owner-1", { body: item.body, buttons: [] });
        const created = api.cards("instances/createAndDeliver");
        expect(created).toHaveLength(1);
        const card = paramMap(created[0]).msgContent!;
        const messages = api.sent().map((sent) => String(sent.msgParam.content ?? sent.msgParam.text));
        expect(Array.from(card).length).toBeLessThanOrEqual(5_000);
        expect(card.endsWith("…")).toBe(false);
        expect(messages.length).toBeGreaterThanOrEqual(2);
        for (const msg of messages) expect(msg.length).toBeLessThanOrEqual(3_500);
        const parts = [card, ...messages];
        if (item.kind === "code") {
          for (const part of parts) {
            expect(part.startsWith("```ts\n")).toBe(true);
            expect((part.match(/^```/gm) ?? []).length).toBe(2);
          }
        } else {
          for (const part of parts) {
            expect(part).toContain("| item | value |");
            expect(part).toContain("| --- | --- |");
          }
        }
        expect(parts.join("\n").match(item.pattern)).toEqual(item.expected);
      } finally { await im.dispose(); }
    }
  });

  it("resumes sendInteractiveCard retry from the first unsent tail chunk without duplicating card head or prior tail chunks", async () => {
    const { host } = ownerHost();
    const lines = Array.from({ length: 260 }, (_, index) => `L${index}:${"文".repeat(36)}`);
    const body = lines.join("\n");
    expect(body.length).toBeGreaterThan(9_000);

    for (const failOnSendCall of [1, 2]) {
      let sendCalls = 0;
      const delivered: string[] = [];
      const api = richApi({
        send: (payload) => {
          sendCalls += 1;
          if (sendCalls === failOnSendCall) return new Response("{}", { status: 500 });
          const parsed = JSON.parse(String(payload.msgParam)) as { content?: string; text?: string };
          delivered.push(String(parsed.content ?? parsed.text));
          return null;
        },
      });
      const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
      try {
        await im.init();
        await expect(im.sendInteractiveCard("owner-1", { body, buttons: [] })).rejects.toThrow();
        expect(api.cards("instances/createAndDeliver")).toHaveLength(1);
        const deliveredBeforeRetry = delivered.length;
        expect(deliveredBeforeRetry).toBe(failOnSendCall - 1);

        const retried = await im.sendInteractiveCard("owner-1", { body, buttons: [] });
        expect(retried.messageId).toMatch(/^cindy_ai_/);
        expect(api.cards("instances/createAndDeliver")).toHaveLength(1);
        expect(delivered.length).toBeGreaterThan(deliveredBeforeRetry);

        const card = paramMap(api.cards("instances/createAndDeliver")[0]!).msgContent!;
        expect([card, ...delivered].join("\n").match(/^L\d+:/gm)).toEqual(
          lines.map((_, index) => `L${index}:`),
        );
      } finally { await im.dispose(); }
    }
  });

  it("resumes updateInteractiveCard multi-chunk continuation from the failed chunk without resending delivered chunks", async () => {
    const { host } = ownerHost();
    const head = "卡片初始段";
    const tailLines = Array.from({ length: 180 }, (_, index) => `U${index}:${"字".repeat(34)}`);
    const full = `${head}\n${tailLines.join("\n")}`;
    let sendCalls = 0;
    const delivered: string[] = [];
    const api = richApi({
      send: (payload) => {
        sendCalls += 1;
        if (sendCalls === 2) return new Response("{}", { status: 500 });
        const parsed = JSON.parse(String(payload.msgParam)) as { content?: string; text?: string };
        delivered.push(String(parsed.content ?? parsed.text));
        return null;
      },
    });
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const { messageId } = await im.sendInteractiveCard("owner-1", { body: head, buttons: [] });
      await expect(im.patchMarkdownCard(messageId, full)).rejects.toThrow();
      expect(delivered).toHaveLength(1);

      await im.patchMarkdownCard(messageId, full);
      expect(delivered.length).toBeGreaterThanOrEqual(2);
      expect(delivered.join("\n").match(/^U\d+:/gm)).toEqual(
        tailLines.map((_, index) => `U${index}:`),
      );

      const countAfterSuccess = delivered.length;
      await im.patchMarkdownCard(messageId, full);
      expect(delivered).toHaveLength(countAfterSuccess);
    } finally { await im.dispose(); }
  });

  it("handles shrinking, full rewrite, and title-only updates on both in-card and overflowed button-less cards", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();

      const { messageId: fittingId } = await im.sendInteractiveCard("owner-1", {
        title: "旧标题",
        body: "第一段\n第二段",
        buttons: [],
      });
      await im.updateInteractiveCard(fittingId, { title: "旧标题", body: "第一段", buttons: [] });
      await im.updateInteractiveCard(fittingId, { title: "", body: "第一段", buttons: [] });
      await im.updateInteractiveCard(fittingId, { title: "", body: "完全改写后的正文", buttons: [] });
      expect(api.sent()).toHaveLength(0);
      const cardUpdates = api.cards("instances").map((card) => paramMap(card).msgContent);
      expect(cardUpdates[0]).toBe("**旧标题**\n\n第一段");
      expect(cardUpdates[1]).toBe("第一段");
      expect(cardUpdates[2]).toBe("完全改写后的正文");

      const longBody = "段".repeat(5_200);
      const { messageId: overflowId } = await im.sendInteractiveCard("owner-1", {
        title: "长标题",
        body: longBody,
        buttons: [],
      });
      const beforeTitleClear = api.sent().length;
      await im.updateInteractiveCard(overflowId, { title: "", body: longBody, buttons: [] });
      expect(api.sent()).toHaveLength(beforeTitleClear);

      await im.updateInteractiveCard(overflowId, { title: "", body: "缩短后的摘要", buttons: [] });
      expect(api.sent().slice(beforeTitleClear).map((s) => String(s.msgParam.content ?? s.msgParam.text)))
        .toEqual(["缩短后的摘要"]);
      const afterShrink = api.sent().length;
      await im.updateInteractiveCard(overflowId, { title: "", body: "缩短后的摘要", buttons: [] });
      expect(api.sent()).toHaveLength(afterShrink);

      await im.updateInteractiveCard(overflowId, { title: "新标题", body: "完全重写的新内容", buttons: [] });
      expect(api.sent().slice(afterShrink).map((s) => String(s.msgParam.content ?? s.msgParam.text)))
        .toEqual(["**新标题**\n\n完全重写的新内容"]);
    } finally { await im.dispose(); }
  });

  it("preserves table headers and code fences when an AI card overflows during incremental updates", async () => {
    const { host } = ownerHost();

    const tableHeadRows = Array.from({ length: 120 }, (_, i) => `| r${i} | ${"甲".repeat(28)} |`);
    const tableExtraRows = Array.from({ length: 120 }, (_, i) => `| r${120 + i} | ${"乙".repeat(28)} |`);
    const tableBefore = ["| name | value |", "| --- | --- |", ...tableHeadRows].join("\n");
    const tableAfter = `${tableBefore}\n${tableExtraRows.join("\n")}`;
    expect(tableBefore.length).toBeLessThan(5_000);
    expect(tableAfter.length).toBeGreaterThan(9_000);

    const apiTable = richApi();
    const imTable = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: apiTable.fetcher });
    try {
      await imTable.init();
      const { messageId } = await imTable.sendInteractiveCard("owner-1", { body: tableBefore, buttons: [] });
      await imTable.patchMarkdownCard(messageId, tableAfter);
      const sent = apiTable.sent().map((s) => String(s.msgParam.content ?? s.msgParam.text));
      expect(sent.length).toBeGreaterThanOrEqual(2);
      for (const msg of sent) {
        expect(msg).toContain("| name | value |");
        expect(msg).toContain("| --- | --- |");
      }
      expect(sent.join("\n").match(/^\| r\d+/gm)).toEqual(
        tableExtraRows.map((_, i) => `| r${120 + i}`),
      );
    } finally { await imTable.dispose(); }

    const codeInitial = ["```ts", ...Array.from({ length: 100 }, (_, i) => `const init${i} = "${"a".repeat(24)}";`)].join("\n");
    const codeMid = Array.from({ length: 40 }, (_, i) => `  const mid${i} = "${"b".repeat(24)}";`).join("\n");
    const codeEnd = Array.from({ length: 20 }, (_, i) => `  const end${i} = "${"c".repeat(24)}";`).join("\n");
    const bodyStep2 = `${codeInitial}\n${codeMid}`;
    const bodyStep3 = `${bodyStep2}\n${codeEnd}\n\`\`\``;
    expect(codeInitial.length).toBeLessThan(5_000);
    expect(bodyStep2.length).toBeGreaterThan(5_000);

    const apiCode = richApi();
    const imCode = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: apiCode.fetcher });
    try {
      await imCode.init();
      const { messageId } = await imCode.sendInteractiveCard("owner-1", { body: codeInitial, buttons: [] });
      await imCode.patchMarkdownCard(messageId, bodyStep2);
      const step2Messages = apiCode.sent().map((s) => String(s.msgParam.content ?? s.msgParam.text));
      expect(step2Messages.length).toBeGreaterThanOrEqual(1);
      for (const msg of step2Messages) {
        expect(msg.startsWith("```ts\n")).toBe(true);
        expect((msg.match(/^```/gm) ?? []).length).toBe(2);
      }
      expect(step2Messages.join("\n")).toContain("  const mid0");
      expect(step2Messages.join("\n")).not.toContain("const init0");

      const afterStep2 = apiCode.sent().length;
      await imCode.patchMarkdownCard(messageId, bodyStep3);
      const step3Messages = apiCode.sent().slice(afterStep2).map((s) => String(s.msgParam.content ?? s.msgParam.text));
      expect(step3Messages.length).toBeGreaterThanOrEqual(1);
      for (const msg of step3Messages) {
        expect(msg.startsWith("```ts\n")).toBe(true);
        expect((msg.match(/^```/gm) ?? []).length).toBe(2);
      }
      expect(step3Messages.join("\n")).toContain("  const end0");
      expect(step3Messages.join("\n")).not.toContain("const mid0");
    } finally { await imCode.dispose(); }
  });

  it("falls back to plain final delivery when the streaming card cannot be created", async () => {
    const { host } = ownerHost();
    const api = richApi({ card: () => new Response("{}", { status: 403 }) });
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const handle = await im.startStreamingText("owner-1");
      expect(handle.messageId).toMatch(/^stream:/);
      handle.append("partial");
      await handle.finalize("**Done**");
      expect(api.sent()).toEqual([expect.objectContaining({ msgKey: "sampleMarkdown", msgParam: expect.objectContaining({ text: "**Done**" }) })]);
      await im.startStreamingText("owner-1");
      expect(api.cards("instances/createAndDeliver")).toHaveLength(1);
    } finally { await im.dispose(); }
  });

  it("sends files, images and videos as native DingTalk messages", async () => {
    const { host } = ownerHost();
    let failVideo = true;
    const api = richApi({
      send: (body) => body.msgKey === "sampleVideo" && failVideo ? new Response("{}", { status: 500 }) : null,
    });
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "dingtalk-send-file-"));
    try {
      await im.init();
      const pdf = path.join(dir, "report.pdf");
      await fs.promises.writeFile(pdf, Buffer.from("%PDF-1.4"));
      const png = path.join(dir, "chart.png");
      await fs.promises.writeFile(png, Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const mp4 = path.join(dir, "clip.mp4");
      const mvhd = Buffer.alloc(32);
      mvhd.write("mvhd", 4, "ascii");
      mvhd.writeUInt32BE(1_000, 20);
      mvhd.writeUInt32BE(3_000, 24);
      await fs.promises.writeFile(mp4, mvhd);

      await expect(im.sendFile("owner-1", pdf, "Q4 report.pdf")).resolves.toMatchObject({ ok: true });
      await expect(im.sendFile("g/cid-1", png)).resolves.toMatchObject({ ok: true });
      await expect(im.sendFile("owner-1", mp4)).resolves.toMatchObject({ ok: true });
      failVideo = false;
      await expect(im.sendFile("owner-1", mp4)).resolves.toMatchObject({ ok: true });
      expect(api.uploads()).toEqual(["file", "image", "video", "file", "video"]);
      expect(api.sent()).toEqual([
        expect.objectContaining({ msgKey: "sampleFile", userIds: ["owner-1"], msgParam: { mediaId: "@media-1", fileName: "Q4 report.pdf", fileType: "pdf" } }),
        expect.objectContaining({ msgKey: "sampleImageMsg", openConversationId: "cid-1", msgParam: { photoURL: "@media-1" } }),
        expect.objectContaining({ msgKey: "sampleVideo" }),
        expect.objectContaining({ msgKey: "sampleFile", msgParam: { mediaId: "@media-1", fileName: "clip.mp4", fileType: "mp4" } }),
        expect.objectContaining({
          msgKey: "sampleVideo",
          msgParam: { duration: "3000", videoMediaId: "@media-1", videoType: "mp4", picMediaId: "" },
        }),
      ]);
      await expect(im.sendFile("owner-1", path.join(dir, "missing.txt"))).resolves.toEqual({ ok: false, reason: "NOT_FOUND" });
    } finally {
      await im.dispose();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("reports upload failures separately from send failures", async () => {
    const { host } = ownerHost();
    let uploadFails = true;
    const api = richApi({
      upload: () => uploadFails ? new Response(JSON.stringify({ errcode: 40004 })) : null,
      send: () => new Response("{}", { status: 500 }),
    });
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "dingtalk-send-fail-"));
    try {
      await im.init();
      const file = path.join(dir, "notes.txt");
      await fs.promises.writeFile(file, "notes");
      await expect(im.sendFile("owner-1", file)).resolves.toEqual({ ok: false, reason: "UPLOAD_FAIL" });
      uploadFails = false;
      await expect(im.sendFile("owner-1", file)).resolves.toEqual({ ok: false, reason: "SEND_FAIL" });
    } finally {
      await im.dispose();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("stages direct-chat files through the host SSRF guard", async () => {
    const { host } = ownerHost();
    const fetchRemoteImage = vi.fn(async () => ({ buffer: Uint8Array.from([1, 2, 3]), mimeType: "application/octet-stream" }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => { throw new Error("unexpected image cache"); }),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const stage = vi.fn(async () => ({ absPath: "/staged/report.pdf", discard: vi.fn(async () => undefined) }));
    host.files = { stage };
    const client = new FakeClient();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => client, fetcher: api.fetcher });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    try {
      await im.init();
      client.emit(directMessage({ msgId: "file-1", msgtype: "file", content: { downloadCode: "file-code", fileName: "report.pdf" } }));
      client.emit(directMessage({ msgId: "video-1", msgtype: "video", content: { downloadCode: "video-code" } }), "callback-2");
      await vi.waitFor(() => expect(received).toHaveLength(2));
      expect(fetchRemoteImage).toHaveBeenCalledWith("https://files.example-cdn.net/signed", 20 * 1024 * 1024);
      expect(stage).toHaveBeenCalledWith({ integration: "dingtalk", buffer: Uint8Array.from([1, 2, 3]), fileName: "report.pdf" });
      expect(received[0]?.attachments).toEqual([
        { kind: "file", absPath: "/staged/report.pdf", originalName: "report.pdf", mimeType: "application/octet-stream" },
      ]);
      expect(received[1]?.attachments).toEqual([
        { kind: "file", absPath: "/staged/report.pdf", originalName: "dingtalk-video.mp4", mimeType: "video/mp4" },
      ]);

      fetchRemoteImage.mockRejectedValueOnce(new Error("blocked"));
      client.emit(directMessage({ msgId: "file-2", msgtype: "file", content: { downloadCode: "file-code", fileName: "x.zip" } }), "callback-3");
      await vi.waitFor(() => expect(received).toHaveLength(3));
      expect(received[2]?.attachments).toEqual([]);
      expect(received[2]?.unsupported).toEqual([{ type: "file", label: "文件（下载失败）：x.zip" }]);
    } finally { await im.dispose(); }
  });
});

describe("DingTalkIM undelivered image notice", () => {
  async function writeImages(count: number): Promise<{ dir: string; paths: string[] }> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "dingtalk-undelivered-"));
    const paths: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const file = path.join(dir, `image-${i}.png`);
      await fs.promises.writeFile(file, Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      paths.push(file);
    }
    return { dir, paths };
  }

  it("reports images beyond the four-image limit once after sending the rest", async () => {
    const { host } = ownerHost();
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    const { dir, paths } = await writeImages(6);
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: "done", terminal: "done", mediaAbsPaths: paths });
      const sent = api.sent();
      expect(sent.filter((m) => m.msgKey === "sampleImageMsg")).toHaveLength(4);
      const notices = sent.filter((m) => m.msgKey === "sampleText" && String(m.msgParam.content).includes("未发送"));
      expect(notices).toHaveLength(1);
      expect(String(notices[0]?.msgParam.content)).toContain("2 张图片未发送");
    } finally {
      await im.dispose();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("counts missing, unreadable, and unsent local images in one notice", async () => {
    const { host } = ownerHost();
    const { dir, paths } = await writeImages(3);
    const missing = path.join(dir, "missing.png");
    let uploads = 0;
    const api = richApi({
      upload: () => (++uploads === 2 ? new Response(JSON.stringify({ errcode: 40004 })) : null),
      send: (body) => (body.msgKey === "sampleImageMsg" && String(body.msgParam).includes("@media-1") && ++sendFailures === 2
        ? new Response("{}", { status: 500 })
        : null),
    });
    let sendFailures = 0;
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      await im.commitFinal({
        userId: "owner-1",
        text: "done",
        terminal: "done",
        mediaAbsPaths: [...paths, missing],
      });
      const notices = api.sent().filter((m) => m.msgKey === "sampleText" && String(m.msgParam.content).includes("未发送"));
      expect(notices).toHaveLength(1);
      expect(String(notices[0]?.msgParam.content)).toContain("3 张图片未发送");
    } finally {
      await im.dispose();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps remote image failures represented only by their markdown URL", async () => {
    const { host } = ownerHost();
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => { throw new Error("unexpected cache write"); }),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage: vi.fn(async () => { throw new Error("unavailable"); }),
    };
    const api = richApi();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      const text = "done\n\n![remote](https://cdn.example/image.png)";
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      expect(api.sent()).toHaveLength(1);
      expect(JSON.stringify(api.sent()[0])).toContain("https://cdn.example/image.png");
    } finally {
      await im.dispose();
    }
  });

  it("logs only the stage and a controlled code when the notice fails", async () => {
    const { host } = ownerHost();
    const warn = vi.fn();
    host.createLogger = () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn() });
    const { dir, paths } = await writeImages(5);
    const api = richApi({
      send: (body) => {
        if (body.msgKey === "sampleText" && String(body.msgParam).includes("未发送")) {
          throw new Error(`[DINGTALK_NETWORK_FAILED] private notice error ${paths[0]}`);
        }
        return null;
      },
    });
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: "done", terminal: "done", mediaAbsPaths: paths });
      expect(warn.mock.calls).toEqual([["dingtalk outbound undelivered image notice failed: DINGTALK_NETWORK_FAILED"]]);
    } finally {
      await im.dispose();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a failed notice from failing or resending the reply", async () => {
    const { host } = ownerHost();
    const { dir, paths } = await writeImages(5);
    const api = richApi({
      send: (body) => (body.msgKey === "sampleText" && String(body.msgParam).includes("未发送")
        ? new Response("{}", { status: 500 })
        : null),
    });
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher: api.fetcher });
    try {
      await im.init();
      await expect(im.commitFinal({
        userId: "owner-1",
        text: "done",
        terminal: "done",
        mediaAbsPaths: paths,
      })).resolves.toBeUndefined();
      const sent = api.sent();
      expect(sent.filter((m) => m.msgKey === "sampleText" && m.msgParam.content === "done")).toHaveLength(1);
      expect(sent.filter((m) => m.msgKey === "sampleImageMsg")).toHaveLength(4);
    } finally {
      await im.dispose();
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  });
});
