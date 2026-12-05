/**
 * 流式输出中途被掐断 —— 包括三类上游/网关流中断形态：
 *  1. LiteLLM / OpenAI Responses 前门把空壳 `error` / `response.failed` 事件填成
 *     `Response API in-stream error`；
 *  2. Codex Responses SSE 客户端在收到 `response.completed` 等终态事件前流被关闭，
 *     内部重试耗尽后报 `stream disconnected before completion: stream closed before response.completed`；
 *  3. 上游 Responses 网关在 200 SSE 流内返回 `response.failed` / `error` 终态事件，
 *     文案为 `The request failed during streaming.`。
 *
 * **只负责识别与展示**，不驱动自动续跑。过载 / 网络类才走自动重试；
 * 这族错误在大上下文上或网关故障期间往往已经耗尽客户端重试或连打仍失败，
 * 交由用户决定重试、换模型或走可读历史恢复。
 *
 * 消费方：
 *  - pi / codex translator：终态 error 附带 `UPSTREAM_STREAM_INTERRUPTED_REASON`；
 *  - renderer ErrorBanner / ErrorMessageCard、mobile：人话展示并提供原因说明。
 */

export const UPSTREAM_STREAM_INTERRUPTED_REASON = 'upstream-stream-interrupted';

/**
 * 1. LiteLLM 在 Responses 流里收到没有 message 的 error 事件时写死的 fallback；
 * 2. Codex Responses 流在终态事件之前被关闭后的精确终态报错；
 * 3. 上游 Responses 流内返回终态失败事件的精确文案 `The request failed during streaming.`。
 * 后两者均行首行尾锚定，避免误命中 `Reconnecting... N/M (...)` 进行中进度、
 * 带 `(HTTP 502/503/504)` 后缀的网关错误、裸 `stream disconnected before completion`
 * 或其他 `stream disconnected before completion: timeout` 包装。
 * 不认裸 `500` / 裸 `API error`。
 */
const STREAM_INTERRUPTED_RE =
  /Response API in-stream error|^\s*(?:stream disconnected before completion:\s*stream closed before response\.completed|The request failed during streaming\.?)\s*$/i;

/** 是否是 Responses / LiteLLM 流中途被掐或提前闭流错误。 */
export function isStreamInterruptedErrorMessage(message: string): boolean {
  return STREAM_INTERRUPTED_RE.test(message);
}
