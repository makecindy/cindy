import { backgroundBashResultIndicatesRunning } from '@cindy/maker-shared/agent-task';

import type { AgentTaskUpdate, ChatMessage } from './makerChatStore';

export const BACKGROUND_COMMAND_STALL_MS = 5 * 60_000;

const TITLE_MAX = 96;

export interface BackgroundCommandTaskRef {
  taskId: string;
  title?: string;
  service?: boolean;
  toolUseId?: string;
}

export interface BackgroundCommandEntry {
  taskId: string;
  title: string;
  command?: string;
  service: boolean;
  startedAtMs?: number;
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

type BackgroundCommandCall = ChatMessage & { launchReceiptAtMs?: number };

export function findToolCallByToolUseId(
  messages: readonly ChatMessage[],
  toolUseId: string | undefined,
): BackgroundCommandCall | undefined {
  if (!toolUseId) return undefined;
  let result: ChatMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.toolUseId !== toolUseId) continue;
    if (message.role === 'tool_result') result = message;
    if (message.role !== 'tool_use') continue;
    if (result && backgroundBashResultIndicatesRunning(message.toolName, message.toolInput, result.content)) {
      return { ...message, launchReceiptAtMs: parseTimestamp(result.createdAt) };
    }
    return message;
  }
  return undefined;
}

export function resolveBackgroundCommandText(
  toolCall: ChatMessage | undefined,
  update: AgentTaskUpdate | undefined,
): string | undefined {
  const fromToolCall = readString(toolCall?.toolInput, 'command');
  if (fromToolCall) return fromToolCall;
  if (update?.taskType === 'local_bash' && update.description?.trim()) return update.description;
  return undefined;
}

export function resolveBackgroundCommandStartedAtMs(
  toolCall: BackgroundCommandCall | undefined,
  update: AgentTaskUpdate | undefined,
  remote: boolean,
): number | undefined {
  const fromToolCall = parseTimestamp(toolCall?.createdAt);
  const fromUpdate = parseTimestamp(update?.createdAt);
  if (remote) return fromUpdate ?? fromToolCall;
  if (toolCall?.launchReceiptAtMs !== undefined) {
    return fromUpdate === undefined ? toolCall.launchReceiptAtMs : Math.min(fromUpdate, toolCall.launchReceiptAtMs);
  }
  if (isRecord(toolCall?.toolInput) && toolCall.toolInput.run_in_background === true) return fromUpdate ?? fromToolCall;
  return fromToolCall ?? fromUpdate;
}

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

export function parseBackgroundCommandExitCode(summary: string | undefined): number | undefined {
  if (!summary) return undefined;
  const match = /\bexit(?:ed with)?\s+code[:\s]\s*(-?\d{1,4})\b/i.exec(summary);
  if (!match) return undefined;
  const code = Number(match[1]);
  return Number.isInteger(code) ? code : undefined;
}

export function isBackgroundCommandStalled(input: {
  running: boolean;
  service: boolean;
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
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost';
    return url.href;
  } catch {
    return undefined;
  }
}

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
