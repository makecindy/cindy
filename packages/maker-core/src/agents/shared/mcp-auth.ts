export type McpAuthEngine = 'codex' | 'claude-code';

export type McpAuthServerState = 'ready' | 'expired' | 'required';

export interface McpAuthConnection {
  configHome: string | null;
  url: string | null;
  isolated: boolean;
}

export interface McpAuthLogin {
  authorizationUrl: string;
  completed: Promise<boolean>;
}

export interface McpAuthRuntimeContext {
  sessionId: string;
  engine: McpAuthEngine;
  workingDir: string;
  remoteHostId?: string;
  processKey: object;
  resolveConnection(serverName: string): Promise<McpAuthConnection | null>;
  startLogin?(serverName: string, signal: AbortSignal): Promise<McpAuthLogin>;
}

export interface McpAuthRuntime {
  report(serverName: string, state: McpAuthServerState): void;
  close(): void;
}

export type OpenMcpAuthRuntime = (context: McpAuthRuntimeContext) => McpAuthRuntime;

export const MCP_AUTH_LOGIN_TIMEOUT_MS = 5 * 60_000;

const PLAIN_CONNECTION_FIELDS = new Set(['type', 'url', 'enabled', 'scopes', 'startup_timeout_sec', 'tool_timeout_sec', 'timeout']);

function hasValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

export function describeMcpAuthConnection(config: unknown, configHome: string | null): McpAuthConnection {
  const record = config && typeof config === 'object' && !Array.isArray(config)
    ? config as Record<string, unknown> : {};
  const url = typeof record.url === 'string' && record.url ? record.url : null;
  return {
    configHome,
    url,
    isolated: url === null
      || Object.entries(record).some(([key, value]) => !PLAIN_CONNECTION_FIELDS.has(key) && hasValue(value)),
  };
}
