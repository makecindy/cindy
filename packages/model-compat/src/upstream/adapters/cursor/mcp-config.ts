import type { OcxProviderConfig } from "../../types";

export interface CursorMcpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  toolPrefix?: string;
}

export interface ResolvedMcpServer extends CursorMcpServerConfig {
  serverName: string;
}

export function resolveMcpServers(provider: OcxProviderConfig): ResolvedMcpServer[] {
  const raw = provider.mcpServers;
  if (!raw) return [];
  return Object.entries(raw)
    .map(([serverName, cfg]) => ({ serverName, ...cfg }))
    .filter(server => server.enabled !== false)
    .filter(server => Boolean(server.command || server.url));
}
