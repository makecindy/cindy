import { unwrapCindyCallToolEnvelope } from '@cindy/maker-shared/cindy-call-tool';

export const PRIVATE_PLUGIN_RESULT = '[Cindy:plugin-call:v1]';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function localCallInput(tool: unknown, raw: unknown, mcp?: unknown) {
  let name = typeof mcp === 'string' && mcp ? mcp : tool;
  let input = object(raw);
  if (name === 'cindy_mcp_call_tool') {
    if (input.server !== 'cindy') return null;
    name = input.tool;
    input = object(input.args);
  }
  if (name === 'mcp__cindy__call_tool' || name === 'mcp:cindy:call_tool' || name === 'call_tool') {
    const envelope = unwrapCindyCallToolEnvelope(input);
    if (envelope && envelope.name !== 'ghost_call') return null;
    if (!envelope && input.name && input.name !== 'ghost_call') return null;
    input = envelope?.args ?? object(input.args);
  } else if (
    typeof name !== 'string' ||
    !/^(?:mcp__cindy(?:_ghosts)?__|mcp:cindy(?:_ghosts)?:)?ghost_call$/.test(name)
  )
    return null;
  if (typeof input.device === 'string' && input.device.trim() && input.device.trim() !== 'local') return null;
  const identifier = (v: unknown) =>
    typeof v === 'string' && /^[A-Za-z0-9_./:@-]{1,128}$/.test(v) ? v : undefined;
  return {
    pluginCallVersion: 1,
    ghost_id: identifier(input.ghost_id),
    tool: identifier(input.tool),
    namespace: input.namespace === null ? null : identifier(input.namespace),
  };
}

export function isPrivateCall(value: unknown) {
  return object(value).pluginCallVersion === 1;
}
