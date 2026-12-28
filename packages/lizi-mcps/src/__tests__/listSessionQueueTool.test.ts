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
        autoSteerManaged: true,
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
            content: "follow up", held: true, keepQueued: true,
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
      auto_steer_managed: true,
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
          queued_message_id: "q-2", held: true, keep_queued: true,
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

  it("includes live target runtime snapshot when getSessionRuntime is available and degrades gracefully on failure", async () => {
    const getSessionRuntime = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        runtime: {
          sessionId: "s-live",
          phase: "running",
          startedAtMs: 1000,
          lastActivityAtMs: 2000,
          currentActionSummary: "  正在运行工具  ",
          attention: false,
          workflow: null,
          turnGeneration: 2,
          gracefulStopState: "waiting-for-safe-point",
          source: "live",
          queueBlock: { code: "NOT_FOUND", queuedMessageId: "q-1", nextAction: "list_session_queue" },
        },
      })
      .mockRejectedValueOnce(new Error("runtime offline"));
    const registry = new XdtHelperToolRegistry();
    registerListSessionQueueTool(
      registry,
      {
        listSessionQueue: vi.fn(async () => ({
          ok: true as const,
          messages: [
            {
              queuedMessageId: "q-1",
              position: 0,
              source: "session" as const,
              sourceLabel: "Lead",
              enqueuedAtMs: null,
              content: "follow up",
              consuming: false,
            },
          ],
        })),
        listSessionQueuedCounts: vi.fn(),
        getSessionRuntime,
      },
      () => ({ sessionId: "caller-1", agentKind: "codex", workingDir: "/repo" }),
    );

    const live = parse(
      await registry.call("list_session_queue", { session_id: "studio::s-live" }),
    );
    expect(live).toMatchObject({
      ok: true,
      session_id: "studio::s-live",
      phase: "running",
      active: true,
      current_action_summary: "正在运行工具",
      graceful_stop_state: "waiting-for-safe-point",
      queue_block: { code: "NOT_FOUND", queuedMessageId: "q-1", nextAction: "list_session_queue" },
      queued_count: 1,
    });
    expect(getSessionRuntime).toHaveBeenNthCalledWith(1, {
      callerSessionId: "caller-1",
      targetSessionId: "studio::s-live",
    });

    const degraded = parse(
      await registry.call("list_session_queue", { session_id: "s-local" }),
    );
    expect(degraded).toMatchObject({
      ok: true,
      session_id: "s-local",
      queued_count: 1,
    });
    expect(degraded).not.toHaveProperty("phase");
    expect(degraded).not.toHaveProperty("active");
    expect(getSessionRuntime).toHaveBeenNthCalledWith(2, {
      targetSessionId: "s-local",
    });
  });

  it("reports queue_stall behind held or orca rows and ignores held or stale stalls", async () => {
    const idleRuntime = vi.fn(async () => ({
      ok: true as const,
      runtime: {
        sessionId: "s-1",
        phase: "completed" as const,
        startedAtMs: 1000,
        lastActivityAtMs: 2000,
        currentActionSummary: null,
        attention: false,
        workflow: null,
        turnGeneration: 1,
        gracefulStopState: "none" as const,
        source: "live" as const,
      },
    }));
    const listWith = async (
      messages: SessionQueueDeps["listSessionQueue"] extends (...args: never[]) => Promise<infer R>
        ? R extends { ok: true; messages: infer M } ? M : never
        : never,
      queueStall: { queuedMessageId: string; reason: "dispatch_blocked" | "delivery_unknown" | "retry_required" },
      queuedMessageId?: string,
    ) => {
      const registry = new XdtHelperToolRegistry();
      registerListSessionQueueTool(
        registry,
        {
          listSessionQueue: vi.fn(async () => ({ ok: true as const, messages, queueStall })),
          listSessionQueuedCounts: vi.fn(),
          readExpiredSessionInput: vi.fn(async () => null),
          getSessionRuntime: idleRuntime,
        },
        () => ({ sessionId: "caller-1", agentKind: "codex", workingDir: "/repo" }),
      );
      return parse(await registry.call("list_session_queue", {
        session_id: "s-1",
        ...(queuedMessageId ? { queued_message_id: queuedMessageId } : {}),
      }));
    };
    const entry = (
      queuedMessageId: string,
      position: number,
      extra?: Partial<{ source: "user" | "orca"; held: boolean; consuming: boolean }>,
    ) => ({
      queuedMessageId,
      position,
      source: extra?.source ?? "user",
      sourceLabel: null,
      enqueuedAtMs: null,
      content: queuedMessageId,
      consuming: extra?.consuming ?? false,
      ...(extra?.held !== undefined ? { held: extra.held } : {}),
    });

    const behindHeld = await listWith(
      [entry("keep", 0, { held: true }), entry("probe", 1, { held: false }), entry("second", 2, { held: false })],
      { queuedMessageId: "probe", reason: "dispatch_blocked" },
    );
    expect(behindHeld.queue_stall).toEqual({
      queued_message_id: "probe",
      reason: "dispatch_blocked",
      next_action: "resume",
    });

    const filteredKeep = await listWith(
      [entry("keep", 0, { held: true }), entry("probe", 1, { held: false })],
      { queuedMessageId: "probe", reason: "dispatch_blocked" },
      "keep",
    );
    expect(filteredKeep).not.toHaveProperty("queue_stall");

    const filteredProbe = await listWith(
      [entry("keep", 0, { held: true }), entry("probe", 1, { held: false })],
      { queuedMessageId: "probe", reason: "dispatch_blocked" },
      "probe",
    );
    expect(filteredProbe.queue_stall).toEqual({
      queued_message_id: "probe",
      reason: "dispatch_blocked",
      next_action: "resume",
    });

    const behindOrca = await listWith(
      [entry("bridge", 0, { source: "orca", held: false }), entry("probe", 1, { held: false })],
      { queuedMessageId: "probe", reason: "dispatch_blocked" },
    );
    expect(behindOrca.queue_stall).toEqual({
      queued_message_id: "probe",
      reason: "dispatch_blocked",
      next_action: "resume",
    });

    const heldStall = await listWith(
      [entry("keep", 0, { held: true }), entry("probe", 1, { held: false })],
      { queuedMessageId: "keep", reason: "dispatch_blocked" },
    );
    expect(heldStall).not.toHaveProperty("queue_stall");

    const staleStall = await listWith(
      [entry("first", 0, { held: false }), entry("probe", 1, { held: false })],
      { queuedMessageId: "probe", reason: "dispatch_blocked" },
    );
    expect(staleStall).not.toHaveProperty("queue_stall");
  });
});
