import { visibleSessionQueueBlock } from "@cindy/maker-shared/queue";
import { z } from "zod";

import type { XdtHelperToolRegistry } from "../lizi_xdtHelperToolRegistry.js";
import type { ControlResult, LiziMcpSessionContext } from "../types.js";
import type { SessionControlDeps } from "./session_control.js";
import { errorPayload, okPayload } from "./_payload.js";

const MAX_CONTENT_SUMMARY_CHARS = 500;

export interface SessionQueuedMessageEntry {
  queuedMessageId: string;
  position: number;
  source: "user" | "orca" | "scheduler" | "session" | "plugin";
  sourceLabel: string | null;
  enqueuedAtMs: number | null;
  content: string;
  consuming: boolean;
  held?: boolean;
  keepQueued?: boolean;
}

export type SessionQueueListErrorCode =
  | "NOT_FOUND"
  | "INVALID_ARGS"
  | "NOT_AUTHORIZED"
  | "REMOTE_UNSUPPORTED"
  | "REMOTE_DEVICE_OFFLINE"
  | "REMOTE_DISABLED"
  | "REMOTE_ACCESS_REVOKED"
  | "REMOTE_UNAVAILABLE";

export interface SessionQueueDeps {
  crossDeviceAvailable?: boolean;
  readExpiredSessionInput?: (sessionId: string, clientId: string, senderSessionId: string) => Promise<{
    status: "expired"; source: string; expires_at: string;
  } | null>;
  listSessionQueue: (
    sessionId: string,
    callerSessionId?: string,
  ) => Promise<
    ControlResult<{
      messages: SessionQueuedMessageEntry[];
      autoSteerManaged?: boolean;
      queueStall?: { queuedMessageId: string; reason: "dispatch_blocked" | "delivery_unknown" | "retry_required" };
    }, SessionQueueListErrorCode>
  >;
  listSessionQueuedCounts: (
    sessionIds: string[],
  ) => Promise<ControlResult<{ counts: Record<string, number> }>>;
  getSessionRuntime?: SessionControlDeps["getSessionRuntime"];
}

const LOCAL_ONLY_PREFIX =
  "【仅本机】当前宿主尚不支持作为发起端操作其它电脑上的任务（其它电脑在线也一样）；重连或升级其它电脑均无效。";

const describeQueue = (deps: SessionQueueDeps): string =>
  (deps.crossDeviceAvailable === false
    ? `${LOCAL_ONLY_PREFIX}只读列出本机任意 session 当前尚未消费的输入队列，并在可用时一并返回目标当前运行态（phase、active、current_action_summary、graceful_stop_state、queue_block）。本机传 session_id（或 local::sessionId）。`
    : "只读列出本机或同账号已授权电脑上任意 session 当前尚未消费的输入队列，并在可用时一并返回目标当前运行态（phase、active、current_action_summary、graceful_stop_state、queue_block）。本机传 session_id（或 local::sessionId），" +
      "跨电脑传 deviceId::sessionId（来自 list_sessions）。") +
  "空闲队首持续停滞时可返回 queue_stall。resume 重新检查派发，retry 仅用于确定未投递的失败输入；delivery_unknown 请先核对历史，不要重复发送。" +
  "每条返回队列位置、来源、入队时间、" +
  "正文摘要与 consuming 状态；consuming=true 表示该条正在投递。给已有任务发消息前拿不准前面是否已有排队或是否该插话时可配合 get_task_digest 使用；修改、撤回、转插话或调整顺序用 update / cancel / steer / move_session_queued_message。" +
  "失败码: NOT_FOUND / HOST_NOT_READY / REMOTE_UNSUPPORTED / REMOTE_DEVICE_OFFLINE / REMOTE_DISABLED / REMOTE_UNAVAILABLE / INVALID_ARGS / INTERNAL。";

function normalizeQueueSessionId(
  raw: string,
): { ok: true; sessionId: string; remote: boolean } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, message: "session_id 不能为空。" };
  if (trimmed.startsWith("local::")) {
    const localId = trimmed.slice(7);
    if (!localId || localId.includes("::")) {
      return { ok: false, message: "local:: 后必须是本机任务 ID，不能嵌套设备前缀。" };
    }
    return { ok: true, sessionId: localId, remote: false };
  }
  const parts = trimmed.split("::");
  if (parts.length > 2 || parts.some((part) => !part)) {
    return {
      ok: false,
      message: "session_id 格式无效：本机传任务 ID（或 local::sessionId），跨电脑传 deviceId::sessionId。",
    };
  }
  return { ok: true, sessionId: trimmed, remote: parts.length === 2 };
}

