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
  // #14972: real final splitting must bound each capacity probe by the
  // current message budget. Observing the unchanged fits callback avoids
  // machine-dependent timing assertions while retaining real final payloads.
  it("bounds shared split probes without dropping a long multiline reply", async () => {
    const original = cardSplit.cutMarkdownPrefix;
    let largestCandidate = 0;
    const split = vi.spyOn(cardSplit, "cutMarkdownPrefix").mockImplementation((text, fits, mode) =>
      original(text, (chunk) => {
        largestCandidate = Math.max(largestCandidate, chunk.length);
        return fits(chunk);
      }, mode));
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = "# Result\n" + Array(600).fill("ordinary line").join("\n");
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks.join("")).toBe(text);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(largestCandidate).toBeGreaterThan(0);
      expect(largestCandidate).toBeLessThanOrEqual(3500);
    } finally { await im.dispose(); split.mockRestore(); }
  });

  // #14972: escaping an unuploaded image must not turn its destination and
  // outside suffix into new formatting. Unit tests observe real final JSON;
  // existing paired-in-URL cases did not cover closers outside the image.
  it.each([
    ["`secret", " later`", true],
    ["*secret", " later*", true],
    ["_secret", " later_", true],
    ["ordinary", " later", false],
    ["`secret", " later", false],
    ["*secret", " later", false],
    ["ordinary", " later**", false, "**before "],
  ] as const)("preserves failed-image URL %s with an outside closer", async (part, tail, literal, before: string = "") => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${before}![alt](https://example.com/${part})${tail}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const body = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)))[0];
      expect(body.msgKey).toBe(literal ? "sampleText" : "sampleMarkdown");
      expect(JSON.parse(body.msgParam)[literal ? "content" : "text"]).toBe(literal ? text : text.replace("![alt]", "!\\[alt]"));
    } finally { await im.dispose(); }
  });

  it.each(["*secret*", "_secret_", "`secret`", "ordinary"])("preserves the literal failed-image URL containing %s", async (part) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n![alt](https://example.com/${part})`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const body = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)))[0];
      const literal = part !== "ordinary";
      expect(body.msgKey).toBe(literal ? "sampleText" : "sampleMarkdown");
      expect(JSON.parse(body.msgParam)[literal ? "content" : "text"]).toBe(literal ? text : text.replace("![alt]", "!\\[alt]"));
    } finally { await im.dispose(); }
  });

  // #14742: UTF-16 adjacency must classify the actual Unicode symbol, not a
  // lone surrogate. Real final routing is observable without a renderer mock.
  it.each(["😀_note_", "_note_😀", "😀_note_😀", "word_note_word"])("routes Unicode-adjacent emphasis in %s", async (text) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const markdown = !text.startsWith("word");
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const body = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)))[0];
      expect(body.msgKey).toBe(markdown ? "sampleMarkdown" : "sampleText");
      expect(JSON.parse(body.msgParam)[markdown ? "text" : "content"]).toBe(text);
    } finally { await im.dispose(); }
  });

  // #14742: real unit final routing and chunk boundaries must retain an
  // accepted empty list item without requiring a heading or duplicating it.
  it.each(["-", "1."])("routes a standalone empty %s list through Markdown", async (marker) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `${marker}\n${" ".repeat(marker.length + 1)}item`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const body = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)))[0];
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text);
    } finally { await im.dispose(); }
  });

  it.each(["-\n- second", "-\n  -\n    item"])("retains independent versus nested empty items in %s", async (text) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies).toHaveLength(1);
      expect(bodies[0].msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(bodies[0].msgParam).text).toBe(text);
    } finally { await im.dispose(); }
  });

  it.each(["-", "1.", "> -"])("keeps an empty %s marker with its first continuation", async (marker) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const padding = marker.startsWith(">") ? ">   " : " ".repeat(marker.length + 1);
    const text = `# H\n${"a".repeat(3488)}\n\n${marker}\n${padding}${"b".repeat(4000)}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks.some((chunk) => /(?:^|\n)(?:>\s*)?(?:-|1\.)\s*$/.test(chunk))).toBe(false);
      expect(chunks.join("").match(/b/g)).toHaveLength(4000);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
    } finally { await im.dispose(); }
  });

  it.each([
    ["[docs\n# literal](../guide.md)", true],
    ["[docs\n- literal](../guide.md)", true],
    ["[docs\n  literal](../guide.md)", false],
    ["[*docs*\n  literal](../guide.md)", true],
    ['[docs](../guide.md "tip\n# hidden\n-\n")', false],
    ['[docs](../guide.md "tip\n# hidden\n-\n")\ntrailing text', false],
  ] as const)("respects block interruptions versus real soft-line labels in %s", async (text, markdown) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const body = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)))[0];
      expect(body.msgKey).toBe(markdown ? "sampleMarkdown" : "sampleText");
      expect(JSON.parse(body.msgParam)[markdown ? "text" : "content"]).toBe(text);
    } finally { await im.dispose(); }
  });

  // #14742: real unit final requests must retain complete fallback/link atoms
  // and empty list containers. Existing cases only used HTTP links and inline items.
  it.each(["mailto:reader@example.com", "../guide.md", "app:item"])(
    "keeps the complete generic %s link across a final split", async (destination) => {
      const { host } = makeHost();
      const fetcher = outboundImageFetcher();
      const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
      const link = `[docs](${destination})`;
      const prefix = `# Result\n${"a".repeat(3480)}`;
      try {
        await im.init();
        await im.commitFinal({ userId: "owner-1", text: prefix + link, terminal: "done" });
        const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
          .map(([, init]) => JSON.parse(String(init?.body)));
        expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
        expect(bodies.map((body) => JSON.parse(body.msgParam).text)).toEqual([prefix, link]);
      } finally { await im.dispose(); }
    },
  );

  it.each([false, true])("keeps an escaped image atom when guarded fetch fails=%s", async (fails) => {
    const { host } = makeHost();
    if (fails) host.media = {
      cacheImage: vi.fn(async () => { throw new Error("unexpected cache write"); }),
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage: vi.fn().mockRejectedValue(new Error("unavailable")),
    };
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const prefix = `# Result\n${"a".repeat(3460)}`;
    const image = "![alt](https://example.com/image.png)";
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: prefix + image, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      expect(bodies.map((body) => JSON.parse(body.msgParam).text)).toEqual([prefix, image.replace("![", "!\\[")]);
      expect(fetcher.mock.calls.some(([url]) => String(url).includes("/media/upload"))).toBe(false);
    } finally { await im.dispose(); }
  });

  it.each(["- ", "1. ", "> - ", "-"])("retains an empty %s list item across final chunks", async (marker) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const continuation = marker.endsWith(" ") ? marker : marker + " ";
    const padding = marker.startsWith(">") ? ">   " : " ".repeat(continuation.length);
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `# Result\n${marker}\n${padding}${"a".repeat(4000)}`, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks).toHaveLength(2);
      expect(chunks[1].startsWith(continuation + "a")).toBe(true);
      expect(chunks.join("").match(/a/g)).toHaveLength(4000);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
    } finally { await im.dispose(); }
  });

  it.each([
    ["- \n      ![alt](url)", "- \n      ![alt](url)"],
    ["paragraph\n- \n  ![alt](url)", "paragraph\n- \n  !\\[alt](url)"],
  ])("keeps the code/paragraph boundary after %s", async (content, expected) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `# Result\n${content}`, terminal: "done" });
      const body = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)))[0];
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(`# Result\n${expected}`);
    } finally { await im.dispose(); }
  });

  it("remaps atoms after multiple image escapes without splitting their URLs", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const image = "![alt](https://example.com/image.png)";
    const link = "[docs](../guide.md)";
    const text = `# Result\n${image}${"a".repeat(3420)}${image}${link}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toHaveLength(2);
      expect(chunks[1]).toBe(image.replace("![", "!\\[") + link);
      expect(chunks.join("")).toBe(text.replace(/!\[/g, "!\\["));
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
    } finally { await im.dispose(); }
  });

  it.each([">", "-"])("falls back rather than exposing a chain of %s markers", async (marker) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${"a".repeat(3480)} ${Array(5).fill(marker).join(" ")} # literal`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleText")).toBe(true);
      expect(bodies.map((body) => JSON.parse(body.msgParam).content).join("")).toBe(text);
    } finally { await im.dispose(); }
  });

  // #14742: real final requests must stay proportional to source length;
  // pathological balancing uses the existing whole-reply text fallback.
  it.each([[1749, 1000, true], [1700, 5000, true], [100, 5000, false]] as const)(
    "bounds balancing fanout for %s delimiters and %s body characters", async (width, size, fallback) => {
      const { host } = makeHost();
      const fetcher = outboundImageFetcher();
      const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
      const text = "*".repeat(width) + "x".repeat(size) + "*".repeat(width);
      try {
        await im.init();
        await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
        const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
          .map(([, init]) => JSON.parse(String(init?.body)));
        expect(bodies.length).toBeLessThanOrEqual(Math.max(2, Math.ceil(text.length / 3500) * 2));
        expect(bodies.every((body) => body.msgKey === (fallback ? "sampleText" : "sampleMarkdown"))).toBe(true);
        const chunks = bodies.map((body) => JSON.parse(body.msgParam)[fallback ? "content" : "text"] as string);
        expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
        if (fallback) expect(chunks.join("")).toBe(text);
        expect(chunks.join("").replace(/\*/g, "")).toBe("x".repeat(size));
      } finally { await im.dispose(); }
    },
  );

  it.each(["#", "-", ">", "```", "* * *", "2.", "    plain", "[ref]: https://target\n[secret][ref]", '[ref]: <../target> "tip"\n[secret][ref]'])(
    "keeps the mid-line %s marker literal after a hard split", async (marker) => {
      const { host } = makeHost();
      const fetcher = outboundImageFetcher();
      const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
      const text = `# Result\n${"a".repeat(3490)} ${marker} literal`;
      try {
        await im.init();
        await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
        const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
          .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
        expect(chunks).toHaveLength(2);
        expect(chunks[1].startsWith("a " + marker + " literal")).toBe(true);
        expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
        expect(chunks.join("")).toBe(text);
      } finally { await im.dispose(); }
    },
  );

  it.each([
    ['[docs](../guide.md "*note*")', false], ["[docs](mailto:reader@example.com '_note_')", false],
    ['[docs](../*part*)', false], ['[*docs*](../guide.md "*note*")', true],
    ['*[docs](../guide.md "*note*")*', true], ['[docs](../guide.md "\\*note\\*")', false],
    ['[docs](../guide.md "tip\n# hidden")', false], ['[docs](../guide.md "tip\n* hidden")', false],
  ] as const)("only detects visible formatting in %s", async (text, markdown) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe(markdown ? "sampleMarkdown" : "sampleText");
      expect(JSON.parse(body.msgParam)[markdown ? "text" : "content"]).toBe(text);
    } finally { await im.dispose(); }
  });

  it("keeps non-HTTP links on the existing text transport", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const texts = ['[docs](mailto:reader@example.com "tip `")', '[docs](../guide.md "tip `")', '[docs](#part "tip `")'];
    try {
      await im.init();
      for (const text of texts) await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.map((body) => body.msgKey)).toEqual(texts.map(() => "sampleText"));
      expect(bodies.map((body) => JSON.parse(body.msgParam).content)).toEqual(texts);
    } finally {
      await im.dispose();
    }
  });

  it("preserves autolink routing and keeps its formatted chunks whole", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const prefix = `# Result\n${"a".repeat(3480)}`;
    const link = "<https://example.com/a-long-path>";
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: link, terminal: "done" });
      await im.commitFinal({ userId: "owner-1", text: prefix + link, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.map((body) => body.msgKey)).toEqual(["sampleText", "sampleMarkdown", "sampleMarkdown"]);
      expect(JSON.parse(bodies[0].msgParam).content).toBe(link);
      expect(bodies.slice(1).map((body) => JSON.parse(body.msgParam).text)).toEqual([prefix, link]);
    } finally { await im.dispose(); }
  });

  it.each([
    ["<https://example.com/![preview]>", "<https://example.com/![preview]>"],
    ["[docs](https://example.com/![preview])", "[docs](https://example.com/![preview])"],
    ['[docs](../guide.md "![preview]")', '[docs](../guide.md "![preview]")'],
    ["![alt](https://example.com/![preview])", "!\\[alt](https://example.com/!\\[preview])"],
    ["![alt](https://example.com/![preview](https://example.com/image.png))", "!\\[alt](https://example.com/!\\[preview](https://example.com/image.png))"],
    ["lead <![CDATA[`]]> ![alt](https://example.com/image.png) tail`", "lead <![CDATA[`]]> !\\[alt](https://example.com/image.png) tail`"],
    ["`lead\n<![CDATA[raw]]>\n![alt](https://example.com/image.png) tail`", "`lead\n<![CDATA[raw]]>\n!\\[alt](https://example.com/image.png) tail`"],
    ["`lead\n<!-- raw\n![inside](https://example.com/inside.png)\n-->\n![alt](https://example.com/image.png) tail`", "`lead\n<!-- raw\n![inside](https://example.com/inside.png)\n-->\n!\\[alt](https://example.com/image.png) tail`"],
    ["`lead\n<!-- raw\n![inside](https://example.com/inside.png) tail`", "`lead\n<!-- raw\n![inside](https://example.com/inside.png) tail`"],
  ])("preserves image-shaped text owned by %s", async (content, expected) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `# Result\n${content}`, terminal: "done" });
      const body = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)))[0];
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(`# Result\n${expected}`);
    } finally { await im.dispose(); }
  });

  it("retains long literal text with unclosed HTML comments", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${"lead <!-- x".repeat(4000)} ![alt](url)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks.join("")).toBe(text.replace("![alt]", "!\\[alt]"));
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
    } finally { await im.dispose(); }
  });

  it.each(["autolink", "HTML"])("falls back before splitting oversized opaque %s syntax", async (kind) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const prefix = kind === "autolink" ? "# Result\n<https://example.com/" : '# Result\nlead <span title="';
    const text = prefix + "q".repeat(3500 - prefix.length) + "![preview](https://example.com/image.png)" +
      (kind === "autolink" ? ">" : '">x</span>');
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleText")).toBe(true);
      expect(bodies.map((body) => JSON.parse(body.msgParam).content).join("")).toBe(text);
    } finally { await im.dispose(); }
  });

  // #14742 review: a spaced thematic break must not create list frames.
  // Real commitFinal chunks expose the bad prefix; quote/outer-list controls
  // retain genuine containers. Unit fixtures, no network or new test tier.
  it.each([
    ["* * *\n", "a"], ["- - -\n", "a"], ["_ _ _\n", "a"],
    ["> * * *\n> ", "> a"], ["> - - -\n> ", "> a"],
    ["- lead\n  * * *\n  ", "- a"], ["- lead\n  ", "- a"],
  ])("keeps the real container after %s when splitting", async (prefix, expected) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `# Result\n${prefix}${"a".repeat(4000)}`, terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toHaveLength(2);
      expect(chunks[1].startsWith(expected)).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").match(/a/g)).toHaveLength(4000 + (prefix.includes("lead") ? 1 : 0));
    } finally {
      await im.dispose();
    }
  });

  it.each([["#", "\\#"], ["-", "\\-"], ["2.", "2\\."], ["~~~", "\\~\\~\\~"], [">", "\\>"]] as const)(
    "keeps the indented paragraph marker %s literal after splitting", async (marker, escaped) => {
      const { host } = makeHost();
      const fetcher = outboundImageFetcher();
      const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
      try {
        await im.init();
        await im.commitFinal({ userId: "owner-1", text: `# Result\n${"a".repeat(2000)}\n    ${marker} ${"b".repeat(4000)}`, terminal: "done" });
        const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
          .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
        expect(chunks[1].trimStart().startsWith(escaped + " ")).toBe(true);
        expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
        expect(chunks.join("").replace(/[^b]/g, "")).toBe("b".repeat(4000));
      } finally {
        await im.dispose();
      }
    },
  );

  it("keeps unmatched backtick runs literal after escaping a paragraph prefix", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const literal = "````text" + "b".repeat(2000) + "\n    ``` tail";
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: "# Result\n" + "a".repeat(2000) + "\n    " + literal, terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks[1].trimStart()).toBe("\\`".repeat(4) + literal.slice(4));
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
    } finally {
      await im.dispose();
    }
  });

  it("preserves many short emphasis spans across independent chunks", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = "# Result\n" + "*x* ".repeat(4000).trimEnd();
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks.length).toBeGreaterThan(4);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replace(/\*/g, "")).toBe(text.replace(/\*/g, ""));
    } finally {
      await im.dispose();
    }
  });

  it("keeps a long inline code span beginning on an indented paragraph continuation", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${"a".repeat(2000)}\n    \`\`\`\n${"b".repeat(4000)}\n    \`\`\``;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleText")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).content as string);
      expect(chunks.some((chunk) => chunk.includes("    ```"))).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replace(/[^b]/g, "")).toBe("b".repeat(4000));
    } finally {
      await im.dispose();
    }
  });

  it("keeps a whole link containing inline code across a chunk boundary", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const link = `[a \`code\` label](https://example.com/${"p".repeat(60)})`;
    const text = "# Result\n" + "x".repeat(3480) + " " + link;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks.some((chunk) => chunk.includes(link))).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("")).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["2.", "", false], ["2)", "", false], ["2.", "> ", false], ["2)", "> ", false],
    ["2.", "", true], ["2)", "", true], ["2.", "> ", true], ["2)", "> ", true],
  ] as const)("keeps the ordered marker %s in its paragraph (quote %j, new list %s)", async (marker, quote, list) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${quote}${"a".repeat(2000)}\n${list ? "\n" : ""}${quote}${marker} ${"b".repeat(4000)}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      const expectedMarker = list ? marker : marker.slice(0, -1) + "\\" + marker.at(-1);
      expect(chunks[1].trimStart().startsWith(quote + expectedMarker + " ")).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replace(/[^b]/g, "")).toBe("b".repeat(4000));
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["-", "-", 5], ["+", "+", 5], ["1.", "2.", 5], ["1)", "2)", 5],
    ["-", "-", 1], ["+", "+", 1], ["1.", "2.", 1], ["1)", "2)", 1],
  ] as const)("keeps excess padding in the next %s/%s item (%s spaces)", async (first, next, padding) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${first} paragraph\n${next}${" ".repeat(padding)}![alt](url)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(padding === 5 ? text : text.replace("![alt]", "!\\[alt]"));
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["=", false, false], ["==", false, false], ["=", false, true], ["==", false, true],
    ["paragraph\n=", true, false], ["paragraph\n--", true, false],
    ["---", true, false], ["~~~\ncode\n~~~", true, false],
  ] as const)("classifies indentation after the Setext candidate %s (code %s, fetch fails %s)", async (prefix, code, fails) => {
    const { host } = makeHost();
    const fetchRemoteImage = vi.fn().mockRejectedValue(new Error("unavailable"));
    if (fails) host.media = {
      cacheImage: vi.fn(async () => { throw new Error("unexpected cache write"); }),
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n\n${prefix}\n    ![alt](https://example.com/x)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      if (fails) expect(fetchRemoteImage).toHaveBeenCalledOnce();
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(code ? text : text.replace("![alt]", "!\\[alt]"));
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["    ", false, ""], ["\t", false, ""], ["    ", true, ""], ["\t", true, ""],
    ["    ", false, "> "], ["\t  ", false, "> "], ["    ", true, "> "], ["\t  ", true, "> "],
  ] as const)(
    "normalizes a paragraph continuation with indentation %j (blank separator %s, quote %j)", async (indent, blank, quote) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      const text = `# Result\n${quote}${"a".repeat(2000)}\n${blank ? "\n" : ""}${quote}${indent}${"b".repeat(3500)}`;
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      if (blank) {
        expect(bodies.every((body) => body.msgKey === "sampleText")).toBe(true);
        const chunks = bodies.map((body) => JSON.parse(body.msgParam).content as string);
        expect(chunks[1].startsWith(quote + indent + "b")).toBe(true);
        expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
        expect(chunks.join("").replace(/[^b]/g, "")).toBe("b".repeat(3500));
        return;
      }
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks[0]).toBe("# Result\n" + quote + "a".repeat(2000));
      expect(chunks.slice(1).every((chunk) => chunk.startsWith(quote + "b") || chunk.startsWith("\n" + quote + "b"))).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replace(/[^b]/g, "")).toBe("b".repeat(3500));
    } finally {
      await im.dispose();
    }
  });

  it.each([false, true])("keeps a long non-interrupting ordered line with emphasis %s", async (emphasis) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const marker = emphasis ? "**" : "";
    const text = `# Result\nparagraph\n2. ${marker}${"x".repeat(4000)}${marker}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks.map((chunk) => chunk.replace(/\*/g, "")).join("")).toBe(text.replace(/\*/g, ""));
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
    } finally {
      await im.dispose();
    }
  });

  it.each(["1. paragraph\n2. ", "1) paragraph\n2) ", "- paragraph\n\n2. ", "- paragraph\n1. ", "- paragraph\n1. paragraph\n2. ", "9. paragraph\n10. ", "paragraph\n> 2. ", "paragraph\n> > 2. ", "> 1. paragraph\nlazy\n> 2. ", "> paragraph\n\n> 2. ", "> ~~~\n> code\n2. "])("keeps a real ordered fence after %s", async (prefix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const continuation = prefix.slice(prefix.lastIndexOf("\n") + 1).replace(/\d+[.)] /, (marker) => " ".repeat(marker.length));
    const text = `# Result\n${prefix}~~~\n${continuation}![alt](url)\n${continuation}~~~`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each(["    code", "\tcode", ">     code", "-     code", "- \t    code"])("starts an ordered fence after indented block %s", async (code) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const quote = code.startsWith(">") ? "> " : "";
    const text = `# Result\n\n${code}\n${quote}2. ~~~\n${quote}   ![alt](url)\n${quote}   ~~~`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each(["\n", "\r\n"])("keeps hard-break escapes with %j line endings", async (newline) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result${newline}${"x".repeat(2000)}\\${newline}${"y".repeat(2000)}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks.join("")).toBe(text);
      expect(chunks.every((chunk) => chunk.length <= 3500 && !chunk.endsWith("\\") && !chunk.endsWith("\\\r"))).toBe(true);
    } finally {
      await im.dispose();
    }
  });

  it.each(["", `# Result\n${"x".repeat(3480)}`])("preserves soft-line links after %s", async (prefix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const link = "[first\nsecond](https://example.com/path)";
    const text = prefix + link;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks.some((chunk) => chunk.includes(link))).toBe(true);
      expect(chunks.join("")).toBe(text);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
    } finally {
      await im.dispose();
    }
  });

  it("preserves many code ranges without changing code image examples", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${"~~~\n![code](url)\n~~~\n`![inline](url)`\n\n".repeat(200)}`.trim();
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks.join("")).toBe(text);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
    } finally {
      await im.dispose();
    }
  });

  it.each(["    ```\n", ">     ```\n> ", "~~~\n- ~~~\ncode\n~~~\n", "~~~\n1. ~~~\ncode\n~~~\n", "~~~\n- - ~~~\ncode\n~~~\n", "> \t", "paragraph\n2. ~~~\n   ", "- paragraph\n  2. ~~~\n     ", "- paragraph\n2. ~~~\n   ", "+ paragraph\n2. ~~~\n   ", "1) paragraph\n2. ~~~\n   ", "1. paragraph\n2) ~~~\n   ", "> paragraph\n2. ~~~\n   ", "> > paragraph\n> 2. ~~~\n>    ", "> paragraph\nlazy\n> 2. ~~~\n>    ", "> > paragraph\n> lazy\n> > 2. ~~~\n> >    ", "> paragraph\n    ", "> > paragraph\n>     "])("escapes an outside image after code block %s", async (prefix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${prefix}![outside](https://example.com/image.png)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text.replace("![outside]", "!\\[outside]"));
    } finally {
      await im.dispose();
    }
  });

  // #14742: a missing quote parent cannot lend its old list indentation to
  // a fence. Otherwise an outside image bypasses the native-upload fallback.
  // Exercise commitFinal with both no image fetcher and an explicitly failed
  // guarded fetch; existing container-fence cases protect real code examples.
  it.each([
    ["> - paragraph\n    ~~~\n", false],
    ["> - paragraph\n    ~~~\n", true],
    ["> - paragraph\n    ```\n", false],
    ["> > - paragraph\n>     ~~~\n", false],
    ["> - - paragraph\n      ~~~\n", false],
    ["- - > - paragraph\n        ~~~\n", false],
  ] as const)("escapes an image after the quoted list loses its parent: %s (fetch fails %s)", async (prefix, fails) => {
    const { host } = makeHost();
    const fetchRemoteImage = vi.fn().mockRejectedValue(new Error("unavailable"));
    if (fails) {
      host.media = {
        cacheImage: vi.fn(async () => { throw new Error("unexpected cache write"); }),
        getCachedImage: vi.fn(async () => null),
        resolveMediaUrl: vi.fn(() => null),
        fetchRemoteImage,
      };
    }
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${prefix}![outside](https://example.com/image.png)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      if (fails) expect(fetchRemoteImage).toHaveBeenCalledOnce();
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text.replace("![outside]", "!\\[outside]"));
    } finally {
      await im.dispose();
    }
  });

  it.each([">-", "> -"])("retains the outer list fence after its %s child quote ends", async (quotedList) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const code = `# Result\n- ${quotedList} paragraph\n     ~~~\n  ![inside](url)`;
    const outside = "![outside](url)";
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `${code}\n${outside}`, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(`${code}\n!\\[outside](url)`);
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["~~~", "- - > - ", "    >   "],
    ["```", "- - > - ", "    >   "],
    ["~~~", "- - > 100. > - ", "    >      >   "],
  ])("preserves a physical recursive quote/list %s fence in %s", async (marker, opener, continuation) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const code = `# Result\n${opener}${marker}\n${continuation}![inside](url)\n${continuation}${marker}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `${code}\n![outside](url)`, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(`${code}\n!\\[outside](url)`);
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["inline opener", "- - > - ~~~"],
    ["continuation opener", "- - > - paragraph\n    >     ~~~"],
  ])("honors recursive list padding for a %s", async (_name, opener) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const code = `# Result\n${opener}\n    >   ![inside](url)\n    >     ~~~`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `${code}\n    >   ![outside](url)`, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(`${code}\n    >   !\\[outside](url)`);
    } finally {
      await im.dispose();
    }
  });

  it("retains a shallower quoted-list fence after the deeper fence exits", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const code = "# Result\n- - > - > - ~~~\n    >   >   ![deep](url)\n    >   ~~~\n    >   ![inside](url)";
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `${code}\n    > ![outside](url)`, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(`${code}\n    > !\\[outside](url)`);
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["shifted quote", "# Result\n> - paragraph\n  >     ~~~\n  >   ![inside](url)\n  >     ~~~", []],
    ["compact quote", "# Result\n>- paragraph\n>      ~~~\n>   ![inside](url)\n>      ~~~", []],
    ["shifted active fence", "# Result\n> - ~~~\n  >   ![inside](url)\n  >     ~~~\n  >   ![outside](url)", ["outside"]],
    ["shifted ordered continuation", "# Result\n> 1. paragraph\n  > 2. ~~~\n  >    ![inside](url)\n  >    ~~~", []],
    ["unmatched root list", "# Result\n- ~~~\n> ![outside](url)", ["outside"]],
    ["unmatched intervening list", "# Result\n> 100. > - ~~~\n> >   ![outside](url)", ["outside"]],
  ] as const)("matches physical list parents with a %s", async (_name, text, escaped) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    let expected: string = text;
    for (const label of escaped) expected = expected.replace(`![${label}]`, `!\\[${label}]`);
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(expected);
    } finally {
      await im.dispose();
    }
  });

  it.each(["HTTPS", "HtTp"])("recognizes case-insensitive %s link schemes", async (scheme) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `[docs](${scheme}://example.com)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each(["", "- item\n\n", "- item\n---\n", "- item\n~~~\ncode\n~~~\n"])("preserves ordinary code after a finished %s list", async (prefix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${prefix}\`lead\n    ## example\n    ![alt](url)\``;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["", "## Next"], ["", "- Next"], ["", "> Next"], ["", "1. Next"],
    ["- - ", "    ## Next"],
    ["- - > ", "    > ## Next"],
  ])("ends inline code in %s before the %s block when image upload fails", async (prefix, block) => {
    const { host } = makeHost();
    const fetchRemoteImage = vi.fn().mockRejectedValue(new Error("unavailable"));
    host.media = {
      cacheImage: vi.fn(async () => { throw new Error("unexpected cache write"); }),
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: vi.fn(() => null),
      fetchRemoteImage,
    };
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${prefix}\`lead ![alt](https://example.com/image.png)\n${block}\n${" ".repeat(prefix.length)}trailing\``;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      expect(fetchRemoteImage).toHaveBeenCalledOnce();
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text.replace("![alt]", "!\\[alt]"));
    } finally {
      await im.dispose();
    }
  });

  // #14742: real final payloads must not let URL backticks hide an unsent
  // image from escaping. Existing code examples do not exercise destinations.
  // Unit fixtures cover unavailable/failed guarded fetch, plus real code priority.
  it.each([
    ["link URL", "[docs](https://example.com/`) ![alt](https://example.com/image.png) tail`", true],
    ["angled link URL", "[docs](<https://example.com/`>) ![alt](https://example.com/image.png) tail`", true],
    ["image URL", "![first](https://example.com/`) ![alt](https://example.com/image.png) tail`", true, true],
    ["empty image label", "![](https://example.com/`) ![alt](https://example.com/image.png) tail`", true, true],
    ["empty link label", "[](https://example.com/`) ![alt](https://example.com/image.png) tail`", true],
    ["two-tick URL", "[docs](https://example.com/``) ![alt](https://example.com/image.png) tail``", true],
    ["long label", `[${"a".repeat(513)}](https://example.com/\`) ![alt](https://example.com/image.png) tail\``, true],
    ["long URL", `[docs](https://example.com/${"a".repeat(2050)}\`) ![alt](https://example.com/image.png) tail\``, true],
    ["code label then URL", "[a `code` label](https://example.com/`) ![alt](https://example.com/image.png) tail`", true],
    ["image in link label", "[![first](https://example.com/first.png)](https://example.com/`) ![alt](https://example.com/image.png) tail`", true, true],
    ["link in image label", "![a [docs](https://example.com/docs)](https://example.com/`) ![alt](https://example.com/image.png) tail`", true, true],
    ["inactive outer link", "[[docs](https://example.com/docs)](https://example.com/`) ![alt](https://example.com/image.png) tail`", false],
    ["double-quoted title", '[docs](https://example.com/ "tip `") ![alt](https://example.com/image.png) tail`', true],
    ["single-quoted title", "[docs](https://example.com/ 'tip `') ![alt](https://example.com/image.png) tail`", true],
    ["parenthesized title", "[docs](https://example.com/ (tip `)) ![alt](https://example.com/image.png) tail`", true],
    ["angled URL with title", '[docs](<https://example.com/> "tip `") ![alt](https://example.com/image.png) tail`', true],
    ["title parentheses", '[docs](https://example.com/ "tip ) (`") ![alt](https://example.com/image.png) tail`', true],
    ["escaped title quote", '[docs](https://example.com/ "tip \\" `") ![alt](https://example.com/image.png) tail`', true],
    ["unclosed title is literal", '[docs](https://example.com/ "tip `) ![alt](https://example.com/image.png) tail`', false],
    ["enclosing code before title", '`[docs](https://example.com/ "tip") ![alt](https://example.com/image.png) tail`', false],
    ["mailto title", '[docs](mailto:reader@example.com "tip `") ![alt](https://example.com/image.png) tail`', true],
    ["relative title", '[docs](../guide.md "tip `") ![alt](https://example.com/image.png) tail`', true],
    ["fragment title", '[docs](#part "tip `") ![alt](https://example.com/image.png) tail`', true],
    ["custom scheme title", '[docs](app:item "tip `") ![alt](https://example.com/image.png) tail`', true],
    ["angled relative title", '[docs](<../guide.md> "tip `") ![alt](https://example.com/image.png) tail`', true],
    ["empty angled title", '[docs](<> "tip `") ![alt](https://example.com/image.png) tail`', true],
    ["invalid relative title is literal", '[docs](../guide.md bad `) ![alt](https://example.com/image.png) tail`', false],
    ["real code before relative link", '`[docs](../guide.md "tip") ![alt](https://example.com/image.png) tail`', false],
    ["real enclosing code", "`[docs](https://example.com/) ![alt](https://example.com/image.png)`", false],
    ["URI autolink", "<https://example.com/`> ![alt](https://example.com/image.png) tail`", true],
    ["email autolink", "<reader`note@example.com> ![alt](https://example.com/image.png) tail`", true],
    ["custom URI autolink", "<app:item`> ![alt](https://example.com/image.png) tail`", true],
    ["invalid spaced autolink", "<https://example.com/ `> ![alt](https://example.com/image.png) tail`", false],
    ["escaped autolink opener", "\\<https://example.com/`> ![alt](https://example.com/image.png) tail`", false],
    ["earlier code owns autolink", "`<https://example.com/> ![alt](https://example.com/image.png) tail`", false],
    ["literal autolink backslash", "<https://example.com/`\\> ![alt](https://example.com/image.png) tail`", true],
    ["oversized URI autolink", `<https://example.com/${"q".repeat(2050)}\`> ![alt](https://example.com/image.png) tail\``, true],
    ["autolink deactivates outer link", "[<https://example.com/>](https://example.com/`) ![alt](https://example.com/image.png) tail`", false],
    ["inline HTML attribute", 'lead <span title="`">x</span> ![alt](https://example.com/image.png) tail`', true],
    ["single-quoted HTML attribute", "lead <span title='`'>x</span> ![alt](https://example.com/image.png) tail`", true],
    ["HTML quoted angle", 'lead <span title=">`">x</span> ![alt](https://example.com/image.png) tail`', true],
    ["HTML comment", "lead <!-- ` --> ![alt](https://example.com/image.png) tail`", true],
    ["HTML processing instruction", "lead <?x `?> ![alt](https://example.com/image.png) tail`", true],
    ["HTML declaration", "lead <!DOCTYPE `> ![alt](https://example.com/image.png) tail`", true],
    ["earlier code owns HTML", '`lead <span title="x"> ![alt](https://example.com/image.png) tail`', false],
    ["invalid HTML is literal", 'lead <span title="` ![alt](https://example.com/image.png) tail`', false],
    ["escaped HTML opener", 'lead \\<span title="`"> ![alt](https://example.com/image.png) tail`', false],
    ["leading space destination", "[docs]( https://example.com/` ) ![alt](https://example.com/image.png) tail`", true],
    ["leading tab destination", "[docs](\thttps://example.com/` ) ![alt](https://example.com/image.png) tail`", true],
    ["leading newline destination", "[docs](\nhttps://example.com/` ) ![alt](https://example.com/image.png) tail`", true],
    ["leading space angle destination", "[docs]( <https://example.com/`> ) ![alt](https://example.com/image.png) tail`", true],
    ["leading blank line is invalid", "[docs](\n\nhttps://example.com/` ) ![alt](https://example.com/image.png) tail`", false],
    ["empty destination with quoted title", '[docs]( "tip `") ![alt](https://example.com/image.png) tail`', true],
    ["empty destination with parenthesized title", '[docs]( (tip `)) ![alt](https://example.com/image.png) tail`', true],
    ["reference destination", '[docs][ref]\n\n[ref]: https://example.com/` "tip"\n![alt](https://example.com/image.png) tail`', true],
    ["reference title", '[ref]: https://example.com/ "tip `"\n![alt](https://example.com/image.png) tail`', true],
    ["reference label", '[ref`]: https://example.com/\n![alt](https://example.com/image.png) tail`', true],
    ["reference next-line destination", '[ref]:\n  <https://example.com/`>\n![alt](https://example.com/image.png) tail`', true],
    ["reference next-line title", '[ref]: https://example.com/\n  "tip `"\n![alt](https://example.com/image.png) tail`', true],
    ["reference CRLF", '[ref]: https://example.com/` "tip"\r\n![alt](https://example.com/image.png) tail`', true],
    ["quoted next-line title", '> [ref]: https://example.com/\n> "tip `"\n> ![alt](https://example.com/image.png) tail`', true],
    ["quoted reference", '> [ref]: https://example.com/`\n> ![alt](https://example.com/image.png) tail`', true],
    ["reference exits quote", '> [ref]: https://example.com/\n![alt](https://example.com/image.png)', true],
    ["reference exits quote after text", '> [ref]: https://example.com/\nordinary\n![alt](https://example.com/image.png)', true],
    ["reference exits list", '- [ref]: https://example.com/\n![alt](https://example.com/image.png)', true],
    ["new reference outside quote", '> [ref]: https://example.com/\n[other]: https://example.com/`\n![alt](https://example.com/image.png) tail`', true],
    ["reference outside quote after blank", '> [ref]: https://example.com/\n\n[other]: https://example.com/`\n![alt](https://example.com/image.png) tail`', true],
    ["reference cannot acquire nested quote title", '> [ref]: https://example.com/\n> > "tip `"\n> ![alt](https://example.com/image.png) tail`', false],
    ["open reference title owns nested-looking quote", '> [ref]: https://example.com/ "tip\n> > literal `"\n> ![alt](https://example.com/image.png) tail`', true],
    ["reference cannot acquire list title", '[ref]: https://example.com/\n- "tip `"\n  ![alt](https://example.com/image.png) tail`', false],
    ["listed reference", '- [ref]: https://example.com/`\n  ![alt](https://example.com/image.png) tail`', true],
    ["reference cannot interrupt paragraph", 'paragraph\n[ref]: https://example.com/`\n![alt](https://example.com/image.png) tail`', false],
    ["fenced reference is code", '```\n[ref]: https://example.com/`\n![alt](https://example.com/image.png) tail`\n```', false],
    ["indented code after a reference", '[ref]: https://example.com/`\n    ![alt](https://example.com/image.png) tail`', false],
    ["title outside quote is code text", '> [ref]: https://example.com/\n"tip `"\n![alt](https://example.com/image.png) tail`', false],
    ["reference title contains heading", '[ref]: https://example.com/ "tip\n# literal\n`"\n![alt](https://example.com/image.png) tail`', true],
    ["reference title contains fence", '[ref]: https://example.com/ "tip\n```\n`"\n![alt](https://example.com/image.png) tail`', true],
    ["raw script body", '<script>\nconst x = `\n</script>\n![alt](https://example.com/image.png) tail`', true],
    ["raw pre body", '<pre>\n`\n</pre>\n![alt](https://example.com/image.png) tail`', true],
    ["raw style body", '<style>\n`\n</style>\n![alt](https://example.com/image.png) tail`', true],
    ["raw textarea body", '<TEXTAREA>\n`\n</TEXTAREA>\n![alt](https://example.com/image.png) tail`', true],
    ["image inside raw body is literal", '<script>\n![alt](https://example.com/image.png)\n</script>', false],
    ["unclosed raw body is literal", '<script>\n`\n![alt](https://example.com/image.png) tail`', false],
    ["quoted raw body exits container", '> <script>\n> `\n![alt](https://example.com/image.png) tail`', true],
    ["listed raw body exits container", '- <script>\n  `\n![alt](https://example.com/image.png) tail`', true],
    ["fenced raw body remains code", '```\n<script>\n`\n</script>\n![alt](https://example.com/image.png) tail`\n```', false],
    ["inline script is not a block", 'lead <script>\n`\n</script>\n![alt](https://example.com/image.png) tail`', false],
    ["HTML comment across a blank block", "lead <!-- `\n\n![alt](https://example.com/image.png)\n--> tail`", true],
    ["HTML comment across a heading", "lead <!-- `\n# cut\n![alt](https://example.com/image.png)\n--> tail`", true],
    ["HTML instruction across a blank block", "lead <?x `\n\n![alt](https://example.com/image.png)\n?> tail`", true],
    ["terminating comment interrupts code", "`lead\n<!-- raw -->\n![alt](https://example.com/image.png) tail`", true],
    ["terminating instruction interrupts code", "`lead\n<?raw ?>\n![alt](https://example.com/image.png) tail`", true],
    ["terminating declaration interrupts code", "`lead\n<!DOCTYPE html>\n![alt](https://example.com/image.png) tail`", true],
    ["quoted comment exits container", "> <!-- raw\n> `\n![alt](https://example.com/image.png) tail`", true],
    // #14972: real commitFinal unit payloads; terminating-HTML cases did not
    // cover blank-line HTML blocks or links newly exposed inside an image URL.
    ["block HTML exits quote", '> <table>\n> `\n![alt](https://example.com/image.png) tail`', true],
    ["block HTML exits list", '- <DIV>\n  `\n![alt](https://example.com/image.png) tail`', true],
    ["block HTML ends at blank", '<table>\n`\n\n![alt](https://example.com/image.png) tail`', true],
    ["closing block HTML stays raw until blank", '</table>\n`\n![alt](https://example.com/image.png) tail`', false],
    ["complete custom tag exits quote", '> <custom data-x="value">\n> `\n![alt](https://example.com/image.png) tail`', true],
    ["complete custom tag ends at blank", '<custom>\n`\n\n![alt](https://example.com/image.png) tail`', true],
    ["custom tag cannot interrupt paragraph", 'paragraph\n<custom>\n`\n![alt](https://example.com/image.png) tail`', false],
    ["source tag cannot interrupt paragraph", 'paragraph\n<source>\n![alt](https://example.com/image.png)', true],
    ["meta tag interrupts paragraph", 'paragraph\n<meta>\n![alt](https://example.com/image.png)', false],
    ["search tag interrupts paragraph", 'paragraph\n<search>\n![alt](https://example.com/image.png)', false],
    ["tag with trailing NBSP stays inline", '<custom>\u00a0\n![alt](https://example.com/image.png)', true],
    ["closing tag with internal NBSP stays complete", '</custom\u00a0>\n![alt](https://example.com/image.png)', false],
    ["colon closing tag stays inline", '</custom:tag>\n![alt](https://example.com/image.png)', true],
    ["tag with NBSP separator stays inline", '<custom\u00a0attr>\n![alt](https://example.com/image.png)', true],
    ["quoted NBSP keeps complete tag", '<custom attr="a\u00a0b">\n![alt](https://example.com/image.png)', false],
    ["block tag with NBSP separator stays inline", '<table\u00a0attr>\n![alt](https://example.com/image.png)', true],
    ["block tag with tab separator stays inline", '<table\tattr>\n![alt](https://example.com/image.png)', true],
    ["block tag with invalid slash stays inline", '<table/invalid>\n![alt](https://example.com/image.png)', true],
    ["inline block tag stays inline", 'lead <table>\n`\n![alt](https://example.com/image.png) tail`', false],
    ["escaped image exposes HTTP link", '![alt](https://example.com/[secret](https://target))', false, true],
    ["escaped image exposes relative link", '![alt](https://example.com/[secret](../target))', false, true],
    // #14972: destination-only ownership missed links inside escaped alt text.
    ["escaped image label exposes HTTP link", '![[secret](https://target)](https://image.example/x)', false, true],
    ["escaped image label exposes relative link", '![first](https://image.example/first) ![[secret](../target)](https://image.example/x)', false, true],
    ["escaped image label exposes autolink", '![<https://target>](https://image.example/x)', false, true],
    ["later image label exposes link", '![first](https://image.example/first) ![[secret](https://target)](https://image.example/x)', false, true],
    ["escaped image label retains emphasis", '![**alt**](https://image.example/x)', true],
    ["nested escaped image retains plain label", '![![alt](https://image.example/inner)](https://image.example/outer)', true],
    ["enclosing link target changes after image escape", '[![alt](https://example.com/image.png)](https://target)', false, true],
    ["HTML soft-line comment", "lead <!-- `\nsoft --> ![alt](https://example.com/image.png) tail`", true],
    ["code closed in apparent URL", "`[docs](https://example.com/`) ![alt](https://example.com/image.png) tail`", true],
    ["code opened in label", "[docs `label](https://example.com/) ![alt](https://example.com/image.png) tail`", false],
  ])("keeps the image boundary with %s", async (_name, content, escapeImage, literalFallback = false) => {
    for (const fails of [false, true]) {
      const { host } = makeHost();
      const fetchRemoteImage = vi.fn().mockRejectedValue(new Error("unavailable"));
      if (fails) host.media = {
        cacheImage: vi.fn(async () => { throw new Error("unexpected cache write"); }),
        getCachedImage: vi.fn(async () => null),
        resolveMediaUrl: vi.fn(() => null),
        fetchRemoteImage,
      };
      const fetcher = outboundImageFetcher();
      const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
      const text = `# Result\n${content}`;
      try {
        await im.init();
        await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
        const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
        const body = JSON.parse(String(request?.[1]?.body));
        expect(body.msgKey).toBe(literalFallback ? "sampleText" : "sampleMarkdown");
        const expected = literalFallback || !escapeImage ? text : text.replace(/!\[/g, "!\\[");
        expect(JSON.parse(body.msgParam)[literalFallback ? "content" : "text"]).toBe(expected);
        if (fails) expect(fetchRemoteImage).toHaveBeenCalled();
        expect(fetcher.mock.calls.some(([url]) => String(url).includes("/media/upload"))).toBe(false);
      } finally {
        await im.dispose();
      }
    }
  });

  it.each([1, 2])("preserves image opener escape parity after %s backslashes", async (slashes) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const prefix = `# Result\n${"\\".repeat(slashes)}`;
    const text = `${prefix}![docs](https://example.com)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(slashes % 2 ? text : `${prefix}!\\[docs](https://example.com)`);
    } finally {
      await im.dispose();
    }
  });

  it.each([["a\\]b", ""], ["a[b]c", ""], ["docs", ' "tip ) (`"']])("recognizes and keeps the complete %s link label", async (label, title) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const link = `[${label}](https://example.com/?query=${"q".repeat(200)}${title})`;
    const prefix = `# Result\n${"x".repeat(3390)}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: link, terminal: "done" });
      await im.commitFinal({ userId: "owner-1", text: prefix + link, terminal: "done" });
      const bodies = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      expect(bodies.map((body) => JSON.parse(body.msgParam).text)).toEqual([link, prefix, link]);
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["> ", "> "], ["- ", "  "], ["- - ", "    "], ["- - > ", "    > "], ["", "2. "],
  ])("preserves inline code across a %s / %s soft continuation", async (prefix, continuation) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${prefix}\`lead\n${continuation}![alt](url)\``;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each(["> ~~~\n> code", "- ~~~\n  code"])("ends code when the %s container ends", async (code) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `${code}\n\n**outside**\n![outside](url)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(`${code}\n\n**outside**\n!\\[outside](url)`);
    } finally {
      await im.dispose();
    }
  });

  it.each(["> ", "- ", "> - ", "- - ", "> - - ", "- - > ", "2. ", "> 2. ", "- 2. "])("preserves image examples in a %s container fence", async (prefix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const continuation = prefix.replace(/- |\d+[.)] /g, (marker) => " ".repeat(marker.length));
    const text = `# Result\n${prefix}~~~\n${continuation}![alt](url)\n${continuation}~~~`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it("does not pair emphasis across a fenced block", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n*${"a".repeat(2000)}\n~~~\ncode\n~~~\n${"b".repeat(2000)}*`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks.join("")).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each(["", `# Result\n${"x".repeat(3390)}`])("keeps angle-bracketed media links atomic after %s", async (prefix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const link = `[video](<https://example.com/watch(foo)?q=${"q".repeat(200)}>)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: prefix + link, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks.some((chunk) => chunk.includes(link))).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("")).toBe(prefix + link);
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["- item\n", "- "], ["- item\n  ", "- "], ["2. item\n   ", "2. "],
    ["- outer\n  + inner\n    ", "- + "], ["> - item\n>   ", "> - "],
    ["- > item\n  > ", "- > "],
  ])("reopens long list continuation after %s", async (prefix, continuation) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: prefix + "x".repeat(8000), terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks.length).toBeGreaterThan(2);
      expect(chunks.slice(1).every((chunk) => chunk.trimStart().startsWith(continuation + "x"))).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replace(/[^x]/g, "")).toBe("x".repeat(8000));
    } finally {
      await im.dispose();
    }
  });

  it.each([["- ", "  ", "- "], ["> - ", ">   ", "> - "], ["- > ", "  > ", "- > "]])("budgets a fresh list continuation after %s", async (opening, continuation, canonical) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `${opening}${"a".repeat(2000)}\n${continuation}${"b".repeat(3500)}`, terminal: "done" });
      const chunks = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks[0]).toBe(opening + "a".repeat(2000));
      expect(chunks.slice(1).every((chunk) => chunk.trimStart().startsWith(canonical + "b"))).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replace(/[^b]/g, "")).toBe("b".repeat(3500));
    } finally {
      await im.dispose();
    }
  });

  it.each(["> intro\n", "> > intro\n", "> > intro\n> ", "> - intro\n"])("reopens a long lazy quote after %s", async (prefix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `${prefix}${"x".repeat(8000)}`;
    const depth = prefix.startsWith("> >") ? 2 : 1;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks.length).toBeGreaterThan(2);
      for (const chunk of chunks.slice(1)) {
        expect(chunk.trimStart().startsWith("> ".repeat(depth))).toBe(true);
      }
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replace(/[^x]/g, "")).toBe("x".repeat(8000));
    } finally {
      await im.dispose();
    }
  });

  it.each([["", "", 1], ["    ", "", 1], ["\t", "", 1], ["    ", "> ", 2]] as const)("budgets a lazy quote prefix after soft-line indentation %j and markers %j", async (indentation, markers, depth) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      const quote = "> ".repeat(depth);
      await im.commitFinal({ userId: "owner-1", text: `${quote}${"a".repeat(2000)}\n${markers}${indentation}${"b".repeat(3500)}`, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks[0]).toBe(`${quote}${"a".repeat(2000)}`);
      expect(chunks.slice(1).every((chunk) => chunk.trimStart().startsWith(quote + "b"))).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replace(/[^b]/g, "")).toBe("b".repeat(3500));
    } finally {
      await im.dispose();
    }
  });

  it.each([["_", "*"], ["*", "_"]])("retains older unmatched %s openers while matching %s spans", async (outer, inner) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `${`${outer}a `.repeat(600)}${`${inner}x${inner} `.repeat(600)}`.trimEnd();
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("").replaceAll(inner, "")).toBe(text.replaceAll(inner, ""));
    } finally {
      await im.dispose();
    }
  });

  it("preserves emphasis across a lazy quoted list continuation", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `> - **${"a".repeat(2000)}\n> ${"b".repeat(2000)}**`, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toEqual([`> - **${"a".repeat(2000)}**`, `\n> - **${"b".repeat(2000)}**`]);
    } finally {
      await im.dispose();
    }
  });

  it.each([false, true])("recognizes a link after an escaped backslash with long prefix %s", async (long) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const prefix = long ? `# Result\n${"x".repeat(3390)}` : "";
    const link = `[docs](https://example.com/?query=${"q".repeat(200)})`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `${prefix}\\\\${link}`, terminal: "done" });
      const bodies = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(chunks.at(-1)?.endsWith(link)).toBe(true);
      expect(chunks.join("")).toBe(`${prefix}\\\\${link}`);
    } finally {
      await im.dispose();
    }
  });

  it("preserves strong emphasis across continuation lines of one quote", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `> **${"a".repeat(2000)}\n> ${"b".repeat(2000)}**`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toEqual([`> **${"a".repeat(2000)}**`, `\n> **${"b".repeat(2000)}**`]);
    } finally {
      await im.dispose();
    }
  });

  it("preserves strong emphasis across an indented quoted list continuation", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `> - **${"a".repeat(2000)}\n>   ${"b".repeat(2000)}**`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toEqual([`> - **${"a".repeat(2000)}**`, `\n> - **${"b".repeat(2000)}**`]);
    } finally {
      await im.dispose();
    }
  });

  it.each(["Foo_(bar)", "Foo_\\(bar\\)"])("keeps the complete %s destination together", async (destination) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const prefix = "x".repeat(3400);
    const link = `[docs](https://example.com/${destination}?query=${"q".repeat(200)})`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: prefix + link, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toEqual([prefix, link]);
    } finally {
      await im.dispose();
    }
  });

  it.each(["# heading ", "> quote ", "- item ", "1. item "])("does not pair emphasis across the %s block boundary", async (prefix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `*${"a".repeat(2000)}\n${prefix}${"b".repeat(2000)}*`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks.join("")).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each([["*", "_"], ["_", "*"]])("keeps the crossed %s and %s markers literal", async (outer, inner) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `${outer}${"a".repeat(2000)} ${inner}${"b".repeat(2000)}${outer} c${inner}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toHaveLength(2);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks[0].endsWith(outer)).toBe(true);
      expect(chunks[1].startsWith(outer)).toBe(true);
      expect(chunks[0].slice(0, -1) + chunks[1].slice(1)).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each([false, true])("does not pair emphasis across paragraphs with a heading %s", async (heading) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `${heading ? "# Result\n" : ""}*${"x".repeat(2000)}\n\n${"y".repeat(2000)}*`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === (heading ? "sampleMarkdown" : "sampleText"))).toBe(true);
      const delivered = bodies.map((body) => {
        const params = JSON.parse(body.msgParam);
        return heading ? params.text : params.content;
      }).join("");
      // The existing plain-text chunker trims boundary newlines.
      expect(heading ? delivered : delivered.replace(/\s/g, "")).toBe(heading ? text : text.replace(/\s/g, ""));
    } finally {
      await im.dispose();
    }
  });

  it.each(["[docs](https://example.com)", "*literal*", "\\tail"])("keeps a Markdown escape atomic before %s", async (suffix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const prefix = `# title\n${"x".repeat(3491)}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: `${prefix}\\${suffix}`, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toEqual([prefix, `\\${suffix}`]);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
    } finally {
      await im.dispose();
    }
  });

  it.each(["`![alt](url)`", "```\n![alt](url)\n```", "~~~\n![alt](url)\n~~~", "`lead\n```literal``` ![alt](url)`", "\t![alt](url)", " \t![alt](url)", "> \t  ![alt](url)", "- item\n\n\t  ![alt](url)"])("preserves image-like text inside code %s", async (code) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${code}\n![outside](url)`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(`# Result\n${code}\n!\\[outside](url)`);
    } finally {
      await im.dispose();
    }
  });

  it.each(["(*note*)", "(_note_)"])("recognizes punctuation-flanking emphasis in %s", async (text) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each([["`", ""], ["`", "\\"], ["```\n", ""], ["~~~\n", ""]])("preserves long code using %s with tail %s without injecting emphasis", async (opener, tail) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const closer = opener.includes("\n") ? `\n${opener.trim()}` : opener;
    const text = `${opener}**${"x".repeat(4000)}**${tail}${closer}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleText")).toBe(true);
      expect(bodies.map((body) => JSON.parse(body.msgParam).content).join("")).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it("keeps intraword nested emphasis inside the outer strong span", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `**${"a".repeat(2000)}*${"b".repeat(2000)}*c**`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toHaveLength(2);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks[0]).toMatch(/^\*\*a+\*b+\*\*\*$/);
      expect(chunks[1]).toMatch(/^\*\*\*b+\*c\*\*$/);
      expect(chunks.join("").replace(/\*/g, "")).toBe(`${"a".repeat(2000)}${"b".repeat(2000)}c`);
    } finally {
      await im.dispose();
    }
  });

  it.each([false, true])("keeps code isolation after a code-containing link with outer strong %s", async (outerStrong) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = outerStrong
      ? `**${"a".repeat(2000)}[\`x\`](https://example.com)\`**\`${"b".repeat(2000)}**`
      : `[\`x\`](https://example.com)\n\`**literal\`\n${"a".repeat(4000)}**`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toHaveLength(2);
      if (outerStrong) {
        expect(chunks[0].endsWith("**")).toBe(true);
        expect(chunks[1]).toMatch(/^\*\*b+\*\*$/);
        expect(chunks[0]).toContain("[`x`](https://example.com)`**`");
      } else {
        expect(chunks.join("")).toBe(text);
      }
    } finally {
      await im.dispose();
    }
  });

  it.each(["# ", "> ", "- ", "1. ", "2. ", "- - ", "> - - ", "- > - "])("preserves the %s block prefix on continuation messages", async (prefix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: prefix + "x".repeat(4000), terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toHaveLength(2);
      expect(chunks.every((chunk) => chunk.length <= 3500 && chunk.startsWith(prefix))).toBe(true);
      expect(chunks.map((chunk) => chunk.slice(prefix.length)).join("")).toBe("x".repeat(4000));
    } finally {
      await im.dispose();
    }
  });

  it.each(["*", "_"])("preserves mixed %s emphasis when closing a nested span", async (marker) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    try {
      await im.init();
      for (const innerLength of [1, 2]) {
        fetcher.mockClear();
        const text = `${marker.repeat(3)}${"x".repeat(4000)}${marker.repeat(innerLength)} tail${marker.repeat(3 - innerLength)}`;
        await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
        const chunks = fetcher.mock.calls
          .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
          .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
        expect(chunks).toHaveLength(2);
        expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
        expect(chunks[0]).toMatch(new RegExp(`^\\${marker}{3}x+\\${marker}{3}$`));
        expect(chunks[1].startsWith(marker.repeat(3))).toBe(true);
        expect(chunks[1].endsWith(`${marker.repeat(innerLength)} tail${marker.repeat(3 - innerLength)}`)).toBe(true);
        expect(chunks.join("").replace(/[*_]/g, "")).toBe(`${"x".repeat(4000)} tail`);
      }
    } finally {
      await im.dispose();
    }
  });

  it.each(["**", "__", "*", "_"])("sends %s emphasis across a soft line break as Markdown", async (marker) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `${marker}first line\nsecond line${marker}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const request = fetcher.mock.calls.find(([url]) => String(url).endsWith("/oToMessages/batchSend"));
      const body = JSON.parse(String(request?.[1]?.body));
      expect(body.msgKey).toBe("sampleMarkdown");
      expect(JSON.parse(body.msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it("keeps a combined opening run together at the chunk boundary", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const prefix = "x".repeat(3498);
    const emphasis = "***bold italic***";
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: prefix + emphasis, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string);
      expect(chunks).toEqual([prefix, emphasis]);
    } finally {
      await im.dispose();
    }
  });

  // #14742: real final-reply payloads must retain literal delimiter runs and
  // code examples, including the unescaped suffix after one escaped marker.
  // Existing escape tests covered single markers, not partial multi-marker runs.
  it.each(["*", "_"])("recognizes the unescaped suffix of a %s run", async (marker) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `\\${marker.repeat(2)}note${marker}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.map((body) => body.msgKey)).toEqual(["sampleMarkdown"]);
      expect(JSON.parse(bodies[0].msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each([
    "\\``![alt](url)`",
    "\\```![alt](url)``",
    "`![alt](url)\\`",
  ])("preserves image-like code with a partially escaped tick run: %s", async (code) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n${code}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.map((body) => body.msgKey)).toEqual(["sampleMarkdown"]);
      expect(JSON.parse(bodies[0].msgParam).text).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it("keeps an unmatched rule-of-three run atomic at the chunk boundary", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const prefix = `# Result\n*${"a".repeat(3489)}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text: prefix + "**b", terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      expect(bodies.map((body) => JSON.parse(body.msgParam).text)).toEqual([prefix, "**b"]);
    } finally {
      await im.dispose();
    }
  });

  it("keeps a partially matched run atomic while balancing its chunk", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# Result\n**z**\n**${"a".repeat(3481)}***,x*`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).text as string);
      expect(bodies.every((body) => body.msgKey === "sampleMarkdown")).toBe(true);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.at(-1)).toMatch(/^\*\*a+\*\*\*,x\*$/);
      expect(chunks.join("").replace(/\*/g, "")).toBe(text.replace(/\*/g, ""));
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["*", ""], ["_", ""], ["*", "x**"], ["_", "x__"],
  ])("falls back to bounded text for an indivisible oversized %s run with suffix %s", async (marker, suffix) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `# title\n${marker.repeat(4000)}${suffix}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      // A 4,000-character delimiter run cannot fit atomically. Preserve the
      // source via the existing whole-reply plain-text fallback, never split
      // it into independent Markdown fragments with different semantics.
      expect(bodies.every((body) => body.msgKey === "sampleText")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).content as string);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("")).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it("uses bounded text messages when delimiter nesting cannot fit a Markdown message", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, { clientFactory: () => new FakeClient(), fetcher });
    const text = `${"*".repeat(4000)}x${"*".repeat(4000)}`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const bodies = fetcher.mock.calls
        .filter(([url]) => String(url).endsWith("/oToMessages/batchSend"))
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(bodies.every((body) => body.msgKey === "sampleText")).toBe(true);
      const chunks = bodies.map((body) => JSON.parse(body.msgParam).content as string);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      expect(chunks.join("")).toBe(text);
    } finally {
      await im.dispose();
    }
  });

  it.each([
    ["bold formatting", `**${"long text".repeat(401)}**`],
    ["combined star emphasis", `***${"x".repeat(4000)}***`],
    ["combined underscore emphasis", `___${"x".repeat(4000)}___`],
    [
      "nested formatting",
      `**${"prefix ".repeat(600)}_italic_ ${"suffix".repeat(20)}**`,
    ],
    ["a closing delimiter at the chunk boundary", `**${"x".repeat(3497)}**tail`],
    ["a leading space at the chunk boundary", `**${"x".repeat(3496)} ${"y".repeat(10)}**`],
    ["a trailing space at the chunk boundary", `**${"x".repeat(3495)} ${"y".repeat(10)}**`],
    [
      "a Markdown link",
      `${"prefix ".repeat(499)}[Cindy](https://example.com/dingtalk)`,
    ],
  ])("keeps %s valid when splitting long Markdown replies", async (_name, text) => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, {
      clientFactory: () => new FakeClient(),
      fetcher,
    });
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) =>
          String(url) === "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
        )
        .map(([, init]) =>
          JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string,
        );

      expect(chunks).toHaveLength(2);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      if (text.startsWith("***") || text.startsWith("___")) {
        const marker = text.slice(0, 3);
        for (const chunk of chunks) {
          expect(chunk.startsWith(marker)).toBe(true);
          expect(chunk.endsWith(marker)).toBe(true);
        }
        expect(chunks.map((chunk) => chunk.slice(3, -3)).join(""))
          .toBe("x".repeat(4000));
      } else if (text.startsWith("**")) {
        for (const chunk of chunks) {
          expect((chunk.match(/\*\*/g) ?? []).length % 2).toBe(0);
        }
        if (_name === "a leading space at the chunk boundary") {
          expect(chunks[1]).toMatch(/^ \*\*y/);
        } else if (_name === "a trailing space at the chunk boundary") {
          expect(chunks[0]).toMatch(/\*\* $/);
        } else if (text.endsWith("**")) {
          expect(chunks[0]).toMatch(/^\s*\*\*.*\*\*\s*$/);
          expect(chunks[1]).toMatch(/^\s*\*\*.*\*\*\s*$/);
        }
        if (text.includes("_italic_")) {
          expect(chunks.some((chunk) => chunk.includes("_italic_"))).toBe(true);
        }
      } else if (text.includes("[Cindy]")) {
        expect(chunks.join("")).toBe(text);
        expect(chunks.some((chunk) =>
          chunk.includes("[Cindy](https://example.com/dingtalk)"),
        )).toBe(true);
      } else {
        expect(chunks.join("")).toBe(text);
        for (const chunk of chunks) {
          for (let index = 0; index < chunk.length; index += 1) {
            const code = chunk.charCodeAt(index);
            if (code >= 0xd800 && code <= 0xdbff) {
              expect(chunk.charCodeAt(index + 1)).toBeGreaterThanOrEqual(0xdc00);
              expect(chunk.charCodeAt(index + 1)).toBeLessThanOrEqual(0xdfff);
              index += 1;
            } else {
              expect(code < 0xdc00 || code > 0xdfff).toBe(true);
            }
          }
        }
      }
    } finally {
      await im.dispose();
    }
  });

  it("keeps an emoji intact when it falls on a Markdown chunk boundary", async () => {
    const { host } = makeHost();
    const fetcher = outboundImageFetcher();
    const im = new DingTalkIM(host, {
      clientFactory: () => new FakeClient(),
      fetcher,
    });
    const text = `# title\n${"x".repeat(3491)}😀tail`;
    try {
      await im.init();
      await im.commitFinal({ userId: "owner-1", text, terminal: "done" });
      const chunks = fetcher.mock.calls
        .filter(([url]) =>
          String(url) === "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
        )
        .map(([, init]) =>
          JSON.parse(JSON.parse(String(init?.body)).msgParam).text as string,
        );

      expect(chunks.join("")).toBe(text);
      expect(chunks.every((chunk) => chunk.length <= 3500)).toBe(true);
      for (const chunk of chunks) {
        for (let index = 0; index < chunk.length; index += 1) {
          const code = chunk.charCodeAt(index);
          if (code >= 0xd800 && code <= 0xdbff) {
            expect(chunk.charCodeAt(index + 1)).toBeGreaterThanOrEqual(0xdc00);
            expect(chunk.charCodeAt(index + 1)).toBeLessThanOrEqual(0xdfff);
            index += 1;
          } else {
            expect(code < 0xdc00 || code > 0xdfff).toBe(true);
          }
        }
      }
    } finally {
      await im.dispose();
    }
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
        const markdown = { title: "Cindy", text };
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

    // 钉钉回调的 text.content 已剥掉 @机器人, 纯 @ 只剩空白。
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

    // 私聊的空消息不受影响(仍是空文本, 由业务层照旧过滤)。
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
    // TOFU 主人也落在前缀键下, 设置页那份键名不受影响。
    expect(secrets.get("bot-im-abc-dingtalk-bot-owner-user-id")).toBe("owner-1");
    expect(secrets.has("dingtalk-bot-owner-user-id")).toBe(false);
    expect(im.getOwnerUserId()).toBe("owner-1");
    expect(broadcasts).toEqual([]);
    await im.clearCredentials();
    expect([...secrets.keys()]).toEqual([]);
    expect(im.getStatus()).toEqual({ kind: "idle" });
  });
});
