import type { HistoryMessageSource } from './historyView.js';
import { messageContentToPreview, parseMessageToolUse, readExplicitToolResultIsError } from './messageNormalize.js';
import { describeToolUse, type ToolUseDescriptor } from './toolUseDescriptor.js';
import {
  MAX_LIVE_WORK_ACTIVITIES,
  projectLiveWorkPreview,
  resolveWorkStepState,
  type ProjectableWorkChild,
  type WorkActivityMessageLike,
} from './workActivityProjection.js';

export const HISTORY_WORK_LINE_LIMIT = MAX_LIVE_WORK_ACTIVITIES;
export const HISTORY_WORK_LINE_TEXT_CHARS = 160;
export const HISTORY_WORK_LINES_MAX_BYTES = 6 * 1024;
export const HISTORY_WORK_LINE_MAX_BYTES = Math.floor(
  (HISTORY_WORK_LINES_MAX_BYTES - (HISTORY_WORK_LINE_LIMIT + 1)) / HISTORY_WORK_LINE_LIMIT,
);
const DESCRIPTOR_LIMITS = [
  { text: 300, items: 20 },
  { text: 80, items: 4 },
  { text: 40, items: 1 },
] as const;

export type HistoryWorkLine =
  | {
      kind: 'tool';
      key: string;
      toolName: string;
      descriptor: ToolUseDescriptor;
      status: 'running' | 'done';
      hasError?: true;
      emptyResult?: true;
      repeatCount?: number;
      ghost?: { id: string; tool: string };
    }
  | {
      kind: 'thinking';
      key: string;
      text: string;
      truncated?: true;
    };

function cut(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const cutoff = limit - 1;
  const splitsSurrogatePair = (text.codePointAt(cutoff - 1) ?? 0) > 0xffff;
  return `${text.slice(0, splitsSurrogatePair ? cutoff - 1 : cutoff)}…`;
}

const DESCRIPTOR_LIST_ENTRIES = 20;

function liteDescriptor(value: unknown, limits: { text: number; items: number }): unknown {
  if (typeof value === 'string') return cut(value, limits.text);
  if (Array.isArray(value)) {
    return value.slice(0, DESCRIPTOR_LIST_ENTRIES)
      .map((entry, index) => index < limits.items ? liteDescriptor(entry, limits) : {});
  }
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = key === 'diff' ? '' : liteDescriptor(entry, limits);
  }
  return result;
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

interface LineSource extends WorkActivityMessageLike {
  toolInput?: unknown;
}

function thinkingText(content: unknown): { text: string; redacted: boolean } {
  if (typeof content === 'string') return { text: content, redacted: false };
  const thought = content as { text?: unknown; isRedacted?: unknown } | null;
  return {
    text: typeof thought?.text === 'string' ? thought.text : '',
    redacted: thought?.isRedacted === true,
  };
}

export function projectHistoryWorkLines(
  rows: readonly HistoryMessageSource[],
  isStreaming: boolean,
  limit = HISTORY_WORK_LINE_LIMIT,
): HistoryWorkLine[] {
  const children: ProjectableWorkChild<LineSource>[] = [];
  const toolClientIds = new Map<string, string>();
  const results = new Map<string, string>();
  const resultErrors = new Map<string, boolean>();
  let tools: ProjectableWorkChild<LineSource> | null = null;
  for (const row of rows) {
    if ((row.agentMeta as { parentUuid?: unknown } | null | undefined)?.parentUuid) continue;
    if (row.role === 'tool_use') {
      const tool = parseMessageToolUse(row);
      if (tool.toolUseId) toolClientIds.set(tool.toolUseId, row.clientId);
      if (!tools) {
        tools = { kind: 'tools', key: row.clientId, toolCalls: [], resultMap: results, resultIsErrorMap: resultErrors };
        children.push(tools);
      }
      tools.toolCalls!.push({ clientId: row.clientId, content: '', toolName: tool.toolName, toolInput: tool.input, acp: tool.acp });
      continue;
    }
    if (row.role === 'tool_result') {
      const owner = row.toolUseId ? toolClientIds.get(row.toolUseId) : undefined;
      if (owner) {
        results.set(owner, messageContentToPreview(row.content));
        const explicitIsError = readExplicitToolResultIsError(row.agentMeta);
        if (explicitIsError === undefined) resultErrors.delete(owner);
        else resultErrors.set(owner, explicitIsError);
      }
      continue;
    }
    if (row.role === 'thinking') {
      const thought = thinkingText(row.content);
      tools = null;
      children.push({
        kind: 'thinking',
        key: row.clientId,
        message: { clientId: row.clientId, content: thought.text, thinkingRedacted: thought.redacted },
      });
    }
  }

  const lines = projectLiveWorkPreview(children, isStreaming, limit).activities.map((activity): HistoryWorkLine => {
    if (activity.kind === 'thinking') {
      const text = cut(activity.content, HISTORY_WORK_LINE_TEXT_CHARS);
      return { kind: 'thinking', key: activity.key, text, ...(text !== activity.content ? { truncated: true as const } : {}) };
    }
    const toolName = activity.message.toolName ?? '';
    const input = activity.message.toolInput;
    const resolved = describeToolUse(toolName, input, activity.message);
    const descriptor = activity.intentOverride && resolved.kind === 'command' && !resolved.description
      ? { ...resolved, intent: activity.intentOverride }
      : resolved;
    const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : null;
    const state = resolveWorkStepState(activity, descriptor);
    const outcome = state === 'error' ? { hasError: true as const }
      : state === 'empty' ? { emptyResult: true as const } : {};
    for (const limits of DESCRIPTOR_LIMITS) {
      const ghost = /(?:^|:|__)ghost_call$/.test(toolName) && typeof record?.ghost_id === 'string'
        ? { id: cut(record.ghost_id, limits.text), tool: cut(typeof record.tool === 'string' ? record.tool : '', limits.text) }
        : undefined;
      const line: HistoryWorkLine = {
        kind: 'tool',
        key: activity.key,
        toolName: cut(toolName, limits.text),
        descriptor: liteDescriptor(descriptor, limits) as ToolUseDescriptor,
        status: activity.status,
        ...outcome,
        ...(activity.repeatCount && activity.repeatCount > 1 ? { repeatCount: activity.repeatCount } : {}),
        ...(ghost ? { ghost } : {}),
      };
      if (utf8Length(JSON.stringify(line)) <= HISTORY_WORK_LINE_MAX_BYTES) return line;
    }
    const last = DESCRIPTOR_LIMITS[DESCRIPTOR_LIMITS.length - 1].text;
    return {
      kind: 'tool',
      key: activity.key,
      toolName: cut(toolName, last),
      descriptor: { kind: 'generic', toolName: cut(toolName, last) },
      status: activity.status,
      ...outcome,
      ...(activity.repeatCount && activity.repeatCount > 1 ? { repeatCount: activity.repeatCount } : {}),
    };
  });
  while (lines.length > 0 && utf8Length(JSON.stringify(lines)) > HISTORY_WORK_LINES_MAX_BYTES) lines.shift();
  return lines;
}

