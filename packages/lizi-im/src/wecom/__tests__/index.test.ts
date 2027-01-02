import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { IMHost, IMMessageEvent } from "../../types.js";
import { decodeWecomLane, encodeWecomGroupLane } from "../codec.js";
import { WecomIM } from "../index.js";

type Handler = (payload?: unknown) => void;
type IpcHandler = (payload?: unknown) => Promise<unknown> | unknown;

class FakeClient {
  readonly handlers = new Map<string, Handler[]>();
  readonly sendMessage = vi.fn(async () => ({}));
  readonly sendMediaMessage = vi.fn(async () => ({}));
  readonly replyStream = vi.fn<
    (
      frame: unknown,
      streamId: string,
      content: string,
      finish: boolean,
    ) => Promise<Record<string, never>>
  >(async () => ({}));
  readonly replyStreamNonBlocking = vi.fn(async () => ({}));
  readonly replyWelcome = vi.fn(async () => ({}));
  readonly replyTemplateCard = vi.fn(async () => ({}));
  readonly updateTemplateCard = vi.fn(async () => ({}));
  readonly replyMedia = vi.fn(async () => ({}));
  readonly uploadMedia = vi.fn(
    async (buffer: Buffer, options: { type: string; filename: string }) => {
      void buffer;
      void options;
      return { media_id: "media-1" };
    },
  );
  readonly downloadFile = vi.fn(async () => ({
    buffer: Buffer.from("image"),
    filename: "photo.jpg",
  }));
  isConnected = false;
  connectError: Error | null = null;

  on(event: string, handler: Handler) {
    const entries = this.handlers.get(event) ?? [];
    entries.push(handler);
    this.handlers.set(event, entries);
    return this;
  }

  once(event: string, handler: Handler) {
    const wrapped: Handler = payload => {
      this.off(event, wrapped);
      handler(payload);
    };
    return this.on(event, wrapped);
  }

  off(event: string, handler: Handler) {
    this.handlers.set(event, (this.handlers.get(event) ?? []).filter(entry => entry !== handler));
    return this;
  }

  connect() {
    if (this.connectError) throw this.connectError;
    this.isConnected = true;
    this.emit("connected");
    this.emit("authenticated");
    return this;
  }

  disconnect() {
    this.isConnected = false;
  }

  emit(event: string, payload?: unknown) {
    for (const handler of this.handlers.get(event) ?? []) handler(payload);
  }
}

function createHost() {
  const secrets = new Map<string, string>([
    ["wecom-bot-id", "bot-1"],
    ["wecom-bot-secret", "secret-1"],
  ]);
  const broadcasts: unknown[] = [];
  const ipcHandlers = new Map<string, IpcHandler>();
  const host: IMHost = {
    secrets: {
      read: (name) => secrets.get(name) ?? null,
      write: (name, value) => {
        secrets.set(name, value);
        return true;
      },
      remove: (name) => void secrets.delete(name),
      isAvailable: () => true,
    },
    ipc: {
      throwIpcError: (code, message) => {
        throw new Error(`[${code}] ${message}`);
      },
      handle: (channel, handler) => void ipcHandlers.set(channel, handler),
      broadcast: (_channel, payload) => broadcasts.push(payload),
    },
    paths: {
      feishuMediaDir: "unused",
      wecomMediaDir: "unused",
    },
    httpPostForm: async () => ({ status: 200, body: {} }),
  };
  return { host, secrets, broadcasts, ipcHandlers };
}

it("restores the prior leased connection when saving new credentials fails, then clears status on revocation", async () => {
  const { host, secrets } = createHost();
  const write = host.secrets.write;
  host.secrets.write = (name, value) => value !== "secret-2" && write(name, value);
  const clients: FakeClient[] = [];
  const previous = new AbortController();
  const candidate = new AbortController();
  const clientFactory = vi.fn(() => {
    const client = new FakeClient();
    clients.push(client);
    return client as never;
  });
  const im = new WecomIM(host, {
    clientFactory,
    captureOwnership(botId) {
      const { signal } = botId === "bot-1" ? previous : candidate;
      return { signal, assertCurrent: () => signal.throwIfAborted() };
    },
  });
  try {
    await im.init();
    const failed = await im.setConfig({ botId: "bot-2", secret: "secret-2" });
    expect(failed).toMatchObject({
      status: { kind: "connected", appId: "bot-1" },
      saveErrorStatus: { kind: "error" },
      botId: "bot-1",
    });
    expect(secrets.get("wecom-bot-secret")).toBe("secret-1");
    expect(clientFactory).toHaveBeenCalledTimes(3);
    expect(clients.map(client => client.isConnected)).toEqual([false, false, true]);
    candidate.abort();
    expect(im.getStatus()).toEqual({ kind: "connected", appId: "bot-1" });
    previous.abort();
    expect(im.getStatus()).toEqual({ kind: "idle" });
    expect(clients.map(client => client.isConnected)).toEqual([false, false, false]);
  } finally {
    await im.dispose();
  }
});

it.each([
  ["error", "WECOM_CONNECTION_FAILED"],
  ["connected", "WECOM_CONNECTION_REPLACED"],
])("closes a failed WeCom candidate that emits %s before throwing", async (event, failure) => {
  const { host, secrets } = createHost();
  const clients: FakeClient[] = [];
  const lease = new AbortController();
  const im = new WecomIM(host, {
    clientFactory({ botId }) {
      const client = new FakeClient();
      clients.push(client);
      if (botId === "bot-2") {
        vi.spyOn(client, "connect").mockImplementation(() => {
          const error = new Error("startup failed");
          client.isConnected = true;
          client.emit(event, error);
          throw error;
        });
      }
      return client as never;
    },
    captureOwnership: () => ({ signal: lease.signal, assertCurrent: () => lease.signal.throwIfAborted() }),
  });
  try {
    await im.init();
    await expect(im.setConfig({ botId: "bot-2", secret: "secret-2" })).rejects.toThrow(failure);
    expect(clients.map(client => client.isConnected)).toEqual([false, false, true]);
    expect(im.getStatus()).toEqual({ kind: "connected", appId: "bot-1" });
    expect(secrets.get("wecom-bot-id")).toBe("bot-1");
    expect(secrets.get("wecom-bot-secret")).toBe("secret-1");
  } finally {
    await im.dispose();
  }
});

it.each(["opening", "saving", "stale without abort", "both leases revoked", "account changed", "replaced"])(
  "rolls back a WeCom replacement interrupted while %s",
  async (phase) => {
    const { host, secrets } = createHost();
    const previous = new AbortController();
    const candidate = new AbortController();
    const replacement = new AbortController();
    const revoked = new Error("candidate revoked");
    const clients: FakeClient[] = [];
    let account = "original";
    let stale = false;
    host.accountScope = {
      capture: () => account,
      isCurrent: token => token === account,
      run: (_token, operation) => operation(),
    };
    const write = host.secrets.write;
    host.secrets.write = (name, value) => {
      if (value === "bot-2" && phase === "stale without abort") {
        stale = true;
        return write(name, value);
      }
      if (value !== "secret-2") return write(name, value);
      if (phase === "account changed") {
        account = "replacement";
        secrets.set("wecom-bot-id", "other-bot");
        secrets.set("wecom-bot-secret", "other-secret");
      }
      if (phase === "both leases revoked") previous.abort();
      candidate.abort(revoked);
      return false;
    };
    const im = new WecomIM(host, {
      clientFactory: ({ botId }) => {
        const client = new FakeClient();
        if (botId === "bot-2" && (phase === "opening" || phase === "replaced")) {
          client.connect = () => {
            client.isConnected = true;
            if (phase === "opening") candidate.abort(revoked);
            return client;
          };
        }
        clients.push(client);
        return client as never;
      },
      captureOwnership(botId) {
        const { signal } = botId === "bot-1" ? previous : botId === "bot-2" ? candidate : replacement;
        return { signal, assertCurrent: () => {
          if (botId === "bot-2" && stale) throw revoked;
          signal.throwIfAborted();
        } };
      },
    });
    try {
      await im.init();
      const saving = im.setConfig({ botId: "bot-2", secret: "secret-2" });
      const rejected = expect(saving).rejects.toThrow(
        phase === "opening" || phase === "replaced" ? "WECOM_OWNERSHIP_CHANGED" : revoked.message,
      );
      if (phase === "replaced") {
        await im.setConfig({ botId: "bot-3", secret: "secret-3" });
        candidate.abort(revoked);
      }
      await rejected;
      const restorePrevious = phase !== "both leases revoked" && phase !== "account changed";
      expect(clients.map(client => client.isConnected)).toEqual(restorePrevious ? [false, false, true] : [false, false]);
      const expectedBot = phase === "replaced" ? "bot-3" : "bot-1";
      expect(im.getStatus()).toEqual(restorePrevious ? { kind: "connected", appId: expectedBot } : { kind: "idle" });
      expect(secrets.get("wecom-bot-id")).toBe(phase === "account changed" ? "other-bot" : expectedBot);
      const expectedSecret = phase === "replaced" ? "secret-3" : "secret-1";
      expect(secrets.get("wecom-bot-secret")).toBe(phase === "account changed" ? "other-secret" : expectedSecret);
    } finally {
      await im.dispose();
    }
  },
);

