import { compactMobileToolInput, parseToolName } from '@cindy/maker-shared/tool-use-descriptor';
import { isAgentTaskToolName } from '@cindy/maker-shared/agent-task';
import { isAgentPlanToolName } from '@cindy/maker-shared/message-render';
import { isOrcaCommunicationTool } from '@cindy/maker-shared/message-normalize';
import {
  extractPayloadToolResultFiles,
  extractPayloadToolCardIds,
  parseToolResultPayload,
  formatPayloadToolUseSummary,
} from '@cindy/maker-shared/payload-summary';

export const MOBILE_TOOL_INPUT_BYTES = 4 * 1024;
export const MOBILE_TOOL_RESULT_BYTES = 8 * 1024;
export const MOBILE_HISTORY_PAGE_BYTES = 256 * 1024;
const TRUNCATION_SUFFIX = '\n\n[remote content truncated: payload too large]';
const encoder = new TextEncoder();

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

const PROTECTED_ORCA_CALL_TOOLS: ReadonlySet<string> = new Set([
  'create_worker',
  'create_workers',
  'send_to_worker',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isProtectedOrcaCallTool(toolName: string, input: unknown): boolean {
  const parsed = parseToolName(toolName);
  if (parsed.kind !== 'mcp' || parsed.server !== 'cindy_orca' || parsed.tool !== 'call_tool') return false;
  if (!isPlainObject(input)) return false;
  if (!Object.keys(input).every((key) => key === 'name' || key === 'args')) return false;
  if (typeof input.name !== 'string' || !PROTECTED_ORCA_CALL_TOOLS.has(input.name)) return false;
  return input.args === undefined || isPlainObject(input.args);
}

function unwrapMcpBridgeCall(toolName: string, input: unknown): { toolName: string; input: unknown } | null {
  if (toolName !== 'cindy_mcp_call_tool' || !isPlainObject(input)) return null;
  if (!Object.keys(input).every((key) => key === 'server' || key === 'tool' || key === 'args')) return null;
  if (typeof input.server !== 'string' || typeof input.tool !== 'string') return null;
  if (input.args !== undefined && !isPlainObject(input.args)) return null;
  const server = input.server.trim();
  const tool = input.tool.trim();
  if (!server || !tool) return null;
  return { toolName: `mcp:${server}:${tool}`, input: input.args };
}

function isStrictProtectedOrcaMcpTool(mcpToolName: string, input: unknown): boolean {
  const parsed = parseToolName(mcpToolName);
  if (parsed.kind !== 'mcp') return false;
  if (parsed.server === 'cindy_orca') {
    return PROTECTED_ORCA_CALL_TOOLS.has(parsed.tool) || isProtectedOrcaCallTool(mcpToolName, input);
  }
  return isOrcaCommunicationTool(mcpToolName);
}

function isProtectedOrcaTool(toolName: string, input: unknown): boolean {
  if (/(?:^|:|__)(?:create_worker|create_workers|send_to_worker)$/.test(toolName)
    || isProtectedOrcaCallTool(toolName, input)
    || isOrcaCommunicationTool(toolName)) {
    return true;
  }
  const unwrapped = unwrapMcpBridgeCall(toolName, input);
  if (!unwrapped) return false;
  return isStrictProtectedOrcaMcpTool(unwrapped.toolName, unwrapped.input);
}

function canProjectInput(toolName: unknown, input?: unknown, mcpToolName?: unknown): toolName is string {
  if (typeof toolName !== 'string' || toolName.length === 0) return false;
  if (['AskUserQuestion', 'ExitPlanMode', 'Edit', 'Write', 'MultiEdit', 'edit', 'write'].includes(toolName)) return false;
  if (isAgentTaskToolName(toolName) || isAgentPlanToolName(toolName)) return false;
  if (isProtectedOrcaTool(toolName, input)) return false;
  if (typeof mcpToolName === 'string' && mcpToolName.length > 0 && isStrictProtectedOrcaMcpTool(mcpToolName, input)) return false;
  return true;
}

function exceedsInputBudget(input: unknown): boolean {
  try {
    const serialized = JSON.stringify(input);
    return serialized !== undefined && encoder.encode(serialized).byteLength > MOBILE_TOOL_INPUT_BYTES;
  } catch {
    return false;
  }
}

export function projectMobileToolResult(content: unknown): unknown {
  if (typeof content !== 'string' || encoder.encode(content).byteLength <= MOBILE_TOOL_RESULT_BYTES) return content;
  try {
    const source = parseToolResultPayload(content) ?? {};
    const files = extractPayloadToolResultFiles(content);
    const referenceKeys = [
      'xdt_delivered_files', 'xdt_saved_files', 'xdt_image_url', 'xdt_video_url', 'xdt_image_urls', 'xdt_video_urls',
      'xdt_audio_urls', 'xdt_audio_tracks', '_xdt_audio_tracks', 'xdt_media_produced',
    ];
    if (files.length || extractPayloadToolCardIds(content).length
      || referenceKeys.some((key) => key in source) || source._xdt_render_image === false) {
      const projected: Record<string, unknown> = { _remote_content_truncated: true };
      const fits = () => encoder.encode(JSON.stringify(projected)).byteLength <= MOBILE_TOOL_RESULT_BYTES;
      const add = (key: string, value: unknown) => {
        if (value === undefined || encoder.encode(JSON.stringify(value)).byteLength > 2048) return false;
        projected[key] = value;
        if (fits()) return true;
        delete projected[key];
        return false;
      };
      for (const key of ['ok', '_xdt_render_image', 'xdt_images_in_card', 'xdt_audio_in_card', 'xdt_card_turn_end']) {
        if (typeof source[key] === 'boolean') add(key, source[key]);
      }
      for (const key of ['xdt_card_id', 'xdt_anchor_card_id', 'xdt_image_url', 'xdt_video_url']) {
        if (typeof source[key] === 'string') add(key, source[key]);
      }
      let remainingItems = 64;
      const addArray = (key: string, entries: unknown[]) => {
        const kept: unknown[] = [];
        for (const entry of entries.slice(0, 64)) {
          if (remainingItems === 0) break;
          if (encoder.encode(JSON.stringify(entry)).byteLength > 2048) continue;
          kept.push(entry);
          projected[key] = kept;
          if (!fits()) { kept.pop(); break; }
          remainingItems -= 1;
        }
        if (!kept.length) delete projected[key];
      };
      for (const key of referenceKeys) {
        if (Array.isArray(source[key])) addArray(key, source[key]);
      }
      if (files.length && !projected.xdt_delivered_files && !projected.xdt_saved_files) addArray('_xdt_model_files', files.map((file) => ({ url: file.url, name: file.title })));
      add('_xdt_actions', source._xdt_actions);
      for (const key of ['status', 'errorCode', 'summary', 'message', 'note', 'text']) {
        const value = source[key];
        if (typeof value === 'string') add(key, value.length > 1024 ? value.slice(0, 1024) + TRUNCATION_SUFFIX : value);
        else if (typeof value === 'boolean' || typeof value === 'number') add(key, value);
      }
      const serialized = JSON.stringify(projected);
      if (encoder.encode(serialized).byteLength <= MOBILE_TOOL_RESULT_BYTES) return serialized;
    }
  } catch { }
  const bytes = encoder.encode(content);
  let cut = MOBILE_TOOL_RESULT_BYTES - encoder.encode(TRUNCATION_SUFFIX).byteLength;
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut -= 1;
  return new TextDecoder().decode(bytes.subarray(0, cut)) + TRUNCATION_SUFFIX;
}

export function projectMobileToolMessage(message: unknown): unknown {
  const row = record(message);
  if (!row) return message;
  const meta = record(row.agentMeta);
  if (row.role === 'tool_use') {
    const content = record(row.content);
    const toolName = content?.toolName;
    const toolUseId = row.toolUseId || content?.toolUseId;
    if (!content || !canProjectInput(toolName, content.input, content.mcpToolName) || typeof row.id !== 'string' || !row.id
      || typeof toolUseId !== 'string' || !toolUseId || row.mobileToolInputProjection
      || meta?.remoteContentTruncated === true || !exceedsInputBudget(content.input)) return message;
    return {
      ...row,
      content: { ...content, input: compactMobileToolInput(toolName, content.input, content), mobilePayloadProjected: true },
      mobileToolInputProjection: {
        projected: true,
        version: 1,
        summary: formatPayloadToolUseSummary(toolName, content.input).slice(0, 480),
        toolName,
        toolUseId,
        toolUseMessageId: row.id,
      },
    };
  }
  if (row.role !== 'tool_result') return message;
  const content = projectMobileToolResult(row.content);
  return content === row.content ? message : {
    ...row, content, agentMeta: { ...meta, mobileToolResultProjected: true },
  };
}

export function projectMobileToolPush(channel: string, payload: unknown): unknown {
  const push = record(payload);
  if (!push) return payload;
  if (channel === 'local-db:messages:created') {
    const message = projectMobileToolMessage(push.message);
    return message === push.message ? payload : { ...push, message };
  }
  if (channel !== 'maker:event') return payload;
  const event = record(push.event);
  const data = record(event?.data);
  if (!event || !data || !['tool_use', 'tool_result', 'tool_result_full'].includes(String(event.type))) return payload;
  let projectedData = data;
  if (event.type === 'tool_use') {
    if (canProjectInput(data.toolName, data.input, data.mcpToolName) && exceedsInputBudget(data.input)) {
      projectedData = { ...data, input: compactMobileToolInput(data.toolName, data.input, data) };
    }
  } else {
    for (const key of ['fullText', 'summary']) {
      const preview = projectMobileToolResult(data[key]);
      if (preview !== data[key]) projectedData = { ...projectedData, [key]: preview };
    }
  }
  if (projectedData === data && !('resolvedContent' in push)) return payload;
  const { resolvedContent: _, ...rest } = push;
  return { ...rest, event: { ...event, data: projectedData } };
}

export function projectMobileMessagePage(messages: unknown[], options: unknown): unknown[] {
  const rows = messages.map(projectMobileToolMessage);
  const opts = record(options);
  const forward = typeof opts?.after === 'string' && !!opts.after && !opts.before && opts.beforeTs == null;
  const ordered = forward ? rows.slice().reverse() : rows;
  let bytes = 1024;
  let keep = 0;
  for (const row of ordered) {
    const size = encoder.encode(JSON.stringify(row)).byteLength + 256;
    if (keep > 0 && bytes + size > MOBILE_HISTORY_PAGE_BYTES) break;
    bytes += size;
    keep += 1;
  }
  if (keep === rows.length) return rows;
  const selected = forward ? rows.slice(-keep) : rows.slice(0, keep);
  return selected.map((row) => {
    const value = record(row);
    return value ? {
      ...value,
      agentMeta: { ...record(value.agentMeta), remoteRowsTrimmed: true, remoteOriginalRowCount: rows.length },
    } : row;
  });
}
