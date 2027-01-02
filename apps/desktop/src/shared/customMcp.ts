import type { AgentKind, EngineKind } from '@cindy/maker-core';
import type { BotModelRoute } from './botModelChain.js';
import type { StdioMcpConfig } from './stdioMcp.js';

export { isStdioMcpConfig } from './stdioMcp.js';
export type { StdioMcpConfig } from './stdioMcp.js';

export const MCP_TRANSPORTS = ['http', 'sse', 'stdio'] as const;
export const MCP_TOOL_SCHEMA_INVALID = 'MCP_TOOL_SCHEMA_INVALID';
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

export class McpToolSchemaError extends Error {
  constructor() {
    super(MCP_TOOL_SCHEMA_INVALID);
  }
}

export function hasAuthorizationHeader(headers: Record<string, string> = {}): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
}

export interface CustomMcpConfig {
  id: string;
  name: string;
  transport: McpTransport;
  url: string;
  headers: Record<string, string>;
  stdio?: StdioMcpConfig;
  readError?: 'stdio-unreadable';
  headersUnreadable?: boolean;
}

export function customMcpConnectionBinding(config: Pick<CustomMcpConfig, 'transport' | 'url' | 'headers' | 'stdio'>): string {
  const headers = Object.entries(config.headers ?? {}).sort(([a], [b]) => a.localeCompare(b));
  const stdio = config.stdio
    ? [config.stdio.command, config.stdio.args, Object.entries(config.stdio.env ?? {}).sort(([a], [b]) => a.localeCompare(b))]
    : null;
  return JSON.stringify([config.transport, config.url, headers, stdio]);
}

export interface CustomMcpListContext {
  agentKind: EngineKind;
  botSessionId?: string;
  modelChain?: BotModelRoute[];
}

export interface CustomMcpInitializeIssue {
  category: 'oauth' | 'unauthorized' | 'server' | 'network';
  httpStatus?: number;
}

export type CustomMcpOAuthState = 'available' | 'connected' | 'needs_relogin';

export interface CustomMcpListEntry extends CustomMcpConfig {
  initializeIssue?: CustomMcpInitializeIssue;
  available?: boolean;
}

export interface CustomMcpListResult {
  servers: CustomMcpListEntry[];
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
