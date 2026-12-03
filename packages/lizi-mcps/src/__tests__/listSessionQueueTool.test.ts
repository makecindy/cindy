import { describe, expect, it, vi } from "vitest";

import { XdtHelperToolRegistry } from "../lizi_xdtHelperToolRegistry.js";
import {
  registerListSessionQueueTool,
  type SessionQueueDeps,
} from "../xdt-helper/list_session_queue.js";

function parse(result: {
  content: Array<{ type: string; text?: string }>;
}): Record<string, unknown> {
  const first = result.content[0];
  if (!first || first.type !== "text" || !first.text)
    throw new Error("missing text payload");
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("list_session_queue", () => {
  it("returns ordered queue metadata with bounded content summaries", async () => {
    const longContent = ` first\nmessage ${"界".repeat(510)}`;
    const deps: SessionQueueDeps = {
      listSessionQueue: vi.fn(async () => ({
        ok: true as const,
        messages: [
          {
            queuedMessageId: "q-1",
            position: 0,
            source: "orca" as const,
            sourceLabel: "Lead",
            enqueuedAtMs: Date.parse("2026-08-16T01:02:03.000Z"),
            content: longContent,
            consuming: true,
          },
          {
            queuedMessageId: "q-2",
            position: 1,
            source: "user" as const,
            sourceLabel: null,
            enqueuedAtMs: null,
            content: "follow up",
            consuming: false,
          },
          {
            queuedMessageId: "q-3",
            position: 2,
            source: "session" as const,
            sourceLabel: "sender-session",
            enqueuedAtMs: Date.parse("2026-08-16T01:02:04.000Z"),
            content: "cross-session follow up",
            consuming: false,
          },
        ],
      })),
      listSessionQueuedCounts: vi.fn(),
    };
    const registry = new XdtHelperToolRegistry();
    registerListSessionQueueTool(registry, deps);

    const payload = parse(
      await registry.call("list_session_queue", { session_id: "session-1" }),
    );

    expect(payload).toMatchObject({
      ok: true,
      session_id: "session-1",
      queued_count: 3,
      queue: [
        {
          queued_message_id: "q-1",
          position: 0,
          source: "orca",
          source_label: "Lead",
          enqueued_at: "2026-08-16T01:02:03.000Z",
          truncated: true,
          consuming: true,
        },
        {
          queued_message_id: "q-2",
          position: 1,
          source: "user",
          enqueued_at: null,
          content_summary: "follow up",
          truncated: false,
          consuming: false,
        },
        {
          queued_message_id: "q-3",
          position: 2,
          source: "session",
          source_label: "sender-session",
          enqueued_at: "2026-08-16T01:02:04.000Z",
          content_summary: "cross-session follow up",
          truncated: false,
          consuming: false,
        },
      ],
    });
    const queue = payload.queue as Array<Record<string, unknown>>;
    expect(Array.from(String(queue[0]?.content_summary)).length).toBe(501);
    expect(queue[1]).not.toHaveProperty("source_label");
    expect(deps.listSessionQueue).toHaveBeenCalledWith("session-1");
  });

  it("maps missing sessions and host failures to stable errors", async () => {
    const listSessionQueue = vi
      .fn<SessionQueueDeps["listSessionQueue"]>()
      .mockResolvedValueOnce({
        ok: false as const,
        errorCode: "NOT_FOUND" as const,
        message: "missing",
      })
      .mockResolvedValueOnce({
        ok: false as const,
        errorCode: "HOST_NOT_READY" as const,
        message: "booting",
      })
      .mockResolvedValueOnce({
        ok: false as const,
        errorCode: "INTERNAL" as const,
        message: "restore failed",
      });
    const registry = new XdtHelperToolRegistry();
    registerListSessionQueueTool(registry, {
      listSessionQueue,
      listSessionQueuedCounts: vi.fn(),
    });

    expect(
      parse(await registry.call("list_session_queue", { session_id: "gone" })),
    ).toMatchObject({
      ok: false,
      errorCode: "NOT_FOUND",
    });
    expect(
      parse(
        await registry.call("list_session_queue", { session_id: "booting" }),
      ),
    ).toMatchObject({
      ok: false,
      errorCode: "HOST_NOT_READY",
    });
    expect(
      parse(
        await registry.call("list_session_queue", { session_id: "broken" }),
      ),
    ).toMatchObject({
      ok: false,
      errorCode: "INTERNAL",
      data: { hint: "restore failed" },
    });
  });

  // 测试价值
  // - 生产入口与可观察结果：list_session_queue 支持 local:: 归一与 deviceId::sessionId 跨电脑查询，
  //   透传 callerSessionId、拒绝畸形前缀并原样保留 REMOTE_UNSUPPORTED / REMOTE_DEVICE_OFFLINE（不再吞成 INTERNAL）。
  // - Bug／规则依据：docs/product-rules/agent-user-parity.md（跨电脑输入队列查询与旧端报错边界）。
  // - 现有覆盖缺口：此前 list_session_queue 仅覆盖本机且把非 NOT_FOUND/HOST_NOT_READY 错误全吞为 INTERNAL。
  // - 最小失败输入：studio::r-1 返回 REMOTE_UNSUPPORTED、local::s-1 归一、a::b::c 拒参。
  // - tier：unit（内存 mock，无网络与数据库）。
  it("supports cross-computer session ids and preserves remote error codes", async () => {
    const listSessionQueue = vi
      .fn<SessionQueueDeps["listSessionQueue"]>()
      .mockResolvedValueOnce({ ok: true as const, messages: [] })
      .mockResolvedValueOnce({ ok: true as const, messages: [] })
      .mockResolvedValueOnce({
        ok: false as const,
        errorCode: "REMOTE_UNSUPPORTED" as const,
        message: "update remote computer",
      });
    const registry = new XdtHelperToolRegistry();
    registerListSessionQueueTool(
      registry,
      { listSessionQueue, listSessionQueuedCounts: vi.fn() },
      () => ({ sessionId: "caller-1", agentKind: "codex", workingDir: "/repo" }),
    );

    expect(
      parse(await registry.call("list_session_queue", { session_id: "local::s-1" })),
    ).toMatchObject({ ok: true, session_id: "s-1", queued_count: 0 });
    expect(listSessionQueue).toHaveBeenNthCalledWith(1, "s-1");

    expect(
      parse(await registry.call("list_session_queue", { session_id: "studio::r-1" })),
    ).toMatchObject({ ok: true, session_id: "studio::r-1", queued_count: 0 });
    expect(listSessionQueue).toHaveBeenNthCalledWith(2, "studio::r-1", "caller-1");

    expect(
      parse(await registry.call("list_session_queue", { session_id: "old::r-2" })),
    ).toMatchObject({ ok: false, errorCode: "REMOTE_UNSUPPORTED" });

    expect(
      parse(await registry.call("list_session_queue", { session_id: "a::b::c" })),
    ).toMatchObject({ ok: false, errorCode: "INVALID_ARGS" });
  });
});
