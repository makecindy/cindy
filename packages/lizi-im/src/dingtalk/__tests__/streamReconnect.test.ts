import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { IMHost } from "../../types.js";
import { DingTalkIM, type DingTalkStreamClient } from "../index.js";

class FakeClient implements DingTalkStreamClient {
  connected = false;
  registered = false;
  config = { autoReconnect: true };

  registerCallbackListener(): DingTalkStreamClient {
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

  socketCallBackResponse(): void {}
}

function makeHost(): { host: IMHost; ipcHandlers: Map<string, (payload?: unknown) => unknown> } {
  const secrets = new Map([
    ["dingtalk-bot-app-key", "app-key"],
    ["dingtalk-bot-app-secret", "app-secret"],
    ["dingtalk-bot-owner-user-id", "owner-1"],
  ]);
  const ipcHandlers = new Map<string, (payload?: unknown) => unknown>();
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
      handle: (channel, handler) => {
        ipcHandlers.set(channel, handler);
      },
      broadcast: () => undefined,
    },
    paths: { feishuMediaDir: "/unused" },
    httpPostForm: async () => ({ status: 200, body: {} }),
  };
  return { host, ipcHandlers };
}

interface VisibleCard {
  flowStatus: string;
  msgContent: string;
}

interface CardWrite {
  token: string | null;
  content: string;
}

function fakeDingTalk() {
  const cards = new Map<string, VisibleCard>();
  const messages: string[] = [];
  const cardWrites: CardWrite[] = [];
  let tokens = 0;
  let holdNextReply = false;
  let releaseReply: (success: boolean) => void = () => {};
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    const json = (value: unknown) => new Response(JSON.stringify(value));
    const recordCardWrite = (content: string) => cardWrites.push({
      token: new Headers(init?.headers).get("x-acs-dingtalk-access-token"),
      content,
    });
    switch (url) {
      case "https://api.dingtalk.com/v1.0/oauth2/accessToken":
        return json({ accessToken: `token-${++tokens}`, expireIn: 7200 });
      case "https://api.dingtalk.com/v1.0/card/instances/createAndDeliver":
      case "https://api.dingtalk.com/v1.0/card/instances": {
        const { flowStatus, msgContent } = body.cardData.cardParamMap;
        cards.set(body.outTrackId, { flowStatus, msgContent });
        recordCardWrite(msgContent);
        if (!holdNextReply) return json({ success: true });
        holdNextReply = false;
        return new Response(new ReadableStream({
          start: (controller) => {
            releaseReply = (success) => {
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ success })));
              controller.close();
            };
          },
        }));
      }
      case "https://api.dingtalk.com/v1.0/card/streaming":
        cards.get(body.outTrackId)!.msgContent = body.content;
        recordCardWrite(body.content);
        return json({ success: true });
      case "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend": {
        const params = JSON.parse(body.msgParam);
        messages.push(params.text ?? params.content);
        return json({});
      }
      default:
        throw new Error(`unexpected URL: ${url}`);
    }
  });
  return {
    fetcher,
    cardWrites,
    holdNextCardReplyBody: () => {
      holdNextReply = true;
    },
    releaseCardReplyBody: (success = true) => releaseReply(success),
    visible: () => ({ cards: [...cards.values()].map((card) => ({ ...card })), messages: [...messages] }),
  };
}

