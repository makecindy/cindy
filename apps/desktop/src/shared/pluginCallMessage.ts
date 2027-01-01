import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function localCallInput(tool: unknown, raw: unknown, mcp?: unknown) {
  const qualified = typeof tool === 'string' && /^(?:mcp:|mcp__|cindy_mcp_call_tool$)/.test(tool);
  const name = qualified || typeof mcp !== 'string' || !mcp ? tool : mcp;
  const normalized = parseMessageToolUse({
    role: 'tool_use',
    content: { toolName: name === 'call_tool' ? 'mcp:cindy:call_tool' : name, input: raw },
  });
  if (!/^(?:mcp__cindy(?:_ghosts)?__|mcp:cindy(?:_ghosts)?:)?ghost_call$/.test(normalized.toolName)) return null;
  const input = object(normalized.input);
  if (input.grant_only === true) return null;
  if (input.device != null && (typeof input.device !== 'string' || !['', 'local'].includes(input.device.trim()))) return null;
  const identifier = (v: unknown) =>
    typeof v === 'string' && /^[A-Za-z0-9_./:@-]{1,128}$/.test(v) ? v : undefined;
  return {
    ghost_id: identifier(input.ghost_id),
    tool: identifier(input.tool),
    namespace: input.namespace === null ? null : identifier(input.namespace),
  };
}
