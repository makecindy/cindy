import type { SubagentTranscriptEntry } from './subagentWorkspace.js';
import { formatWaitDuration } from './toolUseDescriptor.js';
import { unwrapProgressiveCallTool } from './cindyCallTool.js';

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {};
}
function clipped(value: unknown, max = 16_384): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
function publicText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value
    .map((part) => {
      const block = record(part);
      return (block.type === 'Text' || block.type === 'text'
        || block.type === 'InputText' || block.type === 'inputText'
        || block.type === 'input_text')
        && typeof block.text === 'string'
        ? block.text
        : '';
    })
    .join('');
}

export function codexSubagentItem(
  item: RecordValue,
  childId: string,
  done: boolean,
  occurredAt: number,
): Omit<SubagentTranscriptEntry, 'sequence'> | undefined {
  if (typeof item.id !== 'string' || !item.id || typeof item.type !== 'string') return;
  const type = item.type[0]?.toLowerCase() + item.type.slice(1);
  const base = { id: childId + '/' + item.id + (done ? '/end' : '/start'), childId, occurredAt };
  if (type === 'agentMessage' || type === 'userMessage') {
    const content = publicText(item.text ?? item.content);
    if (done && content)
      return {
        ...base,
        role: type === 'agentMessage' ? 'subagent' : 'parent',
        content: clipped(content, 131072),
      };
    return;
  }
  let name: string, input: unknown, output: unknown;
  switch (type) {
    case 'commandExecution':
      name = 'exec';
      input = item.command;
      output = item.aggregatedOutput ?? item.aggregated_output ?? item.formatted_output;
      break;
    case 'mcpToolCall': {
      const unwrapped = unwrapProgressiveCallTool(item.server, item.tool, item.arguments);
      name = unwrapped ? `mcp:${unwrapped.server}:${unwrapped.name}` : 'mcp:' + String(item.server ?? '') + ':' + String(item.tool ?? '');
      input = unwrapped?.args ?? item.arguments;
      output =
        record(item.error).message ??
        (publicText(record(item.result).content) || record(item.result).structuredContent);
      break;
    }
    case 'dynamicToolCall':
      name = String(item.tool ?? item.tool_name ?? type);
      input = item.arguments;
      output =
        record(item.error).message ?? (publicText(item.contentItems ?? item.content_items) || item.result);
      break;
    case 'fileChange':
      name = 'apply_patch';
      input = item.changes;
      output = item.status;
      break;
    case 'webSearch':
      name = 'web_search';
      input = item.query;
      output = item.action;
      break;
    case 'imageView':
      name = 'view_image';
      input = item.path;
      output = item.path;
      break;
    case 'collabAgentToolCall':
      name = String(item.tool ?? 'subagent');
      input = item.prompt;
      output = item.agentsStates ?? item.agents_states;
      break;
    case 'sleep': {
      const rawDuration = item.durationMs ?? item.duration_ms;
      const durationMs = typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
        ? rawDuration
        : undefined;
      name = 'sleep';
      input = durationMs !== undefined ? { durationMs } : {};
      output = durationMs !== undefined ? formatWaitDuration(durationMs) : 'done';
      break;
    }
    default:
      return;
  }
  if (input === undefined && (output === undefined || output === '')) return;
  const exitCode = item.exitCode ?? item.exit_code;
  const unsuccessfulOutcome = done && (
    ((type === 'commandExecution' || type === 'fileChange') && item.status === 'declined')
    || (type === 'dynamicToolCall' && item.success === false)
  );
  return {
    ...base,
    role: 'tool',
    toolCallId: childId + '/' + item.id,
    toolName: name,
    toolPhase: done ? 'end' : 'start',
    ...(input !== undefined ? { toolInputJson: clipped(JSON.stringify(input)) } : {}),
    content: done ? clipped(output) : name,
    isError:
      unsuccessfulOutcome || Boolean(item.error) || item.status === 'failed' || (typeof exitCode === 'number' && exitCode !== 0),
  };
}