function setup() {
  const dingtalk = fakeDingTalk();
  const clients: FakeClient[] = [];
  const { host, ipcHandlers } = makeHost();
  const im = new DingTalkIM(host, {
    fetcher: dingtalk.fetcher,
    clientFactory: () => {
      const client = new FakeClient();
      clients.push(client);
      return client;
    },
  });
  return { dingtalk, clients, im, ipcHandlers };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  { connection: "stays up", drops: false },
  { connection: "drops and automatically reconnects", drops: true },
])("finishes the answer in its streaming card when the connection $connection", async ({ drops }) => {
  const { dingtalk, clients, im } = setup();
  try {
    await im.init();
    const handle = await im.startStreamingText("owner-1");
    handle.append("Partial");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(dingtalk.visible()).toEqual({
      cards: [{ flowStatus: "2", msgContent: "Partial" }],
      messages: [],
    });

    if (drops) clients[0]!.disconnect();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(clients).toHaveLength(drops ? 2 : 1);
    expect(im.getStatus()).toEqual({ kind: "connected", appId: "app-key" });

    handle.close();
    await im.commitFinal({
      userId: "owner-1",
      text: "Partial, then complete.",
      terminal: "done",
      progressMessageId: handle.messageId,
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(dingtalk.visible()).toEqual({
      cards: [{ flowStatus: "3", msgContent: "Partial, then complete." }],
      messages: [],
    });
  } finally {
    await im.dispose();
  }
});

it("keeps a late write from the dropped connection out of the reconnected card", async () => {
  const { dingtalk, clients, im } = setup();
  try {
    await im.init();
    const handle = await im.startStreamingText("owner-1");
    dingtalk.holdNextCardReplyBody();
    handle.append("Old");
    await vi.advanceTimersByTimeAsync(1_000);

    clients[0]!.disconnect();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(clients).toHaveLength(2);
    handle.append(" and new");
    await vi.advanceTimersByTimeAsync(1_000);
    dingtalk.releaseCardReplyBody();
    await vi.advanceTimersByTimeAsync(0);

    expect(dingtalk.cardWrites.filter(({ token }) => token === "token-2")).toEqual([
      { token: "token-2", content: "Old and new" },
    ]);
    expect(dingtalk.visible()).toEqual({
      cards: [{ flowStatus: "2", msgContent: "Old and new" }],
      messages: [],
    });
  } finally {
    await im.dispose();
  }
});

it("drops a card that survived a reconnect once the credentials change", async () => {
  const { dingtalk, clients, im } = setup();
  try {
    await im.init();
    const handle = await im.startStreamingText("owner-1");
    clients[0]!.disconnect();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(clients).toHaveLength(2);
    handle.append("Old account");
    await vi.advanceTimersByTimeAsync(1_000);
    const oldCard = { flowStatus: "2", msgContent: "Old account" };
    expect(dingtalk.visible()).toEqual({ cards: [oldCard], messages: [] });

    handle.append(" pending");
    await im.saveCredentials({ appKey: "new-app-key", appSecret: "new-app-secret" });
    expect(im.getStatus()).toEqual({ kind: "connected", appId: "new-app-key" });
    handle.append(" late");
    handle.close();
    await im.commitFinal({
      userId: "owner-1",
      text: "New account answer",
      terminal: "done",
      progressMessageId: handle.messageId,
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(dingtalk.cardWrites.filter(({ token }) => token === "token-3")).toEqual([]);
    expect(dingtalk.visible()).toEqual({ cards: [oldCard], messages: ["New account answer"] });
  } finally {
    await im.dispose();
  }
});

it.each(["before", "after"])("keeps original card when creation settles %s reconnect", async when => {
  const { dingtalk, clients, im } = setup();
  try {
    await im.init();
    dingtalk.holdNextCardReplyBody();
    const creating = im.startStreamingText("owner-1", "start");
    await vi.advanceTimersByTimeAsync(0);
    expect(dingtalk.visible().cards).toHaveLength(1);
    if (when === "before") dingtalk.releaseCardReplyBody();
    await vi.advanceTimersByTimeAsync(0);
    clients[0]!.disconnect();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(clients).toHaveLength(2);
    expect(im.getStatus()).toEqual({ kind: "connected", appId: "app-key" });
    if (when === "after") dingtalk.releaseCardReplyBody();
    const handle = await creating;
    handle.append(" more");
    await vi.advanceTimersByTimeAsync(1_000);
    handle.close();
    await im.commitFinal({ userId: "owner-1", text: "final", terminal: "done", progressMessageId: handle.messageId });
    expect(dingtalk.visible()).toEqual({ cards: [{ flowStatus: "3", msgContent: "final" }], messages: [] });
  } finally {
    await im.dispose();
  }
});

it.each(["before", "after"])("drops old cards whose creation settles %s changing credentials", async when => {
  const { dingtalk, clients, im } = setup();
  try {
    await im.init();
    dingtalk.holdNextCardReplyBody();
    const creating = im.startStreamingText("owner-1", "start");
    await vi.advanceTimersByTimeAsync(0);
    expect(dingtalk.visible().cards).toHaveLength(1);
    if (when === "before") dingtalk.releaseCardReplyBody();
    await vi.advanceTimersByTimeAsync(0);
    await im.saveCredentials({ appKey: "other-key", appSecret: "other-secret" });
    expect(im.getStatus()).toEqual({ kind: "connected", appId: "other-key" });
    if (when === "after") dingtalk.releaseCardReplyBody();
    const handle = await creating.catch((error) => {
      expect(when).toBe("after");
      expect(error).toMatchObject({ code: "IM_OUTPUT_INVALIDATED" });
      return null;
    });
    if (when === "after") expect(handle).toBeNull();
    clients[1]!.disconnect();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(clients).toHaveLength(3);
    expect(im.getStatus()).toEqual({ kind: "connected", appId: "other-key" });
    handle?.append(" old delta");
    await vi.advanceTimersByTimeAsync(1_000);
    await handle?.finalize("old final");
    const foreign = dingtalk.cardWrites.filter(w => w.token !== "token-1");
    expect(foreign).toEqual([]);
    expect(dingtalk.visible().messages).toEqual([]);
  } finally {
    await im.dispose();
  }
});

it("uses the latest connection when two reconnects finish before card creation", async () => {
  const { dingtalk, clients, im } = setup();
  try {
    await im.init();
    dingtalk.holdNextCardReplyBody();
    const creating = im.startStreamingText("owner-1", "start");
    await vi.advanceTimersByTimeAsync(0);
    expect(dingtalk.visible().cards).toHaveLength(1);
    for (const index of [0, 1]) {
      clients[index]!.disconnect();
      await vi.advanceTimersByTimeAsync(3_000);
    }
    expect(clients).toHaveLength(3);
    dingtalk.releaseCardReplyBody();
    const handle = await creating;
    await handle.finalize("answer");
    expect(dingtalk.visible()).toEqual({ cards: [{ flowStatus: "3", msgContent: "answer" }], messages: [] });
  } finally {
    await im.dispose();
  }
});

it.each(["clear", "switch back"])("invalidates pending creation on credential change: %s", async change => {
  const { dingtalk, im } = setup();
  try {
    await im.init();
    dingtalk.holdNextCardReplyBody();
    const creating = im.startStreamingText("owner-1", "old");
    await vi.advanceTimersByTimeAsync(0);
    expect(dingtalk.visible().cards).toHaveLength(1);
    if (change === "clear") {
      await im.clearCredentials();
    } else {
      await im.saveCredentials({ appKey: "other-key", appSecret: "other-secret" });
      await im.saveCredentials({ appKey: "app-key", appSecret: "app-secret" });
    }
    dingtalk.releaseCardReplyBody();
    await expect(creating).rejects.toMatchObject({ code: "IM_OUTPUT_INVALIDATED" });
    expect(dingtalk.cardWrites).toHaveLength(1);
    expect(dingtalk.visible().messages).toEqual([]);
  } finally {
    await im.dispose();
  }
});

it("keeps cards enabled when a previous account's creation is rejected late", async () => {
  const { dingtalk, im } = setup();
  try {
    await im.init();
    dingtalk.holdNextCardReplyBody();
    const creating = im.startStreamingText("owner-1", "old");
    await vi.advanceTimersByTimeAsync(0);
    expect(dingtalk.cardWrites).toHaveLength(1);
    await im.saveCredentials({ appKey: "other-key", appSecret: "other-secret" });
    dingtalk.releaseCardReplyBody(false);
    await expect(creating).rejects.toMatchObject({ code: "IM_OUTPUT_INVALIDATED" });
    const current = await im.startStreamingText("owner-1", "new");
    await current.finalize("new answer");
    expect(dingtalk.visible()).toEqual({
      cards: [{ flowStatus: "1", msgContent: "old" }, { flowStatus: "3", msgContent: "new answer" }],
      messages: [],
    });
  } finally {
    await im.dispose();
  }
});

it.each(["manual reconnect", "save same credentials"] as const)(
  "falls back to plain message without duplicating when %s happens during initial card creation",
  async action => {
    const { dingtalk, im, ipcHandlers } = setup();
    try {
      im.registerIpc();
      await im.init();
      dingtalk.holdNextCardReplyBody();
      const creating = im.startStreamingText("owner-1", "old");
      await vi.advanceTimersByTimeAsync(0);
      expect(dingtalk.visible().cards).toHaveLength(1);
      if (action === "manual reconnect") {
        await ipcHandlers.get("dingtalkBot:reconnect")!();
      } else {
        await im.saveCredentials({ appKey: "app-key", appSecret: "app-secret" });
      }
      dingtalk.releaseCardReplyBody();
      const handle = await creating;
      handle.close();
      await im.commitFinal({
        userId: "owner-1",
        text: "FINAL ANSWER",
        terminal: "done",
        progressMessageId: handle.messageId,
      });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(dingtalk.visible()).toEqual({
        cards: [{ flowStatus: "1", msgContent: "old" }],
        messages: ["FINAL ANSWER"],
      });
    } finally {
      await im.dispose();
    }
  },
);

it("drops an old card when authorization is revoked while stopping the connection", async () => {
  const dingtalk = fakeDingTalk();
  const { host, ipcHandlers } = makeHost();
  const account = { current: 1 };
  host.accountScope = {
    capture: () => account.current,
    isCurrent: (token) => token === account.current,
    run: (_token, operation) => operation(),
  };
  let lease = new AbortController();
  let revokeOnClose = false;
  class RevokingClient extends FakeClient {
    async disconnectAndWait(): Promise<void> {
      if (revokeOnClose) {
        revokeOnClose = false;
        lease.abort(new Error("revoked"));
      }
      this.disconnect();
    }
  }
  const im = new DingTalkIM(host, {
    fetcher: dingtalk.fetcher,
    clientFactory: () => new RevokingClient(),
    captureOwnership: () => ({
      signal: lease.signal,
      assertCurrent: () => lease.signal.throwIfAborted(),
      reserveCredential: () => () => lease.signal.throwIfAborted(),
    }),
  });
  im.registerIpc();
  try {
    await im.init();
    dingtalk.holdNextCardReplyBody();
    const creating = im.startStreamingText("owner-1", "old");
    await vi.advanceTimersByTimeAsync(0);
    expect(dingtalk.visible().cards).toHaveLength(1);
    revokeOnClose = true;
    const reconnecting = Promise.resolve(ipcHandlers.get("dingtalkBot:reconnect")!());
    await expect(reconnecting).rejects.toThrow("revoked");
    dingtalk.releaseCardReplyBody();
    await expect(creating).rejects.toMatchObject({ code: "IM_OUTPUT_INVALIDATED" });
    expect(im.getStatus()).toEqual({ kind: "idle" });

    const writesBeforeReconnect = dingtalk.cardWrites.length;
    lease = new AbortController();
    await im.saveCredentials({ appKey: "app-key", appSecret: "app-secret" });
    const fresh = await im.startStreamingText("owner-1", "new");
    await fresh.finalize("new answer");
    expect(dingtalk.visible()).toEqual({
      cards: [
        { flowStatus: "1", msgContent: "old" },
        { flowStatus: "3", msgContent: "new answer" },
      ],
      messages: [],
    });
    expect(dingtalk.cardWrites.slice(writesBeforeReconnect).filter(({ token }) => token === "token-1")).toEqual([]);
  } finally {
    await im.dispose();
  }
});
