import type { RemoteExecutor } from './executor';

export const CINDY_EXEC_MCP_SERVER = 'cindy_exec';
export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_BATCH = 32;

export interface McpHttpResponse {
  status: number;
  headers: Array<[string, string]>;
  body?: Buffer;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function json(status: number, value: unknown): McpHttpResponse {
  return {
    status,
    headers: [['content-type', 'application/json']],
    body: Buffer.from(JSON.stringify(value)),
  };
}

function rpcError(id: JsonRpcRequest['id'], code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

async function handleOne(
  executor: Pick<RemoteExecutor, 'callTool' | 'toolDefinitions'>,
  request: JsonRpcRequest,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  const isNotification = request.id === undefined;
  if (request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return isNotification ? null : rpcError(request.id, -32600, 'Invalid Request');
  }
  if (isNotification) return null;
  switch (request.method) {
    case 'initialize': {
      const requested = request.params?.protocolVersion;
      const protocolVersion = typeof requested === 'string' && PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : PROTOCOL_VERSIONS[0];
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: CINDY_EXEC_MCP_SERVER, version: '1.0.0' },
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id: request.id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id: request.id,
        result: {
          tools: executor.toolDefinitions().map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        },
      };
    case 'tools/call': {
      const name = request.params?.name;
      if (typeof name !== 'string') return rpcError(request.id, -32602, 'tool name is required');
      const result = await executor.callTool(name, request.params?.arguments ?? {}, signal);
      return { jsonrpc: '2.0', id: request.id, result };
    }
    default:
      return rpcError(request.id, -32601, `Method not found: ${request.method}`);
  }
}

export async function handleExecMcpRequest(
  executor: Pick<RemoteExecutor, 'callTool' | 'toolDefinitions'>,
  method: string,
  body: Buffer | undefined,
  signal?: AbortSignal,
): Promise<McpHttpResponse> {
  if (method === 'GET') return { status: 405, headers: [['allow', 'POST']] };
  if (method === 'DELETE') return { status: 200, headers: [] };
  if (method !== 'POST') return { status: 405, headers: [['allow', 'POST']] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body?.toString('utf8') ?? '');
  } catch {
    return json(400, rpcError(null, -32700, 'Parse error'));
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0 || parsed.length > MAX_BATCH) return json(400, rpcError(null, -32600, 'Invalid Request'));
    const responses = (await Promise.all(parsed.map((item) =>
      handleOne(executor, (item ?? {}) as JsonRpcRequest, signal)))).filter((item) => item !== null);
    return responses.length ? json(200, responses) : { status: 202, headers: [] };
  }
  if (!parsed || typeof parsed !== 'object') return json(400, rpcError(null, -32600, 'Invalid Request'));
  const response = await handleOne(executor, parsed as JsonRpcRequest, signal);
  return response ? json(200, response) : { status: 202, headers: [] };
}
