function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readCindyCallArgs(value: unknown): unknown {
  if (value === null) return {};
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function unwrapCindyCallToolEnvelope(value: unknown): { name: string; args: Record<string, unknown> } | null {
  if (!isPlainObject(value)) return null;
  if (Object.keys(value).some(key => key !== 'name' && key !== 'args')) return null;
  const name = value.name;
  if (typeof name !== 'string' || name.length === 0 || name.trim() !== name || name === 'call_tool' || name === 'list_tools' || name.startsWith('ghost_start_')) return null;
  const args = readCindyCallArgs(value.args);
  if (args !== undefined && !isPlainObject(args)) return null;
  return { name, args: args ?? {} };
}

export function unwrapCindyCallTool(server: unknown, tool: unknown, value: unknown): { name: string; args: Record<string, unknown> } | null {
  return server === 'cindy' && tool === 'call_tool' ? unwrapCindyCallToolEnvelope(value) : null;
}

export function unwrapOrcaCallToolEnvelope(value: unknown): { name: string; args: Record<string, unknown> } | null {
  if (!isPlainObject(value)) return null;
  if (Object.keys(value).some(key => key !== 'name' && key !== 'args')) return null;
  const name = value.name;
  if (typeof name !== 'string' || name.length === 0 || name.trim() !== name || name === 'call_tool' || name === 'list_tools') return null;
  const args = value.args;
  if (args !== undefined && !isPlainObject(args)) return null;
  return { name, args: args ?? {} };
}

export function unwrapOrcaCallTool(server: unknown, tool: unknown, value: unknown): { name: string; args: Record<string, unknown> } | null {
  return server === 'cindy_orca' && tool === 'call_tool' ? unwrapOrcaCallToolEnvelope(value) : null;
}

export function unwrapProgressiveCallTool(
  server: unknown,
  tool: unknown,
  value: unknown,
): { server: 'cindy' | 'cindy_orca'; name: string; args: Record<string, unknown> } | null {
  const cindy = unwrapCindyCallTool(server, tool, value);
  if (cindy) return { server: 'cindy', ...cindy };
  const orca = unwrapOrcaCallTool(server, tool, value);
  if (orca) return { server: 'cindy_orca', ...orca };
  return null;
}
