export function resolveMcpToolTarget(
  toolName: string,
  registeredServerNames: ReadonlySet<string>,
): { serverName: string; toolName: string } | null {
  if (!toolName.startsWith('mcp__')) return null;
  let best: { serverName: string; toolName: string } | null = null;
  for (const serverName of registeredServerNames) {
    const prefix = `mcp__${serverName}__`;
    if (!toolName.startsWith(prefix) || toolName.length <= prefix.length) continue;
    if (!best || serverName.length > best.serverName.length) {
      best = { serverName, toolName: toolName.slice(prefix.length) };
    }
  }
  return best;
}
