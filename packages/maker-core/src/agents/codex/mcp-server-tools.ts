import type { AgentMcpServerToolsReport } from '../base-agent.js';
import {
  Method,
  type CodexMcpServerStatus,
  type CodexMcpServerStatusListResponse,
} from './app-server/protocol.js';

const MAX_STATUS_PAGES = 5;

type StatusRequest = <T>(
  method: string,
  params: Record<string, unknown>,
  opts: { timeoutMs: number },
) => Promise<T>;

export async function readCodexThreadMcpServerTools(
  request: StatusRequest,
  threadId: string,
  serverName: string,
  timeoutMs = 5_000,
): Promise<AgentMcpServerToolsReport> {
  return readCodexThreadMcpServerToolsBeforeDeadline(request, threadId, serverName, Date.now() + timeoutMs);
}

export async function readCodexThreadMcpServersTools(
  request: StatusRequest,
  threadId: string,
  serverNames: readonly string[],
  timeoutMs = 5_000,
): Promise<Map<string, AgentMcpServerToolsReport>> {
  const deadline = Date.now() + timeoutMs;
  const reports = await Promise.all([...new Set(serverNames)].map(async serverName => [
    serverName,
    await readCodexThreadMcpServerToolsBeforeDeadline(request, threadId, serverName, deadline),
  ] as const));
  return new Map(reports);
}

async function readCodexThreadMcpServerToolsBeforeDeadline(
  request: StatusRequest,
  threadId: string,
  serverName: string,
  deadline: number,
): Promise<AgentMcpServerToolsReport> {
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MAX_STATUS_PAGES; page++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error('Codex MCP status timed out');
    const status: CodexMcpServerStatusListResponse = await request<CodexMcpServerStatusListResponse>(
      Method.McpServerStatusList,
      { cursor, limit: 100, detail: 'toolsAndAuthOnly', threadId, serverName },
      { timeoutMs: remainingMs },
    );
    const server = status.data.find(entry => entry.name === serverName);
    if (server) return reportFromCodexStatus(server);
    cursor = status.nextCursor;
    if (cursor === null) return { state: 'not-mounted', tools: [] };
    if (seenCursors.has(cursor)) throw new Error('Codex MCP status pagination repeated a cursor');
    seenCursors.add(cursor);
  }
  throw new Error(`Codex MCP status pagination exceeded ${MAX_STATUS_PAGES} pages`);
}

function reportFromCodexStatus(server: CodexMcpServerStatus): AgentMcpServerToolsReport {
  const tools = Object.entries(server.tools ?? {}).map(([name, tool]) => {
    const description = tool && typeof tool === 'object'
      ? (tool as { description?: unknown }).description
      : undefined;
    const inputSchema = tool && typeof tool === 'object' ? (tool as { inputSchema?: unknown }).inputSchema : undefined;
    return { name, ...(typeof description === 'string' && description ? { description } : {}),
      ...(inputSchema && typeof inputSchema === 'object' && !Array.isArray(inputSchema) ? { inputSchema: inputSchema as Record<string, unknown> } : {}) };
  });
  switch (server.runtimeStatus) {
    case 'failed': return { state: 'failed', tools: [] };
    case null:
    case 'notStarted':
    case 'starting': return { state: 'pending', tools: [] };
    case 'authenticationRequired': return { state: 'needs-auth', tools: [] };
    case 'cancelled':
    case 'disabled': return { state: 'disabled', tools: [] };
  }
  if (Object.hasOwn(server, 'runtimeStatus') && server.runtimeStatus !== 'connected') return { state: 'pending', tools: [] };
  if (tools.length > 0) return { state: 'connected', tools };
  return { state: server.authStatus === 'notLoggedIn' ? 'needs-auth' : 'no-tools', tools: [] };
}
