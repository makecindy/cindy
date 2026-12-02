/**
 * interrupted-turn-resume — main / renderer 共享常量。
 *
 * 当前语义(2026-07-06 简化重构后):中断检测是 session 行两个时间戳的纯读判定
 * (startedAt > endedAt,见 main/localDb/sessionActiveTurn.ts 文件头),**不再往
 * 消息流插任何行**;banner 由 session 字段驱动,红点经 sessions:interrupted-pending
 * IPC 启动拉取。
 *
 * APP_EXIT_INTERRUPTED_REASON 仅作**向后兼容**保留:简化前的旧版本会在启动扫尾
 * 时给中断会话补一条 role='error'、content.reason 为该值的持久化行 —— 旧库遗留
 * 的这类历史行,renderer 仍按尾部错误行判定优雅展示(InterruptedTurnBanner),
 * content.dismissed=true(用户点过「忽略」)的排除逻辑照旧。新中断不再产生此类行。
 */
/**
 * 合成 UI 指令行(隐藏续跑 / Mivo 图片按钮等)的 magic 前缀与规范化续跑指令。
 * **唯一定义点已上移到 `@cindy/maker-shared/synthetic-trigger`**(手机端消息流 /
 * 排队区 / 会话预览同一判定),此处 re-export 保持桌面既有 import 路径稳定
 * (renderer makerChatStore 再 re-export 前缀常量)。带此前缀的 user 行经
 * coordinator enqueue 正常落库参与时序,但对一切「面向用户的文本消费」不可见:
 * renderer 消息流渲染 null;main 侧 DB 派生消费(sidebar 预览 / 任务摘要素材 /
 * 语义索引 embedder)用 isSyntheticTriggerText 排除(review P2:漏一处就会把
 * 隐藏英文指令暴露给用户或索引进语义历史)。
 */
export {
  APP_EXIT_INTERRUPTED_REASON,
  REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX,
  UI_ACTION_TRIGGER_PREFIX,
  isRemoteExecBackgroundWakeupClientId,
  isSyntheticTriggerText,
  syntheticTriggerKind,
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
} from '@cindy/maker-shared/synthetic-trigger';
import { isSyntheticTriggerContent, isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import { isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';

/**
 * Whether a persisted `role='user'` row's raw DB content (plain text or JSON-encoded
 * string / `{ text, images?, files? }`) is a hidden synthetic UI trigger (such as a
 * legacy invitation welcome prompt) rather than a real message spoken by the user.
 */
export function isSyntheticUserMessageContent(rawContent: string): boolean {
  let content: unknown = rawContent;
  try {
    content = JSON.parse(rawContent);
  } catch {
    // Raw string content (not JSON-encoded).
  }
  if (typeof content === 'string') return isSyntheticTriggerText(content);
  if (!content || typeof content !== 'object' || Array.isArray(content)) return false;
  const record = content as { text?: unknown; images?: unknown; files?: unknown };
  if (
    (Array.isArray(record.images) && record.images.length > 0) ||
    (Array.isArray(record.files) && record.files.length > 0)
  ) {
    return false;
  }
  return typeof record.text === 'string' && isSyntheticTriggerText(record.text);
}

function parseUserRowAgentMeta(rawMeta: unknown): Record<string, unknown> | null {
  if (!rawMeta) return null;
  if (typeof rawMeta === 'string') {
    if (!rawMeta.trimStart().startsWith('{')) return null;
    try {
      const parsed = JSON.parse(rawMeta) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof rawMeta === 'object' && !Array.isArray(rawMeta)
    ? (rawMeta as Record<string, unknown>)
    : null;
}

/**
 * Whether a persisted/loaded message row is a real visible user bubble (matching
 * `findLastUserMessageClientId(selectVisibleMessages(...))` on Desktop and Mobile).
 *
 * Skips hidden synthetic trigger rows (`[UI_ACTION_TRIGGER]`, e.g. retry/continue
 * prompts), silent-stop auto-resume rows (`agentMeta.autoResume === true`),
 * answered async-question replies (`question-reply:answered:...`), and subagent
 * internal user rows (`parentToolUseId` / `agentMeta.parentUuid`).
 */
export function isEditableVisibleUserRow(row: {
  role?: unknown;
  clientId?: unknown;
  content?: unknown;
  agentMeta?: unknown;
  parentToolUseId?: unknown;
}): boolean {
  if (row.role !== 'user') return false;
  if (isAnsweredAsyncQuestionClientId(row.clientId)) return false;
  if (
    isSyntheticTriggerContent(row.content) ||
    (typeof row.content === 'string' && isSyntheticUserMessageContent(row.content))
  ) {
    return false;
  }
  const meta = parseUserRowAgentMeta(row.agentMeta);
  if (meta?.autoResume === true) return false;
  const parent =
    typeof row.parentToolUseId === 'string' && row.parentToolUseId
      ? row.parentToolUseId
      : typeof meta?.parentToolUseId === 'string' && meta.parentToolUseId
        ? meta.parentToolUseId
        : typeof meta?.parentUuid === 'string' && meta.parentUuid
          ? meta.parentUuid
          : null;
  if (parent && isSubagentParentToolUseId(parent)) return false;
  return true;
}

/**
 * error-tail-banner:把 role='error' 行的原始 content(DB 存的 JSON 字符串)
 * merge 上 dismissed:true,返回可直接回写的对象。纯函数(规则 14,单测覆盖):
 *  - 合法 JSON 对象 → 原字段全保留(message / reason / sdkError / ...)+ dismissed;
 *  - 数组 / 标量 / 非法 JSON → 包一层 { message: 原文, dismissed: true },
 *    原始信息不丢。幂等:重复 merge 结果相同。
 */
export function mergeDismissedIntoErrorContent(raw: string): Record<string, unknown> {
  try {
    const p = JSON.parse(raw) as unknown;
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      return { ...(p as Record<string, unknown>), dismissed: true };
    }
  } catch {
    /* fall through */
  }
  return { message: raw, dismissed: true };
}