export function registerListSessionQueueTool(
  registry: XdtHelperToolRegistry,
  deps: SessionQueueDeps,
  getSessionContext?: () => LiziMcpSessionContext,
): void {
  registry.register({
    name: "list_session_queue",
    category: "history",
    description: describeQueue(deps),
    inputShape: {
      queued_message_id: z.string().min(1).optional().describe("本机任务：按发送回执的 ID 查询这条消息及其过期结果。"),
      session_id: z
        .string()
        .min(1)
        .describe(deps.crossDeviceAvailable === false
          ? "目标 session id，建议来自 list_sessions；仅本机，当前宿主尚不支持作为发起端跨电脑操作任务。"
          : "目标 session id，建议来自 list_sessions；跨电脑传 deviceId::sessionId。"),
    },
    handler: async ({ session_id, queued_message_id }) => {
      const normalized = normalizeQueueSessionId(session_id);
      if (!normalized.ok) {
        return errorPayload("INVALID_ARGS", normalized.message);
      }
      if (normalized.remote && deps.crossDeviceAvailable === false) {
        return errorPayload(
          "REMOTE_UNSUPPORTED",
          "当前宿主尚不支持作为发起端操作其它电脑上的任务（目标电脑在线也一样）；重连或升级目标电脑均无效。",
        );
      }
      const ctx = getSessionContext?.();
      const callerSessionId = ctx?.sessionId;
      if (queued_message_id !== undefined && (normalized.remote || !callerSessionId || !deps.readExpiredSessionInput)) {
        return errorPayload("INVALID_ARGS", "按消息 ID 查询过期结果需要本机发送任务上下文。");
      }
      if (normalized.remote && ctx && !callerSessionId && ctx.hostCaller?.kind !== "plugin") {
        return errorPayload("NO_SESSION_CONTEXT", "当前 MCP 调用没有绑定 session，无法跨电脑查询队列。");
      }
      const result =
        normalized.remote && callerSessionId
          ? await deps.listSessionQueue(normalized.sessionId, callerSessionId)
          : await deps.listSessionQueue(normalized.sessionId);
      if (!result.ok) {
        if (result.errorCode === "NOT_FOUND") {
          return errorPayload(
            "NOT_FOUND",
            `找不到 session ${normalized.sessionId}，请先用 list_sessions 核对 id。`,
          );
        }
        if (result.errorCode === "HOST_NOT_READY") {
          return errorPayload(
            "HOST_NOT_READY",
            "session 队列服务尚未就绪，请稍后重试。",
          );
        }
        return errorPayload(result.errorCode, result.message);
      }
      const receipt = queued_message_id !== undefined && callerSessionId
        ? await deps.readExpiredSessionInput?.(normalized.sessionId, queued_message_id, callerSessionId) : undefined;
      const runtimeResult = deps.getSessionRuntime
        ? await deps
            .getSessionRuntime({
              ...(normalized.remote && callerSessionId ? { callerSessionId } : {}),
              targetSessionId: normalized.sessionId,
            })
            .catch(() => null)
        : null;
      const runtimeFields: Record<string, unknown> = {};
      if (runtimeResult?.ok) {
        const runtime = runtimeResult.runtime;
        runtimeFields.phase = runtime.phase;
        runtimeFields.active = runtime.phase === "running" || runtime.phase === "needs-interaction";
        if (typeof runtime.currentActionSummary === "string" && runtime.currentActionSummary.trim()) {
          runtimeFields.current_action_summary = runtime.currentActionSummary.trim();
        }
        if (runtime.gracefulStopState && runtime.gracefulStopState !== "none") {
          runtimeFields.graceful_stop_state = runtime.gracefulStopState;
        }
        const queueBlock = visibleSessionQueueBlock(runtime.queueBlock);
        if (queueBlock) {
          runtimeFields.queue_block = queueBlock;
        }
      }
      const stall = result.queueStall;
      const stallIndex = stall
        ? result.messages.findIndex((entry) => entry.queuedMessageId === stall.queuedMessageId && entry.held !== true)
        : -1;
      const head = stall && stallIndex >= 0
        && result.messages.slice(0, stallIndex).every((entry) => entry.held === true || entry.source === "orca")
        ? result.messages[stallIndex]
        : undefined;
      if (stall && head && !head.consuming
        && (queued_message_id === undefined || queued_message_id === head.queuedMessageId)
        && runtimeResult?.ok && !runtimeFields.active && !runtimeFields.queue_block
        && (stall.reason === "dispatch_blocked" || stall.reason === "retry_required" || stall.reason === "delivery_unknown")) {
        runtimeFields.queue_stall = {
          queued_message_id: head.queuedMessageId,
          reason: stall.reason,
          next_action: stall.reason === "delivery_unknown" ? "get_chat_history" : stall.reason === "retry_required" ? "retry" : "resume",
        };
      }
      return okPayload({
        ...(queued_message_id !== undefined ? { queued_message_id, expiry_receipt: receipt ?? null } : {}),
        session_id: normalized.sessionId,
        ...runtimeFields,
        ...(result.autoSteerManaged === true ? { auto_steer_managed: true } : {}),
        queued_count: result.messages.length,
        queue: result.messages.filter(entry => queued_message_id === undefined || queued_message_id === entry.queuedMessageId).map((entry) => {
          const summary = summarizeContent(entry.content);
          const out: Record<string, unknown> = {
            queued_message_id: entry.queuedMessageId,
            position: entry.position,
            source: entry.source,
            enqueued_at:
              entry.enqueuedAtMs === null
                ? null
                : new Date(entry.enqueuedAtMs).toISOString(),
            content_summary: summary.text,
            truncated: summary.truncated,
            consuming: entry.consuming,
            ...(entry.held !== undefined ? { held: entry.held } : {}),
            ...(entry.keepQueued !== undefined || result.autoSteerManaged ? { keep_queued: entry.keepQueued === true } : {}),
          };
          if (entry.sourceLabel !== null) out.source_label = entry.sourceLabel;
          return out;
        }),
      });
    },
  });
}

function summarizeContent(content: string): {
  text: string;
  truncated: boolean;
} {
  const normalized = content.replace(/\s+/gu, " ").trim();
  const chars = Array.from(normalized);
  if (chars.length <= MAX_CONTENT_SUMMARY_CHARS) {
    return { text: normalized, truncated: false };
  }
  return {
    text: `${chars.slice(0, MAX_CONTENT_SUMMARY_CHARS).join("")}…`,
    truncated: true,
  };
}
