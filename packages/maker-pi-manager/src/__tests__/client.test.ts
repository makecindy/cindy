import { describe, it, expect } from "vitest";
import { Duplex } from "node:stream";
import { RpcClient, RpcClientError } from "../client.js";
import { PROTOCOL_VERSION } from "../protocol.js";

interface CapturedRequest {
  id: number;
  method: string;
  params: unknown;
}

interface CapturedNotification {
  method: string;
  params: unknown;
}

function makeTestStream() {
  const requests: CapturedRequest[] = [];
  const clientNotifications: CapturedNotification[] = [];

  const stream = new Duplex({
    read() {
    },
    write(
      chunk: Buffer,
      _encoding: string,
      callback: (error?: Error | null) => void,
    ) {
      const text = chunk.toString("utf8");
      for (const line of text.split("\n")) {
        if (line.length === 0) continue;
        try {
          const msg = JSON.parse(line) as {
            type: string;
            id?: number;
            method: string;
            params: unknown;
          };
          if (msg.type === "request") {
            requests.push({ id: msg.id!, method: msg.method, params: msg.params });
          } else if (msg.type === "notification") {
            clientNotifications.push({ method: msg.method, params: msg.params });
          }
        } catch {
        }
      }
      callback();
    },
  });

  return {
    stream,
    requests,
    clientNotifications,
    lastRequest: (): CapturedRequest | undefined =>
      requests[requests.length - 1],

    respond(id: number, result: unknown) {
      stream.push(
        JSON.stringify({ type: "response", id, result }) + "\n",
      );
    },

    respondError(
      id: number,
      code: string,
      message: string,
      data?: unknown,
    ) {
      const error: Record<string, unknown> = { code, message };
      if (data !== undefined) error.data = data;
      stream.push(
        JSON.stringify({ type: "response", id, error }) + "\n",
      );
    },

    pushNotification(method: string, params: unknown) {
      stream.push(
        JSON.stringify({ type: "notification", method, params }) + "\n",
      );
    },
  };
}

describe("RpcClient", () => {

  it("rejects non-hello requests before hello with 'must call hello()'", async () => {
    const { stream } = makeTestStream();
    const client = new RpcClient(stream);

    await expect(
      client.request("pi/list" as Parameters<typeof client.request>[0], {}),
    ).rejects.toThrow("must call hello() before other requests");

    await expect(
      client.request("pi/ensure" as Parameters<typeof client.request>[0], {}),
    ).rejects.toThrow("must call hello() before other requests");
  });

  it("completes hello and allows subsequent requests", async () => {
    const { stream, respond, lastRequest } = makeTestStream();
    const client = new RpcClient(stream);

    const helloPromise = client.hello();

    const helloReq = lastRequest()!;
    expect(helloReq).toBeDefined();
    expect(helloReq.method).toBe("protocol/hello");
    expect(helloReq.params).toEqual({ protocolVersion: PROTOCOL_VERSION });

    respond(helloReq.id, { protocolVersion: 1, managerVersion: "0.1.0" });

    const helloResult = await helloPromise;
    expect(helloResult).toEqual({
      protocolVersion: 1,
      managerVersion: "0.1.0",
    });

    const listPromise = client.request(
      "pi/list" as Parameters<typeof client.request>[0],
      {},
    );

    const listReq = lastRequest()!;
    expect(listReq.id).toBeGreaterThan(helloReq.id);
    expect(listReq.method).toBe("pi/list");

    respond(listReq.id, { sessions: [] });

    await expect(listPromise).resolves.toEqual({ sessions: [] });
  });

  it(
    "rejects a pending request after timeout (50ms)",
    async () => {
      const { stream, respond, lastRequest } = makeTestStream();
      const client = new RpcClient(stream, { requestTimeoutMs: 50 });

      const helloPromise = client.hello();
      respond(lastRequest()!.id, { protocolVersion: 1 });
      await helloPromise;

      const promise = client.request(
        "pi/list" as Parameters<typeof client.request>[0],
        {},
      );

      await expect(promise).rejects.toThrow(/timed out after 50ms/);
    },
    10_000,
  );

  it("rejects all in-flight requests when the stream closes", async () => {
    const { stream, respond, lastRequest } = makeTestStream();
    const client = new RpcClient(stream, { requestTimeoutMs: 30_000 });

    const helloPromise = client.hello();
    respond(lastRequest()!.id, { protocolVersion: 1 });
    await helloPromise;

    const p1 = client.request(
      "pi/list" as Parameters<typeof client.request>[0],
      {},
    );
    const p2 = client.request(
      "pi/list" as Parameters<typeof client.request>[0],
      {},
    );
    const p3 = client.request(
      "pi/list" as Parameters<typeof client.request>[0],
      {},
    );

    stream.destroy();

    await expect(p1).rejects.toThrow("pi-manager stream closed");
    await expect(p2).rejects.toThrow("pi-manager stream closed");
    await expect(p3).rejects.toThrow("pi-manager stream closed");
  });

  it("timeoutMs<=0 disables the timer — request waits for response (round 14 GAP-1)", async () => {
    const { stream, respond, lastRequest } = makeTestStream();
    const client = new RpcClient(stream, { requestTimeoutMs: 30_000 });

    const helloPromise = client.hello();
    respond(lastRequest()!.id, { protocolVersion: 1 });
    await helloPromise;

    const promise = client.request(
      "pi/list" as Parameters<typeof client.request>[0],
      {},
      { timeoutMs: 0 },
    );

    await new Promise((resolve) => setImmediate(resolve));

    respond(lastRequest()!.id, { sessions: [] });
    await expect(promise).resolves.toEqual({ sessions: [] });
  });

  it("rejects in-flight requests on remote half-close (end without close) — round 3 #1", async () => {
    const { stream, respond, lastRequest } = makeTestStream();
    const client = new RpcClient(stream, { requestTimeoutMs: 60_000 });

    const helloPromise = client.hello();
    respond(lastRequest()!.id, { protocolVersion: 1 });
    await helloPromise;

    const p1 = client.request(
      "pi/list" as Parameters<typeof client.request>[0],
      {},
    );

    stream.push(null);

    await expect(p1).rejects.toThrow(/stream ended/);
    expect(stream.destroyed).toBe(true);
  });

  it("is idempotent — calling dispose() twice does not throw", () => {
    const { stream } = makeTestStream();
    const client = new RpcClient(stream);

    expect(() => client.dispose()).not.toThrow();
    expect(() => client.dispose()).not.toThrow();
  });

  it("dispatches server notifications to subscribed handlers", async () => {
    const { stream, pushNotification } = makeTestStream();
    const client = new RpcClient(stream);

    const received: Array<{ method: string; params: unknown }> = [];
    const unsubscribe = client.subscribe((method, params) => {
      received.push({ method, params });
    });

    pushNotification("session/closed", {
      sessionId: "abc-123",
      reason: "completed",
    });

    await new Promise((resolve) => setImmediate(resolve));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      method: "session/closed",
      params: { sessionId: "abc-123", reason: "completed" },
    });

    unsubscribe();

    pushNotification("session/closed", {
      sessionId: "xyz-999",
      reason: "killed",
    });

    await new Promise((resolve) => setImmediate(resolve));

    expect(received).toHaveLength(1);
  });

  it("rejects with RpcClientError when server sends an error response", async () => {
    const { stream, respond, respondError, lastRequest } = makeTestStream();
    const client = new RpcClient(stream);

    const helloPromise = client.hello();
    respond(lastRequest()!.id, { protocolVersion: 1 });
    await helloPromise;

    const promise = client.request(
      "pi/ensure" as Parameters<typeof client.request>[0],
      { sessionId: "no-such-session" },
    );

    const req = lastRequest()!;
    respondError(
      req.id,
      "SESSION_NOT_FOUND",
      "Session no-such-session not found",
      { detail: "no such session on this host" },
    );

    let caught: unknown;
    try {
      await promise;
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(RpcClientError);
    const err = caught as RpcClientError;
    expect(err.code).toBe("SESSION_NOT_FOUND");
    expect(err.message).toContain("SESSION_NOT_FOUND");
    expect(err.message).toContain("Session no-such-session not found");
    expect(err.data).toEqual({ detail: "no such session on this host" });
  });
});