function message(args: {
  id: string;
  sender: string;
  text: string;
  chatId?: string;
}) {
  return {
    body: {
      msgid: args.id,
      aibotid: "bot-1",
      chattype: args.chatId ? "group" : "single",
      ...(args.chatId ? { chatid: args.chatId } : {}),
      from: { userid: args.sender },
      msgtype: "text",
      text: { content: args.text },
    },
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("WecomIM routing and ownership", () => {
  it("keeps a quote-only invocation empty and does not claim quoted media was delivered", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));
    await im.init();
    const frame = message({ id: "quote-only", sender: "owner", text: "", chatId: "group-1" });
    client.emit("message.text", {
      ...frame,
      body: { ...frame.body, quote: { msgtype: "image", image: { url: "https://example.com/image" } } },
    });
    await flush();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      text: "", invoked: true, attachments: [],
      replyContext: { unavailableAttachments: ["引用消息的 1 个附件未提供文件内容"] },
    });
    expect(received[0].replyContext?.attachmentCount).toBeUndefined();
    expect(client.downloadFile).not.toHaveBeenCalled();
    await im.dispose();
  });

  it("TOFU-binds the first DM sender and only accepts that owner afterwards", async () => {
    const { host, secrets } = createHost();
    const client = new FakeClient();
    const im = new WecomIM(host, {
      clientFactory: () => client as never,
    });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit(
      "message.text",
      message({ id: "m1", sender: "owner", text: "hello" }),
    );
    client.emit(
      "message.text",
      message({ id: "m2", sender: "other", text: "blocked" }),
    );
    await flush();

    expect(secrets.get("wecom-owner-user-id")).toBe("owner");
    expect(received.map((event) => event.text)).toEqual(["hello"]);
    expect(received[0].verifiedOwnerRespondentId).toBe("owner");
  });

  it("admits other members only in host-allowed groups and marks them as non-owners", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const allowed = vi.fn((chatId: string) => chatId === "chat-open");
    const im = new WecomIM(host, { clientFactory: () => client as never, admitMember: allowed });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.text", message({ id: "g1", sender: "member", text: "open", chatId: "chat-open" }));
    client.emit("message.text", message({ id: "g2", sender: "member", text: "closed", chatId: "chat-closed" }));
    client.emit("message.text", message({ id: "d1", sender: "member", text: "dm" }));
    client.emit("message.text", message({ id: "g3", sender: "owner", text: "mine", chatId: "chat-closed" }));
    await flush();

    expect(received.map((event) => [event.text, event.speaker?.isOwner])).toEqual([
      ["open", false],
      ["mine", true],
    ]);
    await im.dispose();
  });

  it("routes owner group messages through an encoded lane and active fallback uses chatid", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit(
      "message.text",
      message({
        id: "m-group",
        sender: "owner",
        text: "group task",
        chatId: "chat-123",
      }),
    );
    await flush();

    const lane = received[0]!.senderId;
    expect(decodeWecomLane(lane)).toEqual({
      kind: "group",
      targetId: "chat-123",
    });
    await im.sendMarkdownText(lane, "**ack**");
    expect(client.replyStream).toHaveBeenCalledOnce();

    await im.sendMarkdownText(lane, "**active**");
    expect(client.sendMessage).toHaveBeenCalledWith("chat-123", {
      msgtype: "markdown",
      markdown: { content: "**active**" },
    });
  });

  it.each(["sendText", "sendMarkdownText"] as const)("stops %s after the caller is revoked between chunks", async (send) => {
    const { host } = createHost();
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    let revoked = false;
    client.sendMessage.mockImplementationOnce(async () => {
      revoked = true;
      return {};
    });
    await im.init();
    try {
      await expect(im[send]("owner", "line\n".repeat(5000), {
        assertCurrent: () => { if (revoked) throw new Error("CALLER_CHANGED"); },
      })).rejects.toMatchObject({ code: "DELIVERY_UNKNOWN", cause: new Error("CALLER_CHANGED") });
      expect(client.sendMessage).toHaveBeenCalledOnce();
    } finally {
      await im.dispose();
    }
  });

  it.each(["none", "active", "passive"] as const)("preserves WeCom delivery after %s acknowledgement", async (acknowledged) => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const error = new Error("request failed");
    if (acknowledged === "active") client.sendMessage.mockResolvedValueOnce({});
    client.sendMessage.mockRejectedValueOnce(error);
    await im.init();
    try {
      if (acknowledged === "passive") {
        client.emit("message.text", message({ id: "trigger", sender: "owner", text: "request" }));
        await flush();
      }
      const result = im.sendMarkdownText("owner", "line\n".repeat(5000));
      if (acknowledged === "none") {
        await expect(result).rejects.toBe(error);
      } else {
        await expect(result).rejects.toMatchObject({ code: "DELIVERY_UNKNOWN", cause: error });
      }
      expect(client.replyStream).toHaveBeenCalledTimes(acknowledged === "passive" ? 1 : 0);
      expect(client.sendMessage).toHaveBeenCalledTimes(acknowledged === "active" ? 2 : 1);
    } finally {
      await im.dispose();
    }
  });

  it("blocks attachment delivery when the caller changes during upload", async () => {
    const { host } = createHost();
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const mediaDir = join(tmpdir(), randomUUID());
    const file = join(mediaDir, "report.txt");
    let revoked = false;
    client.uploadMedia.mockImplementationOnce(async () => {
      revoked = true;
      return { media_id: "media-1" };
    });
    try {
      await mkdir(mediaDir);
      await writeFile(file, "attachment");
      await im.init();
      await expect(im.sendFile("owner", file, "report.txt", {
        usePendingFrame: false,
        deliveryCurrent: () => !revoked,
      })).resolves.toEqual({ ok: false, reason: "SEND_FAIL" });
      expect(client.uploadMedia).toHaveBeenCalledOnce();
      expect(client.sendMediaMessage).not.toHaveBeenCalled();
    } finally {
      await im.dispose();
      await rm(mediaDir, { recursive: true, force: true });
    }
  });

  it("starts a passive stream before the turn and finalizes the same stream", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const im = new WecomIM(host, {
      clientFactory: () => client as never,
      now: () => 1_000,
    });

    await im.init();
    const frame = message({ id: "m-stream", sender: "owner", text: "task" });
    client.emit("message.text", frame);
    await flush();

    await im.beginReply("owner");
    const streamId = client.replyStream.mock.calls[0]?.[1];
    expect(client.replyStream).toHaveBeenNthCalledWith(
      1,
      frame,
      expect.any(String),
      " ",
      false,
    );

    await im.commitFinal({
      userId: "owner",
      text: "final answer",
      terminal: "done",
    });

    expect(client.replyStream).toHaveBeenNthCalledWith(
      2,
      frame,
      streamId,
      "final answer",
      true,
    );
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it.each([false, true])('empty final does not send a placeholder (passive=%s)', async (passive) => {
    const { host, secrets } = createHost();
    secrets.set('wecom-owner-user-id', 'owner');
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never, now: () => 1_000 });
    await im.init();
    const frame = message({ id: 'm-empty', sender: 'owner', text: 'task' });
    client.emit('message.text', frame);
    await flush();
    if (passive) await im.beginReply('owner');
    await im.commitFinal({ userId: 'owner', text: ' \n ', terminal: 'done' });
    expect(client.sendMessage).not.toHaveBeenCalled();
    if (passive) expect(client.replyStream).toHaveBeenLastCalledWith(frame, expect.any(String), ' ', true);
    else expect(client.replyStream).not.toHaveBeenCalled();
    await im.dispose();
  });

  it('delivers a background conclusion without taking the adjacent inbound reply frame', async () => {
    const { host, secrets } = createHost();
    secrets.set('wecom-owner-user-id', 'owner');
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    try {
      await im.init();
      const frame = message({ id: 'next', sender: 'owner', text: 'new question' });
      client.emit('message.text', frame);
      await flush();
      const stream = await im.startStreamingText('owner', undefined, { activeOnly: true });
      await stream.finalize('background conclusion');
      expect(client.replyStream).not.toHaveBeenCalled();
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      await im.beginReply('owner');
      expect(client.replyStream).toHaveBeenCalledWith(frame, expect.any(String), ' ', false);
    } finally { await im.dispose(); }
  });

  it('stops a recovered final when the connection changes between the text and its attachment', async () => {
    const { host, secrets } = createHost();
    secrets.set('wecom-owner-user-id', 'owner');
    const original = new FakeClient();
    const replacement = new FakeClient();
    let client = original;
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const mediaDir = join(tmpdir(), 'cindy-wecom-recovery-' + randomUUID());
    const path = join(mediaDir, 'result.png');
    await mkdir(mediaDir);
    try {
      await writeFile(path, 'test');
      await im.init();
      original.sendMessage.mockImplementationOnce(async () => {
        client = replacement;
        await im.init();
        return {};
      });
      const stream = await im.startStreamingText('owner', undefined, { activeOnly: true });
      stream.addExtraImageAbsPath?.(path);
      await stream.finalize('finished');
      expect(original.sendMessage).toHaveBeenCalledTimes(1);
      expect(replacement.uploadMedia).not.toHaveBeenCalled();
      expect(replacement.sendMediaMessage).not.toHaveBeenCalled();
      expect(replacement.sendMessage).not.toHaveBeenCalled();
    } finally {
      await im.dispose();
      await rm(mediaDir, { recursive: true, force: true });
    }
  });

  it("keeps later inbound frames available while terminal attachments use active send", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const mediaDir = join(tmpdir(), `cindy-wecom-frame-${randomUUID()}`);
    const filePath = join(mediaDir, "report.txt");
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await mkdir(mediaDir, { recursive: true });
    await writeFile(filePath, "report");
    try {
      await im.init();
      const firstFrame = message({
        id: "m-first",
        sender: "owner",
        text: "first",
      });
      const secondFrame = message({
        id: "m-second",
        sender: "owner",
        text: "second",
      });
      client.emit("message.text", firstFrame);
      await flush();
      await im.beginReply("owner");
      client.uploadMedia.mockImplementationOnce(async () => {
        client.emit("message.text", secondFrame);
        await flush();
        return { media_id: "media-2" };
      });

      const fileUrl = `xdt-file:///${encodeURI(filePath.replaceAll("\\", "/"))}`;
      await im.commitFinal({
        userId: "owner",
        text: `done\n[report](${fileUrl})`,
        terminal: "done",
        allowedFileRoots: [mediaDir],
      });

      expect(client.replyMedia).not.toHaveBeenCalled();
      expect(client.sendMediaMessage).toHaveBeenCalledWith(
        "owner",
        "file",
        "media-2",
      );
      await im.sendMarkdownText("owner", "second reply");
      expect(client.replyStream).toHaveBeenLastCalledWith(
        secondFrame,
        expect.any(String),
        "second reply",
        true,
      );
    } finally {
      await im.dispose();
      await rm(mediaDir, { recursive: true, force: true });
    }
  });

  it("falls back to active send after the passive stream safety window", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    let now = 1_000;
    const im = new WecomIM(host, {
      clientFactory: () => client as never,
      now: () => now,
    });

    await im.init();
    client.emit(
      "message.text",
      message({ id: "m-timeout", sender: "owner", text: "long task" }),
    );
    await flush();
    await im.beginReply("owner");
    now += 3 * 60_000;

    await im.commitFinal({
      userId: "owner",
      text: "late answer",
      terminal: "done",
    });

    expect(client.replyStream).toHaveBeenCalledTimes(1);
    expect(client.sendMessage).toHaveBeenCalledWith("owner", {
      msgtype: "markdown",
      markdown: { content: "late answer" },
    });
  });

  it("delivers terminal file and managed-image links without leaking local URLs", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const mediaDir = join(tmpdir(), `cindy-wecom-outbound-${randomUUID()}`);
    const filePath = join(mediaDir, "report.txt");
    const imagePath = join(mediaDir, "chart.png");
    const imageUrl = "cindy-media://blobs/chart.png";
    host.media = {
      getCachedImage: async () => null,
      cacheImage: async () => ({ absPath: imagePath, url: imageUrl }),
      resolveMediaUrl: vi.fn((url) => (url === imageUrl ? imagePath : null)),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await mkdir(mediaDir, { recursive: true });
    await Promise.all([
      writeFile(filePath, "report"),
      writeFile(imagePath, "image"),
    ]);
    try {
      await im.init();
      const fileUrl = `xdt-file:///${encodeURI(filePath.replaceAll("\\", "/"))}`;
      await im.commitFinal({
        userId: "owner",
        text: `done\n[report.txt](${fileUrl})\n![chart](${imageUrl})`,
        terminal: "done",
        mediaAbsPaths: [imagePath],
        allowedFileRoots: [mediaDir],
      });

      expect(client.sendMessage).toHaveBeenCalledWith("owner", {
        msgtype: "markdown",
        markdown: { content: "done" },
      });
      expect(JSON.stringify(client.sendMessage.mock.calls)).not.toContain("xdt-file://");
      expect(JSON.stringify(client.sendMessage.mock.calls)).not.toContain("cindy-media://");
      expect(client.uploadMedia).toHaveBeenCalledTimes(2);
      expect(client.sendMediaMessage).toHaveBeenCalledTimes(2);
      expect(host.media.resolveMediaUrl).toHaveBeenCalledWith(imageUrl);
    } finally {
      await im.dispose();
      await rm(mediaDir, { recursive: true, force: true });
    }
  });

  it("reports managed images that cannot be resolved before removing their links", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const imageUrl = "cindy-media://blobs/missing.png";
    host.media = {
      getCachedImage: async () => null,
      cacheImage: async () => ({ absPath: "unused", url: imageUrl }),
      resolveMediaUrl: vi.fn(() => null),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await im.init();
    await im.commitFinal({
      userId: "owner",
      text: `done\n![missing](${imageUrl})`,
      terminal: "done",
    });

    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(client.sendMessage).toHaveBeenCalledWith("owner", {
      msgtype: "markdown",
      markdown: {
        content: "done\n\n⚠️ 有 1 张图片未发送（图片已不存在或无法读取）。",
      },
    });
  });

  it("does not upload model-authored xdt-file links outside allowed roots", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const allowedDir = join(tmpdir(), `cindy-wecom-allowed-${randomUUID()}`);
    const outsideDir = join(tmpdir(), `cindy-wecom-outside-${randomUUID()}`);
    const allowedPath = join(allowedDir, "report.txt");
    const outsidePath = join(outsideDir, "secret.txt");
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await Promise.all([
      mkdir(allowedDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(allowedPath, "report"),
      writeFile(outsidePath, "secret"),
    ]);
    try {
      await im.init();
      const allowedUrl = `xdt-file:///${encodeURI(allowedPath.replaceAll("\\", "/"))}`;
      const outsideUrl = `xdt-file:///${encodeURI(outsidePath.replaceAll("\\", "/"))}`;
      await im.commitFinal({
        userId: "owner",
        text: `done\n[report](${allowedUrl})\n[secret](${outsideUrl})`,
        terminal: "done",
        allowedFileRoots: [allowedDir],
      });

      expect(client.uploadMedia).toHaveBeenCalledOnce();
      expect(client.uploadMedia.mock.calls[0]?.[0]).toEqual(Buffer.from("report"));
      expect(JSON.stringify(client.uploadMedia.mock.calls)).not.toContain("secret");
      expect(client.sendMessage).toHaveBeenCalledWith("owner", {
        msgtype: "markdown",
        markdown: {
          content:
            "done\n\n⚠️ 有 1 个文件附件未发送（不在当前工作目录内或无法验证）。",
        },
      });
    } finally {
      await im.dispose();
      await Promise.all([
        rm(allowedDir, { recursive: true, force: true }),
        rm(outsideDir, { recursive: true, force: true }),
      ]);
    }
  });

  it("reports attachments omitted by the outbound safety cap", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const sendFile = vi
      .spyOn(im, "sendFile")
      .mockResolvedValue({ ok: true, messageId: "attachment" });

    await im.init();
    await im.commitFinal({
      userId: "owner",
      text: "done",
      terminal: "done",
      mediaAbsPaths: ["one", "two", "three", "four", "five"],
    });

    expect(sendFile).toHaveBeenCalledTimes(4);
    expect(client.sendMessage).toHaveBeenCalledWith("owner", {
      msgtype: "markdown",
      markdown: {
        content: "done\n\n⚠️ 另有 1 个附件未发送（企业微信单次最多发送 4 个）。",
      },
    });
  });

  it("notifies the recipient when a terminal attachment fails to send", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const nextFrame = message({ id: "m-next", sender: "owner", text: "next" });
    vi.spyOn(im, "sendFile").mockImplementation(async () => {
      client.emit("message.text", nextFrame);
      await flush();
      return { ok: false, reason: "UPLOAD_FAIL" };
    });

    await im.init();
    await im.commitFinal({
      userId: "owner",
      text: "done",
      terminal: "done",
      mediaAbsPaths: ["missing"],
    });

    expect(client.sendMessage).toHaveBeenNthCalledWith(1, "owner", {
      msgtype: "markdown",
      markdown: { content: "done" },
    });
    expect(client.sendMessage).toHaveBeenNthCalledWith(2, "owner", {
      msgtype: "markdown",
      markdown: { content: "⚠️ 有 1 个附件发送失败，请稍后重试。" },
    });

    await im.sendMarkdownText("owner", "next reply");
    expect(client.replyStream).toHaveBeenLastCalledWith(
      nextFrame,
      expect.any(String),
      "next reply",
      true,
    );
  });

  it("deduplicates repeated callback message ids", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received = vi.fn();
    im.onMessage(received);

    await im.init();
    const frame = message({ id: "same", sender: "owner", text: "once" });
    client.emit("message.text", frame);
    client.emit("message.text", frame);
    await flush();

    expect(received).toHaveBeenCalledOnce();
  });

  it("surfaces a synchronous SDK startup failure instead of staying connecting", async () => {
    const { host } = createHost();
    const client = new FakeClient();
    client.connectError = new Error("invalid credentials");
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await expect(im.init()).resolves.toBeUndefined();

    expect(im.getStatus()).toEqual({
      kind: "error",
      reason: "invalid credentials",
    });
  });

  it.each(["init", "reconnect"] as const)("returns to idle when %s throws after its lease becomes stale without aborting", async (operation) => {
    const { host, ipcHandlers } = createHost();
    const lease = new AbortController();
    const client = new FakeClient();
    const disconnect = vi.spyOn(client, "disconnect");
    let stale = false;
    vi.spyOn(client, "connect").mockImplementation(() => {
      client.isConnected = true;
      stale = true;
      throw new Error("startup failed");
    });
    const im = new WecomIM(host, {
      clientFactory: () => client as never,
      captureOwnership: () => ({
        signal: lease.signal,
        assertCurrent: () => { if (stale) throw new Error("lease is stale"); },
      }),
    });

    if (operation === "init") {
      await im.init();
    } else {
      im.registerIpc();
      const reconnect = ipcHandlers.get("wecomBot:reconnect");
      if (!reconnect) throw new Error("reconnect IPC handler not registered");
      await reconnect(undefined);
    }

    expect(lease.signal.aborted).toBe(false);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(client.isConnected).toBe(false);
    expect(im.getStatus()).toEqual({ kind: "idle" });
  });

  it("preserves the concrete authentication failure after retries are exhausted", async () => {
    const { host } = createHost();
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await im.init();
    client.emit(
      "error",
      new Error("Authentication failed: invalid secret (code: 40001)"),
    );
    client.emit(
      "error",
      Object.assign(new Error("Max auth failure attempts exceeded (3)"), {
        code: "WS_AUTH_FAILURE_EXHAUSTED",
      }),
    );

    expect(im.getStatus()).toEqual({
      kind: "error",
      reason: "企业微信鉴权失败：invalid secret (code: 40001)",
    });
  });

  it("preserves conflict status when the SDK follows a server kick with disconnected", async () => {
    const { host } = createHost();
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await im.init();
    client.emit("event.disconnected_event");
    client.emit("disconnected", "another connection took over");

    expect(im.getStatus()).toEqual({ kind: "conflict", appId: "bot-1" });
  });

  it("keeps ordinary disconnects in the reconnecting state", async () => {
    const { host } = createHost();
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await im.init();
    client.emit("disconnected", "network unavailable");

    expect(im.getStatus()).toEqual({ kind: "connecting" });
  });

  it("clears an old authentication failure after recovery", async () => {
    const { host } = createHost();
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();
    client.emit("error", new Error("Authentication failed: old failure"));
    client.emit("authenticated");
    client.emit("error", new Error("network unavailable"));
    expect(im.getStatus()).toEqual({ kind: "error", reason: "network unavailable" });
    await im.dispose();
  });

  it.each([
    {
      channel: "wecomBot:set-config",
      payload: { botId: "bot-2", secret: "secret-2" },
    },
    { channel: "wecomBot:reconnect", payload: undefined },
    { channel: "wecomBot:disconnect", payload: undefined },
  ])(
    "does not mutate transport through $channel after the account generation changes",
    async ({ channel, payload }) => {
      const { host, secrets, ipcHandlers } = createHost();
      const gate = deferred<void>();
      let active = true;
      let accountToken = 1;
      const accountRun = vi.fn();
      host.accountScope = {
        capture: () => (active ? accountToken : null),
        isCurrent: (token) => active && token === accountToken,
        async run<T>(
          token: unknown,
          operation: () => Promise<T>,
        ): Promise<T> {
          accountRun(token);
          await gate.promise;
          if (!active || token !== accountToken) {
            throw new Error("[IM_NOT_READY] stale account generation");
          }
          return operation();
        },
      };
      const clientFactory = vi.fn(() => new FakeClient() as never);
      const im = new WecomIM(host, { clientFactory });
      im.registerIpc();

      const invoke = ipcHandlers.get(channel);
      expect(invoke).toBeDefined();
      const operation = Promise.resolve(invoke?.(payload));
      await vi.waitFor(() => expect(accountRun).toHaveBeenCalledWith(1));

      active = false;
      accountToken += 1;
      gate.resolve();

      await expect(operation).rejects.toThrow("[IM_NOT_READY]");
      expect(clientFactory).not.toHaveBeenCalled();
      expect(secrets.get("wecom-bot-id")).toBe("bot-1");
      expect(secrets.get("wecom-bot-secret")).toBe("secret-1");
    },
  );

  it("preserves arrival order when media download is slower than a following text message", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    let releaseDownload!: () => void;
    client.downloadFile.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseDownload = () =>
            resolve({ buffer: Buffer.from("image"), filename: "photo.jpg" });
        }),
    );
    host.media = {
      getCachedImage: async () => null,
      cacheImage: async () => ({
        absPath: "C:\\managed\\photo.jpg",
        url: "cindy-media://image",
      }),
      resolveMediaUrl: () => null,
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: string[] = [];
    im.onMessage((event) =>
      received.push(event.text || event.attachments[0]?.kind || "empty"),
    );

    await im.init();
    client.emit("message.image", {
      body: {
        msgid: "image-first",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "image",
        image: { url: "https://example.invalid/image" },
      },
    });
    client.emit(
      "message.text",
      message({ id: "text-second", sender: "owner", text: "second" }),
    );
    await flush();
    expect(received).toEqual([]);

    releaseDownload();
    await flush();
    await flush();
    expect(received).toEqual(["image", "second"]);
  });

  it("does not cache an inbound image after the transport generation changes", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const download = deferred<Awaited<ReturnType<FakeClient["downloadFile"]>>>();
    client.downloadFile.mockImplementationOnce(() => download.promise);
    const cacheImage = vi.fn(async () => ({
      absPath: "C:\\managed\\photo.jpg",
      url: "cindy-media://image",
    }));
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage,
      resolveMediaUrl: vi.fn(() => null),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await im.init();
    client.emit("message.image", {
      body: {
        msgid: "stale-image",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "image",
        image: { url: "https://example.invalid/image" },
      },
    });
    await vi.waitFor(() => expect(client.downloadFile).toHaveBeenCalledOnce());

    await im.dispose();
    download.resolve({ buffer: Buffer.from("image"), filename: "photo.jpg" });
    await flush();
    await flush();

    expect(cacheImage).not.toHaveBeenCalled();
  });

  it("discards image staging when the owning account closes during the write", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const accountToken = { id: 1 };
    let accountActive = true;
    host.accountScope = {
      capture: () => (accountActive ? accountToken : null),
      isCurrent: (token) => accountActive && token === accountToken,
      run: async (_token, operation) => operation(),
    };
    const client = new FakeClient();
    const staged = deferred<{
      absPath: string;
      url: string;
      discard: () => Promise<void>;
    }>();
    const discard = vi.fn(async () => {});
    const cacheImage = vi.fn(() => staged.promise);
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage,
      resolveMediaUrl: vi.fn(() => null),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.image", {
      body: {
        msgid: "stale-staged-image",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "image",
        image: { url: "https://example.invalid/image" },
      },
    });
    await vi.waitFor(() => expect(cacheImage).toHaveBeenCalledOnce());
    expect(cacheImage).toHaveBeenCalledWith(
      expect.objectContaining({ staging: true }),
    );

    accountActive = false;
    staged.resolve({
      absPath: "C:\\managed\\photo.jpg",
      url: "cindy-media://image",
      discard,
    });
    await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());

    expect(received).toEqual([]);
  });

  it("carries image staging rollback through the final account ownership check", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const accountToken = { id: 1 };
    let accountActive = true;
    host.accountScope = {
      capture: () => (accountActive ? accountToken : null),
      isCurrent: (token) => accountActive && token === accountToken,
      run: async (_token, operation) => operation(),
    };
    const client = new FakeClient();
    const discard = vi.fn(async () => {});
    host.media = {
      getCachedImage: vi.fn(async () => null),
      cacheImage: vi.fn(async () => ({
        absPath: "C:\\managed\\photo.jpg",
        get url() {
          accountActive = false;
          return "cindy-media://image";
        },
        discard,
      })),
      resolveMediaUrl: vi.fn(() => null),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.image", {
      body: {
        msgid: "stale-normalized-image",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "image",
        image: { url: "https://example.invalid/image" },
      },
    });

    await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
    expect(received).toEqual([]);
  });

  it("does not pin or download a cached image after the owning account boundary closes", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const accountToken = { id: 1 };
    let accountActive = true;
    host.accountScope = {
      capture: () => (accountActive ? accountToken : null),
      isCurrent: (token) => accountActive && token === accountToken,
      run: async (_token, operation) => operation(),
    };
    const client = new FakeClient();
    const lookup = deferred<{
      absPath: string;
      url: string;
      mimeType: string;
    }>();
    const pinCachedImage = vi.fn();
    const getCachedImage = vi.fn(
      async (
        _integration: "wecom",
        _token: string,
        options?: { shouldReuse?: () => boolean },
      ) => {
        const cached = await lookup.promise;
        if (options?.shouldReuse?.() === false) return null;
        pinCachedImage();
        return cached;
      },
    );
    host.media = {
      getCachedImage,
      cacheImage: vi.fn(),
      resolveMediaUrl: vi.fn(() => null),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await im.init();
    client.emit("message.image", {
      body: {
        msgid: "closed-account-cached-image",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "image",
        image: { url: "https://example.invalid/image" },
      },
    });
    await vi.waitFor(() => expect(getCachedImage).toHaveBeenCalledOnce());

    accountActive = false;
    lookup.resolve({
      absPath: "C:\\managed\\photo.jpg",
      url: "cindy-media://image",
      mimeType: "image/jpeg",
    });
    await flush();
    await flush();

    expect(pinCachedImage).not.toHaveBeenCalled();
    expect(client.downloadFile).not.toHaveBeenCalled();
  });

  it("does not stage an inbound file after the transport generation changes", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const legacyDir = join(tmpdir(), `cindy-wecom-stale-${randomUUID()}`);
    host.paths.wecomMediaDir = legacyDir;
    const stage = vi.fn(async () => ({
      absPath: "C:\\staged\\report.txt",
      discard: vi.fn(async () => {}),
    }));
    host.files = { stage };
    const client = new FakeClient();
    const download = deferred<Awaited<ReturnType<FakeClient["downloadFile"]>>>();
    client.downloadFile.mockImplementationOnce(() => download.promise);
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    try {
      await im.init();
      client.emit("message.file", {
        body: {
          msgid: "stale-file",
          aibotid: "bot-1",
          chattype: "single",
          from: { userid: "owner" },
          msgtype: "file",
          file: { url: "https://example.invalid/file" },
        },
      });
      await vi.waitFor(() => expect(client.downloadFile).toHaveBeenCalledOnce());

      await im.dispose();
      download.resolve({ buffer: Buffer.from("file"), filename: "report.txt" });
      await flush();
      await flush();

      expect(stage).not.toHaveBeenCalled();
      expect(received).toEqual([]);
      expect(existsSync(legacyDir)).toBe(false);
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }
  });

  it("stages inbound files through host.files instead of the legacy media dir", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const legacyDir = join(tmpdir(), `cindy-wecom-legacy-${randomUUID()}`);
    host.paths.wecomMediaDir = legacyDir;
    const discard = vi.fn(async () => {});
    const stage = vi.fn(async () => ({ absPath: "C:\\staged\\report.txt", discard }));
    host.files = { stage };
    const client = new FakeClient();
    client.downloadFile.mockResolvedValueOnce({
      buffer: Buffer.from("file"),
      filename: "../report.txt",
    });
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    try {
      await im.init();
      client.emit("message.file", {
        body: {
          msgid: "file-1",
          aibotid: "bot-1",
          chattype: "single",
          from: { userid: "owner" },
          msgtype: "file",
          file: { url: "https://example.invalid/file" },
        },
      });
      await vi.waitFor(() => expect(received).toHaveLength(1));

      expect(stage).toHaveBeenCalledWith({
        integration: "wecom",
        buffer: Buffer.from("file"),
        fileName: "report.txt",
      });
      expect(received[0]?.attachments).toEqual([
        {
          kind: "file",
          absPath: "C:\\staged\\report.txt",
          originalName: "report.txt",
          mimeType: "text/plain",
        },
      ]);
      expect(received[0]?.unsupported).toEqual([]);
      expect(discard).not.toHaveBeenCalled();
      expect(existsSync(legacyDir)).toBe(false);
    } finally {
      await rm(legacyDir, { recursive: true, force: true });
    }
  });

  it("discards file staging when the owning account closes during the write", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const accountToken = { id: 1 };
    let accountActive = true;
    host.accountScope = {
      capture: () => (accountActive ? accountToken : null),
      isCurrent: (token) => accountActive && token === accountToken,
      run: async (_token, operation) => operation(),
    };
    const client = new FakeClient();
    client.downloadFile.mockResolvedValueOnce({
      buffer: Buffer.from("file"),
      filename: "report.txt",
    });
    const staged = deferred<{ absPath: string; discard: () => Promise<void> }>();
    const discard = vi.fn(async () => {});
    const stage = vi.fn(() => staged.promise);
    host.files = { stage };
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.file", {
      body: {
        msgid: "stale-staged-file",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "file",
        file: { url: "https://example.invalid/file" },
      },
    });
    await vi.waitFor(() => expect(stage).toHaveBeenCalledOnce());

    accountActive = false;
    staged.resolve({ absPath: "C:\\staged\\report.txt", discard });
    await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
    await flush();

    expect(received).toEqual([]);
  });

  it("reports inbound files unsupported without downloading when host.files is missing", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.file", {
      body: {
        msgid: "no-staging-file",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "file",
        file: { url: "https://example.invalid/file" },
      },
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(received[0]?.attachments).toEqual([]);
    expect(received[0]?.unsupported).toEqual([
      { type: "file:unsupported", label: "文件暂不支持" },
    ]);
  });

  it.each([
    { event: "message.image", msgtype: "image", body: { image: { url: "https://example.invalid/i" } }, filename: "image", mime: "image/jpeg", store: "cacheImage" },
    { event: "message.video", msgtype: "video", body: { video: { url: "https://example.invalid/v" } }, filename: "clip", mime: "video/mp4", store: "cacheMedia" },
  ])("uses the native $msgtype default MIME when the downloaded name has no extension", async ({ event, msgtype, body, filename, mime, store }) => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const cacheImage = vi.fn(async () => ({ absPath: "/blobs/x", url: "cindy-media://blobs/x", discard: vi.fn(async () => {}) }));
    const cacheMedia = vi.fn(async ({ mimeType }: { mimeType: string }) => ({
      absPath: "/blobs/x",
      url: "cindy-media://blobs/x",
      mimeType,
      discard: vi.fn(async () => {}),
    }));
    host.files = { stage: vi.fn() };
    host.media = { cacheImage, cacheMedia, getCachedImage: vi.fn(async () => null), resolveMediaUrl: () => null } as never;
    const client = new FakeClient();
    client.downloadFile.mockImplementationOnce(async () => ({ buffer: Buffer.from("x"), filename }));
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((e) => received.push(e));

    await im.init();
    client.emit(event, {
      body: { msgid: `native-${msgtype}`, aibotid: "bot-1", chattype: "single", from: { userid: "owner" }, msgtype, ...body },
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    const spy = store === "cacheImage" ? cacheImage : cacheMedia;
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ mimeType: mime }));
    expect(received[0]?.attachments).toHaveLength(1);
  });

  it("applies the 50MB inbound cap to file messages routed to the media store", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const cacheMedia = vi.fn();
    host.files = { stage: vi.fn() };
    host.media = { cacheImage: vi.fn(), cacheMedia, getCachedImage: vi.fn(async () => null), resolveMediaUrl: () => null } as never;
    const client = new FakeClient();
    client.downloadFile.mockImplementationOnce(async () => ({
      buffer: Buffer.alloc(50 * 1024 * 1024 + 1),
      filename: "big.mp4",
    }));
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((e) => received.push(e));

    await im.init();
    client.emit("message.file", {
      body: { msgid: "big-av", aibotid: "bot-1", chattype: "single", from: { userid: "owner" }, msgtype: "file", file: { url: "https://example.invalid/f" } },
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    expect(cacheMedia).not.toHaveBeenCalled();
    expect(received[0]?.unsupported).toEqual([{ type: "file:oversize", label: "文件超过大小上限：big.mp4" }]);
  });

  it("routes an inbound image file message to the media store as a staged image", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const stage = vi.fn();
    const cacheImage = vi.fn(async () => ({ absPath: "/blobs/p.png", url: "cindy-media://blobs/p.png", discard: vi.fn(async () => {}) }));
    host.files = { stage };
    host.media = { cacheImage, getCachedImage: vi.fn(async () => null), resolveMediaUrl: () => null } as never;
    const client = new FakeClient();
    client.downloadFile.mockImplementationOnce(async () => ({ buffer: Buffer.from("p"), filename: "scan.PNG" }));
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.file", {
      body: {
        msgid: "img-file",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "file",
        file: { url: "https://example.invalid/file" },
      },
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    expect(stage).not.toHaveBeenCalled();
    expect(cacheImage).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "image/png", staging: true }));
    expect(received[0]?.attachments).toEqual([expect.objectContaining({ kind: "image", originalName: "scan.PNG" })]);
  });

  it.each([
    { name: "clip.mp4", accepted: true },
    { name: "clip.mkv", accepted: false },
  ])("routes an inbound $name file message to the media store only", async ({ name, accepted }) => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const stage = vi.fn();
    const cacheMedia = vi.fn(async ({ mimeType }: { mimeType: string }) => {
      if (!accepted) throw new Error("unsupported mime type");
      return { absPath: "/blobs/v.mp4", url: "cindy-media://blobs/v.mp4", mimeType, discard: vi.fn(async () => {}) };
    });
    host.files = { stage };
    host.media = {
      cacheImage: vi.fn(),
      cacheMedia,
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: () => null,
    } as never;
    const client = new FakeClient();
    client.downloadFile.mockImplementationOnce(async () => ({ buffer: Buffer.from("v"), filename: name }));
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.file", {
      body: {
        msgid: `av-file-${name}`,
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "file",
        file: { url: "https://example.invalid/file" },
      },
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    expect(stage).not.toHaveBeenCalled();
    expect(cacheMedia).toHaveBeenCalledTimes(1);
    if (accepted) {
      expect(received[0]?.attachments).toEqual([
        { kind: "file", absPath: "/blobs/v.mp4", originalName: name, mimeType: "video/mp4", url: "cindy-media://blobs/v.mp4" },
      ]);
    } else {
      expect(received[0]?.attachments).toEqual([]);
      expect(received[0]?.unsupported).toEqual([
        { type: "file:unsupported-media", label: `媒体格式暂不支持：${name}` },
      ]);
    }
  });

  it.each([
    {
      label: "multi-byte name over 255 bytes",
      filename: `${"报".repeat(83)}aa.png_backup`,
      expectedName: `${"报".repeat(83)}aa.png`,
    },
    {
      label: "ASCII name over 160 chars with long suffix",
      filename: `${"a".repeat(156)}.png12345678901234567`,
      expectedName: `${"a".repeat(156)}.png`,
    },
  ])("classifies an inbound file ($label) from the pre-truncation filename", async ({ filename, expectedName }) => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const stage = vi.fn(async ({ fileName }: { fileName: string }) => ({
      absPath: `/staging/${fileName}`,
      discard: vi.fn(async () => {}),
    }));
    const cacheImage = vi.fn(async () => {
      throw new Error("not an image");
    });
    const cacheMedia = vi.fn();
    host.files = { stage };
    host.media = {
      cacheImage,
      cacheMedia,
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: () => null,
    } as never;
    const client = new FakeClient();
    client.downloadFile.mockImplementationOnce(async () => ({ buffer: Buffer.from("plain-text"), filename }));
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.file", {
      body: {
        msgid: `long-non-image-${expectedName.length}`,
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "file",
        file: { url: "https://example.invalid/file" },
      },
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    expect(cacheImage).not.toHaveBeenCalled();
    expect(cacheMedia).not.toHaveBeenCalled();
    expect(stage).toHaveBeenCalledWith({
      integration: "wecom",
      buffer: Buffer.from("plain-text"),
      fileName: expectedName,
    });
    expect(received[0]?.unsupported).toEqual([]);
    expect(received[0]?.attachments).toEqual([
      expect.objectContaining({
        kind: "file",
        originalName: expectedName,
        mimeType: "application/octet-stream",
      }),
    ]);
  });

  it("uses fallback media MIME for inbound video and image when truncation creates a fake extension", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const videoName = `${"报".repeat(83)}aa.mp3_backup`;
    const imageName = `${"报".repeat(83)}aa.png_backup`;
    const cacheMedia = vi.fn(async ({ mimeType }: { mimeType: string }) => ({
      absPath: "/blobs/video.mp4",
      url: "cindy-media://blobs/video.mp4",
      mimeType,
      discard: vi.fn(async () => {}),
    }));
    const cacheImage = vi.fn(async ({ mimeType }: { mimeType: string }) => ({
      absPath: "/blobs/image.jpg",
      url: "cindy-media://blobs/image.jpg",
      mimeType,
      discard: vi.fn(async () => {}),
    }));
    host.media = {
      cacheImage,
      cacheMedia,
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: () => null,
    } as never;
    const client = new FakeClient();
    client.downloadFile
      .mockResolvedValueOnce({ buffer: Buffer.from("video"), filename: videoName })
      .mockResolvedValueOnce({ buffer: Buffer.from("image"), filename: imageName });
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.video", {
      body: {
        msgid: "long-fake-video-ext",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "video",
        video: { url: "https://example.invalid/video" },
      },
    });
    client.emit("message.image", {
      body: {
        msgid: "long-fake-image-ext",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "image",
        image: { url: "https://example.invalid/image" },
      },
    });
    await vi.waitFor(() => expect(received).toHaveLength(2));

    expect(cacheMedia).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "video/mp4" }));
    expect(cacheImage).toHaveBeenCalledWith(expect.objectContaining({ mimeType: "image/jpeg" }));
  });

  it("does not download an inbound image when host.media is missing", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    host.files = { stage: vi.fn() };
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.image", {
      body: {
        msgid: "no-media-image",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "image",
        image: { url: "https://example.invalid/image" },
      },
    });
    await vi.waitFor(() => expect(received).toHaveLength(1));

    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(host.files.stage).not.toHaveBeenCalled();
    expect(received[0]?.attachments).toEqual([]);
    expect(received[0]?.unsupported).toEqual([
      { type: "image:download-failed", label: "图片下载失败" },
    ]);
  });

  it("does not cache an inbound video after the transport generation changes", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    const download = deferred<Awaited<ReturnType<FakeClient["downloadFile"]>>>();
    client.downloadFile.mockImplementationOnce(() => download.promise);
    const cacheMedia = vi.fn(async () => ({
      absPath: "C:\\managed\\clip.mp4",
      url: `cindy-media://blobs/${"a".repeat(64)}.mp4`,
      mimeType: "video/mp4",
    }));
    host.media = {
      cacheImage: vi.fn(),
      cacheMedia,
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: vi.fn(() => null),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await im.init();
    client.emit("message.video", {
      body: {
        msgid: "stale-video",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "video",
        video: { url: "https://example.invalid/video" },
      },
    });
    await vi.waitFor(() => expect(client.downloadFile).toHaveBeenCalledOnce());

    await im.dispose();
    download.resolve({ buffer: Buffer.from("video"), filename: "clip.mp4" });
    await flush();
    await flush();

    expect(cacheMedia).not.toHaveBeenCalled();
  });

  it("does not stage inbound media after the owning account boundary closes", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const accountToken = { id: 1 };
    let accountActive = true;
    host.accountScope = {
      capture: () => (accountActive ? accountToken : null),
      isCurrent: (token) => accountActive && token === accountToken,
      run: async (_token, operation) => operation(),
    };
    const client = new FakeClient();
    const cacheMedia = vi.fn(async () => ({
      absPath: "C:\\managed\\clip.mp4",
      url: `cindy-media://blobs/${"a".repeat(64)}.mp4`,
      mimeType: "video/mp4",
    }));
    host.media = {
      cacheImage: vi.fn(),
      cacheMedia,
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: vi.fn(() => null),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });

    await im.init();
    accountActive = false;
    client.emit("message.video", {
      body: {
        msgid: "closed-account-video",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "video",
        video: { url: "https://example.invalid/video" },
      },
    });
    await flush();

    expect(client.downloadFile).not.toHaveBeenCalled();
    expect(cacheMedia).not.toHaveBeenCalled();
  });

  it("discards video staging when the owning account closes during the write", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const accountToken = { id: 1 };
    let accountActive = true;
    host.accountScope = {
      capture: () => (accountActive ? accountToken : null),
      isCurrent: (token) => accountActive && token === accountToken,
      run: async (_token, operation) => operation(),
    };
    const client = new FakeClient();
    client.downloadFile.mockResolvedValueOnce({
      buffer: Buffer.from("video"),
      filename: "clip.mp4",
    });
    const staged = deferred<{
      absPath: string;
      url: string;
      mimeType: string;
      discard: () => Promise<void>;
    }>();
    const discard = vi.fn(async () => {});
    const cacheMedia = vi.fn(() => staged.promise);
    host.media = {
      cacheImage: vi.fn(),
      cacheMedia,
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: vi.fn(() => null),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.video", {
      body: {
        msgid: "stale-staged-video",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "video",
        video: { url: "https://example.invalid/video" },
      },
    });
    await vi.waitFor(() => expect(cacheMedia).toHaveBeenCalledOnce());

    accountActive = false;
    staged.resolve({
      absPath: "C:\\managed\\clip.mp4",
      url: `cindy-media://blobs/${"a".repeat(64)}.mp4`,
      mimeType: "video/mp4",
      discard,
    });
    await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());

    expect(received).toEqual([]);
  });

  it("routes inbound video bytes through the host media ledger", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner");
    const client = new FakeClient();
    client.downloadFile.mockResolvedValueOnce({
      buffer: Buffer.from("video"),
      filename: "clip.mp4",
    });
    const cacheMedia = vi.fn(async () => ({
      absPath: "C:\\managed\\clip.mp4",
      url: `cindy-media://blobs/${"a".repeat(64)}.mp4`,
      mimeType: "video/mp4",
    }));
    host.media = {
      cacheImage: vi.fn(),
      cacheMedia,
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: vi.fn(() => null),
    };
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    im.onMessage((event) => received.push(event));

    await im.init();
    client.emit("message.video", {
      body: {
        msgid: "video-1",
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: "owner" },
        msgtype: "video",
        video: { url: "https://example.invalid/video" },
      },
    });
    await flush();
    await flush();

    expect(cacheMedia).toHaveBeenCalledWith({
      integration: "wecom",
      token: "video-1:video",
      buffer: Buffer.from("video"),
      mimeType: "video/mp4",
    });
    expect(received[0]?.attachments).toEqual([
      {
        kind: "file",
        absPath: "C:\\managed\\clip.mp4",
        originalName: "clip.mp4",
        mimeType: "video/mp4",
        url: `cindy-media://blobs/${"a".repeat(64)}.mp4`,
      },
    ]);
  });

  it("keeps a prefixed, IPC-less instance on its own credential keys and off the settings channels", async () => {
    const { host, secrets, broadcasts, ipcHandlers } = createHost();
    secrets.clear();
    secrets.set("bot-im-abc-wecom-bot-id", "bot-2");
    secrets.set("bot-im-abc-wecom-bot-secret", "secret-2");
    const client = new FakeClient();
    const im = new WecomIM(host, {
      clientFactory: () => client as never,
      secretKeyPrefix: "bot-im-abc-",
      ipc: false,
    });
    im.registerIpc();
    expect(ipcHandlers.size).toBe(0);
    await im.init();
    expect(im.getStatus()).toEqual({ kind: "connected", appId: "bot-2" });
    expect(broadcasts).toEqual([]);
    const state = await im.setConfig({ botId: "bot-3", secret: "secret-3" });
    expect(state.botId).toBe("bot-3");
    expect(secrets.get("bot-im-abc-wecom-bot-id")).toBe("bot-3");
    expect(secrets.has("wecom-bot-id")).toBe(false);
    await im.clearCredentials();
    expect([...secrets.keys()]).toEqual([]);
    expect(im.getStatus()).toEqual({ kind: "idle" });
    expect(broadcasts).toEqual([]);
  });

  it("streams text via replyStream and lets commitFinal reuse the same stream bubble", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();

    const inboundReceived = new Promise<void>((resolve) => {
      im.onMessage(() => resolve());
    });
    const frame = {
      headers: { req_id: "req-stream-1" },
      body: {
        msgid: "msg-stream-1",
        chattype: "single",
        from: { userid: "owner-1" },
        msgtype: "text",
        text: { content: "hi" },
      },
    };
    client.emit("message.text", frame);
    await inboundReceived;

    const stream = await im.startStreamingText("owner-1");
    expect(stream).not.toBeNull();
    stream!.replace("hello partial");
    await vi.waitFor(() => {
      expect(client.replyStream.mock.calls.length).toBeGreaterThanOrEqual(1);
    });
    stream!.close();
    await im.commitFinal({
      userId: "owner-1",
      text: "final answer",
      terminal: "done",
      progressMessageId: stream!.messageId,
    });

    const finishedCall = client.replyStream.mock.calls.find((call) => call[3] === true);
    expect(finishedCall).toBeDefined();
    expect(finishedCall![1]).toBe(stream!.messageId);
    expect(finishedCall![2]).toBe("final answer");
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it("leaves the next input frame for its own turn when a stream resumes", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();
    const receive = async (id: string) => {
      const received = new Promise<void>((resolve) => {
        const unsubscribe = im.onMessage(() => {
          unsubscribe();
          resolve();
        });
      });
      client.emit("message.text", {
        headers: { req_id: id },
        body: {
          msgid: id,
          chattype: "single",
          from: { userid: "owner-1" },
          msgtype: "text",
          text: { content: id },
        },
      });
      await received;
    };
    await receive("first");
    const turn = im.beginOutboundTurn("owner-1");
    const first = await im.startStreamingText("owner-1", undefined, { turn });
    first.close();
    await receive("queued");
    const resumed = await im.startStreamingText("owner-1", undefined, { turn });
    await resumed.finalize("resumed answer");
    expect(client.replyStream.mock.calls.map(([frame]) => frame)).toEqual([
      expect.objectContaining({ headers: { req_id: "first" } }),
    ]);
    expect(client.sendMessage).toHaveBeenCalledWith("owner-1", {
      msgtype: "markdown", markdown: { content: "resumed answer" },
    });
    im.endOutboundTurn(turn);

    const next = im.beginOutboundTurn("owner-1");
    await im.startStreamingText("owner-1", undefined, { turn: next });
    expect(client.replyStream.mock.calls.map(([frame]) => frame)).toEqual([
      expect.objectContaining({ headers: { req_id: "first" } }),
      expect.objectContaining({ headers: { req_id: "queued" } }),
    ]);
    im.endOutboundTurn(next);
    await im.dispose();
  });

  it("sends the updated question as markdown and rejects a retired card action", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();
    const onAction = vi.fn();
    im.onCardAction(onAction);
    const { messageId } = await im.sendInteractiveCard("owner-1", {
      body: "Pick one", buttons: [{ id: "first", label: "First" }],
    });
    const body = "Answer recorded. Reply Q12345678 OK to submit.";
    await im.updateInteractiveCard(messageId, {
      body, buttons: [{ id: "submit", label: "Submit" }],
    });
    expect(client.sendMessage).toHaveBeenLastCalledWith("owner-1", {
      msgtype: "markdown", markdown: { content: body },
    });

    client.emit("event.template_card_event", {
      headers: { req_id: "stale-click" },
      body: {
        msgid: "stale-click",
        from: { userid: "owner-1" },
        chattype: "single",
        event: { task_id: messageId, event_key: "btn:0" },
      },
    });
    expect(onAction).not.toHaveBeenCalled();
  });

  it("keeps group approval context in the owner DM card and Markdown receipt", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();
    expect(im.routesOwnerDmCard(encodeWecomGroupLane("group-1"))).toBe(true);
    expect(im.routesOwnerDmCard("owner-1")).toBe(false);
    const body = "From group-1: review the deployment";
    const note = "A group task needs your approval";
    const { messageId } = await im.sendInteractiveCard(
      encodeWecomGroupLane("group-1"),
      { title: "Approve deployment", body, buttons: [{ id: "allow", label: "Allow" }] },
      { deliverToOwnerDm: true, ownerDmNote: note },
    );
    expect(client.sendMessage).toHaveBeenNthCalledWith(1, "owner-1", expect.objectContaining({
      template_card: expect.objectContaining({ sub_title_text: note + "\n\n" + body }),
    }));
    await im.updateInteractiveCard(messageId, { body: body + "\n\nApproved in Cindy", buttons: [] });
    expect(client.sendMessage).toHaveBeenNthCalledWith(2, "owner-1", {
      msgtype: "markdown", markdown: { content: note + "\n\n" + body + "\n\nApproved in Cindy" },
    });
    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    await im.dispose();
  });

  it.each([
    { name: "one message", full: "echo **a** " + "x".repeat(1000), kinds: ["markdown", "template_card"] },
    { name: "a file", full: "```\n" + "**a**\n".repeat(200) + "```", kinds: ["markdown", "file", "template_card"] },
  ])("企业微信授权卡片原样显示命令: sends the complete command as $name before the card", async ({ full, kinds }) => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();
    const sent: string[] = [];
    client.sendMessage.mockImplementation(async (...args: unknown[]) => {
      sent.push((args[1] as { msgtype: string }).msgtype);
      return {};
    });
    client.sendMediaMessage.mockImplementation(async (...args: unknown[]) => {
      expect(args[0]).toBe("owner-1");
      sent.push(args[1] as string);
      return {};
    });
    const text = full.slice(0, 800) + "…";
    const body = "Params\n```\n" + text + "\n```";
    const spec = {
      title: "Approve", body, buttons: [{ id: "allow", label: "Allow" }], verbatim: { text, full },
    };
    const { messageId } = await im.sendInteractiveCard(encodeWecomGroupLane("group-1"), spec, { deliverToOwnerDm: true });
    expect(sent).toEqual(kinds);
    if (kinds.includes("file")) {
      expect(client.uploadMedia.mock.calls[0]?.[0].toString("utf8")).toBe(full);
    } else {
      expect(client.sendMessage).toHaveBeenNthCalledWith(1, "owner-1", {
        msgtype: "markdown", markdown: { content: `[${messageId.slice(-4).toUpperCase()}]\nParams\n\`\`\`\n${full}\n\`\`\`` },
      });
    }
    expect(messageId).toBeTruthy();
    await im.dispose();
  });

  it.each([
    { name: "messages", head: "x".repeat(1000) },
    { name: "files", head: "```" + "x".repeat(1000) },
  ])("企业微信授权卡片原样显示命令: gives interleaved $name and their cards the same reference", async ({ head }) => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const markdowns: string[] = [];
    const titles: string[] = [];
    client.sendMessage.mockImplementation(async (...args: unknown[]) => {
      const message = args[1] as { markdown?: { content: string }; template_card?: { main_title: { title: string } } };
      if (message.template_card) titles.push(message.template_card.main_title.title);
      if (message.markdown && markdowns.push(message.markdown.content) === 1) await held;
      return {};
    });
    const send = (name: string) => im.sendInteractiveCard(encodeWecomGroupLane("group-1"), {
      title: name, body: "Params\n```\n" + head.slice(0, 800) + "…\n```",
      buttons: [{ id: "allow", label: "Allow" }], verbatim: { text: head.slice(0, 800) + "…", full: head + name },
    }, { deliverToOwnerDm: true });
    const first = send("A");
    await send("B");
    release();
    await first;
    expect(titles.map((title) => title.slice(-1))).toEqual(["B", "A"]);
    for (const title of titles) {
      const reference = /^\[([0-9A-F]{4})\] /.exec(title)![1];
      const file = client.uploadMedia.mock.calls.find(([, options]) => options.filename === `cindy-approval-${reference}.txt`);
      const markdown = markdowns.find((text) => text.startsWith(`[${reference}]\n`));
      expect(file?.[0].toString("utf8") ?? markdown).toContain(`x${title.slice(-1)}`);
    }
    await im.dispose();
  });

  it("企业微信授权卡片原样显示命令: withholds the card when the complete command cannot be sent", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();
    client.uploadMedia.mockRejectedValueOnce(new Error("upload failed"));
    const full = "```" + "x".repeat(1000);
    const spec = {
      title: "Approve", body: "```\n" + full + "\n```", buttons: [{ id: "allow", label: "Allow" }],
      verbatim: { text: full, full },
    };
    await expect(im.sendInteractiveCard("owner-1", spec)).rejects.toThrow("upload failed");
    expect(client.sendMessage).not.toHaveBeenCalled();
    await im.dispose();
  });

  it("企业微信授权卡片原样显示命令: keeps the command unchanged after the decision", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();
    const handled = new Promise<void>((resolve) => { im.onCardAction(() => resolve()); });
    const text = "cat <<E\n```\n**a**\nE";
    const body = "Params\n```\n" + text + "\n```";
    const { messageId } = await im.sendInteractiveCard("owner-1", {
      title: "Approve", body, buttons: [{ id: "allow", label: "Allow" }], verbatim: { text, full: text },
    });
    client.emit("event.template_card_event", {
      headers: { req_id: "allow" },
      body: {
        msgid: "allow", from: { userid: "owner-1" }, chattype: "single",
        event: { task_id: messageId, event_key: "btn:0" },
      },
    });
    await handled;
    await im.updateInteractiveCard(messageId, { title: "Approve", body: body + "\n\n**Allowed**", buttons: [] });
    expect(client.updateTemplateCard).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      sub_title_text: "Params\n" + text + "\n\nAllowed",
    }));
    await im.dispose();
  });

  it("handles interactive template cards, pagination, actor authorization, and in-place updates", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, { clientFactory: () => client as never });
    await im.init();

    const actions: Array<{ buttonId: string; actorId?: string }> = [];
    im.onCardAction((event) => {
      actions.push({ buttonId: event.buttonId, actorId: event.actorId });
    });

    const buttons = Array.from({ length: 7 }, (_, i) => ({
      id: `opt_${i + 1}`,
      label: `Option ${i + 1}`,
    }));
    const sent = await im.sendInteractiveCard("owner-1", {
      title: "Pick one",
      body: "Choose an option",
      buttons,
    });
    expect(sent).not.toBeNull();
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    const sentCard = (client.sendMessage.mock.calls[0] as unknown as [string, { template_card: { task_id: string; button_list: Array<{ key: string }> } }])[1].template_card;

    client.emit("event.template_card_event", {
      headers: { req_id: "req-unauth" },
      body: {
        msgid: "ev-card-unauth",
        from: { userid: "stranger-9" },
        chattype: "single",
        event: {
          task_id: sentCard.task_id,
          event_key: sentCard.button_list[0]!.key,
        },
      },
    });
    expect(actions).toHaveLength(0);

    const nextPageKey = sentCard.button_list[sentCard.button_list.length - 1]!.key;
    client.emit("event.template_card_event", {
      headers: { req_id: "req-page-1" },
      body: {
        msgid: "ev-card-page-1",
        from: { userid: "owner-1" },
        chattype: "single",
        event: {
          task_id: sentCard.task_id,
          event_key: nextPageKey,
        },
      },
    });
    await vi.waitFor(() => {
      expect(client.updateTemplateCard).toHaveBeenCalledTimes(1);
    });
    expect(actions).toHaveLength(0);

    const page2Card = (client.updateTemplateCard.mock.calls[0] as unknown as [unknown, { button_list: Array<{ key: string }> }])[1];
    client.emit("event.template_card_event", {
      headers: { req_id: "req-pick" },
      body: {
        msgid: "ev-card-pick",
        from: { userid: "owner-1" },
        chattype: "single",
        event: {
          task_id: sentCard.task_id,
          event_key: page2Card.button_list[0]!.key,
        },
      },
    });
    expect(actions).toEqual([{ buttonId: "opt_5", actorId: "owner-1" }]);

    await im.updateInteractiveCard(sent!.messageId, {
      title: "Pick one",
      body: "✅ Selected Option 5",
      buttons: [],
    });
    expect(client.updateTemplateCard).toHaveBeenCalledTimes(2);
  });

  it("downloads quoted image attachments into inbound attachments", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    host.media = {
      cacheImage: vi.fn(async () => ({
        url: "cindy-media://blobs/quoted.png",
        absPath: "/tmp/quoted.png",
        mimeType: "image/png",
      })),
      getCachedImage: vi.fn(async () => null),
      resolveMediaUrl: vi.fn(() => null),
    };
    const client = new FakeClient();
    client.downloadFile.mockResolvedValueOnce({
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      filename: "quoted.png",
    });
    const im = new WecomIM(host, { clientFactory: () => client as never });
    const received: IMMessageEvent[] = [];
    const gotMessage = new Promise<void>((resolve) => {
      im.onMessage((ev) => {
        received.push(ev);
        resolve();
      });
    });
    await im.init();

    client.emit("message.text", {
      headers: { req_id: "req-quote-img" },
      body: {
        msgid: "msg-q-1",
        chattype: "single",
        from: { userid: "owner-1" },
        msgtype: "text",
        text: { content: "分析这张引用图" },
        quote: {
          msgtype: "image",
          image: { url: "https://example.invalid/q.png", aeskey: "aes-1" },
        },
      },
    });
    await gotMessage;

    expect(received).toHaveLength(1);
    expect(client.downloadFile).toHaveBeenCalledWith("https://example.invalid/q.png", "aes-1");
    expect(received[0]!.attachments).toHaveLength(1);
    expect(received[0]!.attachments[0]?.kind).toBe("image");
    expect(received[0]!.replyContext?.attachmentCount).toBe(1);
  });

  it("replies with welcome message on event.enter_chat and announces lifecycle when enabled", async () => {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const client = new FakeClient();
    const im = new WecomIM(host, {
      clientFactory: () => client as never,
      shouldAnnounceLifecycle: () => true,
    });
    await im.init();
    await vi.waitFor(() => {
      expect(client.sendMessage).toHaveBeenCalledWith(
        "owner-1",
        expect.objectContaining({ msgtype: "markdown" }),
      );
    });

    client.emit("event.enter_chat", {
      headers: { req_id: "req-enter-1" },
      body: {
        chattype: "single",
        from: { userid: "owner-1" },
      },
    });
    await vi.waitFor(() => {
      expect(client.replyWelcome).toHaveBeenCalledTimes(1);
    });

    await im.dispose();
    expect(client.sendMessage).toHaveBeenCalledTimes(2);
  });
});

