/**
 * 后台命令(run_in_background 的 Bash,taskType=local_bash)的查看视图纯函数:状态栏
 * 「后台命令」浮层与右栏「后台任务」命令详情共用,保证两处说法一致。
 *
 * 不触碰 store / transport / i18n:标题取不到任何来源时返回空串,由 UI 补本地化兜底。
 */

import type { AgentTaskUpdate, ChatMessage } from './makerChatStore';

/** 工作类命令多久没有新输出提示「可能卡住」。长驻服务本来就会长时间安静,不提示。 */
export const BACKGROUND_COMMAND_STALL_MS = 5 * 60_000;

/** 标题截断上限(与任务卡 / 后台任务面板的标题链一致)。 */
const TITLE_MAX = 96;

export interface BackgroundCommandTaskRef {
  taskId: string;
  title?: string;
  /** 长驻服务(本地预览服务、文件监听等)。 */
  service?: boolean;
  /** 发起它的 Bash 工具调用 id(命令原文与开始时间从这条调用取)。 */
  toolUseId?: string;
}

export interface BackgroundCommandEntry {
  taskId: string;
  /** 一句话说明;取不到时为命令原文压成一行,仍取不到为 ''。 */
  title: string;
  /** 命令原文(多行保留)。 */
  command?: string;
  service: boolean;
  startedAtMs?: number;
  /** 对话里发起它的工具调用(用于「在对话中定位」)。 */
  toolCallClientId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function readString(input: unknown, key: string): string | undefined {
  if (!isRecord(input)) return undefined;
  const value = input[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function compactLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (!oneLine) return undefined;
  return oneLine.length <= TITLE_MAX ? oneLine : `${oneLine.slice(0, TITLE_MAX - 1)}…`;
}

function parseTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** 按 tool_use id 找对话里发起这条命令的工具调用(从新到旧找,最近的调用最可能命中)。 */
export function findToolCallByToolUseId(
  messages: readonly ChatMessage[],
  toolUseId: string | undefined,
): ChatMessage | undefined {
  if (!toolUseId) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === 'tool_use' && message.toolUseId === toolUseId) return message;
  }
  return undefined;
}

/**
 * 命令原文:优先取发起它的 Bash 工具调用入参;本机执行器(cindy_exec)起的命令没有对应的
 * Bash 调用,原文放在任务更新的 description 里(标题是 Agent 给的说明)。
 */
export function resolveBackgroundCommandText(
  toolCall: ChatMessage | undefined,
  update: AgentTaskUpdate | undefined,
): string | undefined {
  const fromToolCall = readString(toolCall?.toolInput, 'command');
  if (fromToolCall) return fromToolCall;
  if (update?.taskType === 'local_bash' && update.description?.trim()) return update.description;
  return undefined;
}

/**
 * 开始时间(与任务卡同口径):本机会话优先取工具调用消息时间(重载后仍是真实启动时刻),
 * 没有时用 renderer 首次收到任务事件的时间;远程会话的消息时间来自被控端时钟,反过来优先
 * 本机收到事件的时间,避免两台电脑时钟差放大「已运行」。
 */
export function resolveBackgroundCommandStartedAtMs(
  toolCall: ChatMessage | undefined,
  update: AgentTaskUpdate | undefined,
  remote: boolean,
): number | undefined {
  const fromToolCall = parseTimestamp(toolCall?.createdAt);
  const fromUpdate = parseTimestamp(update?.createdAt);
  return remote ? fromUpdate ?? fromToolCall : fromToolCall ?? fromUpdate;
}

/**
 * 运行中的后台命令 → 浮层条目。taskUpdates 以 taskId 与 parentToolUseId 双 key 存同一任务,
 * 这里按 taskId 取。标题链:任务登记的说明 → 事件里的说明 → 工具调用的 description → 命令原文。
 */
export function buildBackgroundCommandEntries(input: {
  tasks: readonly BackgroundCommandTaskRef[];
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate> | undefined;
  messages: readonly ChatMessage[];
  remote: boolean;
}): BackgroundCommandEntry[] {
  const { tasks, taskUpdates, messages, remote } = input;
  return tasks.map((task) => {
    const update = taskUpdates?.get(task.taskId);
    const toolUseId = task.toolUseId ?? update?.parentToolUseId;
    const toolCall = findToolCallByToolUseId(messages, toolUseId);
    const command = resolveBackgroundCommandText(toolCall, update);
    const title =
      compactLine(task.title) ??
      compactLine(update?.title) ??
      compactLine(readString(toolCall?.toolInput, 'description')) ??
      compactLine(command) ??
      '';
    const startedAtMs = resolveBackgroundCommandStartedAtMs(toolCall, update, remote);
    return {
      taskId: task.taskId,
      title,
      ...(command ? { command } : {}),
      service: task.service === true || update?.backgroundCommandKind === 'service',
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(toolCall ? { toolCallClientId: toolCall.clientId } : {}),
    };
  });
}

/**
 * 从结束摘要里取退出码。Claude Code 后台命令与本机执行器都写成「exit code N」
 * (「Exit code 1」「failed with exit code 2」「exited with code 0」);没写就返回 undefined,
 * 不猜。
 */
export function parseBackgroundCommandExitCode(summary: string | undefined): number | undefined {
  if (!summary) return undefined;
  const match = /\bexit(?:ed with)?\s+code[:\s]\s*(-?\d{1,4})\b/i.exec(summary);
  if (!match) return undefined;
  const code = Number(match[1]);
  return Number.isInteger(code) ? code : undefined;
}

/** 工作类命令且仍在运行时,超过 {@link BACKGROUND_COMMAND_STALL_MS} 没有新输出。 */
export function isBackgroundCommandStalled(input: {
  running: boolean;
  service: boolean;
  /** 距输出文件最后一次写入的时长;读不到输出时为 undefined(不提示)。 */
  ageMs: number | undefined;
}): boolean {
  return (
    input.running &&
    !input.service &&
    typeof input.ageMs === 'number' &&
    input.ageMs >= BACKGROUND_COMMAND_STALL_MS
  );
}

const SERVICE_URL_PATTERN =
  /\bhttps?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d{2,5})?(?:\/[^\s'"`<>)\]}]*)?/gi;

function normalizeServiceUrl(raw: string): string | undefined {
  const trimmed = raw.replace(/[.,;:!?]+$/, '');
  try {
    const url = new URL(trimmed);
    // 监听全部网卡的地址(0.0.0.0 / [::])在本机用 localhost 打开。
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost';
    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * 长驻服务输出里的本机 / 局域网访问地址(本地预览服务的「Local: http://localhost:5173/」)。
 * 优先取带「Local」字样的那一行,否则取最先出现的地址;只认本机与私有网段,不把日志里
 * 的公网网址当成服务地址。
 */
export function findServiceUrl(lines: readonly string[]): string | undefined {
  let first: string | undefined;
  for (const line of lines) {
    SERVICE_URL_PATTERN.lastIndex = 0;
    const match = SERVICE_URL_PATTERN.exec(line);
    if (!match) continue;
    const url = normalizeServiceUrl(match[0]);
    if (!url) continue;
    if (/\blocal\b/i.test(line.slice(0, match.index))) return url;
    first ??= url;
  }
  return first;
}