describe("RpcClient — edge cases", () => {
  it("rejects request immediately when stream is already destroyed", async () => {
    const { stream } = makeTestStream();
    const client = new RpcClient(stream);

    stream.destroy();

    await expect(
      client.request("pi/list" as Parameters<typeof client.request>[0], {}),
    ).rejects.toThrow("client stream is destroyed");
  });

  it("writes client→server notifications to the stream", () => {
    const { stream, clientNotifications } = makeTestStream();
    const client = new RpcClient(stream);

    client.notify("session/closed", {
      sessionId: "test",
      reason: "completed",
    } as Parameters<typeof client.notify>[1]);

    expect(clientNotifications).toHaveLength(1);
    expect(clientNotifications[0]).toMatchObject({
      method: "session/closed",
      params: { sessionId: "test", reason: "completed" },
    });
  });

  it("does not write notifications when stream is destroyed", () => {
    const { stream, clientNotifications } = makeTestStream();
    const client = new RpcClient(stream);

    stream.destroy();
    client.notify("session/closed", {
      sessionId: "test",
      reason: "completed",
    } as Parameters<typeof client.notify>[1]);

    expect(clientNotifications).toHaveLength(0);
  });

  it("emits closeHandlers when stream closes", async () => {
    const { stream, respond, lastRequest } = makeTestStream();
    const client = new RpcClient(stream);

    let closed = false;
    const unsub = client.subscribeClose(() => {
      closed = true;
    });

    const helloP = client.hello();
    respond(lastRequest()!.id, { protocolVersion: 1 });
    await helloP;

    stream.destroy();

    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(true);

    unsub();
  });

  it("forwards clientId in hello params", () => {
    const { stream, requests } = makeTestStream();
    new RpcClient(stream, { clientId: "desktop-1" });

    const client = new RpcClient(stream, { clientId: "desktop-1" });
    client.hello();

    expect(requests[0]).toBeDefined();
    expect(requests[0].params).toMatchObject({ clientId: "desktop-1" });
  });

  it("does not include clientId in hello params when not configured", () => {
    const { stream, requests } = makeTestStream();
    const client = new RpcClient(stream);
    client.hello();

    expect(requests[0]).toBeDefined();
    expect(requests[0].params).toEqual({ protocolVersion: PROTOCOL_VERSION });
    expect(requests[0].params).not.toHaveProperty("clientId");
  });
});