it("guards saves and reconnects until the previous socket proves closed", async () => {
  const { host, secrets, ipcHandlers } = createHost();
  const closing = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const calls: string[] = [];
  const im = new WecomIM(host, {
    clientFactory: () => Object.assign(new FakeClient(), {
      async disconnectAndWait() {
        stopped.resolve();
        await closing.promise;
      },
    }) as never,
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
    await expect(im.setConfig({ botId: "taken", secret: "test" })).rejects.toThrow();
    expect(secrets.get("wecom-bot-id")).toBe("bot-1");
    const saving = im.setConfig({ botId: "next", secret: "test" });
    await stopped.promise;
    expect(calls).toEqual(["reserve:bot-1", "closed:bot-1", "reserve:next"]);
    closing.resolve();
    await saving;
    await ipcHandlers.get("wecomBot:reconnect")!();
    await im.clearCredentials();
    expect(calls.slice(3)).toEqual(["closed:next", "reserve:next", "closed:next", "reserve:null", "closed:null"]);
  } finally {
    closing.resolve();
    await im.dispose(true);
  }
});

describe("WecomIM passive reply ack timeout handling", () => {
  function inboundTextFrame(reqId: string, userId = "owner-1") {
    return {
      cmd: "aibot_msg_callback",
      headers: { req_id: reqId },
      body: {
        msgid: `msg-${reqId}`,
        aibotid: "bot-1",
        chattype: "single",
        from: { userid: userId },
        msgtype: "text",
        text: { content: "hello" },
      },
    };
  }

  async function setupConnectedWecom(client: FakeClient) {
    const { host, secrets } = createHost();
    secrets.set("wecom-owner-user-id", "owner-1");
    const im = new WecomIM(host, {
      clientFactory: () => client as never,
      ipc: false,
    });
    let onInbound: (() => void) | null = null;
    im.onMessage(async () => {
      onInbound?.();
    });
    await im.init();
    const deliverInbound = async (reqId: string, userId = "owner-1") => {
      const frame = inboundTextFrame(reqId, userId);
      const arrived = new Promise<void>((resolve) => {
        onInbound = resolve;
      });
      client.emit("message.text", frame);
      await arrived;
      onInbound = null;
      return frame;
    };
    return { im, deliverInbound };
  }

  it("retries once with the same frame and streamId on slow ack without duplicating via active send (streaming and plain)", async () => {
    const client = new FakeClient();
    const { im, deliverInbound } = await setupConnectedWecom(client);
    try {
      const streamFrame = await deliverInbound("req-stream-slow");

      const handle = await im.startStreamingText("owner-1", "思考中…");
      client.replyStream.mockClear();
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-stream-slow"))
        .mockResolvedValueOnce({});

      await im.commitFinal({
        userId: "owner-1",
        text: "Final streamed answer",
        terminal: "done",
        progressMessageId: handle.messageId,
      });

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.replyStream.mock.calls[0]).toEqual(client.replyStream.mock.calls[1]);
      expect(client.replyStream.mock.calls[0]?.[0]).toBe(streamFrame);
      expect(client.replyStream.mock.calls[0]?.[1]).toBe(handle.messageId);
      expect(client.replyStream.mock.calls[0]?.[3]).toBe(true);
      expect(client.sendMessage).not.toHaveBeenCalled();

      client.replyStream.mockReset();
      const plainFrame = await deliverInbound("req-plain-slow");
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-plain-slow"))
        .mockResolvedValueOnce({});

      await im.sendMarkdownText("owner-1", "Plain slow ack answer");

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.replyStream.mock.calls[0]).toEqual(client.replyStream.mock.calls[1]);
      expect(client.replyStream.mock.calls[0]?.[0]).toBe(plainFrame);
      expect(client.replyStream.mock.calls[0]?.[3]).toBe(true);
      expect(client.sendMessage).not.toHaveBeenCalled();
    } finally {
      await im.dispose();
    }
  });

  it("settles the retry when a late ack for the first passive attempt arrives on the same req_id (streaming and plain)", async () => {
    const createAckQueue = () => {
      const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
      const sent: Array<{ reqId: string; streamId: string; content: string; finish: boolean }> = [];
      const replyStream = vi.fn((frame: { headers?: { req_id?: string } }, streamId: string, content: string, finish: boolean) => {
        const reqId = frame.headers?.req_id ?? "";
        sent.push({ reqId, streamId, content, finish });
        if (!finish) return Promise.resolve({});
        return new Promise((resolve, reject) => {
          pending.set(reqId, { resolve, reject });
        });
      });
      const timeoutCurrent = (reqId: string) => {
        const entry = pending.get(reqId);
        if (!entry) throw new Error(`no pending ack for ${reqId}`);
        pending.delete(reqId);
        entry.reject(new Error(`Reply ack timeout (5000ms) for reqId: ${reqId}`));
      };
      const deliverLateAck = (reqId: string) => {
        const entry = pending.get(reqId);
        if (!entry) throw new Error(`no pending ack for ${reqId}`);
        pending.delete(reqId);
        entry.resolve({ headers: { req_id: reqId }, errcode: 0, errmsg: "ok" });
      };
      return { replyStream, sent, pending, timeoutCurrent, deliverLateAck };
    };

    const client = new FakeClient();
    const queue = createAckQueue();
    client.replyStream.mockImplementation(queue.replyStream as never);
    const { im, deliverInbound } = await setupConnectedWecom(client);
    try {
      await deliverInbound("req-late-ack-stream");
      const handle = await im.startStreamingText("owner-1", "思考中…");
      queue.sent.length = 0;

      const streamDone = im.commitFinal({
        userId: "owner-1",
        text: "Late ack settles stream retry",
        terminal: "done",
        progressMessageId: handle.messageId,
      });
      await vi.waitFor(() => {
        expect(queue.sent).toHaveLength(1);
        expect(queue.pending.has("req-late-ack-stream")).toBe(true);
      });
      queue.timeoutCurrent("req-late-ack-stream");
      await vi.waitFor(() => {
        expect(queue.sent).toHaveLength(2);
        expect(queue.pending.has("req-late-ack-stream")).toBe(true);
      });
      queue.deliverLateAck("req-late-ack-stream");
      await streamDone;

      expect(queue.sent[0]).toEqual(queue.sent[1]);
      expect(queue.sent[0]?.reqId).toBe("req-late-ack-stream");
      expect(queue.sent[0]?.streamId).toBe(handle.messageId);
      expect(client.sendMessage).not.toHaveBeenCalled();

      queue.sent.length = 0;
      await deliverInbound("req-late-ack-plain");
      const plainDone = im.sendMarkdownText("owner-1", "Late ack settles plain retry");
      await vi.waitFor(() => {
        expect(queue.sent).toHaveLength(1);
        expect(queue.pending.has("req-late-ack-plain")).toBe(true);
      });
      queue.timeoutCurrent("req-late-ack-plain");
      await vi.waitFor(() => {
        expect(queue.sent).toHaveLength(2);
        expect(queue.pending.has("req-late-ack-plain")).toBe(true);
      });
      queue.deliverLateAck("req-late-ack-plain");
      await plainDone;

      expect(queue.sent[0]).toEqual(queue.sent[1]);
      expect(queue.sent[0]?.reqId).toBe("req-late-ack-plain");
      expect(client.sendMessage).not.toHaveBeenCalled();
    } finally {
      await im.dispose();
    }
  });

  it("falls back to active send when the timeout retry is rejected late or times out again (streaming and plain)", async () => {
    const client = new FakeClient();
    const { im, deliverInbound } = await setupConnectedWecom(client);
    try {
      await deliverInbound("req-stream-late-reject");
      const handle = await im.startStreamingText("owner-1", "思考中…");
      client.replyStream.mockClear();
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-stream-late-reject"))
        .mockRejectedValueOnce({ headers: { req_id: "req-stream-late-reject" }, errcode: 40008, errmsg: "rejected" });

      await im.commitFinal({
        userId: "owner-1",
        text: "Stream late reject fallback",
        terminal: "done",
        progressMessageId: handle.messageId,
      });

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.replyStream.mock.calls[0]?.[1]).toBe(client.replyStream.mock.calls[1]?.[1]);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).toHaveBeenCalledWith("owner-1", {
        msgtype: "markdown",
        markdown: { content: "Stream late reject fallback" },
      });

      client.replyStream.mockReset();
      client.sendMessage.mockClear();
      await deliverInbound("req-plain-late-reject");
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-plain-late-reject"))
        .mockRejectedValueOnce(new Error("Reply ack error: reqId=req-plain-late-reject, errcode=40008, errmsg=rejected"));

      await im.sendMarkdownText("owner-1", "Plain late reject fallback");

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).toHaveBeenCalledWith("owner-1", {
        msgtype: "markdown",
        markdown: { content: "Plain late reject fallback" },
      });

      client.replyStream.mockReset();
      client.sendMessage.mockClear();
      await deliverInbound("req-stream-double-timeout");
      const handle2 = await im.startStreamingText("owner-1", "思考中…");
      client.replyStream.mockClear();
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-stream-double-timeout"))
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-stream-double-timeout"));

      await im.commitFinal({
        userId: "owner-1",
        text: "Stream double timeout fallback",
        terminal: "done",
        progressMessageId: handle2.messageId,
      });

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).toHaveBeenCalledWith("owner-1", {
        msgtype: "markdown",
        markdown: { content: "Stream double timeout fallback" },
      });

      client.replyStream.mockReset();
      client.sendMessage.mockClear();
      await deliverInbound("req-plain-double-timeout");
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-plain-double-timeout"))
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-plain-double-timeout"));

      await im.sendMarkdownText("owner-1", "Plain double timeout fallback");

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).toHaveBeenCalledWith("owner-1", {
        msgtype: "markdown",
        markdown: { content: "Plain double timeout fallback" },
      });
    } finally {
      await im.dispose();
    }
  });

  it("propagates the error to the caller when passive retry fails and active send also receives no ack (streaming and plain)", async () => {
    const client = new FakeClient();
    const { im, deliverInbound } = await setupConnectedWecom(client);
    try {
      await deliverInbound("req-stream-no-ack");
      const handle = await im.startStreamingText("owner-1", "思考中…");
      client.replyStream.mockClear();
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-stream-no-ack"))
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-stream-no-ack"));
      client.sendMessage.mockRejectedValueOnce(
        new Error("Reply ack timeout (5000ms) for reqId: send_msg_stream_no_ack"),
      );

      await expect(
        im.commitFinal({
          userId: "owner-1",
          text: "Stream no ack anywhere",
          terminal: "done",
          progressMessageId: handle.messageId,
        }),
      ).rejects.toThrow("Reply ack timeout (5000ms) for reqId: send_msg_stream_no_ack");

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);

      client.replyStream.mockReset();
      client.sendMessage.mockClear();
      await deliverInbound("req-plain-no-ack");
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-plain-no-ack"))
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-plain-no-ack"));
      client.sendMessage.mockRejectedValueOnce(
        new Error("Reply ack timeout (5000ms) for reqId: send_msg_plain_no_ack"),
      );

      await expect(im.sendMarkdownText("owner-1", "Plain no ack anywhere")).rejects.toThrow(
        "Reply ack timeout (5000ms) for reqId: send_msg_plain_no_ack",
      );

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
    } finally {
      await im.dispose();
    }
  });

  it("immediately falls back to active send when the first passive attempt is explicitly rejected by the server", async () => {
    const client = new FakeClient();
    const { im, deliverInbound } = await setupConnectedWecom(client);
    try {
      await deliverInbound("req-stream-reject");
      const handle = await im.startStreamingText("owner-1", "思考中…");
      client.replyStream.mockClear();
      client.replyStream.mockRejectedValueOnce({
        headers: { req_id: "req-stream-reject" },
        errcode: 40001,
        errmsg: "invalid frame",
      });

      await im.commitFinal({
        userId: "owner-1",
        text: "Stream fallback text",
        terminal: "done",
        progressMessageId: handle.messageId,
      });

      expect(client.replyStream).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).toHaveBeenCalledWith("owner-1", {
        msgtype: "markdown",
        markdown: { content: "Stream fallback text" },
      });

      client.replyStream.mockReset();
      client.sendMessage.mockClear();
      await deliverInbound("req-plain-reject");
      client.replyStream.mockRejectedValueOnce(
        new Error("Reply ack error: reqId=req-plain-reject, errcode=40001, errmsg=expired"),
      );

      await im.sendMarkdownText("owner-1", "Plain fallback text");

      expect(client.replyStream).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).toHaveBeenCalledTimes(1);
      expect(client.sendMessage).toHaveBeenCalledWith("owner-1", {
        msgtype: "markdown",
        markdown: { content: "Plain fallback text" },
      });
    } finally {
      await im.dispose();
    }
  });

  it("preserves chunk order without duplicating other chunks when chunk 0 falls back to active send or succeeds on retry (streaming and plain)", async () => {
    const client = new FakeClient();
    const { im, deliverInbound } = await setupConnectedWecom(client);
    const longText = [
      `CHUNK-0-${"a".repeat(5000)}`,
      `CHUNK-1-${"b".repeat(5000)}`,
      `CHUNK-2-${"c".repeat(5000)}`,
      `CHUNK-3-${"d".repeat(5000)}`,
    ].join("\n\n");
    const activeTexts = () =>
      client.sendMessage.mock.calls.map(
        (call) => ((call as unknown[])[1] as { markdown?: { content?: string } } | undefined)?.markdown?.content ?? "",
      );
    try {
      await deliverInbound("req-multi-stream-fallback");
      const handleFallback = await im.startStreamingText("owner-1", "思考中…");
      client.replyStream.mockClear();
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-multi-stream-fallback"))
        .mockRejectedValueOnce({ headers: { req_id: "req-multi-stream-fallback" }, errcode: 40008, errmsg: "rejected" });

      await im.commitFinal({
        userId: "owner-1",
        text: longText,
        terminal: "done",
        progressMessageId: handleFallback.messageId,
      });

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.replyStream.mock.calls[0]?.[2]).toContain("CHUNK-0-");
      const streamFallbackActive = activeTexts();
      expect(streamFallbackActive).toHaveLength(4);
      expect(streamFallbackActive[0]).toContain("CHUNK-0-");
      expect(streamFallbackActive[1]).toContain("CHUNK-1-");
      expect(streamFallbackActive[2]).toContain("CHUNK-2-");
      expect(streamFallbackActive[3]).toContain("CHUNK-3-");

      client.replyStream.mockReset();
      client.sendMessage.mockClear();
      await deliverInbound("req-multi-plain-fallback");
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-multi-plain-fallback"))
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-multi-plain-fallback"));

      await im.sendMarkdownText("owner-1", longText);

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.replyStream.mock.calls[0]?.[2]).toContain("CHUNK-0-");
      const plainFallbackActive = activeTexts();
      expect(plainFallbackActive).toHaveLength(4);
      expect(plainFallbackActive[0]).toContain("CHUNK-0-");
      expect(plainFallbackActive[1]).toContain("CHUNK-1-");
      expect(plainFallbackActive[2]).toContain("CHUNK-2-");
      expect(plainFallbackActive[3]).toContain("CHUNK-3-");

      client.replyStream.mockReset();
      client.sendMessage.mockClear();
      await deliverInbound("req-multi-stream-retry-ok");
      const handleRetryOk = await im.startStreamingText("owner-1", "思考中…");
      client.replyStream.mockClear();
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-multi-stream-retry-ok"))
        .mockResolvedValueOnce({});

      await im.commitFinal({
        userId: "owner-1",
        text: longText,
        terminal: "done",
        progressMessageId: handleRetryOk.messageId,
      });

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.replyStream.mock.calls[0]?.[2]).toContain("CHUNK-0-");
      const streamRetryOkActive = activeTexts();
      expect(streamRetryOkActive).toHaveLength(3);
      expect(streamRetryOkActive[0]).toContain("CHUNK-1-");
      expect(streamRetryOkActive[1]).toContain("CHUNK-2-");
      expect(streamRetryOkActive[2]).toContain("CHUNK-3-");
      expect(streamRetryOkActive.some((text) => text.includes("CHUNK-0-"))).toBe(false);

      client.replyStream.mockReset();
      client.sendMessage.mockClear();
      await deliverInbound("req-multi-plain-retry-ok");
      client.replyStream
        .mockRejectedValueOnce(new Error("Reply ack timeout (5000ms) for reqId: req-multi-plain-retry-ok"))
        .mockResolvedValueOnce({});

      await im.sendMarkdownText("owner-1", longText);

      expect(client.replyStream).toHaveBeenCalledTimes(2);
      expect(client.replyStream.mock.calls[0]?.[2]).toContain("CHUNK-0-");
      const plainRetryOkActive = activeTexts();
      expect(plainRetryOkActive).toHaveLength(3);
      expect(plainRetryOkActive[0]).toContain("CHUNK-1-");
      expect(plainRetryOkActive[1]).toContain("CHUNK-2-");
      expect(plainRetryOkActive[2]).toContain("CHUNK-3-");
      expect(plainRetryOkActive.some((text) => text.includes("CHUNK-0-"))).toBe(false);
    } finally {
      await im.dispose();
    }
  });
});
