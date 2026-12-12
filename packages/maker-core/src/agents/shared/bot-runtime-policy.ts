import type { BotRuntimeMcpPolicy } from '../base-agent.js';

const BOT_ESSENTIAL_MCP_SERVERS = new Set(['cindy_memory', 'cindy_helper', 'cindy']);

export function isBotMcpServerAllowed(
  policy: BotRuntimeMcpPolicy | undefined,
  serverName: string,
): boolean {
  if (!policy) return true;
  if (BOT_ESSENTIAL_MCP_SERVERS.has(serverName)) return true;
  const entry = policy.catalog.find((item) => item.name === serverName);
  if (!entry) return false;
  return entry.available !== false && policy.configured.includes(serverName);
}
