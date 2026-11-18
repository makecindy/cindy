import type { AgentKind, EngineKind } from '@cindy/maker-core';
import type { BotModelRoute } from './botModelChain.js';

export const MCP_TRANSPORTS = ['http', 'sse', 'stdio'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

interface CustomMcpIdentity {
  id: string;
  name: string;
}

export interface CustomMcpRemoteConfig extends CustomMcpIdentity {
  transport: 'http' | 'sse';
  url: string;
  headers: Record<string, string>;
}

export interface CustomMcpStdioConfig extends CustomMcpIdentity {
  transport: 'stdio';
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
}

export type CustomMcpConfig = CustomMcpRemoteConfig | CustomMcpStdioConfig;

export interface CustomMcpUnreadableEntry extends CustomMcpIdentity {
  transport: McpTransport;
  reason: 'unreadable';
}

export interface CustomMcpReadResult {
  servers: CustomMcpConfig[];
  unreadableServers: CustomMcpUnreadableEntry[];
}

export type CustomMcpInput = CustomMcpRemoteConfig | (Omit<CustomMcpStdioConfig, 'env'> & {
  envChanges: { set: Record<string, string>; remove: string[] };
});

export type CustomMcpTokenChange = { action: 'keep' } | { action: 'clear' } | { action: 'set'; value: string };

export interface CustomMcpListContext {
  agentKind: EngineKind;
  botSessionId?: string;
  modelChain?: BotModelRoute[];
}

export type CustomMcpListEntry = (CustomMcpRemoteConfig | (Omit<CustomMcpStdioConfig, 'env'> & {
  envKeys: string[];
})) & {
  available?: boolean;
};

export interface CustomMcpListResult {
  servers: CustomMcpListEntry[];
  unreadableServers?: CustomMcpUnreadableEntry[];
  agentKind?: AgentKind;
  engineKind?: EngineKind;
}

export type McpDuplicateChoice = 'cindy' | 'claude' | 'both';
export interface McpDuplicateConnection {
  id: string;
  cindyId: string;
  cindyName: string;
  claudeName: string;
  origin: string;
  reason: 'endpoint' | 'similar';
  choice?: McpDuplicateChoice;
}
export interface McpDuplicateReport {
  connections: McpDuplicateConnection[];
  complete: boolean;
}

export function groupMcpDuplicateConnections(connections: McpDuplicateConnection[]): McpDuplicateConnection[][] {
  const remaining = [...connections];
  const groups: McpDuplicateConnection[][] = [];
  while (remaining.length) {
    const group = [remaining.shift()!];
    const hosts = new Set([group[0]!.cindyId]);
    const natives = new Set([group[0]!.claudeName]);
    for (let changed = true; changed;) {
      changed = false;
      for (let i = remaining.length - 1; i >= 0; i--) {
        const pair = remaining[i]!;
        if (!hosts.has(pair.cindyId) && !natives.has(pair.claudeName)) continue;
        hosts.add(pair.cindyId); natives.add(pair.claudeName); group.push(pair);
        remaining.splice(i, 1); changed = true;
      }
    }
    groups.push(group);
  }
  return groups;
}
